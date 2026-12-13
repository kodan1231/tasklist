// 予定の変更履歴：アプリから予定を追加・変更・削除したときと、写真・動画を付け外ししたときに記録する。
// Google カレンダーで直接変えたものは記録されない

import type { CalendarEvent } from "./model";

export type HistoryAction = "create" | "update" | "delete" | "photo_add" | "photo_remove";

// 予定の中身のうち、履歴で比べる項目
export type EventSnapshot = Pick<
  CalendarEvent,
  "title" | "allDay" | "start" | "end" | "location" | "note" | "members" | "link" | "category" | "recurring"
>;

export interface HistoryEntry {
  id: number;
  at: number;
  actor: string;
  action: HistoryAction;
  eventId: string;
  before: EventSnapshot | null;
  after: EventSnapshot | null;
  count: number; // 写真・動画の件数
}

type Row = {
  id: number;
  at: number;
  actor: string;
  action: HistoryAction;
  event_id: string;
  before: string | null;
  after: string | null;
  count: number;
};

const KEEP = 1000;

export const snapshot = (ev: CalendarEvent): EventSnapshot => ({
  title: ev.title,
  allDay: ev.allDay,
  start: ev.start,
  end: ev.end,
  location: ev.location,
  note: ev.note,
  members: [...ev.members].sort(),
  link: ev.link,
  category: ev.category,
  recurring: ev.recurring,
});

export class HistoryStore {
  constructor(private sql: SqlStorage) {}

  // v11
  static migrate(sql: SqlStorage) {
    sql.exec(`
      CREATE TABLE history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        event_id TEXT NOT NULL,
        before TEXT,
        after TEXT,
        count INTEGER NOT NULL DEFAULT 0
      )
    `);
  }

  record(
    actor: string, action: HistoryAction, eventId: string,
    before: CalendarEvent | EventSnapshot | null, after: CalendarEvent | EventSnapshot | null, count = 0,
  ) {
    const b = before && snapshot(before as CalendarEvent);
    const a = after && snapshot(after as CalendarEvent);
    // 保存しても何も変わっていなければ残さない
    if (action === "update" && JSON.stringify(b) === JSON.stringify(a)) return;
    // 続けて写真・動画を付け外ししたら（同じ人・同じ予定・10 分以内）、1 件にまとめる
    if (action === "photo_add" || action === "photo_remove") {
      const last = this.sql.exec<Row>("SELECT * FROM history ORDER BY id DESC LIMIT 1").toArray()[0];
      if (last && last.action === action && last.actor === actor && last.event_id === eventId && Date.now() - last.at < 10 * 60 * 1000) {
        this.sql.exec("UPDATE history SET count = count + ?, at = ? WHERE id = ?", count, Date.now(), last.id);
        return;
      }
    }
    this.sql.exec(
      "INSERT INTO history (at, actor, action, event_id, before, after, count) VALUES (?, ?, ?, ?, ?, ?, ?)",
      Date.now(), actor, action, eventId, b && JSON.stringify(b), a && JSON.stringify(a), count,
    );
    this.sql.exec("DELETE FROM history WHERE id <= (SELECT MAX(id) FROM history) - ?", KEEP);
  }

  // 新しい順
  list(before: number | null, limit = 50): { entries: HistoryEntry[]; more: boolean } {
    const rows = this.sql
      .exec<Row>(
        "SELECT * FROM history WHERE id < ? ORDER BY id DESC LIMIT ?",
        before ?? Number.MAX_SAFE_INTEGER, limit + 1,
      )
      .toArray();
    return {
      entries: rows.slice(0, limit).map((r) => ({
        id: r.id,
        at: r.at,
        actor: r.actor,
        action: r.action,
        eventId: r.event_id,
        before: r.before ? JSON.parse(r.before) : null,
        after: r.after ? JSON.parse(r.after) : null,
        count: r.count,
      })),
      more: rows.length > limit,
    };
  }
}
