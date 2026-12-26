import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BoardLedgerSchema, type TraceEnvelope, type TraceEvent } from "../proto/board.js";
import type { Usage } from "../proto/events.js";
import { renderLedger } from "../cli/board.js";
import { boardLedger, failureKind, memberRuns, onlyReads, startsWithCd } from "./ledger.js";

const usage = (input: number, cache_write: number, cache_read: number, output: number, cost = 0): Usage => ({
  input,
  output,
  cache_read,
  cache_write,
  reasoning: 0,
  cost_usd_micros: cost,
});

function trace(handle: string, events: [number, TraceEvent][]): TraceEnvelope[] {
  return events.map(([at_ms, event], i) => ({ board: 1, handle, seq: i + 1, at_ms, event }));
}

const started = (run: number, kind: "notified" | "resumed" = "notified"): TraceEvent => ({
  type: "run_started",
  run,
  from_board_seq: 0,
  to_board_seq: 1,
  trigger: { kind, seq: 1, from: "human" },
});
const said = (run: number, u: Usage, model = "claude/haiku"): TraceEvent => ({ type: "assistant_message", run, model, content: [], usage: u, stop: "end_turn" });

describe("the board ledger", () => {
  it("sums each run's calls, tokens, cost and time, and each member's and the board's", () => {
    const lead = trace("lead", [
      [1000, started(1)],
      [1100, said(1, usage(2, 100, 1000, 5))],
      [1150, { type: "tool_result", call_id: "a", cell: 0, content: [], is_error: true, ms: 1 }],
      [1160, { type: "tool_result", call_id: "b", cell: 0, content: [], is_error: false, ms: 1 }],
      [1200, said(1, usage(2, 10, 1100, 7, 400))],
      [1500, { type: "run_settled", run: 1, reason: "done", cursor: 1 }],
    ]);
    const w1 = trace("w1", [
      [2000, started(1)],
      [2100, said(1, usage(3, 50, 500, 9, 250), "claude/sonnet")],
      [2600, { type: "run_settled", run: 1, reason: "error", error: "boom", cursor: 1 }],
    ]);
    const l = boardLedger(1, [{ handle: "lead", driver: "claude", trace: lead }, { handle: "w1", driver: "claude", trace: w1 }]);
    expect(l.runs.map((r) => [r.handle, r.run, r.calls, r.input, r.cache_write, r.cache_read, r.output, r.cost_usd_micros, r.duration_ms, r.outcome])).toEqual([
      ["lead", 1, 2, 4, 110, 2100, 12, 400, 500, "done"],
      ["w1", 1, 1, 3, 50, 500, 9, 250, 600, "error"],
    ]);
    expect(l.members.map((m) => [m.handle, m.model, m.runs, m.cost_usd_micros])).toEqual([
      ["lead", "claude/haiku", 1, 400],
      ["w1", "claude/sonnet", 1, 250],
    ]);
    expect(l.runs.map((r) => [r.tool_calls, r.failed_calls])).toEqual([[2, 1], [0, 0]]);
    expect(l.total).toMatchObject({ runs: 2, calls: 3, tool_calls: 2, failed_calls: 1, input: 7, cache_write: 160, cache_read: 2600, output: 21, cost_usd_micros: 650, duration_ms: 1100, errors: 1 });
  });

  it("splits failed calls by kind, and counts how the shell was used", () => {
    const call = (id: string, name: string, args: Record<string, unknown>): TraceEvent => ({
      type: "assistant_message",
      run: 1,
      model: "claude/haiku",
      content: [{ type: "tool_call", id, code: `$daemon-native ${JSON.stringify({ name, args })}` }],
      usage: usage(0, 0, 0, 0),
      stop: "tool_use",
    });
    const result = (id: string, text: string, is_error: boolean, ms = 5): TraceEvent => ({ type: "tool_result", call_id: id, cell: 0, content: [{ type: "text", text }], is_error, ms });
    const w1 = trace("w1", [
      [1000, started(1)],
      [1010, call("a", "Bash", { command: "cd /work && cat README.md | head -5" })],
      [1020, result("a", "# readme", false)],
      [1030, call("b", "Bash", { command: "npm test" })],
      [1040, result("b", "Exit code 1\n1 failing", true)],
      [1050, call("c", "Bash", { command: "npm test" })], // the same command again
      [1060, result("c", "Command timed out after 2m 0s", true, 120_000)],
      [1070, call("d", "board_post", {})],
      [1080, result("d", "EINVALID: thread is needed", true)],
      [1090, call("e", "Edit", { file_path: "a", old_string: "x", new_string: "y" })],
      [1100, result("e", "<tool_use_error>String to replace not found</tool_use_error>", true)],
      [2000, { type: "run_settled", run: 1, reason: "done", cursor: 1 }],
    ]);
    // A daemon-driver member: its shell says `exit 3`, and it repeats the other member's command.
    const w2 = trace("w2", [
      [3000, started(1)],
      [3010, call("f", "shell", { command: "npm test" })],
      [3020, result("f", "exit 3\nstderr:\nboom", true)],
      [3030, call("g", "shell", { command: "sleep 300" })],
      [3040, result("g", "exit none (killed after 200 ms), timedOut: true", true)],
      // Calls made from one Code Mode script: recorded together when it ends, 90 s after the row before.
      [93_040, call("h", "Bash", { command: "ls src && rg -n TODO src" })],
      [93_040, result("h", "src", false, 0)],
      [93_040, call("i", "Bash", { command: "sed -i s/a/b/ src/x.mjs" })],
      [93_040, result("i", "", false, 0)],
      [94_000, { type: "run_settled", run: 1, reason: "done", cursor: 1 }],
    ]);
    const l = boardLedger(1, [{ handle: "w1", driver: "claude", trace: w1 }, { handle: "w2", driver: "daemon", trace: w2 }]);
    const kinds = (t: { failed_calls: number; failed_exit: number; failed_killed: number; failed_refused: number }): number[] => [t.failed_calls, t.failed_exit, t.failed_killed, t.failed_refused];
    const shell = (t: { shell_calls: number; shell_reads: number; shell_cd: number; shell_long: number; shell_repeats: number }): number[] => [t.shell_calls, t.shell_reads, t.shell_cd, t.shell_long, t.shell_repeats];
    expect(l.runs.map(kinds)).toEqual([[4, 1, 1, 2], [2, 1, 1, 0]]);
    expect(l.runs.map(shell)).toEqual([[3, 1, 1, 1, 1], [4, 1, 0, 1, 1]]);
    expect(kinds(l.total)).toEqual([6, 2, 2, 2]);
    expect(shell(l.total)).toEqual([7, 2, 1, 2, 2]);
    // Alone, the second member has not seen `npm test` before.
    expect(memberRuns({ handle: "w2", driver: "daemon", trace: w2 })[0]!.shell_repeats).toBe(0);
    expect(renderLedger(l).at(-1)).toBe("shell: 7 commands; 2 only read or search; 1 start with cd; 2 ran over 60 s; 2 repeat an earlier one");
  });

  it("10. takes a shell command's time from its job: a script's commands each have their own, and one that went on in the background counts by how long it ran", () => {
    const call = (id: string, command: string): TraceEvent => ({
      type: "assistant_message",
      run: 1,
      model: "claude/haiku",
      content: [{ type: "tool_call", id, code: `$daemon-native ${JSON.stringify({ name: "Bash", args: { command } })}` }],
      usage: usage(0, 0, 0, 0),
      stop: "tool_use",
    });
    const result = (id: string, text: string): TraceEvent => ({ type: "tool_result", call_id: id, cell: 0, content: [{ type: "text", text }], is_error: false, ms: 0 });
    // One Code Mode script with four commands: its calls are recorded together when it ends, 90 s after the row before.
    const t = trace("w1", [
      [1000, started(1)],
      [91_000, call("a", "ls src")],
      [91_000, result("a", "exit 0, 0.0s, cwd /w\nsrc")],
      [91_000, call("b", "npm test")],
      [91_000, result("b", "exit none (still running), 25.0s, cwd /w\n[the daemon moved this command to the background as job j2 after waiting 25.0s")],
      [91_000, call("c", "npm run build")],
      [91_000, result("c", "exit none (still running), 0.0s, cwd /w\n[job j3 was started in the background")],
      [91_000, call("d", "npm test")],
      [91_000, result("d", "exit none (still running), 25.0s, cwd /w\n[joined job j2")],
      [92_000, { type: "run_settled", run: 1, reason: "done", cursor: 1 }],
    ]);
    const jobs = [
      { command: "ls src", spawned_ms: 1100, ended: true, ms: 12 },
      { command: "npm test", spawned_ms: 1200, ended: true, ms: 75_000 }, // moved at 25 s, ended in the background at 75 s
      { command: "npm run build", spawned_ms: 80_000, ended: false, ms: null }, // still running
    ];
    const long = (m: Parameters<typeof memberRuns>[0], now: number): number[] => memberRuns(m, now).map((r) => r.shell_long);
    const w1 = { handle: "w1", driver: "claude", trace: t };
    // Read from the trace alone, the script's 90 s go to its first command, the quick `ls`.
    expect(long(w1, 95_000)).toEqual([1]);
    // From the jobs: `npm test` ran 75 s; the build has run 15 s; the second `npm test` joined and started nothing.
    expect(memberRuns({ ...w1, jobs }, 95_000)[0]).toMatchObject({ shell_calls: 4, shell_long: 1, shell_repeats: 1 });
    // The build is still running a minute later: it counts now.
    expect(long({ ...w1, jobs }, 141_000)).toEqual([2]);
    // A job whose end nobody saw has no time, and one that started after the result is another call's.
    const lost = jobs.map((j) => (j.command === "ls src" ? j : { ...j, ended: true, ms: null }));
    expect(long({ ...w1, jobs: lost }, 500_000)).toEqual([0]);
    // A call with no job keeps the trace's measure: here the first call, whose job started only after its result.
    expect(long({ ...w1, jobs: [{ command: "ls src", spawned_ms: 91_001, ended: true, ms: 70_000 }] }, 95_000)).toEqual([1]);
    expect(boardLedger(1, [{ ...w1, jobs }], 95_000).total.shell_long).toBe(1);
  });

  it("knows a command that only reads, one that starts with cd, and how a call failed", () => {
    for (const c of ["cat a", "cd src && rg -n foo . | head -20", "ls -la; find . -name '*.ts'", "sed -n 1,20p a.ts", "grep -rn x src 2>/dev/null", "tail -5 log > /dev/null"]) expect(onlyReads(c), c).toBe(true);
    for (const c of ["npm test", "cat a > b", "sed -i s/a/b/ f", "find . -delete", "ls && rm -rf x", "cd src", "echo hi | cat", "find . -exec rm {} ;"]) expect(onlyReads(c), c).toBe(false);
    expect(startsWithCd("cd '/a b/c' && npm test")).toBe(true);
    expect(startsWithCd("cd /a/b; ls")).toBe(false);
    expect(startsWithCd("npm test && cd x")).toBe(false);
    expect(failureKind("Bash", "Exit code 2\nls: cannot access")).toBe("failed_exit");
    expect(failureKind("shell", "exit 127\nstderr:")).toBe("failed_exit");
    expect(failureKind("shell", "exit none (killed)")).toBe("failed_killed");
    expect(failureKind("Bash", "Command timed out after 2m")).toBe("failed_killed");
    expect(failureKind("Read", "File does not exist.")).toBe("failed_refused");
    expect(failureKind(null, "anything")).toBe("failed_refused");
  });

  it("shows an open run as running, an interrupted one with what it spent, a resumed and a held one", () => {
    const t = trace("w1", [
      [1000, started(1)],
      [1100, said(1, usage(1, 1, 1, 1, 10))],
      [1200, { type: "run_settled", run: 1, reason: "interrupted" }],
      [2000, started(2, "resumed")],
      [2100, { type: "model_switched", run: 2, from: "a", to: "b", error: "quota" }],
      [2200, { type: "run_settled", run: 2, reason: "error", error: "usage limit", held_through: 4 }],
      [3000, started(3)],
      [3100, said(3, usage(5, 0, 0, 2))],
    ]);
    const l = boardLedger(1, [{ handle: "w1", driver: "daemon", trace: t }], 4000);
    expect(l.runs.map((r) => [r.run, r.outcome, r.resumed, r.model_switches, r.duration_ms, r.cost_usd_micros])).toEqual([
      [1, "interrupted", false, 0, 200, 10],
      [2, "held", true, 1, 200, 0],
      [3, "running", false, 0, null, 0],
    ]);
    expect(l.total).toMatchObject({ runs: 3, interrupted: 1, held: 1, running: 1, resumed: 1, duration_ms: 200 + 200 + 1000 });
  });

  it("says that a Claude Code run stopped before its result has no reported cost, and nothing of the kind for any other run", () => {
    // Claude Code says what a turn cost only in its result: a run cut before one has tokens and cost 0.
    const cut = [
      [1000, started(1)],
      [1100, said(1, usage(2, 100, 1000, 5))],
      [1200, { type: "run_settled", run: 1, reason: "interrupted" }],
      [2000, started(2)],
      [2100, said(2, usage(2, 10, 1100, 7, 400))],
      [2200, { type: "run_settled", run: 2, reason: "done", cursor: 1 }],
      [3000, started(3)],
      [3100, { type: "run_settled", run: 3, reason: "interrupted" }], // cut before any reply: nothing was spent that the trace knows of
      [4000, started(4)],
      [4100, said(4, usage(3, 0, 1200, 1))], // going: its result has not come yet
    ] satisfies [number, TraceEvent][];
    const l = boardLedger(1, [
      { handle: "lead", driver: "claude", trace: trace("lead", cut) },
      { handle: "w1", driver: "daemon", trace: trace("w1", cut) }, // a daemon member's cost is its provider's, on each reply: 0 is what was said
    ], 5000);
    expect(l.runs.filter((r) => r.handle === "lead").map((r) => [r.run, r.outcome, r.cost_usd_micros, r.cost_unreported])).toEqual([
      [1, "interrupted", 0, true],
      [2, "done", 400, false],
      [3, "interrupted", 0, false],
      [4, "running", 0, false],
    ]);
    expect(l.runs.filter((r) => r.handle === "w1").map((r) => r.cost_unreported)).toEqual([false, false, false, false]);
    expect(l.total).toMatchObject({ runs: 8, cost_unreported: 1, cost_usd_micros: 800 });
    const table = renderLedger(l);
    expect(table.find((line) => /^@lead +1 /.test(line))).toMatch(/interrupted, cost not reported$/);
    expect(table.filter((line) => line.includes("cost not reported"))).toHaveLength(2); // the run's line and the board's
    expect(table.find((line) => line.startsWith("b1 "))).toMatch(/1 with cost not reported$/);
    // A ledger from a daemon that does not say it yet reads as "reported".
    const old = JSON.parse(JSON.stringify(l)) as { runs: Record<string, unknown>[]; total: Record<string, unknown> };
    for (const r of old.runs) delete r["cost_unreported"];
    delete old.total["cost_unreported"];
    const read = BoardLedgerSchema.parse(old);
    expect([read.runs.some((r) => r.cost_unreported), read.total.cost_unreported]).toEqual([false, 0]);
  });

  it("counts a compaction's call, and a row with only a cost as no call", () => {
    const t = trace("w1", [
      [1000, started(1)],
      [1100, { type: "compacted", run: 1, summary: "s", model: "m", usage: usage(900, 0, 0, 40, 30), tokens_before: 900 }],
      [1200, said(1, usage(0, 0, 0, 0, 70))],
    ]);
    const [r] = memberRuns({ handle: "w1", driver: "daemon", trace: t });
    expect(r).toMatchObject({ calls: 1, input: 900, output: 40, cost_usd_micros: 100, compactions: 1 });
  });

  it("says how much each call gave the model to read: the last call's size, and the largest", () => {
    // usage(input, cache write, cache read, output): a call's prompt is the first three together.
    const lead = trace("lead", [
      [1000, started(1)],
      [1100, said(1, usage(100, 400, 0, 10))], // 500
      [1200, said(1, usage(20, 80, 500, 10))], // 600
      [1300, { type: "run_settled", run: 1, reason: "done", cursor: 1 }],
      [2000, started(2)],
      [2100, said(2, usage(30, 70, 800, 10))], // 900
      [2200, { type: "compacted", run: 2, summary: "s", model: "m", usage: usage(50, 0, 900, 40), tokens_before: 950 }], // 950: the call that compacts
      [2300, said(2, usage(120, 180, 0, 10))], // 300: small again
      [2400, said(2, usage(0, 0, 0, 0, 5))], // a row with only a cost is no call
      [2500, { type: "run_settled", run: 2, reason: "done", cursor: 2 }],
      [3000, started(3)], // a run with no call yet
    ]);
    const w1 = trace("w1", [
      [1500, started(1)],
      [1600, said(1, usage(10, 0, 40, 5))], // 50
    ]);
    const l = boardLedger(1, [
      { handle: "lead", driver: "daemon", trace: lead },
      { handle: "w1", driver: "daemon", trace: w1 },
      { handle: "idle", driver: "daemon", trace: [] },
    ]);
    expect(l.runs.map((r) => [r.handle, r.run, r.prompt_last, r.prompt_max])).toEqual([
      ["lead", 1, 600, 600],
      ["w1", 1, 50, 50],
      ["lead", 2, 300, 950],
      ["lead", 3, 0, 0],
    ]);
    // A member: its last run that says a prompt's size, and the largest of all its runs.
    expect(l.members.map((m) => [m.handle, m.prompt_last, m.prompt_max])).toEqual([
      ["lead", 300, 950],
      ["w1", 50, 50],
    ]);
    expect(l.total).not.toHaveProperty("prompt_last");

    const table = renderLedger(l);
    const cells = (line: string): string[] => line.trim().split(/\s{2,}/);
    const prompt = cells(table[0]!).indexOf("prompt");
    expect(cells(table[0]!).slice(prompt - 1, prompt + 2)).toEqual(["output", "prompt", "cost"]);
    // Every number column is as wide as its widest cell, so a row's cells line up with the head's.
    const at = table[0]!.indexOf("prompt") + "prompt".length;
    const column = (line: string): string => line.slice(0, at).trim().split(/\s+/).at(-1)!;
    expect(table.slice(1, 5).map(column)).toEqual(["600", "50", "300", "0"]);
    expect(table.slice(5, 7).map(column)).toEqual(["300", "50"]); // each member's row
    expect(table[7]!.slice(table[0]!.indexOf("prompt"), at).trim()).toBe(""); // the board's row has none
    expect(table.at(-2)).toBe("largest prompt: @lead 950");
  });

  it("takes a prompt's size only from a row that is one model call", () => {
    // A Claude Code turn's calls that had no line of their own come as one row with their tokens
    // together and no message id: thousands of tokens that no single call read.
    const named = (run: number, u: Usage, id: string): TraceEvent => ({ ...said(run, u), message_id: id });
    const t = trace("lead", [
      [1000, started(1)],
      [1100, named(1, usage(10, 90, 400, 5), "m1")], // 500
      [1200, said(1, usage(30, 270, 2700, 0))], // 3,000 over several calls
      [1300, { type: "run_settled", run: 1, reason: "done", cursor: 1 }],
      [2000, started(2)],
      [2100, said(2, usage(40, 360, 3600, 0))], // a run with no named call at all
    ]);
    const claude = boardLedger(1, [{ handle: "lead", driver: "claude", trace: t }]);
    expect(claude.runs.map((r) => [r.run, r.calls, r.prompt_last, r.prompt_max])).toEqual([
      [1, 2, 500, 500],
      [2, 1, 0, 0],
    ]);
    // The member's size is the last one known, not the 0 of the run that says none.
    expect(claude.members[0]).toMatchObject({ prompt_last: 500, prompt_max: 500 });
    // A daemon member's every row is one call of the provider.
    const daemon = boardLedger(1, [{ handle: "lead", driver: "daemon", trace: t }]);
    expect(daemon.runs.map((r) => [r.run, r.prompt_last, r.prompt_max])).toEqual([
      [1, 3000, 3000],
      [2, 4000, 4000],
    ]);
  });

  it("reads a ledger from a daemon that does not count prompt sizes yet, as zeros", () => {
    const t = trace("lead", [
      [1000, started(1)],
      [1100, said(1, usage(100, 400, 0, 10))],
    ]);
    const counted = boardLedger(1, [{ handle: "lead", driver: "daemon", trace: t }]);
    expect(counted.runs[0]).toMatchObject({ prompt_last: 500, prompt_max: 500 });
    // As an older daemon sends it: the same ledger without the two fields.
    const without = (o: object): object => Object.fromEntries(Object.entries(o).filter(([k]) => k !== "prompt_last" && k !== "prompt_max"));
    const read = BoardLedgerSchema.parse({ ...counted, runs: counted.runs.map(without), members: counted.members.map(without) });
    expect(read.runs[0]).toMatchObject({ calls: 1, input: 100, prompt_last: 0, prompt_max: 0 });
    expect(read.members[0]).toMatchObject({ prompt_last: 0, prompt_max: 0 });
    const table = renderLedger(read);
    expect(table[0]).toMatch(/\soutput\s+prompt\s+cost\s/);
    expect(table.some((line) => line.startsWith("largest prompt"))).toBe(false);
  });

  it("has no line of largest prompts when no member's context was ever larger than it is now", () => {
    const t = trace("lead", [
      [1000, started(1)],
      [1100, said(1, usage(100, 400, 0, 10))],
      [1200, said(1, usage(20, 80, 500, 10))],
    ]);
    const table = renderLedger(boardLedger(1, [{ handle: "lead", driver: "daemon", trace: t }]));
    expect(table.some((line) => line.startsWith("largest prompt"))).toBe(false);
    expect(table.at(-1)).toMatch(/^shell: /);
  });

  it("leaves out the tokens of a call that an older trace recorded twice, and keeps its cost", () => {
    const t = trace("lead", [
      [1000, started(1)],
      [1100, said(1, usage(2, 1512, 28689, 25))],
      [1150, said(1, usage(2, 1512, 28689, 25, 9))], // the same call's second tool call, written again
      [1200, said(1, usage(2, 638, 30201, 4))],
    ]);
    const [r] = memberRuns({ handle: "lead", driver: "claude", trace: t });
    expect(r).toMatchObject({ calls: 2, input: 4, cache_write: 2150, cache_read: 58890, output: 29, cost_usd_micros: 9 });
    // Rows that name their model call are taken as written, and so are a daemon member's.
    const named = t.map((env) => (env.event.type === "assistant_message" ? { ...env, event: { ...env.event, message_id: `m${env.seq}` } } : env));
    expect(memberRuns({ handle: "lead", driver: "claude", trace: named })[0]).toMatchObject({ calls: 3, cache_read: 87579 });
    expect(memberRuns({ handle: "lead", driver: "daemon", trace: t })[0]).toMatchObject({ calls: 3, cache_read: 87579 });
  });

  it("reads the recorded baseline board as it was worked out by hand", () => {
    // The usage rows of a real board (Claude Code driver, a lead and two workers), recorded before
    // each call was counted once: 19 rows for 15 calls.
    const file = fileURLToPath(new URL("../../test/fixtures/baseline-claude-trace.json", import.meta.url));
    const traces = JSON.parse(readFileSync(file, "utf8")) as Record<string, TraceEnvelope[]>;
    const l = boardLedger(1, Object.entries(traces).map(([handle, t]) => ({ handle, driver: "claude", trace: t })));
    expect(l.runs.map((r) => [r.handle, r.run, r.calls, r.input, r.cache_write, r.cache_read, r.cost_usd_micros])).toEqual([
      ["lead", 1, 5, 10, 20799, 131909, 6200],
      ["w1", 1, 3, 6, 17797, 68055, 4430],
      ["w2", 1, 3, 6, 17818, 68000, 4439],
      ["lead", 2, 1, 2, 203, 31817, 379],
      ["lead", 3, 3, 6, 832, 96858, 1409],
    ]);
    expect(l.total).toMatchObject({ runs: 5, calls: 15, input: 30, cache_write: 57449, cache_read: 396639, cost_usd_micros: 16857 });
    const table = renderLedger(l);
    expect(table[0]).toMatch(/^member\s+run\s+model\s+calls\s+tools\s+exit\s+killed\s+refused\s+input\s+cache write\s+cache read\s+output\s+prompt\s+cost\s+time\s+outcome$/);
    expect(table.at(-1)).toMatch(/^shell: 0 commands; 0 only read or search; 0 start with cd; 0 ran over 60 s; 0 repeat an earlier one$/);
    expect(table.find((line) => line.startsWith("b1 "))).toMatch(/^b1\s+all\s+15\s+0\s+0\s+0\s+0\s+30\s+57,449\s+396,639\s+\d+\s+\$0\.0169\s+[\d.]+s\s+5 runs$/);
  });
});
