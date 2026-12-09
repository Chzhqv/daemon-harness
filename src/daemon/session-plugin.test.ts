/**
 * Part 9a, B and C, on the plugin's side. The module `daemon setup claude` writes is imported and
 * its `register` called with an `on` that records the hooks and a fake `$`: its `http.fetch` goes
 * to a test daemon's member socket, its `prompt.submit` records, and the test fires its
 * `clock.after` timers itself. B: the long poll gives each post that wakes the session and each job
 * end owed to it once. C: what is off in the session, and that in a member's own Claude Code the
 * module does nothing.
 *
 * Part 9d, J: the session's `thread` sends new, rename and archive to the daemon, which runs them
 * with the human's rights; a thread the session makes lists it; its moves stay the module's own.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import { BoardHub } from "../board/hub.js";
import { CLIENT_TOOL_NAMES } from "../board/member.js";
import { BoardStore } from "../board/store.js";
import type { ResolvedModel } from "../config.js";
import { statePaths, type StatePaths } from "../paths.js";
import { openMemberApi, type MemberApi } from "./member-api.js";
import { attachSession } from "./session.js";
import { sessionPluginDir, writeSessionPlugin } from "./session-plugin.js";
import { MemberTokens, OWNER_TOKEN_FILE, ownerToken } from "./tokens.js";

/** The poll's wait in the module these tests write (setup writes the daemon's 25 s). */
const POLL_WAIT_MS = 400;

let root: string;
let work: string;
let paths: StatePaths;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;
let api: MemberApi;
let owner: string;

async function openApi(token: string): Promise<void> {
  api = await openMemberApi({
    socket: paths.memberSocket,
    board: (id) => hub.get(id),
    tokens: new MemberTokens(),
    ownerToken: token,
    attach: (req) => attachSession(hub, req),
    log: () => {},
  });
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "daemon-plug-"));
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  work = join(root, "work");
  await mkdir(work);
  fake = await startFakeModel();
  let clock = Date.now();
  store = BoardStore.open(paths.db, { now: () => (clock += 1) });
  hub = new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: () => {},
    resolveModel: (): ResolvedModel => ({ id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" }),
  });
  owner = ownerToken(paths.stateDir);
  await openApi(owner);
});

afterEach(async () => {
  await api.close();
  await hub.interruptAll();
  hub.closeAll();
  store.close();
  await fake.close();
  await rm(root, { recursive: true, force: true });
});

type Hook = { event: string; matcher: Record<string, unknown> | undefined; fn: Function; onCatch?: Function };
type Timer = { ms: number; fn: () => void; done: boolean };
type Fetched = { path: string; body: string | undefined; started: number; ended: number };

/** The module as the engine would load it, with a fake `on` and `$` that record what it does. */
class Session {
  readonly hooks: Hook[] = [];
  readonly submitted: string[] = [];
  readonly timers: Timer[] = [];
  readonly fetched: Fetched[] = [];
  readonly invalidated: string[] = [];
  readonly kv = new Map<string, unknown>();
  #open = 0;
  maxOpen = 0;
  readonly $: any;

  constructor(readonly env: Record<string, string> = {}) {
    this.$ = {
      session: { id: async () => "session-1", cwd: async () => work },
      store: {
        get: async (k: string) => this.kv.get(k),
        set: async (k: string, v: unknown) => void this.kv.set(k, JSON.parse(JSON.stringify(v))),
      },
      env: { get: async (name: string) => this.env[name] },
      fs: { read: async (path: string) => (await import("node:fs/promises")).readFile(path, "utf8") },
      clock: {
        after: (ms: number, fn: () => void) => {
          const t: Timer = { ms, fn, done: false };
          this.timers.push(t);
          return { cancel: () => void (t.done = true) };
        },
      },
      prompt: { submit: async ({ text }: { text: string }) => void this.submitted.push(text) },
      ui: { invalidate: (event: string) => void this.invalidated.push(event) },
      http: { fetch: (url: string, init: any) => this.#fetch(url, init) },
    };
  }

  #fetch(url: string, init: { socketPath: string; method: string; headers: Record<string, string>; body?: string; timeoutMs?: number }): Promise<{ status: number; ok: boolean; headers: Record<string, string>; text: string }> {
    const u = new URL(url);
    const rec: Fetched = { path: u.pathname + u.search, body: init.body, started: Date.now(), ended: 0 };
    this.fetched.push(rec);
    this.#open += 1;
    this.maxOpen = Math.max(this.maxOpen, this.#open);
    return new Promise((resolve, reject) => {
      const req = request({ socketPath: init.socketPath, method: init.method, path: rec.path, headers: init.headers, timeout: init.timeoutMs }, (res) => {
        let text = "";
        res.on("data", (d: Buffer) => (text += d.toString("utf8")));
        res.on("end", () => {
          rec.ended = Date.now();
          this.#open -= 1;
          const status = res.statusCode ?? 0;
          resolve({ status, ok: status >= 200 && status < 300, headers: {}, text });
        });
      });
      req.on("error", (err) => {
        rec.ended = Date.now();
        this.#open -= 1;
        reject(err);
      });
      req.end(init.body);
    });
  }

  /** The hooks registered for `event` whose matcher takes `e`, in order. */
  matching(event: string, e: Record<string, unknown> = {}): Hook[] {
    return this.hooks.filter((h) => {
      if (h.event !== event) return false;
      if (h.matcher === undefined) return true;
      return Object.entries(h.matcher).every(([k, m]) => {
        const v = String(e[k]);
        return m instanceof RegExp ? m.test(v) : Array.isArray(m) ? m.includes(v) : m === v;
      });
    });
  }

  /** Raises `event` as the engine would: the module's one hook for it, over `next`. */
  async raise(event: string, e: Record<string, unknown>, next: (e: any) => unknown = (x) => x): Promise<any> {
    const [hook, ...more] = this.matching(event, e);
    expect(more).toEqual([]);
    if (hook === undefined) return next(e);
    return hook.fn(this.$, e, async (x: unknown) => next(x));
  }

  /** The timers that are set and have not run or been cancelled. */
  pending(): Timer[] {
    return this.timers.filter((t) => !t.done);
  }

  /** Runs the one pending poll timer, and waits until that poll has answered and set the next one. */
  async poll(): Promise<void> {
    const [t, ...more] = this.pending();
    expect(more).toEqual([]);
    expect(t).toBeDefined();
    t!.done = true;
    const before = this.timers.length;
    t!.fn();
    await until(() => this.timers.length > before, "the poll to answer and set its next timer");
  }
}

async function until(cond: () => boolean, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Writes the plugin as setup does, for this test's daemon, and loads a fresh copy of its module. */
async function load(env: Record<string, string> = {}, dir = join(root, "market")): Promise<Session> {
  writeSessionPlugin(dir, { socket: paths.memberSocket, tokenFile: join(paths.stateDir, OWNER_TOKEN_FILE), pollWaitMs: POLL_WAIT_MS });
  const mod = await import(pathToFileURL(join(sessionPluginDir(dir), "hooks", "register.tsx")).href);
  const s = new Session(env);
  mod.register((event: string, a: unknown, b?: unknown) => {
    const hook: Hook = { event, matcher: b === undefined ? undefined : (a as Record<string, unknown>), fn: (b ?? a) as Function };
    s.hooks.push(hook);
    return { catch: (handler: Function) => void (hook.onCatch = handler) };
  }, {});
  return s;
}

const start = (s: Session): Promise<unknown> => s.raise("session.start", { cwd: work, surface: "terminal", isInteractive: true }, (e) => ({ cwd: e.cwd }));
const tool = (s: Session, name: string, args: Record<string, unknown>): Promise<any> => s.raise("tool.call", { tool: name, ...args }, () => ({ result: "not answered by the module" }));

describe("B: the session's long poll, in the plugin", () => {
  it("gives a post that wakes the session and a job end owed to it once each, and nothing else", async () => {
    const s = await load();
    await start(s);
    expect(s.kv.get("daemon:binding:session-1")).toEqual({ board: "b1", thread: 1, slug: "main", handle: "claude", cwd: work });
    const b = hub.get(1);
    b.addMember({ handle: "lead", permission: "orchestrator", model: "fake/fake-model" });
    // The first poll asks from the head the attach gave.
    await s.poll();
    expect(s.submitted).toEqual([]);

    const woke = b.post({ author: "lead", thread: "main", body: "please look at this", wake: ["claude"] });
    b.post({ author: "lead", thread: "main", body: "for nobody", wake: [] });
    b.post({ author: "lead", thread: "general", body: "for all", wake: ["all"] });
    // The session's own post, through its board_post with no thread: its active thread.
    const own = await tool(s, "board_post", { body: "the session's own", wake: ["lead"] });
    expect(own.result).toMatch(/^posted #\d+ in #main \(t1\); woke @lead$/);
    expect(b.fold.posts.at(-1)).toMatchObject({ author: "claude", thread: 1, body: "the session's own" });
    await s.poll();
    expect(s.submitted).toEqual([`[board b1/t1 #${woke.seq} (chat) from @lead]\nplease look at this`]);

    // A job the session owns (its own Bash starts none, so the engine starts it here).
    const scope = b.jobScope("claude");
    const job = scope.engine.start({ scope: scope.scope, book: scope.book, owner: "claude", command: "sleep 0.2; echo built", cwd: work, foreground: false }).job;
    await until(() => b.fold.endedJobs.has(job.id), "the job to end");
    await s.poll();
    expect(s.submitted).toHaveLength(2);
    expect(s.submitted[1]).toMatch(new RegExp(`^\\[board b1 job j${job.id} ended\\]\nJob j${job.id} has ended: [^]*exit 0[^]*built`));

    // More polls give nothing again.
    await s.poll();
    await s.poll();
    expect(s.submitted).toHaveLength(2);
    expect(s.maxOpen).toBe(1);
  });

  it("does not lose a post made between two polls, and an empty poll returns after its wait", async () => {
    const s = await load();
    await start(s);
    await s.poll();
    const b = hub.get(1);
    // Between two polls: no request is open.
    const between = b.post({ author: "human", thread: "main", body: "between polls", wake: ["claude"] });
    await s.poll();
    expect(s.submitted).toEqual([`[board b1/t1 #${between.seq} (chat) from @human]\nbetween polls`]);
    // Nothing new: the daemon holds the poll for its wait.
    await s.poll();
    const empty = s.fetched.at(-1)!;
    expect(empty.path).toContain(`wait_ms=${POLL_WAIT_MS}`);
    expect(empty.ended - empty.started).toBeGreaterThanOrEqual(POLL_WAIT_MS - 50);
    expect(s.pending()[0]!.ms).toBe(250);
    expect(s.submitted).toHaveLength(1);
  });

  it("pages through a burst, asking from the last event while there is more, and gives its one wake once", async () => {
    const s = await load();
    await start(s);
    await s.poll();
    const b = hub.get(1);
    const since = b.fold.head;
    for (let i = 0; i < 520; i++) b.post({ author: "human", thread: "general", body: `post ${i}`, wake: i === 510 ? ["claude"] : [] });
    await s.poll();
    expect(s.fetched.at(-1)!.path).toContain(`since=${since}&`);
    expect(s.pending()[0]!.ms).toBe(50); // more to read: at once
    await s.poll();
    expect(s.fetched.at(-1)!.path).toContain(`since=${since + 500}&`);
    expect(s.submitted).toEqual([`[board b1/t2 #${since + 511} (chat) from @human]\npost 510`]);
    await s.poll();
    expect(s.submitted).toHaveLength(1);
  });

  it("moves to another board with the thread tool, polls only that board from its head, and comes back to it when resumed", async () => {
    const s = await load();
    await start(s);
    await s.poll();
    const other = hub.create({ cwd: work, lead: false });
    other.post({ author: "human", thread: "main", body: "before the switch", wake: [] });
    const moved = await tool(s, "thread", { action: "board_switch", board: `b${other.id}` });
    expect(moved.result).toBe(`You are @claude on board b${other.id}; your active thread is #main (t1).`);
    // The old board's poll timer is gone; the new one asks the new board from its head.
    expect(s.pending()).toHaveLength(1);
    await s.poll();
    expect(s.fetched.at(-1)!.path).toMatch(new RegExp(`^/v1/boards/b${other.id}/events\\?handle=claude&since=${other.fold.head}&`));
    hub.get(1).post({ author: "human", thread: "main", body: "on the old board", wake: ["claude"] });
    const here = other.post({ author: "human", thread: "main", body: "on the new board", wake: ["claude"] });
    await s.poll();
    expect(s.submitted).toEqual([`[board b${other.id}/t1 #${here.seq} (chat) from @human]\non the new board`]);
    // Another thread of the same board: the poll goes on where it was.
    const joined = await tool(s, "thread", { action: "join", thread: "general" });
    expect(joined.result).toBe(`You are @claude on board b${other.id}; your active thread is #general (t2).`);
    await tool(s, "board_post", { body: "in general", wake: [] });
    expect(other.fold.posts.at(-1)).toMatchObject({ author: "claude", thread: 2, body: "in general" });
    expect(s.kv.get("daemon:binding:session-1")).toMatchObject({ board: `b${other.id}`, thread: 2, slug: "general" });

    // A resumed session (a new load, the same session id and store) comes back to that board and thread.
    const resumed = await load({}, join(root, "market-2"));
    for (const [k, v] of s.kv) resumed.kv.set(k, v);
    await start(resumed);
    expect(resumed.kv.get("daemon:binding:session-1")).toMatchObject({ board: `b${other.id}`, thread: 2, handle: "claude" });
    expect(other.members().filter((m) => m.permission === "client").map((m) => m.handle)).toEqual(["claude"]);
  });

  it("reads the owner token again after a 401 and tries once more", async () => {
    const s = await load();
    await start(s);
    await s.poll();
    // The daemon restarts with a new owner token.
    await api.close();
    const fresh = "dho_fresh";
    await writeFile(join(paths.stateDir, OWNER_TOKEN_FILE), `${fresh}\n`);
    await openApi(fresh);
    const posted = await tool(s, "board_post", { body: "after the restart", wake: [] });
    expect(posted.result).toMatch(/^posted #\d+ in #main \(t1\)/);
    const last = s.fetched.slice(-2).map((f) => f.path);
    expect(last).toEqual([`/v1/boards/b1/tools/board_post?handle=claude`, `/v1/boards/b1/tools/board_post?handle=claude`]);
  });
});

describe("J. the session's thread: new, rename and archive are the daemon's, with the human's rights", () => {
  it("makes a thread that lists the session, renames and archives one it did not make, reads a refusal as a deny, and still moves", async () => {
    const s = await load();
    await start(s);
    const b = hub.get(1);
    b.addMember({ handle: "lead", permission: "orchestrator", model: "fake/fake-model" });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead", model: "fake/fake-model" });
    const offered = (await s.raise("tool.list", {}, () => ({ value: [] }))).value.find((t: { name: string }) => t.name === "thread");
    expect(offered.inputSchema.properties.action.enum).toEqual(["new", "rename", "archive", "join", "board_new", "board_switch"]);

    // Sent to the daemon's board tool route with the declared arguments that are set, less the moves' board and cwd.
    const made = await tool(s, "thread", { action: "new", slug: "side", participants: ["w1"], title: "Side work", archived: null, board: "b9", cwd: "/elsewhere" });
    expect(made).toEqual({ result: "created #side (t3) — Side work · @claude @w1" });
    const sent = s.fetched.at(-1)!;
    expect(sent.path).toBe("/v1/boards/b1/tools/thread?handle=claude");
    expect(JSON.parse(sent.body!)).toEqual({ action: "new", slug: "side", participants: ["w1"], title: "Side work" });
    // The session is in the thread it made: listed first, as any creator but the human.
    expect(b.threads().find((t) => t.slug === "side")).toMatchObject({ id: 3, created_by: "claude", participants: ["claude", "w1"], archived: false });

    // The human's rights: an all thread, and a change to a thread someone else made.
    expect(await tool(s, "thread", { action: "new", slug: "room", participants: ["all"] })).toEqual({ result: "created #room (t4) · everyone" });
    store.appendBoard(b.id, [{ type: "thread_created", thread: 5, slug: "leads", title: null, created_by: "lead", participants: ["lead", "w1"] }]);
    expect(await tool(s, "thread", { action: "rename", thread: "leads", title: "The lead's" })).toEqual({ result: "renamed #leads (t5) — The lead's · @lead @w1" });
    expect(await tool(s, "thread", { action: "archive", thread: "t5" })).toEqual({ result: "archived #leads (t5) — The lead's · @lead @w1" });
    expect(await tool(s, "thread", { action: "archive", thread: "t5", archived: false })).toEqual({ result: "reopened #leads (t5) — The lead's · @lead @w1" });

    // The daemon's refusals, read as the error results a hook gives.
    expect(await tool(s, "thread", { action: "new", slug: "x" })).toEqual({ deny: 'EINVALID: thread action="new" requires `participants` (handles, or ["all"]).' });
    expect(await tool(s, "thread", { action: "archive", thread: "main" })).toEqual({ deny: "EINVALID: cannot archive the built-in thread t1" });
    expect(await tool(s, "thread", { action: "new", slug: "side", participants: [] })).toEqual({ deny: "EINVALID: thread `side` already exists on board b1" });
    expect(await tool(s, "thread", { action: "delete", thread: "side" })).toEqual({ deny: "EINVALID: unknown thread action `delete`; expected new, rename, or archive" });

    // The moves are the module's own: join attaches again, to the thread it made.
    const before = s.fetched.length;
    const joined = await tool(s, "thread", { action: "join", thread: "side" });
    expect(joined).toEqual({ result: "You are @claude on board b1; your active thread is #side (t3)." });
    expect(s.fetched.slice(before).map((f) => f.path)).toEqual(["/v1/session/attach"]);
    await tool(s, "board_post", { body: "in my thread", wake: [] });
    expect(b.fold.posts.at(-1)).toMatchObject({ author: "claude", thread: 3, body: "in my thread" });
  });
});

/** What Claude Code's own tool list holds before the module answers. */
const ENGINE_TOOLS = ["Agent", "Task", "Monitor", "Poll", "Yield", "ReportFindings", "ScheduleWakeup", "CronCreate", "CronDelete", "CronList", "EnterWorktree", "ExitWorktree", "SendMessage", "ListAgents", "Workflow", "RemoteTrigger", "SetGoal", "self_hosted_runner_build", "Bash", "TaskStop", "GetTask", "Read", "Edit", "Grep", "WebFetch", "mcp__notes__search"].map((name) => ({ name, description: name, mcp: name.startsWith("mcp__") }));
const KEPT = ["Bash", "TaskStop", "GetTask", "Read", "Edit", "Grep", "WebFetch", "mcp__notes__search"];

describe("C: what is off in the session, and nothing in a member's own Claude Code", () => {
  it("lists Claude Code's own tools without the team, timer and worktree ones, and the board tools the daemon gave", async () => {
    const s = await load();
    const listed = await s.raise("tool.list", {}, () => ({ value: ENGINE_TOOLS }));
    const names = listed.value.map((t: { name: string }) => t.name);
    expect(names).toEqual([...KEPT, "board_read", "board_sql", "board_post", "job_wait", "member_spawn", "member_retire", "thread"]);
    expect(names).not.toContain("board_pass");
    // Each added tool carries the schema the daemon gave at attach.
    const post = listed.value.find((t: { name: string }) => t.name === "board_post");
    expect(post).toMatchObject({ mcp: false, inputSchema: { type: "object", required: ["body", "wake"] } });
    // The module answers calls of exactly the tools the daemon may offer.
    expect(s.matching("tool.call", { tool: "board_pass" })).toEqual([]);
    for (const name of CLIENT_TOOL_NAMES) expect(s.matching("tool.call", { tool: name })).toHaveLength(1);
    expect(s.matching("tool.call", { tool: "Bash" })).toEqual([]);
  });

  it("denies every subagent, takes out and blocks the four commands, and strips the sections that contradict the board", async () => {
    const s = await load();
    await start(s);
    expect(await s.raise("agent.spawn", { agentType: "general-purpose" }, () => ({ agentId: "a1" }))).toEqual({
      deny: "Claude Code subagents are off in a session on a board: start a member with member_spawn instead.",
    });
    const commands = ["agents", "subtask", "fork", "tasks", "help", "clear"].map((name) => ({ name, description: name, source: "builtin" }));
    expect((await s.raise("command.list", {}, () => ({ value: commands }))).value.map((c: { name: string }) => c.name)).toEqual(["help", "clear"]);
    for (const command of ["agents", "subtask", "fork", "tasks"]) {
      expect(await s.raise("command.run", { command, args: "" }, () => ({ text: "ran" }))).toMatchObject({ isTextDisplayOnly: true, text: expect.stringMatching(/off in a session on a board/) });
    }
    expect(s.matching("command.run", { command: "help" })).toEqual([]);
    expect(await s.raise("prompt.section", { name: "agent_teams", text: "x" }, () => ({ text: "kept" }))).toEqual({ text: null });
    expect(await s.raise("prompt.section", { name: "memory", text: "x" }, () => ({ text: "kept" }))).toEqual({ text: "kept" });
    const composed = await s.raise("prompt.compose", { model: "m", promptModel: "m", surfaces: [], tools: [], outputStyle: null, traits: [] }, () => ({
      sections: [
        { id: "intro", text: "intro", scope: "shared" },
        { id: "subagents", text: "use subagents", scope: "shared" },
        { id: "cron_jobs", text: "schedule", scope: "session" },
      ],
    }));
    expect(composed.sections.map((x: { id: string }) => x.id)).toEqual(["intro", "daemon:board"]);
    const briefing = composed.sections[1];
    expect(briefing.scope).toBe("session");
    expect(briefing.text).toMatch(/^You are @claude, the human's own Claude Code session on board b1/);
  });

  it("fails closed: a gating hook that throws refuses, and a list it cannot finish still has the tools taken out", async () => {
    const s = await load();
    const caught = (event: string, e: Record<string, unknown> = {}) => s.matching(event, e)[0]!.onCatch!;
    const next = Object.assign(async () => ({ value: ENGINE_TOOLS }), { called: false, error: new Error("boom") });
    expect((await caught("tool.list")(s.$, {}, next)).value.map((t: { name: string }) => t.name)).toEqual(KEPT);
    expect(await caught("tool.call", { tool: "board_read" })(s.$, { tool: "board_read" }, next)).toMatchObject({ deny: expect.any(String) });
    expect(await caught("agent.spawn")(s.$, {}, next)).toMatchObject({ deny: expect.any(String) });
    expect(await caught("command.run", { command: "fork" })(s.$, { command: "fork" }, next)).toMatchObject({ text: expect.any(String), isTextDisplayOnly: true });
    const commands = Object.assign(async () => ({ value: [{ name: "fork" }, { name: "help" }] }), { called: false, error: new Error("boom") });
    expect((await caught("command.list")(s.$, {}, commands)).value).toEqual([{ name: "help" }]);
  });

  it("with no daemon, adds no board tool and still takes out Claude Code's own team tools", async () => {
    await api.close();
    const s = await load();
    await start(s);
    await s.raise("turn.start", { text: "hi", turnId: "t1" }, (e) => ({ turnId: e.turnId }));
    const listed = await s.raise("tool.list", {}, () => ({ value: ENGINE_TOOLS }));
    expect(listed.value.map((t: { name: string }) => t.name)).toEqual(KEPT);
    expect(s.pending()).toEqual([]);
    // The daemon comes up: the next turn attaches, and the list is asked again.
    await openApi(owner);
    await s.raise("turn.start", { text: "again", turnId: "t2" }, (e) => ({ turnId: e.turnId }));
    expect(s.invalidated).toEqual(["tool.list"]);
    expect((await s.raise("tool.list", {}, () => ({ value: ENGINE_TOOLS }))).value).toHaveLength(KEPT.length + 7);
  });

  it("in a member's own Claude Code (DAEMON_MEMBER_TOKEN set), attaches nothing, adds no tool and lets everything through", async () => {
    const s = await load({ DAEMON_MEMBER_TOKEN: "dhm_member" });
    await start(s);
    await s.raise("turn.start", { text: "hi", turnId: "t1" }, (e) => ({ turnId: e.turnId }));
    expect((await s.raise("tool.list", {}, () => ({ value: ENGINE_TOOLS }))).value).toEqual(ENGINE_TOOLS);
    expect(await tool(s, "board_post", { body: "x", wake: [] })).toEqual({ result: "not answered by the module" });
    expect(await s.raise("agent.spawn", { agentType: "x" }, () => ({ agentId: "a1" }))).toEqual({ agentId: "a1" });
    expect(await s.raise("command.run", { command: "fork", args: "" }, () => ({ text: "ran" }))).toEqual({ text: "ran" });
    expect(await s.raise("command.list", {}, () => ({ value: [{ name: "fork" }] }))).toEqual({ value: [{ name: "fork" }] });
    expect(await s.raise("prompt.section", { name: "agent_teams", text: "x" }, () => ({ text: "kept" }))).toEqual({ text: "kept" });
    const sections = [{ id: "subagents", text: "s", scope: "shared" }];
    expect(await s.raise("prompt.compose", {}, () => ({ sections }))).toEqual({ sections });
    expect(s.fetched).toEqual([]);
    expect(s.pending()).toEqual([]);
    expect(hub.list()).toEqual([]);
  });
});
