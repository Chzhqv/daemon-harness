/**
 * The daemon desktop app: boards on the left, the live feed and a composer in the middle, members (or
 * one member's diary) on the right. Every change goes through the daemon's RPC methods; every view is
 * fed by the daemon's live events.
 */
import "./style.css";
import { Daemon, loadConnection, RpcError, type BoardGet, type BoardInfo, type BoardLedger, type BranchChanges, type BranchView, type Connection, type FileDiff, type JobLog, type JobView, type LinkState, type LiveNote, type MemberInfo, type PostView } from "./api.ts";
import { $, h } from "./dom.ts";
import { pickFolder } from "./folders.ts";
import { branchesPanel, costPanel, jobsPanel, put, tabBar, type BranchesRead, type JobsRead, type LedgerRead, type Lists, type OpenChanges, type OpenDiff, type OpenLog } from "./panels.ts";
import { alreadyEnded, askAbout, awaitsRemoval, baseName, BRANCH_SETTLE_MS, BRANCH_SETTLE_READS, changesStay, clock, count, diffStays, ledgerDue, logAfterRead, LOG_LINES, nowNote, runningJobs, runOpen, type NowNote, selectClick, type Tab, tokensOf, costOf, defaultWake, modelLabel, money, traceLines } from "./view.ts";

// ------------------------------------------------------------ state

interface State {
  boards: BoardInfo[];
  boardId: number | null;
  data: BoardGet | null;
  /** Every post of the open board, by seq. */
  posts: Map<number, PostView>;
  thread: string;
  /** The member whose diary is open, or null for the members list. */
  diary: string | null;
  wake: Set<string>;
  link: LinkState;
  /** The archived boards are listed too. */
  showArchived: boolean;
  /** The Archive button is asking "are you sure?". */
  confirmArchive: boolean;
  /** Boards picked with Ctrl/Shift+click, for archiving or restoring several at once. */
  selected: Set<number>;
  /** The board last Ctrl/Shift+clicked: where a Shift range starts. */
  anchor: number | null;
  /** The selection bar is asking "are you sure?". */
  confirmMany: boolean;
}

const state: State = { boards: [], boardId: null, data: null, posts: new Map(), thread: "main", diary: null, wake: new Set(), link: "connecting", showArchived: false, confirmArchive: false, selected: new Set(), anchor: null, confirmMany: false };
let daemon: Daemon;
let boardLive: { close(): void } | null = null;
let diaryLive: { close(): void } | null = null;
/** Members whose Now box is unfolded; kept across refreshes. */
const openNow = new Set<string>();
/** Each member's "Now" note and the last trace seq read for it, keyed "board:handle". */
const notes = new Map<string, { seq: number; note: NowNote | null }>();
let refreshTimer: number | undefined;

function toast(message: string, kind: "error" | "info" = "error"): void {
  const t = h("div", { class: `toast ${kind}`, role: "status" }, message);
  $("#toasts").append(t);
  setTimeout(() => t.remove(), kind === "error" ? 8000 : 3000);
}

async function guard<T>(what: string, fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (err) {
    toast(`${what}: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

// ------------------------------------------------------------ layout

function layout(): void {
  document.body.replaceChildren(
    h(
      "div",
      { id: "app" },
      h(
        "header",
        { class: "top" },
        h("span", { class: "brand" }, "daemon"),
        h("span", { id: "link", class: "link connecting", title: "connection to the daemon" }),
        h("span", { id: "board-title", class: "board-title" }),
        h("span", { id: "board-cwd", class: "board-cwd" }),
        h("span", { id: "board-actions", class: "board-actions" }),
      ),
      h(
        "aside",
        { class: "left" },
        h("div", { class: "section-head" }, h("span", {}, "Boards"), h("button", { class: "small", dataset: { e2e: "new-board" }, onclick: openNewBoard }, "+ New")),
        h("nav", { id: "boards", dataset: { e2e: "boards" } }),
        h("div", { class: "section-head" }, h("span", {}, "Threads")),
        h("nav", { id: "threads" }),
      ),
      h(
        "main",
        { class: "center" },
        h("div", {
          id: "feed",
          class: "feed",
          dataset: { e2e: "feed" },
          onscroll: () => {
            if (nearBottom($("#feed"))) $("#feed-jump").hidden = true;
          },
        }),
        h("button", { id: "feed-jump", class: "jump", hidden: true, dataset: { e2e: "feed-jump" }, onclick: () => toBottom($("#feed"), $("#feed-jump")) }, "↓ New posts"),
        h(
          "form",
          { id: "composer", class: "composer", onsubmit: (e: Event) => (e.preventDefault(), void send()) },
          h("textarea", {
            id: "compose-text",
            rows: 3,
            placeholder: "Write to this thread… (Ctrl+Enter sends)",
            onkeydown: (e: KeyboardEvent) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) (e.preventDefault(), void send());
            },
          }),
          h("div", { class: "composer-row" }, h("span", { class: "muted" }, "Wakes:"), h("span", { id: "wake-chips", class: "chips" }), h("button", { type: "submit", class: "primary", dataset: { e2e: "send" } }, "Send")),
        ),
      ),
      h("aside", { id: "right", class: "right" }),
    ),
    h("div", { id: "toasts" }),
    h("dialog", { id: "new-board" }),
    h("dialog", { id: "folder-picker" }),
  );
}

function showLink(s: LinkState): void {
  state.link = s;
  if (s === "open") can = { changes: true, diff: true }; // it may be another daemon than before
  const el = document.getElementById("link");
  if (el === null) return;
  el.className = `link ${s}`;
  el.title = s === "open" ? "live" : s === "connecting" ? "connecting…" : "disconnected: reconnecting";
}

// ------------------------------------------------------------ boards

async function loadBoards(): Promise<void> {
  const r = await daemon.call<{ boards: BoardInfo[] }>("board.list");
  state.boards = r.boards.sort((a, b) => b.updated_ms - a.updated_ms);
  renderBoards();
}

/** The boards as the list shows them, top to bottom. */
function shownBoards(): BoardInfo[] {
  const live = state.boards.filter((b) => b.archived !== true);
  return state.showArchived ? [...live, ...state.boards.filter((b) => b.archived === true)] : live;
}

function clearSelection(): void {
  state.selected = new Set();
  state.anchor = null;
  state.confirmMany = false;
}

function onBoardClick(e: MouseEvent, id: number): void {
  if (e.ctrlKey || e.metaKey || e.shiftKey) {
    e.preventDefault();
    const order = shownBoards().map((b) => b.id);
    // The first Ctrl+click keeps the open board selected too, like a file manager.
    const from = state.selected.size === 0 && state.boardId !== null && order.includes(state.boardId) ? new Set([state.boardId]) : state.selected;
    state.selected = selectClick(from, order, id, e.shiftKey ? "range" : "toggle", state.anchor ?? state.boardId);
    state.anchor = id;
    state.confirmMany = false;
    renderBoards();
    return;
  }
  clearSelection();
  void openBoard(id);
}

/** Archives or restores every selected board, then shows the result. */
async function actOnSelected(action: "board.archive" | "board.restore"): Promise<void> {
  const ids = state.boards.filter((b) => state.selected.has(b.id) && (b.archived === true) === (action === "board.restore")).map((b) => b.id);
  const results = await Promise.allSettled(ids.map((id) => daemon.call(action, { board: id })));
  const failed = results.filter((r) => r.status === "rejected").length;
  const verb = action === "board.archive" ? "Archived" : "Restored";
  toast(failed === 0 ? `${verb} ${ids.length} board${ids.length === 1 ? "" : "s"}` : `${verb} ${ids.length - failed} of ${ids.length}; ${failed} failed`, failed === 0 ? "info" : "error");
  clearSelection();
  await loadBoards();
  await refresh();
}

/** Above the list while boards are selected: how many, and what can be done with them. */
function selectionBar(): HTMLElement | null {
  if (state.selected.size === 0) return null;
  const picked = state.boards.filter((b) => state.selected.has(b.id));
  const toArchive = picked.filter((b) => b.archived !== true).length;
  const toRestore = picked.length - toArchive;
  if (state.confirmMany) {
    return h(
      "div",
      { class: "select-bar", dataset: { e2e: "select-bar" } },
      h("span", {}, `Archive ${toArchive} board${toArchive === 1 ? "" : "s"}? Their agents stop; nothing is deleted.`),
      h("div", { class: "row" },
        h("button", { class: "small danger", dataset: { e2e: "archive-many-yes" }, onclick: () => void actOnSelected("board.archive") }, "Archive"),
        h("button", { class: "small", onclick: () => ((state.confirmMany = false), renderBoards()) }, "Cancel"),
      ),
    );
  }
  return h(
    "div",
    { class: "select-bar", dataset: { e2e: "select-bar" } },
    h("span", {}, `${picked.length} selected`),
    h("div", { class: "row" },
      toArchive > 0 ? h("button", { class: "small", dataset: { e2e: "archive-many" }, onclick: () => ((state.confirmMany = true), renderBoards()) }, `Archive ${toArchive}`) : null,
      toRestore > 0 ? h("button", { class: "small", dataset: { e2e: "restore-many" }, onclick: () => void actOnSelected("board.restore") }, `Restore ${toRestore}`) : null,
      h("button", { class: "small", title: "Esc", onclick: () => (clearSelection(), renderBoards()) }, "Clear"),
    ),
  );
}

function boardItem(b: BoardInfo): HTMLElement {
  return h(
    "button",
    {
      class: `board-item ${b.id === state.boardId ? "active" : ""} ${b.archived === true ? "archived" : ""} ${state.selected.has(b.id) ? "selected" : ""}`,
      dataset: { board: String(b.id) },
      title: "Ctrl+click to select several, Shift+click for a range",
      onclick: (e: MouseEvent) => onBoardClick(e, b.id),
    },
    h("span", { class: "board-name" }, b.title ?? `b${b.id}`),
    h("span", { class: "muted" }, `b${b.id}`),
    b.working > 0 ? h("span", { class: "badge working", title: "members working now" }, `${b.working} working`) : null,
    b.budget?.held === true ? h("span", { class: "badge", title: `no new run starts; raise it with: daemon board budget b${b.id} <usd>` }, "budget spent") : null,
  );
}

function renderBoards(): void {
  const nav = $("#boards");
  const live = state.boards.filter((b) => b.archived !== true);
  const archived = state.boards.filter((b) => b.archived === true);
  // Boards gone from the list (another client archived them) leave the selection.
  for (const id of state.selected) if (!state.boards.some((b) => b.id === id)) state.selected.delete(id);
  const bar = selectionBar();
  nav.replaceChildren(
    ...(bar !== null ? [bar] : []),
    ...(live.length === 0 ? [h("p", { class: "empty" }, "No boards yet. Make one with + New.")] : live.map(boardItem)),
    ...(archived.length === 0
      ? []
      : [h(
          "button",
          {
            class: "archived-toggle",
            dataset: { e2e: "archived-toggle" },
            onclick: () => {
              state.showArchived = !state.showArchived;
              renderBoards();
            },
          },
          `${state.showArchived ? "▾" : "▸"} Archived (${archived.length})`,
        )]),
    ...(state.showArchived ? archived.map(boardItem) : []),
  );
}

/** The open board's Archive / Restore button, with an "are you sure?" step before archiving. */
function renderBoardActions(): void {
  const d = state.data;
  const box = $("#board-actions");
  if (d === null) {
    box.replaceChildren();
    return;
  }
  const id = d.board.id;
  const after = async (): Promise<void> => {
    state.confirmArchive = false;
    await loadBoards();
    await refresh();
  };
  if (d.board.archived === true) {
    box.replaceChildren(
      h("span", { class: "badge archived" }, "archived"),
      h("button", { class: "small", dataset: { e2e: "restore" }, onclick: () => void guard("Restoring", () => daemon.call("board.restore", { board: id })).then(after) }, "Restore"),
    );
  } else if (state.confirmArchive) {
    box.replaceChildren(
      h("span", { class: "muted" }, "Archive? Its agents stop; nothing is deleted."),
      h("button", { class: "small danger", dataset: { e2e: "archive-yes" }, onclick: () => void guard("Archiving", () => daemon.call("board.archive", { board: id })).then(after) }, "Archive"),
      h("button", { class: "small", onclick: () => ((state.confirmArchive = false), renderBoardActions()) }, "Cancel"),
    );
  } else {
    box.replaceChildren(h("button", { class: "small", dataset: { e2e: "archive" }, onclick: () => ((state.confirmArchive = true), renderBoardActions()) }, "Archive"));
  }
  const composer = $<HTMLFormElement>("#composer");
  composer.classList.toggle("disabled", d.board.archived === true);
  for (const el of composer.querySelectorAll<HTMLTextAreaElement | HTMLButtonElement>("textarea, button")) el.disabled = d.board.archived === true;
  $<HTMLTextAreaElement>("#compose-text").placeholder = d.board.archived === true ? "This board is archived. Restore it to write here." : "Write to this thread… (Ctrl+Enter sends)";
}

async function openBoard(id: number): Promise<void> {
  boardLive?.close();
  closeDiary();
  closeTabs();
  state.boardId = id;
  state.confirmArchive = false;
  state.posts.clear();
  state.thread = "main";
  const data = await guard("Opening the board", () => daemon.call<BoardGet>("board.get", { board: id, posts: 500 }));
  if (data === undefined) return;
  state.data = data;
  for (const p of data.posts) state.posts.set(p.seq, p);
  resetWake();
  renderBoards();
  renderBoard();
  // Live from where board.get stopped: nothing missed in between, nothing twice.
  boardLive = daemon.live("board.subscribe", { board: id }, data.board.head_seq, onBoardNote);
  clearInterval(refreshTimer);
  refreshTimer = window.setInterval(() => void refresh(), 2000);
  void refresh();
}

/**
 * Reads only the trace events each working member wrote since the last refresh. The first time,
 * it starts near the end of the trace: the latest words are all the card needs.
 */
async function readNotes(board: number, members: readonly MemberInfo[]): Promise<void> {
  await Promise.all(
    members
      .filter((m) => m.status.state !== "retired" || !notes.has(`${board}:${m.handle}`))
      .map(async (m) => {
        const key = `${board}:${m.handle}`;
        let at = notes.get(key);
        if (at === undefined) {
          const head = await daemon.call<{ head_seq: number }>("trace.events", { board, handle: m.handle, limit: 1 });
          at = { seq: Math.max(0, head.head_seq - 60), note: null };
        }
        for (;;) {
          const r: { events: { seq: number; event: Record<string, unknown> }[] } = await daemon.call("trace.events", { board, handle: m.handle, after_seq: at.seq, limit: 500 });
          if (r.events.length === 0) break;
          at = { seq: r.events[r.events.length - 1]!.seq, note: nowNote(at.note, r.events.map((e) => e.event)) };
          if (r.events.length < 500) break;
        }
        notes.set(key, at);
      }),
  );
}

/** Members' working/waiting state is not a board event, so it is read every few seconds. */
async function refresh(): Promise<void> {
  if (state.boardId === null) return;
  try {
    const id = state.boardId;
    void readJobs();
    const [data, list] = await Promise.all([daemon.call<BoardGet>("board.get", { board: id, posts: 0 }), daemon.call<{ boards: BoardInfo[] }>("board.list")]);
    await readNotes(id, data.members).catch(() => undefined);
    if (id !== state.boardId || state.data === null) return;
    state.data = { ...state.data, board: data.board, members: data.members, threads: data.threads };
    if (data.board.working > 0) tabs.worked = true;
    state.boards = list.boards.sort((a, b) => b.updated_ms - a.updated_ms);
    renderBoards();
    renderThreads();
    renderBoardActions();
    if (state.diary === null) renderMembers();
    renderWakeChips();
  } catch {
    // the link dot shows trouble; the next tick tries again
  }
}

function onBoardNote(note: LiveNote): void {
  const e = note.event;
  if (e.type === "posted") {
    const post: PostView = { seq: note.seq, thread: Number(e["thread"]), at_ms: note.at_ms, author: String(e["author"]), kind: String(e["kind"]), body: String(e["body"]), wake: (e["wake"] as string[]) ?? [] };
    state.posts.set(post.seq, post);
    if (post.thread === currentThread()?.id) appendPost(post);
  } else if (!String(e.type).startsWith("job_")) {
    void refresh();
    // A member that comes or goes changes which worktrees there are. A retired member's clean
    // worktree goes a while after the event, so the read is then made again (`readBranches`).
    if (e.type === "member_retired" && tabs.open === "branches") tabs.branchesSettle = BRANCH_SETTLE_READS;
    if (e.type === "member_added" || e.type === "member_retired") void readBranches(false);
  } else if (tabs.open === "jobs") {
    // A job's start and end change only what the Jobs tab shows, and a member's commands come many
    // a minute: the board is not read again, and the jobs only while that tab is open.
    void readJobs();
  }
}

function currentThread() {
  return state.data?.threads.find((t) => t.slug === state.thread);
}

function renderBoard(): void {
  const d = state.data;
  if (d === null) return;
  $("#board-title").textContent = d.board.title ?? `b${d.board.id}`;
  $("#board-cwd").textContent = d.board.cwd;
  renderThreads();
  renderFeed();
  renderWakeChips();
  renderMembers();
  renderBoardActions();
}

function renderThreads(): void {
  const d = state.data;
  if (d === null) return;
  $("#threads").replaceChildren(
    ...d.threads.map((t) =>
      h(
        "button",
        {
          class: `thread-item ${t.slug === state.thread ? "active" : ""} ${t.archived === true ? "archived" : ""}`,
          dataset: { thread: t.slug },
          ...(t.archived === true ? { title: "Archived. A post here opens it again." } : {}),
          onclick: () => {
            state.thread = t.slug;
            resetWake();
            renderThreads();
            renderFeed();
            renderWakeChips();
          },
        },
        `#${t.slug}`,
        t.title ? h("span", { class: "muted" }, t.title) : null,
      ),
    ),
  );
}

// ------------------------------------------------------------ feed and composer

function postEl(p: PostView): HTMLElement {
  return h(
    "article",
    { class: `post ${p.author === "human" ? "mine" : ""} ${p.author === "system" ? "system" : ""}`, dataset: { seq: String(p.seq), author: p.author } },
    h(
      "div",
      { class: "post-head" },
      h("span", { class: "author" }, `@${p.author}`),
      p.kind !== "chat" ? h("span", { class: `badge kind-${p.kind}` }, p.kind) : null,
      p.wake.length > 0 ? h("span", { class: "wakes" }, `→ ${p.wake.map((w) => `@${w}`).join(" ")}`) : null,
      h("span", { class: "time muted" }, `#${p.seq} · ${clock(p.at_ms)}`),
    ),
    h("div", { class: "body" }, p.body),
  );
}

/** Within a few lines of the newest: new lines then keep it pinned to the bottom. */
function nearBottom(box: HTMLElement): boolean {
  return box.scrollHeight - box.scrollTop - box.clientHeight < 80;
}

function toBottom(box: HTMLElement, pill?: HTMLElement): void {
  box.scrollTop = box.scrollHeight;
  if (pill !== undefined) pill.hidden = true;
}

/**
 * Adds lines to a scrolling list the way a chat does: it follows the newest line while you are at the
 * bottom (or when `force`); when you have scrolled up to read, it stays put and shows the pill.
 */
function follow(box: HTMLElement, pill: HTMLElement, add: () => void, force = false): void {
  const pinned = force || nearBottom(box);
  add();
  if (pinned) toBottom(box, pill);
  else pill.hidden = false;
}

function renderFeed(): void {
  const t = currentThread();
  const feed = $("#feed");
  const posts = [...state.posts.values()].filter((p) => p.thread === t?.id).sort((a, b) => a.seq - b.seq);
  feed.replaceChildren(...(posts.length === 0 ? [h("p", { class: "empty" }, `Nothing in #${state.thread} yet.`)] : posts.map(postEl)));
  toBottom(feed, $("#feed-jump"));
}

function appendPost(p: PostView): void {
  const feed = $("#feed");
  if (feed.querySelector(`[data-seq="${p.seq}"]`) !== null) return;
  feed.querySelector(".empty")?.remove();
  follow(feed, $("#feed-jump"), () => feed.append(postEl(p)), sentHere.has(p.seq));
}

function resetWake(): void {
  state.wake = new Set(defaultWake(state.thread, state.data?.members ?? []));
}

function renderWakeChips(): void {
  const members = (state.data?.members ?? []).filter((m) => m.status.state !== "retired");
  $("#wake-chips").replaceChildren(
    ...(members.length === 0
      ? [h("span", { class: "muted" }, "nobody (no members)")]
      : members.map((m) =>
          h(
            "button",
            {
              type: "button",
              class: `chip ${state.wake.has(m.handle) ? "on" : ""}`,
              dataset: { wake: m.handle },
              onclick: () => {
                if (state.wake.has(m.handle)) state.wake.delete(m.handle);
                else state.wake.add(m.handle);
                renderWakeChips();
              },
            },
            `@${m.handle}`,
          ),
        )),
  );
}

async function send(): Promise<void> {
  const box = $<HTMLTextAreaElement>("#compose-text");
  const body = box.value.trim();
  if (body === "" || state.boardId === null) return;
  const ok = await guard("Posting", () => daemon.call<{ seq: number }>("board.post", { board: state.boardId, thread: state.thread, body, wake: [...state.wake] }));
  if (ok === undefined) return;
  box.value = "";
  // Your own post brings you down to it, whether it arrived before this answer or arrives after.
  sentHere.add(ok.seq);
  if (document.querySelector(`#feed [data-seq="${ok.seq}"]`) !== null) toBottom($("#feed"), $("#feed-jump"));
}

/** Posts sent from this window's composer (by seq): they scroll the feed down; others do not. */
const sentHere = new Set<number>();

// ------------------------------------------------------------ members

function stateDot(m: MemberInfo): HTMLElement {
  const s = m.status.state;
  return h("span", { class: `dot ${s}`, title: s });
}

function renderMembers(): void {
  const d = state.data;
  const right = $("#right");
  if (d === null) {
    right.replaceChildren(h("p", { class: "empty" }, "Open a board to see its members."));
    return;
  }
  const cards = d.members.map((m) => {
    const wt = m.options["worktree"] as { branch?: string } | undefined;
    const retired = m.status.state === "retired";
    return h(
      "div",
      { class: `member ${retired ? "retired" : ""}`, dataset: { member: m.handle, state: m.status.state } },
      h("div", { class: "member-head" }, stateDot(m), h("span", { class: "author" }, `@${m.handle}`), h("span", { class: "badge" }, m.permission === "orchestrator" ? "lead" : "worker"), m.options["desktop"] === true ? h("span", { class: "badge desktop", title: "may use the desktop" }, "desktop") : null, h("span", { class: "muted state" }, m.status.state)),
      h("div", { class: "muted small" }, modelLabel(m.driver, m.options["model"])),
      m.owner ? h("div", { class: "muted small" }, `started by @${m.owner}`) : null,
      wt?.branch ? h("div", { class: "muted small" }, `branch ${wt.branch}`) : null,
      nowBox(m.handle),
      h(
        "div",
        { class: "member-actions" },
        h("button", { class: "small", dataset: { diary: m.handle }, onclick: () => openDiary(m.handle) }, "Diary"),
        retired ? null : retireButton(m.handle),
      ),
    );
  });
  // The panel is built once per board; a refresh swaps only the cards, so your scroll position
  // and anything typed in the Add form stay put.
  let list = right.querySelector<HTMLElement>(".members");
  if (list === null || right.dataset["board"] !== String(state.boardId)) {
    list = h("div", { class: "members", dataset: { e2e: "members" } });
    // The tabs, then the Members tab (the list and the Add fold) and the box of the Cost or Jobs
    // tab: the style sheet shows the open tab's part (`data-shows`) and hides the rest.
    right.replaceChildren(h("nav", { id: "tabs", class: "tabs", role: "tablist", dataset: { e2e: "tabs" } }), list, addMemberForm(), h("div", { id: "panel", class: "panel", dataset: { e2e: "panel" } }));
    right.dataset["board"] = String(state.boardId);
  }
  const top = list.scrollTop;
  list.replaceChildren(...cards);
  list.scrollTop = top;
  renderTabs();
}

/** The member's latest words and current tool call; click to read the whole text. */
function nowBox(handle: string): HTMLElement | null {
  const n = notes.get(`${state.boardId}:${handle}`)?.note;
  if (n === undefined || n === null || (n.said === null && n.doing === null)) return null;
  const box = h(
    "div",
    { class: `now ${n.busy ? "busy" : ""}`, dataset: { e2e: "now", now: handle }, title: "Click to show it all" },
    h("div", { class: "now-label" }, n.busy ? "Now" : "Last said"),
    n.said !== null ? h("div", { class: "now-said" }, n.said) : null,
    n.doing !== null && (n.busy || n.said === null) ? h("div", { class: "now-doing" }, n.doing) : null,
  );
  if (openNow.has(handle)) box.classList.add("open");
  box.addEventListener("click", () => {
    if (box.classList.toggle("open")) openNow.add(handle);
    else openNow.delete(handle);
  });
  return box;
}

/** Two clicks to retire, so a slip does not stop an agent. */
function retireButton(handle: string): HTMLElement {
  const b = h("button", { class: "small danger", dataset: { retire: handle } }, "Retire");
  let armed = false;
  b.addEventListener("click", () => {
    if (!armed) {
      armed = true;
      b.textContent = "Sure?";
      setTimeout(() => {
        armed = false;
        b.textContent = "Retire";
      }, 4000);
      return;
    }
    b.disabled = true;
    void guard("Retiring", () => daemon.call("member.retire", { board: state.boardId, handle })).then(() => refresh());
  });
  return b;
}

function addMemberForm(): HTMLElement {
  const handle = h("input", { name: "handle", placeholder: "handle, e.g. tests-1", required: true, pattern: "[a-z][a-z0-9_-]{0,31}" });
  const driver = h("select", { name: "driver" }, h("option", { value: "" }, "Default driver"), h("option", { value: "daemon" }, "daemon"), h("option", { value: "claude" }, "Claude Code"));
  const model = h("input", { name: "model", placeholder: "model (blank: default)" });
  const worktree = h("input", { type: "checkbox", name: "worktree" });
  const desktop = h("input", { type: "checkbox", name: "desktop" });
  const form = h(
    "form",
    {
      class: "add-member",
      dataset: { e2e: "add-member" },
      onsubmit: (e: Event) => {
        e.preventDefault();
        void guard("Adding the member", () =>
          daemon.call("member.add", {
            board: state.boardId,
            handle: handle.value.trim(),
            ...(driver.value !== "" ? { driver: driver.value } : {}),
            ...(model.value.trim() !== "" ? { model: model.value.trim() } : {}),
            ...(worktree.checked ? { workspace: "worktree" } : {}),
            ...(desktop.checked ? { desktop: true } : {}),
          }),
        ).then((r) => {
          if (r !== undefined) handle.value = "";
          return refresh();
        });
      },
    },
    handle,
    h("div", { class: "row" }, driver, model),
    h("label", { class: "check" }, worktree, " its own git worktree"),
    h("label", { class: "check", title: "It may see this computer's screen and use the mouse and keyboard. Claude Code only; needs [desktop] enabled = true." }, desktop, " may use the desktop"),
    h("button", { type: "submit", class: "small primary" }, "Add"),
  );
  // Folded by default, so the members get the room.
  return h("details", { class: "add-fold", dataset: { e2e: "add-fold" } }, h("summary", { class: "section-head" }, h("span", {}, "+ Add a worker")), form);
}

// ------------------------------------------------------------ the tabs: cost and jobs

/**
 * The right column's open tab, and what the Cost and Jobs tabs show: the daemon's last answers and
 * when they came. Per window and kept nowhere: a tab or a board that opens starts from nothing.
 */
interface Tabs {
  open: Tab;
  /** Running jobs, for the Jobs tab's label. */
  running: number;
  ledger: LedgerRead | null;
  /** A read of the ledger is on its way. */
  reading: boolean;
  /** A member was seen working since the ledger was last read, or that read failed: it is read again. */
  worked: boolean;
  jobs: JobsRead | null;
  /** Counts the reads of the jobs: an answer to an earlier read than the latest is dropped. */
  jobsRead: number;
  log: OpenLog | null;
  /** The job whose Stop button asks "Sure?", and the jobs a `job.stop` is on its way for. */
  sure: number | null;
  stopping: Set<number>;
  branches: BranchesRead | null;
  /** A read of the branches is on its way, and one more is owed after it: something changed meanwhile. */
  branchesReading: boolean;
  branchesOwed: boolean;
  /** How many more reads follow a retire, while a retired member's clean branch is still listed. */
  branchesSettle: number;
  /** The list of changes open in a branch's card. */
  changes: OpenChanges | null;
  /** Counts its reads, and its opening and closing: an answer to an earlier read is dropped. */
  changesRead: number;
  /** The same for the diff open in that list. */
  diffRead: number;
}

const noTabs = (): Tabs => ({ open: "members", running: 0, ledger: null, reading: false, worked: false, jobs: null, jobsRead: 0, log: null, sure: null, stopping: new Set(), branches: null, branchesReading: false, branchesOwed: false, branchesSettle: 0, changes: null, changesRead: 0, diffRead: 0 });
let tabs = noTabs();
/** What the daemon can list: false once it has answered that it does not know the method, as an older one does. */
let can: Lists = { changes: true, diff: true };
/** The JSON-RPC error code for a method the daemon does not know. */
const METHOD_NOT_FOUND = -32601;
let costTimer: number | undefined;
let branchTimer: number | undefined;
let sureTimer: number | undefined;
const costActions = { refresh: (): void => void readCost(true) };
const jobActions = { log: toggleLog, stop: stopJob, refreshLog: (job: number): void => void readLog(job) };
const branchActions = { changes: toggleChanges, diff: toggleDiff, ask: askMember, refresh: (): void => void readBranches(true), copy: (command: string): void => void copyCommand(command) };

/** A newly opened board starts on Members, with nothing of the board before it. */
function closeTabs(): void {
  clearInterval(costTimer);
  clearTimeout(branchTimer);
  clearTimeout(sureTimer);
  tabs = noTabs();
}

function openTab(tab: Tab): void {
  if (tab === tabs.open) return;
  const running = tabs.running;
  closeTabs();
  tabs.open = tab;
  tabs.running = running;
  if (tab === "cost") {
    void readCost(true);
    // Every 10 s, not with the 2 s refresh: the daemon reads every member's whole trace for the ledger.
    costTimer = window.setInterval(() => {
      if (ledgerDue(tabs.ledger?.data ?? null, tabs.worked || (state.data?.board.working ?? 0) > 0)) void readCost(false);
    }, 10_000);
  }
  if (tab === "jobs") void readJobs();
  if (tab === "branches") {
    // A member may have been retired just before, from the Members tab, and its clean worktree
    // not be removed yet: the reads go on as after a retire seen here, while one awaits removal.
    tabs.branchesSettle = BRANCH_SETTLE_READS;
    void readBranches(true);
  }
  renderTabs();
}

/** The right column's tabs, and the Cost or Jobs tab under them. Nothing while a diary has the column. */
function renderTabs(): void {
  const right = $("#right");
  const box = right.querySelector<HTMLElement>("#panel");
  const d = state.data;
  if (box === null || d === null) return;
  put($("#tabs"), tabBar(tabs.open, tabs.running, openTab));
  // Another tab than the one shown: its content starts at the top.
  if (right.dataset["shows"] !== tabs.open) box.replaceChildren();
  right.dataset["shows"] = tabs.open;
  put(
    box,
    tabs.open === "cost"
      ? costPanel(tabs.ledger, d.board, tabs.reading, costActions)
      : tabs.open === "jobs"
        ? jobsPanel(tabs.jobs, tabs.log, tabs, jobActions)
        : tabs.open === "branches"
          ? branchesPanel(tabs.branches, tabs.branchesReading, tabs.changes, can, branchActions)
          : [],
  );
}

/**
 * Reads the members' worktrees and branches for the Branches tab, one read at a time: the daemon
 * runs git and `du` for each. It is read when the tab opens, on Refresh, and when a member is
 * added or retired while the tab is open; it does not follow a member's commits. `asked`: the
 * human asked for it, so a failure is said.
 *
 * A retire's event comes before the daemon has stopped the member's runs and jobs and removed its
 * clean worktree, and no event follows the removal. So after a retire the read is made again every
 * few seconds, a few times at most, while a retired member's clean branch is still listed.
 */
async function readBranches(asked: boolean): Promise<void> {
  const mine = tabs;
  const id = state.boardId;
  if (id === null || mine.open !== "branches") return;
  if (mine.branchesReading) {
    mine.branchesOwed = true;
    return;
  }
  mine.branchesReading = true;
  mine.branchesOwed = false;
  renderTabs();
  const call = (): Promise<{ branches: BranchView[] }> => daemon.call("board.branches", { board: id });
  const r = asked ? await guard("Reading the branches", call) : await call().catch(() => undefined);
  mine.branchesReading = false;
  if (mine !== tabs) return; // another tab or board was opened meanwhile
  if (r !== undefined) mine.branches = { data: r.branches };
  // An open list is read again with the branches, or closed when its card has no changes any more.
  if (mine.changes !== null) {
    if (r !== undefined && !changesStay(mine.changes.handle, r.branches)) toggleChanges(mine.changes.handle);
    else void readChanges(mine.changes.handle);
  }
  renderTabs();
  clearTimeout(branchTimer);
  if (mine.branchesOwed) return void readBranches(false);
  if (mine.branchesSettle > 0 && (r === undefined || r.branches.some(awaitsRemoval))) {
    mine.branchesSettle--;
    branchTimer = window.setTimeout(() => void readBranches(false), BRANCH_SETTLE_MS);
  } else {
    mine.branchesSettle = 0;
  }
}

/** The Changes button of a branch's card: opens its list, in place of another card's, or closes it. */
function toggleChanges(handle: string): void {
  tabs.changesRead++; // an answer still on its way is for a list that is closed now
  if (tabs.changes?.handle === handle) tabs.changes = null;
  else {
    tabs.changes = { handle, data: null, error: null, diff: null };
    void readChanges(handle);
  }
  renderTabs();
}

/** Reads what a member's branch changed, for the list open in its card. What was read before stays until the answer. */
async function readChanges(handle: string): Promise<void> {
  const mine = tabs;
  const read = ++mine.changesRead;
  let shown: OpenChanges | null;
  try {
    shown = { handle, data: await daemon.call<BranchChanges>("board.changes", { board: state.boardId, handle }), error: null, diff: null };
  } catch (err) {
    if (err instanceof RpcError && err.code === METHOD_NOT_FOUND) {
      can.changes = false;
      shown = null;
    } else shown = { handle, data: null, error: err instanceof Error ? err.message : String(err), diff: null };
  }
  if (mine !== tabs || read !== mine.changesRead) return; // closed, or read again, meanwhile
  // The diff that is open now, which may have been opened since the read began. It is read again
  // with the list, and closes when its file is not in the list any more. A failed read of the list
  // says nothing of the file, so the diff is there again with the list.
  const diff = mine.changes?.diff ?? null;
  if (shown !== null && diff !== null && (shown.data === null || diffStays(diff.path, shown.data))) shown.diff = diff;
  mine.changes = shown;
  if (shown?.data != null && shown.diff !== null) void readDiff(shown.diff.path);
  renderTabs();
}

/** A click on a file of the open list: opens its diff, in place of another file's, or closes it. */
function toggleDiff(path: string): void {
  if (tabs.changes === null) return;
  tabs.diffRead++; // an answer still on its way is for a diff that is closed now
  if (tabs.changes.diff?.path === path) tabs.changes.diff = null;
  else {
    tabs.changes.diff = { path, data: null, error: null };
    void readDiff(path);
  }
  renderTabs();
}

/** Reads the diff open in the list of changes. What was read before stays until the answer. */
async function readDiff(path: string): Promise<void> {
  const mine = tabs;
  const handle = mine.changes?.handle;
  const read = ++mine.diffRead;
  let shown: OpenDiff | null;
  try {
    shown = { path, data: await daemon.call<FileDiff>("board.diff", { board: state.boardId, handle, path }), error: null };
  } catch (err) {
    if (err instanceof RpcError && err.code === METHOD_NOT_FOUND) {
      can.diff = false;
      shown = null;
    } else shown = { path, data: null, error: err instanceof Error ? err.message : String(err) };
  }
  // Closed, or read again, meanwhile; or the whole list closed, or gave way to another card's.
  if (mine !== tabs || read !== mine.diffRead || mine.changes === null || mine.changes.handle !== handle) return;
  // The list may have been read again meanwhile, and the file be gone from it.
  if (mine.changes.diff?.path !== path) return;
  mine.changes.diff = shown;
  renderTabs();
}

/** Starts a question to a member about a file: in the composer, with the member among those it wakes. Sends nothing. */
function askMember(handle: string, path: string): void {
  const box = $<HTMLTextAreaElement>("#compose-text");
  if (box.disabled) return toast(box.placeholder, "info"); // an archived board: it says to restore it
  box.value = askAbout(box.value, path);
  state.wake.add(handle);
  renderWakeChips();
  box.focus();
  box.setSelectionRange(box.value.length, box.value.length);
  box.scrollTop = box.scrollHeight;
}

/** Puts a branch's merge command on the clipboard, for the human to run in a shell. */
async function copyCommand(command: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(command);
    toast("Copied. Run it in a shell to merge the branch.", "info");
  } catch {
    toast("The command could not be copied. Click it to select it, then copy it.");
  }
}

/**
 * Reads the board's ledger for the Cost tab, one read at a time. `asked`: the human asked for it
 * (the tab opened, Refresh), so a failure is said; a timed read leaves that to the link dot.
 */
async function readCost(asked: boolean): Promise<void> {
  const mine = tabs;
  const id = state.boardId;
  if (id === null || mine.reading) return;
  mine.reading = true;
  mine.worked = false;
  renderTabs();
  const call = (): Promise<{ ledger: BoardLedger }> => daemon.call("board.cost", { board: id });
  const r = asked ? await guard("Reading the cost", call) : await call().catch(() => undefined);
  mine.reading = false;
  if (mine !== tabs) return; // another tab or board was opened meanwhile
  if (r !== undefined) mine.ledger = { data: r.ledger, read_ms: Date.now() };
  // A read that failed is owed: the next tick reads again, so a run seen before it is not lost.
  else mine.worked = true;
  renderTabs();
}

/**
 * Reads the board's jobs: all of them while the Jobs tab is open, else only the running ones, to
 * count them for the tab's label.
 */
async function readJobs(): Promise<void> {
  const mine = tabs;
  const id = state.boardId;
  if (id === null) return;
  const n = ++mine.jobsRead;
  const all = mine.open === "jobs";
  const r = await daemon.call<{ jobs: JobView[] }>("job.list", { board: id, all }).catch(() => undefined);
  // The link dot shows trouble. An answer for a tab or board since left, or to an earlier read, is dropped.
  if (r === undefined || mine !== tabs || n !== mine.jobsRead) return;
  mine.running = runningJobs(r.jobs);
  if (all) {
    mine.jobs = { data: r.jobs, read_ms: Date.now() };
    // Refresh goes away with the run, so the log of a job that has ended since is read once more.
    const log = mine.log;
    if (log !== null && log.running && r.jobs.find((j) => j.id === log.job)?.state !== "running") void readLog(log.job, false);
  }
  renderTabs();
}

/** A click on a job opens the end of its log under it, or closes it. */
function toggleLog(job: number): void {
  if (tabs.log?.job !== job) return void readLog(job);
  tabs.log = null;
  renderTabs();
}

/**
 * Reads the end of a job's log into the block under the job. `asked`: the human asked for it (a
 * click on the job, Refresh), so the block shows its newest lines. The read the app makes by itself
 * when the job ends leaves a block that was scrolled up where it is.
 */
async function readLog(job: number, asked = true): Promise<void> {
  const mine = tabs;
  const id = state.boardId;
  if (id === null) return;
  const running = mine.jobs?.data.find((j) => j.id === job)?.state === "running";
  const open: OpenLog = { job, running, data: mine.log?.job === job ? mine.log.data : null };
  mine.log = open;
  renderTabs();
  const r = await guard("Reading the job's log", () => daemon.call<JobLog>("job.read", { board: id, job, lines: LOG_LINES }));
  if (mine !== tabs || mine.log !== open) return; // closed, or read again, meanwhile
  // A read that failed leaves what was shown; with nothing to show, the block closes. So does a
  // read at the job's end that finds the log removed: the text read while it ran stays.
  mine.log = r !== undefined ? { ...open, data: logAfterRead(open.data, r) } : open.data !== null ? open : null;
  const shown = document.querySelector<HTMLElement>("#panel [data-keep]");
  const follow = asked || shown === null || nearBottom(shown);
  renderTabs();
  const text = document.querySelector<HTMLElement>("#panel [data-keep]");
  if (text !== null && follow) toBottom(text);
}

/** Two clicks to stop, like Retire, so a slip does not stop a command. */
function stopJob(job: number): void {
  const mine = tabs;
  const id = state.boardId;
  clearTimeout(sureTimer);
  if (mine.sure !== job) {
    mine.sure = job;
    sureTimer = window.setTimeout(() => {
      mine.sure = null;
      renderTabs();
    }, 4000);
    renderTabs();
    return;
  }
  mine.sure = null;
  mine.stopping.add(job);
  renderTabs();
  void guard("Stopping the job", () => daemon.call<{ job: JobView; already: boolean }>("job.stop", { board: id, job })).then((r) => {
    mine.stopping.delete(job);
    if (r?.already === true) toast(alreadyEnded(r.job, Date.now()), "info");
    if (mine !== tabs) return;
    renderTabs();
    void readJobs();
  });
}

// ------------------------------------------------------------ a member's diary

function closeDiary(): void {
  diaryLive?.close();
  diaryLive = null;
  state.diary = null;
  $("#right").classList.remove("diary-open");
}

function openDiary(handle: string): void {
  if (state.boardId === null) return;
  closeDiary();
  state.diary = handle;
  const events: Record<string, unknown>[] = [];
  const pill = h("button", { class: "jump diary-jump", hidden: true, dataset: { e2e: "diary-jump" }, onclick: () => toBottom(list, pill) }, "↓ New steps");
  const list = h("div", {
    class: "trace",
    dataset: { e2e: "trace" },
    onscroll: () => {
      if (nearBottom(list)) pill.hidden = true;
    },
  });
  const cost = h("span", { class: "muted diary-cost", dataset: { e2e: "diary-cost" } }, "$0");
  const claude = state.data?.members.find((m) => m.handle === handle)?.driver === "claude";
  $("#right").classList.add("diary-open");
  $("#right").replaceChildren(
    h(
      "div",
      { class: "section-head" },
      h("button", { class: "small", dataset: { e2e: "diary-back" }, onclick: () => (closeDiary(), renderMembers()) }, "← Members"),
      h("span", {}, `@${handle}'s diary`),
      cost,
    ),
    list,
    pill,
  );
  list.append(h("p", { class: "empty" }, "No runs yet."));
  // From the start of its trace: the diary shows everything, then follows live.
  diaryLive = daemon.live("trace.subscribe", { board: state.boardId, handle }, 0, (note) => {
    list.querySelector(".empty")?.remove();
    events.push(note.event);
    follow(list, pill, () => {
      for (const l of traceLines(note.event)) {
        const line = h("div", { class: `tl ${l.kind}`, title: l.full ?? "" }, l.text);
        if (l.full !== undefined && l.full.length > l.text.length) {
          // Click shows the whole text; click again folds it.
          line.addEventListener("click", () => {
            const open = line.classList.toggle("open");
            line.textContent = open ? (l.full ?? l.text) : l.text;
          });
        }
        list.append(line);
      }
    });
    // Tokens move with every step. A Claude Code member's dollars arrive only when its run ends.
    const t = tokensOf(events);
    const pending = claude && runOpen(events);
    cost.textContent = `${money(costOf(events))}${pending ? " + this run" : ""} · ${count(t.read)} read · ${count(t.written)} written`;
    cost.title = pending
      ? "Claude Code reports a run's cost when the run ends; the tokens update at every step."
      : "Cost so far, and tokens the model read (including cached) and wrote.";
  });
}

// ------------------------------------------------------------ new board

function openNewBoard(): void {
  const dlg = $<HTMLDialogElement>("#new-board");
  const cwd = h("input", { name: "cwd", placeholder: "/path/to/your/project, or Browse…", required: true });
  const title = h("input", { name: "title", placeholder: "title (optional)" });
  const lead = h("select", { name: "lead" }, h("option", { value: "" }, "Default driver"), h("option", { value: "daemon" }, "daemon"), h("option", { value: "claude" }, "Claude Code"), h("option", { value: "none" }, "no lead"));
  const model = h("input", { name: "model", placeholder: "lead's model (blank: default)" });
  const text = h("textarea", { name: "text", rows: 3, placeholder: "First message to the lead (optional)" });
  dlg.replaceChildren(
    h(
      "form",
      {
        method: "dialog",
        class: "dialog",
        onsubmit: (e: Event) => {
          e.preventDefault();
          const withLead = lead.value !== "none";
          void guard("Creating the board", () =>
            daemon.call<{ board: BoardInfo }>("board.create", {
              cwd: cwd.value.trim(),
              lead: withLead,
              ...(withLead && lead.value !== "" ? { driver: lead.value } : {}),
              ...(title.value.trim() !== "" ? { title: title.value.trim() } : {}),
              ...(withLead && model.value.trim() !== "" ? { model: model.value.trim() } : {}),
              ...(withLead && text.value.trim() !== "" ? { text: text.value.trim() } : {}),
            }),
          ).then(async (r) => {
            if (r === undefined) return;
            dlg.close();
            await loadBoards();
            await openBoard(r.board.id);
          });
        },
      },
      h("h2", {}, "New board"),
      h(
        "label",
        {},
        "Project folder",
        h(
          "div",
          { class: "row path" },
          cwd,
          h(
            "button",
            {
              type: "button",
              dataset: { e2e: "browse" },
              onclick: async () => {
                const picked = await pickFolder(cwd.value);
                if (picked === null) return;
                cwd.value = picked;
                if (title.value.trim() === "") title.value = baseName(picked);
              },
            },
            "Browse…",
          ),
        ),
      ),
      h("label", {}, "Title", title),
      h("div", { class: "row" }, h("label", {}, "Lead", lead), h("label", {}, "Model", model)),
      h("label", {}, "First message", text),
      h("div", { class: "row end" }, h("button", { type: "button", onclick: () => dlg.close() }, "Cancel"), h("button", { type: "submit", class: "primary", dataset: { e2e: "create-board" } }, "Create")),
    ),
  );
  dlg.showModal();
  cwd.focus();
}

// ------------------------------------------------------------ start

async function start(): Promise<void> {
  let conn: Connection;
  try {
    conn = await loadConnection();
  } catch (err) {
    document.body.replaceChildren(h("div", { class: "fatal" }, h("h1", {}, "Cannot reach the daemon"), h("pre", {}, String(err))));
    return;
  }
  daemon = new Daemon(conn);
  daemon.onLink = showLink;
  layout();
  renderMembers();
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && state.selected.size > 0 && document.querySelector("dialog[open]") === null) {
      clearSelection();
      renderBoards();
    }
  });
  try {
    await loadBoards();
  } catch (err) {
    const message = err instanceof RpcError ? err.message : `Is the daemon running? (${err instanceof Error ? err.message : String(err)})\n\nStart it with: daemon daemon run`;
    document.body.replaceChildren(h("div", { class: "fatal" }, h("h1", {}, "Cannot reach the daemon"), h("pre", {}, message)));
    return;
  }
  if (state.boards[0] !== undefined && !conn.e2e) await openBoard(state.boards[0].id);
  else renderFeed();
  if (conn.e2e) {
    const { runSelfTest } = await import("./e2e.ts");
    await runSelfTest({ daemon, conn, state: () => ({ boardId: state.boardId, link: state.link }) });
  }
}

void start();
