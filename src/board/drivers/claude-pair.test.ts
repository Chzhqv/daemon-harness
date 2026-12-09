/**
 * Part 8b, B to D. The mechanisms under the pair recipe hold together, with Claude Code members: a
 * lead starts a reviewer and a builder with member_spawn, both briefed in #general (where
 * member_spawn posts each brief). The builder's post wakes the reviewer and the reviewer's answer only the builder (B); a lead
 * that awaits both is started once, by the approved result, and one that awaits the builder alone at
 * the first handoff, as the recipe warns (C); the builder is not retired as idle while its post still
 * waits for the reviewer (D).
 *
 * The fake `claude` (test/helpers/fake-claude.mjs) calls board tools the way the member plugin does.
 * A member that must not go on yet waits in a command for a file the test writes (`gate`). The
 * reviewer is spawned first: with no wake delay its first run, for its brief, has started before the
 * builder exists, and with one (C) the builder waits at a gate until that run has ended. Either way
 * the builder's post comes after that run's range, and starts a run of its own.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ClaudeDriverConfig, ResolvedModel } from "../../config.js";
import { openMemberApi, type MemberApi } from "../../daemon/member-api.js";
import { MemberTokens } from "../../daemon/tokens.js";
import { Jobs } from "../../jobs/jobs.js";
import { statePaths, type StatePaths } from "../../paths.js";
import type { BoardEvent, WaitEndedEvent } from "../../proto/board.js";
import type { BoardRuntime } from "../board.js";
import { BoardHub } from "../hub.js";
import { BoardStore } from "../store.js";
import { NO_WAKE_DELAY } from "../../../test/helpers/wake-delay.js";

const FAKE = fileURLToPath(new URL("../../../test/helpers/fake-claude.mjs", import.meta.url));

let root: string;
let work: string;
let paths: StatePaths;
let store: BoardStore;
let api: MemberApi;
let tokens: MemberTokens;
let scenario: string;
let log: string;
let claudeConfig: ClaudeDriverConfig;
const hubs: BoardHub[] = [];

async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * A hub with Claude Code members. `wakeDelayMs`: a wake by agent posts alone waits that long, as the
 * daemon's own delay does (2 s), so a handoff leaves a gap in which the next member's wake is due and
 * its run not started; without it, that run starts at once. `idleRetireMs` shortens the idle window,
 * and then its check is started.
 */
function openHub(o: { wakeDelayMs?: number; idleRetireMs?: number } = {}): BoardHub {
  const { idleRetireMs } = o;
  const h = new BoardHub({
    ...NO_WAKE_DELAY,
    ...(o.wakeDelayMs !== undefined ? { agentWakeDelayMs: o.wakeDelayMs, agentWakeDelayMaxMs: o.wakeDelayMs } : {}),
    ...(idleRetireMs !== undefined ? { idleRetireMs } : {}),
    store,
    paths,
    logMessage: () => {},
    resolveModel: (): ResolvedModel => ({ id: "fake/fake-model", provider: { id: "fake", url: "http://127.0.0.1:9" }, upstream: "fake-model" }),
    modelTier: (id) => (id.includes("haiku") ? 1 : id.includes("sonnet") ? 2 : 3),
    claude: claudeConfig,
    jobs: new Jobs({ logsDir: paths.jobsDir, recordsDir: paths.processGroupsDir, foregroundWaitMs: 20_000, graceMs: 300 }),
  });
  h.memberSocket = { socket: paths.memberSocket, mint: (b, handle) => tokens.mint(b, handle) };
  hubs.push(h);
  if (idleRetireMs !== undefined) h.startAll();
  return h;
}

async function script(s: Record<string, unknown[][]>): Promise<void> {
  await writeFile(scenario, JSON.stringify(s));
}

/** What the fake wrote of each run of `member`: its first message. */
function inputs(member: string): string[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .split("\n")
    .slice(0, -1) // what follows the last newline: nothing, or a line not finished yet
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as { member: string; input: string })
    .filter((r) => r.member === member)
    .map((r) => r.input);
}

const settles = (b: BoardRuntime, handle: string): string[] =>
  store.traceEnvelopes(b.id, handle).flatMap((t) => (t.event.type === "run_settled" ? [t.event.reason] : []));
const starts = (b: BoardRuntime, handle: string): number => store.traceEnvelopes(b.id, handle).filter((t) => t.event.type === "run_started").length;
const events = (b: BoardRuntime): BoardEvent[] => store.boardEnvelopes(b.id).map((e) => e.event);
const waitEnds = (b: BoardRuntime): WaitEndedEvent[] => events(b).filter((e): e is WaitEndedEvent => e.type === "wait_ended");
/** The post whose body starts with `start`: its seq, author, thread and wake list. */
function post(b: BoardRuntime, start: string): { seq: number; author: string; thread: number; wake: string[] } {
  const e = store.boardEnvelopes(b.id).find((x) => x.event.type === "posted" && x.event.body.startsWith(start));
  if (e === undefined || e.event.type !== "posted") throw new Error(`no post starting ${JSON.stringify(start)}`);
  return { seq: e.seq, author: e.event.author, thread: e.event.thread, wake: e.event.wake };
}
const posted = (b: BoardRuntime, start: string): boolean => events(b).some((e) => e.type === "posted" && e.body.startsWith(start));
/** How many commands of `handle` have started as jobs. */
const commands = (b: BoardRuntime, handle: string): number => events(b).filter((e) => e.type === "job_spawned" && e.owner === handle).length;
const status = (b: BoardRuntime, h: string) => b.members().find((m) => m.handle === h)!.status;
const retired = (b: BoardRuntime, h: string): boolean => status(b, h).state === "retired";

/** The file a gated command waits for; writing it lets the command end. */
const gate = (name: string): string => join(root, `gate-${name}`);
const blocked = (name: string): unknown => ({ bash: `until [ -f '${gate(name)}' ]; do sleep 0.05; done; echo through` });
const open = (name: string): void => writeFileSync(gate(name), "");
const tool = (name: string, args: unknown): unknown => ({ tool: { name, arguments: args } });
const say = (body: string, wake: string[]): unknown => tool("board_post", { thread: "general", body, wake });
const spawn = (handle: string, brief: string): unknown => tool("member_spawn", { handle, brief, driver: "claude", model: "haiku" });

/** The lead's first run: a reviewer and a builder spawned, both briefed in #general by member_spawn. */
const SPAWN_PAIR = [
  spawn("reviewer", "REVIEW BRIEF: when @builder wakes you, review its change; answer waking only @builder: approve, or send it back with findings."),
  spawn("builder", "BUILD BRIEF: add the parser. When a change is ready, wake @reviewer; fix what it sends back; wake @lead only with the approved result."),
];

/** A Claude Code lead, woken by the human in #main. */
function board(hub: BoardHub): BoardRuntime {
  const b = hub.create({ cwd: work, leadDriver: "claude", leadModel: "sonnet" });
  b.post({ author: "human", thread: "main", body: "add the parser, reviewed", wake: ["lead"] });
  return b;
}

const MET = (who: string): string => `Every member you awaited has stopped: ${who}. Read their reports with board_read.`;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "claude-pair-"));
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  work = join(root, "work");
  await mkdir(work);
  scenario = join(root, "scenario.json");
  log = join(root, "claude-log.ndjson");
  process.env["FAKE_CLAUDE_SCENARIO"] = scenario;
  process.env["FAKE_CLAUDE_LOG"] = log;
  claudeConfig = { command: FAKE, resultGraceMs: 500 };
  store = BoardStore.open(join(paths.stateDir, "daemon.db"));
  tokens = new MemberTokens();
  api = await openMemberApi({ socket: paths.memberSocket, board: (id) => hubs.at(-1)!.get(id), tokens, log: () => {} });
});

afterEach(async () => {
  for (const h of hubs.splice(0)) {
    await h.interruptAll();
    await h.jobs.close("system", "the test is over");
    h.closeAll();
  }
  await api.close();
  store.close();
  delete process.env["FAKE_CLAUDE_SCENARIO"];
  delete process.env["FAKE_CLAUDE_LOG"];
  await rm(root, { recursive: true, force: true });
});

describe("B. the reviewer answers the builder alone", () => {
  it("the builder's post wakes the reviewer; the reviewer's answer wakes only the builder, which gets a run for it, and the lead gets none", async () => {
    await script({
      lead: [[...SPAWN_PAIR, { text: "spawned the pair" }]],
      reviewer: [[{ text: "standing by" }], [say("FINDINGS: parse() is off by one", ["builder"]), { text: "sent back" }]],
      builder: [[blocked("ready"), say("READY: the parser change, for review", ["reviewer"]), { text: "asked for review" }], [{ text: "fixing" }]],
    });
    const b = board(openHub());
    await until(() => settles(b, "lead").length === 1 && settles(b, "reviewer").length === 1 && commands(b, "builder") === 1, "the spawns, the reviewer's brief and the builder at work");
    // Both were briefed in #general by the lead, and the lead is in #general.
    for (const h of ["reviewer", "builder"]) expect(post(b, h === "reviewer" ? "REVIEW BRIEF" : "BUILD BRIEF")).toMatchObject({ author: "lead", thread: 2, wake: [h] });
    expect(b.fold.members.get("builder")).toMatchObject({ driver: "claude", owner: "lead" });

    open("ready");
    await until(() => settles(b, "builder").length === 2, "the builder's run for the reviewer's answer");
    expect(post(b, "READY")).toMatchObject({ author: "builder", thread: 2, wake: ["reviewer"] });
    expect(post(b, "FINDINGS")).toMatchObject({ author: "reviewer", thread: 2, wake: ["builder"] });
    expect(settles(b, "reviewer")).toEqual(["done", "done"]);
    expect(inputs("reviewer")[1]).toContain("READY: the parser change, for review");
    expect(inputs("builder")[1]).toContain("FINDINGS: parse() is off by one");
    // The lead: its one run, for the human's post, and nothing after the pair began.
    await sleep(300);
    expect(starts(b, "lead")).toBe(1);
    expect(settles(b, "lead")).toEqual(["done"]);
    const backlog = store.boardEnvelopes(b.id).filter((e) => e.seq > store.cursor(b.id, "lead") && e.event.type === "posted" && e.event.wake.includes("lead"));
    expect(backlog).toEqual([]);
  });
});

describe("C. a lead awaits the pair", () => {
  /** A wake by agent posts alone waits this long, as the daemon's 2 s do: each handoff has its gap. */
  const DELAY = 200;

  it("awaiting both, it is not started over two rounds, and is started once, by the approved result, with the note that its wait is over", async () => {
    await script({
      lead: [[...SPAWN_PAIR, tool("board_pass", { await: { members: ["builder", "reviewer"] } }), { text: "waiting for the pair" }], [{ text: "the pair is done" }]],
      reviewer: [
        [{ text: "standing by" }],
        [say("SEND BACK: parse() is off by one", ["builder"]), { text: "sent back" }],
        [say("APPROVE: the fix is right", ["builder"]), { text: "approved" }],
      ],
      builder: [
        [blocked("go"), say("READY 1: the parser change", ["reviewer"]), { text: "asked for review" }],
        [say("READY 2: off-by-one fixed", ["reviewer"]), { text: "asked again" }],
        [say("APPROVED RESULT: the parser, reviewed and approved", ["lead"]), { text: "reported" }],
      ],
    });
    const b = board(openHub({ wakeDelayMs: DELAY }));
    await until(() => settles(b, "lead").length === 1 && settles(b, "reviewer").length === 1 && commands(b, "builder") === 1, "the pass, the reviewer's brief and the builder at work");
    expect(events(b).filter((e) => e.type === "wait_armed")).toEqual([expect.objectContaining({ member: "lead", members: ["builder", "reviewer"] })]);
    const cursor = store.cursor(b.id, "lead");

    open("go");
    await until(() => settles(b, "lead").length === 2, "the lead's wake");
    expect([settles(b, "builder").length, settles(b, "reviewer").length]).toEqual([3, 3]);
    for (const [start, author, wake] of [
      ["READY 1", "builder", "reviewer"],
      ["SEND BACK", "reviewer", "builder"],
      ["READY 2", "builder", "reviewer"],
      ["APPROVE:", "reviewer", "builder"],
      ["APPROVED RESULT", "builder", "lead"],
    ] as const) {
      expect(post(b, start), start).toMatchObject({ author, wake: [wake] });
    }
    // Two rounds, and the lead's cursor stayed where its first run left it until the approved result.
    expect(starts(b, "lead")).toBe(2);
    const approved = post(b, "APPROVED RESULT").seq;
    const run2 = store.traceEnvelopes(b.id, "lead").filter((t) => t.event.type === "run_started")[1]!.event;
    expect(run2.type === "run_started" && run2.from_board_seq).toBe(cursor);
    // The wait was met once, after the approved result, with nobody still working.
    expect(waitEnds(b)).toEqual([expect.objectContaining({ member: "lead", why: "met", members: ["builder", "reviewer"], working: [] })]);
    expect(store.boardEnvelopes(b.id).find((e) => e.event.type === "wait_ended")!.seq).toBeGreaterThan(approved);
    const input = inputs("lead")[1]!;
    expect(input).toContain(MET("@builder, @reviewer"));
    expect(input).toContain("APPROVED RESULT: the parser, reviewed and approved");
    expect(input.indexOf(MET("@builder, @reviewer"))).toBeLessThan(input.indexOf("APPROVED RESULT"));
    // Once.
    await sleep(300);
    expect(settles(b, "lead")).toEqual(["done", "done"]);
    expect(waitEnds(b)).toHaveLength(1);
  });

  it("awaiting the builder alone, it is woken at the first handoff, as the recipe warns", async () => {
    await script({
      lead: [[...SPAWN_PAIR, tool("board_pass", { await: { members: ["builder"] } }), { text: "waiting for the builder" }], [{ text: "woken early" }]],
      reviewer: [[{ text: "standing by" }], [blocked("review"), say("APPROVE: fine", ["builder"]), { text: "approved" }]],
      builder: [[blocked("go"), say("READY: the parser change", ["reviewer"]), { text: "asked for review" }], [{ text: "approved" }]],
    });
    const b = board(openHub({ wakeDelayMs: DELAY }));
    await until(() => settles(b, "lead").length === 1 && settles(b, "reviewer").length === 1 && commands(b, "builder") === 1, "the pass, the reviewer's brief and the builder at work");
    open("go");
    // The builder stops after its handoff, before the reviewer has answered it.
    await until(() => settles(b, "lead").length === 2, "the lead's wake");
    expect(waitEnds(b)).toEqual([expect.objectContaining({ member: "lead", why: "met", members: ["builder"], working: [] })]);
    expect(store.boardEnvelopes(b.id).find((e) => e.event.type === "wait_ended")!.seq).toBeGreaterThan(post(b, "READY").seq);
    expect(inputs("lead")[1]).toContain(MET("@builder"));
    expect(settles(b, "reviewer")).toEqual(["done"]);
    expect(posted(b, "APPROVE")).toBe(false);
    open("review");
    await until(() => settles(b, "builder").length === 2, "the builder's run for the approval");
  });
});

describe("D. the builder is held while its post waits for the reviewer", () => {
  const WINDOW = 400;

  it("is not retired as idle while the reviewer has not finished with its post, and is once nothing holds it", async () => {
    await script({
      lead: [[...SPAWN_PAIR, { text: "spawned the pair" }]],
      // The reviewer's brief run waits until the builder has posted: so it is never idle before that post reaches it.
      reviewer: [[blocked("brief"), { text: "standing by" }], [blocked("review"), say("FINDINGS: parse() is off by one", ["builder"]), { text: "sent back" }]],
      builder: [[say("READY: the parser change, for review", ["reviewer"]), { text: "asked for review" }], [{ text: "fixing" }]],
    });
    const b = board(openHub({ idleRetireMs: WINDOW }));
    await until(() => settles(b, "builder").length === 1 && posted(b, "READY"), "the builder's post and its run's end");
    open("brief");
    await until(() => settles(b, "reviewer").length === 1 && commands(b, "reviewer") === 2, "the reviewer at work on the post");
    const ready = post(b, "READY").seq;

    // Four windows with the builder quiet, its post still after the reviewer's cursor.
    await sleep(4 * WINDOW);
    expect(store.cursor(b.id, "reviewer")).toBeLessThan(ready);
    expect([retired(b, "builder"), retired(b, "reviewer"), retired(b, "lead")]).toEqual([false, false, false]);
    expect(status(b, "builder").state).toBe("waiting");

    // The reviewer answers and the builder reads it: nothing holds either any more.
    open("review");
    await until(() => retired(b, "builder") && retired(b, "reviewer"), "both idle retires");
    for (const h of ["builder", "reviewer"]) expect(status(b, h)).toMatchObject({ state: "retired", by: "system", reason: "idle" });
    expect(settles(b, "builder")).toEqual(["done", "done"]);
    expect(inputs("builder")[1]).toContain("FINDINGS: parse() is off by one");
    const builderRetired = store.boardEnvelopes(b.id).find((e) => e.event.type === "member_retired" && e.event.handle === "builder")!.seq;
    expect(builderRetired).toBeGreaterThan(post(b, "FINDINGS").seq);
    expect(retired(b, "lead")).toBe(false);
  });
});
