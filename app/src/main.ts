/**
 * The daemon desktop app: boards on the left, the live feed and a composer in the middle, members (or
 * one member's diary) on the right. Every change goes through the daemon's RPC methods; every view is
 * fed by the daemon's live events.
 */
import "./style.css";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Daemon, loadConnection, RpcError, type AttentionItem, type BoardGet, type BoardInfo, type BoardLedger, type BranchChanges, type BranchView, type Connection, type FileDiff, type JobLog, type JobView, type LaterInfo, type LinkState, type LiveNote, type MemberInfo, type PostView, type SearchResult, type UsageReport } from "./api.ts";
import { $, h } from "./dom.ts";
import { pickFolder } from "./folders.ts";
import { branchesPanel, costPanel, jobsPanel, put, tabBar, usagePanel, type BranchesRead, type Merging, type JobsRead, type LedgerRead, type Lists, type OpenChanges, type OpenDiff, type OpenLog, type UsageState } from "./panels.ts";
import { alreadyEnded, askAbout, attentionByBoard, awaitsRemoval, BRANCH_SETTLE_MS, BRANCH_SETTLE_READS, changesStay, diffStays, attentionLine, attentionNote, baseName, clock, count, ledgerDue, logAfterRead, LOG_LINES, nowNote, postsWaiting, replyWake, runningJobs, runOpen, type NowNote, seenThrough, selectClick, type Tab, tokensOf, costOf, defaultWake, modelLabel, money, oneLine, traceLines, windowTitle } from "./view.ts";
import { ctrlKSearches, FOUND_MARK_MS, foundNote, foundWhere, highlight, moveChoice, SEARCH_SHOWN, SEARCH_WAIT_MS, searchText, slashSearches } from "./view.ts";
import { dossierOf, feedStart, pinAction, pinChanges, pinnedLabel, postMarks, threadPosts, whereIs } from "./pins.ts";
import { checkLater, laterRow, laterSetText, stripLabel, wakesText } from "./later.ts";
import { RANGE_DAYS, usageParams } from "./usage.ts";

// ------------------------------------------------------------ state

interface State {
  boards: BoardInfo[];
  boardId: number | null;
  data: BoardGet | null;
  /** The loaded posts of the open board, by seq: its newest, and the pinned ones however old. */
  posts: Map<number, PostView>;
  /** The seq a thread's feed starts at: an older post is loaded only because it is pinned. */
  from: number;
  thread: string;
  /** The feed shows the dossier (the pinned posts of the whole board) in place of a thread. */
  pins: boolean;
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
  /** What waits for the human over every board, as `board.attention` last gave it: replaced at each read, never changed here. */
  attention: AttentionItem[];
  /** "Seen all" is asking "are you sure?". */
  confirmSeen: boolean;
  /** The open board's open later posts, soonest first. */
  laters: LaterInfo[];
  /** The strip above the composer lists them. */
  showLaters: boolean;
  /** The daemon has later posts: an older one does not know `board.laters`. */
  laterKnown: boolean;
}

const state: State = { boards: [], boardId: null, data: null, posts: new Map(), from: 0, thread: "main", pins: false, diary: null, wake: new Set(), link: "connecting", showArchived: false, confirmArchive: false, selected: new Set(), anchor: null, confirmMany: false, attention: [], confirmSeen: false, laters: [], showLaters: false, laterKnown: false };
/** The page's own title (index.html): the window's title while nothing waits. */
const plainTitle = document.title;
/** What the dossier is, and how much of it a member gets: the daemon's `dossierText` gives 4 KiB of it. */
const DOSSIER_NOTE = "The dossier: the posts pinned now, oldest first. Members are given the oldest of them whole, up to 4 KiB, and are pointed to the rest.";
/** How many of a board's newest posts the app loads. */
const POSTS_LOADED = 500;
let daemon: Daemon;
let boardLive: { close(): void } | null = null;
let diaryLive: { close(): void } | null = null;
/** Members whose Now box is unfolded; kept across refreshes. */
const openNow = new Set<string>();
/** Each member's "Now" note and the last trace seq read for it, keyed "board:handle". */
const notes = new Map<string, { seq: number; note: NowNote | null }>();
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
        h(
          "div",
          { id: "search", class: "search" },
          h("input", {
            id: "search-text",
            type: "search",
            placeholder: "Search posts…",
            title: "Search the posts of every board ( / or Ctrl+K )",
            maxLength: 200,
            autocomplete: "off",
            spellcheck: "false",
            dataset: { e2e: "search" },
            oninput: onSearchInput,
            onfocus: onSearchFocus,
            onkeydown: onSearchKey,
          }),
          // A press on a result must not take the focus from the field before the click lands.
          h("div", { id: "search-results", class: "search-results", hidden: true, dataset: { e2e: "search-results" }, onmousedown: (e: Event) => e.preventDefault() }),
        ),
        h("button", { id: "usage-open", class: "small", title: "Tokens and cost over every board", dataset: { e2e: "usage-open" }, onclick: openUsage }, "Usage"),
        h("span", { id: "board-actions", class: "board-actions" }),
      ),
      h(
        "aside",
        { class: "left" },
        h("section", { id: "attention", hidden: true, dataset: { e2e: "attention" } }),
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
    h("dialog", { id: "found-post" }),
    h("dialog", { id: "later-dialog", dataset: { e2e: "later-dialog" } }),
    h("dialog", { id: "usage-dialog", "aria-label": "Usage", dataset: { e2e: "usage-dialog" }, onclose: usageClosed }, h("div", { id: "usage", class: "dialog usage" })),
  );
}

function showLink(s: LinkState): void {
  state.link = s;
  if (s === "open") can = { changes: true, diff: true }; // it may be another daemon than before
  const el = document.getElementById("link");
  if (el === null) return;
  if (s === "open") $("#usage-open").hidden = false;
  el.className = `link ${s}`;
  el.title = s === "open" ? "live" : s === "connecting" ? "connecting…" : "disconnected: reconnecting";
}

// ------------------------------------------------------------ what waits for the human

/** One read of `board.attention`: `n` counts the reads in the order they started; `items` is null when it failed. */
interface AttentionRead {
  n: number;
  items: AttentionItem[] | null;
}

let attentionReads = 0;
/** The `n` of the read that is shown. */
let attentionShown = 0;

/**
 * Reads what waits for the human over every board. It never rejects (an older daemon has no such
 * method): it is read next to the board list, which must not fail with it.
 */
async function readAttention(): Promise<AttentionRead> {
  const n = ++attentionReads;
  try {
    return { n, items: (await daemon.call<{ items: AttentionItem[] }>("board.attention")).items };
  } catch {
    return { n, items: null };
  }
}

/**
 * Shows a read of the list: the section, the marks on the board rows, the window title. After a
 * failed read the last one stays shown, as the boards do. A read that started before the one shown
 * is dropped: "Seen" reads the list again, and a refresh that began earlier must not bring the post
 * back.
 */
function showAttention(read: AttentionRead): void {
  if (read.items !== null && read.n > attentionShown) {
    attentionShown = read.n;
    state.attention = read.items;
  }
  renderAttention();
  renderBoards();
}

/** The native window does not follow the page's title, so it is set through Tauri (`core:window:allow-set-title`). */
async function setWindowTitle(title: string): Promise<void> {
  try {
    await getCurrentWindow().setTitle(title);
  } catch {
    // the section still says what waits
  }
}

function renderAttention(): void {
  const items = state.attention;
  const title = windowTitle(items.length, plainTitle);
  if (title !== document.title) {
    document.title = title;
    void setWindowTitle(title);
  }
  const box = $("#attention");
  const posts = postsWaiting(items);
  if (posts === 0) state.confirmSeen = false;
  box.hidden = items.length === 0;
  if (items.length === 0) {
    box.replaceChildren();
    return;
  }
  const now = Date.now();
  // The list is drawn again at every refresh: it keeps its place.
  const top = box.querySelector(".attention-list")?.scrollTop ?? 0;
  const list = h("nav", { class: "attention-list" }, ...items.map((i) => attentionItem(i, now)));
  box.replaceChildren(
    h(
      "div",
      { class: "section-head" },
      h("span", { title: attentionNote(items.length), dataset: { e2e: "attention-count" } }, `Waiting for you (${items.length})`),
      posts > 0 && !state.confirmSeen
        ? h(
            "button",
            {
              class: "small",
              dataset: { e2e: "seen-all" },
              title: "Marks every post listed here seen. A member on hold stays until its hold ends.",
              // One post needs no second click; more do, since a seen mark cannot be taken back.
              onclick: () => (posts > 1 ? ((state.confirmSeen = true), renderAttention()) : void seenAll()),
            },
            "Seen all",
          )
        : null,
    ),
    ...(state.confirmSeen
      ? [h(
          "div",
          { class: "select-bar", dataset: { e2e: "seen-all-bar" } },
          h("span", {}, `Mark ${posts} post${posts === 1 ? "" : "s"} seen? They leave this list; nothing is deleted.`),
          h("div", { class: "row" },
            h("button", { class: "small danger", dataset: { e2e: "seen-all-yes" }, onclick: () => void seenAll() }, "Seen all"),
            h("button", { class: "small", onclick: () => ((state.confirmSeen = false), renderAttention()) }, "Cancel"),
          ),
        )]
      : []),
    list,
  );
  list.scrollTop = top;
}

/** One item: a click opens it; a post has a "Seen" button, a hold has none (it stays until it ends). */
function attentionItem(i: AttentionItem, now: number): HTMLElement {
  const l = attentionLine(i, now);
  return h(
    "div",
    {
      class: "attention-item",
      role: "button",
      tabindex: "0",
      title: i.kind === "post" ? "Open this post in its thread" : "Open this member's diary",
      dataset: { e2e: "attention-item", attention: `b${i.board}:${i.kind === "post" ? `#${i.seq}` : `@${i.from}`}` },
      onclick: () => void openAttention(i),
      onkeydown: (e: KeyboardEvent) => {
        if (e.key === "Enter" && e.target === e.currentTarget) void openAttention(i);
      },
    },
    h("div", { class: "attention-head" }, h("span", { class: "board-name" }, l.board), h("span", { class: "muted" }, l.ago)),
    h(
      "div",
      { class: "attention-what" },
      h("span", {}, l.what),
      i.kind === "post"
        ? h(
            "button",
            {
              class: "small",
              dataset: { e2e: "seen" },
              title: "Seen: this post leaves the list, with any earlier post of this board that waits.",
              onclick: (e: Event) => (e.stopPropagation(), void seen(i)),
            },
            "Seen",
          )
        : null,
    ),
    l.text !== "" ? h("div", { class: "attention-text muted" }, l.text) : null,
  );
}

/** A click on an item: its board, then its post in its thread, or for a hold the member's diary. */
async function openAttention(i: AttentionItem): Promise<void> {
  if (state.boardId !== i.board) await openBoard(i.board);
  // It did not open (the toast said why), or another board was opened meanwhile.
  if (state.boardId !== i.board || state.data?.board.id !== i.board) return;
  if (i.kind === "hold") {
    if (state.diary !== i.from) openDiary(i.from);
    return;
  }
  if (i.thread !== null && (i.thread !== state.thread || state.pins)) selectThread(i.thread);
  // An answer goes back to the member that asked: it is chosen in "Wakes", and the text field is ready.
  state.wake = new Set(replyWake(state.thread, state.data.members, i.from));
  renderWakeChips();
  revealPost(i.seq);
  $<HTMLTextAreaElement>("#compose-text").focus();
}

/** "Seen" on a post: the daemon records it, and the list is read again. Nothing is taken out here. */
async function seen(i: AttentionItem): Promise<void> {
  await guard("Marking the post seen", () => daemon.call("board.seen", { board: i.board, through: i.seq }));
  showAttention(await readAttention());
}

/** "Seen all": each board through its last listed post, one call a board, then the list is read again. */
async function seenAll(): Promise<void> {
  state.confirmSeen = false;
  const marks = seenThrough(state.attention);
  const results = await Promise.allSettled(marks.map((m) => daemon.call("board.seen", m)));
  const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed.length > 0) {
    const why: unknown = failed[0]!.reason;
    toast(`Marking seen failed on ${failed.length} of ${marks.length} board${marks.length === 1 ? "" : "s"}: ${why instanceof Error ? why.message : String(why)}`);
  }
  showAttention(await readAttention());
}

// ------------------------------------------------------------ boards

async function loadBoards(): Promise<void> {
  const [r, waiting] = await Promise.all([daemon.call<{ boards: BoardInfo[] }>("board.list"), readAttention()]);
  state.boards = r.boards.sort((a, b) => b.updated_ms - a.updated_ms);
  showAttention(waiting);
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

/** A board's row. `waits`: how many things wait for the human on each board. */
function boardItem(b: BoardInfo, waits: ReadonlyMap<number, number>): HTMLElement {
  const n = waits.get(b.id) ?? 0;
  return h(
    "button",
    {
      class: `board-item ${b.id === state.boardId ? "active" : ""} ${b.archived === true ? "archived" : ""} ${state.selected.has(b.id) ? "selected" : ""} ${n > 0 ? "waiting" : ""}`,
      dataset: { board: String(b.id) },
      title: "Ctrl+click to select several, Shift+click for a range",
      onclick: (e: MouseEvent) => onBoardClick(e, b.id),
    },
    h("span", { class: "board-name" }, b.title ?? `b${b.id}`),
    h("span", { class: "muted" }, `b${b.id}`),
    n > 0 ? h("span", { class: "badge attention", title: `${attentionNote(n)} on this board`, dataset: { e2e: "board-attention" } }, String(n)) : null,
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
  const waits = attentionByBoard(state.attention);
  nav.replaceChildren(
    ...(bar !== null ? [bar] : []),
    ...(live.length === 0 ? [h("p", { class: "empty" }, "No boards yet. Make one with + New.")] : live.map((b) => boardItem(b, waits))),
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
    ...(state.showArchived ? archived.map((b) => boardItem(b, waits)) : []),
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
  // The daemon pins and unpins nothing on an archived board: its posts have no button for it.
  $("#feed").classList.toggle("no-pins", d.board.archived === true);
  const composer = $<HTMLFormElement>("#composer");
  composer.classList.toggle("disabled", d.board.archived === true);
  for (const el of composer.querySelectorAll<HTMLTextAreaElement | HTMLButtonElement>("textarea, button")) el.disabled = d.board.archived === true;
  $<HTMLTextAreaElement>("#compose-text").placeholder = d.board.archived === true ? "This board is archived. Restore it to write here." : "Write to this thread… (Ctrl+Enter sends)";
  renderLaterOpen();
}

async function openBoard(id: number): Promise<void> {
  boardLive?.close();
  closeDiary();
  closeTabs();
  state.boardId = id;
  state.confirmArchive = false;
  state.posts.clear();
  state.from = 0;
  state.thread = "main";
  state.pins = false;
  dossierOwed = false;
  state.laters = [];
  state.showLaters = false;
  renderLaters();
  renderLaterOpen();
  const data = await guard("Opening the board", () => daemon.call<BoardGet>("board.get", { board: id, posts: POSTS_LOADED, dossier: true }));
  if (data === undefined) return;
  state.data = data;
  state.from = feedStart(data.posts, POSTS_LOADED);
  // The pinned posts too, however old: a daemon older than the dossier's read gives none.
  for (const p of [...(data.dossier ?? []), ...data.posts]) state.posts.set(p.seq, p);
  resetWake();
  renderBoards();
  renderBoard();
  // Live from where board.get stopped: nothing missed in between, nothing twice.
  boardLive = daemon.live("board.subscribe", { board: id }, data.board.head_seq, onBoardNote);
  // After board.get, so a change this read does not have yet arrives as a live event.
  void loadLaters();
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

/** Members' working/waiting state is not a board event, so it is read every few seconds; so are the board list and what waits for the human. */
async function refresh(): Promise<void> {
  try {
    const id = state.boardId;
    void readJobs();
    // The boards and what waits are read whatever board is open, and whether or not it can be
    // read: a board made elsewhere, or a question on another board, shows with none open too.
    const [data, list, waiting] = await Promise.all([
      id === null ? null : daemon.call<BoardGet>("board.get", { board: id, posts: 0 }).catch(() => null),
      daemon.call<{ boards: BoardInfo[] }>("board.list"),
      readAttention(),
    ]);
    state.boards = list.boards.sort((a, b) => b.updated_ms - a.updated_ms);
    showAttention(waiting);
    if (id === null || data === null) return;
    await readNotes(id, data.members).catch(() => undefined);
    if (id !== state.boardId || state.data === null) return;
    state.data = { ...state.data, board: data.board, members: data.members, threads: data.threads };
    if (data.board.working > 0) tabs.worked = true;
    renderThreads();
    renderBoardActions();
    if (state.diary === null) renderMembers();
    renderWakeChips();
    if (dossierOwed) void readDossier();
  } catch {
    // the link dot shows trouble; the next tick tries again
  }
}

function onBoardNote(note: LiveNote): void {
  const e = note.event;
  // A post's marks follow the board's events by the fold's rules: nothing is read again for them.
  const change = pinChanges((seq) => state.posts.get(seq), note);
  for (const p of change.posts) state.posts.set(p.seq, p);
  if (e.type === "pin_changed" || (e.type === "posted" && e["supersedes"] !== undefined)) pinNotes += 1;
  if (e.type === "posted") {
    const post = state.posts.get(note.seq);
    if (post !== undefined && !state.pins && post.thread === currentThread()?.id) appendPost(post);
  } else if (!String(e.type).startsWith("job_")) {
    void refresh();
    if (String(e.type).startsWith("later_")) void loadLaters();
    // A member that comes or goes changes which worktrees there are. A retired member's clean
    // worktree goes a while after the event, so the read is then made again (`readBranches`).
    if (e.type === "member_retired" && tabs.open === "branches") tabs.branchesSettle = BRANCH_SETTLE_READS;
    if (e.type === "member_added" || e.type === "member_retired" || e.type === "branches_check_started" || e.type === "branches_checked" || e.type === "branch_merged") void readBranches(false);
  } else if (tabs.open === "jobs") {
    // A job's start and end change only what the Jobs tab shows, and a member's commands come many
    // a minute: the board is not read again, and the jobs only while that tab is open.
    void readJobs();
  }
  const marked = change.posts.filter((p) => p.seq !== note.seq);
  if (marked.length > 0 || (e.type === "posted" && e["pinned"] === true)) pinsChanged(marked);
  // A post older than the loaded ones was pinned: only the daemon has its text.
  if (change.missing !== null) void readDossier();
}

/** Counts the events that changed a pin, so a read of the dossier knows that it may be older than one. */
let pinNotes = 0;
/** A read of the dossier failed: the next refresh reads it again. */
let dossierOwed = false;

/** Reads the dossier and loads the pinned posts that are not loaded yet. The loaded ones follow the events. */
async function readDossier(): Promise<void> {
  const id = state.boardId;
  if (id === null) return;
  dossierOwed = false;
  const seen = pinNotes;
  const got = await daemon.call<BoardGet>("board.get", { board: id, posts: 0, dossier: true }).catch(() => undefined);
  if (id !== state.boardId) return;
  if (got === undefined) return void (dossierOwed = true);
  // A pin changed while this was read: the answer may be older than that change, so it is read again.
  if (seen !== pinNotes) return void readDossier();
  let added = false;
  for (const p of got.dossier ?? []) {
    if (state.posts.has(p.seq)) continue;
    state.posts.set(p.seq, p);
    added = true;
  }
  if (added) pinsChanged([]);
}

/** The marks of `marked` changed, or the dossier did: the thread list's "Pinned (n)" and the posts shown follow. */
function pinsChanged(marked: readonly PostView[]): void {
  renderThreads();
  if (state.pins) return renderFeed(true);
  const feed = $("#feed");
  for (const p of marked) feed.querySelector(`[data-seq="${p.seq}"]`)?.replaceWith(postEl(p));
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

/** Shows a thread of the open board in the feed, in place of another thread or of the dossier, and who a post there wakes by default. */
function selectThread(slug: string): void {
  state.thread = slug;
  state.pins = false;
  resetWake();
  renderThreads();
  renderFeed();
  renderWakeChips();
}

/** Shows the dossier in the feed: the pinned posts of the whole board. */
function openPins(): void {
  state.pins = true;
  renderThreads();
  renderFeed();
}

function renderThreads(): void {
  const d = state.data;
  if (d === null) return;
  const pinned = dossierOf(state.posts.values()).length;
  $("#threads").replaceChildren(
    // The dossier, above the threads, while something is pinned (and while it is open, to see it empty).
    ...(pinned > 0 || state.pins
      ? [h("button", { class: `thread-item pinned-item ${state.pins ? "active" : ""}`, title: DOSSIER_NOTE, dataset: { e2e: "pinned" }, onclick: openPins }, pinnedLabel(pinned))]
      : []),
    ...d.threads.map((t) =>
      h(
        "button",
        {
          class: `thread-item ${!state.pins && t.slug === state.thread ? "active" : ""} ${t.archived === true ? "archived" : ""}`,
          dataset: { thread: t.slug },
          ...(t.archived === true ? { title: "Archived. A post here opens it again." } : {}),
          onclick: () => selectThread(t.slug),
        },
        `#${t.slug}`,
        t.title ? h("span", { class: "muted" }, t.title) : null,
      ),
    ),
  );
}

// ------------------------------------------------------------ feed and composer

/** A post. `inPins`: it is shown in the dossier, among posts of every thread, so it names its thread. */
function postEl(p: PostView, inPins = false): HTMLElement {
  const m = postMarks(p);
  const act = pinAction(p);
  const thread = inPins ? state.data?.threads.find((t) => t.id === p.thread) : undefined;
  /** A mark that names another post: a click brings that post into view. */
  const link = (words: string, seq: number): HTMLElement => h("button", { type: "button", class: "post-link", title: `Show #${seq}`, dataset: { goto: String(seq) }, onclick: () => revealPost(seq) }, `${words} #${seq}`);
  return h(
    "article",
    {
      class: `post ${p.author === "human" ? "mine" : ""} ${p.author === "system" ? "system" : ""} ${m.pinned ? "pinned" : ""} ${m.supersededBy !== null ? "superseded" : ""}`,
      dataset: { seq: String(p.seq), author: p.author },
    },
    h(
      "div",
      { class: "post-head" },
      h("span", { class: "author" }, `@${p.author}`),
      thread !== undefined ? h("button", { type: "button", class: "post-link", title: "Show it in its thread", dataset: { e2e: "pinned-thread" }, onclick: () => revealPost(p.seq, true) }, `#${thread.slug}`) : null,
      p.kind !== "chat" ? h("span", { class: `badge kind-${p.kind}` }, p.kind) : null,
      m.pinned ? h("span", { class: "badge pinned", title: "In the dossier, which members are given" }, "pinned") : null,
      p.wake.length > 0 ? h("span", { class: "wakes" }, `→ ${p.wake.map((w) => `@${w}`).join(" ")}`) : null,
      m.replyTo !== null ? link("reply to", m.replyTo) : null,
      m.supersedes !== null ? link("supersedes", m.supersedes) : null,
      m.supersededBy !== null ? link("superseded by", m.supersededBy) : null,
      // Shown when the pointer is on the post, and when the keyboard reaches it.
      act !== null
        ? h(
            "button",
            {
              type: "button",
              class: "small pin-btn",
              title: act === "pin" ? "Pin it into the dossier, which members are given" : "Take it out of the dossier",
              dataset: { e2e: act },
              onclick: () => void setPin(p.seq, act === "pin"),
            },
            act === "pin" ? "Pin" : "Unpin",
          )
        : null,
      h("span", { class: "time muted" }, `#${p.seq} · ${clock(p.at_ms)}`),
    ),
    h("div", { class: "body" }, p.body),
  );
}

/** Pins a post or unpins it, as the human. The board's `pin_changed` event then changes the marks; a refusal is its toast. */
async function setPin(seq: number, pinned: boolean): Promise<void> {
  const id = state.boardId;
  if (id === null) return;
  await guard(pinned ? `Pinning #${seq}` : `Unpinning #${seq}`, () => daemon.call("board.pin", { board: id, seq, pinned }));
}

/**
 * Brings post `seq` into view and marks it for a moment: in the feed shown now when it is there,
 * else in its thread, or among the pinned posts when it is older than its thread's feed.
 * `inThread`: in its thread, also when it is shown now (a pinned post's thread name).
 */
function revealPost(seq: number, inThread = false): void {
  const feed = $("#feed");
  const shown = (): HTMLElement | null => feed.querySelector<HTMLElement>(`[data-seq="${seq}"]`);
  let post = inThread ? null : shown();
  if (post === null) {
    const at = whereIs((s) => state.posts.get(s), state.from, seq);
    const slug = at.in === "thread" ? state.data?.threads.find((t) => t.id === at.thread)?.slug : undefined;
    if (slug !== undefined) selectThread(slug);
    else if (at.in === "pinned" && !inThread) openPins();
    else if (at.in === "pinned") return toast(`Post #${seq} is older than the ${POSTS_LOADED} posts the app loads of a board, so its thread does not show it.`, "info");
    else return toast(`Post #${seq} is not loaded here. The app loads a board's newest ${POSTS_LOADED} posts.`, "info");
    post = shown();
  }
  if (post === null) return;
  // Only the feed is moved (the page never scrolls): the post to its middle, or its top when it is taller.
  feed.scrollTop += post.getBoundingClientRect().top - feed.getBoundingClientRect().top - Math.max(0, (feed.clientHeight - post.offsetHeight) / 2);
  $("#feed-jump").hidden = nearBottom(feed) || $("#feed-jump").hidden;
  const el = post;
  el.classList.add("found");
  setTimeout(() => el.classList.remove("found"), FOUND_MARK_MS);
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

/** The feed: a thread's posts, or the dossier. `stay`: what is shown changed in place, so it keeps its scroll position. */
function renderFeed(stay = false): void {
  const feed = $("#feed");
  // A post needs a thread: the dossier has no composer.
  $("#composer").hidden = state.pins;
  if (state.pins) {
    const at = feed.scrollTop;
    const posts = dossierOf(state.posts.values());
    feed.replaceChildren(
      h("p", { class: "feed-note muted", dataset: { e2e: "pinned-note" } }, DOSSIER_NOTE),
      ...(posts.length === 0 ? [h("p", { class: "empty" }, "Nothing is pinned now.")] : posts.map((p) => postEl(p, true))),
    );
    // It is read from its top: the oldest pin is the first a member reads.
    feed.scrollTop = stay ? at : 0;
    $("#feed-jump").hidden = true;
    return;
  }
  const posts = threadPosts(state.posts.values(), currentThread()?.id, state.from);
  feed.replaceChildren(...(posts.length === 0 ? [h("p", { class: "empty" }, `Nothing in #${state.thread} yet.`)] : posts.map((p) => postEl(p))));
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
  /** The Merge button of a branch's card: the one that asks "are you sure?", and the one whose merge is on its way. */
  merging: Merging;
  changes: OpenChanges | null;
  /** Counts its reads, and its opening and closing: an answer to an earlier read is dropped. */
  changesRead: number;
  /** The same for the diff open in that list. */
  diffRead: number;
}

const noTabs = (): Tabs => ({ open: "members", running: 0, ledger: null, reading: false, worked: false, jobs: null, jobsRead: 0, log: null, sure: null, stopping: new Set(), branches: null, branchesReading: false, branchesOwed: false, branchesSettle: 0, merging: { sure: null, busy: null }, changes: null, changesRead: 0, diffRead: 0 });
let tabs = noTabs();
/** What the daemon can list: false once it has answered that it does not know the method, as an older one does. */
let can: Lists = { changes: true, diff: true };
let costTimer: number | undefined;
let branchTimer: number | undefined;
let sureTimer: number | undefined;
const costActions = { refresh: (): void => void readCost(true) };
const jobActions = { log: toggleLog, stop: stopJob, refreshLog: (job: number): void => void readLog(job) };
const branchActions = { changes: toggleChanges, diff: toggleDiff, ask: askMember, refresh: (): void => void readBranches(true), copy: (command: string): void => void copyCommand(command), check: (command: string): void => void checkBranches(command), merge: mergeBranch };

/**
 * The Merge button of a branch's card. Two clicks, like stopping a job: it changes the human's
 * checkout. The daemon runs the merge and undoes one that conflicts; its answer or its error is
 * shown, and the branches are read again either way.
 */
function mergeBranch(handle: string): void {
  const mine = tabs;
  const id = state.boardId;
  if (id === null || mine.merging.busy !== null) return;
  clearTimeout(sureTimer);
  if (mine.merging.sure !== handle) {
    mine.merging = { sure: handle, busy: null };
    sureTimer = window.setTimeout(() => {
      mine.merging = { ...mine.merging, sure: null };
      renderTabs();
    }, 4000);
    renderTabs();
    return;
  }
  mine.merging = { sure: null, busy: handle };
  renderTabs();
  void daemon
    .call<{ branch: string; target: string }>("board.merge", { board: id, handle })
    .then(
      (r) => toast(`Merged ${r.branch} into ${r.target}`, "info"),
      (err: unknown) => {
        // An older daemon: the button goes away, and Copy still gives the command.
        if (err instanceof RpcError && err.code === METHOD_NOT_FOUND) can.merge = false;
        else toast(`Merging the branch: ${err instanceof Error ? err.message : String(err)}`);
      },
    )
    .then(() => {
      mine.merging = { sure: null, busy: null };
      if (mine !== tabs) return;
      renderTabs();
      void readBranches(false);
    });
}

/** The Check button of the Branches tab: starts the command in every worktree; the read that follows shows it running. */
async function checkBranches(command: string): Promise<void> {
  const id = state.boardId;
  if (id === null) return;
  const r = await guard("Starting the check", () => daemon.call<{ handles: string[] }>("board.check", { board: id, command }));
  if (r !== undefined) void readBranches(false);
}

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
          ? branchesPanel(tabs.branches, tabs.branchesReading, tabs.changes, can, branchActions, tabs.merging)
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
  const call = (): Promise<{ branches: BranchView[]; checking?: string | null }> => daemon.call("board.branches", { board: id });
  const r = asked ? await guard("Reading the branches", call) : await call().catch(() => undefined);
  mine.branchesReading = false;
  if (mine !== tabs) return; // another tab or board was opened meanwhile
  if (r !== undefined) mine.branches = { data: r.branches, ...(r.checking !== undefined ? { checking: r.checking } : {}) };
  // An open list is read again with the branches, or closed when its card has no changes any more.
  if (mine.changes !== null) {
    if (r !== undefined && !changesStay(mine.changes.handle, r.branches)) toggleChanges(mine.changes.handle);
    else void readChanges(mine.changes.handle);
  }
  renderTabs();
  clearTimeout(branchTimer);
  if (mine.branchesOwed) return void readBranches(false);
  // A check that runs is read again until it has ended: its end is an event too, which a
  // connection that dropped meanwhile would not bring.
  if (typeof r?.checking === "string") {
    branchTimer = window.setTimeout(() => void readBranches(false), BRANCH_SETTLE_MS);
    return;
  }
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
  const recipe = h(
    "select",
    { name: "recipe", title: "Candidates: the lead has two or three workers try the task, each in its own worktree, runs one test command in every one, and merges a branch that passed. It costs about that many times more." },
    h("option", { value: "" }, "One attempt (default)"),
    h("option", { value: "candidates" }, "Candidates, chosen by a test"),
  );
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
              ...(recipe.value !== "" ? { recipe: recipe.value } : {}),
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
      h("label", {}, "Way of working", recipe),
      h("label", {}, "First message", text),
      h("div", { class: "row end" }, h("button", { type: "button", onclick: () => dlg.close() }, "Cancel"), h("button", { type: "submit", class: "primary", dataset: { e2e: "create-board" } }, "Create")),
    ),
  );
  dlg.showModal();
  cwd.focus();
}

// ------------------------------------------------------------ usage

/** The open Usage dialog; null while it is closed. Each opening starts from nothing. */
let usage: UsageState | null = null;
/** The last `board.usage` call, settled or not; it never rejects. */
let usageCall: Promise<void> = Promise.resolve();
const usageActions = { range: pickRange, refresh: (): void => void readUsage(), open: openUsageBoard, close: (): void => $<HTMLDialogElement>("#usage-dialog").close() };

function openUsage(): void {
  usage = { days: RANGE_DAYS, read: null, reading: false, error: null, older: false };
  void readUsage();
  $<HTMLDialogElement>("#usage-dialog").showModal();
}

/** However it was closed: an answer still on its way is dropped, and the keyboard is back on the button. */
function usageClosed(): void {
  // The event comes a moment after the close: a dialog opened again by then is left as it is.
  if ($<HTMLDialogElement>("#usage-dialog").open) return;
  usage = null;
  $("#usage").replaceChildren();
  $("#usage-open").focus();
}

function renderUsage(): void {
  if (usage !== null) put($("#usage"), usagePanel(usage, new Set(shownBoards().map((b) => b.id)), usageActions));
}

function pickRange(days: number | null): void {
  if (usage === null || usage.days === days) return;
  usage.days = days;
  renderUsage();
  void readUsage();
}

/**
 * Reads the report for the range picked, one read at a time and never on a timer: the daemon reads
 * every member's trace for it. A range picked during a read is read after it, and the answer for the
 * range before is dropped.
 */
async function readUsage(): Promise<void> {
  const mine = usage;
  if (mine === null || mine.reading) return;
  mine.reading = true;
  renderUsage();
  let days: number | null;
  do {
    // The read of a dialog that was closed meanwhile is still under way in the daemon: this one
    // waits for it, so closing and opening again never has two of them running.
    await usageCall;
    if (mine !== usage) return;
    days = mine.days;
    try {
      const call = daemon.call<{ usage: UsageReport }>("board.usage", usageParams(days, Date.now()));
      usageCall = call.then(() => undefined, () => undefined);
      const { usage: data } = await call;
      mine.older = false;
      mine.error = null;
      if (mine.days === days) mine.read = { data, read_ms: Date.now() };
    } catch (err) {
      mine.older = err instanceof RpcError && err.code === METHOD_NOT_FOUND;
      mine.error = mine.older ? null : `Reading the usage: ${oneLine(err instanceof Error ? err.message : String(err))}`;
    }
    $("#usage-open").hidden = mine.older;
    if (mine !== usage) return; // closed meanwhile
  } while (mine.days !== days);
  mine.reading = false;
  renderUsage();
}

/** A click on a board's row: that board, in place of the dialog. */
function openUsageBoard(board: number): void {
  usageActions.close();
  void openBoard(board);
}

// ------------------------------------------------------------ search

/**
 * The search box in the top bar: the text it asked the daemon for, the answer, and the result the
 * arrow keys are on. Per window and kept nowhere: the daemon searches its log at every question.
 */
interface Search {
  /** The text the results are for. */
  text: string;
  /** The posts found, the newest first; null until the daemon has answered for `text`. */
  results: SearchResult[] | null;
  /** How many posts have the text in all. */
  total: number;
  chosen: number | null;
  /** Every board the list shows, or only the open one. */
  scope: "all" | "board";
  open: boolean;
  /** Why the last read failed. */
  failed: string | null;
}

const search: Search = { text: "", results: null, total: 0, chosen: null, scope: "all", open: false, failed: null };
/** Counts the questions: an answer to an earlier one than the latest is dropped. */
let searchAsked = 0;
let searchTimer: number | undefined;

function onSearchInput(): void {
  const text = searchText($<HTMLInputElement>("#search-text").value);
  if (text === search.text) return;
  clearTimeout(searchTimer);
  searchAsked += 1; // an answer on its way is for another text
  Object.assign(search, { text, results: null, total: 0, chosen: null, failed: null, open: text !== "" });
  renderSearch();
  // Not at every key: the daemon reads the posts of every board for each question.
  if (text !== "") searchTimer = window.setTimeout(() => void readSearch(), SEARCH_WAIT_MS);
}

/**
 * Back in the field with a text in it: the text is asked again, not the old answer shown. The open
 * board, the archived boards in the list and the posts may all have changed since.
 */
function onSearchFocus(): void {
  if (search.text === "" || search.open) return;
  clearTimeout(searchTimer);
  Object.assign(search, { open: true, results: null, total: 0, chosen: null, failed: null });
  renderSearch();
  void readSearch();
}

async function readSearch(): Promise<void> {
  const asked = ++searchAsked;
  const board = search.scope === "board" ? state.boardId : null;
  try {
    // Archived boards are searched when the list shows them. One board is searched whatever it is.
    const r = await daemon.call<{ results: SearchResult[]; total: number }>("board.search", { text: search.text, limit: SEARCH_SHOWN, all: state.showArchived, ...(board !== null ? { board } : {}) });
    if (asked !== searchAsked) return;
    Object.assign(search, { results: r.results, total: r.total, failed: null });
  } catch (err) {
    if (asked !== searchAsked) return;
    Object.assign(search, { results: [], total: 0, failed: err instanceof Error ? err.message : String(err) });
  }
  search.chosen = null;
  renderSearch();
}

/** Every board, or only the open one: the same text is asked again. */
function switchScope(): void {
  search.scope = search.scope === "all" ? "board" : "all";
  if (search.text !== "") {
    clearTimeout(searchTimer);
    Object.assign(search, { results: null, total: 0, chosen: null, failed: null });
    void readSearch();
  }
  renderSearch();
}

function closeSearch(): void {
  if (!search.open) return;
  search.open = false;
  renderSearch();
}

function renderSearch(): void {
  const box = $("#search-results");
  box.hidden = !search.open;
  if (!search.open) return void box.replaceChildren();
  const note = search.failed !== null ? `The search failed: ${search.failed}` : search.results === null ? "Searching…" : foundNote(search.results.length, search.total);
  const scope =
    state.boardId === null
      ? null
      : h("button", { type: "button", class: "as-link small", title: "Search every board, or only the open one", dataset: { e2e: "search-scope" }, onclick: switchScope }, search.scope === "all" ? "in every board" : "in this board");
  box.replaceChildren(
    h("div", { class: "search-note muted small" }, h("span", { dataset: { e2e: "search-note" } }, note), scope),
    ...(search.results ?? []).map((r, i) =>
      h(
        "button",
        // `at`: the result the arrow keys are on (`chosen` is the folder picker's class).
        { type: "button", class: `search-item ${i === search.chosen ? "at" : ""}`, dataset: { e2e: "search-item" }, onclick: () => void openFound(r) },
        h(
          "div",
          { class: "search-where" },
          h("span", { class: "board-name" }, r.board_title ?? `b${r.board}`),
          h("span", { class: "muted" }, foundWhere(r)),
          r.superseded_by !== null ? h("span", { class: "badge", title: `A later post, #${r.superseded_by}, replaced it` }, "superseded") : null,
        ),
        h("div", { class: "search-snippet" }, ...highlight(r.snippet, search.text).map((p) => (p.hit ? h("mark", {}, p.text) : p.text))),
      ),
    ),
  );
  box.querySelector(".search-item.at")?.scrollIntoView({ block: "nearest" });
}

function onSearchKey(e: KeyboardEvent): void {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    if (search.text !== "") search.open = true;
    search.chosen = moveChoice(search.chosen, search.results?.length ?? 0, e.key);
    renderSearch();
  } else if (e.key === "Enter") {
    e.preventDefault();
    const r = search.results?.[search.chosen ?? 0];
    if (r !== undefined) void openFound(r);
    else if (search.results === null && search.text !== "") {
      // Enter before the wait is over: asked at once.
      clearTimeout(searchTimer);
      void readSearch();
    }
  } else if (e.key === "Escape") {
    // The first closes the results, the second leaves the field. Not the board selection's Escape,
    // and not the browser's own, which empties a search field.
    e.stopPropagation();
    e.preventDefault();
    if (search.open) closeSearch();
    else $("#search-text").blur();
  }
}

/** Opens a found post: its board and thread, with the post in view and marked for a moment. */
async function openFound(r: SearchResult): Promise<void> {
  closeSearch();
  $("#search-text").blur();
  // `state.data` is the board that is loaded: `state.boardId` changes before a board's read has answered.
  if (state.boardId !== r.board || state.data?.board.id !== r.board) await openBoard(r.board);
  if (state.boardId !== r.board || state.data?.board.id !== r.board) return; // it could not be opened, and the toast said why
  const thread = state.data.threads.find((t) => t.id === r.thread);
  if (thread !== undefined && (thread.slug !== state.thread || state.pins)) selectThread(thread.slug);
  // The app loads a board's newest 500 posts. An older one is shown by itself: the search has its text.
  if ($("#feed").querySelector(`[data-seq="${r.seq}"]`) === null) return showFoundPost(r);
  revealPost(r.seq);
}

/** A found post that the feed has not loaded, in a dialog: who wrote it, where and when, and its whole text. */
function showFoundPost(r: SearchResult): void {
  const dlg = $<HTMLDialogElement>("#found-post");
  dlg.replaceChildren(
    h(
      "form",
      { method: "dialog", class: "dialog" },
      h("h2", {}, `#${r.seq} · ${r.board_title ?? `b${r.board}`}`),
      h("div", { class: "muted small" }, `${foundWhere(r)} · older than the posts the feed has loaded`),
      h("div", { class: "body found-body", dataset: { e2e: "found-body" } }, ...highlight(r.body, search.text).map((p) => (p.hit ? h("mark", {}, p.text) : p.text))),
      h("div", { class: "dialog-row" }, h("button", { type: "submit", class: "primary" }, "Close")),
    ),
  );
  dlg.showModal();
}

/** "/" (when the human is not typing somewhere) and Ctrl+K go to the search box; a press outside it closes its results. */
function searchKeys(): void {
  document.addEventListener("keydown", (e) => {
    const dialog = document.querySelector("dialog[open]") !== null;
    const slash = e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey && slashSearches(e.target as HTMLElement | null, dialog);
    const ctrlK = ctrlKSearches(e, dialog);
    if (!slash && !ctrlK) return;
    e.preventDefault();
    const field = $<HTMLInputElement>("#search-text");
    field.focus();
    field.select();
  });
  document.addEventListener("mousedown", (e) => {
    if (search.open && !$("#search").contains(e.target as Node)) closeSearch();
  });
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
  searchKeys();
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
  // From the start, and not from the first board that opens: with no board, or with one that
  // cannot be read, the list of boards and what waits for the human are still kept up to date.
  window.setInterval(() => void refresh(), 2000);
  if (state.boards[0] !== undefined && !conn.e2e) await openBoard(state.boards[0].id);
  else renderFeed();
  if (conn.e2e) {
    const { runSelfTest } = await import("./e2e.ts");
    await runSelfTest({ daemon, conn, state: () => ({ boardId: state.boardId, link: state.link }) });
  }
}

void start();
