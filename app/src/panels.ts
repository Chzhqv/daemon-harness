/**
 * The right column's tab bar and its Cost, Jobs and Branches tabs. Each function takes what the daemon
 * returned, and callbacks, and returns elements. Every word and number comes from `view.ts`.
 */
import type { BoardInfo, BoardLedger, BranchChanges, BranchView, JobLog, JobView } from "./api.ts";
import { h, type Child } from "./dom.ts";
import { branchesTotal, branchRows, budgetLine, changesView, costRows, costTotal, earlier, jobRows, logView, runRows, tabLabel, TABS, UNCOMMITTED_MARK, type BranchRow, type CostRow, type FileRow, type JobRow, type RunRow, type Tab, type Tone } from "./view.ts";

/** What `board.cost` returned, and when. */
export interface LedgerRead {
  data: BoardLedger;
  read_ms: number;
}

/** What `job.list` returned, and when. */
export interface JobsRead {
  data: readonly JobView[];
  read_ms: number;
}

/** The log open under a job. `data` is null until `job.read` has answered. `running`: the job ran when it was asked. */
export interface OpenLog {
  job: number;
  running: boolean;
  data: JobLog | null;
}

/** The job whose Stop button asks "Sure?", and the jobs a `job.stop` is on its way for. */
export interface Stops {
  sure: number | null;
  stopping: ReadonlySet<number>;
}

export interface JobActions {
  /** A click on a job: opens its log, or closes it. */
  log: (job: number) => void;
  stop: (job: number) => void;
  refreshLog: (job: number) => void;
}

/** The tabs. `open` is the one shown. */
export function tabBar(open: Tab, runningJobs: number, onOpen: (tab: Tab) => void): HTMLElement[] {
  return TABS.map((tab) => h("button", { class: `tab ${tab === open ? "active" : ""}`, role: "tab", "aria-selected": String(tab === open), dataset: { tab }, onclick: () => onOpen(tab) }, tabLabel(tab, runningJobs)));
}

/** A thin bar filled to `percent`. */
function bar(percent: number, title: string, tone: Tone = "plain"): HTMLElement {
  const fill = h("div", { class: "bar-fill" });
  fill.style.width = `${percent}%`;
  return h("div", { class: `bar tone-${tone}`, title }, fill);
}

// ------------------------------------------------------------ cost

/**
 * The Cost tab: the board's total with its budget, one card a member that has run, then the runs.
 * `ledger` is null before the first answer. `reading`: a read is on its way.
 */
export function costPanel(ledger: LedgerRead | null, board: Pick<BoardInfo, "id" | "budget">, reading: boolean, on: { refresh: () => void }): HTMLElement[] {
  const refresh = h("button", { class: "small", disabled: reading, dataset: { e2e: "cost-refresh" }, onclick: on.refresh }, reading ? "Reading…" : "Refresh");
  const b = budgetLine(board);
  const budget = b === null ? null : h("div", { class: "budget", dataset: { e2e: "cost-budget" } }, bar(b.share, b.spent, b.held ? "bad" : "plain"), h("div", { class: "small" }, b.spent), h("div", { class: "muted small" }, b.note));
  const total = (...lines: Child[]): HTMLElement => h("div", { class: "member cost-total", dataset: { e2e: "cost-total" } }, ...lines, budget);
  if (ledger === null || ledger.data.runs.length === 0) {
    const say = ledger !== null ? "No run yet." : reading ? "Reading the board's runs…" : "The cost was not read.";
    return [total(h("div", { class: "cost-head" }, h("span", { class: "muted" }, say), refresh))];
  }
  const t = costTotal(ledger.data);
  const runs = runRows(ledger.data, ledger.read_ms);
  const left = earlier(runs.earlier, "run");
  return [
    total(h("div", { class: "cost-head" }, h("span", { class: "cost-sum" }, t.cost), refresh), h("div", { class: "muted small" }, t.line), t.odd !== null ? h("div", { class: "small tone-warn" }, t.odd) : null),
    ...costRows(ledger.data).map(memberCard),
    h("div", { class: "section-head" }, h("span", {}, "Runs")),
    h("div", { class: "runs", dataset: { e2e: "runs" } }, ...runs.rows.map(runLine)),
    ...(left !== null ? [h("p", { class: "muted small more" }, left)] : []),
  ];
}

function fact(label: string, value: string, title?: string): HTMLElement {
  return h("div", { class: "fact", ...(title !== undefined ? { title } : {}) }, h("span", { class: "muted" }, label), h("span", { class: "num" }, value));
}

/** One member that has run: its numbers in two columns, and its share of the board's cost as a thin bar. */
function memberCard(m: CostRow): HTMLElement {
  return h(
    "div",
    { class: "member cost-member", dataset: { cost: m.handle } },
    h("div", { class: "cost-head" }, h("span", { class: "author" }, `@${m.handle}`), h("span", { class: "cost-sum" }, m.cost)),
    h("div", { class: "muted small" }, m.model),
    h("div", { class: "facts small" }, fact("runs", m.runs), fact("model calls", m.calls), fact("tokens read", m.read, m.readParts), fact("written", m.written, "tokens the model wrote"), fact("time", m.time)),
    bar(m.share, m.shareText),
  );
}

/** One run in two lines: who, and how it ended; then when it started, with its cost and its time in two columns. */
function runLine(r: RunRow): HTMLElement {
  return h(
    "div",
    { class: "run", dataset: { run: `${r.handle}:${r.run}` } },
    h("span", { class: "run-who" }, h("span", { class: "author" }, `@${r.handle}`), h("span", { class: "muted" }, ` run ${r.run}`)),
    h("span", { class: `badge tone-${r.tone} run-end`, ...(r.error !== null ? { title: r.error } : {}) }, r.outcome),
    h("span", { class: "muted" }, r.started),
    h("span", { class: "num" }, r.cost),
    h("span", { class: "num" }, r.time),
  );
}

// ------------------------------------------------------------ jobs

/** The Jobs tab: one card a job, and the open job's log under its card. `jobs` is null before the first answer. */
export function jobsPanel(jobs: JobsRead | null, log: OpenLog | null, stops: Stops, on: JobActions): HTMLElement[] {
  if (jobs === null) return [h("p", { class: "empty" }, "Reading the board's jobs…")];
  if (jobs.data.length === 0) return [h("p", { class: "empty" }, "No job yet.")];
  const { rows, earlier: cut } = jobRows(jobs.data, jobs.read_ms);
  const left = earlier(cut, "job");
  return [
    ...rows.flatMap((j) => (log?.job === j.id ? [jobCard(j, true, stops, on), logBlock(j, log, on)] : [jobCard(j, false, stops, on)])),
    ...(left !== null ? [h("p", { class: "muted small more" }, left)] : []),
  ];
}

function jobCard(j: JobRow, open: boolean, stops: Stops, on: JobActions): HTMLElement {
  const stopping = stops.stopping.has(j.id);
  return h(
    "div",
    { class: `member job ${open ? "open" : ""}`, dataset: { job: String(j.id) }, title: open ? "Click to close its log" : "Click to show the end of its log", onclick: () => on.log(j.id) },
    h(
      "div",
      { class: "member-head" },
      h("span", { class: "author" }, `j${j.id}`),
      h("span", { class: "muted job-owner" }, `@${j.owner}`),
      // Two clicks to stop, like Retire. The click does not open the log as well.
      j.running
        ? h("button", { class: "small danger", disabled: stopping, title: "Stops the command and everything it started", dataset: { stop: String(j.id) }, onclick: (e: Event) => (e.stopPropagation(), on.stop(j.id)) }, stopping ? "Stopping…" : stops.sure === j.id ? "Sure?" : "Stop")
        : null,
    ),
    h("div", { class: "job-cmd", title: j.full }, j.command),
    h("div", { class: `small tone-${j.tone}`, ...(j.why !== null ? { title: j.why } : {}) }, j.state),
  );
}

/** The end of a job's log: a scrolling block of fixed-width text. Refresh is there while the job runs. */
function logBlock(j: JobRow, log: OpenLog, on: JobActions): HTMLElement {
  const v = log.data === null ? null : logView(log.data, log.running);
  const note = v === null ? "Reading its log…" : v.note;
  const refresh = j.running ? h("button", { class: "small", dataset: { e2e: "job-log-refresh" }, onclick: () => on.refreshLog(j.id) }, "Refresh") : null;
  return h(
    "div",
    { class: "job-log", dataset: { e2e: "job-log", log: String(j.id) }, ...(v !== null ? { title: v.hover } : {}) },
    note !== null || refresh !== null ? h("div", { class: "job-log-head muted small" }, h("span", {}, note ?? ""), refresh) : null,
    v !== null && v.text !== "" ? h("pre", { class: "job-log-text", dataset: { keep: `log-${j.id}` } }, v.text) : null,
  );
}

// ------------------------------------------------------------ branches

/** What `board.branches` returned. */
export interface BranchesRead {
  data: readonly BranchView[];
}

/** The list of changes open in a member's card. `data` and `error` are null until `board.changes` has answered. */
export interface OpenChanges {
  handle: string;
  data: BranchChanges | null;
  /** Why the last read failed. */
  error: string | null;
}

export interface BranchActions {
  /** A click on Changes: opens the member's list, or closes it. */
  changes: (handle: string) => void;
  refresh: () => void;
  /** Puts a merge command on the clipboard. */
  copy: (command: string) => void;
}

/**
 * The Branches tab: the members' worktrees and branches that are still there, those with work to
 * merge or commit first. `read` is null before the first answer. `reading`: a read is on its way.
 * `open`: the card whose changes are listed. `canList`: false for a daemon without `board.changes`.
 */
export function branchesPanel(read: BranchesRead | null, reading: boolean, open: OpenChanges | null, canList: boolean, on: BranchActions): HTMLElement[] {
  const refresh = h("button", { class: "small", disabled: reading, dataset: { e2e: "branches-refresh" }, onclick: on.refresh }, reading ? "Reading…" : "Refresh");
  const head = (say: string): HTMLElement => h("div", { class: "member branches-total", dataset: { e2e: "branches-total" } }, h("div", { class: "cost-head" }, h("span", { class: "muted small" }, say), refresh));
  if (read === null) return [head(reading ? "Reading the members' branches…" : "The branches were not read.")];
  if (read.data.length === 0) return [head("No member's worktree or branch is left.")];
  return [head(branchesTotal(read.data)), ...branchRows(read.data).map((b) => branchCard(b, open?.handle === b.handle ? open : null, canList && b.changes, on))];
}

function branchCard(b: BranchRow, open: OpenChanges | null, canList: boolean, on: BranchActions): HTMLElement {
  const work = h("div", { class: `small tone-${b.tone}` }, b.uncommitted !== null ? `${b.commits} · ${b.uncommitted}` : b.commits);
  return h(
    "div",
    { class: "member branch", dataset: { branch: b.handle } },
    h("div", { class: "member-head" }, h("span", { class: "author" }, `@${b.handle}`), b.retired ? h("span", { class: "badge" }, "retired") : null, b.disk !== null ? h("span", { class: "muted small branch-disk" }, b.disk) : null),
    h("div", { class: "job-cmd", title: `${b.branch} in ${b.repoPath}` }, b.branch, h("span", { class: "muted" }, ` in ${b.repo}`)),
    canList
      ? h(
          "div",
          { class: "branch-work" },
          work,
          h("button", { class: "small", title: open !== null ? "Closes the list" : "Lists the commits and files", "aria-expanded": String(open !== null), dataset: { changes: b.handle }, onclick: (e: Event) => on.changes((e.currentTarget as HTMLElement).dataset["changes"] ?? "") }, "Changes"),
        )
      : work,
    canList && open !== null ? changesBlock(open) : null,
    // Cut at its start when it is too long (the style sheet): the end of a path says which worktree it is.
    b.path !== null ? h("div", { class: "muted branch-path", title: b.path }, h("bdi", {}, b.path)) : null,
    // The command is in the button's HTML: a button that a refresh keeps then copies what it shows.
    b.merge !== null
      ? h(
          "div",
          { class: "branch-merge" },
          h("code", { title: b.merge }, b.merge),
          h("button", { class: "small", title: "Copies the command. Run it in a shell to merge the branch.", dataset: { e2e: "branch-copy", copy: b.merge }, onclick: (e: Event) => on.copy((e.currentTarget as HTMLElement).dataset["copy"] ?? "") }, "Copy"),
        )
      : null,
    b.note !== null ? h("div", { class: "muted small" }, b.note) : null,
  );
}

/** What a branch changed, inside its card: the commits, then the files, in a block that scrolls. */
function changesBlock(open: OpenChanges): HTMLElement {
  const box = (...inside: Child[]): HTMLElement => h("div", { class: "branch-changes small", dataset: { e2e: "branch-changes" } }, ...inside);
  if (open.error !== null) return box(h("div", { class: "tone-bad change-error" }, open.error));
  if (open.data === null) return box(h("div", { class: "muted" }, "Reading its changes…"));
  const v = changesView(open.data);
  const more = (text: string | null): Child => (text !== null ? h("div", { class: "muted" }, text) : null);
  return box(
    h("div", { class: "muted" }, h("span", {}, v.total), v.uncommitted !== null ? h("span", {}, " · ", h("span", { class: "tone-warn" }, UNCOMMITTED_MARK), ` ${v.uncommitted}`) : null),
    v.elsewhere !== null ? h("div", { class: "tone-warn change-error", dataset: { e2e: "changes-elsewhere" } }, v.elsewhere) : null,
    v.commits.length + v.files.length > 0
      ? h(
          "div",
          { class: "change-list", dataset: { keep: `changes-${open.handle}` } },
          ...v.commits.map((c) => h("div", { class: "change", dataset: { commit: c.sha } }, h("span", { class: "change-subject", title: c.subject }, c.subject), h("code", { class: "muted" }, c.sha))),
          more(v.moreCommits),
          ...v.files.map(fileLine),
          more(v.moreFiles),
        )
      : null,
  );
}

function fileLine(f: FileRow): HTMLElement {
  return h(
    "div",
    { class: "change", title: f.hover, dataset: { file: f.path } },
    h("code", { class: `tone-${f.tone}` }, f.letter),
    h("div", { class: "branch-path" }, h("bdi", {}, f.path)),
    h("span", { class: "num muted" }, f.lines),
    f.uncommitted ? h("span", { class: "tone-warn" }, UNCOMMITTED_MARK) : null,
  );
}

// ------------------------------------------------------------ putting a tab into the column

/**
 * Makes `box` hold `next`, changing as little as it can: a child that reads the same as the one in
 * its place stays, and one that differs only inside is brought up to date inside. So the 2 s
 * refresh does not take away a hover text, a block's scroll position, or a button between the
 * press and the release of a click. A child that stays keeps the listeners it was built with: a
 * listener may depend only on what its element's HTML shows (a job's number, a tab's name).
 *
 * A scrolling block marked `data-keep` that had to be built again, because the rows above it
 * moved, is put back where it was scrolled to.
 */
export function put(box: HTMLElement, next: readonly HTMLElement[]): void {
  const kept = new Map<string, number>();
  for (const el of box.querySelectorAll<HTMLElement>("[data-keep]")) kept.set(el.dataset["keep"] ?? "", el.scrollTop);
  morph(box, next);
  for (const el of box.querySelectorAll<HTMLElement>("[data-keep]")) {
    const top = kept.get(el.dataset["keep"] ?? "");
    if (top !== undefined && el.scrollTop !== top) el.scrollTop = top;
  }
}

function morph(box: Element, next: readonly Element[]): void {
  const old = [...box.children];
  next.forEach((el, i) => {
    const was = old[i];
    if (was === undefined) box.append(el);
    else if (was.outerHTML === el.outerHTML) return;
    else if (shell(was) === shell(el) && onlyElements(was) && onlyElements(el)) morph(was, [...el.children]);
    else was.replaceWith(el);
  });
  for (const gone of old.slice(next.length)) gone.remove();
}

/** An element's own tag and attributes, without what is inside it. */
function shell(el: Element): string {
  return (el.cloneNode(false) as Element).outerHTML;
}

/** True for an element with no text of its own: only then can its children be compared one by one. */
function onlyElements(el: Element): boolean {
  return el.childNodes.length === el.children.length;
}
