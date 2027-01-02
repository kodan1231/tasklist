const $ = (sel) => document.querySelector(sel);

const ALL = "*";
const COLORS = [
  ["gray", "グレー"], ["red", "赤"], ["orange", "オレンジ"], ["yellow", "黄"], ["green", "緑"],
  ["teal", "青緑"], ["blue", "青"], ["purple", "紫"], ["pink", "ピンク"],
];

const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];

let state = { me: null, members: [], tags: [], tasks: [], birthdays: [], categories: [], sharedColor: null, google: { configured: false, connected: false } };
const VIEWS = ["calendar", "history", "tasks"];
// 通知から開いたとき（/?view=history）はそのタブを開く
const requestedView = new URLSearchParams(location.search).get("view");
let view = [requestedView, localStorage.getItem("view")].find((v) => VIEWS.includes(v)) ?? "calendar";
// お知らせの通知から開いたとき（/?view=calendar&day=…&event=…）は、その予定を開く
let requestedEvent = eventFromUrl(new URLSearchParams(location.search));
if (requestedView) history.replaceState(null, "", "/");
let statusFilter = "active";
let assigneeFilter = "all"; // "all" | ALL | ユーザー名
let tagFilter = "all"; // "all" | "none" | タグ ID

function eventFromUrl(params) {
  const day = params.get("day") ?? "";
  return params.get("event") && /^\d{4}-\d{2}-\d{2}$/.test(day) ? { id: params.get("event"), day } : null;
}

class AuthRequired extends Error {}

async function api(path, options = {}) {
  const res = await fetch(`/api${path}`, {
    ...options,
    headers: { "Content-Type": "application/json" },
  });
  const body = res.status === 204 ? null : await res.json().catch(() => ({}));
  if (res.status === 401 && path !== "/login") {
    showAuth("login");
    throw new AuthRequired(body?.error ?? "ログインしてください");
  }
  if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
  return body;
}

function showError(e) {
  if (e instanceof AuthRequired) return;
  const el = $("#error");
  el.textContent = `エラー: ${e.message}`;
  el.hidden = false;
  setTimeout(() => (el.hidden = true), 5000);
}

async function loadState() {
  try {
    state = await api("/state");
    render();
  } catch (e) {
    showError(e);
  }
}

// タスク・メンバーなどと、Google カレンダーの予定を取り直す
async function load() {
  await loadState();
  if (state.me) await loadEvents();
}

// 変更を送ってから全体を取り直す（並び順・完了状態はサーバー側で決まる）
async function mutate(path, method, body) {
  let ok = true;
  try {
    await api(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch (e) {
    ok = false;
    showError(e);
  }
  if (state.me) await loadState();
  return ok;
}

// ---- ログイン・初期設定 ----

function showAuth(mode) {
  state.me = null;
  $("#settings").close();
  $("#event-dialog").close();
  $("#event-view").close();
  $("#task-dialog").close();
  $("#app").hidden = true;
  $("#tabs").hidden = true;
  $("#auth").hidden = false;
  $("#login-form").hidden = mode !== "login";
  $("#setup-form").hidden = mode !== "setup";
  $("#auth-error").textContent = "";
  (mode === "login" ? $("#login-username") : $("#setup-username")).focus();
}

async function enterApp() {
  $("#auth").hidden = true;
  $("#app").hidden = false;
  $("#tabs").hidden = false;
  await load();
  if (requestedEvent) {
    const target = requestedEvent;
    requestedEvent = null;
    await openLinkedEvent(target);
  }
}

async function submitAuth(path, body, form) {
  try {
    await api(path, { method: "POST", body: JSON.stringify(body) });
    form.reset();
    await enterApp();
  } catch (e) {
    $("#auth-error").textContent = e.message;
  }
}

$("#login-form").addEventListener("submit", (e) => {
  e.preventDefault();
  submitAuth("/login", { username: $("#login-username").value, pin: $("#login-pin").value }, e.target);
});

$("#setup-form").addEventListener("submit", (e) => {
  e.preventDefault();
  submitAuth("/setup", {
    username: $("#setup-username").value,
    name: $("#setup-name").value,
    pin: $("#setup-pin").value,
  }, e.target);
});

$("#logout").addEventListener("click", async () => {
  try {
    // ログアウトした端末には通知を送らない
    const sub = pushSupported ? await currentSubscription().catch(() => null) : null;
    if (sub) {
      await api("/push/unsubscribe", { method: "POST", body: JSON.stringify({ endpoint: sub.endpoint }) }).catch(() => {});
      await sub.unsubscribe().catch(() => {});
    }
    await api("/logout", { method: "POST" });
  } catch (e) {
    showError(e);
  }
  showAuth("login");
});

// ---- 表示 ----

function today() {
  const d = new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 10);
}

const nameOf = (username) =>
  username === ALL ? "全員" : state.members.find((m) => m.username === username)?.name ?? username;
const tagById = (id) => state.tags.find((t) => t.id === id);

// 自分を先頭に並べたメンバー
const membersMeFirst = () =>
  [...state.members].sort((a, b) => (b.username === state.me) - (a.username === state.me));

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function setOptions(select, options, value) {
  select.replaceChildren(...options.map(([v, label]) => new Option(label, v)));
  select.value = options.some(([v]) => v === value) ? value : options[0]?.[0] ?? "";
  return select.value;
}

function assigneeOptions() {
  return [
    ...membersMeFirst().map((m) => [m.username, m.username === state.me ? `${m.name}（自分）` : m.name]),
    [ALL, "全員"],
  ];
}

function tagChip(tag) {
  return el("span", { className: `chip tag c-${tag.color}`, textContent: tag.name });
}

// タグを選ぶドロップダウン。閉じたときに選択が変わっていれば onChange を呼ぶ
function tagPicker(selected, onChange) {
  const current = new Set(selected);
  const summary = el("summary");
  const renderSummary = () => {
    const chips = [...current].map(tagById).filter(Boolean).map(tagChip);
    summary.replaceChildren(...(chips.length ? chips : [el("span", { className: "placeholder", textContent: "＋タグ" })]));
  };

  const menu = el("div", { className: "menu" });
  if (state.tags.length === 0) {
    menu.append(el("p", { className: "note", textContent: "「設定」からタグを追加できます" }));
  }
  for (const tag of state.tags) {
    const box = el("input", { type: "checkbox", checked: current.has(tag.id) });
    box.addEventListener("change", () => {
      box.checked ? current.add(tag.id) : current.delete(tag.id);
      renderSummary();
    });
    menu.append(el("label", {}, box, tagChip(tag)));
  }

  const details = el("details", { className: "tag-picker" }, summary, menu);
  details.addEventListener("toggle", () => {
    const changed = current.size !== selected.length || selected.some((id) => !current.has(id));
    if (!details.open && changed) onChange([...current]);
  });
  renderSummary();
  return details;
}

// 開いているタグ選択は、外側をクリックしたら閉じる
document.addEventListener("click", (e) => {
  for (const d of document.querySelectorAll("details.tag-picker[open]")) {
    if (!d.contains(e.target)) d.open = false;
  }
});

const memberById = (username) => state.members.find((m) => m.username === username);

// 全員の作業では、チェックボックスは自分の分の完了を表す
function taskToggle(task) {
  const shared = task.assignee === ALL;
  const toggle = el("input", { type: "checkbox", className: "toggle" });
  toggle.checked = shared ? task.completedBy.includes(state.me) : task.done;
  toggle.title = shared ? "自分の分を完了" : "完了";
  toggle.setAttribute("aria-label", toggle.title);
  toggle.addEventListener("change", () => mutate(`/tasks/${task.id}`, "PATCH", { done: toggle.checked }));
  return toggle;
}

// ある人から見て「自分の分が終わったか」。全員の作業は本人の分だけで判定する
function isDoneFor(task, username) {
  if (task.assignee === ALL && username) return task.completedBy.includes(username);
  return task.done;
}

function isVisible(task) {
  let viewer = null;
  if (assigneeFilter === ALL) {
    if (task.assignee !== ALL) return false;
  } else if (assigneeFilter !== "all") {
    if (task.assignee !== assigneeFilter && task.assignee !== ALL) return false;
    viewer = assigneeFilter;
  }
  if (tagFilter === "none" && task.tags.length > 0) return false;
  if (tagFilter !== "all" && tagFilter !== "none" && !task.tags.includes(tagFilter)) return false;

  const done = isDoneFor(task, viewer);
  return statusFilter === "all" || (statusFilter === "done" ? done : !done);
}

function render() {
  renderView();
  // Google フォトのアルバムへのリンク。写真を 1 枚でも上げてアルバムができてから出す
  const album = $("#open-album");
  album.hidden = !state.google.albumUrl;
  album.href = state.google.albumUrl ?? "#";
  renderFilters();
  renderTasks();
  renderCalendar();
  if ($("#settings").open) renderSettings();
}

function renderView() {
  $("#calendar-view").hidden = view !== "calendar";
  $("#tasks-view").hidden = view !== "tasks";
  const historyHidden = $("#history-view").hidden;
  $("#history-view").hidden = view !== "history";
  // 履歴タブを開くたびに最新を取り直す
  if (view === "history" && historyHidden && state.me) loadHistory();
  // カレンダーは画面の高さいっぱいに表示する（ページ全体はスクロールさせない）
  const calendarMode = view === "calendar";
  if (document.body.classList.contains("calendar-mode") !== calendarMode) {
    document.body.classList.toggle("calendar-mode", calendarMode);
    if (calendarMode) renderCalendar();
  }
  for (const b of document.querySelectorAll("#tabs button[data-view]")) {
    if (b.dataset.view === view) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
}

$("#tabs").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-view]");
  if (!btn) return;
  view = btn.dataset.view;
  localStorage.setItem("view", view);
  renderView();
});

// ---- 履歴 ----

let historyEntries = [];
let historyMore = false;
let historyLoading = false;

async function loadHistory(more = false) {
  if (historyLoading) return;
  historyLoading = true;
  $("#history-status").textContent = "読み込み中…";
  try {
    const before = more && historyEntries.length ? `?before=${historyEntries.at(-1).id}` : "";
    const res = await api(`/history${before}`);
    historyEntries = more ? [...historyEntries, ...res.entries] : res.entries;
    historyMore = res.more;
    $("#history-status").textContent = historyEntries.length ? "" : "まだ履歴はありません";
  } catch (e) {
    $("#history-status").textContent = "";
    showError(e);
  }
  historyLoading = false;
  renderHistory();
}

$("#history-more").addEventListener("click", () => loadHistory(true));

const HISTORY_ACTIONS = {
  create: "予定を追加",
  update: "予定を変更",
  delete: "予定を削除",
  photo_add: "写真・動画を追加",
  photo_remove: "写真・動画を外した",
};

// "2026-12-10" → "12/10(木)"
function shortDate(date) {
  const d = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}(${WEEKDAYS[d.getUTCDay()]})`;
}

// 予定の日時を 1 行で
function snapshotWhen(s) {
  if (s.allDay) return s.end && s.end !== s.start ? `${shortDate(s.start)}〜${shortDate(s.end)} 終日` : `${shortDate(s.start)} 終日`;
  const sameDay = s.start.slice(0, 10) === s.end.slice(0, 10);
  return `${shortDate(s.start)} ${s.start.slice(11, 16)}〜${sameDay ? "" : `${shortDate(s.end)} `}${s.end.slice(11, 16)}`;
}

const snapshotMembers = (s) => (s.members.length ? s.members.map(nameOf).join("・") : "未設定");
const snapshotCategory = (s) =>
  (s.members.length === 1 && state.categories.find((c) => c.id === s.category)?.name) || "予定";

// 変わった項目（[項目名, 前, 後]。前後を出さない項目は null）
function snapshotChanges(b, a) {
  const changes = [];
  const add = (label, x, y, show = true) => x !== y && changes.push([label, show ? x : null, show ? y : null]);
  add("タイトル", b.title, a.title);
  add("日時", snapshotWhen(b), snapshotWhen(a));
  add("誰の予定", snapshotMembers(b), snapshotMembers(a));
  add("分類", snapshotCategory(b), snapshotCategory(a));
  add("場所", b.location || "なし", a.location || "なし");
  add("URL", b.link || "なし", a.link || "なし");
  add("メモ", b.note, a.note, false);
  return changes;
}

function historyTime(at) {
  const d = new Date(at);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function historyDay(at) {
  const d = new Date(at);
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  const date = d.toISOString().slice(0, 10);
  if (date === today()) return "今日";
  if (date === addDays(today(), -1)) return "昨日";
  return date.slice(0, 4) === today().slice(0, 4) ? shortDate(date) : `${date.slice(0, 4)}年${shortDate(date)}`;
}

function renderHistory() {
  const list = $("#history-list");
  list.replaceChildren();
  let lastDay = null;
  for (const h of historyEntries) {
    const day = historyDay(h.at);
    if (day !== lastDay) {
      list.append(el("li", { className: "group", textContent: day }));
      lastDay = day;
    }
    const ev = h.after ?? h.before;
    const photo = h.action === "photo_add" || h.action === "photo_remove";
    let action = HISTORY_ACTIONS[h.action] ?? h.action;
    if (photo && h.count > 1) action = action.replace("写真・動画を", `写真・動画を ${h.count} 件`);
    const li = el("li", { className: "entry", tabIndex: 0 },
      el("div", { className: "h-head" },
        el("span", { textContent: nameOf(h.actor) }),
        el("span", { className: `h-action a-${h.action}`, textContent: action }),
        el("time", { textContent: historyTime(h.at) }),
      ),
    );
    if (ev) {
      li.append(
        el("div", { className: `h-title${h.action === "delete" ? " deleted" : ""}`, textContent: ev.title || "（タイトルなし）" }),
        el("div", { className: "h-when", textContent: photo && !ev.title ? shortDate(ev.start) : snapshotWhen(ev) }),
      );
    }
    if (h.action === "update" && h.before && h.after) {
      const changes = snapshotChanges(h.before, h.after);
      if (changes.length) {
        li.append(el("ul", { className: "h-changes" },
          ...changes.map(([label, x, y]) => el("li", {},
            `${label}: `,
            ...(x === null ? ["変更"] : [el("span", { className: "old", textContent: x }), " → ", y]),
          )),
        ));
      }
    }
    // 予定の日を開く（削除した予定は、その日を開くだけ）
    const open = () => {
      if (!ev) return;
      view = "calendar";
      localStorage.setItem("view", view);
      renderView();
      selectDay(ev.start.slice(0, 10));
    };
    li.addEventListener("click", open);
    li.addEventListener("keydown", (e) => e.key === "Enter" && open());
    list.append(li);
  }
  $("#history-more").hidden = !historyMore;
}

// 「タスクを追加」の画面を開く
function openTaskDialog() {
  $("#title").value = "";
  $("#due").value = "";
  setOptions($("#assignee"), assigneeOptions(), state.me);
  $("#new-task-tags-field").hidden = state.tags.length === 0;
  $("#new-task-tags").replaceChildren(...state.tags.map((t) =>
    el("label", { className: `member-check c-${t.color}` },
      el("input", { type: "checkbox", value: t.id }),
      el("span", { textContent: t.name }))));
  $("#new-task-error").textContent = "";
  $("#task-dialog").showModal();
  $("#title").focus();
}

$("#task-fab").addEventListener("click", openTaskDialog);
$("#empty-add").addEventListener("click", openTaskDialog);

function renderFilters() {
  assigneeFilter = setOptions($("#assignee-filter"), [
    ["all", "すべての担当"],
    ...membersMeFirst().map((m) => [m.username, m.username === state.me ? "自分のやること" : `${m.name}のやること`]),
    [ALL, "全員でやる作業"],
  ], assigneeFilter);
  tagFilter = setOptions($("#tag-filter"), [
    ["all", "すべてのタグ"],
    ...state.tags.map((t) => [t.id, t.name]),
    ["none", "タグなし"],
  ], tagFilter);
}

function renderTasks() {
  const list = $("#tasks");
  list.replaceChildren();
  const visible = state.tasks.filter(isVisible);
  const tpl = $("#task-template");
  const now = today();

  for (const task of visible) {
    const li = tpl.content.firstElementChild.cloneNode(true);
    const shared = task.assignee === ALL;
    li.classList.toggle("done", task.done);
    li.classList.toggle("overdue", !task.done && task.due !== null && task.due < now);
    li.classList.toggle("shared", shared);
    const update = (changes) => mutate(`/tasks/${task.id}`, "PATCH", changes);

    li.querySelector(".toggle").replaceWith(taskToggle(task));

    const title = li.querySelector(".title");
    title.textContent = task.title;
    const edit = () => startEdit(title, task);
    title.addEventListener("dblclick", edit);
    title.addEventListener("keydown", (e) => e.key === "Enter" && edit());

    const assignee = li.querySelector(".assignee");
    setOptions(assignee, assigneeOptions(), task.assignee);
    assignee.addEventListener("change", () => update({ assignee: assignee.value }));

    if (shared) {
      li.querySelector(".progress").replaceChildren(
        ...membersMeFirst().map((m) => {
          const ok = task.completedBy.includes(m.username);
          return el("span", { className: ok ? "chip ok" : "chip", textContent: `${ok ? "✓" : "○"} ${m.name}` });
        }),
      );
    }

    li.querySelector(".tags").replaceChildren(tagPicker(task.tags, (ids) => update({ tags: ids })));

    const due = li.querySelector(".due");
    due.value = task.due ?? "";
    due.addEventListener("change", () => update({ due: due.value || null }));

    li.querySelector(".delete").addEventListener("click", () => {
      if (confirm(`「${task.title}」を削除しますか？`)) mutate(`/tasks/${task.id}`, "DELETE");
    });
    list.append(li);
  }
  $("#empty").hidden = visible.length > 0;
  $("#empty-text").textContent = state.tasks.length ? "この条件のタスクはありません" : "タスクはまだありません";
}

function startEdit(span, task) {
  const input = el("input", { type: "text", className: "title-edit", value: task.title, maxLength: 500 });
  span.replaceWith(input);
  input.focus();

  let finished = false;
  const finish = (save) => {
    if (finished) return;
    finished = true;
    const value = input.value.trim();
    if (save && value && value !== task.title) mutate(`/tasks/${task.id}`, "PATCH", { title: value });
    else render();
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") finish(true);
    if (e.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
}

// ---- カレンダー ----

let month = today().slice(0, 7); // 表示中の月 "YYYY-MM"
let selectedDay = today();
let calFilter = "all"; // 誰: "all" | SHARED_FILTER | ユーザー名 | YEARLY_FILTER
let calCatFilter = "all"; // 分類: "all" | NO_CATEGORY | 分類 ID
let events = [];
let eventsRequest = 0;

function addDays(date, days) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const weekday = (date) => new Date(`${date}T00:00:00Z`).getUTCDay();
// ---- 日本の祝日（法律のルールから計算する。2000〜2099 年） ----

const holidayCache = new Map();

function holidaysOf(year) {
  if (holidayCache.has(year)) return holidayCache.get(year);
  const map = new Map();
  const ymd = (m, d) => `${year}-${pad2(m)}-${pad2(d)}`;
  const set = (m, d, name) => map.set(ymd(m, d), name);
  // その月の第 n 月曜日
  const monday = (m, n) => {
    const first = new Date(Date.UTC(year, m - 1, 1)).getUTCDay();
    return 1 + ((8 - first) % 7) + (n - 1) * 7;
  };
  const equinox = (base) => Math.floor(base + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4));

  set(1, 1, "元日");
  set(1, monday(1, 2), "成人の日");
  set(2, 11, "建国記念の日");
  if (year >= 2020) set(2, 23, "天皇誕生日");
  set(3, equinox(20.8431), "春分の日");
  set(4, 29, year >= 2007 ? "昭和の日" : "みどりの日");
  set(5, 3, "憲法記念日");
  if (year >= 2007) set(5, 4, "みどりの日");
  set(5, 5, "こどもの日");
  // 東京オリンピックの年は日付が動いた
  if (year === 2020) set(7, 23, "海の日");
  else if (year === 2021) set(7, 22, "海の日");
  else set(7, year >= 2003 ? monday(7, 3) : 20, "海の日");
  if (year === 2020) set(8, 10, "山の日");
  else if (year === 2021) set(8, 8, "山の日");
  else if (year >= 2016) set(8, 11, "山の日");
  set(9, year >= 2003 ? monday(9, 3) : 15, "敬老の日");
  set(9, equinox(23.2488), "秋分の日");
  if (year === 2020) set(7, 24, "スポーツの日");
  else if (year === 2021) set(7, 23, "スポーツの日");
  else set(10, monday(10, 2), year >= 2020 ? "スポーツの日" : "体育の日");
  set(11, 3, "文化の日");
  set(11, 23, "勤労感謝の日");
  if (year <= 2018) set(12, 23, "天皇誕生日");
  if (year === 2019) {
    set(5, 1, "天皇の即位の日");
    set(10, 22, "即位礼正殿の儀");
  }

  // 振替休日：祝日が日曜日なら、その後の祝日でない最初の日
  for (const date of [...map.keys()].sort()) {
    if (weekday(date) !== 0) continue;
    let d = addDays(date, 1);
    while (map.has(d)) d = addDays(d, 1);
    map.set(d, "振替休日");
  }
  // 国民の休日：祝日にはさまれた平日
  for (const date of [...map.keys()].sort()) {
    const next = addDays(date, 1);
    if (!map.has(next) && map.has(addDays(date, 2)) && weekday(next) !== 0) map.set(next, "国民の休日");
  }
  holidayCache.set(year, map);
  return map;
}

const holidayName = (date) => holidaysOf(Number(date.slice(0, 4))).get(date) ?? null;

const formatDay = (date) => `${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日（${WEEKDAYS[weekday(date)]}）`;

// 表示する 6 週間（日曜はじまり）
function gridRange() {
  const first = `${month}-01`;
  const start = addDays(first, -weekday(first));
  return { start, end: addDays(start, 41) };
}

async function loadEvents() {
  const request = ++eventsRequest;
  if (!state.google.connected) {
    events = [];
    agendaEvents = [];
    photos = [];
    renderCalendar();
    return;
  }
  const { start, end } = gridRange();
  $("#cal-loading").hidden = false;
  if (calMode === "list") loadAgenda();
  try {
    const list = await api(`/events?from=${start}&to=${end}`);
    if (request !== eventsRequest) return;
    events = list;
    await loadPhotos();
  } catch (e) {
    showError(e);
    // 接続が切れていたら、設定の表示を新しくする
    if (request === eventsRequest) await loadState();
  } finally {
    if (request === eventsRequest) {
      $("#cal-loading").hidden = true;
      renderCalendar();
      if ($("#event-dialog").open) renderEventPhotos();
      refreshEventView();
    }
  }
}

// 月を切り替える。選択する日を指定しなければ、今日（その月にあれば）か 1 日を選ぶ
function showMonth(next, day) {
  month = next;
  selectedDay = day ?? (today().startsWith(next) ? today() : `${next}-01`);
  events = [];
  photos = [];
  renderCalendar();
  loadEvents();
}

const shiftMonth = (ym, delta) => {
  const [y, m] = ym.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + delta, 1)).toISOString().slice(0, 7);
};

// 予定がかかる最初の日と最後の日
function eventSpan(ev) {
  const start = ev.start.slice(0, 10);
  let end = ev.end.slice(0, 10);
  // 0:00 ちょうどに終わる予定は、その日にはかからない
  if (!ev.allDay && end > start && ev.end.slice(11) === "00:00") end = addDays(end, -1);
  return [start, end < start ? start : end];
}

// 予定のメンバー（ユーザー名）。古い「全員」の予定は全メンバー、Google 側で作られた予定は空
function eventMembers(ev) {
  if (ev.members.includes(ALL)) return state.members.map((m) => m.username);
  return membersMeFirst().map((m) => m.username).filter((u) => ev.members.includes(u));
}

// 分類のその人の色（決めていなければその人の色）
const categoryColor = (category, username) => category.colors[username] ?? memberById(username)?.color ?? "gray";

// 予定の分類。1 人の予定のときだけ有効（消した分類は分類なし＝「予定」扱い）
function eventCategory(ev) {
  if (!ev.category) return null;
  const category = state.categories.find((c) => c.id === ev.category);
  return category && eventMembers(ev).length === 1 ? category : null;
}

// 1 人の予定はその人（分類があれば分類のその人の色）の色、複数人の予定は「複数人の予定の色」、未設定はグレー
function eventColor(ev) {
  const category = eventCategory(ev);
  const members = eventMembers(ev);
  if (category) return categoryColor(category, members[0]);
  if (members.length === 1) return memberById(members[0]).color;
  return members.length > 1 ? state.sharedColor ?? "gray" : "gray";
}

// 予定のメンバーを色付きの名前で並べる
function eventOwners(ev) {
  const members = eventMembers(ev);
  const category = eventCategory(ev);
  if (category) {
    return el("span", { className: "owners" },
      el("span", { className: `chip tag c-${categoryColor(category, members[0])}`, textContent: `${nameOf(members[0])}・${category.name}` }));
  }
  return el("span", { className: "owners" },
    ...(members.length
      ? members.map((u) => el("span", { className: `chip tag c-${memberById(u).color}`, textContent: nameOf(u) }))
      : [el("span", { className: "chip", textContent: "未設定" })]),
  );
}

const SHARED_FILTER = "only:shared"; // 2 人（複数人）の予定だけ
const YEARLY_FILTER = "only:yearly"; // 誕生日と毎年の予定（記念日）だけ

const NO_CATEGORY = "none"; // 分類の絞り込みの「予定」（分類なし）

// 「誰」の絞り込みと「分類」の絞り込みの両方に合う予定だけ出す
function eventVisible(ev) {
  if (calFilter === YEARLY_FILTER) return ev.yearly;
  if (calCatFilter !== "all" && (eventCategory(ev)?.id ?? NO_CATEGORY) !== calCatFilter) return false;
  if (calFilter === "all") return true;
  if (calFilter === SHARED_FILTER) return eventMembers(ev).length >= 2;
  const members = eventMembers(ev);
  return members.length === 0 || members.includes(calFilter);
}

// タスクは、分類で絞り込んでいないときだけ出す
function taskVisibleOnCalendar(task) {
  if (task.due === null || calCatFilter !== "all" || calFilter === YEARLY_FILTER) return false;
  if (calFilter === SHARED_FILTER) return task.assignee === ALL;
  return calFilter === "all" || task.assignee === calFilter || task.assignee === ALL;
}

// 誕生日は「すべて」（分類も「すべての分類」）と「誕生日・記念日」のときだけ出す
const birthdaysVisible = () => calFilter === YEARLY_FILTER || (calFilter === "all" && calCatFilter === "all");

// ---- 誕生日 ----

const isLeap = (y) => y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);

// その年の誕生日の日付（2/29 生まれは、うるう年でない年は 2/28）
function birthdayIn(b, year) {
  const day = b.month === 2 && b.day === 29 && !isLeap(year) ? 28 : b.day;
  return `${year}-${String(b.month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

// 期間内にある、表示する誕生日 [{ birthday, date }]
function birthdaysBetween(start, end) {
  const list = [];
  if (!birthdaysVisible()) return list;
  for (const b of state.birthdays.filter((b) => b.visible)) {
    for (let y = Number(start.slice(0, 4)); y <= Number(end.slice(0, 4)); y++) {
      const date = birthdayIn(b, y);
      if (date >= start && date <= end) list.push({ birthday: b, date });
    }
  }
  return list;
}

// その日に何歳になるか（生まれた年がわからなければ null）
const ageOn = (b, date) => (b.year ? Number(date.slice(0, 4)) - b.year : null);

function birthdayLabel(b, date) {
  const age = ageOn(b, date);
  return `${b.name}の誕生日${age !== null && age >= 0 ? `（${age}歳）` : ""}`;
}

// 日付 → その日の予定・タスク・誕生日
function itemsByDay(start, end) {
  const map = new Map();
  const push = (day, item) => {
    if (!map.has(day)) map.set(day, { events: [], tasks: [], birthdays: [] });
    map.get(day)[item.kind].push(item.value);
  };
  for (const { birthday, date } of birthdaysBetween(start, end)) push(date, { kind: "birthdays", value: birthday });
  for (const ev of events.filter(eventVisible)) {
    const [s, e] = eventSpan(ev);
    for (let d = s < start ? start : s; d <= e && d <= end; d = addDays(d, 1)) push(d, { kind: "events", value: ev });
  }
  for (const task of state.tasks.filter(taskVisibleOnCalendar)) {
    if (task.due >= start && task.due <= end) push(task.due, { kind: "tasks", value: task });
  }
  for (const items of map.values()) {
    items.events.sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.start.localeCompare(b.start));
  }
  return map;
}

function eventTimeLabel(ev, day) {
  if (ev.allDay) return "終日";
  const [s, e] = eventSpan(ev);
  const startTime = ev.start.slice(11, 16);
  const endTime = ev.end.slice(11, 16);
  if (s === e) return `${startTime}–${endTime}`;
  if (day === s) return `${startTime}〜`;
  if (day === e) return `〜${endTime}`;
  return "終日";
}

function renderCalendar() {
  if (!state.me) return;
  const [y, m] = month.split("-").map(Number);
  $("#cal-title").textContent = `${y}年${m}月`;

  calFilter = setOptions($("#cal-filter"), [
    ["all", "すべて"],
    [SHARED_FILTER, state.members.length === 2 ? "2人の予定" : "複数人の予定"],
    ...membersMeFirst().map((mem) => [mem.username, `${mem.name}の予定`]),
    [YEARLY_FILTER, "誕生日・記念日"],
  ], calFilter);
  const catFilter = $("#cal-cat-filter");
  calCatFilter = setOptions(catFilter, [
    ["all", "すべての分類"],
    [NO_CATEGORY, "予定"],
    ...state.categories.map((c) => [c.id, c.name]),
  ], calCatFilter);
  // 分類がないとき・「誕生日・記念日」のときは分類の選択は使わない
  $("#cal-cat-field").hidden = state.categories.length === 0;
  catFilter.disabled = calFilter === YEARLY_FILTER;
  renderFilterButton();
  renderCalMode();

  const banner = $("#google-banner");
  banner.hidden = state.google.connected;
  banner.textContent = state.google.configured
    ? "Google カレンダーが接続されていません。「設定」から接続すると予定を共有できます（期限付きのタスクは表示されます）。"
    : "Google カレンダー連携がまだサーバーに設定されていません（期限付きのタスクだけを表示しています）。";

  const { start, end } = gridRange();
  const byDay = itemsByDay(start, end);
  const now = today();
  const grid = $("#cal-grid");
  const maxLanes = lanesThatFit(grid);
  grid.replaceChildren(el("div", { className: "cal-weekdays" },
    ...WEEKDAYS.map((w, i) => el("div", { className: `cal-weekday wd-${i}`, textContent: w }))));

  for (let weekStart = start; weekStart <= end; weekStart = addDays(weekStart, 7)) {
    const days = Array.from({ length: 7 }, (_, i) => addDays(weekStart, i));
    const week = el("div", { className: "cal-week" });

    // 日付のマス（タップで日を選ぶ）
    for (const day of days) {
      const items = byDay.get(day) ?? { events: [], tasks: [], birthdays: [] };
      const photoCount = photoCountOnDay(items.events);
      const holiday = holidayName(day);
      const cell = el("button", {
        type: "button",
        className: [
          "cal-cell",
          `wd-${weekday(day)}`,
          holiday && "holiday",
          day.slice(0, 7) !== month && "other-month",
          day === now && "today",
          day === selectedDay && "selected",
        ].filter(Boolean).join(" "),
      }, el("span", { className: "cell-head" },
        el("span", { className: "num", textContent: Number(day.slice(8, 10)) }),
        holiday ? el("span", { className: "holiday-name", textContent: holiday }) : "",
        photoCount > 0 ? el("span", { className: "cal-photo", textContent: "📷" }) : "",
      ));
      cell.setAttribute(
        "aria-label",
        `${formatDay(day)}${holiday ? ` ${holiday}` : ""}${items.birthdays.map((b) => ` ${birthdayLabel(b, day)}`).join("")} 予定 ${items.events.length} 件、タスク ${items.tasks.length} 件${photoCount ? `、写真 ${photoCount} 枚` : ""}`,
      );
      // もう一度同じ日をタップしたらパネルを閉じる
      cell.addEventListener("click", () => (day === selectedDay && sheetOpen ? closeSheet() : selectDay(day)));
      cell.addEventListener("dblclick", () => openEventDialog(null, day));
      week.append(cell);
    }

    week.append(renderWeekItems(days, maxLanes));
    grid.append(week);
  }
  renderDayPanel(byDay.get(selectedDay));
  if (calMode === "list") renderAgenda();
}

// マスの高さに入る段の数（最後の段は「+N」に使うことがある）
function lanesThatFit(grid) {
  const mobile = matchMedia("(max-width: 480px)").matches;
  const top = mobile ? 19 : 21; // 日付の数字の高さ
  const lane = mobile ? 15 : 18; // 1 段の高さ（段の間を含む）
  const height = grid.clientHeight;
  if (!height) return 3;
  const weekdays = grid.querySelector(".cal-weekdays")?.offsetHeight ?? 22;
  const week = (height - weekdays - 7) / 6;
  return Math.max(1, Math.min(8, Math.floor((week - top - 2) / lane)));
}

// 1 週間分の予定・タスクを段に並べる。複数日の予定は 1 本の帯にする
function renderWeekItems(days, MAX_LANES) {
  const first = days[0];
  const last = days[6];
  const col = (day) => days.indexOf(day);

  // 週の中での区間 [from, to]（列番号）を持つ項目
  const segments = [];
  for (const ev of events.filter(eventVisible)) {
    const [s, e] = eventSpan(ev);
    if (e < first || s > last) continue;
    segments.push({
      kind: "event", ev,
      from: col(s < first ? first : s), to: col(e > last ? last : e),
      contLeft: s < first, contRight: e > last,
      multi: s !== e,
    });
  }
  for (const task of state.tasks.filter(taskVisibleOnCalendar)) {
    if (task.due >= first && task.due <= last) segments.push({ kind: "task", task, from: col(task.due), to: col(task.due), multi: false });
  }
  for (const { birthday, date } of birthdaysBetween(first, last)) {
    segments.push({ kind: "birthday", birthday, date, from: col(date), to: col(date), multi: false });
  }

  // 長い予定ほど上の段に。同じ日の中は誕生日 → 終日 → 時刻順 → タスク
  const order = (x) => (x.kind === "birthday" ? -1 : x.kind === "task" ? 2 : x.ev.allDay ? 0 : 1);
  segments.sort((a, b) =>
    Number(b.multi) - Number(a.multi) || a.from - b.from || (b.to - b.from) - (a.to - a.from) ||
    order(a) - order(b) || (a.ev?.start ?? "").localeCompare(b.ev?.start ?? ""));

  // 空いている一番上の段に入れる
  const lanes = [];
  for (const seg of segments) {
    let lane = 0;
    while ((lanes[lane] ?? []).some((o) => o.from <= seg.to && seg.from <= o.to)) lane++;
    (lanes[lane] ??= []).push(seg);
    seg.lane = lane;
  }

  // 最後の段に入りきらない項目がある日は、最後の段に「+N」を出す
  const overflow = days.map((_, c) => segments.filter((x) => x.from <= c && c <= x.to && x.lane >= MAX_LANES - 1).length);
  const crowded = days.map((_, c) => segments.some((x) => x.from <= c && c <= x.to && x.lane >= MAX_LANES));

  const box = el("div", { className: "cal-week-items" });
  const place = (node, from, to, lane) => {
    node.style.gridColumn = `${from + 1} / ${to + 2}`;
    node.style.gridRow = String(lane + 1);
    box.append(node);
  };
  const itemNode = (seg, contLeft, contRight) => {
    if (seg.kind === "birthday") {
      return el("span", {
        className: "cal-item birthday",
        textContent: `🎂${seg.birthday.name}`,
        title: birthdayLabel(seg.birthday, seg.date),
      });
    }
    if (seg.kind === "task") {
      const done = isDoneFor(seg.task, state.me);
      return el("span", { className: `cal-item task${done ? " done" : ""}`, textContent: seg.task.title });
    }
    const ev = seg.ev;
    return el("span", {
      className: [
        "cal-item", `c-${eventColor(ev)}`,
        (ev.allDay || seg.multi) && "all-day",
        contLeft && "cont-left", contRight && "cont-right",
      ].filter(Boolean).join(" "),
      textContent: ev.title,
      title: ev.allDay ? `終日 ${ev.title}` : `${ev.start.slice(11, 16)}〜 ${ev.title}`,
    });
  };

  for (const seg of segments) {
    if (seg.lane < MAX_LANES - 1) {
      place(itemNode(seg, seg.contLeft, seg.contRight), seg.from, seg.to, seg.lane);
    } else if (seg.lane === MAX_LANES - 1) {
      // 最後の段は「+N」を出さない日の部分だけをつなげて描く
      let c = seg.from;
      while (c <= seg.to) {
        if (crowded[c]) { c++; continue; }
        let d = c;
        while (d + 1 <= seg.to && !crowded[d + 1]) d++;
        place(itemNode(seg, seg.contLeft || c > seg.from, seg.contRight || d < seg.to), c, d, seg.lane);
        c = d + 1;
      }
    }
  }
  days.forEach((_, c) => {
    if (crowded[c]) place(el("span", { className: "cal-more", textContent: `+${overflow[c]}` }), c, c, MAX_LANES - 1);
  });
  return box;
}

// 日を選ぶ。open なら下からその日のパネルを出す
function selectDay(day, open = true) {
  // 日のパネルは月の表示に出すので、一覧のときは月の表示に戻す
  calMode = "month";
  selectedDay = day;
  if (open) setSheet(true, false);
  if (day.slice(0, 7) !== month) showMonth(day.slice(0, 7), day);
  else renderCalendar();
}

// ---- 日のパネル（下から出るシート） ----

let sheetOpen = false;

function setSheet(open, rerender = true) {
  sheetOpen = open;
  $("#day-panel").hidden = !open;
  document.body.classList.toggle("sheet-open", open);
  // パネルの分だけカレンダーが縮むので、段の数を計算し直す
  if (rerender) renderCalendar();
}

const closeSheet = () => setSheet(false);

$("#close-day").addEventListener("click", closeSheet);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && sheetOpen && !document.querySelector("dialog[open]")) closeSheet();
});

// パネルを左右にスワイプすると前日・翌日へ
let sheetTouch = null;
$("#day-panel").addEventListener("touchstart", (e) => {
  const t = e.touches[0];
  sheetTouch = e.touches.length === 1 ? { x: t.clientX, y: t.clientY } : null;
}, { passive: true });
$("#day-panel").addEventListener("touchend", (e) => {
  if (!sheetTouch) return;
  const t = e.changedTouches[0];
  const dx = t.clientX - sheetTouch.x;
  const dy = t.clientY - sheetTouch.y;
  sheetTouch = null;
  if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) selectDay(addDays(selectedDay, dx < 0 ? 1 : -1));
});

// 画面の大きさが変わったら、段の数を計算し直す
let resizeTimer = null;
addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => state.me && view === "calendar" && renderCalendar(), 150);
});

function renderDayPanel(items = { events: [], tasks: [], birthdays: [] }) {
  const holiday = holidayName(selectedDay);
  $("#day-title").textContent = holiday ? `${formatDay(selectedDay)} ${holiday}` : formatDay(selectedDay);
  const add = $("#add-event");
  add.disabled = !state.google.connected;
  add.title = state.google.connected ? "" : "Google カレンダーを接続すると予定を追加できます";

  const list = $("#day-items");
  list.replaceChildren(
    ...items.birthdays.map((b) =>
      el("li", { className: "day-birthday" },
        el("span", { className: "birthday-icon", textContent: "🎂" }),
        el("span", { className: "time", textContent: "誕生日" }),
        el("span", { className: "title", textContent: birthdayLabel(b, selectedDay) }),
      ),
    ),
    ...items.events.map((ev) => {
      const count = photosForEvent(ev.id).length;
      const li = el("li", { className: "day-event", tabIndex: 0 },
        el("span", { className: `dot c-${eventColor(ev)}` }),
        el("span", { className: "time", textContent: eventTimeLabel(ev, selectedDay) }),
        el("span", { className: "title" },
          el("span", { textContent: ev.title }),
          ev.recurring ? el("span", { className: "repeat-mark", textContent: " 🔁", title: "繰り返し予定" }) : "",
          eventExtras(ev)),
        count ? el("span", { className: "photo-count", textContent: `📷${count}` }) : "",
        eventOwners(ev),
      );
      li.addEventListener("click", () => openEventView(ev));
      li.addEventListener("keydown", (e) => e.key === "Enter" && openEventView(ev));
      return li;
    }),
    ...items.tasks.map((task) =>
      el("li", { className: `day-task${isDoneFor(task, state.me) ? " done" : ""}` },
        taskToggle(task),
        el("span", { className: "time", textContent: "タスク" }),
        el("span", { className: "title", textContent: task.title }),
        el("span", { className: "chip", textContent: nameOf(task.assignee) }),
      ),
    ),
  );
  if (list.children.length === 0) list.append(el("li", { className: "note", textContent: "予定・タスクはありません" }));
}

$("#cal-prev").addEventListener("click", () => { setSheet(false, false); showMonth(shiftMonth(month, -1)); });
$("#cal-next").addEventListener("click", () => { setSheet(false, false); showMonth(shiftMonth(month, 1)); });

// スマホではカレンダーを左右にスワイプして月を移動する
let touchStart = null;
$("#cal-grid").addEventListener("touchstart", (e) => {
  const t = e.touches[0];
  touchStart = e.touches.length === 1 ? { x: t.clientX, y: t.clientY } : null;
}, { passive: true });
$("#cal-grid").addEventListener("touchend", (e) => {
  if (!touchStart) return;
  const t = e.changedTouches[0];
  const dx = t.clientX - touchStart.x;
  const dy = t.clientY - touchStart.y;
  touchStart = null;
  if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) {
    setSheet(false, false);
    showMonth(shiftMonth(month, dx < 0 ? 1 : -1));
  }
});

// ---- これからの予定の一覧 ----

const AGENDA_DAYS = 90; // 1 回に読む日数（サーバーの上限は 100 日）
let calMode = localStorage.getItem("calMode") === "list" ? "list" : "month";
let agendaEvents = [];
let agendaChunks = 1; // 何回分先まで見ているか
let agendaRequest = 0;

const AGENDA_ICONS = {
  // 月の表示のときは一覧のアイコン、一覧のときはカレンダーのアイコンを出す
  month: ["これからの予定を一覧で見る", '<path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01"/>'],
  list: ["月のカレンダーに戻る", '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>'],
};

function renderCalMode() {
  const list = calMode === "list";
  $("#calendar-main").classList.toggle("list-mode", list);
  $("#agenda").hidden = !list;
  $(".cal-grid-wrap").hidden = list;
  const [label, icon] = AGENDA_ICONS[calMode];
  const btn = $("#toggle-agenda");
  if (btn.title === label) return;
  btn.title = label;
  btn.setAttribute("aria-label", label);
  btn.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg>`;
}

$("#toggle-agenda").addEventListener("click", () => {
  calMode = calMode === "list" ? "month" : "list";
  localStorage.setItem("calMode", calMode);
  closeMonthPicker();
  if (calMode === "list") {
    setSheet(false, false);
    agendaChunks = 1;
    $("#agenda").scrollTop = 0;
    loadAgenda();
  }
  renderCalendar();
});

$("#agenda-more").addEventListener("click", () => {
  agendaChunks++;
  loadAgenda();
});

const agendaEnd = () => addDays(today(), agendaChunks * AGENDA_DAYS - 1);

async function loadAgenda() {
  if (!state.google.connected) return;
  const request = ++agendaRequest;
  $("#agenda-status").textContent = "読み込み中…";
  $("#agenda-more").disabled = true;
  try {
    const start = today();
    const lists = await Promise.all(Array.from({ length: agendaChunks }, (_, i) =>
      api(`/events?from=${addDays(start, i * AGENDA_DAYS)}&to=${addDays(start, (i + 1) * AGENDA_DAYS - 1)}`)));
    if (request !== agendaRequest) return;
    // 区切りをまたぐ予定は両方に入っているので、1 つにする
    agendaEvents = [...new Map(lists.flat().map((ev) => [ev.id, ev])).values()];
    await loadPhotos();
  } catch (e) {
    showError(e);
  }
  if (request !== agendaRequest) return;
  $("#agenda-more").disabled = false;
  $("#agenda-status").textContent = "";
  renderAgenda();
  refreshEventView();
}

function agendaTime(ev, day) {
  const [s, e] = eventSpan(ev);
  if (s === e) return ev.allDay ? "終日" : `${ev.start.slice(11, 16)}–${ev.end.slice(11, 16)}`;
  // 何日も続く予定は、最初の日（始まっていれば今日）に 1 回だけ出す
  return `${ev.allDay || day !== s ? "" : ev.start.slice(11, 16)}〜${shortDate(e)}`;
}

function renderAgenda() {
  const start = today();
  const end = agendaEnd();
  const days = new Map();
  const push = (day, order, node) => {
    if (!days.has(day)) days.set(day, []);
    days.get(day).push({ order, node });
  };
  const row = (onOpen, ...children) => {
    const li = el("li", { className: "agenda-item", tabIndex: 0 }, ...children);
    li.addEventListener("click", onOpen);
    li.addEventListener("keydown", (e) => e.key === "Enter" && e.target === li && onOpen());
    return li;
  };
  for (const { birthday, date } of birthdaysBetween(start, end)) {
    push(date, "0", el("li", { className: "agenda-item static" },
      el("span", { className: "bar c-pink" }),
      el("span", { className: "time", textContent: "🎂" }),
      el("span", { className: "title", textContent: birthdayLabel(birthday, date) })));
  }
  for (const ev of agendaEvents.filter(eventVisible)) {
    const [s, e] = eventSpan(ev);
    if (e < start || s > end) continue;
    const day = s < start ? start : s;
    const count = photosForEvent(ev.id).length;
    push(day, ev.allDay || s < day ? "1" : `2${ev.start}`, row(() => openEventView(ev),
      el("span", { className: `bar c-${eventColor(ev)}` }),
      el("span", { className: "time", textContent: agendaTime(ev, day) }),
      el("span", { className: "title" }, el("span", { textContent: ev.title }), eventExtras(ev)),
      count ? el("span", { className: "photo-count", textContent: `📷${count}` }) : "",
      eventOwners(ev)));
  }
  for (const task of state.tasks.filter(taskVisibleOnCalendar)) {
    if (task.due < start || task.due > end) continue;
    push(task.due, "3", el("li", { className: `agenda-item static${isDoneFor(task, state.me) ? " done" : ""}` },
      taskToggle(task),
      el("span", { className: "time", textContent: "タスク" }),
      el("span", { className: "title", textContent: task.title }),
      el("span", { className: "chip", textContent: nameOf(task.assignee) })));
  }

  const nodes = [];
  let lastMonth = today().slice(0, 7);
  for (const day of [...days.keys()].sort()) {
    if (day.slice(0, 7) !== lastMonth) {
      lastMonth = day.slice(0, 7);
      nodes.push(el("li", { className: "agenda-month", textContent: `${Number(day.slice(0, 4))}年${Number(day.slice(5, 7))}月` }));
    }
    const holiday = holidayName(day);
    const near = day === start ? "今日 " : day === addDays(start, 1) ? "明日 " : "";
    nodes.push(el("li", { className: `agenda-day wd-${weekday(day)}${holiday ? " holiday" : ""}` },
      near ? el("strong", { textContent: near }) : "",
      `${formatDay(day)}${holiday ? ` ${holiday}` : ""}`));
    nodes.push(...days.get(day).sort((a, b) => a.order.localeCompare(b.order)).map((x) => x.node));
  }
  const loading = $("#agenda-more").disabled;
  if (!nodes.length && !loading) nodes.push(el("li", { className: "note", textContent: "予定・タスクはありません" }));
  $("#agenda-list").replaceChildren(...nodes);
  $("#agenda-more").hidden = !state.google.connected;
}

// ---- 絞り込みのボタン ----

function renderFilterButton() {
  const active = [
    calFilter !== "all" && $("#cal-filter").selectedOptions[0]?.textContent,
    calCatFilter !== "all" && calFilter !== YEARLY_FILTER && `分類: ${$("#cal-cat-filter").selectedOptions[0]?.textContent}`,
  ].filter(Boolean);
  const btn = $("#open-filter");
  btn.classList.toggle("active", active.length > 0);
  btn.title = active.length ? `絞り込み中（${active.join("・")}）` : "絞り込み";
  btn.setAttribute("aria-label", btn.title);
  $("#filter-clear").disabled = active.length === 0;
}

function setFilterPanel(open) {
  $("#filter-panel").hidden = !open;
  $("#open-filter").setAttribute("aria-expanded", String(open));
}

$("#open-filter").addEventListener("click", () => setFilterPanel($("#filter-panel").hidden));
$("#filter-clear").addEventListener("click", () => {
  calFilter = "all";
  calCatFilter = "all";
  setFilterPanel(false);
  renderCalendar();
});
document.addEventListener("click", (e) => {
  if (!$("#filter-panel").hidden && !e.target.closest(".filter-wrap")) setFilterPanel(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") setFilterPanel(false);
});

// 右下の「＋」。一覧のときは今日、月の表示のときは選んでいる日に追加する
$("#fab").addEventListener("click", () => openEventDialog(null, calMode === "list" ? today() : selectedDay));

// ---- 年月を選ぶ ----

let pickerYear = 0;

function renderMonthPicker() {
  $("#mp-year").textContent = `${pickerYear}年`;
  const now = today().slice(0, 7);
  $("#mp-months").replaceChildren(
    ...Array.from({ length: 12 }, (_, i) => {
      const ym = `${pickerYear}-${String(i + 1).padStart(2, "0")}`;
      const btn = el("button", {
        type: "button",
        textContent: `${i + 1}月`,
        className: [ym === month && "current", ym === now && "this-month"].filter(Boolean).join(" "),
      });
      btn.addEventListener("click", () => {
        closeMonthPicker();
        if (ym !== month) {
          setSheet(false, false);
          showMonth(ym);
        }
      });
      return btn;
    }),
  );
}

function openMonthPicker() {
  pickerYear = Number(month.slice(0, 4));
  renderMonthPicker();
  $("#month-picker").hidden = false;
  $("#cal-title").setAttribute("aria-expanded", "true");
}

function closeMonthPicker() {
  $("#month-picker").hidden = true;
  $("#cal-title").setAttribute("aria-expanded", "false");
}

$("#cal-title").addEventListener("click", () => ($("#month-picker").hidden ? openMonthPicker() : closeMonthPicker()));
$("#mp-prev-year").addEventListener("click", () => { pickerYear--; renderMonthPicker(); });
$("#mp-next-year").addEventListener("click", () => { pickerYear++; renderMonthPicker(); });
document.addEventListener("click", (e) => {
  if (!$("#month-picker").hidden && !e.target.closest(".month-picker-wrap")) closeMonthPicker();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("#month-picker").hidden) closeMonthPicker();
});

// ---- 検索 ----

let searchRequest = 0;

const formatDate = (date) => `${date.slice(0, 4)}年${formatDay(date)}`;

// 検索結果だけを閉じて、カレンダーに戻す
function hideSearchResults() {
  searchRequest++;
  $("#search-results").hidden = true;
  $("#calendar-main").hidden = false;
  $("#fab").hidden = false;
}

// 検索欄ごと閉じる
function closeSearch() {
  hideSearchResults();
  $("#search-input").value = "";
  $("#search-form").hidden = true;
  $("#open-search").setAttribute("aria-expanded", "false");
}

// 虫眼鏡ボタンで検索欄を出す（検索はカレンダーの画面で行う）
function openSearch() {
  if (view !== "calendar") {
    view = "calendar";
    localStorage.setItem("view", view);
    renderView();
  }
  $("#search-form").hidden = false;
  $("#open-search").setAttribute("aria-expanded", "true");
  $("#search-input").focus();
}

async function runSearch(query) {
  const request = ++searchRequest;
  $("#calendar-main").hidden = true;
  $("#fab").hidden = true;
  closeMonthPicker();
  $("#search-results").hidden = false;
  $("#search-status").textContent = "検索中…";
  $("#search-list").replaceChildren();

  const lower = query.toLowerCase();
  const tasks = state.tasks.filter((t) => t.title.toLowerCase().includes(lower));
  let found = [];
  let truncated = false;
  let failed = null;
  if (state.google.connected) {
    try {
      ({ events: found, truncated } = await api(`/search?q=${encodeURIComponent(query)}`));
    } catch (e) {
      failed = e;
    }
  }
  if (request !== searchRequest) return;

  // 今日以降は近い順、過去は新しい順に並べる
  const now = today();
  const items = [
    ...found.filter(eventVisible).map((ev) => ({ kind: "event", date: ev.start.slice(0, 10), sortKey: ev.start, ev })),
    ...tasks.map((task) => ({ kind: "task", date: task.due, sortKey: task.due ?? "", task })),
  ];
  const upcoming = items.filter((i) => i.date === null || i.date >= now)
    .sort((a, b) => Number(a.date === null) - Number(b.date === null) || a.sortKey.localeCompare(b.sortKey));
  const past = items.filter((i) => i.date !== null && i.date < now).sort((a, b) => b.sortKey.localeCompare(a.sortKey));

  const row = (item) => {
    const li = el("li", { tabIndex: 0 });
    if (item.kind === "event") {
      const ev = item.ev;
      li.append(
        el("span", { className: `dot c-${eventColor(ev)}` }),
        el("span", { className: "when" },
          el("span", { textContent: formatDate(item.date) }),
          el("span", { className: "time", textContent: ev.allDay ? "終日" : ev.start.slice(11, 16) }),
        ),
        el("span", { className: "title", textContent: ev.title }),
        eventOwners(ev),
      );
    } else {
      const task = item.task;
      li.className = isDoneFor(task, state.me) ? "done" : "";
      li.append(
        el("span", { className: "dot task-dot" }),
        el("span", { className: "when" },
          el("span", { textContent: task.due ? formatDate(task.due) : "期限なし" }),
          el("span", { className: "time", textContent: "タスク" }),
        ),
        el("span", { className: "title", textContent: task.title }),
        el("span", { className: "chip", textContent: nameOf(task.assignee) }),
      );
    }
    const open = () => {
      closeSearch();
      if (item.kind === "event") {
        if (calMode === "list") renderCalendar();
        else selectDay(item.date);
        openEventView(item.ev);
      } else if (item.task.due) {
        selectDay(item.task.due);
      } else {
        view = "tasks";
        localStorage.setItem("view", view);
        renderView();
      }
    };
    li.addEventListener("click", open);
    li.addEventListener("keydown", (e) => e.key === "Enter" && open());
    return li;
  };

  const list = $("#search-list");
  if (upcoming.length) list.append(el("li", { className: "group", textContent: "今日以降" }), ...upcoming.map(row));
  if (past.length) list.append(el("li", { className: "group", textContent: "過去" }), ...past.map(row));

  const notes = [];
  if (failed) notes.push(`予定を検索できませんでした: ${failed.message}`);
  else if (!state.google.connected) notes.push("Google カレンダーが未接続のため、タスクだけを検索しています。");
  if (truncated) notes.push("見つかった予定が多いため、一部だけを表示しています。言葉を足して絞り込んでください。");
  const total = upcoming.length + past.length;
  $("#search-status").textContent = [total ? `${total} 件見つかりました` : "見つかりませんでした", ...notes].join("\n");
}

$("#search-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const query = $("#search-input").value.trim();
  if (query) runSearch(query);
  else hideSearchResults();
  $("#search-input").blur(); // スマホのキーボードを閉じる
});
$("#search-input").addEventListener("keydown", (e) => e.key === "Escape" && closeSearch());
$("#search-input").addEventListener("input", (e) => {
  // ×ボタンなどで空にしたら検索を閉じる
  if (!e.target.value && !$("#search-results").hidden) hideSearchResults();
});
$("#search-clear").addEventListener("click", closeSearch);
$("#open-search").addEventListener("click", () => ($("#search-form").hidden ? openSearch() : closeSearch()));
$("#cal-today").addEventListener("click", () => selectDay(today(), false));
$("#cal-filter").addEventListener("change", (e) => {
  calFilter = e.target.value;
  renderCalendar();
});
$("#cal-cat-filter").addEventListener("change", (e) => {
  calCatFilter = e.target.value;
  renderCalendar();
});
$("#add-event").addEventListener("click", () => openEventDialog(null, selectedDay));

// ---- 予定を見る ----

let viewingEvent = null;

const REMINDERS = [
  ["10", "10分前"], ["30", "30分前"], ["60", "1時間前"], ["120", "2時間前"],
  ["morning", "当日の朝8時"], ["eve", "前日の夜8時"],
];

// 見る画面の日時。時刻は大きく読めるよう、日付と分けて出す
function viewWhen(ev) {
  const year = (date) => (date.slice(0, 4) === today().slice(0, 4) ? "" : `${date.slice(0, 4)}年`);
  const day = (date) => `${year(date)}${formatDay(date)}`;
  const from = ev.start.slice(0, 10);
  const to = ev.end.slice(0, 10);
  const time = (s) => (ev.allDay ? "" : s.slice(11, 16));
  if (from === to) {
    return [
      el("div", { textContent: day(from) }),
      el("div", { className: "view-time", textContent: ev.allDay ? "終日" : `${time(ev.start)} 〜 ${time(ev.end)}` }),
    ];
  }
  return [
    el("div", { textContent: `${day(from)} ${time(ev.start)} 〜` }),
    el("div", { textContent: `${day(to)} ${time(ev.end)}${ev.allDay ? "（終日）" : ""}` }),
  ];
}

// メモの中の URL はタップで開けるようにする
function linkify(text) {
  return text.split(/(https?:\/\/[^\s<>"'）」]+)/).map((part, i) =>
    i % 2 ? el("a", { href: part, target: "_blank", rel: "noopener", textContent: part }) : part);
}

function renderEventView() {
  const ev = viewingEvent;
  const row = (icon, label, ...children) => {
    const mark = el("span", { className: "view-icon", textContent: icon, title: label });
    mark.setAttribute("role", "img");
    mark.setAttribute("aria-label", label);
    return el("div", { className: "view-row" }, mark, el("div", { className: "view-value" }, ...children));
  };
  const place = ev.location.trim();
  const reminders = REMINDERS.filter(([code]) => ev.reminders?.includes(code)).map(([, label]) => label);
  $("#view-body").replaceChildren(...[
    el("h2", { className: `view-title c-${eventColor(ev)}`, textContent: ev.title }),
    row("🕒", "日時", ...viewWhen(ev)),
    row("👤", "誰の予定", eventOwners(ev)),
    (ev.recurring || ev.yearly) && row("🔁", "繰り返し", ev.yearly ? "毎年の予定" : "繰り返し予定"),
    reminders.length > 0 && row("🔔", "お知らせ", reminders.join("・")),
    place && row("📍", "場所", el("a", { href: mapsUrl(place), target: "_blank", rel: "noopener", textContent: place })),
    ev.link && row("🔗", "URL", el("a", { href: ev.link, target: "_blank", rel: "noopener", textContent: ev.link })),
    ev.note.trim() && row("📝", "メモ", el("div", { className: "view-note" }, ...linkify(ev.note.trim()))),
  ].filter(Boolean));

  const frame = $("#view-map-frame");
  const map = place && !isUrl(place) ? mapsEmbedUrl(place) : "";
  $("#view-map").hidden = !map;
  if (!map) frame.removeAttribute("src");
  else if (frame.getAttribute("src") !== map) frame.src = map;

  renderPhotoSection($("#view-photos"), photosForEvent(ev.id), {
    title: "写真・動画",
    onFiles: (files) => uploadPhotos(files, { eventId: ev.id, day: ev.start.slice(0, 10), title: ev.title }, $("#view-photos")),
  });
}

function openEventView(ev) {
  viewingEvent = ev;
  $("#view-photos .photo-status")?.remove(); // 前に開いた予定のアップロード結果を持ち越さない
  renderEventView();
  $("#event-view").showModal();
  $("#event-view").scrollTop = 0;
  // 検索で見つけた予定など、写真をまだ読んでいないもの
  if (state.google.photos && ![...events, ...agendaEvents].some((e) => e.id === ev.id)) refreshPhotos();
}

// 読み直した予定の内容を、開いている画面にも反映する
function refreshEventView() {
  if (!$("#event-view").open) return;
  viewingEvent = [...events, ...agendaEvents].find((e) => e.id === viewingEvent.id) ?? viewingEvent;
  renderEventView();
}

// 通知から開いた予定（消えていれば、その日を開くだけ）
async function openLinkedEvent({ id, day }) {
  selectDay(day);
  let ev = events.find((e) => e.id === id);
  if (!ev && state.google.connected) {
    try {
      ev = (await api(`/events?from=${day}&to=${day}`)).find((e) => e.id === id);
    } catch (e) {
      showError(e);
    }
  }
  if (ev && !document.querySelector("dialog[open]")) openEventView(ev);
}

$("#view-edit").addEventListener("click", () => {
  const ev = viewingEvent;
  $("#event-view").close();
  openEventDialog(ev);
});
$("#event-view").addEventListener("close", () => $("#view-map-frame").removeAttribute("src"));
$("#event-view").addEventListener("click", (e) => {
  // 外側（背景）をタップしたら閉じる
  if (e.target !== e.currentTarget) return;
  const r = e.currentTarget.getBoundingClientRect();
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) e.currentTarget.close();
});

// ---- 予定の追加・編集 ----

let editingEvent = null;

// 時刻は「時」と「分（5 分刻み）」を別々に選ぶ（スマホではそれぞれホイールで選べる）。
// 5 分刻みでない時刻の予定（Google 側で作ったものなど）は、その分も選択肢に足す
const pad2 = (n) => String(n).padStart(2, "0");
const HOURS = Array.from({ length: 24 }, (_, i) => pad2(i));
const MINUTES = Array.from({ length: 12 }, (_, i) => pad2(i * 5));

function setTimeSelect(pick, value) {
  const [h, m] = value.split(":");
  const minutes = MINUTES.includes(m) ? MINUTES : [...MINUTES, m].sort();
  const hour = pick.querySelector(".hour");
  const minute = pick.querySelector(".minute");
  hour.replaceChildren(...HOURS.map((t) => el("option", { value: t, textContent: t })));
  minute.replaceChildren(...minutes.map((t) => el("option", { value: t, textContent: t })));
  hour.value = h;
  minute.value = m;
}

const timeValue = (pick) => `${pick.querySelector(".hour").value}:${pick.querySelector(".minute").value}`;

function syncAllDay() {
  const allDay = $("#ev-allday").checked;
  for (const id of ["#ev-start-time", "#ev-end-time"]) $(id).hidden = allDay;
  syncReminders();
}

// ---- お知らせ ----

const checkedReminders = () => [...document.querySelectorAll("#ev-reminders input:checked:not(:disabled)")].map((box) => box.value);

function renderReminderChecks(selected) {
  $("#ev-reminders").replaceChildren(...REMINDERS.map(([code, label]) =>
    el("label", { className: "member-check c-orange" },
      el("input", { type: "checkbox", value: code, checked: selected.includes(code) }),
      el("span", { textContent: label }))));
}

// 終日の予定に「何分前」はなく、朝 8 時までに始まる予定に「当日の朝 8 時」はない
function syncReminders() {
  const allDay = $("#ev-allday").checked;
  const early = !allDay && timeValue($("#ev-start-time")) <= "08:00";
  for (const box of document.querySelectorAll("#ev-reminders input")) {
    box.disabled = box.value === "morning" ? early : allDay && box.value !== "eve";
    box.parentElement.hidden = box.disabled;
  }
}

async function showReminderHint() {
  const sub = pushSupported && Notification.permission === "granted" ? await currentSubscription().catch(() => null) : null;
  $("#ev-reminder-off").hidden = Boolean(sub);
}

function openEventDialog(ev, day = selectedDay) {
  if (!state.google.connected) {
    showError(new Error("Google カレンダーを接続すると予定を追加・編集できます"));
    return;
  }
  editingEvent = ev;
  $("#event-dialog-title").textContent = ev ? "予定を編集" : "予定を追加";
  $("#ev-title").value = ev?.title ?? "";
  $("#ev-allday").checked = ev?.allDay ?? false;
  // 新しい予定は、今の時刻のすぐ後の正時から 1 時間（21:42 なら 22:00〜23:00）
  const nowHour = new Date().getHours() + (new Date().getMinutes() > 0 ? 1 : 0);
  const startHour = Math.min(nowHour, 23);
  const pad = (n) => String(n).padStart(2, "0");
  $("#ev-start-date").value = ev ? ev.start.slice(0, 10) : day;
  $("#ev-end-date").value = ev ? ev.end.slice(0, 10) : startHour === 23 ? addDays(day, 1) : day;
  setTimeSelect($("#ev-start-time"), ev && !ev.allDay ? ev.start.slice(11, 16) : `${pad(startHour)}:00`);
  setTimeSelect($("#ev-end-time"), ev && !ev.allDay ? ev.end.slice(11, 16) : `${pad((startHour + 1) % 24)}:00`);
  rememberStart();
  // 新しい予定と、Google 側で作られた予定（未設定）は、ログインしている人を選んだ状態にする
  const selected = ev ? eventMembers(ev) : [];
  const checked = selected.length ? selected : [state.me];
  $("#ev-members").replaceChildren(
    ...membersMeFirst().map((m) =>
      el("label", { className: `member-check c-${m.color}` },
        el("input", { type: "checkbox", value: m.username, checked: checked.includes(m.username) }),
        el("span", { textContent: m.name }),
      ),
    ),
  );
  renderCategoryField(eventCategory(ev ?? { category: "" })?.id ?? "");
  $("#ev-location").value = ev?.location ?? "";
  $("#ev-link").value = ev?.link ?? "";
  updateMapPreview(true);
  updateLinkOpen();
  $("#ev-note").value = ev?.note ?? "";
  // 場所・URL・メモは、入っているときだけ最初から出す。空ならボタンを押したときに出す
  renderReminderChecks(ev?.reminders ?? []);
  for (const name of OPTIONAL_FIELDS) {
    showOptionalField(name, name === "reminder" ? checkedReminders().length > 0 : Boolean(fieldInput(name).value.trim()));
  }
  $("#ev-recurring").hidden = !ev?.recurring;
  // 繰り返し予定の 1 回分は、繰り返しを変えられない
  $("#ev-repeat-field").hidden = Boolean(ev?.recurring);
  $("#ev-until").value = "";
  renderRepeatOptions("");
  $("#ev-delete").hidden = !ev;
  $("#ev-duplicate").hidden = !ev;
  $("#ev-open").hidden = !ev?.url;
  $("#ev-open").href = ev?.url ?? "#";
  $("#ev-error").textContent = "";
  pendingFiles = [];
  // 前に開いた予定のアップロード結果を持ち越さない
  $("#ev-photos-section .photo-status")?.remove();
  renderEventPhotos();
  syncAllDay();
  $("#event-dialog").showModal();
  if (!ev) $("#ev-title").focus();
}

$("#ev-allday").addEventListener("change", syncAllDay);

// 分類は 1 人の予定にだけ付く。「誰の予定」が 1 人のときだけ選べる
const checkedMembers = () => [...document.querySelectorAll("#ev-members input:checked")].map((box) => box.value);

function renderCategoryField(value = $("#ev-category").value) {
  const members = checkedMembers();
  const single = members.length === 1;
  $("#ev-category-field").hidden = state.categories.length === 0 || !single;
  setOptions($("#ev-category"), [
    ["", "予定"],
    ...state.categories.map((c) => [c.id, c.name]),
  ], single ? value : "");
  const category = state.categories.find((c) => c.id === $("#ev-category").value);
  const color = single ? (category ? categoryColor(category, members[0]) : memberById(members[0])?.color) : state.sharedColor;
  $("#ev-category").className = `c-${color ?? "gray"}`;
}

$("#ev-category").addEventListener("change", () => renderCategoryField());
$("#ev-members").addEventListener("change", () => renderCategoryField());

// 開始（日付・時・分）を動かしたら、予定の長さを保ったまま終了も同じだけ動かす
let previousStart = null;
// "YYYY-MM-DD" と "HH:MM" を分に（夏時間の影響を受けないよう UTC で数える）
const toMinutes = (date, time) => Date.parse(`${date}T${time}:00Z`) / 60000;
const startMinutes = () => toMinutes($("#ev-start-date").value, timeValue($("#ev-start-time")));
const rememberStart = () => (previousStart = $("#ev-start-date").value ? startMinutes() : null);

function shiftEnd() {
  const endDate = $("#ev-end-date");
  if (!$("#ev-start-date").value) return;
  const start = startMinutes();
  if (previousStart !== null && endDate.value) {
    const end = toMinutes(endDate.value, timeValue($("#ev-end-time"))) + (start - previousStart);
    const iso = new Date(end * 60000).toISOString();
    endDate.value = iso.slice(0, 10);
    setTimeSelect($("#ev-end-time"), iso.slice(11, 16));
  }
  if (endDate.value < $("#ev-start-date").value) endDate.value = $("#ev-start-date").value;
  rememberStart();
}

$("#ev-start-date").addEventListener("change", () => {
  shiftEnd();
  renderRepeatOptions();
});
$("#ev-start-time").addEventListener("change", () => {
  shiftEnd();
  syncReminders();
});

// ---- 繰り返し ----

// 開始日に合わせた選択肢（「毎週 水曜日」など）
function renderRepeatOptions(value = $("#ev-repeat").value) {
  const start = $("#ev-start-date").value || today();
  const m = Number(start.slice(5, 7));
  const d = Number(start.slice(8, 10));
  setOptions($("#ev-repeat"), [
    ["", "繰り返さない"],
    ["DAILY", "毎日"],
    ["WEEKDAYS", "平日（月〜金）"],
    ["WEEKLY", `毎週 ${WEEKDAYS[weekday(start)]}曜日`],
    ["MONTHLY", `毎月 ${d}日`],
    ["YEARLY", `毎年 ${m}月${d}日`],
  ], value);
  $("#ev-until-wrap").hidden = !$("#ev-repeat").value;
}
$("#ev-repeat").addEventListener("change", () => renderRepeatOptions());

// Google カレンダーに渡す繰り返しの指定（RRULE）。終了日はその日の終わりまで
function recurrenceRule(allDay) {
  const kind = $("#ev-repeat").value;
  if (!kind) return null;
  const rule = kind === "WEEKDAYS" ? "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR" : `FREQ=${kind}`;
  const until = $("#ev-until").value;
  if (!until) return `RRULE:${rule}`;
  const ymd = until.replaceAll("-", "");
  // 時間指定の予定は UTC で書く（日本時間のその日 23:59:59 = 14:59:59Z）
  return `RRULE:${rule};UNTIL=${allDay ? ymd : `${ymd}T145959Z`}`;
}

$("#event-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const allDay = $("#ev-allday").checked;
  const body = {
    title: $("#ev-title").value,
    allDay,
    start: allDay ? $("#ev-start-date").value : `${$("#ev-start-date").value}T${timeValue($("#ev-start-time"))}`,
    end: allDay ? $("#ev-end-date").value : `${$("#ev-end-date").value}T${timeValue($("#ev-end-time"))}`,
    members: [...document.querySelectorAll("#ev-members input:checked")].map((box) => box.value),
    category: $("#ev-category").value,
    ...(!$("#ev-repeat-field").hidden && $("#ev-repeat").value ? { recurrence: [recurrenceRule(allDay)] } : {}),
    location: $("#ev-location").value,
    link: $("#ev-link").value.trim(),
    note: $("#ev-note").value,
    reminders: checkedReminders(),
  };
  if (allDay ? body.end < body.start : body.end <= body.start) {
    $("#ev-error").textContent = "終了は開始より後にしてください";
    return;
  }
  if (body.recurrence && $("#ev-until").value && $("#ev-until").value < $("#ev-start-date").value) {
    $("#ev-error").textContent = "繰り返しの終了日は開始日より後にしてください";
    return;
  }
  if (body.members.length === 0) {
    $("#ev-error").textContent = "誰の予定かを 1 人以上選んでください";
    return;
  }
  try {
    const path = editingEvent ? `/events/${encodeURIComponent(editingEvent.id)}` : "/events";
    const saved = await api(path, { method: editingEvent ? "PUT" : "POST", body: JSON.stringify(body) });
    // 新しい予定に選んでおいた写真は、予定ができてからアップロードする
    if (pendingFiles.length > 0) {
      const files = pendingFiles;
      pendingFiles = [];
      editingEvent = saved;
      const ok = await uploadPhotos(files, { eventId: saved.id, day: body.start.slice(0, 10), title: body.title }, $("#ev-photos-section"));
      if (!ok) return; // 失敗した写真を確認できるよう、ダイアログは開いたままにする
    }
    $("#event-dialog").close();
    selectedDay = body.start.slice(0, 10);
    if (selectedDay.slice(0, 7) !== month) month = selectedDay.slice(0, 7);
    await loadEvents();
  } catch (err) {
    $("#ev-error").textContent = err.message;
  }
});

// 複製：いま開いている内容のまま「新しい予定」にする（日付などを直して保存）。
// 写真と繰り返しは引き継がない
$("#ev-duplicate").addEventListener("click", () => {
  if (!editingEvent) return;
  editingEvent = null;
  $("#event-dialog-title").textContent = "予定を複製";
  $("#ev-delete").hidden = true;
  $("#ev-duplicate").hidden = true;
  $("#ev-open").hidden = true;
  $("#ev-recurring").hidden = true;
  $("#ev-repeat-field").hidden = false;
  $("#ev-until").value = "";
  renderRepeatOptions("");
  $("#ev-error").textContent = "";
  pendingFiles = [];
  renderEventPhotos();
  $("#ev-start-date").focus();
});

$("#ev-delete").addEventListener("click", async () => {
  if (!editingEvent) return;
  const count = photosForEvent(editingEvent.id).length;
  const photoNote = count ? `\n付いている写真・動画 ${count} 件はアプリから外れます（Google フォトには残ります）。` : "";
  if (!confirm(`予定「${editingEvent.title}」を削除しますか？\nGoogle カレンダーからも削除されます。${photoNote}`)) return;
  try {
    await api(`/events/${encodeURIComponent(editingEvent.id)}`, { method: "DELETE" });
    $("#event-dialog").close();
    await loadEvents();
  } catch (err) {
    $("#ev-error").textContent = err.message;
  }
});

// ---- 場所（Google マップ）と URL ----

const isUrl = (s) => /^https?:\/\/\S+$/i.test(s);

// 場所が URL（Google マップの共有リンクなど）ならそのまま、そうでなければ検索して開く
const mapsUrl = (place) =>
  isUrl(place) ? place : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(place)}`;
const mapsEmbedUrl = (place) => `https://maps.google.com/maps?q=${encodeURIComponent(place)}&z=15&hl=ja&output=embed`;

// 一覧で予定の下に出す場所と URL（タップしても予定は開かず、地図やページを開く）
function eventExtras(ev) {
  const place = ev.location.trim();
  const links = [];
  if (place) links.push(el("a", { className: "extra", href: mapsUrl(place), target: "_blank", rel: "noopener", textContent: `📍 ${place}` }));
  if (ev.link) {
    let label = ev.link;
    try { label = new URL(ev.link).hostname; } catch {}
    links.push(el("a", { className: "extra", href: ev.link, target: "_blank", rel: "noopener", textContent: `🔗 ${label}` }));
  }
  if (!links.length) return "";
  const box = el("span", { className: "extras" }, ...links);
  box.addEventListener("click", (e) => e.stopPropagation());
  return box;
}

let mapTimer = null;
let mapShown = "";

// 予定の画面の地図。入力が止まってから更新する
function updateMapPreview(immediate = false) {
  clearTimeout(mapTimer);
  const run = () => {
    const place = $("#ev-location").value.trim();
    const box = $("#ev-map");
    if (!place) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    $("#ev-map-open").href = mapsUrl(place);
    // URL は地図に埋め込めないので、「開く」だけにする
    const frame = $("#ev-map-frame");
    frame.hidden = isUrl(place);
    if (!isUrl(place) && mapShown !== place) {
      mapShown = place;
      frame.src = mapsEmbedUrl(place);
    }
  };
  if (immediate) run();
  else mapTimer = setTimeout(run, 700);
}

function updateLinkOpen() {
  const link = $("#ev-link").value.trim();
  $("#ev-link-open").hidden = !isUrl(link);
  $("#ev-link-open").href = isUrl(link) ? link : "#";
}

$("#ev-location").addEventListener("input", () => {
  updateMapPreview();
  suggestPlaces();
});
$("#ev-location").addEventListener("change", () => updateMapPreview(true));
$("#ev-link").addEventListener("input", updateLinkOpen);
$("#event-dialog").addEventListener("close", () => {
  // 閉じたら地図の読み込みを止める
  clearTimeout(mapTimer);
  mapShown = "";
  $("#ev-map-frame").removeAttribute("src");
  hidePlaces();
});

// ---- 場所・URL・メモ（必要なときだけ出す） ----

const OPTIONAL_FIELDS = ["place", "link", "note", "reminder"];
const fieldInput = (name) => $({ place: "#ev-location", link: "#ev-link", note: "#ev-note", reminder: "#ev-reminders input:not(:disabled)" }[name]);

function showOptionalField(name, shown) {
  $(`#ev-${name}-field`).hidden = !shown;
  if (name === "reminder" && shown) showReminderHint();
  $(`#ev-more [data-field="${name}"]`).hidden = shown;
  $("#ev-more").hidden = OPTIONAL_FIELDS.every((n) => !$(`#ev-${n}-field`).hidden);
}

$("#ev-more").addEventListener("click", (e) => {
  const name = e.target.closest("button[data-field]")?.dataset.field;
  if (!name) return;
  showOptionalField(name, true);
  fieldInput(name).focus();
});

// ---- 場所の候補（OpenStreetMap の検索） ----
// 打った文字で候補を出し、選ぶと「施設名, 住所」を場所に入れる。候補を選ばずに打った文字のままでもよい

let placeTimer = null;
let placeRequest = 0;

function hidePlaces() {
  clearTimeout(placeTimer);
  placeRequest++;
  $("#ev-place-list").hidden = true;
  $("#ev-place-list").replaceChildren();
  $("#ev-location").setAttribute("aria-expanded", "false");
}

function showPlaces(items) {
  const list = $("#ev-place-list");
  list.replaceChildren(...items);
  list.hidden = items.length === 0;
  $("#ev-location").setAttribute("aria-expanded", String(items.length > 0));
}

function suggestPlaces() {
  clearTimeout(placeTimer);
  const q = $("#ev-location").value.trim();
  if (q.length < 2 || isUrl(q) || q.length > 100) {
    hidePlaces();
    return;
  }
  placeTimer = setTimeout(async () => {
    const request = ++placeRequest;
    try {
      const found = await api(`/places?${new URLSearchParams({ q })}`);
      if (request !== placeRequest) return;
      showPlaces(found.map((p) => {
        const item = el("li", { role: "option", tabIndex: -1 },
          el("span", { className: "place-name", textContent: p.name }),
          p.detail ? el("span", { className: "place-detail", textContent: p.detail }) : "");
        // 入力欄のフォーカスが外れる前に選べるよう pointerdown で受ける
        item.addEventListener("pointerdown", (e) => {
          e.preventDefault();
          choosePlace(p);
        });
        item.addEventListener("keydown", (e) => {
          if (e.key === "Enter") choosePlace(p);
        });
        return item;
      }));
    } catch (e) {
      if (request !== placeRequest || e instanceof AuthRequired) return;
      showPlaces([el("li", { className: "place-error", textContent: e.message })]);
    }
  }, 350);
}

function choosePlace(p) {
  hidePlaces();
  $("#ev-location").value = p.detail ? `${p.name}, ${p.detail}` : p.name;
  updateMapPreview(true);
}

$("#ev-location").addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("#ev-place-list").hidden) {
    e.preventDefault(); // ダイアログは閉じずに候補だけ閉じる
    hidePlaces();
  }
});
$("#ev-location").addEventListener("blur", () => setTimeout(hidePlaces, 150));

// ---- 写真・動画（Google フォトに保存。以前の写真は Google ドライブ） ----

const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
const VIDEO_TYPES = ["video/mp4", "video/quicktime", "video/webm"];
const MAX_PHOTO_SIDE = 2560; // 長い辺をこのピクセル数までに縮める
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_BYTES = 95 * 1024 * 1024; // Cloudflare（無料プラン）の上限 100MB に収める。超えたら分けて送る
const MAX_LARGE_VIDEO_BYTES = 4 * 1024 * 1024 * 1024;

let photos = [];
let pendingFiles = []; // まだ保存していない新しい予定に付ける写真

const photosForEvent = (eventId) => photos.filter((p) => p.eventId === eventId);
const photoCountOnDay = (dayEvents) => dayEvents.reduce((n, ev) => n + photosForEvent(ev.id).length, 0);

let photosRequest = 0;

// 月の表示・一覧・開いている予定の写真をまとめて読む
async function loadPhotos() {
  const request = ++photosRequest;
  if (!state.google.photos) {
    photos = [];
    return;
  }
  const shown = [...events, ...agendaEvents, viewingEvent, editingEvent].filter(Boolean);
  const list = await api("/photos/query", {
    method: "POST",
    body: JSON.stringify({ eventIds: [...new Set(shown.map((ev) => ev.id))] }),
  });
  if (request === photosRequest) photos = list;
}

async function refreshPhotos() {
  try {
    await loadPhotos();
  } catch (e) {
    showError(e);
  }
  renderCalendar();
  if ($("#event-dialog").open) renderEventPhotos();
  refreshEventView();
}

// 大きな写真は縮めて JPEG にする（通信量と Google の容量を節約する）。動画はそのまま
async function preparePhoto(file) {
  if (file.type.startsWith("video/")) {
    if (!VIDEO_TYPES.includes(file.type)) throw new Error("この形式の動画は使えません（MP4 / MOV を選んでください）");
    if (file.size > MAX_LARGE_VIDEO_BYTES) throw new Error("動画は 4GB までです（短く切ってから追加してください）");
    return file;
  }
  if (file.type === "image/gif") return file; // アニメーションを残すため GIF はそのまま
  let bitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    if (PHOTO_TYPES.includes(file.type)) return file;
    throw new Error("この形式の画像は読み込めません（JPEG / PNG などを選んでください）");
  }
  const scale = Math.min(1, MAX_PHOTO_SIDE / Math.max(bitmap.width, bitmap.height));
  if (scale === 1 && PHOTO_TYPES.includes(file.type) && file.size <= MAX_PHOTO_BYTES / 2) {
    bitmap.close();
    return file;
  }
  const canvas = el("canvas", { width: Math.round(bitmap.width * scale), height: Math.round(bitmap.height * scale) });
  canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("画像の変換に失敗しました"))), "image/jpeg", 0.9),
  );
}

// 95MB を超える動画は、サーバーが指定する大きさ（32MB）ずつ分けて送る。最後の応答を返す
async function uploadLargeVideo(file, target, onProgress) {
  const start = await fetch("/api/photo-uploads", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ contentType: file.type, size: file.size, eventId: target.eventId, day: target.day, title: target.title ?? "" }),
  });
  if (!start.ok) return start;
  const { id, chunkSize } = await start.json();
  for (let offset = 0; ; offset += chunkSize) {
    onProgress(Math.floor((offset / file.size) * 100));
    const res = await fetch(`/api/photo-uploads/${encodeURIComponent(id)}?offset=${offset}`, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: file.slice(offset, offset + chunkSize),
    });
    if (!res.ok || offset + chunkSize >= file.size) return res;
  }
}

// 写真を順にアップロードする。すべて成功したら true
async function uploadPhotos(files, target, section) {
  const status = section.querySelector(".photo-status");
  const errors = [];
  for (const [i, file] of files.entries()) {
    status.textContent = `アップロード中… ${i + 1} / ${files.length}`;
    try {
      const blob = await preparePhoto(file);
      if (!blob.type.startsWith("video/") && blob.size > MAX_PHOTO_BYTES) throw new Error("10MB を超えています");
      const label = `アップロード中… ${i + 1} / ${files.length}`;
      const res = blob.size > MAX_VIDEO_BYTES
        ? await uploadLargeVideo(blob, target, (pct) => { status.textContent = `${label}（${pct}%）`; })
        : await fetch(`/api/photos?${new URLSearchParams({ eventId: target.eventId, day: target.day, title: target.title ?? "" })}`, {
          method: "POST",
          headers: { "Content-Type": blob.type },
          body: blob,
        });
      if (res.status === 401) {
        showAuth("login");
        return false;
      }
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
    } catch (e) {
      errors.push(`${file.name}: ${e.message}`);
    }
  }
  await refreshPhotos();
  // 再描画で消えないよう、描画のあとに結果を表示する
  const current = section.querySelector(".photo-status");
  current.textContent = errors.length ? `アップロードできなかった写真があります\n${errors.join("\n")}` : "";
  current.classList.toggle("error", errors.length > 0);
  return errors.length === 0;
}

// 写真の一覧と「＋写真」ボタン
function renderPhotoSection(section, list, { title, onFiles, previews = [] }) {
  if (!state.google.connected) {
    section.hidden = true;
    return;
  }
  section.hidden = false;
  const head = el("div", { className: "photo-head" }, el("span", { textContent: title }));
  let status = section.querySelector(".photo-status");
  if (!status) {
    status = el("p", { className: "photo-status note", role: "status", title: "タップで閉じる" });
    // エラーはタップで消せる
    status.addEventListener("click", () => {
      status.textContent = "";
      status.classList.remove("error");
    });
  }

  if (!state.google.photos) {
    section.replaceChildren(head, el("p", {
      className: "note",
      textContent: "写真・動画を使うには、「設定」から Google アカウントをもう一度接続し、Google フォトへのアクセスを許可してください。",
    }));
    return;
  }

  const input = el("input", { type: "file", accept: "image/*,video/*", multiple: true, hidden: true });
  input.addEventListener("change", () => {
    const files = [...input.files];
    input.value = "";
    if (files.length) onFiles(files);
  });
  const add = el("label", { className: "add-photo", textContent: "＋ 写真・動画" }, input);
  head.append(add);

  const strip = el("div", { className: "photo-strip" },
    ...list.map((p) => {
      const img = el("img", { src: `${p.url}?thumb=1`, alt: "", loading: "lazy" });
      const btn = el("button", { type: "button", className: `thumb ${p.kind}`, title: p.kind === "video" ? "再生" : "拡大" }, img);
      // Google フォトで消された写真や、処理中の動画は画像が出ないので、印だけ出す
      img.addEventListener("error", () => btn.classList.add("broken"));
      btn.addEventListener("click", () => openPhotoViewer(p));
      return btn;
    }),
    ...previews.map((p) => el("span", { className: `thumb pending ${p.video ? "video" : "image"}` },
      p.video ? el("video", { src: p.url, muted: true, preload: "metadata" }) : el("img", { src: p.url, alt: "" }))),
  );
  section.replaceChildren(head, list.length || previews.length ? strip : el("p", { className: "note", textContent: "写真はありません" }), status);
}

let previewUrls = [];

function renderEventPhotos() {
  for (const url of previewUrls) URL.revokeObjectURL(url);
  previewUrls = pendingFiles.map((f) => URL.createObjectURL(f));
  renderPhotoSection($("#ev-photos-section"), editingEvent ? photosForEvent(editingEvent.id) : [], {
    title: "写真・動画",
    previews: previewUrls.map((url, i) => ({ url, video: pendingFiles[i].type.startsWith("video/") })),
    onFiles: (files) => {
      if (editingEvent) {
        uploadPhotos(files, { eventId: editingEvent.id, day: editingEvent.start.slice(0, 10), title: editingEvent.title }, $("#ev-photos-section"));
      } else {
        pendingFiles.push(...files);
        renderEventPhotos();
      }
    },
  });
}

let viewingPhoto = null;

function openPhotoViewer(photo) {
  viewingPhoto = photo;
  const when = new Date(photo.createdAt).toLocaleDateString("ja-JP");
  $("#pv-info").textContent = `${nameOf(photo.uploadedBy)} が追加（${when}）`;
  const video = photo.kind === "video";
  $("#pv-img").hidden = video;
  $("#pv-video").hidden = !video;
  if (video) $("#pv-video").src = photo.url;
  else $("#pv-img").src = photo.url;
  $("#pv-open").href = photo.openUrl;
  $("#pv-open").textContent = photo.storage === "drive" ? "Google ドライブで開く" : "Google フォトで開く";
  $("#photo-viewer").showModal();
}

$("#photo-viewer").addEventListener("close", () => {
  $("#pv-img").removeAttribute("src");
  $("#pv-video").pause();
  $("#pv-video").removeAttribute("src");
  $("#pv-video").load();
});
$("#pv-video").addEventListener("error", () => {
  if ($("#pv-video").getAttribute("src")) $("#pv-info").textContent = "動画を再生できません（Google フォトで処理中の可能性があります。しばらくしてから開いてください）";
});
$("#photo-viewer").addEventListener("click", (e) => {
  // 写真の外側（背景）をクリックしたら閉じる
  if (e.target === e.currentTarget) e.currentTarget.close();
});

$("#pv-delete").addEventListener("click", async () => {
  const message = viewingPhoto?.storage === "drive"
    ? "この写真を削除しますか？\n（Google ドライブのゴミ箱に移動します）"
    : "アプリから削除しますか？\n（Google フォトのアルバムから外れます。写真・動画そのものは Google フォトに残るので、完全に消すときは Google フォトで削除してください）";
  if (!viewingPhoto || !confirm(message)) return;
  try {
    await api(`/photos/${viewingPhoto.id}`, { method: "DELETE" });
    $("#photo-viewer").close();
    await refreshPhotos();
  } catch (e) {
    alert(e.message);
  }
});

// ---- 設定（Google カレンダー・メンバー・タグ・PIN） ----

let calendarsCache = null;

async function renderGoogleSettings() {
  const g = state.google;
  const box = $("#google-settings");
  if (!g.configured) {
    box.replaceChildren(el("p", {
      className: "note",
      textContent: "サーバーに GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET が設定されていません。",
    }));
    return;
  }
  if (!g.connected) {
    calendarsCache = null;
    box.replaceChildren(
      el("p", { className: "note", textContent: "予定を共有する Google アカウントを 1 つ接続します。2人とも、このアプリからそのカレンダーの予定を見たり追加したりできます。" }),
      el("a", { className: "button primary", href: "/api/google/connect", textContent: "Google アカウントを接続" }),
    );
    return;
  }

  const select = el("select", { ariaLabel: "共有するカレンダー" });
  setOptions(select, [[g.calendarId, g.calendarName]], g.calendarId);
  select.addEventListener("change", async () => {
    try {
      state.google = await api("/google/calendar", { method: "POST", body: JSON.stringify({ id: select.value }) });
      events = [];
      await loadEvents();
    } catch (e) {
      showError(e);
      select.value = g.calendarId;
    }
  });
  const disconnect = el("button", { type: "button", className: "small", textContent: "接続を解除" });
  disconnect.addEventListener("click", async () => {
    if (!confirm("Google カレンダーとの接続を解除しますか？\n（Google カレンダーの予定は消えません）")) return;
    await mutate("/google/disconnect", "POST");
    await loadEvents();
  });
  box.replaceChildren(
    el("p", { className: "google-account" }, el("span", { textContent: `接続中: ${g.account}` }), disconnect),
    el("label", { className: "google-calendar" }, "共有するカレンダー", select),
  );
  if (!g.photos) {
    box.append(
      el("p", { className: "note", textContent: "写真・動画を使うには Google フォトへのアクセスが必要です。もう一度接続して、すべての項目を許可してください。" }),
      el("a", { className: "button", href: "/api/google/connect", textContent: "再接続して写真・動画を有効にする" }),
    );
  } else {
    box.append(el("p", { className: "note", textContent: "写真・動画はこのアカウントの Google フォトに、予定ごとのアルバム（「日付 予定のタイトル」）を作って保存されます。アプリで削除してもアルバムから外れるだけなので、完全に消すときは Google フォトで削除してください。" }));
  }

  try {
    calendarsCache ??= await api("/google/calendars");
    setOptions(select, calendarsCache.map((c) => [c.id, c.primary ? `${c.name}（メイン）` : c.name]), g.calendarId);
  } catch (e) {
    showError(e);
  }
}

// ---- 設定（メンバー・タグ・PIN） ----

function renderSettings() {
  renderGoogleSettings();
  $("#member-list").replaceChildren(
    ...state.members.map((m) => {
      const isMe = m.username === state.me;
      const path = `/members/${encodeURIComponent(m.username)}`;
      const name = el("input", { type: "text", value: m.name, maxLength: 50, ariaLabel: "表示名" });
      name.addEventListener("change", () => mutate(path, "PATCH", { name: name.value }));
      const color = el("select", { ariaLabel: "予定の色", className: `member-color c-${m.color}` });
      setOptions(color, COLORS, m.color);
      color.addEventListener("change", () => mutate(path, "PATCH", { color: color.value }));

      const actions = el("span", { className: "actions" });
      if (!isMe) {
        const reset = el("button", { type: "button", className: "small", textContent: "PIN 再設定" });
        reset.addEventListener("click", async () => {
          const pin = prompt(`${m.name} の新しい PIN（4〜8 桁の数字）`);
          if (pin && (await mutate(path, "PATCH", { pin }))) alert(`${m.name} の PIN を変更しました`);
        });
        const del = el("button", { type: "button", className: "delete", textContent: "×", title: "削除" });
        del.addEventListener("click", () => {
          if (confirm(`${m.name} をメンバーから外しますか？\nこの人が担当のタスクは「全員」に変わります。`)) {
            mutate(path, "DELETE");
          }
        });
        actions.append(reset, del);
      }
      const label = el("span", { className: "username", textContent: isMe ? `@${m.username}（自分）` : `@${m.username}` });
      return el("li", {}, color, name, label, actions);
    }),
  );

  $("#tag-list").replaceChildren(
    ...state.tags.map((t) => {
      const name = el("input", { type: "text", value: t.name, maxLength: 30, ariaLabel: "タグ名" });
      name.addEventListener("change", () => mutate(`/tags/${t.id}`, "PATCH", { name: name.value }));
      const color = el("select", { ariaLabel: "色" });
      setOptions(color, COLORS, t.color);
      color.addEventListener("change", () => mutate(`/tags/${t.id}`, "PATCH", { color: color.value }));
      const del = el("button", { type: "button", className: "delete", textContent: "×", title: "削除" });
      del.addEventListener("click", () => {
        if (confirm(`タグ「${t.name}」を削除しますか？\n付いているタスクからも外れます。`)) mutate(`/tags/${t.id}`, "DELETE");
      });
      return el("li", {}, tagChip(t), name, color, del);
    }),
  );
  if (state.tags.length === 0) {
    $("#tag-list").append(el("li", { className: "note", textContent: "タグはまだありません" }));
  }
  renderBirthdaySettings();
  renderCategorySettings();
  const shared = $("#shared-color");
  setOptions(shared, [["", "指定なし（グレー）"], ...COLORS], state.sharedColor ?? "");
  shared.className = `member-color c-${state.sharedColor ?? "gray"}`;
}

$("#shared-color").addEventListener("change", (e) => mutate("/settings", "PATCH", { sharedColor: e.target.value || null }));

// ---- 予定の分類の設定 ----

// 分類ごとに名前と、メンバーごとの色（「その人の色」なら分類なしと同じ色）
function renderCategorySettings() {
  $("#category-list").replaceChildren(
    ...state.categories.map((c) => {
      const path = `/categories/${c.id}`;
      const name = el("input", { type: "text", value: c.name, maxLength: 20, ariaLabel: "分類名" });
      name.addEventListener("change", () => mutate(path, "PATCH", { name: name.value }));
      const del = el("button", { type: "button", className: "delete", textContent: "×", title: "削除" });
      del.addEventListener("click", () => {
        if (confirm(`分類「${c.name}」を削除しますか？\nこの分類の予定は「予定」になります。`)) mutate(path, "DELETE");
      });
      const colors = membersMeFirst().map((m) => {
        const color = el("select", { ariaLabel: `${m.name}の${c.name}の色`, className: `member-color c-${categoryColor(c, m.username)}` });
        setOptions(color, [["", "その人の色"], ...COLORS], c.colors[m.username] ?? "");
        color.addEventListener("change", () => mutate(path, "PATCH", { colors: { [m.username]: color.value || null } }));
        return el("div", { className: "category-color" }, el("span", { className: `chip tag c-${m.color}`, textContent: m.name }), color);
      });
      return el("li", { className: "category-item" },
        el("div", { className: "category-head" }, name, del),
        el("div", { className: "category-colors" }, ...colors));
    }),
  );
  if (state.categories.length === 0) {
    $("#category-list").append(el("li", { className: "note", textContent: "分類はまだありません" }));
  }
}

$("#new-category").addEventListener("submit", async (e) => {
  e.preventDefault();
  const ok = await mutate("/categories", "POST", { name: $("#category-name").value });
  if (ok) $("#category-name").value = "";
});

// ---- 誕生日の設定 ----

// 「1960年12月10日」（生まれた年がわからなければ「12月10日」）
const birthdayText = (b) => `${b.year ? `${b.year}年` : ""}${b.month}月${b.day}日`;

function renderBirthdaySettings() {
  $("#birthday-list").replaceChildren(
    ...state.birthdays.map((b) => {
      const visible = el("input", { type: "checkbox", className: "birthday-visible", checked: b.visible, title: "カレンダーに表示" });
      visible.setAttribute("aria-label", `${b.name}の誕生日をカレンダーに表示`);
      visible.addEventListener("change", () => mutate(`/birthdays/${b.id}`, "PATCH", { visible: visible.checked }));
      const open = el("button", { type: "button", className: "birthday-open", title: "タップして編集" },
        el("span", { className: "birthday-name", textContent: b.name }),
        el("span", { className: "birthday-when", textContent: birthdayText(b) }));
      open.addEventListener("click", () => openBirthdayDialog(b));
      return el("li", { className: b.visible ? "" : "hidden-birthday" }, visible, open);
    }),
  );
  if (state.birthdays.length === 0) {
    $("#birthday-list").append(el("li", { className: "note", textContent: "誕生日はまだありません" }));
  }
}

// 上下にスクロールして値を選ぶリール。items は [値, 表示] の配列
function reel(container, items, label, onSettle) {
  container.className = "reel";
  container.tabIndex = 0;
  container.setAttribute("aria-label", label);
  const nodes = items.map(([, text], i) => {
    const node = el("div", { className: "reel-item", textContent: text });
    node.addEventListener("click", () => set(i, true));
    return node;
  });
  container.replaceChildren(el("div", { className: "reel-pad" }), ...nodes, el("div", { className: "reel-pad" }));

  const itemHeight = () => nodes[0].offsetHeight || 36;
  const index = () => Math.max(0, Math.min(items.length - 1, Math.round(container.scrollTop / itemHeight())));
  const mark = () => {
    const i = index();
    nodes.forEach((n, j) => n.classList.toggle("selected", i === j));
  };
  function set(i, smooth = false) {
    container.scrollTo({ top: i * itemHeight(), behavior: smooth ? "smooth" : "instant" });
    mark();
  }
  let timer = null;
  container.addEventListener("scroll", () => {
    mark();
    clearTimeout(timer);
    timer = setTimeout(onSettle, 120);
  }, { passive: true });
  container.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    set(Math.max(0, Math.min(items.length - 1, index() + (e.key === "ArrowDown" ? 1 : -1))), true);
  });
  return {
    get value() { return items[index()][0]; },
    set value(v) { set(Math.max(0, items.findIndex(([x]) => x === v))); },
    clamp: (max) => { if (index() > max - 1) set(max - 1, true); },
  };
}

// 生まれた年は 1900 年から今年まで（選ばなくてもよい）。「未選択」は今年のすぐ下に置く
const THIS_YEAR = new Date().getFullYear();
const daysInMonth = (year, month) => new Date(Date.UTC(year ?? 2000, month, 0)).getUTCDate();

const bdYear = reel($("#bd-year"),
  [...Array.from({ length: THIS_YEAR - 1899 }, (_, i) => [1900 + i, `${1900 + i}年`]), [null, "未選択"]],
  "生まれた年", settleBirthday);
const bdMonth = reel($("#bd-month"), Array.from({ length: 12 }, (_, i) => [i + 1, `${i + 1}月`]), "月", settleBirthday);
const bdDay = reel($("#bd-day"), Array.from({ length: 31 }, (_, i) => [i + 1, `${i + 1}日`]), "日", settleBirthday);

// 月の日数を超えた日は、その月の最後の日に戻す
function settleBirthday() {
  bdDay.clamp(daysInMonth(bdYear.value, bdMonth.value));
}

let editingBirthday = null;

function openBirthdayDialog(b = null) {
  editingBirthday = b;
  $("#birthday-dialog-title").textContent = b ? "誕生日を編集" : "誕生日を追加";
  $("#bd-name").value = b?.name ?? "";
  $("#bd-delete").hidden = !b;
  $("#bd-error").textContent = "";
  $("#birthday-dialog").showModal();
  // 表示されてから位置を合わせる（高さが決まってから）
  bdYear.value = b?.year ?? null;
  bdMonth.value = b?.month ?? 1;
  bdDay.value = b?.day ?? 1;
  if (!b) $("#bd-name").focus();
}

$("#add-birthday").addEventListener("click", () => openBirthdayDialog());

$("#birthday-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  settleBirthday();
  const body = { name: $("#bd-name").value, year: bdYear.value, month: bdMonth.value, day: bdDay.value };
  if (body.day > daysInMonth(body.year, body.month)) body.day = daysInMonth(body.year, body.month);
  try {
    if (editingBirthday) {
      await api(`/birthdays/${editingBirthday.id}`, { method: "PATCH", body: JSON.stringify(body) });
    } else {
      await api("/birthdays", { method: "POST", body: JSON.stringify({ ...body, visible: true }) });
    }
    $("#birthday-dialog").close();
    await loadState();
  } catch (err) {
    $("#bd-error").textContent = err.message;
  }
});

$("#bd-delete").addEventListener("click", async () => {
  const b = editingBirthday;
  if (!b || !confirm(`${b.name}の誕生日を削除しますか？`)) return;
  $("#birthday-dialog").close();
  await mutate(`/birthdays/${b.id}`, "DELETE");
});

$("#open-settings").addEventListener("click", () => {
  renderSettings();
  renderPush();
  $("#settings").showModal();
});

// ---- プッシュ通知 ----

const pushSupported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const isStandalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch((e) => console.warn("Service Worker の登録に失敗", e));
  // アプリを開いたまま通知をタップしたら、履歴を見せる
  navigator.serviceWorker.addEventListener("message", (e) => {
    if (e.data?.type !== "open" || !state.me) return;
    const params = new URL(e.data.url, location.origin).searchParams;
    const target = params.get("view");
    if (!VIEWS.includes(target)) return;
    // 入力の途中なら、内容が消えないようそのままにする
    if ($("#event-dialog").open) return;
    $("#settings").close();
    $("#event-view").close();
    view = target;
    localStorage.setItem("view", view);
    $("#history-view").hidden = true; // 開き直して最新を取る
    renderView();
    const linked = eventFromUrl(params);
    if (linked) openLinkedEvent(linked);
  });
}

function urlBase64ToBytes(s) {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function currentSubscription() {
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}

async function renderPush() {
  const status = $("#push-status");
  for (const id of ["#push-on", "#push-off", "#push-test"]) $(id).hidden = true;
  if (!pushSupported) {
    status.textContent = isIOS && !isStandalone
      ? "iPhone で通知を受け取るには、Safari の共有ボタンから「ホーム画面に追加」をして、ホーム画面のアイコンからこのアプリを開いてください（iOS 16.4 以降）。"
      : "このブラウザは通知に対応していません。";
    return;
  }
  if (Notification.permission === "denied") {
    status.textContent = "通知がブロックされています。端末（ブラウザ）の設定でこのアプリの通知を許可してください。";
    return;
  }
  status.textContent = "確認中…";
  try {
    const sub = await currentSubscription();
    const on = Boolean(sub) && Notification.permission === "granted";
    status.textContent = on
      ? "この端末で通知を受け取ります。ほかのメンバーが予定を追加・変更・削除したときと、予定に付けた「お知らせ」の時刻に届きます。"
      : "この端末では通知を受け取っていません。";
    $("#push-on").hidden = on;
    $("#push-off").hidden = !on;
    $("#push-test").hidden = !on;
  } catch (e) {
    status.textContent = `通知の状態を確認できませんでした: ${e.message}`;
  }
}

$("#push-on").addEventListener("click", async () => {
  try {
    // 許可を求めるダイアログは、ボタンを押した直後に出す必要がある
    const permission = await Notification.requestPermission();
    if (permission !== "granted") {
      await renderPush();
      return;
    }
    const { publicKey } = await api("/push/key");
    const reg = await navigator.serviceWorker.ready;
    const sub = (await reg.pushManager.getSubscription()) ??
      (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToBytes(publicKey) }));
    await api("/push/subscribe", { method: "POST", body: JSON.stringify(sub.toJSON()) });
  } catch (e) {
    showError(e);
  }
  await renderPush();
});

$("#push-off").addEventListener("click", async () => {
  try {
    const sub = await currentSubscription();
    if (sub) {
      await api("/push/unsubscribe", { method: "POST", body: JSON.stringify({ endpoint: sub.endpoint }) });
      await sub.unsubscribe();
    }
  } catch (e) {
    showError(e);
  }
  await renderPush();
});

$("#push-test").addEventListener("click", async () => {
  try {
    // サーバー側の登録が消えていたら登録し直す
    const sub = await currentSubscription();
    if (sub) await api("/push/subscribe", { method: "POST", body: JSON.stringify(sub.toJSON()) });
    await api("/push/test", { method: "POST" });
    $("#push-status").textContent = "テスト通知を送りました。数秒たっても届かなければ、端末の通知設定を確認してください。";
  } catch (e) {
    showError(e);
  }
});

$("#new-member").addEventListener("submit", async (e) => {
  e.preventDefault();
  const ok = await mutate("/members", "POST", {
    username: $("#member-username").value,
    name: $("#member-name").value,
    pin: $("#member-pin").value,
  });
  if (ok) e.target.reset();
});

setOptions($("#tag-color"), COLORS, "blue");
$("#new-tag").addEventListener("submit", async (e) => {
  e.preventDefault();
  const ok = await mutate("/tags", "POST", { name: $("#tag-name").value, color: $("#tag-color").value });
  if (ok) $("#tag-name").value = "";
});

$("#change-pin").addEventListener("submit", async (e) => {
  e.preventDefault();
  const ok = await mutate("/me/pin", "POST", { currentPin: $("#current-pin").value, newPin: $("#new-pin").value });
  if (ok) {
    e.target.reset();
    alert("PIN を変更しました");
  }
});

// ---- タスク追加・絞り込み ----

$("#new-task").addEventListener("submit", async (e) => {
  e.preventDefault();
  const title = $("#title").value.trim();
  if (!title) return;
  const button = e.target.querySelector("button[type=submit]");
  button.disabled = true; // 二重に追加しない
  try {
    const created = await api("/tasks", {
      method: "POST",
      body: JSON.stringify({
        title,
        due: $("#due").value || null,
        assignee: $("#assignee").value,
        tags: [...document.querySelectorAll("#new-task-tags input:checked")].map((box) => box.value),
      }),
    });
    $("#task-dialog").close();
    // 絞り込みのせいで追加したタスクが見えないときは、絞り込みを外す
    if (!isVisible(created)) {
      assigneeFilter = "all";
      tagFilter = "all";
      setStatusFilter("active");
    }
    await loadState();
  } catch (err) {
    $("#new-task-error").textContent = err.message;
  } finally {
    button.disabled = false;
  }
});

$("#status-filter").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-filter]");
  if (!btn) return;
  setStatusFilter(btn.dataset.filter);
  renderTasks();
});

function setStatusFilter(value) {
  statusFilter = value;
  for (const b of document.querySelectorAll("#status-filter button")) {
    b.classList.toggle("selected", b.dataset.filter === value);
  }
}

$("#assignee-filter").addEventListener("change", (e) => {
  assigneeFilter = e.target.value;
  renderTasks();
});

$("#tag-filter").addEventListener("change", (e) => {
  tagFilter = e.target.value;
  renderTasks();
});

// 他の人の変更を反映するため、タブに戻ってきたら再取得する
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && state.me) load();
});

// Google の接続画面から戻ってきたときの結果を表示する
function handleGoogleReturn() {
  const params = new URLSearchParams(location.search);
  const connected = params.get("google") === "connected";
  const error = params.get("google_error");
  if (!connected && !error) return;
  history.replaceState(null, "", "/");
  renderSettings();
  $("#settings").showModal();
  if (error) alert(`Google カレンダーに接続できませんでした: ${error}`);
}

async function init() {
  try {
    const session = await api("/session");
    if (session.setupRequired) showAuth("setup");
    else if (!session.me) showAuth("login");
    else {
      await enterApp();
      handleGoogleReturn();
    }
  } catch (e) {
    $("#auth").hidden = false;
    $("#auth-error").textContent = `エラー: ${e.message}`;
  }
}

init();
