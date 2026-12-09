/**
 * Part 9d, F to H, with Claude Code members. The fake `claude` (test/helpers/fake-claude.mjs) calls
 * `thread` the way the member plugin does: from the tools written into the member's plugin, over
 * the member socket with the run's token.
 *
 * F: a lead makes a topic thread for two workers; a post in it reaches only them, and a third
 * worker woken in #general is given nothing of it. G: a worker is refused `all` and a rename of a
 * thread it did not make, and the lead an archive of #main or #general, each call's result being
 * the refusal's text. H: the automatic archive puts away a thread the tool made once its workers
 * have retired themselves, not while one of them is active, and the next threads section given no
 * longer lists it.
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
import type { WakeSectionsEvent } from "../../proto/board.js";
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

/** A hub with Claude Code members, whose runs start as soon as something wakes them. */
function openHub(): BoardHub {
  const h = new BoardHub({
    ...NO_WAKE_DELAY,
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

const settles = (b: BoardRuntime, handle: string): number => store.traceEnvelopes(b.id, handle).filter((t) => t.event.type === "run_settled").length;
/** The `wake` context rows of `handle`'s runs, in order. */
const wakes = (b: BoardRuntime, handle: string): string[] =>
  store.traceEnvelopes(b.id, handle).flatMap((t) => (t.event.type === "context" && t.event.kind === "wake" ? [t.event.text] : []));
/** The `threads` context rows `handle` was given, in order: the threads section, each time it was sent. */
const threadSections = (b: BoardRuntime, handle: string): string[] =>
  store.traceEnvelopes(b.id, handle).flatMap((t) => (t.event.type === "context" && t.event.kind === "threads" ? [t.event.text] : []));
const sections = (b: BoardRuntime, handle: string): WakeSectionsEvent[] =>
  store.traceEnvelopes(b.id, handle).flatMap((t) => (t.event.type === "wake_sections" ? [t.event] : []));
/** The tool results of a member, in order, without the line the fake `claude` adds to each. */
const results = (b: BoardRuntime, handle: string): { text: string; isError: boolean }[] =>
  store.traceEnvelopes(b.id, handle).flatMap((t) =>
    t.event.type === "tool_result"
      ? [{ text: t.event.content.map((c) => (c.type === "text" ? c.text : "")).join("").replace(/\n\[tools: [^\]]*\]$/, ""), isError: t.event.is_error }]
      : [],
  );
const status = (b: BoardRuntime, h: string) => b.members().find((m) => m.handle === h)!.status;
const retired = (b: BoardRuntime, h: string): boolean => status(b, h).state === "retired";
const archived = (b: BoardRuntime, slug: string): boolean | undefined => b.threads().find((t) => t.slug === slug)?.archived;

/** The file a gated command waits for; writing it lets the command end. */
const gate = (name: string): string => join(root, `gate-${name}`);
const blocked = (name: string): unknown => ({ bash: `until [ -f '${gate(name)}' ]; do sleep 0.05; done; echo through` });
const open = (name: string): void => writeFileSync(gate(name), "");
const tool = (name: string, args: unknown): unknown => ({ tool: { name, arguments: args } });

/** A Claude Code lead and its Claude Code workers `workers`; the human then wakes the lead in #main. */
function board(hub: BoardHub, workers: string[]): BoardRuntime {
  const b = hub.create({ cwd: work, leadDriver: "claude", leadModel: "sonnet" });
  for (const h of workers) b.addMember({ handle: h, permission: "worker", owner: "lead", driver: "claude", model: "haiku" });
  return b;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "claude-threads-"));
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

describe("F. a lead makes a topic thread for two workers", () => {
  it("a post in it reaches only them, whole; a worker woken in #general is given nothing of it", async () => {
    await script({
      lead: [
        [
          tool("thread", { action: "new", slug: "pair", participants: ["w1", "w2"], title: "The parser" }),
          tool("board_post", { thread: "pair", body: "PAIR WORK: w1 writes the parser, w2 its tests.", wake: ["w1", "w2"] }),
          blocked("general"),
          tool("board_post", { thread: "general", body: "GENERAL NOTE: w3, update the changelog.", wake: ["w3"] }),
          { text: "made the pair" },
        ],
      ],
      w1: [[{ text: "on the parser" }]],
      w2: [[{ text: "on the tests" }]],
      w3: [[{ text: "on the changelog" }]],
    });
    const b = board(openHub(), ["w1", "w2", "w3"]);
    b.post({ author: "human", thread: "main", body: "split the parser work", wake: ["lead"] });

    // The pair's runs, each for the post in #pair, before the lead posts in #general.
    await until(() => settles(b, "w1") === 1 && settles(b, "w2") === 1, "the runs of w1 and w2");
    expect(results(b, "lead")[0]).toEqual({ text: "created #pair (t3) — The parser · @lead @w1 @w2", isError: false });
    expect(b.threads().find((t) => t.slug === "pair")).toMatchObject({ id: 3, created_by: "lead", participants: ["lead", "w1", "w2"], title: "The parser", archived: false });
    const pairPost = b.fold.posts.find((p) => p.body.startsWith("PAIR WORK"))!;
    expect(pairPost).toMatchObject({ author: "lead", thread: 3, wake: ["w1", "w2"] });
    for (const h of ["w1", "w2"]) {
      expect(wakes(b, h), h).toHaveLength(1);
      expect(wakes(b, h)[0], h).toContain(`#pair · post ${pairPost.seq} · @lead -> wakes @w1 @w2\nPAIR WORK: w1 writes the parser, w2 its tests.`);
      // Left out: the human's post in #main, a thread it is not in.
      expect(sections(b, h)[0]!.posts, h).toEqual({ bodies: 1, headlines: 0, noted: 0, other_threads: 1 });
      expect(inputs(h)[0], h).toContain("PAIR WORK: w1 writes the parser, w2 its tests.");
    }
    expect(settles(b, "w3")).toBe(0);

    open("general");
    await until(() => settles(b, "w3") === 1, "w3's run");
    const generalPost = b.fold.posts.find((p) => p.body.startsWith("GENERAL NOTE"))!;
    expect(generalPost).toMatchObject({ author: "lead", thread: 2, wake: ["w3"] });
    // w3's wake has the #general post whole and nothing of #pair: no body, no headline.
    expect(wakes(b, "w3")).toHaveLength(1);
    const w3 = wakes(b, "w3")[0]!;
    expect(w3).toContain("GENERAL NOTE: w3, update the changelog.");
    expect(w3).not.toContain("PAIR WORK");
    expect(w3).not.toContain("#pair");
    expect(w3).not.toContain(`post ${pairPost.seq} `);
    // Left out: the human's post in #main and the lead's in #pair, threads it is not in.
    expect(sections(b, "w3")[0]!.posts).toEqual({ bodies: 1, headlines: 0, noted: 0, other_threads: 2 });
    expect(inputs("w3")[0]).not.toContain("PAIR WORK");
    // Its threads section lists #pair, as every member's does: who is in it, never what is said there.
    expect(threadSections(b, "w3").at(-1)).toContain("#pair (t3) — The parser · @lead @w1 @w2");
  });
});

describe("G. the refusals a member reads", () => {
  it("a worker is refused all and a rename of a thread it did not make; the lead an archive of #main or #general", async () => {
    await script({
      lead: [
        [
          tool("thread", { action: "new", slug: "room", participants: ["w1"] }),
          tool("thread", { action: "archive", thread: "main" }),
          tool("thread", { action: "archive", thread: "general" }),
          tool("board_post", { thread: "room", body: "GO: try the thread tool", wake: ["w1"] }),
          { text: "asked w1" },
        ],
      ],
      w1: [
        [
          tool("thread", { action: "new", slug: "hall", participants: ["all"] }),
          tool("thread", { action: "rename", thread: "room", title: "Mine now" }),
          tool("thread", { action: "new", slug: "own", participants: ["lead"] }),
          { text: "tried" },
        ],
      ],
    });
    const b = board(openHub(), ["w1"]);
    b.post({ author: "human", thread: "main", body: "try threads", wake: ["lead"] });
    await until(() => settles(b, "w1") === 1, "w1's run");

    expect(results(b, "lead").slice(0, 3)).toEqual([
      { text: "created #room (t3) · @lead @w1", isError: false },
      { text: "EINVALID: cannot archive the built-in thread t1", isError: true },
      { text: "EINVALID: cannot archive the built-in thread t2", isError: true },
    ]);
    expect(results(b, "w1")).toEqual([
      { text: "EPERM: a worker creates only threads with explicit participants (`all` rooms are the lead's)", isError: true },
      { text: "EPERM: a worker may rename or archive only threads it created; t3 was created by @lead", isError: true },
      { text: "created #own (t4) · @w1 @lead", isError: false },
    ]);
    // Nothing the refusals asked for was written.
    expect(b.threads().map((t) => [t.slug, t.title, t.archived])).toEqual([
      ["main", null, false],
      ["general", null, false],
      ["room", null, false],
      ["own", null, false],
    ]);
  });
});

describe("H. the automatic archive of a thread the tool made", () => {
  it("archives it once both its workers have retired themselves, not while one is active; the next threads section given leaves it out", async () => {
    await script({
      lead: [
        [
          tool("thread", { action: "new", slug: "pair", participants: ["w1", "w2"] }),
          tool("board_post", { thread: "pair", body: "PAIR WORK: both of you, report here.", wake: ["w1", "w2"] }),
          { text: "made the pair" },
        ],
        [{ text: "w1 is done" }],
        [{ text: "both are done" }],
      ],
      w1: [[tool("board_post", { thread: "pair", body: "W1 DONE", wake: [] }), tool("board_pass", { retire: true }), { text: "retiring" }]],
      w2: [[blocked("w2"), tool("board_post", { thread: "pair", body: "W2 DONE", wake: [] }), tool("board_pass", { retire: true }), { text: "retiring" }]],
    });
    const b = board(openHub(), ["w1", "w2"]);
    b.post({ author: "human", thread: "main", body: "pair up", wake: ["lead"] });
    await until(() => retired(b, "w1") && settles(b, "lead") === 1, "w1's retire and the lead's first run");
    // w2 is active: #pair stays open.
    expect(retired(b, "w2")).toBe(false);
    expect(archived(b, "pair")).toBe(false);
    b.post({ author: "human", thread: "main", body: "status?", wake: ["lead"] });
    await until(() => settles(b, "lead") === 2, "the lead's second run");
    expect(threadSections(b, "lead").at(-1)).toContain("#pair (t3) · @lead @w2");

    open("w2");
    await until(() => retired(b, "w2"), "w2's retire");
    await until(() => archived(b, "pair") === true, "the archive of #pair");
    expect(store.boardEnvelopes(b.id).filter((e) => e.event.type === "thread_archived").map((e) => e.event)).toEqual([{ type: "thread_archived", thread: 3 }]);
    b.post({ author: "human", thread: "main", body: "and now?", wake: ["lead"] });
    await until(() => settles(b, "lead") === 3, "the lead's third run");
    const given = threadSections(b, "lead");
    expect(given.at(-1)).not.toContain("#pair");
    expect(given.at(-1)).toContain("#general (t2)");
    expect(given).toHaveLength(3);
  });
});
