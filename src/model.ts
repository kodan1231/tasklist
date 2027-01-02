// 担当者が「全員（メンバー全員）」であることを表す値
export const ALL = "*";

export const TAG_COLORS = ["gray", "red", "orange", "yellow", "green", "teal", "blue", "purple", "pink"];

// 新しいメンバーに順に割り当てる色
export const MEMBER_COLORS = ["blue", "pink", "green", "orange", "purple", "teal", "red", "yellow", "gray"];

// 予定の日時を扱うタイムゾーン
export const TIME_ZONE = "Asia/Tokyo";

export interface Member {
  username: string;
  name: string;
  color: string;
}

export interface GoogleStatus {
  configured: boolean; // サーバーに OAuth クライアントが設定されているか
  connected: boolean;
  photos: boolean; // 写真用に Google ドライブへのアクセスが許可されているか
  albumUrl: string | null; // 写真・動画を入れる Google フォトのアルバム（最初に上げるまでは null）
  account: string | null;
  calendarId: string | null;
  calendarName: string | null;
}

export interface CalendarEvent {
  id: string;
  title: string;
  allDay: boolean;
  start: string; // 終日: YYYY-MM-DD / 時間指定: YYYY-MM-DDTHH:MM（TIME_ZONE）
  end: string; // 終日: 最終日（その日を含む）/ 時間指定: 終了日時
  location: string;
  note: string;
  // 誰の予定か（メンバーのユーザー名。ALL は全員）。Google 側で作られた予定なら空
  members: string[];
  recurring: boolean; // 繰り返し予定の 1 回分か
  yearly: boolean; // 毎年の予定（記念日など）か
  link: string; // 登録した URL（予約ページなど）。なければ空
  category: string; // 分類 ID（1 人の予定だけ。なければ空＝「予定」）
  url: string | null; // Google カレンダーで開く URL
  reminders: string[]; // 予定の前のお知らせ（reminders.ts の REMINDER_CODES）
}

export interface Photo {
  id: string;
  eventId: string | null; // 写真を付けた Google の予定 ID（以前の「日付の写真」だけ null）
  day: string; // YYYY-MM-DD（アップロード時点の予定の開始日）
  uploadedBy: string;
  createdAt: number;
  kind: "image" | "video";
  storage: "photos" | "drive"; // 保存先（新しいものは Google フォト、以前の写真は Google ドライブ）
  url: string; // アプリ経由で中身を取得する URL（?thumb=1 で一覧用の小さい画像）
  openUrl: string; // Google フォト（以前の写真は Google ドライブ）で開く URL
}

export interface EventInput {
  title: string;
  allDay: boolean;
  start: string;
  end: string;
  location: string;
  link: string;
  note: string;
  members: string[]; // 1 人以上のメンバーのユーザー名
  category: string; // 分類 ID（なければ空）
  recurrence?: string[]; // 繰り返し（RRULE / EXDATE の行）。指定したときだけ設定する
  reminders?: string[]; // 予定の前のお知らせ。指定したときだけ設定する（空の配列で消す）
}

// 全員共通の予定の分類（例:「仕事」）。分類のない予定は「予定」。
// 1 人の予定にだけ付けられ、色はメンバーごとに決める（未設定ならその人の色）
export interface Category {
  id: string;
  name: string;
  colors: Record<string, string>; // ユーザー名 → 色
}

export interface Birthday {
  id: string;
  name: string;
  month: number; // 1〜12
  day: number; // 1〜31
  year: number | null; // 生まれた年（わからなければ null）
  visible: boolean; // カレンダーに表示するか
}

export type BirthdayInput = Omit<Birthday, "id">;

export interface Tag {
  id: string;
  name: string;
  color: string;
}

export interface Task {
  id: string;
  title: string;
  due: string | null; // YYYY-MM-DD
  assignee: string; // メンバーのユーザー名、または ALL
  tags: string[]; // タグ ID
  completedBy: string[]; // 自分の分を完了したメンバー
  done: boolean; // 担当者全員が完了したか
  createdAt: number;
}

export interface TaskInput {
  title: string;
  due: string | null;
  assignee: string;
  tags: string[];
}

export type TaskPatch = Partial<TaskInput> & { done?: boolean };

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
