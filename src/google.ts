// Google 連携：1 つの Google アカウントで接続し、選んだカレンダーの予定を読み書きする。
// 予定そのものはアプリに保存せず、毎回 Google Calendar API から取得する。
// 写真は同じアカウントの Google ドライブに保存し、予定の写真は予定の添付ファイルにもする。

import { randomHex } from "./auth";
import type { Env } from "./env";
import { type CalendarEvent, type EventInput, type GoogleStatus, HttpError, TIME_ZONE } from "./model";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const API = "https://www.googleapis.com/calendar/v3";
const DRIVE_API = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const CALENDAR_SCOPES = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.readonly",
];
// このアプリが作ったファイルだけを扱える権限（ドライブの他のファイルは見えない）
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const SCOPES = [...CALENDAR_SCOPES, DRIVE_SCOPE];
const STATE_TTL_MS = 10 * 60 * 1000;
const PHOTO_FOLDER_NAME = "2人の予定 の写真";

// 予定が「誰の予定か」を Google の予定に書き込むときのキー（ユーザー名をカンマ区切り。古い予定は ALL）
const MEMBER_KEY = "tasklistMember";
// 予定に登録した URL を書き込むキー
const LINK_KEY = "tasklistLink";
// 予定の分類 ID を書き込むキー
const CATEGORY_KEY = "tasklistCategory";
// 毎年の繰り返し予定の印。一覧（singleEvents）の 1 回分には繰り返しの規則が来ないので、
// 親の予定に書いておき、1 回分にも引き継がれるようにする
const YEARLY_KEY = "tasklistYearly";
const isYearly = (recurrence: string[]) => recurrence.some((r) => /^RRULE[;:].*FREQ=YEARLY/.test(r));

// メンバーの色 → Google カレンダーの予定の色（colorId）
const GOOGLE_COLOR_ID: Record<string, string> = {
  gray: "8", red: "11", orange: "6", yellow: "5", green: "10",
  teal: "7", blue: "9", purple: "3", pink: "4",
};

type Connection = {
  refresh_token: string;
  account: string;
  calendar_id: string;
  calendar_name: string;
  scopes: string;
  photo_folder_id: string | null;
};

type GoogleDateTime = { date?: string; dateTime?: string; timeZone?: string };
type Attachment = { fileUrl: string; fileId?: string; title?: string; mimeType?: string };
type GoogleEvent = {
  id: string;
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  start: GoogleDateTime;
  end: GoogleDateTime;
  htmlLink?: string;
  source?: { url: string; title: string };
  recurringEventId?: string;
  colorId?: string;
  recurrence?: string[];
  attachments?: Attachment[];
  extendedProperties?: { private?: Record<string, string>; shared?: Record<string, string> };
};

export const redirectUri = (origin: string) => `${origin}/api/google/callback`;

// "YYYY-MM-DD" に日数を足す
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// ISO 日時を TIME_ZONE の "YYYY-MM-DDTHH:MM" にする
const localFormat = new Intl.DateTimeFormat("sv-SE", {
  timeZone: TIME_ZONE,
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const toLocal = (iso: string) => localFormat.format(new Date(iso)).replace(" ", "T");

// TIME_ZONE の 0 時を表す RFC3339 文字列（timeMin / timeMax 用）
function zonedMidnight(date: string): string {
  const guess = new Date(`${date}T00:00:00Z`);
  const shown = new Date(`${toLocal(guess.toISOString())}:00Z`);
  return new Date(guess.getTime() - (shown.getTime() - guess.getTime())).toISOString();
}

export class GoogleCalendar {
  private accessToken: { value: string; expiresAt: number } | null = null;
  private refreshing: Promise<string> | null = null;

  constructor(private sql: SqlStorage, private env: Env) {}

  static migrate(sql: SqlStorage) {
    sql.exec(`
      CREATE TABLE google (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        refresh_token TEXT NOT NULL,
        account TEXT NOT NULL,
        calendar_id TEXT NOT NULL,
        calendar_name TEXT NOT NULL,
        connected_by TEXT NOT NULL,
        connected_at INTEGER NOT NULL
      )
    `);
    sql.exec(`
      CREATE TABLE oauth_states (
        state TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `);
  }

  // v4: 許可された権限と、写真を入れるドライブのフォルダを覚える
  static migratePhotos(sql: SqlStorage) {
    sql.exec("ALTER TABLE google ADD COLUMN scopes TEXT NOT NULL DEFAULT ''");
    sql.exec("ALTER TABLE google ADD COLUMN photo_folder_id TEXT");
  }

  private get configured(): boolean {
    return Boolean(this.env.GOOGLE_CLIENT_ID && this.env.GOOGLE_CLIENT_SECRET);
  }

  private connection(): Connection | null {
    return this.sql.exec<Connection>("SELECT * FROM google WHERE id = 1").toArray()[0] ?? null;
  }

  private requireConnection(): Connection {
    const c = this.connection();
    if (!c) throw new HttpError(409, "Google カレンダーが接続されていません。「設定」から接続してください");
    return c;
  }

  status(): GoogleStatus {
    const c = this.connection();
    return {
      configured: this.configured,
      connected: c !== null,
      photos: c !== null && c.scopes.split(" ").includes(DRIVE_SCOPE),
      photoFolderUrl: c?.photo_folder_id ? `https://drive.google.com/drive/folders/${encodeURIComponent(c.photo_folder_id)}` : null,
      account: c?.account ?? null,
      calendarId: c?.calendar_id ?? null,
      calendarName: c?.calendar_name ?? null,
    };
  }

  // ---- OAuth ----

  authUrl(origin: string, username: string): string {
    if (!this.configured) {
      throw new HttpError(500, "GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET が設定されていません");
    }
    const state = randomHex(16);
    const now = Date.now();
    this.sql.exec("DELETE FROM oauth_states WHERE expires_at <= ?", now);
    this.sql.exec(
      "INSERT INTO oauth_states (state, username, expires_at) VALUES (?, ?, ?)",
      state, username, now + STATE_TTL_MS,
    );
    const params = new URLSearchParams({
      client_id: this.env.GOOGLE_CLIENT_ID!,
      redirect_uri: redirectUri(origin),
      response_type: "code",
      scope: SCOPES.join(" "),
      access_type: "offline",
      prompt: "consent", // 毎回 refresh_token を受け取るため
      include_granted_scopes: "true",
      state,
    });
    return `${AUTH_URL}?${params}`;
  }

  async handleCallback(origin: string, code: string, state: string, username: string) {
    const row = this.sql
      .exec<{ username: string; expires_at: number }>("SELECT * FROM oauth_states WHERE state = ?", state)
      .toArray()[0];
    this.sql.exec("DELETE FROM oauth_states WHERE state = ?", state);
    if (!row || row.expires_at <= Date.now() || row.username !== username) {
      throw new HttpError(400, "接続の手続きが無効か期限切れです。もう一度お試しください");
    }

    const token = await this.tokenRequest({
      code,
      redirect_uri: redirectUri(origin),
      grant_type: "authorization_code",
    });
    if (!token.refresh_token) throw new HttpError(502, "Google から refresh token を受け取れませんでした");
    this.accessToken = { value: token.access_token, expiresAt: Date.now() + (token.expires_in - 60) * 1000 };

    // 写真（ドライブ）の権限は外されても接続はできる。カレンダーの権限は必須
    const scopes = (token.scope ?? "").split(" ");
    if (!CALENDAR_SCOPES.every((s) => scopes.includes(s))) {
      throw new HttpError(400, "カレンダーへのアクセスが許可されませんでした。すべての項目にチェックを入れて接続してください");
    }

    // 再接続のときは、選んでいたカレンダーと写真フォルダを引き継ぐ
    const prev = this.connection();
    const calendars = await this.listCalendars(token.access_token);
    const primary = calendars.find((c) => c.primary) ?? calendars[0];
    if (!primary) throw new HttpError(502, "書き込みできるカレンダーが見つかりません");
    const account = calendars.find((c) => c.primary)?.id ?? "Google アカウント";
    const sameAccount = prev?.account === account;
    const calendar = (sameAccount && calendars.find((c) => c.id === prev.calendar_id)) || primary;

    this.sql.exec("DELETE FROM google");
    this.sql.exec(
      `INSERT INTO google (id, refresh_token, account, calendar_id, calendar_name, connected_by, connected_at, scopes, photo_folder_id)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)`,
      token.refresh_token, account, calendar.id, calendar.name, username, Date.now(),
      scopes.join(" "), sameAccount ? prev.photo_folder_id : null,
    );
  }

  async disconnect() {
    const c = this.connection();
    this.sql.exec("DELETE FROM google");
    this.accessToken = null;
    if (c) {
      // 取り消しに失敗しても、アプリ側の接続は解除する
      await fetch(REVOKE_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: c.refresh_token }),
      }).catch(() => {});
    }
  }

  private async tokenRequest(params: Record<string, string>) {
    const res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.env.GOOGLE_CLIENT_ID!,
        client_secret: this.env.GOOGLE_CLIENT_SECRET!,
        ...params,
      }),
    });
    const body = await res.json<{
      access_token?: string; expires_in?: number; refresh_token?: string; scope?: string; error?: string;
    }>();
    if (!res.ok || !body.access_token) {
      if (body.error === "invalid_grant" && params.grant_type === "refresh_token") {
        // パスワード変更・アクセス取り消し・テスト中アプリの 7 日期限などで無効になった
        this.sql.exec("DELETE FROM google");
        throw new HttpError(409, "Google との接続が切れました。「設定」からもう一度接続してください");
      }
      throw new HttpError(502, `Google の認証に失敗しました（${body.error ?? res.status}）`);
    }
    return { ...body, access_token: body.access_token, expires_in: body.expires_in ?? 3600 };
  }

  private async token(): Promise<string> {
    if (this.accessToken && this.accessToken.expiresAt > Date.now()) return this.accessToken.value;
    const c = this.requireConnection();
    this.refreshing ??= this.tokenRequest({ refresh_token: c.refresh_token, grant_type: "refresh_token" })
      .then((t) => {
        this.accessToken = { value: t.access_token, expiresAt: Date.now() + (t.expires_in - 60) * 1000 };
        return t.access_token;
      })
      .finally(() => (this.refreshing = null));
    return this.refreshing;
  }

  // Google API を呼ぶ。失敗したらアプリ向けのエラーにする
  private async request(
    url: string,
    init: RequestInit = {},
    opts: { accessToken?: string; notFound?: string } = {},
  ): Promise<Response> {
    const res = await fetch(url, {
      ...init,
      headers: { ...init.headers, Authorization: `Bearer ${opts.accessToken ?? (await this.token())}` },
    });
    if (res.ok) return res;

    const data = await res.json<{ error?: { message?: string; errors?: { reason?: string }[] } }>().catch(() => ({}) as {
      error?: undefined;
    });
    const reason = data.error?.errors?.[0]?.reason;
    if (res.status === 401) this.accessToken = null;
    if (res.status === 404 || res.status === 410) throw new HttpError(404, opts.notFound ?? "見つかりません");
    if (res.status === 403 && (reason === "insufficientPermissions" || /insufficient/i.test(data.error?.message ?? ""))) {
      throw new HttpError(403, "Google の権限が足りません。「設定」から Google アカウントをもう一度接続してください");
    }
    if (res.status === 403 && reason === "storageQuotaExceeded") {
      throw new HttpError(507, "Google ドライブの容量がいっぱいです");
    }
    if (res.status === 429 || (res.status === 403 && /rateLimitExceeded|quotaExceeded/.test(reason ?? ""))) {
      throw new HttpError(429, "Google の利用制限に達しました。しばらくしてからもう一度お試しください");
    }
    if (res.status === 403) throw new HttpError(403, "このカレンダーを変更する権限がありません");
    throw new HttpError(502, `Google のエラー: ${data.error?.message ?? res.status}`);
  }

  private async call<T>(method: string, path: string, body?: unknown, accessToken?: string): Promise<T> {
    const res = await this.request(
      path.startsWith("https://") ? path : `${API}${path}`,
      {
        method,
        headers: body === undefined ? {} : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      { accessToken, notFound: "予定が見つかりません（削除された可能性があります）" },
    );
    return res.status === 204 ? (undefined as T) : res.json<T>();
  }

  // ---- カレンダーの選択 ----

  async listCalendars(accessToken?: string) {
    const data = await this.call<{
      items?: { id: string; summary: string; summaryOverride?: string; primary?: boolean }[];
    }>("GET", "/users/me/calendarList?minAccessRole=writer", undefined, accessToken);
    return (data.items ?? []).map((c) => ({
      id: c.id,
      name: c.summaryOverride ?? c.summary,
      primary: Boolean(c.primary),
    }));
  }

  async selectCalendar(id: string): Promise<GoogleStatus> {
    this.requireConnection();
    const cal = (await this.listCalendars()).find((c) => c.id === id);
    if (!cal) throw new HttpError(400, "そのカレンダーは使えません（書き込み権限が必要です）");
    this.sql.exec("UPDATE google SET calendar_id = ?, calendar_name = ? WHERE id = 1", cal.id, cal.name);
    return this.status();
  }

  // ---- 予定 ----

  // supportsAttachments を付けないと、更新のときに添付ファイル（写真）が外れることがある
  private eventsPath(id?: string, attachments = false) {
    const cal = encodeURIComponent(this.requireConnection().calendar_id);
    const path = `/calendars/${cal}/events${id === undefined ? "" : `/${encodeURIComponent(id)}`}`;
    return attachments ? `${path}?supportsAttachments=true` : path;
  }

  private toEvent(g: GoogleEvent): CalendarEvent {
    const allDay = Boolean(g.start.date);
    return {
      id: g.id,
      title: g.summary ?? "（タイトルなし）",
      allDay,
      start: allDay ? g.start.date! : toLocal(g.start.dateTime!),
      // Google の終日予定の終了日は「翌日」なので、アプリでは最終日にそろえる
      end: allDay ? addDays(g.end.date!, -1) : toLocal(g.end.dateTime!),
      location: g.location ?? "",
      link: g.extendedProperties?.private?.[LINK_KEY] ?? g.source?.url ?? "",
      category: g.extendedProperties?.private?.[CATEGORY_KEY] ?? "",
      note: g.description ?? "",
      members: (g.extendedProperties?.private?.[MEMBER_KEY] ?? "").split(",").filter(Boolean),
      recurring: Boolean(g.recurringEventId),
      yearly: g.extendedProperties?.private?.[YEARLY_KEY] === "1" || isYearly(g.recurrence ?? []),
      url: g.htmlLink ?? null,
    };
  }

  // from〜to（どちらも含む、YYYY-MM-DD）にかかる予定
  async events(from: string, to: string): Promise<CalendarEvent[]> {
    const items: GoogleEvent[] = [];
    let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({
        timeMin: zonedMidnight(from),
        timeMax: zonedMidnight(addDays(to, 1)),
        singleEvents: "true",
        orderBy: "startTime",
        timeZone: TIME_ZONE,
        maxResults: "2500",
      });
      if (pageToken) params.set("pageToken", pageToken);
      const page = await this.call<{ items?: GoogleEvent[]; nextPageToken?: string }>(
        "GET", `${this.eventsPath()}?${params}`,
      );
      items.push(...(page.items ?? []));
      pageToken = page.nextPageToken;
    } while (pageToken);
    return items.filter((g) => g.status !== "cancelled" && g.start).map((g) => this.toEvent(g));
  }

  // 文字で予定を探す（過去 5 年〜先 3 年。多すぎるときは件数を絞る）
  async searchEvents(query: string): Promise<{ events: CalendarEvent[]; truncated: boolean }> {
    const year = Number(toLocal(new Date().toISOString()).slice(0, 4));
    const items: GoogleEvent[] = [];
    let pageToken: string | undefined;
    let pages = 0;
    do {
      const params = new URLSearchParams({
        q: query,
        timeMin: zonedMidnight(`${year - 5}-01-01`),
        timeMax: zonedMidnight(`${year + 4}-01-01`),
        singleEvents: "true",
        orderBy: "startTime",
        timeZone: TIME_ZONE,
        maxResults: "250",
      });
      if (pageToken) params.set("pageToken", pageToken);
      const page = await this.call<{ items?: GoogleEvent[]; nextPageToken?: string }>(
        "GET", `${this.eventsPath()}?${params}`,
      );
      items.push(...(page.items ?? []));
      pageToken = page.nextPageToken;
    } while (pageToken && ++pages < 4);
    return {
      events: items.filter((g) => g.status !== "cancelled" && g.start).map((g) => this.toEvent(g)),
      truncated: Boolean(pageToken),
    };
  }

  private applyInput(g: Partial<GoogleEvent>, input: EventInput, memberColor: string | null) {
    g.summary = input.title;
    g.location = input.location;
    g.description = input.note;
    g.start = input.allDay ? { date: input.start } : { dateTime: `${input.start}:00`, timeZone: TIME_ZONE };
    g.end = input.allDay ? { date: addDays(input.end, 1) } : { dateTime: `${input.end}:00`, timeZone: TIME_ZONE };
    // 繰り返しは指定したときだけ書き込む（指定しなければ Google 側の設定をそのまま残す）
    if (input.recurrence?.length) g.recurrence = input.recurrence;
    g.extendedProperties = {
      ...g.extendedProperties,
      private: { ...g.extendedProperties?.private, [MEMBER_KEY]: input.members.join(",") },
    };
    // URL はアプリ用の項目と、Google の「作成元」（source）の両方に入れる
    if (input.link) {
      g.extendedProperties.private![LINK_KEY] = input.link;
      g.source = { url: input.link, title: input.title };
    } else {
      delete g.extendedProperties.private![LINK_KEY];
      delete g.source;
    }
    if (input.recurrence?.length) {
      if (isYearly(input.recurrence)) g.extendedProperties.private![YEARLY_KEY] = "1";
      else delete g.extendedProperties.private![YEARLY_KEY];
    }
    if (input.category) g.extendedProperties.private![CATEGORY_KEY] = input.category;
    else delete g.extendedProperties.private![CATEGORY_KEY];
    // 1 人の予定はその人（分類があれば分類）の色、複数人の予定は Google の既定色
    if (memberColor) g.colorId = GOOGLE_COLOR_ID[memberColor];
    else delete g.colorId;
  }

  async createEvent(input: EventInput, memberColor: string | null): Promise<CalendarEvent> {
    const g: Partial<GoogleEvent> = {};
    this.applyInput(g, input, memberColor);
    return this.toEvent(await this.call<GoogleEvent>("POST", this.eventsPath(), g));
  }

  // 参加者などアプリで扱わない項目を消さないよう、取得してから書き戻す
  async updateEvent(id: string, input: EventInput, memberColor: string | null): Promise<CalendarEvent> {
    const g = await this.call<GoogleEvent>("GET", this.eventsPath(id));
    if (input.recurrence?.length && g.recurringEventId) {
      throw new HttpError(400, "繰り返し予定の 1 回分には、繰り返しを設定できません");
    }
    this.applyInput(g, input, memberColor);
    return this.toEvent(await this.call<GoogleEvent>("PUT", this.eventsPath(id, true), g));
  }

  async deleteEvent(id: string) {
    await this.call<void>("DELETE", this.eventsPath(id));
  }

  // 予定の添付ファイルを書き換える（Google カレンダーからも写真が見えるように）
  async updateAttachments(eventId: string, change: (list: Attachment[]) => Attachment[]) {
    const g = await this.call<GoogleEvent>("GET", this.eventsPath(eventId));
    // 添付ファイルは 25 個まで
    const attachments = change(g.attachments ?? []).slice(0, 25);
    await this.call<GoogleEvent>("PATCH", this.eventsPath(eventId, true), { attachments });
  }

  // ---- 写真（Google ドライブ） ----

  private requirePhotos(): Connection {
    const c = this.requireConnection();
    if (!c.scopes.split(" ").includes(DRIVE_SCOPE)) {
      throw new HttpError(409, "写真を使うには、「設定」から Google アカウントをもう一度接続し、ドライブへのアクセスを許可してください");
    }
    return c;
  }

  private async photoFolder(): Promise<string> {
    const c = this.requirePhotos();
    if (c.photo_folder_id) return c.photo_folder_id;
    const res = await this.request(`${DRIVE_API}/files?fields=id`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: PHOTO_FOLDER_NAME, mimeType: "application/vnd.google-apps.folder" }),
    });
    const { id } = await res.json<{ id: string }>();
    this.sql.exec("UPDATE google SET photo_folder_id = ? WHERE id = 1", id);
    return id;
  }

  async uploadPhoto(bytes: ArrayBuffer, contentType: string, name: string): Promise<{ id: string; url: string }> {
    const upload = async (folder: string) => {
      const boundary = `photo-${randomHex(12)}`;
      const meta = JSON.stringify({ name, parents: [folder], mimeType: contentType });
      const body = new Blob([
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n`,
        `--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`,
        bytes,
        `\r\n--${boundary}--`,
      ]);
      const res = await this.request(
        `${DRIVE_UPLOAD}/files?uploadType=multipart&fields=id,webViewLink`,
        { method: "POST", headers: { "Content-Type": `multipart/related; boundary=${boundary}` }, body },
        { notFound: "写真フォルダが見つかりません" },
      );
      const file = await res.json<{ id: string; webViewLink: string }>();
      return { id: file.id, url: file.webViewLink };
    };
    try {
      return await upload(await this.photoFolder());
    } catch (e) {
      // フォルダがドライブから消されていたら作り直す
      if (!(e instanceof HttpError) || e.status !== 404) throw e;
      this.sql.exec("UPDATE google SET photo_folder_id = NULL WHERE id = 1");
      return upload(await this.photoFolder());
    }
  }

  async downloadPhoto(fileId: string): Promise<Response> {
    this.requirePhotos();
    return this.request(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media`, {}, {
      notFound: "写真が見つかりません（Google ドライブから削除された可能性があります）",
    });
  }

  // 完全には消さず、ドライブのゴミ箱に移す（30 日間は戻せる）
  async trashPhoto(fileId: string) {
    this.requirePhotos();
    try {
      await this.request(`${DRIVE_API}/files/${encodeURIComponent(fileId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ trashed: true }),
      });
    } catch (e) {
      // すでにドライブから消えていれば、それでよい
      if (!(e instanceof HttpError) || e.status !== 404) throw e;
    }
  }
}
