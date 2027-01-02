import { searchPlaces } from "./places";
import { SESSION_COOKIE, clearSessionCookie, readCookie, sessionCookie } from "./auth";
import { ALL, type BirthdayInput, type EventInput, HttpError, type Photo, TAG_COLORS, type TaskPatch } from "./model";
import { CHUNK_BYTES, MAX_LARGE_VIDEO_BYTES, MAX_PHOTO_BYTES, MAX_VIDEO_BYTES, MEDIA_TYPES, VIDEO_TYPES } from "./photos";
import { describe, type HistoryEntry } from "./history";
import { REMINDER_CODES } from "./reminders";
import type { TaskStore } from "./store";

const json = (data: unknown, status = 200, setCookie?: string) =>
  Response.json(data, { status, headers: setCookie ? { "Set-Cookie": setCookie } : {} });
const noContent = () => new Response(null, { status: 204 });
const bad = (message: string) => new HttpError(400, message);

function parseText(v: unknown, label: string, max: number): string {
  if (typeof v !== "string" || !v.trim()) throw bad(`${label}を入力してください`);
  if (v.trim().length > max) throw bad(`${label}は${max}文字以内にしてください`);
  return v.trim();
}

function parseUsername(v: unknown): string {
  if (typeof v !== "string" || !/^[a-zA-Z0-9_-]{2,20}$/.test(v.trim())) {
    throw bad("ユーザー名は半角英数字と _ - の 2〜20 文字にしてください");
  }
  return v.trim().toLowerCase();
}

function parsePin(v: unknown, label = "PIN"): string {
  if (typeof v !== "string" || !/^\d{4,8}$/.test(v)) throw bad(`${label}は 4〜8 桁の数字にしてください`);
  return v;
}

function parseDue(v: unknown): string | null {
  if (v === null || v === "" || v === undefined) return null;
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw bad("期限は YYYY-MM-DD 形式です");
  return v;
}

function parseAssignee(v: unknown): string {
  if (typeof v !== "string" || !v) throw bad("担当者を指定してください");
  return v === ALL ? ALL : v.toLowerCase();
}

function parseColor(v: unknown): string {
  if (typeof v !== "string" || !TAG_COLORS.includes(v)) throw bad("色の指定が正しくありません");
  return v;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

function parseDate(v: unknown, label: string): string {
  if (typeof v !== "string" || !DATE_RE.test(v) || Number.isNaN(Date.parse(v))) {
    throw bad(`${label}は YYYY-MM-DD 形式です`);
  }
  return v;
}

function parseOptionalText(v: unknown, label: string, max: number): string {
  if (v === undefined || v === null) return "";
  if (typeof v !== "string") throw bad(`${label}は文字列です`);
  if (v.length > max) throw bad(`${label}は${max}文字以内にしてください`);
  return v.trim();
}

function parseEvent(b: Record<string, unknown>, me: string): EventInput {
  const allDay = b.allDay === true;
  const re = allDay ? DATE_RE : DATETIME_RE;
  const format = allDay ? "YYYY-MM-DD" : "YYYY-MM-DDTHH:MM";
  for (const [key, label] of [["start", "開始"], ["end", "終了"]] as const) {
    if (typeof b[key] !== "string" || !re.test(b[key]) || Number.isNaN(Date.parse(b[key]))) {
      throw bad(`${label}は ${format} 形式です`);
    }
  }
  const start = b.start as string;
  const end = b.end as string;
  if (allDay ? end < start : end <= start) throw bad("終了は開始より後にしてください");
  return {
    title: parseText(b.title, "予定のタイトル", 200),
    allDay,
    start,
    end,
    location: parseOptionalText(b.location, "場所", 300),
    link: parseLink(b.link),
    note: parseOptionalText(b.note, "メモ", 4000),
    members: b.members === undefined ? [me] : parseMembers(b.members),
    category: parseOptionalText(b.category, "分類", 100),
    recurrence: parseRecurrence(b.recurrence),
    reminders: parseReminders(b.reminders, allDay),
  };
}

// 予定の前のお知らせ。終日の予定には「何分前」を付けられないので外す
function parseReminders(v: unknown, allDay: boolean): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || !v.every((s) => REMINDER_CODES.includes(s))) throw bad("お知らせの指定が正しくありません");
  return REMINDER_CODES.filter((c) => v.includes(c) && !(allDay && /^\d+$/.test(c)));
}

// 繰り返しの指定（iCalendar の RRULE / EXDATE / RDATE の行）
function parseRecurrence(v: unknown): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > 200 || !v.every((s) => typeof s === "string" && s.length <= 1000 && /^(RRULE|EXDATE|RDATE)[;:]/.test(s))) {
    throw bad("繰り返しの指定が正しくありません");
  }
  return v as string[];
}

function parseLink(v: unknown): string {
  const link = parseOptionalText(v, "URL", 1000);
  if (!link) return "";
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    throw bad("URL は https:// から始まる形で入力してください");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw bad("URL は https:// から始まる形で入力してください");
  return url.href;
}

function parseMembers(v: unknown): string[] {
  if (!Array.isArray(v) || !v.every((s) => typeof s === "string" && s && s !== ALL)) {
    throw bad("誰の予定かを選んでください");
  }
  const members = [...new Set((v as string[]).map((s) => s.toLowerCase()))];
  if (members.length === 0) throw bad("誰の予定かを 1 人以上選んでください");
  return members;
}

// 誕生日の入力。partial なら送られてきた項目だけを確かめる
function parseBirthday(b: Record<string, unknown>, partial: boolean): Partial<BirthdayInput> {
  const out: Partial<BirthdayInput> = {};
  const has = (k: string) => !partial || k in b;
  if (has("name")) out.name = parseText(b.name, "名前", 50);
  if (has("month") || has("day")) {
    const month = b.month;
    const day = b.day;
    if (!Number.isInteger(month) || !Number.isInteger(day)) throw bad("誕生日の月と日を選んでください");
    // 2/29 も登録できるよう、うるう年で日付を確かめる
    const d = new Date(Date.UTC(2000, (month as number) - 1, day as number));
    if (d.getUTCMonth() !== (month as number) - 1 || d.getUTCDate() !== day) throw bad("誕生日の日付が正しくありません");
    out.month = month as number;
    out.day = day as number;
  }
  if (has("year")) {
    const y = b.year ?? null;
    const thisYear = new Date().getUTCFullYear();
    if (y !== null && (!Number.isInteger(y) || (y as number) < 1900 || (y as number) > thisYear)) {
      throw bad(`生まれた年は 1900〜${thisYear} の数字にしてください`);
    }
    out.year = y as number | null;
  }
  if (has("visible")) {
    if (b.visible === undefined && !partial) out.visible = true;
    else if (typeof b.visible !== "boolean") throw bad("visible は true / false です");
    else out.visible = b.visible;
  }
  return out;
}

function parseTagIds(v: unknown): string[] {
  if (!Array.isArray(v) || !v.every((s) => typeof s === "string")) throw bad("tags は文字列の配列です");
  return [...new Set(v as string[])];
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  try {
    const body = await req.json();
    if (typeof body === "object" && body !== null && !Array.isArray(body)) {
      return body as Record<string, unknown>;
    }
  } catch {}
  throw bad("リクエストの形式が正しくありません");
}

// 分類のメンバーごとの色 { ユーザー名: 色 | null }（null はその人の色に戻す）
function parseCategoryColors(v: unknown): Record<string, string | null> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw bad("分類の色の形式が正しくありません");
  return Object.fromEntries(Object.entries(v).map(([member, color]) => [
    member.toLowerCase(),
    color === null || color === "" ? null : parseColor(color),
  ]));
}

// 予定の「誰の予定か」と分類を確かめ、Google の予定に付ける色を返す
// 1 人だけの予定はその人の色（分類があれば分類の色）、複数人の予定は「複数人の予定の色」（未設定なら Google の既定色）
function memberColor(store: TaskStore, input: EventInput): string | null {
  const found = input.members.map((u) => store.member(u));
  if (found.some((m) => !m)) throw bad("メンバーがいません");
  if (input.category) {
    const category = store.category(input.category);
    if (!category) throw bad("分類が見つかりません");
    if (found.length !== 1) throw bad("分類は、1 人の予定にだけ付けられます");
    return category.colors[found[0]!.username] ?? found[0]!.color;
  }
  return found.length === 1 ? found[0]!.color : store.sharedColor();
}

const redirect = (location: string) => new Response(null, { status: 302, headers: { Location: location } });

// Google から戻ってきたときの処理。結果は画面に戻して表示する
async function googleCallback(url: URL, store: TaskStore, me: string): Promise<Response> {
  const back = (params: Record<string, string>) => redirect(`/?${new URLSearchParams(params)}#settings`);
  const error = url.searchParams.get("error");
  if (error) {
    return back({ google_error: error === "access_denied" ? "Google での許可がキャンセルされました" : error });
  }
  try {
    await store.google.handleCallback(
      url.origin,
      url.searchParams.get("code") ?? "",
      url.searchParams.get("state") ?? "",
      me,
    );
    await store.reminders.changed(url.origin);
    return back({ google: "connected" });
  } catch (e) {
    if (e instanceof HttpError) return back({ google_error: e.message });
    throw e;
  }
}

// 予定の追加・変更・削除を、した人以外のメンバーの端末に通知する（写真・動画は通知しない）
async function notify(store: TaskStore, entry: HistoryEntry | null, origin: string) {
  if (!entry) return;
  const others = store.members().map((m) => m.username).filter((u) => u !== entry.actor);
  const nameOf = (u: string) => store.member(u)?.name ?? u;
  try {
    await store.push.send(others, { ...describe(entry, nameOf), tag: `event-${entry.eventId}`, url: "/?view=history" }, origin);
  } catch (e) {
    console.warn("通知の送信に失敗", e);
  }
}

// 写真・動画の付け外しを履歴に残す（予定の名前は Google から取る。取れなければ日付だけ）
async function recordPhoto(store: TaskStore, actor: string, action: "photo_add" | "photo_remove", photo: Photo) {
  if (!photo.eventId) return;
  const ev = await store.google.getEvent(photo.eventId).catch(() => null);
  const fallback = {
    title: "", allDay: true, start: photo.day, end: photo.day, location: "", note: "", members: [], link: "",
    category: "", recurring: false,
  };
  store.history.record(actor, action, photo.eventId, null, ev ?? fallback, 1);
}

export async function handleApi(req: Request, store: TaskStore): Promise<Response> {
  const url = new URL(req.url);
  const [, resource, rawId, ...rest] = url.pathname.split("/").filter(Boolean);
  if (rest.length > 0) throw new HttpError(404, "not found");
  const id = rawId === undefined ? undefined : decodeURIComponent(rawId);
  const method = req.method;

  // 他サイトからのフォーム送信（CSRF）を防ぐため、更新系は JSON に限定する。
  // 写真のアップロードだけは画像そのもの（フォームからは送れない Content-Type）を受け付ける
  const contentType = req.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() ?? "";
  const isPhotoUpload = resource === "photos" && id === undefined && method === "POST";
  // 大きな動画のかたまり（application/octet-stream もフォームからは送れない）
  const isChunkUpload = resource === "photo-uploads" && id !== undefined && method === "PUT";
  const badType = isPhotoUpload
    ? !MEDIA_TYPES.includes(contentType)
    : isChunkUpload
      ? contentType !== "application/octet-stream"
      : method !== "GET" && contentType !== "application/json";
  if (badType) {
    await req.body?.pipeTo(new WritableStream()).catch(() => {}); // 読み切らずに応答すると接続が切れる
    throw new HttpError(415, isPhotoUpload ? "写真（JPEG / PNG / WebP / GIF）か動画（MP4 / MOV / WebM）を選んでください" : "Content-Type は application/json にしてください");
  }

  const token = readCookie(req, SESSION_COOKIE);

  // ---- ログイン不要 ----
  switch (resource) {
    case "session":
      if (method === "GET") {
        const me = await store.sessionUser(token);
        return json({ setupRequired: !store.hasMembers(), me: me?.username ?? null });
      }
      break;

    case "setup":
      if (method === "POST") {
        const b = await readBody(req);
        const newToken = await store.setup(
          parseUsername(b.username),
          parseText(b.name, "表示名", 50),
          parsePin(b.pin),
        );
        return json({ ok: true }, 200, sessionCookie(newToken));
      }
      break;

    case "login":
      if (method === "POST") {
        const b = await readBody(req);
        const username = typeof b.username === "string" ? b.username.trim().toLowerCase() : "";
        const pin = typeof b.pin === "string" ? b.pin : "";
        return json({ ok: true }, 200, sessionCookie(await store.login(username, pin)));
      }
      break;

    case "logout":
      if (method === "POST") {
        await store.logout(token);
        return json({ ok: true }, 200, clearSessionCookie());
      }
      break;
  }

  // ---- ここから先はログインが必要 ----
  const me = await store.sessionUser(token);
  if (!me) {
    // 画面遷移で来るものは、JSON ではなくトップに戻す
    if (resource === "google" && method === "GET" && (id === "connect" || id === "callback")) return redirect("/");
    throw new HttpError(401, "ログインしてください");
  }

  switch (resource) {
    case "state":
      if (id === undefined && method === "GET") {
        return json({
          me: me.username,
          members: store.members(),
          tags: store.tags(),
          tasks: store.tasks(),
          birthdays: store.birthdays.list(),
          categories: store.categories(),
          sharedColor: store.sharedColor(),
          google: store.google.status(),
        });
      }
      break;

    case "google":
      if (id === "connect" && method === "GET") {
        try {
          return redirect(store.google.authUrl(url.origin, me.username));
        } catch (e) {
          if (e instanceof HttpError) return redirect(`/?${new URLSearchParams({ google_error: e.message })}`);
          throw e;
        }
      }
      if (id === "callback" && method === "GET") return googleCallback(url, store, me.username);
      if (id === "calendars" && method === "GET") return json(await store.google.listCalendars());
      if (id === "calendar" && method === "POST") {
        const b = await readBody(req);
        if (typeof b.id !== "string" || !b.id) throw bad("カレンダーを指定してください");
        const status = await store.google.selectCalendar(b.id);
        await store.reminders.changed(url.origin);
        return json(status);
      }
      if (id === "disconnect" && method === "POST") {
        await store.google.disconnect();
        return noContent();
      }
      break;

    case "places":
      // 場所の候補: GET /api/places?q=
      if (id === undefined && method === "GET") {
        const q = (url.searchParams.get("q") ?? "").trim();
        if (!q || q.length > 100) throw bad("検索する文字は 1〜100 文字にしてください");
        return json(await searchPlaces(q));
      }
      break;

    case "search":
      if (id === undefined && method === "GET") {
        const q = (url.searchParams.get("q") ?? "").trim();
        if (!q) throw bad("検索する文字を入力してください");
        if (q.length > 100) throw bad("検索する文字は 100 文字以内にしてください");
        return json(await store.google.searchEvents(q));
      }
      break;

    case "events":
      if (id === undefined && method === "GET") {
        const from = parseDate(url.searchParams.get("from"), "from");
        const to = parseDate(url.searchParams.get("to"), "to");
        if (to < from) throw bad("to は from 以降にしてください");
        if (Date.parse(to) - Date.parse(from) > 100 * 24 * 60 * 60 * 1000) throw bad("期間は 100 日以内にしてください");
        return json(await store.google.events(from, to));
      }
      if (id === undefined && method === "POST") {
        const input = parseEvent(await readBody(req), me.username);
        const created = await store.google.createEvent(input, memberColor(store, input));
        await store.reminders.changed(url.origin);
        await notify(store, store.history.record(me.username, "create", created.id, null, created), url.origin);
        return json(created, 201);
      }
      if (id !== undefined && method === "PUT") {
        const input = parseEvent(await readBody(req), me.username);
        const before = await store.google.getEvent(id).catch(() => null);
        const updated = await store.google.updateEvent(id, input, memberColor(store, input));
        await store.reminders.changed(url.origin);
        await notify(store, store.history.record(me.username, "update", id, before, updated), url.origin);
        return json(updated);
      }
      if (id !== undefined && method === "DELETE") {
        const before = await store.google.getEvent(id).catch(() => null);
        await store.google.deleteEvent(id);
        await store.photos.removeForEvent(id);
        await notify(store, store.history.record(me.username, "delete", id, before, null), url.origin);
        return noContent();
      }
      break;

    case "push":
      if (id === "key" && method === "GET") {
        return json({ publicKey: await store.push.publicKey(), registered: store.push.count(me.username) });
      }
      if (id === "subscribe" && method === "POST") {
        const b = await readBody(req);
        const keys = (b.keys ?? {}) as Record<string, unknown>;
        if (typeof b.endpoint !== "string" || b.endpoint.length > 2000 || typeof keys.p256dh !== "string" || typeof keys.auth !== "string") {
          throw bad("通知の登録内容が正しくありません");
        }
        store.push.subscribe(me.username, { endpoint: b.endpoint, p256dh: keys.p256dh, auth: keys.auth });
        return noContent();
      }
      if (id === "unsubscribe" && method === "POST") {
        const b = await readBody(req);
        if (typeof b.endpoint !== "string") throw bad("endpoint を指定してください");
        store.push.unsubscribe(me.username, b.endpoint);
        return noContent();
      }
      // 自分の端末にテスト通知を送る
      if (id === "test" && method === "POST") {
        const sent = await store.push.send([me.username], { title: "2人の予定", body: "通知のテストです", tag: "test", url: "/?view=history" }, url.origin);
        if (!sent) throw new HttpError(409, "この端末に通知を送れませんでした。通知をいったんオフにして、もう一度オンにしてください");
        return json({ sent });
      }
      break;

    case "history":
      if (id === undefined && method === "GET") {
        const b = Number(url.searchParams.get("before"));
        return json(store.history.list(Number.isInteger(b) && b > 0 ? b : null));
      }
      break;

    case "photos":
      // 写真の一覧：表示中の予定の写真
      if (id === "query" && method === "POST") {
        const b = await readBody(req);
        if (!Array.isArray(b.eventIds) || !b.eventIds.every((s) => typeof s === "string") || b.eventIds.length > 5000) {
          throw bad("eventIds は文字列の配列です");
        }
        return json(store.photos.query(b.eventIds as string[]));
      }
      if (id === undefined && method === "POST") {
        try {
          // 本体はメモリに読み込まず Google に流すので、大きさは Content-Length で確かめる
          const size = Number(req.headers.get("Content-Length"));
          const isVideo = VIDEO_TYPES.includes(contentType);
          const max = isVideo ? MAX_VIDEO_BYTES : MAX_PHOTO_BYTES;
          if (!Number.isInteger(size) || size <= 0 || !req.body) throw bad("写真・動画が空です");
          if (size > max) throw new HttpError(413, isVideo ? "動画は 95MB 以下にしてください" : "画像は 10MB 以下にしてください");
          const eventId = url.searchParams.get("eventId") ?? "";
          if (!eventId || eventId.length > 1024) throw bad("写真を付ける予定を指定してください");
          const day = parseDate(url.searchParams.get("day"), "day");
          const title = (url.searchParams.get("title") ?? "").slice(0, 200);
          const photo = await store.photos.add(req.body, size, contentType, { eventId, day, title }, me.username);
          // 以前の写真をまとめて取り込むとき（history=0）は、履歴を埋めないよう記録しない
          if (url.searchParams.get("history") !== "0") await recordPhoto(store, me.username, "photo_add", photo);
          return json(photo, 201);
        } catch (e) {
          // 本体を読み切らずに応答すると接続が切れてエラーが届かないので、残りを読み捨てる
          await req.body?.pipeTo(new WritableStream()).catch(() => {});
          throw e;
        }
      }
      if (id !== undefined && id !== "query" && method === "GET") {
        return store.photos.get(id, { thumb: url.searchParams.has("thumb"), range: req.headers.get("Range") });
      }
      if (id !== undefined && method === "DELETE") {
        await recordPhoto(store, me.username, "photo_remove", await store.photos.remove(id));
        return noContent();
      }
      break;

    // 95MB を超える動画は、32MB ずつに分けて送る
    case "photo-uploads":
      if (id === undefined && method === "POST") {
        const b = await readBody(req);
        const type = typeof b.contentType === "string" ? b.contentType : "";
        if (!VIDEO_TYPES.includes(type)) throw bad("動画（MP4 / MOV / WebM）を選んでください");
        const size = Number(b.size);
        if (!Number.isInteger(size) || size <= 0) throw bad("動画が空です");
        if (size > MAX_LARGE_VIDEO_BYTES) throw new HttpError(413, "動画は 4GB 以下にしてください");
        const eventId = typeof b.eventId === "string" ? b.eventId : "";
        if (!eventId || eventId.length > 1024) throw bad("動画を付ける予定を指定してください");
        const day = parseDate(b.day, "day");
        const title = (typeof b.title === "string" ? b.title : "").slice(0, 200);
        return json(await store.photos.startUpload(size, type, { eventId, day, title }, me.username), 201);
      }
      if (isChunkUpload) {
        try {
          const length = Number(req.headers.get("Content-Length"));
          if (!Number.isInteger(length) || length <= 0 || length > CHUNK_BYTES || !req.body) throw bad("送るかたまりが空です");
          const offset = Number(url.searchParams.get("offset"));
          if (!Number.isInteger(offset) || offset < 0) throw bad("offset が正しくありません");
          const photo = await store.photos.uploadChunk(id!, offset, req.body, length, me.username);
          if (photo) await recordPhoto(store, me.username, "photo_add", photo);
          return photo ? json(photo, 201) : json({ received: offset + length });
        } catch (e) {
          // 本体を読み切らずに応答すると接続が切れるので、残りを読み捨てる
          await req.body?.pipeTo(new WritableStream()).catch(() => {});
          throw e;
        }
      }
      break;

    case "me":
      if (id === "pin" && method === "POST") {
        const b = await readBody(req);
        await store.changeOwnPin(me.username, String(b.currentPin ?? ""), parsePin(b.newPin, "新しい PIN"));
        return noContent();
      }
      break;

    case "tasks":
      if (id === undefined && method === "POST") {
        const b = await readBody(req);
        const task = store.createTask({
          title: parseText(b.title, "タスク名", 500),
          due: parseDue(b.due),
          assignee: b.assignee === undefined ? me.username : parseAssignee(b.assignee),
          tags: b.tags === undefined ? [] : parseTagIds(b.tags),
        });
        return json(task, 201);
      }
      if (id !== undefined && method === "PATCH") {
        const b = await readBody(req);
        const patch: TaskPatch = {};
        if ("title" in b) patch.title = parseText(b.title, "タスク名", 500);
        if ("due" in b) patch.due = parseDue(b.due);
        if ("assignee" in b) patch.assignee = parseAssignee(b.assignee);
        if ("tags" in b) patch.tags = parseTagIds(b.tags);
        if ("done" in b) {
          if (typeof b.done !== "boolean") throw bad("done は true / false です");
          patch.done = b.done;
        }
        return json(store.updateTask(id, patch, me.username));
      }
      if (id !== undefined && method === "DELETE") {
        store.removeTask(id);
        return noContent();
      }
      break;

    case "members":
      if (id === undefined && method === "POST") {
        const b = await readBody(req);
        const member = await store.addMember(
          parseUsername(b.username),
          parseText(b.name, "表示名", 50),
          parsePin(b.pin),
        );
        return json(member, 201);
      }
      if (id !== undefined && method === "PATCH") {
        const b = await readBody(req);
        const patch: { name?: string; color?: string; pin?: string } = {};
        if ("name" in b) patch.name = parseText(b.name, "表示名", 50);
        if ("color" in b) patch.color = parseColor(b.color);
        if ("pin" in b) {
          if (id.toLowerCase() === me.username) throw bad("自分の PIN は「PIN を変更」から変えてください");
          patch.pin = parsePin(b.pin);
        }
        return json(await store.updateMember(id.toLowerCase(), patch));
      }
      if (id !== undefined && method === "DELETE") {
        store.removeMember(id.toLowerCase(), me.username);
        return noContent();
      }
      break;

    case "settings":
      if (id === undefined && method === "PATCH") {
        const b = await readBody(req);
        if ("sharedColor" in b) store.setSharedColor(b.sharedColor === null || b.sharedColor === "" ? null : parseColor(b.sharedColor));
        return noContent();
      }
      break;

    case "categories":
      if (id === undefined && method === "POST") {
        const b = await readBody(req);
        return json(store.addCategory(parseText(b.name, "分類名", 20), parseCategoryColors(b.colors ?? {})), 201);
      }
      if (id !== undefined && method === "PATCH") {
        const b = await readBody(req);
        const patch: { name?: string; colors?: Record<string, string | null> } = {};
        if ("name" in b) patch.name = parseText(b.name, "分類名", 20);
        if ("colors" in b) patch.colors = parseCategoryColors(b.colors);
        return json(store.updateCategory(id, patch));
      }
      if (id !== undefined && method === "DELETE") {
        store.removeCategory(id);
        return noContent();
      }
      break;

    case "birthdays":
      if (id === undefined && method === "POST") {
        return json(store.birthdays.add(parseBirthday(await readBody(req), false) as BirthdayInput), 201);
      }
      if (id !== undefined && method === "PATCH") {
        return json(store.birthdays.update(id, parseBirthday(await readBody(req), true)));
      }
      if (id !== undefined && method === "DELETE") {
        store.birthdays.remove(id);
        return noContent();
      }
      break;

    case "tags":
      if (id === undefined && method === "POST") {
        const b = await readBody(req);
        return json(store.addTag(parseText(b.name, "タグ名", 30), parseColor(b.color ?? "gray")), 201);
      }
      if (id !== undefined && method === "PATCH") {
        const b = await readBody(req);
        const patch: { name?: string; color?: string } = {};
        if ("name" in b) patch.name = parseText(b.name, "タグ名", 30);
        if ("color" in b) patch.color = parseColor(b.color);
        return json(store.updateTag(id, patch));
      }
      if (id !== undefined && method === "DELETE") {
        store.removeTag(id);
        return noContent();
      }
      break;

    default:
      throw new HttpError(404, "not found");
  }
  throw new HttpError(405, "method not allowed");
}
