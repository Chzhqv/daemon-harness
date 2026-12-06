import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { INTERRUPTED_TEXT } from "../agent/context.js";
import { isBusy, nativeToolCall, type Envelope, type Event } from "../proto/events.js";
import { EventLog } from "../store/event-log.js";
import { deriveState } from "./derive.js";
import { recoverThread } from "./recovery.js";

let dir: string;
let counter = 0;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "recovery-test-"));
  counter = 0;
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const usage = { input: 10, output: 5, cache_read: 0, cache_write: 0, reasoning: 0, cost_usd_micros: 0 };
const result = (id: string): Event => ({
  type: "tool_result",
  call_id: id,
  cell: 0,
  content: [{ type: "text", text: "ok" }],
  is_error: false,
  ms: 3,
});

/** A complete, real-shaped run: 9 events. */
const FULL: Event[] = [
  { type: "status", status: { state: "running", run: 1, since: 1 } },
  {
    type: "user_message",
    from: { kind: "user" },
    delivery: "auto",
    hops: 0,
    content: [{ type: "text", text: "go" }],
  },
  { type: "run_started", run: 1, cause: { kind: "user" } },
  {
    type: "assistant_message",
    run: 1,
    model: "m",
    content: [{ type: "text", text: "two calls" }, nativeToolCall("c1", "shell", {}), nativeToolCall("c2", "shell", {})],
    usage,
    stop: "tool_use",
  },
  result("c1"),
  result("c2"),
  { type: "assistant_message", run: 1, model: "m", content: [{ type: "text", text: "done" }], usage, stop: "end_turn" },
  { type: "run_settled", run: 1, reason: "done" },
  { type: "status", status: { state: "idle" } },
];

function lines(events: readonly Event[]): string[] {
  return events.map((event, i) =>
    JSON.stringify({ thread: 1, seq: i + 1, at_ms: 100 + i, event } satisfies Envelope),
  );
}

async function fileWith(text: string): Promise<string> {
  const file = join(dir, `log-${++counter}.jsonl`);
  await writeFile(file, text);
  return file;
}

async function fileOfPrefix(events: readonly Event[], k: number): Promise<string> {
  const ls = lines(events.slice(0, k));
  return fileWith(ls.length === 0 ? "" : `${ls.join("\n")}\n`);
}

function types(log: EventLog): string[] {
  return log.envelopes().map((e) => e.event.type);
}

function expectSettled(log: EventLog): void {
  const d = deriveState(log.envelopes());
  expect(isBusy(d.status)).toBe(false);
  expect(d.openRun).toBeNull();
  expect(d.unansweredCalls).toEqual([]);
  log.read(0).forEach((raw, i) => expect(raw["seq"]).toBe(i + 1));
}

/** Recovers the file, checks every invariant and that recovery is idempotent, also across a reopen. */
function recoverAndCheck(file: string): { first: ReturnType<typeof recoverThread>; before: number; log: EventLog } {
  const log = EventLog.open(file, 1);
  const before = log.head;
  const first = recoverThread(log);
  expect(log.head).toBe(before + first.appended);
  expectSettled(log);
  expect(recoverThread(log)).toEqual({ interrupted: null, appended: 0 });
  const head = log.head;
  log.close();

  const again = EventLog.open(file, 1);
  expect(again.head).toBe(head);
  expect(recoverThread(again)).toEqual({ interrupted: null, appended: 0 });
  expectSettled(again);
  again.close();
  return { first, before, log: EventLog.open(file, 1) };
}

describe("recoverThread: every prefix of a complete run", () => {
  for (let k = 0; k <= FULL.length; k++) {
    it(`prefix of ${k} events ends settled and idempotent`, async () => {
      const file = await fileOfPrefix(FULL, k);
      const { log } = recoverAndCheck(file);
      log.close();
    });
  }

  async function appendedTypes(k: number): Promise<{ events: Event[]; interrupted: number | null }> {
    const file = await fileOfPrefix(FULL, k);
    const { first, before, log } = recoverAndCheck(file);
    const events = log.envelopes().slice(before).map((e) => e.event);
    log.close();
    return { events, interrupted: first.interrupted };
  }

  it("after run_started: run_settled interrupted, then status interrupted", async () => {
    const { events, interrupted } = await appendedTypes(3);
    expect(interrupted).toBe(1);
    expect(events).toEqual([
      { type: "run_settled", run: 1, reason: "interrupted" },
      { type: "status", status: { state: "interrupted" } },
    ]);
  });

  it("after the assistant message with two calls: one synthetic result per call, in call order", async () => {
    const { events } = await appendedTypes(4);
    expect(events.map((e) => e.type)).toEqual(["tool_result", "tool_result", "run_settled", "status"]);
    expect(events.map((e) => (e.type === "tool_result" ? e.call_id : null))).toEqual(["c1", "c2", null, null]);
  });

  it("after the first tool_result: exactly one synthetic result, for the second call", async () => {
    const { events } = await appendedTypes(5);
    expect(events).toEqual([
      {
        type: "tool_result",
        call_id: "c2",
        cell: 0,
        content: [{ type: "text", text: INTERRUPTED_TEXT }],
        is_error: true,
        ms: 0,
      },
      { type: "run_settled", run: 1, reason: "interrupted" },
      { type: "status", status: { state: "interrupted" } },
    ]);
  });

  it("after run_settled done: only status idle", async () => {
    const { events, interrupted } = await appendedTypes(8);
    expect(interrupted).toBeNull();
    expect(events).toEqual([{ type: "status", status: { state: "idle" } }]);
  });

  it("between status running and run_started: status interrupted only", async () => {
    for (const k of [1, 2]) {
      const { events, interrupted } = await appendedTypes(k);
      expect(interrupted).toBeNull();
      expect(events).toEqual([{ type: "status", status: { state: "interrupted" } }]);
    }
  });

  it("the complete log gets nothing", async () => {
    expect(await appendedTypes(FULL.length)).toEqual({ events: [], interrupted: null });
  });

  it("an error settle with a busy status goes to idle", async () => {
    const events: Event[] = [...FULL.slice(0, 3), { type: "run_settled", run: 1, reason: "error", error: "boom" }];
    const file = await fileOfPrefix(events, events.length);
    const { log } = recoverAndCheck(file);
    expect(log.envelopes().at(-1)?.event).toEqual({ type: "status", status: { state: "idle" } });
    log.close();
  });
});

describe("recoverThread: crash during recovery", () => {
  it("every prefix of a recovered file (also cut inside a line) recovers cleanly", async () => {
    const file = await fileOfPrefix(FULL, 4);
    const log = EventLog.open(file, 1);
    recoverThread(log);
    log.close();
    const full = await readFile(file, "utf8");
    const all = full.split("\n").filter((l) => l !== "");
    expect(all.length).toBe(4 + 2 + 2);

    for (let k = 4; k <= all.length; k++) {
      const clean = await fileWith(`${all.slice(0, k).join("\n")}\n`);
      recoverAndCheck(clean).log.close();
    }
    // a prefix cut inside run_settled interrupted, and inside the status after it
    for (const k of [6, 7]) {
      const next = all[k]!;
      const torn = await fileWith(`${all.slice(0, k).join("\n")}\n${next.slice(0, Math.floor(next.length / 2))}`);
      const { log: after } = recoverAndCheck(torn);
      const d = deriveState(after.envelopes());
      expect(d.status).toEqual({ state: "interrupted" });
      expect(d.lastSettled).toBe("interrupted");
      after.close();
    }
  });
});

describe("recoverThread: other log shapes", () => {
  it("tolerates an unknown event type in the log", async () => {
    const ls = lines(FULL.slice(0, 5));
    ls.splice(
      3,
      0,
      JSON.stringify({ thread: 1, seq: 4, at_ms: 1, event: { type: "from_the_future", x: 1 } }),
    );
    // renumber so the seqs stay gapless
    const renumbered = ls.map((l, i) => JSON.stringify({ ...JSON.parse(l), seq: i + 1 }));
    const file = await fileWith(`${renumbered.join("\n")}\n`);
    const { log } = recoverAndCheck(file);
    expect(log.head).toBe(6 + 3);
    expect(log.read(0)[3]).toMatchObject({ event: { type: "from_the_future" } });
    expect(types(log).slice(-3)).toEqual(["tool_result", "run_settled", "status"]);
    log.close();
  });

  it("a run number continues across restart", async () => {
    const file = await fileOfPrefix(FULL, 3);
    const first = EventLog.open(file, 1);
    recoverThread(first);
    expect(deriveState(first.envelopes()).nextRun).toBe(2);
    first.close();
    const second = EventLog.open(file, 1);
    expect(deriveState(second.envelopes()).nextRun).toBe(2);
    second.close();
  });
});
