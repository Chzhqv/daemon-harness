/**
 * The daemon desktop app: boards on the left, the live feed and a composer in the middle, members (or
 * one member's diary) on the right. Every change goes through the daemon's RPC methods; every view is
 * fed by the daemon's live events.
 */
import "./style.css";
import { Daemon, loadConnection, RpcError, type BoardGet, type BoardInfo, type Connection, type LaterInfo, type LinkState, type LiveNote, type MemberInfo, type PostView } from "./api.ts";
import { $, h } from "./dom.ts";
import { pickFolder } from "./folders.ts";
import { checkLater, laterRow, laterSetText, stripLabel, wakesText } from "./later.ts";
import { baseName, clock, count, nowNote, runOpen, type NowNote, selectClick, tokensOf, costOf, defaultWake, modelLabel, money, traceLines } from "./view.ts";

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
  /** The open board's open later posts, soonest first. */
  laters: LaterInfo[];
  /** The strip above the composer lists them. */
  showLaters: boolean;
  /** The daemon has later posts: an older one does not know `board.laters`. */
  laterKnown: boolean;
}

const state: State = { boards: [], boardId: null, data: null, posts: new Map(), thread: "main", diary: null, wake: new Set(), link: "connecting", showArchived: false, confirmArchive: false, selected: new Set(), anchor: null, confirmMany: false, laters: [], showLaters: false, laterKnown: false };
let daemon: Daemon;
let boardLive: { close(): void } | null = null;
let diaryLive: { close(): void } | null = null;
/** Members whose Now box is unfolded; kept across refreshes. */
const openNow = new Set<string>();
/** Each member's "Now" note and the last trace seq read for it, keyed "board:handle". */
const notes = new Map<string, { seq: number; note: NowNote | null }>();
let refreshTimer: number | undefined;
/** The JSON-RPC code of a method the daemon does not have. */
const METHOD_NOT_FOUND = -32601;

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
          "div",
          { id: "later-strip", class: "later-strip", hidden: true, dataset: { e2e: "later-strip" } },
          h("button", { id: "later-toggle", class: "later-toggle", onclick: () => ((state.showLaters = !state.showLaters), renderLaters()) }),
          h("div", { id: "later-list", class: "later-list" }),
        ),
        h(
          "form",
          { id: "composer", class: "composer", onsubmit: (e: Event) => (e.preventDefault(), void send()) },
          h("textarea", {
            id: "compose-text",
            rows: 3,
            placeholder: "Write to this thread… (Ctrl+Enter sends)",
            oninput: renderLaterOpen,
            onkeydown: (e: KeyboardEvent) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) (e.preventDefault(), void send());
            },
          }),
          h("div", { class: "composer-row" }, h("span", { class: "muted" }, "Wakes:"), h("span", { id: "wake-chips", class: "chips" }), h("button", { id: "later-open", type: "button", hidden: true, disabled: true, dataset: { e2e: "later-open" }, onclick: openLater }, "Later…"), h("button", { type: "submit", class: "primary", dataset: { e2e: "send" } }, "Send")),
        ),
      ),
      h("aside", { id: "right", class: "right" }),
    ),
    h("div", { id: "toasts" }),
    h("dialog", { id: "new-board" }),
    h("dialog", { id: "folder-picker" }),
    h("dialog", { id: "later-dialog", dataset: { e2e: "later-dialog" } }),
  );
}

function showLink(s: LinkState): void {
  state.link = s;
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
  renderLaterOpen();
}

async function openBoard(id: number): Promise<void> {
  boardLive?.close();
  closeDiary();
  state.boardId = id;
  state.confirmArchive = false;
  state.posts.clear();
  state.thread = "main";
  state.laters = [];
  state.showLaters = false;
  renderLaters();
  renderLaterOpen();
  const data = await guard("Opening the board", () => daemon.call<BoardGet>("board.get", { board: id, posts: 500 }));
  if (data === undefined) return;
  state.data = data;
  for (const p of data.posts) state.posts.set(p.seq, p);
  resetWake();
  renderBoards();
  renderBoard();
  // Live from where board.get stopped: nothing missed in between, nothing twice.
  boardLive = daemon.live("board.subscribe", { board: id }, data.board.head_seq, onBoardNote);
  // After board.get, so a change this read does not have yet arrives as a live event.
  void loadLaters();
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
    const [data, list] = await Promise.all([daemon.call<BoardGet>("board.get", { board: id, posts: 0 }), daemon.call<{ boards: BoardInfo[] }>("board.list")]);
    await readNotes(id, data.members).catch(() => undefined);
    if (id !== state.boardId || state.data === null) return;
    state.data = { ...state.data, board: data.board, members: data.members, threads: data.threads };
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
    // A job's start and end change nothing shown here, and a member's commands come many a minute.
    void refresh();
    if (String(e.type).startsWith("later_")) void loadLaters();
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
  renderLaterOpen();
  // Your own post brings you down to it, whether it arrived before this answer or arrives after.
  sentHere.add(ok.seq);
  if (document.querySelector(`#feed [data-seq="${ok.seq}"]`) !== null) toBottom($("#feed"), $("#feed-jump"));
}

/** Posts sent from this window's composer (by seq): they scroll the feed down; others do not. */
const sentHere = new Set<number>();

// ------------------------------------------------------------ later posts

/** Counts the reads of the later posts: only the answer to the newest one is shown. */
let laterReads = 0;

/** Reads the open board's later posts again. */
async function loadLaters(): Promise<void> {
  const id = state.boardId;
  if (id === null) return;
  const read = ++laterReads;
  const current = (): boolean => read === laterReads && id === state.boardId;
  try {
    const { laters } = await daemon.call<{ laters: LaterInfo[] }>("board.laters", { board: id });
    if (!current()) return;
    state.laters = laters;
    state.laterKnown = true;
  } catch (err) {
    if (!current()) return;
    if (!(err instanceof RpcError && err.code === METHOD_NOT_FOUND)) {
      toast(`Reading the later posts: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    // A daemon older than later posts: the app then shows nothing of them.
    state.laters = [];
    state.laterKnown = false;
  }
  renderLaters();
  renderLaterOpen();
}

/** The strip above the composer: how many posts are set for later and, opened, each of them. */
function renderLaters(): void {
  const feed = $("#feed");
  const pinned = nearBottom(feed);
  const strip = $("#later-strip");
  const list = $("#later-list");
  strip.hidden = state.laters.length === 0;
  const toggle = $("#later-toggle");
  toggle.textContent = `${state.showLaters ? "▾" : "▸"} ${stripLabel(state.laters.length)}`;
  toggle.setAttribute("aria-expanded", String(state.showLaters));
  const top = list.scrollTop;
  list.hidden = !state.showLaters;
  const now = Date.now();
  list.replaceChildren(...(state.showLaters ? state.laters.map((l) => laterItem(l, now)) : []));
  list.scrollTop = top;
  // The strip takes its height from the feed: at the newest post the feed stays there, higher up it does not move.
  if (pinned) toBottom(feed, $("#feed-jump"));
}

function laterItem(l: LaterInfo, now: number): HTMLElement {
  const row = laterRow(l, now);
  return h(
    "div",
    { class: "later-item", dataset: { e2e: "later-item", later: String(l.later) } },
    h("span", { class: "later-due" }, row.due),
    h("span", { class: "muted" }, row.thread),
    h("span", { class: l.wake.length > 0 ? "wakes" : "muted" }, row.wakes),
    h("span", { class: "later-text" }, row.text),
    // Read again after a refusal too: one that was posted meanwhile leaves the list.
    sureButton("Cancel", { e2e: "later-cancel" }, () => void guard("Cancelling the later post", () => daemon.call("board.later_cancel", { board: l.board, later: l.later })).then(loadLaters)),
  );
}

/** "Later…" needs a text, and a board that takes posts and is the one shown. */
function renderLaterOpen(): void {
  const b = $<HTMLButtonElement>("#later-open");
  const board = state.data?.board;
  b.hidden = !state.laterKnown;
  b.disabled = board === undefined || board.id !== state.boardId || board.archived === true || $<HTMLTextAreaElement>("#compose-text").value.trim() === "";
}

/** The dialog that sets a later post with what the composer holds now. */
function openLater(): void {
  const dlg = $<HTMLDialogElement>("#later-dialog");
  const box = $<HTMLTextAreaElement>("#compose-text");
  const board = state.boardId;
  const body = box.value.trim();
  if (board === null || body === "") return;
  const post = { board, thread: state.thread, body, wake: [...state.wake] };
  const inFirst = h("input", { type: "radio", name: "first", checked: true });
  const atFirst = h("input", { type: "radio", name: "first" });
  // Typing in a field chooses it.
  const inText = h("input", { name: "in", placeholder: "90m, 2h, 1d", "aria-label": "In", oninput: () => (inFirst.checked = true) });
  const atTime = h("input", { type: "datetime-local", name: "at", "aria-label": "At", oninput: () => (atFirst.checked = true) });
  const every = h("input", { name: "every", placeholder: "1d (blank: once)" });
  const inputs = { in: inText, at: atTime, every };
  const wrong = { in: h("p", { class: "error", hidden: true }), at: h("p", { class: "error", hidden: true }), every: h("p", { class: "error", hidden: true }) };
  const set = h("button", { type: "submit", class: "primary", dataset: { e2e: "later-set" } }, "Set");
  dlg.replaceChildren(
    h(
      "form",
      {
        method: "dialog",
        class: "dialog",
        // A half-filled time is said under the field like any other, not in the browser's bubble.
        novalidate: "",
        onsubmit: (e: Event) => {
          e.preventDefault();
          for (const p of Object.values(wrong)) p.hidden = true;
          const when = checkLater({ first: atFirst.checked ? "at" : "in", in: inText.value, at: atTime.value, every: every.value }, Date.now());
          if ("field" in when) {
            wrong[when.field].textContent = when.why;
            wrong[when.field].hidden = false;
            inputs[when.field].focus();
            return;
          }
          // One click sets one post.
          set.disabled = true;
          void guard("Setting the later post", () =>
            daemon.call<{ later: number; due_ms: number }>("board.later", { ...post, due_ms: when.due_ms, ...(when.every_ms !== null ? { every_ms: when.every_ms } : {}) }),
          ).then((r) => {
            set.disabled = false;
            if (r === undefined) return;
            dlg.close();
            box.value = "";
            renderLaterOpen();
            toast(laterSetText(board, r.later, r.due_ms, when.every_ms), "info");
          });
        },
      },
      h("h2", {}, "Post later"),
      h("div", { class: "later-what" }, `#${post.thread} ${wakesText(post.wake)}`),
      h("div", { class: "later-first" }, h("label", { class: "check" }, inFirst, "In"), inText),
      wrong.in,
      h("div", { class: "later-first" }, h("label", { class: "check" }, atFirst, "At"), atTime),
      wrong.at,
      h("label", {}, "Repeat every", every),
      wrong.every,
      h("div", { class: "row end" }, h("button", { type: "button", onclick: () => dlg.close() }, "Cancel"), set),
    ),
  );
  dlg.showModal();
  inText.focus();
}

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
    right.replaceChildren(h("div", { class: "section-head" }, h("span", {}, "Members")), list, addMemberForm());
    right.dataset["board"] = String(state.boardId);
  }
  const top = list.scrollTop;
  list.replaceChildren(...cards);
  list.scrollTop = top;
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
  return sureButton("Retire", { retire: handle }, () => void guard("Retiring", () => daemon.call("member.retire", { board: state.boardId, handle })).then(() => refresh()));
}

/** A button that asks once more in place ("Sure?") before it acts. */
function sureButton(label: string, dataset: Record<string, string>, act: () => void): HTMLElement {
  const b = h("button", { class: "small danger", dataset }, label);
  let armed = false;
  b.addEventListener("click", () => {
    if (!armed) {
      armed = true;
      b.textContent = "Sure?";
      setTimeout(() => {
        armed = false;
        b.textContent = label;
      }, 4000);
      return;
    }
    b.disabled = true;
    act();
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
  daemon.onLink = (s) => {
    showLink(s);
    // Connected again, perhaps to another build of the daemon.
    if (s === "open") void loadLaters();
  };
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
