// 予定の前のお知らせ（プッシュ通知）。
// いつ知らせるかは Google の予定に書いてあるので、Durable Object のアラームで起きるたびに近い予定を読み直し、
// 時刻が来たものを送って、次に送る時刻にアラームをかけ直す（Google 側で日時を変えた予定にも追いつく）

import { addDays, type GoogleCalendar, zonedDate, zonedMs } from "./google";
import { when } from "./history";
import { ALL, type CalendarEvent, type Member } from "./model";
import type { PushStore } from "./push";

const MINUTE = 60 * 1000;
const CHECK_MS = 6 * 60 * MINUTE; // 送るものがなくても、この間隔で予定を読み直す
const RETRY_MS = 5 * MINUTE;
const LATE_MS = 30 * MINUTE;
const CURSOR_KEY = "reminder_cursor"; // ここまでの時刻のお知らせは処理済み
const ORIGIN_KEY = "reminder_origin"; // 通知の送り主として名乗るアプリの URL

// 「何分前」か、"morning"（当日の朝 8 時）、"eve"（前日の夜 8 時）
const MINUTE_CODES = ["10", "30", "60", "120"];
export const REMINDER_CODES = [...MINUTE_CODES, "morning", "eve"];

// 予定のお知らせを送る時刻（ミリ秒）。終日の予定に「何分前」はなく、始まったあとになるものは送らない
export function reminderTimes(ev: Pick<CalendarEvent, "allDay" | "start" | "reminders">): number[] {
  const day = ev.start.slice(0, 10);
  const start = ev.allDay ? Infinity : zonedMs(ev.start);
  return ev.reminders
    .map((code) => {
      if (code === "morning") return zonedMs(`${day}T08:00`);
      if (code === "eve") return zonedMs(`${addDays(day, -1)}T20:00`);
      return ev.allDay || !MINUTE_CODES.includes(code) ? NaN : start - Number(code) * MINUTE;
    })
    .filter((t) => t < start);
}

// 通知の文面（例：「🔔 ディナー」「今日 12/10(木) 19:00〜21:00 📍駅前」）
export function reminderMessage(ev: CalendarEvent, now: number) {
  const day = ev.start.slice(0, 10);
  const today = zonedDate(now);
  const label = day === today ? "今日 " : day === addDays(today, 1) ? "明日 " : "";
  return {
    title: `🔔 ${ev.title}`,
    body: `${label}${when(ev)}${ev.allDay ? " 終日" : ""}${ev.location ? `\n📍 ${ev.location}` : ""}`,
    tag: `reminder-${ev.id}`,
    url: `/?${new URLSearchParams({ view: "calendar", day, event: ev.id })}`,
  };
}

export class ReminderScheduler {
  constructor(
    private storage: DurableObjectStorage,
    private google: GoogleCalendar,
    private push: PushStore,
    private members: () => Member[],
  ) {}

  private meta(key: string): string | null {
    return this.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray()[0]?.value ?? null;
  }

  private setMeta(key: string, value: string) {
    this.storage.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", key, value);
  }

  // すでに早い時刻のアラームがあれば、そのままにする
  private async wakeBy(time: number) {
    const current = await this.storage.getAlarm();
    if (current === null || current > time) await this.storage.setAlarm(time);
  }

  // 予定を変えたあとに呼ぶ。少し待ってから予定を読み直し、次のお知らせの時刻を決める
  async changed(origin: string) {
    this.setMeta(ORIGIN_KEY, origin);
    await this.wakeBy(Date.now() + 2000);
  }

  async run() {
    const now = Date.now();
    let next = now + CHECK_MS;
    try {
      next = Math.min(next, await this.sendDue(now));
    } catch (e) {
      console.warn("お知らせの確認に失敗", e);
      next = now + RETRY_MS;
    }
    await this.wakeBy(next);
  }

  // 時刻が来たお知らせを送り、次のお知らせの時刻を返す
  private async sendDue(now: number): Promise<number> {
    const origin = this.meta(ORIGIN_KEY);
    if (!origin || !this.google.status().connected) return Infinity;
    const cursor = Number(this.meta(CURSOR_KEY) ?? now - MINUTE);

    const upcoming = await this.google.upcoming(now, 2);
    const due: CalendarEvent[] = [];
    let next = Infinity;
    for (const { event, updated } of upcoming) {
      const times = reminderTimes(event);
      for (const t of times) if (t > now) next = Math.min(next, t);
      // 予定を保存した時点で過ぎていたお知らせ（50 分後の予定の「1 時間前」など）は送らない
      const ready = times.filter((t) => t > cursor && t <= now && t > updated);
      // Google につながらず遅れたものは、予定が始まる前なら送る
      const started = zonedMs(event.allDay ? `${event.start}T00:00` : event.start) <= now;
      if (ready.some((t) => !started || now - t <= LATE_MS)) due.push(event);
    }

    // 途中で失敗しても同じお知らせを二重に送らないよう、先に処理済みにする
    this.setMeta(CURSOR_KEY, String(now));
    const everyone = this.members().map((m) => m.username);
    for (const ev of due) {
      const all = ev.members.length === 0 || ev.members.includes(ALL);
      const to = all ? everyone : everyone.filter((u) => ev.members.includes(u));
      try {
        await this.push.send(to, reminderMessage(ev, now), origin);
      } catch (e) {
        console.warn("お知らせの送信に失敗", e);
      }
    }
    return next;
  }
}
