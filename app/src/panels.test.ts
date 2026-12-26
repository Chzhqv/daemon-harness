/**
 * The right column's tabs and the Usage dialog as elements, and `put`, against a small stand-in for the DOM: it has only
 * what `h` and `put` use. It proves which elements are built, kept and replaced, not how they look.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { BoardLedger, BranchChanges, BranchView, FileDiff, JobView, UsageReport } from "./api.ts";
import { branchesPanel, costPanel, jobsPanel, put, tabBar, usagePanel, type BranchActions, type BranchesRead, type JobActions, type Lists, type OpenChanges, type OpenDiff, type OpenLog, type Stops, type UsageActions, type UsageState } from "./panels.ts";
import { clock } from "./view.ts";

type Listener = (e: { stopPropagation(): void; currentTarget: unknown }) => void;

class FakeText {
  parent: FakeElement | null = null;
  constructor(readonly text: string) {}
  get outerHTML(): string {
    return this.text;
  }
  get textContent(): string {
    return this.text;
  }
}

class FakeElement {
  parent: FakeElement | null = null;
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly childNodes: (FakeElement | FakeText)[] = [];
  readonly listeners: Listener[] = [];
  readonly dataset: Record<string, string | undefined>;
  readonly style: Record<string, string>;
  scrollTop = 0;
  scrollLeft = 0;
  /** What was typed into a field: not in its HTML. */
  value = "";

  get parentElement(): FakeElement | null {
    return this.parent;
  }

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
    const attrs = this.attrs;
    const name = (key: string): string => `data-${key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
    this.dataset = new Proxy<Record<string, string | undefined>>({}, { get: (_, key) => attrs.get(name(String(key))), set: (_, key, value) => (attrs.set(name(String(key)), String(value)), true) });
    this.style = new Proxy<Record<string, string>>({}, { set: (_, key, value) => (attrs.set("style", `${String(key)}: ${String(value)};`), true) });
  }

  get className(): string {
    return this.attrs.get("class") ?? "";
  }
  set className(value: string) {
    this.attrs.set("class", value);
  }
  get disabled(): boolean {
    return this.attrs.has("disabled");
  }
  set disabled(on: boolean) {
    if (on) this.attrs.set("disabled", "");
    else this.attrs.delete("disabled");
  }
  setAttribute(key: string, value: string): void {
    this.attrs.set(key, value);
  }
  addEventListener(_type: string, fn: Listener): void {
    this.listeners.push(fn);
  }
  focus(): void {
    page.activeElement = this;
  }
  /** A click here, then on each element above it, unless a listener stops it. */
  click(): void {
    let stopped = false;
    for (let at: FakeElement | null = this; at !== null && !stopped; at = at.parent) {
      for (const fn of at.listeners) fn({ stopPropagation: () => void (stopped = true), currentTarget: at });
    }
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement);
  }
  leave(): void {
    if (this.parent === null) return;
    this.parent.childNodes.splice(this.parent.childNodes.indexOf(this), 1);
    this.parent = null;
  }
  append(...nodes: (FakeElement | string)[]): void {
    for (const n of nodes) {
      const node = typeof n === "string" ? new FakeText(n) : n;
      if (node instanceof FakeElement) node.leave();
      node.parent = this;
      this.childNodes.push(node);
    }
  }
  remove(): void {
    this.leave();
  }
  replaceWith(node: FakeElement): void {
    const parent = this.parent!;
    node.leave();
    parent.childNodes[parent.childNodes.indexOf(this)] = node;
    node.parent = parent;
    this.parent = null;
  }
  /** `put` asks only for the element itself, without what is inside it. */
  cloneNode(): FakeElement {
    const copy = new FakeElement(this.tagName);
    for (const [k, v] of this.attrs) copy.attrs.set(k, v);
    return copy;
  }
  get outerHTML(): string {
    const tag = this.tagName.toLowerCase();
    return `<${tag}${[...this.attrs].map(([k, v]) => ` ${k}="${v}"`).join("")}>${this.childNodes.map((n) => n.outerHTML).join("")}</${tag}>`;
  }
  get textContent(): string {
    return this.childNodes.map((n) => n.textContent).join("");
  }
  /** Only `[attribute]`: every element below this one that has it, in the order of the document. */
  querySelectorAll(selector: string): FakeElement[] {
    const attr = /^\[([\w-]+)\]$/.exec(selector)?.[1];
    if (attr === undefined) throw new Error(`the stand-in knows no selector ${selector}`);
    return this.children.flatMap((c) => [...(c.attrs.has(attr) ? [c] : []), ...c.querySelectorAll(selector)]);
  }
}

const page: { createElement: (tag: string) => FakeElement; activeElement: FakeElement | null } = { createElement: (tag) => new FakeElement(tag), activeElement: null };
beforeAll(() => {
  vi.stubGlobal("document", page);
});
afterAll(() => {
  vi.unstubAllGlobals();
});

const show = (box: FakeElement, next: HTMLElement[]): void => put(box as unknown as HTMLElement, next);
const one = (el: FakeElement, attr: string): FakeElement => el.querySelectorAll(`[${attr}]`)[0]!;
/** The element below `el` whose `data-e2e` is `name`. */
const marked = (el: FakeElement, name: string): FakeElement => el.querySelectorAll("[data-e2e]").find((x) => x.dataset["e2e"] === name)!;
const texts = (el: FakeElement): string[] => el.children.map((c) => c.textContent);

const job = (id: number, running: boolean): JobView => ({
  id,
  owner: "lead",
  command: `npm test ${id}`,
  state: running ? "running" : "ended",
  started_ms: 0,
  end: running ? null : { ended: "exited", exit_code: 0, signal: null, stopped_by: null, reason: null, ms: 1200 },
});
const none: Stops = { sure: null, stopping: new Set() };

describe("the Jobs tab's elements", () => {
  const calls: string[] = [];
  const on: JobActions = { log: (j) => calls.push(`log ${j}`), stop: (j) => calls.push(`stop ${j}`), refreshLog: (j) => calls.push(`refresh ${j}`) };
  const two = [job(1, false), job(2, true)];
  const jobs = (read_ms: number, log: OpenLog | null = null, stops: Stops = none, data: JobView[] = two): HTMLElement[] => jobsPanel({ data, read_ms }, log, stops, on);

  it("lists a running job first with Stop, then an ended one without", () => {
    const box = new FakeElement("div");
    show(box, jobs(12_000));
    expect(box.children.map((c) => [c.dataset["job"], c.textContent])).toEqual([
      ["2", "j2@leadStopnpm test 2running 12s"],
      ["1", "j1@leadnpm test 1exited 0 after 1.2s"],
    ]);
    expect(one(box, "data-stop").dataset["stop"]).toBe("2");
    expect(box.children[1]!.querySelectorAll("[data-stop]")).toEqual([]);
    expect(box.children[0]!.attrs.get("title")).toBe("Click to show the end of its log");
  });

  it("keeps the cards and the Stop button through a refresh, and changes only the running time", () => {
    const box = new FakeElement("div");
    show(box, jobs(12_000));
    const [running, ended] = box.children;
    const stop = one(box, "data-stop");
    show(box, jobs(14_000));
    expect([box.children.length, box.children[0] === running, box.children[1] === ended, one(box, "data-stop") === stop]).toEqual([2, true, true, true]);
    expect(running!.textContent).toBe("j2@leadStopnpm test 2running 14s");
    // The elements that stayed still call back with their own job.
    calls.length = 0;
    stop.click();
    running!.click();
    ended!.click();
    expect(calls).toEqual(["stop 2", "log 2", "log 1"]);
  });

  it("asks Sure? on the Stop button, then says Stopping… and takes no more clicks", () => {
    const box = new FakeElement("div");
    show(box, jobs(12_000));
    const card = box.children[0];
    show(box, jobs(12_000, null, { sure: 2, stopping: new Set() }));
    expect([box.children[0] === card, one(box, "data-stop").textContent, one(box, "data-stop").disabled]).toEqual([true, "Sure?", false]);
    show(box, jobs(14_000, null, { sure: 2, stopping: new Set() }));
    expect(card!.textContent).toBe("j2@leadSure?npm test 2running 14s");
    show(box, jobs(14_000, null, { sure: null, stopping: new Set([2]) }));
    expect([one(box, "data-stop").textContent, one(box, "data-stop").disabled]).toEqual(["Stopping…", true]);
    // Sure? on one job leaves the other running job's button as it was.
    show(box, jobs(14_000, null, { sure: 3, stopping: new Set() }, [job(2, true), job(3, true)]));
    expect(box.querySelectorAll("[data-stop]").map((b) => [b.dataset["stop"], b.textContent])).toEqual([
      ["3", "Sure?"],
      ["2", "Stop"],
    ]);
  });

  it("opens the end of a job's log under the job, with Refresh only while the job runs", () => {
    const box = new FakeElement("div");
    const ended: OpenLog = { job: 1, running: false, data: { job: 1, text: "line 1\nline 2\n", cut: true, log: "/state/jobs/b3/j1.log" } };
    show(box, jobs(12_000, ended));
    expect(box.children.map((c) => c.dataset["job"] ?? `log of ${c.dataset["log"]}`)).toEqual(["2", "1", "log of 1"]);
    const block = box.children[2]!;
    expect([box.children[1]!.className, box.children[1]!.attrs.get("title")]).toEqual(["member job open", "Click to close its log"]);
    expect([block.dataset["e2e"], block.attrs.get("title"), texts(block)]).toEqual(["job-log", "Its log file: /state/jobs/b3/j1.log", ["Earlier output is left out.", "line 1\nline 2"]]);
    expect(block.children[1]!.tagName).toBe("PRE");

    // A running job: Refresh, and "No output yet." before it has printed anything.
    show(box, jobs(12_000, { job: 2, running: true, data: { job: 2, text: "", cut: false, log: "/state/jobs/b3/j2.log" } }));
    expect(box.children.map((c) => c.dataset["job"] ?? `log of ${c.dataset["log"]}`)).toEqual(["2", "log of 2", "1"]);
    expect(texts(box.children[1]!)).toEqual(["No output yet.Refresh"]);
    calls.length = 0;
    marked(box, "job-log-refresh").click();
    expect(calls).toEqual(["refresh 2"]);

    // Before `job.read` has answered, and a log the daemon has removed.
    show(box, jobs(12_000, { job: 1, running: false, data: null }));
    expect(texts(box.children[2]!)).toEqual(["Reading its log…"]);
    show(box, jobs(12_000, { job: 1, running: false, data: { job: 1, text: "", cut: false, log: null } }));
    expect(texts(box.children[2]!)).toEqual(["The log is gone."]);
    // A log read while the job ran, and removed at its end: the text stays under the note.
    show(box, jobs(12_000, { job: 1, running: false, data: { job: 1, text: "line 1\nline 2\n", cut: false, log: null } }));
    expect(texts(box.children[2]!)).toEqual(["The log is gone. This is what it held when it was last read.", "line 1\nline 2"]);
    expect(box.children[2]!.attrs.get("title")).toMatch(/^The daemon removes a job's log at the job's end/);
    // A log with nothing to say about it is only its text.
    show(box, jobs(12_000, { job: 1, running: false, data: { job: 1, text: "ok\n", cut: false, log: "/state/jobs/b3/j1.log" } }));
    expect(texts(box.children[2]!)).toEqual(["ok"]);
  });

  it("keeps the log's scroll position through a refresh, and when a new job moves it down", () => {
    const box = new FakeElement("div");
    const log: OpenLog = { job: 1, running: false, data: { job: 1, text: "a\nb\n", cut: false, log: "/state/jobs/b3/j1.log" } };
    show(box, jobs(12_000, log));
    const text = one(box, "data-keep");
    text.scrollTop = 120;
    show(box, jobs(14_000, log));
    expect([one(box, "data-keep") === text, text.scrollTop]).toEqual([true, 120]);
    // A third job starts: every card is one place lower, so the block is built again.
    show(box, jobs(16_000, log, none, [...two, job(3, true)]));
    expect(box.children.map((c) => c.dataset["job"] ?? `log of ${c.dataset["log"]}`)).toEqual(["3", "2", "1", "log of 1"]);
    expect([one(box, "data-keep") === text, one(box, "data-keep").scrollTop]).toEqual([false, 120]);
    // Its text changed (it was read again): the new block is where the old one was.
    show(box, jobs(16_000, { ...log, data: { ...log.data!, text: "a\nb\nc\n" } }, none, [...two, job(3, true)]));
    expect([one(box, "data-keep").textContent, one(box, "data-keep").scrollTop]).toEqual(["a\nb\nc", 120]);
  });

  it("says when there is no job, when the jobs are not read yet, and how many earlier jobs are left out", () => {
    const box = new FakeElement("div");
    show(box, jobsPanel(null, null, none, on));
    expect(texts(box)).toEqual(["Reading the board's jobs…"]);
    show(box, jobs(0, null, none, []));
    expect(texts(box)).toEqual(["No job yet."]);
    show(box, jobs(0, null, none, Array.from({ length: 52 }, (_, i) => job(i + 1, false))));
    expect(box.children).toHaveLength(51);
    expect([box.children[0]!.dataset["job"], box.children[49]!.dataset["job"], box.children[50]!.textContent]).toEqual(["52", "3", "2 earlier jobs"]);
  });
});

describe("the Cost tab's elements", () => {
  const totals = { runs: 2, calls: 9, input: 10, cache_read: 20, cache_write: 30, output: 40, cost_usd_micros: 500_000, duration_ms: 65_000 };
  const ledger: BoardLedger = {
    board: 3,
    runs: [
      { handle: "lead", run: 1, started_ms: 0, duration_ms: 5000, cost_usd_micros: 100_000, outcome: "error", error: "boom" },
      { handle: "lead", run: 2, started_ms: 6000, duration_ms: null, cost_usd_micros: 400_000, outcome: "running", error: null },
    ],
    members: [{ handle: "lead", driver: "claude", model: "claude/sonnet", ...totals }],
    total: { ...totals, errors: 1, interrupted: 0, held: 0 },
  };
  const board = { id: 3, budget: { limit_usd_micros: 1_000_000, spent_usd_micros: 500_000, held: false } };
  let refreshed = 0;
  const on = { refresh: (): void => void (refreshed += 1) };

  it("shows the total with the budget, a card a member, and the runs newest first", () => {
    const box = new FakeElement("div");
    show(box, costPanel({ data: ledger, read_ms: 10_000 }, board, false, on));
    const [total, member, head, runs] = box.children;
    expect(box.children).toHaveLength(4);
    expect(texts(total!)).toEqual(["$0.50Refresh", "2 runs · 9 model calls · 1m 5s in runs", "1 failed", "$0.50 of the $1.00 budget spentNo new run starts once it is spent."]);
    const budget = marked(total!, "cost-budget");
    expect([budget.children[0]!.className, budget.children[0]!.attrs.get("title"), budget.children[0]!.children[0]!.attrs.get("style")]).toEqual(["bar tone-plain", "$0.50 of the $1.00 budget spent", "width: 50%;"]);
    expect([member!.dataset["cost"], texts(member!)]).toEqual(["lead", ["@lead$0.50", "Claude Code · sonnet", "runs2model calls9tokens read60written40time1m 5s", ""]]);
    expect(member!.children[2]!.children.map((f) => f.attrs.get("title"))).toEqual([undefined, undefined, "input 10 · cache read 20 · cache write 30", "tokens the model wrote", undefined]);
    expect([member!.children[3]!.attrs.get("title"), member!.children[3]!.children[0]!.attrs.get("style")]).toEqual(["100% of the board's cost", "width: 100%;"]);
    expect(head!.textContent).toBe("Runs");
    expect(runs!.children.map((r) => [r.dataset["run"], texts(r)])).toEqual([
      ["lead:2", ["@lead run 2", "running", clock(6000, 10_000), "$0.40", "4.0s"]],
      ["lead:1", ["@lead run 1", "error", clock(0, 10_000), "$0.10", "5.0s"]],
    ]);
    expect(runs!.children.map((r) => [r.children[1]!.className, r.children[1]!.attrs.get("title")])).toEqual([
      ["badge tone-live run-end", undefined],
      ["badge tone-bad run-end", "boom"],
    ]);
    refreshed = 0;
    marked(total!, "cost-refresh").click();
    expect(refreshed).toBe(1);
  });

  it("changes nothing when the same ledger is shown again, and only the button while it is read", () => {
    const box = new FakeElement("div");
    show(box, costPanel({ data: ledger, read_ms: 10_000 }, board, false, on));
    const before = [...box.children];
    const runs = [...box.children[3]!.children];
    show(box, costPanel({ data: ledger, read_ms: 10_000 }, board, false, on));
    expect(box.children.every((c, i) => c === before[i])).toBe(true);
    show(box, costPanel({ data: ledger, read_ms: 10_000 }, board, true, on));
    expect([marked(box, "cost-refresh").textContent, marked(box, "cost-refresh").disabled]).toEqual(["Reading…", true]);
    expect(box.children.every((c, i) => c === before[i])).toBe(true);
    expect(box.children[3]!.children.every((c, i) => c === runs[i])).toBe(true);
  });

  it("says that it is reading, that it was not read, and that there is no run yet", () => {
    const box = new FakeElement("div");
    show(box, costPanel(null, { id: 3 }, true, on));
    expect(texts(box)).toEqual(["Reading the board's runs…Reading…"]);
    show(box, costPanel(null, { id: 3 }, false, on));
    expect(texts(box)).toEqual(["The cost was not read.Refresh"]);
    show(box, costPanel({ data: { ...ledger, runs: [], members: [] }, read_ms: 0 }, { id: 3, budget: null }, false, on));
    expect(texts(box)).toEqual(["No run yet.Refresh"]);
    // A budget is shown with no run yet too, and in red once it is spent.
    show(box, costPanel({ data: { ...ledger, runs: [], members: [] }, read_ms: 0 }, { id: 3, budget: { limit_usd_micros: 1_000_000, spent_usd_micros: 1_200_000, held: true } }, false, on));
    expect(texts(box.children[0]!)).toEqual(["No run yet.Refresh", "$1.20 of the $1.00 budget spentIt is spent, so no new run starts. Raise it with: daemon board budget b3 <usd>"]);
    expect(marked(box, "cost-budget").children[0]!.className).toBe("bar tone-bad");
  });

  it("lists at most 50 runs and counts the earlier ones under them", () => {
    const box = new FakeElement("div");
    const many = Array.from({ length: 53 }, (_, i) => ({ handle: "lead", run: i + 1, started_ms: i, duration_ms: 1000, cost_usd_micros: 0, outcome: "done", error: null }));
    show(box, costPanel({ data: { ...ledger, runs: many }, read_ms: 10_000 }, { id: 3 }, false, on));
    expect(box.children).toHaveLength(5);
    expect([box.children[3]!.children.length, box.children[3]!.children[0]!.dataset["run"], box.children[4]!.textContent]).toEqual([50, "lead:53", "3 earlier runs"]);
  });
});

describe("the Usage dialog's elements", () => {
  const sums = { runs: 1, calls: 2, input: 10, cache_read: 900, cache_write: 90, output: 50, cost_usd_micros: 1_000_000 };
  const idle = { calls: 1, input_side: 100, cache_read: 50 };
  const data: UsageReport = {
    since_ms: new Date(2026, 11, 24).getTime(),
    boards: 2,
    total: { ...sums, cost_usd_micros: 2_000_000 },
    by_driver: [{ driver: "claude", ...sums }],
    by_model: [{ model: "claude/opus", ...sums }],
    by_board: [{ board: 3, title: "Shop", ...sums }, { board: 4, title: "Old", ...sums }],
    by_day: [{ day: "2026-12-25", ...sums }],
    by_cause: [{ cause: "human", ...sums }],
    idle: { first: idle, within_5m: idle, within_1h: idle, over_1h: idle },
  };
  const state = (s: Partial<UsageState> = {}): UsageState => ({ days: 14, read: { data, read_ms: new Date(2026, 11, 25, 12).getTime() }, reading: false, error: null, older: false, ...s });
  const done: string[] = [];
  const on: UsageActions = { range: (d) => done.push(`range ${d}`), refresh: () => done.push("refresh"), open: (b) => done.push(`open ${b}`), close: () => done.push("close") };
  const panel = (s: Partial<UsageState> = {}, opens: number[] = [3]): HTMLElement[] => usagePanel(state(s), new Set(opens), on);

  it("shows the totals, a bar a day, the tables and the cache figures", () => {
    const box = new FakeElement("div");
    show(box, panel());
    const [total, days, tables, causes, times] = marked(box, "usage-body").children;
    expect(texts(total!)).toEqual(["Usage since 2026-12-24", "$2.00 · 2 boards · 1 run · 2 model calls · 1.0k tokens in · 50 out · 90.0% from cache"]);
    expect(days!.children[0]!.textContent).toBe("By day");
    const said = (d: string, rest: string): string => `${d}: ${rest}`;
    const full = said("2026-12-25", "$1.00 · 1 run · 2 model calls · 1.0k tokens in · 50 out · 90.0% from cache");
    const empty = said("2026-12-24", "$0 · 0 model calls · 0 tokens in · 0 out");
    expect(marked(box, "usage-days").children.map((d) => [d.className, d.attrs.get("title"), d.attrs.get("aria-label"), d.children[0]!.attrs.get("style")])).toEqual([
      ["day ", empty, empty, "height: 0%;"],
      ["day most", full, full, "height: 100%;"],
    ]);
    expect(texts(marked(box, "usage-axis"))).toEqual(["2026-12-24", "2026-12-25: $1.00, the most"]);
    expect(tables!.children.map(texts)).toEqual([
      ["By model", "Claude Code · opus$1.002 calls · 1.0k tokens in · 50 out100%"],
      ["By board", "Shop$1.002 calls · 1.0k tokens in · 50 out50%", "Old$1.002 calls · 1.0k tokens in · 50 out50%"],
      ["By driver", "Claude Code$1.002 calls · 1.0k tokens in · 50 out100%"],
    ]);
    expect(tables!.children[1]!.children[1]!.children[2]!.children[0]!.attrs.get("style")).toBe("width: 50%;");
    expect(causes!.children.map((part) => part.children.map(texts))).toEqual([
      [["run started by", "runs", "calls", "input", "cache write", "cache read", "output", "cost", "from cache"]],
      [["a post of the human", "1", "2", "10", "90", "900", "50", "$1.00", "90.0%"]],
    ]);
    // "written" is a dash here: this report is from a daemon that does not say it yet.
    expect(times!.children[1]!.children.map(texts)[0]).toEqual(["a member's first call", "1", "100", "-", "50.0%"]);
  });

  it("calls back with the range and the board clicked; a board that is not listed is a plain row", () => {
    const box = new FakeElement("div");
    show(box, panel());
    expect(box.querySelectorAll("[data-range]").map((b) => [b.textContent, b.attrs.get("aria-pressed")])).toEqual([["Today", "false"], ["7 days", "false"], ["14 days", "true"], ["30 days", "false"], ["All", "false"]]);
    done.length = 0;
    for (const b of box.querySelectorAll("[data-range]")) b.click();
    marked(box, "usage-refresh").click();
    expect(box.querySelectorAll("[data-open]").map((r) => [r.tagName, r.dataset["open"]])).toEqual([["BUTTON", "3"]]);
    one(box, "data-open").click();
    marked(box, "usage-close").click();
    expect(done).toEqual(["range 1", "range 7", "range 14", "range 30", "range null", "refresh", "open 3", "close"]);
  });

  it("keeps the old numbers, the scrolled block and the focus while it reads, and after a read that failed", () => {
    const box = new FakeElement("div");
    show(box, panel());
    const body = marked(box, "usage-body");
    const inside = [...body.children];
    const refresh = marked(box, "usage-refresh");
    const range = box.querySelectorAll("[data-range]")[1]!;
    range.focus();
    show(box, panel({ days: 7, reading: true }));
    expect(marked(box, "usage-reading").textContent).toBe("Reading…");
    expect(page.activeElement === box.querySelectorAll("[data-range]")[1]).toBe(true);
    page.activeElement = null;
    show(box, panel({ days: 7, error: "Reading the usage: the disk is full" }));
    expect([marked(box, "usage-reading").textContent, texts(marked(box, "usage-error"))]).toEqual(["", ["Reading the usage: the disk is full"]]);
    expect([marked(box, "usage-body") === body, body.children.every((c, i) => c === inside[i]), marked(box, "usage-refresh") === refresh]).toEqual([true, true, true]);
  });

  it("is empty before the first answer, and one line for an empty report and for an older daemon", () => {
    const box = new FakeElement("div");
    const body = (s: Partial<UsageState>): string[] => (show(box, panel(s)), texts(marked(box, "usage-body")));
    expect(body({ read: null, reading: true })).toEqual([]);
    expect(body({ read: { data: { ...data, since_ms: null, total: { ...sums, runs: 0 } }, read_ms: 0 } })).toEqual(["No model reply yet."]);
    expect(body({ read: null, older: true })).toEqual(["This daemon is older than the usage report. Upgrade it to see the report here."]);
  });
});

describe("the tab bar", () => {
  it("marks the open tab, counts the running jobs, and replaces only the tab that changed", () => {
    const opened: string[] = [];
    const bar = new FakeElement("nav");
    show(bar, tabBar("members", 0, (tab) => opened.push(tab)));
    expect(bar.children.map((t) => [t.dataset["tab"], t.textContent, t.className, t.attrs.get("aria-selected")])).toEqual([
      ["members", "Members", "tab active", "true"],
      ["cost", "Cost", "tab ", "false"],
      ["jobs", "Jobs", "tab ", "false"],
      ["branches", "Branches", "tab ", "false"],
    ]);
    const [members, cost, jobs] = bar.children;
    show(bar, tabBar("members", 2, (tab) => opened.push(tab)));
    expect([bar.children[0] === members, bar.children[1] === cost, bar.children[2] === jobs, bar.children[2]!.textContent]).toEqual([true, true, false, "Jobs 2"]);
    bar.children[1]!.click();
    bar.children[2]!.click();
    expect(opened).toEqual(["cost", "jobs"]);
    show(bar, tabBar("cost", 2, (tab) => opened.push(tab)));
    expect(bar.children.map((t) => t.className)).toEqual(["tab ", "tab active", "tab ", "tab "]);
  });
});

describe("the Branches tab's elements", () => {
  const branch = (over: Partial<BranchView> = {}): BranchView => ({ handle: "w1", retired: false, repo: "/home/u/shop", branch: "daemon/b1-w1", target: "main", path: "/home/u/.daemon/worktrees/b1/w1", ahead: 0, uncommitted: 0, bytes: 12_000_000, merge: null, ...over });
  const actions = (): { on: BranchActions; done: string[] } => {
    const done: string[] = [];
    return { done, on: { changes: (handle) => done.push(`changes ${handle}`), diff: (path) => done.push(`diff ${path}`), ask: (handle, path) => done.push(`ask ${handle} ${path}`), refresh: () => done.push("refresh"), copy: (command) => done.push(`copy ${command}`) } };
  };
  const both: Lists = { changes: true, diff: true };
  const panel = (read: BranchesRead | null, reading: boolean, on: BranchActions, open: (Omit<OpenChanges, "diff"> & { diff?: OpenDiff | null }) | null = null, can = both): HTMLElement[] =>
    branchesPanel(read, reading, open === null ? null : { diff: null, ...open }, can, on);

  it("says that it is reading, that it was not read, and that no branch is left, each with Refresh", () => {
    const { on, done } = actions();
    const box = new FakeElement("div");
    show(box, panel(null, true, on));
    expect([box.children.length, marked(box, "branches-total").textContent, marked(box, "branches-refresh").attrs.has("disabled")]).toEqual([1, "Reading the members' branches…Reading…", true]);
    show(box, panel(null, false, on));
    expect(marked(box, "branches-total").textContent).toBe("The branches were not read.Refresh");
    show(box, panel({ data: [] }, false, on));
    expect(marked(box, "branches-total").textContent).toBe("No member's worktree or branch is left.Refresh");
    marked(box, "branches-refresh").click();
    expect(done).toEqual(["refresh"]);
  });

  it("offers a check of the branches where the daemon knows one and a worktree is left, keeps what was typed, and shows what each branch did", () => {
    const done: string[] = [];
    const on: BranchActions = { ...actions().on, check: (command) => done.push(command) };
    const box = new FakeElement("div");
    // An older daemon says nothing of a check; with no worktree left there is nothing to run it in.
    show(box, panel({ data: [branch()] }, false, on));
    expect(marked(box, "branch-test")).toBeUndefined();
    show(box, panel({ data: [branch({ path: null })], checking: null }, false, on));
    expect(marked(box, "branch-test")).toBeUndefined();

    show(box, panel({ data: [branch()], checking: null }, false, on));
    marked(box, "branch-test-run").click(); // nothing typed: nothing starts
    const field = marked(box, "branch-test-command");
    field.value = "  npm test  ";
    show(box, panel({ data: [branch()], checking: null }, true, on)); // a redraw keeps the field
    expect(marked(box, "branch-test-command")).toBe(field);
    marked(box, "branch-test-run").click();
    expect(done).toEqual(["npm test"]);

    show(box, panel({ data: [branch()], checking: "npm test" }, false, on));
    expect([marked(box, "branch-test").textContent, marked(box, "branch-test-run")]).toEqual(["Checking every worktree, two at a time:npm test", undefined]);

    const check = { command: "npm test", at_ms: 1, passed: true, ended: "exited", exit_code: 0, ms: 1234, tail: "ok", uncommitted: 0, stale: false };
    show(box, panel({ data: [branch({ check }), branch({ handle: "w2", check: { ...check, passed: false, exit_code: 1, tail: "1 failed" } })], checking: null }, false, on));
    const lines = box.querySelectorAll("[data-e2e]").filter((x) => x.dataset["e2e"] === "branch-tested");
    expect(lines.map((l) => [l.textContent, l.className, l.attrs.get("title")])).toEqual([
      ["check passed · 1.2 s", "small tone-live", "npm test\n\nok"],
      ["check failed (exit 1) · 1.2 s", "small tone-bad", "npm test\n\n1 failed"],
    ]);
  });

  it("shows a card a branch, the ones with work first, and copies the merge command its button shows", () => {
    const { on, done } = actions();
    const box = new FakeElement("div");
    const merge = "git -C /home/u/shop merge daemon/b1-w2";
    show(box, panel({ data: [branch(), branch({ handle: "w2", branch: "daemon/b1-w2", ahead: 3, uncommitted: 1, merge }), branch({ handle: "w3", retired: true, path: null, bytes: null })] }, false, on));
    expect(box.children.map((c) => c.dataset["branch"])).toEqual([undefined, "w2", "w1", "w3"]);
    expect(marked(box, "branches-total").textContent).toBe("3 branches · 1 with work to merge or commit · 24 MB on diskRefresh");
    expect(texts(box.children[1]!)).toEqual(["@w212 MB", "daemon/b1-w2 in shop", "3 commits not in main · 1 file not committedChanges", "/home/u/.daemon/worktrees/b1/w1", `${merge}Copy`]);
    expect(texts(box.children[2]!)).toEqual(["@w112 MB", "daemon/b1-w1 in shop", "nothing to merge into main", "/home/u/.daemon/worktrees/b1/w1"]);
    expect(texts(box.children[3]!)).toEqual(["@w3retiredworktree gone", "daemon/b1-w1 in shop", "nothing to merge into main", "Merged and clean: the daemon removes it when its member's retire is done, or at its next start."]);
    marked(box, "branch-copy").click();
    expect(done).toEqual([`copy ${merge}`]);
  });

  it("offers Merge only for a branch that would merge cleanly, asks before it merges, and is off while one merges", () => {
    const done: string[] = [];
    const on: BranchActions = { ...actions().on, merge: (handle) => done.push(`merge ${handle}`) };
    const box = new FakeElement("div");
    const merge = "git -C /home/u/shop merge daemon/b1-w1";
    const clean = branch({ ahead: 1, merge, merge_check: { state: "clean" } });
    const buttons = (): FakeElement[] => box.querySelectorAll("[data-e2e]").filter((x) => x.dataset["e2e"] === "branch-merge");
    const draw = (data: BranchView[], merging = { sure: null as string | null, busy: null as string | null }, can = both): void =>
      show(box, branchesPanel({ data }, false, null, can, on, merging));

    // Not for a merge that would conflict, was not checked or has nothing to merge, nor with a daemon that knows no merge.
    draw([branch({ ahead: 1, merge, merge_check: { state: "conflicts", files: ["a.ts"], files_more: 0 } }), branch({ handle: "w2", ahead: 1, merge }), branch({ handle: "w3" })]);
    expect(buttons()).toEqual([]);
    draw([clean], undefined, { ...both, merge: false });
    expect(buttons()).toEqual([]);

    draw([clean]);
    expect([buttons()[0]!.textContent, buttons()[0]!.className, buttons()[0]!.disabled]).toEqual(["Merge", "small", false]);
    buttons()[0]!.click();
    expect(done).toEqual(["merge w1"]);
    draw([clean], { sure: "w1", busy: null });
    expect([buttons()[0]!.textContent, buttons()[0]!.className]).toEqual(["Merge into main?", "small danger"]);
    draw([clean, { ...clean, handle: "w2" }], { sure: null, busy: "w1" });
    expect(buttons().map((x) => [x.textContent, x.disabled])).toEqual([
      ["Merging…", true],
      ["Merge", true],
    ]);
  });

  it("says under the counts what the merge would do, in its tone, and nothing for a daemon that does not say", () => {
    const { on } = actions();
    const box = new FakeElement("div");
    const check = (merge_check?: BranchView["merge_check"]): (string | undefined)[] | null => {
      show(box, panel({ data: [branch({ ahead: 1, ...(merge_check !== undefined ? { merge_check } : {}) })] }, false, on));
      const line = marked(box, "branch-check");
      if (line === undefined) return null;
      expect(box.children[1]!.children[3] === line).toBe(true); // right after the line of counts
      return [line.className, line.textContent, line.attrs.get("title")];
    };
    expect(check({ state: "clean" })).toEqual(["small tone-live", "merges cleanly", undefined]);
    expect(check({ state: "conflicts", files: ["a.ts", "b.ts"], files_more: 1 })).toEqual(["small tone-warn", "would conflict in 3 files", "a.ts\nb.ts\nand 1 more"]);
    expect(check({ state: "unknown", reason: "no luck" })).toEqual(["small tone-plain", "merge not checked", "no luck"]);
    expect([check(null), check()]).toEqual([null, null]);
  });

  it("keeps a card that reads the same through a refresh, and Copy always copies the command that is shown now", () => {
    const { on, done } = actions();
    const box = new FakeElement("div");
    const first = "git -C /home/u/shop merge daemon/b1-w1";
    const second = "git -C /home/u/shop-2 merge daemon/b1-w1";
    show(box, panel({ data: [branch({ ahead: 1, merge: first })] }, false, on));
    const card = box.children[1]!;
    const button = marked(box, "branch-copy");
    show(box, panel({ data: [branch({ ahead: 1, merge: first })] }, false, on));
    expect([box.children[1] === card, marked(box, "branch-copy") === button]).toEqual([true, true]);
    button.click();
    // Another command for the same branch, with every other word of the card as before: a button
    // that had kept the first command in its listener, and stayed, would copy the first again.
    show(box, panel({ data: [branch({ ahead: 1, merge: second })] }, false, on));
    expect(box.children[1] === card).toBe(true);
    marked(box, "branch-copy").click();
    expect(done).toEqual([`copy ${first}`, `copy ${second}`]);
  });

  const file = { path: "src/a.ts", state: "changed" as const, added: 3, removed: 1, committed: true, uncommitted: false };
  const changes: BranchChanges = {
    handle: "w1",
    branch: "daemon/b1-w1",
    elsewhere: null,
    target: "main",
    commits: [{ sha: "0123456789abcdef", subject: "Add a cart", at_ms: 0 }],
    commits_more: 0,
    files: [file, { ...file, path: "src/new.ts", from: "src/old.ts", state: "renamed", uncommitted: true }],
    files_more: 12,
  };
  const work = { data: [branch({ ahead: 1 }), branch({ handle: "w2", uncommitted: 1 }), branch({ handle: "w3" })] };
  const files = (el: FakeElement): FakeElement[] => el.querySelectorAll("[data-file]");
  const buttons = (box: FakeElement): (string | undefined)[][] => box.querySelectorAll("[data-changes]").map((b) => [b.dataset["changes"], b.attrs.get("aria-expanded")]);

  it("has a Changes button on the cards with work, and none for a daemon that cannot list them", () => {
    const { on, done } = actions();
    const box = new FakeElement("div");
    show(box, panel(work, false, on));
    expect(buttons(box)).toEqual([["w1", "false"], ["w2", "false"]]);
    box.querySelectorAll("[data-changes]")[1]!.click();
    expect(done).toEqual(["changes w2"]);
    show(box, panel(work, false, on, { handle: "w1", data: changes, error: null }, { changes: false, diff: true }));
    expect([buttons(box), marked(box, "branch-changes")]).toEqual([[], undefined]);
    expect(texts(box.children[1]!)[2]).toBe("1 commit not in main");
  });

  it("lists the commits and the files inside the open card, and says how many more there are", () => {
    const { on, done } = actions();
    const box = new FakeElement("div");
    show(box, panel(work, false, on, { handle: "w1", data: null, error: null }));
    expect(marked(box, "branch-changes").textContent).toBe("Reading its changes…");
    show(box, panel(work, false, on, { handle: "w1", data: changes, error: null }));
    expect(buttons(box)).toEqual([["w1", "true"], ["w2", "false"]]);
    const block = marked(box.children[1]!, "branch-changes");
    expect(box.querySelectorAll("[data-e2e]").filter((e) => e.dataset["e2e"] === "branch-changes")).toEqual([block]);
    expect(block.children[0]!.textContent).toBe("1 commit · 14 files · ● 1 of those listed not committed");
    const list = one(block, "data-keep");
    expect(list.children.map((c) => c.textContent)).toEqual(["Add a cart0123456", "Msrc/a.ts+3 −1", "Rsrc/old.ts → src/new.ts+3 −1●", "and 12 more files"]);
    const rows = files(list);
    expect(rows.map((r) => [r.tagName, r.dataset["file"], texts(r)])).toEqual([["BUTTON", "src/a.ts", ["M", "src/a.ts", "+3 −1"]], ["BUTTON", "src/new.ts", ["R", "src/old.ts → src/new.ts", "+3 −1", "●"]]]);
    // The path is in the element that the style sheet cuts at its start; the hover has it whole.
    expect([rows[0]!.children[1]!.className, rows[0]!.attrs.get("title")]).toEqual(["branch-path", "changed, committed: src/a.ts"]);
    // The same button closes it.
    one(box, "data-changes").click();
    expect(done).toEqual(["changes w1"]);
    show(box, panel(work, false, on));
    expect(marked(box, "branch-changes")).toBeUndefined();
  });

  it("marks the files of the open list that would conflict, with a hover text of the mark's own", () => {
    const { on } = actions();
    const box = new FakeElement("div");
    const conflicting = { data: [branch({ ahead: 1, merge_check: { state: "conflicts", files: ["src/new.ts"], files_more: 0 } })] };
    for (const diff of [true, false]) {
      show(box, panel(conflicting, false, on, { handle: "w1", data: changes, error: null }, { changes: true, diff }));
      expect(files(box).map(texts)).toEqual([["M", "src/a.ts", "+3 −1"], ["R", "src/old.ts → src/new.ts", "+3 −1", "✕", "●"]]);
      const mark = files(box)[1]!.children[3]!;
      expect([mark.className, mark.attrs.get("title")]).toEqual(["tone-warn", "would conflict when merged into main"]);
    }
  });

  it("says why a read failed, and that nothing differs", () => {
    const { on } = actions();
    const box = new FakeElement("div");
    show(box, panel(work, false, on, { handle: "w1", data: null, error: "EINVALID: @w1: git log failed" }));
    expect(marked(box, "branch-changes").textContent).toBe("EINVALID: @w1: git log failed");
    show(box, panel(work, false, on, { handle: "w1", data: { ...changes, commits: [], files: [], files_more: 0 }, error: null }));
    expect(texts(marked(box, "branch-changes"))).toEqual(["Nothing differs from main."]);
  });

  it("keeps an open list and its scroll position through a refresh, and through a change of the list", () => {
    const { on } = actions();
    const box = new FakeElement("div");
    const open = { handle: "w1", data: changes, error: null };
    show(box, panel(work, false, on, open));
    const block = marked(box, "branch-changes");
    const list = one(box, "data-keep");
    list.scrollTop = 80;
    show(box, panel(work, true, on, open)); // Refresh reads "Reading…" meanwhile
    show(box, panel({ data: [...work.data] }, false, on, { ...open, data: structuredClone(changes) }));
    expect([marked(box, "branch-changes") === block, one(box, "data-keep") === list, list.scrollTop]).toEqual([true, true, 80]);
    show(box, panel(work, false, on, { ...open, data: { ...changes, commits: [] } }));
    expect([files(one(box, "data-keep")).length, one(box, "data-keep").children[0]!.textContent, one(box, "data-keep").scrollTop]).toEqual([2, "Msrc/a.ts+3 −1", 80]);
  });

  const fileDiff: FileDiff = {
    handle: "w1",
    branch: "daemon/b1-w1",
    elsewhere: null,
    target: "main",
    path: "src/a.ts",
    state: "changed",
    binary: false,
    hunks: [{ header: "@@ -1,2 +1,2 @@", lines: [{ kind: "context", text: "a" }, { kind: "removed", text: "b" }, { kind: "added", text: "c" }, { kind: "note", text: "No newline at end of file" }] }],
    cut: false,
  };
  const list = (diff: OpenDiff | null, data = changes) => ({ handle: "w1", data, error: null, diff });
  const opened: OpenDiff = { path: "src/a.ts", data: fileDiff, error: null };

  it("opens a file's diff under its row, and a click on the row calls back with the file", () => {
    const { on, done } = actions();
    const box = new FakeElement("div");
    show(box, panel(work, false, on, list(null)));
    expect([files(box).map((r) => r.attrs.get("aria-expanded")), marked(box, "change-diff")]).toEqual([["false", "false"], undefined]);
    for (const row of files(box)) row.click();
    expect(done).toEqual(["diff src/a.ts", "diff src/new.ts"]); // the renamed file by the name it has now

    show(box, panel(work, false, on, list({ path: "src/a.ts", data: null, error: null })));
    expect(texts(marked(box, "change-diff"))).toEqual(["Reading its diff…", "Ask @w1"]);
    show(box, panel(work, false, on, list(opened)));
    expect(files(box).map((r) => r.attrs.get("aria-expanded"))).toEqual(["true", "false"]);
    const block = marked(box, "change-diff");
    expect([block.parent === files(box)[0]!.parent, box.querySelectorAll("[data-e2e]").filter((e) => e.dataset["e2e"] === "change-diff").length]).toEqual([true, 1]);
    expect(one(block, "data-keep").children[0]!.children.map((r) => [r.className, r.textContent])).toEqual([
      ["diff-row diff-header", "@@ -1,2 +1,2 @@"],
      ["diff-row diff-context", " a"],
      ["diff-row diff-removed", "-b"],
      ["diff-row diff-added", "+c"],
      ["diff-row diff-note", "\\ No newline at end of file"],
    ]);
    // The list closes, and the diff with it.
    show(box, panel(work, false, on));
    expect(marked(box, "change-diff")).toBeUndefined();
  });

  it("says that a file is binary, that its diff is longer, and why it was not read", () => {
    const { on } = actions();
    const box = new FakeElement("div");
    const shown = (diff: OpenDiff): (string | string[])[][] => {
      show(box, panel(work, false, on, list(diff)));
      return marked(box, "change-diff").children.slice(0, -1).map((c) => [c.className, c.textContent]);
    };
    expect(shown({ ...opened, data: { ...fileDiff, binary: true, hunks: [] } })).toEqual([["muted", "binary file"]]);
    expect(shown({ ...opened, data: { ...fileDiff, cut: true } })).toEqual([["diff-text", "@@ -1,2 +1,2 @@ a-b+c\\ No newline at end of file"], ["muted", "the diff is longer than is shown"]]);
    expect(shown({ path: "src/a.ts", data: null, error: "EINVALID: @w1: git diff failed" })).toEqual([["tone-bad change-error", "EINVALID: @w1: git diff failed"]]);
  });

  it("asks the member about the open file, but not a retired one", () => {
    const { on, done } = actions();
    const box = new FakeElement("div");
    show(box, panel(work, false, on, list(opened)));
    one(box, "data-ask").click();
    expect(done).toEqual(["ask w1 src/a.ts"]);
    show(box, panel({ data: [branch({ ahead: 1, retired: true })] }, false, on, list(opened)));
    expect([marked(box, "change-diff") === undefined, box.querySelectorAll("[data-ask]")]).toEqual([false, []]);
  });

  it("has rows that are no buttons for a daemon that has no diffs", () => {
    const { on, done } = actions();
    const box = new FakeElement("div");
    show(box, panel(work, false, on, list(opened), { changes: true, diff: false }));
    expect([files(box).map((r) => [r.tagName, r.className, r.textContent]), marked(box, "change-diff")]).toEqual([[["DIV", "change", "Msrc/a.ts+3 −1"], ["DIV", "change", "Rsrc/old.ts → src/new.ts+3 −1●"]], undefined]);
    files(box)[0]!.click();
    expect(done).toEqual([]);
  });

  it("keeps an open diff, its scroll position and the pressed row's focus through a refresh", () => {
    const { on } = actions();
    const box = new FakeElement("div");
    show(box, panel(work, false, on, list(null)));
    const [first, second] = files(box);
    first!.focus();
    show(box, panel(work, false, on, list(opened)));
    // The row says now that it is open, so it was built again: the focus went with it. The row after it stayed.
    expect([files(box)[0] === first, page.activeElement === files(box)[0], files(box)[1] === second]).toEqual([false, true, true]);
    page.activeElement = null;

    const block = marked(box, "change-diff");
    const text = one(block, "data-keep");
    text.scrollTop = 120;
    text.scrollLeft = 40;
    show(box, panel(work, true, on, list(opened)));
    show(box, panel({ data: [...work.data] }, false, on, list(structuredClone(opened), structuredClone(changes))));
    expect([marked(box, "change-diff") === block, one(block, "data-keep") === text, text.scrollTop]).toEqual([true, true, 120]);
    // One more commit moves every file down, so the block is built again, scrolled to where it was.
    show(box, panel(work, false, on, list(opened, { ...changes, commits: [{ sha: "f".repeat(40), subject: "More", at_ms: 1 }, ...changes.commits] })));
    const moved = one(marked(box, "change-diff"), "data-keep");
    expect([moved === text, moved.scrollTop, moved.scrollLeft]).toEqual([false, 120, 40]);
  });
});
