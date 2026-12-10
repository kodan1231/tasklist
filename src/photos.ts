// 写真：予定（Google の予定 ID）または日付に紐づける。
// 画像は接続した Google アカウントのドライブに置き、どの予定・日付の写真かは Durable Object の SQLite に保存する。

import type { GoogleCalendar } from "./google";
import { HttpError, type Photo } from "./model";

export const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif",
};

type PhotoRow = {
  id: string;
  file_id: string; // Google ドライブのファイル ID
  file_url: string; // ドライブで開く URL
  event_id: string | null;
  day: string;
  content_type: string;
  size: number;
  uploaded_by: string;
  created_at: number;
};

const toPhoto = (r: PhotoRow): Photo => ({
  id: r.id,
  eventId: r.event_id,
  day: r.day,
  uploadedBy: r.uploaded_by,
  createdAt: r.created_at,
  url: `/api/photos/${r.id}`,
  driveUrl: r.file_url,
});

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

  private row(id: string): PhotoRow {
    const row = this.sql.exec<PhotoRow>("SELECT * FROM photos WHERE id = ?", id).toArray()[0];
    if (!row) throw new HttpError(404, "写真が見つかりません");
    return row;
  }

  // 期間内の日付の写真と、指定した予定の写真
  query(from: string, to: string, eventIds: string[]): Photo[] {
    return this.sql
      .exec<PhotoRow>(
        `SELECT * FROM photos
         WHERE (event_id IS NULL AND day BETWEEN ? AND ?)
            OR event_id IN (SELECT value FROM json_each(?))
         ORDER BY created_at`,
        from, to, JSON.stringify(eventIds),
      )
      .toArray()
      .map(toPhoto);
  }

  async add(
    bytes: ArrayBuffer,
    contentType: string,
    target: { eventId: string | null; day: string },
    uploadedBy: string,
  ): Promise<Photo> {
    const id = crypto.randomUUID();
    const name = `${target.day}_${id.slice(0, 8)}.${EXTENSIONS[contentType] ?? "img"}`;
    const file = await this.google.uploadPhoto(bytes, contentType, name);
    const row: PhotoRow = {
      id,
      file_id: file.id,
      file_url: file.url,
      event_id: target.eventId,
      day: target.day,
      content_type: contentType,
      size: bytes.byteLength,
      uploaded_by: uploadedBy,
      created_at: Date.now(),
    };
    this.sql.exec(
      `INSERT INTO photos (id, file_id, file_url, event_id, day, content_type, size, uploaded_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id, row.file_id, row.file_url, row.event_id, row.day, row.content_type, row.size, row.uploaded_by,
      row.created_at,
    );

    // 予定の写真は、Google カレンダーの予定にも添付する（失敗しても写真の保存は成功とする）
    if (target.eventId) {
      await this.google
        .updateAttachments(target.eventId, (list) => [
          ...list,
          { fileUrl: file.url, fileId: file.id, title: name, mimeType: contentType },
        ])
        .catch((e) => console.warn("予定への添付に失敗", e));
    }
    return toPhoto(row);
  }

  async get(id: string): Promise<Response> {
    const row = this.row(id);
    const res = await this.google.downloadPhoto(row.file_id);
    return new Response(res.body, {
      headers: {
        "Content-Type": row.content_type,
        // ID ごとに中身は変わらないので長くキャッシュする（ログインした本人のブラウザだけ）
        "Cache-Control": "private, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  async remove(id: string) {
    const row = this.row(id);
    await this.google.trashPhoto(row.file_id);
    this.sql.exec("DELETE FROM photos WHERE id = ?", id);
    if (row.event_id) {
      await this.google
        .updateAttachments(row.event_id, (list) => list.filter((a) => a.fileId !== row.file_id))
        .catch((e) => console.warn("予定の添付ファイルの削除に失敗", e));
    }
  }

  // 予定を削除したとき、その予定の写真もドライブのゴミ箱に移す
  async removeForEvent(eventId: string) {
    const rows = this.sql.exec<PhotoRow>("SELECT * FROM photos WHERE event_id = ?", eventId).toArray();
    for (const row of rows) {
      await this.google.trashPhoto(row.file_id).catch((e) => console.warn("写真の削除に失敗", e));
    }
    this.sql.exec("DELETE FROM photos WHERE event_id = ?", eventId);
  }
}
