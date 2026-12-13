// Web プッシュ通知（RFC 8030 / 8291 / 8292）。外部サービスやライブラリを使わず WebCrypto だけで送る。
// VAPID の鍵は初回に作って SQLite に保存する

import { HttpError } from "./model";

type SubscriptionRow = { endpoint: string; username: string; p256dh: string; auth: string };

export interface PushMessage {
  title: string;
  body: string;
  tag?: string;
  url?: string; // 通知をタップしたときに開く場所
}

const enc = new TextEncoder();

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function fromB64url(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) {
    out.set(p, i);
    i += p.length;
  }
  return out;
}

async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}

// RFC 8291：購読者の公開鍵と auth で本文を暗号化する（aes128gcm）
async function encrypt(payload: Uint8Array, p256dh: Uint8Array, auth: Uint8Array): Promise<Uint8Array> {
  const local = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const localPublic = new Uint8Array((await crypto.subtle.exportKey("raw", local.publicKey)) as ArrayBuffer);
  const uaPublic = await crypto.subtle.importKey("raw", p256dh, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: uaPublic } as unknown as SubtleCryptoDeriveKeyAlgorithm, local.privateKey, 256),
  );

  const prkKey = await hmac(auth, shared);
  const ikm = await hmac(prkKey, concat(enc.encode("WebPush: info\0"), p256dh, localPublic, new Uint8Array([1])));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concat(enc.encode("Content-Encoding: aes128gcm\0"), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, concat(enc.encode("Content-Encoding: nonce\0"), new Uint8Array([1])))).slice(0, 12);

  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  // 最後のレコードの区切りは 0x02
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, concat(payload, new Uint8Array([2]))));

  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096);
  return concat(salt, rs, new Uint8Array([localPublic.length]), localPublic, cipher);
}

export class PushStore {
  constructor(private sql: SqlStorage) {}

  // v12
  static migrate(sql: SqlStorage) {
    sql.exec(`
      CREATE TABLE push_subscriptions (
        endpoint TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);
  }

  // VAPID の鍵（なければ作る）
  private async vapid(): Promise<{ publicKey: string; privateKey: CryptoKey }> {
    const row = this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'vapid'").toArray()[0];
    let stored: { publicKey: string; jwk: JsonWebKey };
    if (row) {
      stored = JSON.parse(row.value);
    } else {
      const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
      const pub = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
      stored = { publicKey: b64url(pub), jwk: (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey };
      this.sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('vapid', ?)", JSON.stringify(stored));
    }
    const privateKey = await crypto.subtle.importKey("jwk", stored.jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    return { publicKey: stored.publicKey, privateKey };
  }

  async publicKey(): Promise<string> {
    return (await this.vapid()).publicKey;
  }

  subscribe(username: string, sub: { endpoint: string; p256dh: string; auth: string }) {
    let url: URL;
    try {
      url = new URL(sub.endpoint);
    } catch {
      throw new HttpError(400, "通知の登録先が正しくありません");
    }
    if (url.protocol !== "https:") throw new HttpError(400, "通知の登録先が正しくありません");
    if (fromB64url(sub.p256dh).length !== 65 || fromB64url(sub.auth).length !== 16) {
      throw new HttpError(400, "通知の鍵が正しくありません");
    }
    this.sql.exec(
      "INSERT OR REPLACE INTO push_subscriptions (endpoint, username, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)",
      sub.endpoint, username, sub.p256dh, sub.auth, Date.now(),
    );
  }

  unsubscribe(username: string, endpoint: string) {
    this.sql.exec("DELETE FROM push_subscriptions WHERE endpoint = ? AND username = ?", endpoint, username);
  }

  removeMember(username: string) {
    this.sql.exec("DELETE FROM push_subscriptions WHERE username = ?", username);
  }

  // usernames の人の、登録済みのすべての端末に送る。送れた端末の数を返す
  async send(usernames: string[], message: PushMessage, origin: string): Promise<number> {
    const subs = this.sql
      .exec<SubscriptionRow>("SELECT * FROM push_subscriptions WHERE username IN (SELECT value FROM json_each(?))", JSON.stringify(usernames))
      .toArray();
    if (!subs.length) return 0;
    const { publicKey, privateKey } = await this.vapid();
    const payload = enc.encode(JSON.stringify(message));
    const jwts = new Map<string, string>();

    const results = await Promise.allSettled(subs.map(async (s) => {
      const aud = new URL(s.endpoint).origin;
      let jwt = jwts.get(aud);
      if (!jwt) {
        const head = b64url(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
        const claims = b64url(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: origin })));
        const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, enc.encode(`${head}.${claims}`)));
        jwt = `${head}.${claims}.${b64url(sig)}`;
        jwts.set(aud, jwt);
      }
      const body = await encrypt(payload, fromB64url(s.p256dh), fromB64url(s.auth));
      const res = await fetch(s.endpoint, {
        method: "POST",
        headers: {
          Authorization: `vapid t=${jwt}, k=${publicKey}`,
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
          TTL: String(24 * 3600),
          Urgency: "normal",
        },
        body,
      });
      await res.body?.cancel();
      // 通知を止めた端末・期限切れの登録は消す
      if (res.status === 404 || res.status === 410) {
        this.sql.exec("DELETE FROM push_subscriptions WHERE endpoint = ?", s.endpoint);
      }
      if (!res.ok) throw new Error(`push ${res.status}`);
    }));
    for (const r of results) if (r.status === "rejected") console.warn("通知の送信に失敗", r.reason);
    return results.filter((r) => r.status === "fulfilled").length;
  }

  // この人の端末が登録されているか
  count(username: string): number {
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM push_subscriptions WHERE username = ?", username).one().n;
  }
}
