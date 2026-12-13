// 写真・動画：Google の予定 ID に紐づける。
// 中身は接続した Google アカウントの Google フォト（以前の写真は Google ドライブ）に置き、
// どの予定の写真かは Durable Object の SQLite に保存する。

import type { GoogleCalendar } from "./google";
import { HttpError, type Photo } from "./model";

export const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
export const VIDEO_TYPES = ["video/mp4", "video/quicktime", "video/webm"];
export const MEDIA_TYPES = [...IMAGE_TYPES, ...VIDEO_TYPES];
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
// Cloudflare（無料プラン）が受け付けるリクエストは 100MB まで
export const MAX_VIDEO_BYTES = 95 * 1024 * 1024;
// それより大きな動画は分けて送る。1 かたまりの大きさ（Google が求める 256KB の倍数）と上限
export const CHUNK_BYTES = 32 * 1024 * 1024;
export const MAX_LARGE_VIDEO_BYTES = 4 * 1024 * 1024 * 1024;
const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif",
  "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm",
};

type PhotoRow = {
  id: string;
  file_id: string; // Google フォトのメディア ID（以前の写真は Google ドライブのファイル ID）
  file_url: string; // Google フォト（ドライブ）で開く URL
  storage: "photos" | "drive";
  album_id: string | null; // 入れた Google フォトのアルバム
  event_id: string | null;
  day: string;
  content_type: string;
  size: number;
  uploaded_by: string;
  created_at: number;
};

type UploadRow = {
  id: string;
  upload_url: string;
  file_name: string;
  content_type: string;
  size: number;
  received: number;
  event_id: string;
  day: string;
  title: string;
  uploaded_by: string;
  created_at: number;
};

type Target = { eventId: string; day: string; title: string };

const toPhoto = (r: PhotoRow): Photo => ({
  id: r.id,
  eventId: r.event_id,
  day: r.day,
  uploadedBy: r.uploaded_by,
  createdAt: r.created_at,
  kind: r.content_type.startsWith("video/") ? "video" : "image",
  storage: r.storage,
  url: `/api/photos/${r.id}`,
  openUrl: r.file_url,
});

const fileName = (id: string, day: string, contentType: string) =>
  `${day}_${id.slice(0, 8)}.${EXTENSIONS[contentType] ?? "bin"}`;
// 説明に予定の日付とタイトルを入れておくと、Google フォトでも予定名で探せる
const description = (t: Target) => [t.day, t.title].filter(Boolean).join(" ");
// アルバムは予定ごと（タイトルは「日付 予定のタイトル」）
const album = (t: Target) => ({ eventId: t.eventId, title: [t.day, t.title || "予定"].join(" ") });

export class PhotoStore {
  constructor(private sql: SqlStorage, private google: GoogleCalendar) {}

  static migrate(sql: SqlStorage) {
    sql.exec(`
      CREATE TABLE photos (
        id TEXT PRIMARY KEY,
        file_id TEXT NOT NULL,
        file_url TEXT NOT NULL,
        event_id TEXT,
        day TEXT NOT NULL,
        content_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        uploaded_by TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);
    sql.exec("CREATE INDEX photos_day ON photos (day)");
    sql.exec("CREATE INDEX photos_event ON photos (event_id)");
  }

  // v8: 保存先（それまでの写真はすべて Google ドライブ）
  static migrateStorage(sql: SqlStorage) {
    sql.exec("ALTER TABLE photos ADD COLUMN storage TEXT NOT NULL DEFAULT 'drive'");
  }

  // v9: 写真ごとに入れたアルバムを覚える（それまでの Google フォトの写真は共通のアルバム）
  static migrateAlbum(sql: SqlStorage) {
    sql.exec("ALTER TABLE photos ADD COLUMN album_id TEXT");
    sql.exec("UPDATE photos SET album_id = (SELECT album_id FROM google WHERE id = 1) WHERE storage = 'photos'");
  }

  // v10: 分けて送っている途中の動画
  static migrateUploads(sql: SqlStorage) {
    sql.exec(`
      CREATE TABLE photo_uploads (
        id TEXT PRIMARY KEY,
        upload_url TEXT NOT NULL,
        file_name TEXT NOT NULL,
        content_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        received INTEGER NOT NULL,
        event_id TEXT NOT NULL,
        day TEXT NOT NULL,
        title TEXT NOT NULL,
        uploaded_by TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);
  }

  private row(id: string): PhotoRow {
    const row = this.sql.exec<PhotoRow>("SELECT * FROM photos WHERE id = ?", id).toArray()[0];
    if (!row) throw new HttpError(404, "写真が見つかりません");
    return row;
  }

  // 指定した予定の写真（写真は必ずどれかの予定に紐づく）
  query(eventIds: string[]): Photo[] {
    return this.sql
      .exec<PhotoRow>(
        `SELECT * FROM photos
         WHERE event_id IN (SELECT value FROM json_each(?))
         ORDER BY created_at`,
        JSON.stringify(eventIds),
      )
      .toArray()
      .map(toPhoto);
  }

  async add(
    body: ReadableStream,
    size: number,
    contentType: string,
    target: Target,
    uploadedBy: string,
  ): Promise<Photo> {
    const id = crypto.randomUUID();
    const name = fileName(id, target.day, contentType);
    const { item, albumId } = await this.google.uploadMedia(body, size, contentType, name, description(target), album(target));
    return this.insert(id, item, albumId, target, contentType, size, uploadedBy);
  }

  // 大きな動画を分けて送り始める。続きは uploadChunk で送る
  async startUpload(size: number, contentType: string, target: Target, uploadedBy: string) {
    const now = Date.now();
    this.sql.exec("DELETE FROM photo_uploads WHERE created_at < ?", now - UPLOAD_TTL_MS);
    const id = crypto.randomUUID();
    const name = fileName(id, target.day, contentType);
    const uploadUrl = await this.google.startResumableUpload(contentType, size, name);
    this.sql.exec(
      `INSERT INTO photo_uploads (id, upload_url, file_name, content_type, size, received, event_id, day, title, uploaded_by, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
      id, uploadUrl, name, contentType, size, target.eventId, target.day, target.title, uploadedBy, now,
    );
    return { id, chunkSize: CHUNK_BYTES };
  }

  // 1 かたまり受け取って Google に流す。最後のかたまりで写真として登録して返す
  async uploadChunk(id: string, offset: number, body: ReadableStream, length: number, uploadedBy: string): Promise<Photo | null> {
    const u = this.sql.exec<UploadRow>("SELECT * FROM photo_uploads WHERE id = ?", id).toArray()[0];
    if (!u || u.uploaded_by !== uploadedBy) throw new HttpError(404, "アップロードが見つかりません。もう一度選び直してください");
    if (offset !== u.received) throw new HttpError(409, "送る順番がずれました。もう一度選び直してください");
    const last = offset + length === u.size;
    if (offset + length > u.size || (!last && length !== CHUNK_BYTES)) throw new HttpError(400, "送るかたまりの大きさが違います");
    let token: string | null;
    try {
      token = await this.google.uploadChunk(u.upload_url, body, length, offset, last);
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) this.sql.exec("DELETE FROM photo_uploads WHERE id = ?", id);
      throw e;
    }
    if (!last) {
      this.sql.exec("UPDATE photo_uploads SET received = ? WHERE id = ?", offset + length, id);
      return null;
    }
    this.sql.exec("DELETE FROM photo_uploads WHERE id = ?", id);
    const target = { eventId: u.event_id, day: u.day, title: u.title };
    const { item, albumId } = await this.google.addToEventAlbum(token!, u.file_name, description(target), album(target));
    return this.insert(u.id, item, albumId, target, u.content_type, u.size, uploadedBy);
  }

  private insert(
    id: string, item: { id: string; productUrl: string }, albumId: string, target: Target,
    contentType: string, size: number, uploadedBy: string,
  ): Photo {
    const row: PhotoRow = {
      id,
      file_id: item.id,
      file_url: item.productUrl,
      storage: "photos",
      album_id: albumId,
      event_id: target.eventId,
      day: target.day,
      content_type: contentType,
      size,
      uploaded_by: uploadedBy,
      created_at: Date.now(),
    };
    this.sql.exec(
      `INSERT INTO photos (id, file_id, file_url, storage, album_id, event_id, day, content_type, size, uploaded_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id, row.file_id, row.file_url, row.storage, row.album_id, row.event_id, row.day, row.content_type, row.size,
      row.uploaded_by, row.created_at,
    );
    return toPhoto(row);
  }

  async get(id: string, opts: { thumb: boolean; range: string | null }): Promise<Response> {
    const row = this.row(id);
    let res: Response;
    try {
      res = row.storage === "photos"
        ? await this.google.downloadMedia(row.file_id, opts)
        : await this.google.downloadPhoto(row.file_id);
    } catch (e) {
      // Google フォト・ドライブで手で消された写真は、アプリからも消す
      if (e instanceof HttpError && e.status === 404) this.sql.exec("DELETE FROM photos WHERE id = ?", id);
      throw e;
    }
    const thumb = opts.thumb && row.storage === "photos";
    const headers = new Headers({
      "Content-Type": thumb ? "image/jpeg" : row.content_type,
      // ログインした本人のブラウザだけにキャッシュする
      "Cache-Control": "private, max-age=86400",
      "X-Content-Type-Options": "nosniff",
    });
    // 動画の途中から再生できるよう、範囲指定の応答をそのまま返す
    for (const h of ["Content-Length", "Content-Range", "Accept-Ranges"]) {
      const v = res.headers.get(h);
      if (v) headers.set(h, v);
    }
    return new Response(res.body, { status: res.status, headers });
  }

  async remove(id: string): Promise<Photo> {
    const row = this.row(id);
    await this.discard(row);
    this.sql.exec("DELETE FROM photos WHERE id = ?", id);
    return toPhoto(row);
  }

  // 予定を削除したとき、その予定の写真も外す
  async removeForEvent(eventId: string) {
    const rows = this.sql.exec<PhotoRow>("SELECT * FROM photos WHERE event_id = ?", eventId).toArray();
    for (const row of rows) await this.discard(row).catch((e) => console.warn("写真の削除に失敗", e));
    this.sql.exec("DELETE FROM photos WHERE event_id = ?", eventId);
  }

  // Google フォトの写真はアルバムから外すだけ（ライブラリには残る）。
  // 以前の写真はドライブのゴミ箱に移し、予定の添付ファイルからも外す
  private async discard(row: PhotoRow) {
    if (row.storage === "photos") {
      await this.google.removeFromAlbum(row.file_id, row.album_id);
      return;
    }
    await this.google.trashPhoto(row.file_id);
    if (row.event_id) {
      await this.google
        .updateAttachments(row.event_id, (list) => list.filter((a) => a.fileId !== row.file_id))
        .catch((e) => console.warn("予定の添付ファイルの削除に失敗", e));
    }
  }
}
