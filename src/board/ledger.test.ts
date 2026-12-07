import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { TraceEnvelope, TraceEvent } from "../proto/board.js";
import type { Usage } from "../proto/events.js";
import { renderLedger } from "../cli/board.js";
import { boardLedger, memberRuns } from "./ledger.js";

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

  it("counts a compaction's call, and a row with only a cost as no call", () => {
    const t = trace("w1", [
      [1000, started(1)],
      [1100, { type: "compacted", run: 1, summary: "s", model: "m", usage: usage(900, 0, 0, 40, 30), tokens_before: 900 }],
      [1200, said(1, usage(0, 0, 0, 0, 70))],
    ]);
    const [r] = memberRuns({ handle: "w1", driver: "daemon", trace: t });
    expect(r).toMatchObject({ calls: 1, input: 900, output: 40, cost_usd_micros: 100, compactions: 1 });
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
    expect(table[0]).toMatch(/^member\s+run\s+model\s+calls\s+tools\s+failed\s+input\s+cache write\s+cache read\s+output\s+cost\s+time\s+outcome$/);
    expect(table.at(-1)).toMatch(/^b1\s+all\s+15\s+0\s+0\s+30\s+57,449\s+396,639\s+\d+\s+\$0\.0169\s+[\d.]+s\s+5 runs$/);
  });
});
