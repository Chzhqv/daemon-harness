/**
 * The right column's tab bar and its Cost, Jobs and Branches tabs, and the Usage dialog. Each function
 * takes what the daemon returned, and callbacks, and returns elements. Every word and number comes from
 * `view.ts`, and for the Usage dialog from `usage.ts`.
 */
import type { BoardInfo, BoardLedger, BranchChanges, BranchView, FileDiff, JobLog, JobView, UsageReport } from "./api.ts";
import { h, type Child } from "./dom.ts";
import { OLDER_DAEMON, RANGES, usageView, type CellTable, type DaysView, type UsageRow, type UsageTable } from "./usage.ts";
import { branchesTotal, branchRows, budgetLine, changesView, CONFLICT_MARK, costRows, costTotal, diffView, earlier, jobRows, logView, runRows, tabLabel, TABS, UNCOMMITTED_MARK, type BranchRow, type CostRow, type FileRow, type JobRow, type RunRow, type Tab, type Tone } from "./view.ts";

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
  /** The command of a check of the branches that runs now; null: none. Undefined: the daemon does not say, so it knows no check. */
  checking?: string | null;
}

/** The list of changes open in a member's card. `data` and `error` are null until `board.changes` has answered. */
export interface OpenChanges {
  handle: string;
  data: BranchChanges | null;
  /** Why the last read failed. */
  error: string | null;
  /** The file of the list whose diff is open under its row. */
  diff: OpenDiff | null;
}

/** `data` and `error` are null until `board.diff` has answered. */
export interface OpenDiff {
  path: string;
  data: FileDiff | null;
  error: string | null;
}

/** What the daemon answers: false for `board.changes` or `board.diff` once it said that it does not know the method. */
export interface Lists {
  changes: boolean;
  diff: boolean;
  /** `board.merge`. Left out: as if true. */
  merge?: boolean;
}

/** The Merge button's state: the member whose button asks "are you sure?", and the one whose merge is on its way. */
export interface Merging {
  sure: string | null;
  busy: string | null;
}

export interface BranchActions {
  /** A click on Changes: opens the member's list, or closes it. */
  changes: (handle: string) => void;
  /** A click on a file of the open list: opens its diff, or closes it. */
  diff: (path: string) => void;
  /** Starts a question to the member about a file in the composer. */
  ask: (handle: string, path: string) => void;
  refresh: () => void;
  /** Puts a merge command on the clipboard. */
  copy: (command: string) => void;
  /** Starts a check of the branches with this command. */
  check?: (command: string) => void;
  /** A click on Merge: the first asks, the second has the daemon merge that member's branch. */
  merge?: (handle: string) => void;
}

/**
 * The Branches tab: the members' worktrees and branches that are still there, those with work to
 * merge or commit first. `read` is null before the first answer. `reading`: a read is on its way.
 * `open`: the card whose changes are listed. `can`: what an older daemon does not know is not offered.
 */
export function branchesPanel(read: BranchesRead | null, reading: boolean, open: OpenChanges | null, can: Lists, on: BranchActions, merging: Merging = { sure: null, busy: null }): HTMLElement[] {
  const refresh = h("button", { class: "small", disabled: reading, dataset: { e2e: "branches-refresh" }, onclick: on.refresh }, reading ? "Reading…" : "Refresh");
  const head = (say: string): HTMLElement => h("div", { class: "member branches-total", dataset: { e2e: "branches-total" } }, h("div", { class: "cost-head" }, h("span", { class: "muted small" }, say), refresh));
  if (read === null) return [head(reading ? "Reading the members' branches…" : "The branches were not read.")];
  if (read.data.length === 0) return [head("No member's worktree or branch is left.")];
  // A check runs in worktrees: with none left, or a daemon that knows no check, there is nothing to offer.
  const checkable = read.checking !== undefined && on.check !== undefined && read.data.some((b) => b.path !== null);
  return [head(branchesTotal(read.data)), ...(checkable ? [checkBar(read.checking ?? null, on.check!)] : []), ...branchRows(read.data).map((b) => branchCard(b, open?.handle === b.handle ? open : null, can, on, merging))];
}

/**
 * The check of the branches: one command, run in every member's worktree. While one runs, its
 * command is shown in place of the field. The field keeps what was typed across a redraw: `put`
 * keeps an element that stays, and the button reads the field that is beside it.
 */
function checkBar(running: string | null, check: (command: string) => void): HTMLElement {
  if (running !== null) {
    return h("div", { class: "member branch-test", dataset: { e2e: "branch-test" } }, h("div", { class: "muted small" }, "Checking every worktree, two at a time:"), h("div", { class: "job-cmd", title: running }, running));
  }
  const start = (from: HTMLElement): void => {
    const field = from.parentElement?.querySelectorAll<HTMLInputElement>("[data-field]")[0];
    const command = field?.value.trim() ?? "";
    if (command !== "") check(command);
  };
  return h(
    "div",
    { class: "member branch-test", dataset: { e2e: "branch-test" } },
    h(
      "div",
      { class: "branch-merge" },
      h("input", {
        placeholder: "A test command, such as npm test",
        title: "Runs in every member's worktree. A branch passed when the command exits 0.",
        "aria-label": "The command that checks the branches",
        dataset: { field: "check", e2e: "branch-test-command" },
        onkeydown: (e: Event) => {
          if ((e as KeyboardEvent).key === "Enter") start(e.currentTarget as HTMLElement);
        },
      }),
      h("button", { class: "small", title: "Runs the command in every member's worktree and marks the branches that passed", dataset: { e2e: "branch-test-run" }, onclick: (e: Event) => start(e.currentTarget as HTMLElement) }, "Check"),
    ),
  );
}

function branchCard(b: BranchRow, open: OpenChanges | null, can: Lists, on: BranchActions, merging: Merging): HTMLElement {
  const canList = can.changes && b.changes;
  // Only a merge the daemon tried and found clean: one that would conflict is the human's to do by hand.
  const canMerge = b.mergesCleanly && can.merge !== false && on.merge !== undefined;
  const busy = merging.busy === b.handle;
  const sure = merging.sure === b.handle;
  const mergeButton = canMerge
    ? h(
        "button",
        {
          class: sure ? "small danger" : "small",
          disabled: merging.busy !== null,
          title: `Has the daemon run the command: it merges ${b.branch} into ${b.target} in ${b.repoPath}. A second click confirms.`,
          dataset: { e2e: "branch-merge", merge: b.handle },
          onclick: (e: Event) => on.merge?.((e.currentTarget as HTMLElement).dataset["merge"] ?? ""),
        },
        busy ? "Merging…" : sure ? `Merge into ${b.target}?` : "Merge",
      )
    : null;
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
    b.check !== null ? h("div", { class: `small tone-${b.check.tone}`, dataset: { e2e: "branch-check" }, ...(b.check.hover !== null ? { title: b.check.hover } : {}) }, b.check.text) : null,
    b.tested !== null ? h("div", { class: `small tone-${b.tested.tone}`, dataset: { e2e: "branch-tested" }, ...(b.tested.hover !== null ? { title: b.tested.hover } : {}) }, b.tested.text) : null,
    canList && open !== null ? changesBlock(open, b, can.diff, on) : null,
    // Cut at its start when it is too long (the style sheet): the end of a path says which worktree it is.
    b.path !== null ? h("div", { class: "muted branch-path", title: b.path }, h("bdi", {}, b.path)) : null,
    // The command is in the button's HTML: a button that a refresh keeps then copies what it shows.
    b.merge !== null
      ? h(
          "div",
          { class: "branch-merge" },
          h("code", { title: b.merge }, b.merge),
          h("button", { class: "small", title: "Copies the command. Run it in a shell to merge the branch.", dataset: { e2e: "branch-copy", copy: b.merge }, onclick: (e: Event) => on.copy((e.currentTarget as HTMLElement).dataset["copy"] ?? "") }, "Copy"),
          mergeButton,
        )
      : null,
    b.note !== null ? h("div", { class: "muted small" }, b.note) : null,
  );
}

/** What a branch changed, inside its card: the commits, then the files, in a block that scrolls. */
function changesBlock(open: OpenChanges, { retired, conflicts }: BranchRow, canDiff: boolean, on: BranchActions): HTMLElement {
  const box = (...inside: Child[]): HTMLElement => h("div", { class: "branch-changes small", dataset: { e2e: "branch-changes" } }, ...inside);
  if (open.error !== null) return box(h("div", { class: "tone-bad change-error" }, open.error));
  if (open.data === null) return box(h("div", { class: "muted" }, "Reading its changes…"));
  const v = changesView(open.data, conflicts);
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
          ...v.files.map((f) => (canDiff ? fileButton(f, open.diff?.path === f.file ? open.diff : null, retired ? null : open.handle, on) : h("div", { class: "change", title: f.hover, dataset: { file: f.file } }, ...fileLine(f)))),
          more(v.moreFiles),
        )
      : null,
  );
}

/** What a changed file's row shows. */
function fileLine(f: FileRow): Child[] {
  return [
    h("code", { class: `tone-${f.tone}` }, f.letter),
    h("span", { class: "branch-path" }, h("bdi", {}, f.path)),
    h("span", { class: "num muted" }, f.lines),
    f.conflict !== null ? h("span", { class: "tone-warn", title: f.conflict }, CONFLICT_MARK) : null,
    f.uncommitted ? h("span", { class: "tone-warn" }, UNCOMMITTED_MARK) : null,
  ];
}

/**
 * A changed file's row as a button, with its diff under it when that is open. The two are in one
 * element, so an open diff does not move the rows after it to other places (`put`). `ask`: the
 * member who can be asked about the file; null for a retired one.
 */
function fileButton(f: FileRow, open: OpenDiff | null, ask: string | null, on: BranchActions): HTMLElement {
  return h(
    "div",
    {},
    h("button", { class: "change", title: f.hover, "aria-expanded": String(open !== null), dataset: { file: f.file }, onclick: (e: Event) => on.diff((e.currentTarget as HTMLElement).dataset["file"] ?? "") }, ...fileLine(f)),
    open !== null ? diffBlock(open, ask, on) : null,
  );
}

/** One file's diff: its hunks in a box that scrolls both ways, and the button that asks the member about it. */
function diffBlock(open: OpenDiff, ask: string | null, on: BranchActions): HTMLElement {
  const v = open.data === null ? null : diffView(open.data);
  const note = v !== null ? v.note : open.error === null ? "Reading its diff…" : null;
  return h(
    "div",
    { class: "change-diff", dataset: { e2e: "change-diff" } },
    open.error !== null ? h("div", { class: "tone-bad change-error" }, open.error) : null,
    v !== null && v.rows.length > 0 ? h("div", { class: "diff-text", dataset: { keep: `diff-${open.path}` } }, h("div", { class: "diff-rows" }, ...v.rows.map((r) => h("div", { class: `diff-row diff-${r.kind}` }, r.text)))) : null,
    note !== null ? h("div", { class: "muted" }, note) : null,
    ask !== null
      ? h("button", { class: "small", title: "Starts a question about this file in the composer. It sends nothing.", dataset: { ask, about: open.path }, onclick: (e: Event) => {
          const { ask: handle, about } = (e.currentTarget as HTMLElement).dataset;
          on.ask(handle ?? "", about ?? "");
        } }, `Ask @${ask}`)
      : null,
  );
}

// ------------------------------------------------------------ the Usage dialog

/** What `board.usage` returned, and when. */
export interface UsageRead {
  data: UsageReport;
  read_ms: number;
}

/** An open Usage dialog. */
export interface UsageState {
  /** The range picked, as `RANGES` has it. */
  days: number | null;
  /** The last answer; null before the first. It stays while another is read. */
  read: UsageRead | null;
  reading: boolean;
  /** Why the last read failed, on one line. */
  error: string | null;
  /** The daemon does not know `board.usage`. */
  older: boolean;
}

export interface UsageActions {
  range: (days: number | null) => void;
  refresh: () => void;
  open: (board: number) => void;
  close: () => void;
}

/**
 * The Usage dialog: the ranges, then the report in a block that scrolls. `opens`: the boards the board
 * list shows, whose rows open them. The four parts are always there, so that `put` keeps the block.
 */
export function usagePanel(s: UsageState, opens: ReadonlySet<number>, on: UsageActions): HTMLElement[] {
  const v = s.older ? OLDER_DAEMON : s.read === null ? null : usageView(s.read.data, s.read.read_ms, opens);
  return [
    h(
      "div",
      { class: "usage-head" },
      h("h2", {}, "Usage"),
      h(
        "div",
        { class: "chips", role: "group", "aria-label": "Range" },
        ...RANGES.map((r) =>
          h("button", { type: "button", class: `chip ${r.days === s.days ? "on" : ""}`, "aria-pressed": String(r.days === s.days), dataset: { range: String(r.days) }, onclick: (e: Event) => {
            const days = (e.currentTarget as HTMLElement).dataset["range"];
            on.range(days === "null" ? null : Number(days));
          } }, r.label),
        ),
      ),
      h("span", { class: "muted small usage-reading", role: "status", dataset: { e2e: "usage-reading" } }, s.reading ? "Reading…" : ""),
      // Not disabled during a read: a disabled button would lose the keyboard's focus.
      h("button", { type: "button", class: "small", dataset: { e2e: "usage-refresh" }, onclick: on.refresh }, "Refresh"),
    ),
    h("div", { role: "alert", dataset: { e2e: "usage-error" } }, s.error !== null ? h("p", { class: "error" }, s.error) : null),
    h(
      "div",
      { class: "usage-body", dataset: { e2e: "usage-body" } },
      ...(v === null
        ? []
        : typeof v === "string"
          ? [h("p", { class: "empty" }, v)]
          : [
              h("div", { dataset: { e2e: "usage-total" } }, h("div", { class: "muted small" }, v.span), h("div", {}, h("span", { class: "cost-sum" }, v.cost), h("span", { class: "muted" }, ` · ${v.line}`))),
              daysBlock(v.days),
              h("div", { class: "usage-tables" }, ...v.tables.map((t) => usageTable(t, on))),
              cellTable(v.causes),
              cellTable(v.idle),
            ]),
    ),
    h("div", { class: "dialog-row" }, h("button", { type: "button", class: "primary", dataset: { e2e: "usage-close" }, onclick: on.close }, "Close")),
  ];
}

/** One bar a day, oldest left. A day's slot is there when its bar is not. */
function daysBlock(d: DaysView): HTMLElement {
  return h(
    "section",
    {},
    h("div", { class: "section-head" }, h("span", {}, d.heading)),
    h(
      "div",
      { class: "usage-days" },
      h(
        "div",
        { class: "days", dataset: { e2e: "usage-days" } },
        ...d.bars.map((b) => {
          const fill = h("div", { class: "day-bar" });
          fill.style.height = `${b.height}%`;
          return h("div", { class: `day ${b.most ? "most" : ""}`, role: "img", title: b.text, "aria-label": b.text, dataset: { day: b.day } }, fill);
        }),
      ),
      h("div", { class: "days-axis muted small", dataset: { e2e: "usage-axis" } }, ...d.labels.map((l) => h("span", {}, l))),
    ),
    d.note !== null ? h("div", { class: "muted small" }, d.note) : null,
  );
}

function usageTable(t: UsageTable, on: UsageActions): HTMLElement {
  return h("section", {}, h("div", { class: "section-head" }, h("span", {}, t.heading)), ...t.rows.map((r) => usageRow(r, on)));
}

/** A row: a button when it opens a board, else plain. */
function usageRow(r: UsageRow, on: UsageActions): HTMLElement {
  const inside = [
    h("div", { class: "cost-head" }, h("span", { class: "usage-name" }, r.name), h("span", { class: "cost-sum" }, r.cost)),
    h("div", { class: "cost-head muted small" }, h("span", {}, r.line), h("span", { class: "num" }, r.shareText)),
    bar(r.share, r.shareText),
  ];
  if (r.board === null) return h("div", { class: "usage-row", title: r.hover }, ...inside);
  return h("button", { type: "button", class: "usage-row", title: r.hover, dataset: { open: String(r.board) }, onclick: (e: Event) => on.open(Number((e.currentTarget as HTMLElement).dataset["open"])) }, ...inside);
}

function cellTable(t: CellTable): HTMLElement {
  const row = (tag: "th" | "td", cells: readonly string[]): HTMLElement => h("tr", {}, ...cells.map((c, i) => h(tag, i > 0 ? { class: "num" } : {}, c)));
  return h("table", { class: "usage-cells small" }, h("thead", {}, row("th", t.head)), h("tbody", {}, ...t.rows.map((r) => row("td", r))));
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
  // Down and sideways: a diff scrolls both ways.
  const kept = new Map<string, { top: number; left: number }>();
  for (const el of box.querySelectorAll<HTMLElement>("[data-keep]")) kept.set(el.dataset["keep"] ?? "", { top: el.scrollTop, left: el.scrollLeft });
  morph(box, next);
  for (const el of box.querySelectorAll<HTMLElement>("[data-keep]")) {
    const was = kept.get(el.dataset["keep"] ?? "");
    if (was === undefined) continue;
    if (el.scrollTop !== was.top) el.scrollTop = was.top;
    if (el.scrollLeft !== was.left) el.scrollLeft = was.left;
  }
}

function morph(box: Element, next: readonly Element[]): void {
  const old = [...box.children];
  next.forEach((el, i) => {
    const was = old[i];
    if (was === undefined) box.append(el);
    else if (was.outerHTML === el.outerHTML) return;
    else if (shell(was) === shell(el) && onlyElements(was) && onlyElements(el)) morph(was, [...el.children]);
    else {
      // A button that a key press changed (it says that it is open now) keeps the keyboard's focus.
      const focused = was === document.activeElement;
      was.replaceWith(el);
      if (focused) (el as HTMLElement).focus({ preventScroll: true });
    }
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
