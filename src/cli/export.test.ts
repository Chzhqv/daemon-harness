/**
 * `renderBoardExport` (export.ts): a board's events and its ledger as one Markdown document. The
 * events are written by hand, with their times given in local time, so the expected text is the
 * same wherever the test runs. The ledger is a real one, read from a trace written by hand.
 */
import { describe, expect, it } from "vitest";
import { boardLedger } from "../board/ledger.js";
import type { BoardEnvelope, BoardEvent, BoardLedger, JobEndedEvent, PostedEvent, TraceEnvelope, TraceEvent } from "../proto/board.js";
import { renderLedger } from "./board.js";
import { renderBoardExport } from "./export.js";

/** 2026-12-25 at `hh:mm`, local time. */
const clock = (hh: number, mm: number): number => new Date(2026, 11, 25, hh, mm).getTime();

/** A board's log: each event with its time, numbered from 1. */
function log(rows: readonly (readonly [number, BoardEvent])[], board = 1): BoardEnvelope[] {
  return rows.map(([at_ms, event], i) => ({ board, seq: i + 1, at_ms, event }));
}

const created = (title: string | null = null): BoardEvent => ({ type: "created", cwd: "/work/proj", project_root: "/work/proj", title });
const member = (handle: string, permission: "orchestrator" | "worker" | "client", more: { driver?: string; owner?: string; model?: string; options?: Record<string, unknown> } = {}): BoardEvent => ({
  type: "member_added",
  handle,
  permission,
  driver: more.driver ?? null,
  owner: more.owner ?? null,
  cwd: "/work/proj",
  options: { ...(more.model !== undefined ? { model: more.model } : {}), ...more.options },
});
const post = (thread: number, author: string, body: string, more: Partial<PostedEvent> = {}): BoardEvent => ({ type: "posted", thread, author, kind: "chat", body, wake: [], refs: [], origin: "explicit", ...more });
const spawned = (job: number, owner: string, command: string): BoardEvent => ({ type: "job_spawned", job, owner, command, cwd: "/work/proj", pid: 4321, start: "99", log: `/state/jobs/b1/j${job}.log`, foreground: true, timeout_ms: null });
const ended = (job: number, owner: string, command: string, more: Partial<JobEndedEvent> = {}): BoardEvent => ({
  type: "job_ended",
  job,
  owner,
  command,
  cwd: "/work/proj",
  ended: "exited",
  exit_code: 0,
  signal: null,
  stopped_by: null,
  reason: null,
  ms: 1234,
  tail: "",
  log: null,
  delivered_to: [owner],
  owed: [],
  remained: [],
  ...more,
});

/** One run of `handle` with one model call: its tokens (input, cache write, cache read, output) and its cost. */
function run(handle: string, tokens: readonly [number, number, number, number], cost: number): { handle: string; driver: string | null; trace: TraceEnvelope[] } {
  const rows: TraceEvent[] = [
    { type: "run_started", run: 1, from_board_seq: 0, to_board_seq: 1, trigger: { kind: "notified", seq: 1, from: "human" } },
    { type: "assistant_message", run: 1, model: "fake/used", content: [], usage: { input: tokens[0], cache_write: tokens[1], cache_read: tokens[2], output: tokens[3], reasoning: 0, cost_usd_micros: cost }, stop: "end_turn" },
    { type: "run_settled", run: 1, reason: "done", cursor: 1 },
  ];
  return { handle, driver: null, trace: rows.map((event, i) => ({ board: 1, handle, seq: i + 1, at_ms: 1000 + i, event })) };
}

const noRuns = (board = 1): BoardLedger => boardLedger(board, []);

/**
 * What a Markdown reader makes of the document's blocks: its headings, which are the lines that
 * start with `#` outside every code fence, and whether a fence is still open at its end. A fence is
 * closed only by a line of its own character, at least as long, with nothing after it.
 */
function outline(markdown: string): { headings: string[]; open: boolean } {
  const headings: string[] = [];
  let fence: { char: string; length: number } | null = null;
  for (const line of markdown.split("\n")) {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence === null) {
      if (m !== null) fence = { char: m[1]![0]!, length: m[1]!.length };
      else if (/^ {0,3}#{1,6}( |$)/.test(line)) headings.push(line);
    } else if (m !== null && m[1]![0] === fence.char && m[1]!.length >= fence.length && m[2]!.trim() === "") {
      fence = null;
    }
  }
  return { headings, open: fence !== null };
}

/** The cells of the table row that starts with `first`. */
function cells(markdown: string, first: string): string[] {
  const line = markdown.split("\n").find((l) => l.startsWith(`| ${first} |`));
  if (line === undefined) throw new Error(`no row ${first}`);
  // A `|` that a backslash escapes is part of its cell.
  return line
    .slice(2, -2)
    .split(/(?<!\\) \| /)
    .map((c) => c.trim());
}

describe("renderBoardExport", () => {
  it("writes a small board as exactly this Markdown", () => {
    const events = log(
      [
        [clock(9, 5), created("Login fix")],
        [clock(9, 5), member("lead", "orchestrator", { model: "fake/big" })],
        [clock(9, 6), post(1, "human", "Fix the login bug.\nThe test is test/login.test.ts.", { wake: ["lead"] })],
        [clock(9, 7), spawned(1, "lead", "npm test")],
        [clock(9, 8), ended(1, "lead", "npm test", { exit_code: 1, ms: 61_250 })],
        [clock(9, 30), post(1, "lead", "The session cookie was read before it was set. Fixed in src/login.ts.", { kind: "decision", wake: ["human"], pinned: true })],
        [clock(23, 59), { type: "budget_set", usd_micros: 2_500_000, by: "human" }],
      ],
      3,
    );
    const ledger = boardLedger(3, [run("lead", [1200, 300, 45_000, 80], 123_456)]);
    expect(renderBoardExport({ events, ledger })).toBe(
      [
        "# Login fix",
        "",
        "- Board: b3",
        "- Working folder: `/work/proj`",
        "- Created: 2026-12-25 09:05",
        "- Last event: 2026-12-25 23:59",
        "- Archived: no",
        "- Budget: $2.5000",
        "",
        "## Members",
        "",
        "| Member | Role | Driver | Model | Retired | Runs | Model calls | Input | Cache write | Cache read | Output | Cost |",
        "| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        "| @lead | orchestrator | daemon | `fake/big` | no | 1 | 1 | 1,200 | 300 | 45,000 | 80 | $0.1235 |",
        "| Total |  |  |  |  | 1 | 1 | 1,200 | 300 | 45,000 | 80 | $0.1235 |",
        "",
        "## Dossier",
        "",
        "The posts pinned now, oldest first, each as the members are given it.",
        "",
        "```text",
        "#main · post 6 · @lead (decision) · pinned -> wakes @human",
        "The session cookie was read before it was set. Fixed in src/login.ts.",
        "```",
        "",
        "## Thread #main",
        "",
        "### #3 @human · 2026-12-25 09:06 · woke @lead",
        "",
        "```text",
        "Fix the login bug.",
        "The test is test/login.test.ts.",
        "```",
        "",
        "### #6 @lead · 2026-12-25 09:30 · decision · woke @human · pinned",
        "",
        "```text",
        "The session cookie was read before it was set. Fixed in src/login.ts.",
        "```",
        "",
        "## Thread #general",
        "",
        "No posts.",
        "",
        "## Jobs",
        "",
        "| Job | Member | Command | Ended | Exit code | Time |",
        "| --- | --- | --- | --- | ---: | ---: |",
        "| j1 | @lead | `npm test` | exited | 1 | 61.3s |",
      ].join("\n"),
    );
  });

  it("writes two threads, a pinned post, a superseded post, a retired member and a job, and keeps a post that tries to break the document inside its own fence", () => {
    // A heading line, then a code fence that is never closed. In a fence of three backticks its
    // bare ``` would close that fence, and the fence's own end would open one over the posts after it.
    const hostile = "# Done\n\nAll of it works:\n\n```\nnpm test";
    const events = log([
      [clock(10, 0), created("Login fix")],
      [clock(10, 0), member("lead", "orchestrator", { model: "fake/big" })],
      [clock(10, 0), { type: "thread_participants_added", thread: 1, handles: ["lead"] }],
      [clock(10, 1), member("w1", "worker", { driver: "claude", owner: "lead", model: "claude/sonnet" })],
      [clock(10, 2), post(1, "human", "Fix the login bug.", { wake: ["lead"] })],
      [clock(10, 3), { type: "thread_created", thread: 3, slug: "auth", title: "Auth work", created_by: "lead", participants: ["lead", "w1"] }],
      [clock(10, 4), post(3, "lead", "w1: look at the session code.", { wake: ["w1"] })],
      [clock(10, 5), post(2, "human", "Never push.", { pinned: true })],
      [clock(10, 6), post(2, "human", "Never push to main.", { pinned: true, supersedes: 8 })],
      [clock(10, 7), post(3, "w1", hostile, { kind: "finding", wake: ["lead"] })],
      [clock(10, 8), spawned(1, "w1", "npm test")],
      [clock(10, 9), ended(1, "w1", "npm test")],
      [clock(10, 10), post(3, "lead", "Thanks.", { reply_to: 10 })],
      [clock(10, 11), { type: "member_retired", handle: "w1", by: "lead", reason: "done" }],
      [clock(10, 12), { type: "thread_archived", thread: 3 }],
      [clock(10, 13), { type: "thread_created", thread: 4, slug: "later", title: null, created_by: "lead", participants: "all" }],
      [clock(10, 14), post(1, "lead", "All done.", { kind: "decision", wake: ["human"] })],
    ]);
    const text = renderBoardExport({ events, ledger: boardLedger(1, [run("lead", [10, 0, 0, 5], 0), run("w1", [20, 0, 0, 7], 750_000)]) });

    // The threads come in the order of their first post, each post under its thread, the thread without posts last.
    const { headings, open } = outline(text);
    expect(headings).toEqual([
      "# Login fix",
      "## Members",
      "## Dossier",
      "## Thread #main",
      "### #5 @human · 2026-12-25 10:02 · woke @lead",
      "### #17 @lead · 2026-12-25 10:14 · decision · woke @human",
      "## Thread #auth: Auth work (archived)",
      "### #7 @lead · 2026-12-25 10:04 · woke @w1",
      "### #10 @w1 · 2026-12-25 10:07 · finding · woke @lead",
      "### #13 @lead · 2026-12-25 10:10 · reply to #10",
      "## Thread #general",
      "### #8 @human · 2026-12-25 10:05 · superseded by #9",
      "### #9 @human · 2026-12-25 10:06 · pinned · supersedes #8",
      "## Thread #later",
      "## Jobs",
    ]);
    expect(open).toBe(false);

    // The hostile body is there as it was written, and the post after it starts outside its fence.
    expect(text).toContain(`### #10 @w1 · 2026-12-25 10:07 · finding · woke @lead\n\n\`\`\`\`text\n${hostile}\n\`\`\`\`\n\n### #13 @lead · 2026-12-25 10:10 · reply to #10\n\n\`\`\`text\nThanks.\n\`\`\``);

    // The retired member, with the ledger's numbers.
    expect(cells(text, "@lead")).toEqual(["@lead", "orchestrator", "daemon", "`fake/big`", "no", "1", "1", "10", "0", "0", "5", "$0.0000"]);
    expect(cells(text, "@w1")).toEqual(["@w1", "worker", "claude", "`claude/sonnet`", "yes", "1", "1", "20", "0", "0", "7", "$0.7500"]);
    expect(cells(text, "Total")).toEqual(["Total", "", "", "", "", "2", "2", "30", "0", "0", "12", "$0.7500"]);

    // The dossier holds the pin in force and not the post it superseded.
    const dossier = text.slice(text.indexOf("## Dossier"), text.indexOf("## Thread #main"));
    expect(dossier).toBe("## Dossier\n\nThe posts pinned now, oldest first, each as the members are given it.\n\n```text\n#general · post 9 · @human · pinned · supersedes #8\nNever push to main.\n```\n\n");

    expect(text).toContain("## Thread #later\n\nNo posts.\n\n## Jobs");
    expect(cells(text, "j1")).toEqual(["j1", "@w1", "`npm test`", "exited", "0", "1.2s"]);
  });

  it("closes a body's fence with one longer than any run of backticks in it", () => {
    const body = "Use four:\n````md\n```js\nx\n```\n````\nand seven: ```````";
    const text = renderBoardExport({ events: log([[clock(8, 0), created()], [clock(8, 1), post(1, "human", body)], [clock(8, 2), post(1, "human", "after")]]), ledger: noRuns() });
    const fence = "`".repeat(8);
    expect(text).toContain(`${fence}text\n${body}\n${fence}\n\n### #3 @human · 2026-12-25 08:02\n\n\`\`\`text\nafter\n\`\`\``);
    expect(outline(text)).toEqual({ headings: ["# b1", "## Members", "## Dossier", "## Thread #main", "### #2 @human · 2026-12-25 08:01", "### #3 @human · 2026-12-25 08:02", "## Thread #general"], open: false });
  });

  it("keeps a pinned post that tries to break the document inside its fence in the dossier too", () => {
    const body = "# Rules\n```\nnever closed";
    const text = renderBoardExport({ events: log([[clock(8, 0), created()], [clock(8, 1), post(2, "human", body, { pinned: true })]]), ledger: noRuns() });
    expect(text).toContain(`## Dossier\n\nThe posts pinned now, oldest first, each as the members are given it.\n\n\`\`\`\`text\n#general · post 2 · @human · pinned\n${body}\n\`\`\`\`\n\n## Thread #general`);
    expect(outline(text)).toEqual({ headings: ["# b1", "## Members", "## Dossier", "## Thread #general", "### #2 @human · 2026-12-25 08:01 · pinned", "## Thread #main"], open: false });
  });

  it("writes a title on one line with its Markdown escaped, and uses the board's id when it has none", () => {
    const titled = renderBoardExport({
      events: log([
        [clock(8, 0), created("Fix *all* of `auth`\n# not a heading <!-- | [x](y) a_b ~~c~~ &amp; \\")],
        [clock(8, 1), { type: "thread_created", thread: 3, slug: "t-1_a", title: "a | b # c", created_by: "human", participants: "all" }],
      ]),
      ledger: noRuns(),
    });
    expect(titled.split("\n")[0]).toBe("# Fix \\*all\\* of \\`auth\\` \\# not a heading \\<!-- | \\[x\\](y) a\\_b \\~\\~c\\~\\~ \\&amp; \\\\");
    expect(outline(titled).headings).toEqual([titled.split("\n")[0], "## Members", "## Dossier", "## Thread #main", "## Thread #general", "## Thread #t-1_a: a | b \\# c"]);

    const bare = renderBoardExport({ events: log([[clock(8, 0), created()]], 12), ledger: noRuns(12) });
    expect(bare).toBe(
      [
        "# b12",
        "",
        "- Board: b12",
        "- Working folder: `/work/proj`",
        "- Created: 2026-12-25 08:00",
        "- Last event: 2026-12-25 08:00",
        "- Archived: no",
        "",
        "## Members",
        "",
        "| Member | Role | Driver | Model | Retired | Runs | Model calls | Input | Cache write | Cache read | Output | Cost |",
        "| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        "| Total |  |  |  |  | 0 | 0 | 0 | 0 | 0 | 0 | $0.0000 |",
        "",
        "## Dossier",
        "",
        "Nothing is pinned.",
        "",
        "## Thread #main",
        "",
        "No posts.",
        "",
        "## Thread #general",
        "",
        "No posts.",
      ].join("\n"),
    );
  });

  it("says whether the board is archived, and gives its budget only while one is set", () => {
    const base: (readonly [number, BoardEvent])[] = [
      [clock(8, 0), created()],
      [clock(8, 1), { type: "budget_set", usd_micros: 20_000_000, by: "human" }],
      [clock(8, 2), { type: "archived", by: "human" }],
    ];
    const facts = (rows: readonly (readonly [number, BoardEvent])[]): string[] => renderBoardExport({ events: log(rows), ledger: noRuns() }).split("\n\n")[1]!.split("\n").slice(3);
    expect(facts(base)).toEqual(["- Last event: 2026-12-25 08:02", "- Archived: yes", "- Budget: $20.0000"]);
    expect(facts([...base, [clock(8, 3), { type: "restored", by: "human" }], [clock(8, 4), { type: "budget_set", usd_micros: null, by: "human" }]])).toEqual(["- Last event: 2026-12-25 08:04", "- Archived: no"]);
  });

  it("gives each member the numbers daemon board cost shows, and zeros to one that has not run", () => {
    const events = log([
      [clock(8, 0), created()],
      [clock(8, 0), member("lead", "orchestrator", { model: "fake/big" })],
      [clock(8, 0), member("w1", "worker", { model: "fake/small" })],
      [clock(8, 0), member("idle", "worker", { model: "fake/small" })],
      [clock(8, 0), member("me", "client")],
    ]);
    const ledger = boardLedger(1, [run("lead", [1_234_567, 2_345, 34_567_890, 4_321], 12_345_678), run("w1", [1_000, 0, 999, 12], 50), { handle: "idle", driver: null, trace: [] }]);
    const text = renderBoardExport({ events, ledger });
    // `daemon board cost`: member, run, model, calls, tools, exit, killed, refused, input, cache write, cache read, output, cost.
    const cost = renderLedger(ledger).map((l) => l.trim().split(/ {2,}/));
    // A member's row has a value in every column, so its cells stand under the head's names.
    const shown = (first: string): string[] => {
      const r = cost.find((c) => c[0] === first && c[1] === "all")!;
      return ["calls", "input", "cache write", "cache read", "output", "cost"].map((name) => r[cost[0]!.indexOf(name)]!);
    };
    expect(cells(text, "@lead").slice(6)).toEqual(shown("@lead"));
    expect(cells(text, "@lead").slice(5)).toEqual(["1", "1", "1,234,567", "2,345", "34,567,890", "4,321", "$12.3457"]);
    expect(cells(text, "@w1").slice(6)).toEqual(shown("@w1"));
    expect(cells(text, "@idle")).toEqual(["@idle", "worker", "daemon", "`fake/small`", "no", "0", "0", "0", "0", "0", "0", "$0.0000"]);
    // The human's own session has no driver and no model of the board's.
    expect(cells(text, "@me")).toEqual(["@me", "client", "-", "-", "no", "0", "0", "0", "0", "0", "0", "$0.0000"]);
    // The total has no member's name in `board cost`: it is the row with the model column empty.
    const total = renderLedger(ledger).find((l) => l.startsWith("b1 "))!.trim().split(/ {2,}/);
    expect(cells(text, "Total").slice(5)).toEqual(["2", total[2]!, total[7]!, total[8]!, total[9]!, total[10]!, total[11]!]);
    expect(cells(text, "Total").slice(5)).toEqual(["2", "2", "1,235,567", "2,345", "34,568,889", "4,333", "$12.3457"]);
  });

  it("writes each job's command on one line in one cell, cut at 100 characters, and how the job ended", () => {
    const piped = "grep 'a\\|b' x | wc -l";
    const long = `echo ${"x".repeat(200)}`;
    const events = log([
      [clock(8, 0), created()],
      [clock(8, 0), ended(1, "w1", "npm test\n  npm run build")],
      [clock(8, 0), ended(2, "w1", piped, { exit_code: 2, ms: 40 })],
      [clock(8, 0), ended(3, "w1", "echo `date` ``x``")],
      [clock(8, 0), ended(4, "w1", long)],
      [clock(8, 0), ended(5, "w1", "sleep 9", { ended: "signalled", exit_code: null, signal: "SIGSEGV", ms: 900 })],
      [clock(8, 0), ended(6, "w1", "sleep 9", { ended: "stopped", exit_code: null, stopped_by: "lead", reason: "not | needed", ms: 31_500 })],
      [clock(8, 0), ended(7, "w1", "sleep 9", { ended: "timed_out", exit_code: null, stopped_by: "system", reason: "it ran past its time limit of 5000 ms", ms: 5100 })],
      [clock(8, 0), ended(8, "w1", "sleep 9", { ended: "lost", exit_code: null, reason: "the daemon was not running when it ended", ms: null })],
      [clock(8, 0), spawned(9, "lead", "sleep 300")],
    ]);
    const text = renderBoardExport({ events, ledger: noRuns() });
    const table = text.slice(text.indexOf("## Jobs")).split("\n").slice(2);
    expect(table).toEqual([
      "| Job | Member | Command | Ended | Exit code | Time |",
      "| --- | --- | --- | --- | ---: | ---: |",
      "| j1 | @w1 | `npm test npm run build` | exited | 0 | 1.2s |",
      // The `|` of the command is escaped, and the backslash before one of them is doubled so that it does not take the escape.
      "| j2 | @w1 | `grep 'a\\\\\\|b' x \\| wc -l` | exited | 2 | 0.0s |",
      // A span that ends with a backtick has a space at each end, which a reader drops.
      "| j3 | @w1 | ``` echo `date` ``x`` ``` | exited | 0 | 1.2s |",
      `| j4 | @w1 | \`echo ${"x".repeat(94)}…\` | exited | 0 | 1.2s |`,
      "| j5 | @w1 | `sleep 9` | killed by SIGSEGV | - | 0.9s |",
      "| j6 | @w1 | `sleep 9` | stopped by @lead | - | 31.5s |",
      "| j7 | @w1 | `sleep 9` | stopped at its time limit | - | 5.1s |",
      "| j8 | @w1 | `sleep 9` | not known | - | - |",
      "| j9 | @lead | `sleep 300` | running | - | - |",
    ]);
    // Every row has the six cells of its head: no `|` of a command ends a cell.
    for (const line of table) expect(line.replace(/\\\\/g, "").split(/(?<!\\)\|/).length, line).toBe(8);
  });

  it("leaves out a job's output and log, and what a member's options hold beside its model", () => {
    const events = log([
      [clock(8, 0), created()],
      [clock(8, 0), member("w1", "worker", { model: "fake/small", options: { effort: "high", worktree: { repo: "/work/proj", branch: "daemon/b1-w1", path: "/state/worktrees/b1/w1", base: "abc123" }, later: "dhm_from-a-newer-build" } })],
      [clock(8, 1), spawned(1, "w1", "env")],
      [clock(8, 2), ended(1, "w1", "env", { tail: "DAEMON_TOKEN=dhm_secret\nOPENROUTER_API_KEY=sk-secret\n", log: "/state/jobs/b1/j1.log", reason: "said by someone" })],
    ]);
    const text = renderBoardExport({ events, ledger: noRuns() });
    for (const absent of ["dhm_", "sk-secret", "DAEMON_TOKEN", "/state/", "said by someone", "4321", "high", "abc123"]) expect(text, absent).not.toContain(absent);
    expect(cells(text, "j1")).toEqual(["j1", "@w1", "`env`", "exited", "0", "1.2s"]);
  });
});
