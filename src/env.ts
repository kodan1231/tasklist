import type { TaskStore } from "./store";

export interface Env {
  TASKS: DurableObjectNamespace<TaskStore>;
  ASSETS: Fetcher;
  // Google 連携（wrangler secret put で設定する）
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
}
