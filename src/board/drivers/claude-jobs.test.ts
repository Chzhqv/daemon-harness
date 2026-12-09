/**
 * A Claude Code member's shell on the job engine. The member plugin answers Claude Code's own Bash
 * and TaskStop from the daemon, so every command of the member is a job: started, recorded, moved
 * to the background and stopped by the engine, with the engine's result.
 *
 * The fake `claude` (test/helpers/fake-claude.mjs) answers a Bash or TaskStop call the way the
 * plugin's hooks do: it reads the plugin written for the member, and sends what the hook sends to
 * the member socket with the run's token. The tests are numbered as the routing's items are.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { processStartTime } from "../../agent/tools/processes.js";
import { shellDoc } from "../../agent/tools/registry.js";
import { BASH_ARGUMENTS } from "../../agent/tools/shell.js";
import type { ClaudeDriverConfig, ResolvedModel } from "../../config.js";
import { openMemberApi, type MemberApi } from "../../daemon/member-api.js";
import { MemberTokens } from "../../daemon/tokens.js";
import { Jobs } from "../../jobs/jobs.js";
import { statePaths, type StatePaths } from "../../paths.js";
import type { BoardEvent } from "../../proto/board.js";
import type { BoardRuntime } from "../board.js";
import { deliverable } from "../fold.js";
import { BoardHub } from "../hub.js";
import { BoardStore } from "../store.js";
import { NO_WAKE_DELAY } from "../../../test/helpers/wake-delay.js";

const FAKE = fileURLToPath(new URL("../../../test/helpers/fake-claude.mjs", import.meta.url));
/** How long a command's own call is waited for in the tests that are about that cut. */
const WAIT_MS = 400;
/**
 * And in every other test: as in the daemon, far longer than any command of a test takes. With the
 * short cut a result depended on which of two timers came first: under load a command that was
 * being stopped at its 200 ms limit, or one that was only slow, was moved to the background instead.
 */
const LONG_WAIT_MS = 20_000;

let root: string;
let work: string;
let paths: StatePaths;
let store: BoardStore;
let hub: BoardHub;
let api: MemberApi;
let tokens: MemberTokens;
let scenario: string;
let log: string;
let claudeConfig: ClaudeDriverConfig;
/** The token of each member's latest run. */
const grants = new Map<string, string>();
const hubs: BoardHub[] = [];
/** Every tool result a test's members read, to check at the end what none of them may say. */
let read: string[];

async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function openHub(waitMs = LONG_WAIT_MS): BoardHub {
  const h = new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: () => {},
    resolveModel: (): ResolvedModel => ({ id: "fake/fake-model", provider: { id: "fake", url: "http://127.0.0.1:9" }, upstream: "fake-model" }),
    modelTier: (id) => (id.includes("haiku") ? 1 : id.includes("sonnet") ? 2 : 3),
    claude: claudeConfig,
    jobs: new Jobs({ logsDir: paths.jobsDir, recordsDir: paths.processGroupsDir, foregroundWaitMs: waitMs, graceMs: 300 }),
  });
  h.memberSocket = {
    socket: paths.memberSocket,
    mint: (b, handle) => {
      const grant = tokens.mint(b, handle);
      grants.set(handle, grant.token);
      return grant;
    },
  };
  hubs.push(h);
  return h;
}

async function script(s: Record<string, unknown[][]>): Promise<void> {
  await writeFile(scenario, JSON.stringify(s));
}

/** What the fake wrote of each run: its arguments and its first message. */
function runs(member: string): { args: string[]; input: string; tmp: string | null }[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .split("\n")
    .slice(0, -1) // what follows the last newline: nothing, or a line not finished yet
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as { member: string; args: string[]; input: string; tmp: string | null })
    .filter((r) => r.member === member);
}

const settles = (b: BoardRuntime, handle: string): string[] =>
  store
    .traceEnvelopes(b.id, handle)
    .flatMap((t) => (t.event.type === "run_settled" ? [`${t.event.reason}${t.event.error ? `: ${t.event.error}` : ""}`] : []));

/** The tool results of a member, in order. */
function results(b: BoardRuntime, handle: string): { text: string; isError: boolean }[] {
  const out = store.traceEnvelopes(b.id, handle).flatMap((t) => (t.event.type === "tool_result" ? [{ text: t.event.content.map((c) => (c.type === "text" ? c.text : "")).join(""), isError: t.event.is_error }] : []));
  for (const r of out) if (!read.includes(r.text)) read.push(r.text);
  return out;
}

const jobEvents = (b: BoardRuntime): BoardEvent[] => store.boardEnvelopes(b.id).map((e) => e.event).filter((e) => e.type.startsWith("job_"));
const ended = (b: BoardRuntime, job: number): Extract<BoardEvent, { type: "job_ended" }> | undefined =>
  jobEvents(b).find((e): e is Extract<BoardEvent, { type: "job_ended" }> => e.type === "job_ended" && e.job === job);
const spawned = (b: BoardRuntime, job: number): Extract<BoardEvent, { type: "job_spawned" }> | undefined =>
  jobEvents(b).find((e): e is Extract<BoardEvent, { type: "job_spawned" }> => e.type === "job_spawned" && e.job === job);
const alive = (pid: number): boolean => processStartTime(pid) !== null;
const wake = (b: BoardRuntime, handle: string, body = "go"): void => void b.post({ author: "human", thread: "general", body, wake: [handle] });
/** Nothing in the board's log is waiting to be told to `handle`. */
const nothingPending = (b: BoardRuntime, handle: string): boolean =>
  store
    .boardEnvelopes(b.id)
    .filter((e) => e.seq > store.cursor(b.id, handle))
    .every((e) => deliverable(handle, e, b.fold) === null);
const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The first line of every result: exit code (or why there is none), time, folder. */
const first = (exit: string, cwd = work): string => `exit ${escape(exit)}, \\d+\\.\\ds, cwd ${escape(cwd)}\\n`;

/** One request to the member socket's shell route, with `handle`'s current token: what a hook sends, or what it never would. */
function shell(handle: string, body: unknown): Promise<{ status: number; body: { text?: string; is_error?: boolean; message?: string } }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath: paths.memberSocket, method: "POST", path: "/v1/shell", headers: { "Content-Type": "application/json", "X-Daemon-Member-Token": grants.get(handle) ?? "" } },
      (res) => {
        let text = "";
        res.on("data", (d: Buffer) => (text += d.toString()));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) as { text?: string; is_error?: boolean; message?: string } }));
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "claude-jobs-"));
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
  grants.clear();
  read = [];
  hub = openHub();
  // The member socket serves whichever hub is the daemon's now.
  api = await openMemberApi({ socket: paths.memberSocket, board: (id) => hub.get(id), tokens, log: () => {} });
});

afterEach(async () => {
  // In every test: no result gave a task id of Claude Code's own, or named a tool this session has not.
  for (const text of read) expect(text).not.toMatch(/GetTask|TaskOutput|Command running in background with ID|backgroundTaskId/);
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

describe("a Claude Code member's Bash is a job of the daemon", () => {
  it("1. a Bash command runs as a job of the engine, through the member plugin: its process is the daemon's child and not Claude Code's", async () => {
    const b = hub.create({ cwd: work, lead: false });
    const ppid = join(root, "ppid");
    const env = join(root, "env");
    await script({
      w1: [
        [
          { bash: `echo "$PPID" > '${ppid}'; echo hello` },
          { bash: { command: `env | cut -d= -f1 | sort > '${env}'; echo "$DAEMON_BOARD $DAEMON_MEMBER"`, description: "what a command sees" } },
          { parallel: ["echo one", "echo two"] },
          { text: "done" },
        ],
      ],
    });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    wake(b, "w1");
    await until(() => settles(b, "w1").length === 1, "the run");
    expect(settles(b, "w1")).toEqual(["done"]);

    // The plugin written for this member answers Bash itself, and the fake did what its hook does.
    const module = readFileSync(join(paths.stateDir, "plugins", `b${b.id}-w1`, "hooks", "register.tsx"), "utf8");
    expect(module).toContain("on('tool.run', { tool: 'Bash' }");
    // The command's parent is the daemon (here: this process), not the Claude Code process.
    const session = store.traceEnvelopes(b.id, "w1").flatMap((t) => (t.event.type === "context" && t.event.kind === "claude_session" ? [t.event.text] : []))[0]!;
    const claudePid = Number(/^sess-w1-(\d+)$/.exec(session)![1]);
    expect(Number(readFileSync(ppid, "utf8"))).toBe(process.pid);
    expect(claudePid).not.toBe(process.pid);
    // Every call is a job on the board's log, its starter the member: four commands, four jobs.
    expect(jobEvents(b).map((e) => `${e.type} ${String(e["job"])}`)).toEqual(["job_spawned 1", "job_ended 1", "job_spawned 2", "job_ended 2", "job_spawned 3", "job_ended 3", "job_spawned 4", "job_ended 4"]);
    expect(spawned(b, 1)).toMatchObject({ owner: "w1", cwd: work, foreground: true, command: `echo "$PPID" > '${ppid}'; echo hello` });
    expect(ended(b, 1)).toMatchObject({ owner: "w1", ended: "exited", exit_code: 0, delivered_to: ["w1"], owed: [] });
    const [hello, seen, one, two] = results(b, "w1");
    expect(hello!.text).toMatch(new RegExp(`^${first("0")}hello\\n$`));
    expect(one!.text).toMatch(new RegExp(`^${first("0")}one\\n$`));
    expect(two!.text).toMatch(new RegExp(`^${first("0")}two\\n$`));
    // It has what the run has (who it is, the member socket and the run's token), and nothing of what started the daemon.
    expect(seen!.text).toMatch(new RegExp(`^${first("0")}b${b.id} w1\\n$`));
    const names = readFileSync(env, "utf8").trim().split("\n");
    expect(names).toEqual(expect.arrayContaining(["DAEMON_BOARD", "DAEMON_MEMBER", "DAEMON_MEMBER_SOCKET", "DAEMON_MEMBER_TOKEN", "DAEMON_RUN_TAG", "HOME", "PATH", "TMPDIR"]));
    expect(names.filter((n) => /^(VITEST|npm_|CLAUDECODE$|FAKE_CLAUDE|DAEMON_URL$|DAEMON_TOKEN$)/.test(n))).toEqual(process.env["FAKE_CLAUDE_SCENARIO"] !== undefined ? ["FAKE_CLAUDE_LOG", "FAKE_CLAUDE_SCENARIO"] : []);
    expect(hub.jobs.running()).toEqual([]);
  });

  it("2. the result is the engine's: its first line has the exit code, the time and the folder, and anything but exit 0 reads as an error result", async () => {
    const b = hub.create({ cwd: work, lead: false });
    await script({
      w1: [
        [
          { bash: "echo out; echo err >&2" },
          { bash: "echo no; exit 3" },
          { bash: "no-such-command-xyz" },
          { bash: "kill -SEGV $$" },
          { bash: "false | cat" },
          { bash: { command: "echo late; sleep 30", timeout: 200 } },
          { text: "done" },
        ],
      ],
    });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    wake(b, "w1");
    await until(() => settles(b, "w1").length === 1, "the run");
    const r = results(b, "w1");
    expect(r.map((x) => x.isError)).toEqual([false, true, true, true, true, true]);
    expect(r[0]!.text).toMatch(new RegExp(`^${first("0")}out\\nerr\\n$`));
    expect(r[1]!.text).toMatch(new RegExp(`^${first("3")}no\\n$`));
    expect(r[2]!.text).toMatch(new RegExp(`^${first("127")}.*no-such-command-xyz`));
    expect(r[3]!.text).toMatch(new RegExp(`^${first("none (killed by SIGSEGV)")}`));
    expect(r[4]!.text).toMatch(new RegExp(`^${first("1")}`)); // pipefail: the failure of `false` is the pipeline's
    expect(r[5]!.text).toMatch(new RegExp(`^${first("none (timed out: it ran past its time limit of 200 ms)")}late\\n$`));
    expect(ended(b, 6)).toMatchObject({ ended: "timed_out", stopped_by: "system" });
  });

  it("3. Bash keeps its own arguments and has neither cwd nor fresh: a call with either is refused whole, the text a member is given names no argument Bash refuses, and a joined result is enough to judge by", async () => {
    hub = openHub(WAIT_MS); // a call that joined a job waits no longer than this
    const b = hub.create({ cwd: work, leadDriver: "claude", leadModel: "sonnet" });
    const again = "echo x; sleep 30";
    await script({
      w1: [
        [
          // Refused by Claude Code itself, before any hook: its schema for Bash is closed.
          { bash: { command: "touch ran-cwd", cwd: "/tmp" } },
          { bash: { command: "touch ran-fresh", fresh: true } },
          // The same command twice: the second call joins the job the first one started.
          { bash: { command: again, run_in_background: true } },
          { bash: again },
          // To run it anew: stop the job, and run it again.
          { stop: "j1" },
          { bash: { command: again, run_in_background: true } },
          { sleep: 60_000 },
        ],
      ],
      w2: [[{ bash: again }, { text: "joined" }]],
    });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead", driver: "claude" });
    b.addMember({ handle: "w2", permission: "worker", owner: "lead", driver: "claude" });
    wake(b, "w1");
    await until(() => spawned(b, 2) !== undefined && results(b, "w1").length === 6, "the second start");
    const r = results(b, "w1");
    expect(r[0]).toEqual({ text: "InputValidationError: Bash failed due to the following issue:\nAn unexpected parameter `cwd` was provided", isError: true });
    expect(r[1]!.text).toContain("An unexpected parameter `fresh` was provided");
    expect([existsSync(join(work, "ran-cwd")), existsSync(join(work, "ran-fresh"))]).toEqual([false, false]);

    // The daemon refuses them too, whole, were one ever sent: nothing is started. Bash's own arguments are taken.
    const before = jobEvents(b).length;
    for (const extra of [{ cwd: "/tmp" }, { fresh: true }, { timeoutMs: 5 }]) {
      const refused = await shell("w1", { command: "touch ran-daemon", ...extra });
      expect(refused.status).toBe(200);
      expect(refused.body.is_error).toBe(true);
      expect(refused.body.text).toMatch(/^EARGS: /);
    }
    expect(existsSync(join(work, "ran-daemon"))).toBe(false);
    expect(jobEvents(b).length).toBe(before);
    const taken = await shell("w1", { command: "echo taken", timeout: 5000, run_in_background: false, description: "say it" });
    expect(taken.body).toMatchObject({ is_error: false, text: expect.stringMatching(new RegExp(`^${first("0")}taken\\n$`)) });

    // A call that joined its own job: which job, who started it, how long it has run, that the
    // output is that run's, and how to run the command anew.
    expect(r[3]!.isError).toBe(false);
    expect(r[3]!.text).toMatch(
      new RegExp(
        `^${first("none (still running)")}\\[joined job j1: you started this same command in this folder \\d+\\.\\ds before this call, and it is still that run\\. What follows is that run's output and result, not a new run's\\. ` +
          `To run it anew, stop that run with TaskStop \\{task_id: "j1"\\} and run the command again\\.\\]\\n\\[job j1 is still running in the background, and it has no time limit\\. [^\\n]*\\]\\nx\\n$`,
      ),
    );
    // Its starter was concerned already: the log has no join of its own.
    expect(jobEvents(b).filter((e) => e.type === "job_joined")).toEqual([]);
    expect(ended(b, 1)).toMatchObject({ ended: "stopped", stopped_by: "w1" });
    expect(r[5]!.text).toMatch(new RegExp(`^${first("none (still running)")}\\[job j2 was started in the background: it is running`));
    expect(spawned(b, 2)).toMatchObject({ command: again, owner: "w1" });

    // Another member joins a job it may not stop: it is told whose it is, and what it can do.
    wake(b, "w2");
    await until(() => settles(b, "w2").length === 1, "w2's run");
    expect(results(b, "w2")[0]!.text).toMatch(
      new RegExp(
        `^${first("none (still running)")}\\[joined job j2: @w1 started this same command in this folder \\d+\\.\\ds before this call, and it is still that run\\. What follows is that run's output and result, not a new run's\\. ` +
          `You may not stop it \\(it is @w1's\\): to have it run anew, ask @w1, or wait for this run to end and run the command again\\.\\]\\n`,
      ),
    );
    expect(jobEvents(b).filter((e) => e.type === "job_joined")).toEqual([{ type: "job_joined", job: 2, member: "w2" }]);

    // What the member is given to read: its system prompt and its first message. Bash is listed
    // with the arguments the daemon reads, every one of which the shell route takes, and nothing
    // in the text offers `cwd`, `fresh`, the daemon driver's stop tool or a task tool.
    const run = runs("w1")[0]!;
    const briefing = run.args[run.args.indexOf("--append-system-prompt") + 1]!;
    const listed = /^- Bash \{([^}]*)\}: /m.exec(briefing)![1]!.split(", ").map((a) => a.replace(/\?$/, ""));
    expect(listed).toEqual(["command", "timeout", "run_in_background"]);
    expect(listed).toEqual([...BASH_ARGUMENTS]);
    const bash = briefing.slice(briefing.indexOf("- Bash {"), briefing.indexOf("- TaskStop {"));
    expect(bash).not.toMatch(/fresh|timeoutMs|`cwd`|\bcwd[:?]/);
    for (const text of [briefing, run.input]) expect(text).not.toMatch(/`fresh`|\bfresh[:?]|fresh: true|timeoutMs|GetTask|job_stop|shell \{/);
    expect(bash).toContain("To run the command anew, stop the job, when you may, and run it again.");
  });

  it("4. a foreground command is cut at the wait and moves to the background: the result says the daemon moved it and gives the job id; a background start returns the job line at once", async () => {
    hub = openHub(WAIT_MS);
    const b = hub.create({ cwd: work, lead: false });
    await script({
      w1: [
        [
          { bash: { command: "echo behind; sleep 31", run_in_background: true } },
          { bash: "echo started; sleep 30" },
          { bash: { command: "echo limited; sleep 32", run_in_background: true, timeout: 60_000 } },
          { stop: "j1" },
          { stop: "j2" },
          { stop: "3" },
          { text: "done" },
        ],
      ],
    });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    wake(b, "w1");
    await until(() => settles(b, "w1").length === 1, "the run");
    const r = results(b, "w1");
    const logOf = (n: number): string => escape(join(paths.jobsDir, `b${b.id}`, `j${n}.log`));
    const then = (n: number): string =>
      `Its output is written to ${logOf(n)}\\. When it ends you are sent a message, which starts a run if you are in none: so do not poll it\\. To wait for it inside this run: job_wait \\{jobs: \\["j${n}"\\]\\}\\. To stop it: TaskStop \\{task_id: "j${n}"\\}\\.\\]\\n`;
    // Started in the background: the job's line at once. It was never waited for, so it was never moved.
    expect(r[0]).toMatchObject({ isError: false });
    expect(r[0]!.text).toMatch(new RegExp(`^${first("none (still running)")}\\[job j1 was started in the background: it is running, and it has no time limit\\. ${then(1)}`));
    expect(spawned(b, 1)).toMatchObject({ foreground: false, timeout_ms: null });
    // Waited for, and cut: the daemon moved it, and says so with the job id.
    expect(r[1]).toMatchObject({ isError: false });
    expect(r[1]!.text).toMatch(
      new RegExp(`^${first("none (still running)")}\\[the daemon moved this command to the background as job j2 after waiting \\d+\\.\\ds: it is still running, and it has no time limit\\. ${then(2)}started\\n$`),
    );
    expect(r[2]!.text).toMatch(new RegExp(`^${first("none (still running)")}\\[job j3 was started in the background: it is running, and it is stopped when it has run 60000 ms\\. ${then(3)}`));
    expect(jobEvents(b).filter((e) => e.type === "job_moved")).toEqual([{ type: "job_moved", job: 2, why: "wait_cut", after_ms: expect.any(Number) }]);
    // No result holds a task id of Claude Code's own: the only id is the job's.
    for (const [i, x] of r.slice(0, 3).entries()) {
      expect([...x.text.matchAll(/task_id: "([^"]*)"/g)].map((m) => m[1])).toEqual([`j${i + 1}`]);
      expect(x.text).not.toMatch(/bash_\d|shell_\d|background with ID/);
    }
    // 5. TaskStop with the job id stops each, answered in the shape TaskStop's own result has.
    for (const [i, n] of [[3, 1], [4, 2], [5, 3]] as const) {
      expect(r[i]!.isError).toBe(false);
      const answer = JSON.parse(r[i]!.text) as { message: string; task_id: string; task_type: string };
      expect(Object.keys(answer)).toEqual(["message", "task_id", "task_type"]);
      expect([answer.task_id, answer.task_type]).toEqual([`j${n}`, "local_bash"]);
      expect(answer.message).toMatch(new RegExp(`^stopped job j${n}\\.\\njob j${n} \\(\`[^\\n]*\`, started by @w1\\):\\n${first("none (stopped by @w1: no reason given)")}`));
    }
    expect(hub.jobs.running()).toEqual([]);
    for (const n of [1, 2, 3]) expect(alive(spawned(b, n)!.pid)).toBe(false);
  });

  it("5. job_wait waits for jobs by id, for any or for all, at most its timeout and never longer than a command's own wait; a stop by a member that may not is refused, and one up the starter's chain is not", async () => {
    hub = openHub(WAIT_MS);
    const b = hub.create({ cwd: work, leadDriver: "claude", leadModel: "sonnet" });
    const gate = join(root, "gate");
    await script({
      w1: [
        [
          { bash: { command: `until [ -e '${gate}' ]; do sleep 0.02; done; echo one`, run_in_background: true } },
          { bash: { command: "echo two; sleep 30", run_in_background: true } },
          { tool: { name: "job_wait", arguments: { jobs: ["j1", "j2"], timeout: 150 } } }, // neither has ended
          { own: `: > '${gate}'` },
          { tool: { name: "job_wait", arguments: { jobs: ["j1", "j2"] } } }, // any: j1 ends
          { tool: { name: "job_wait", arguments: { jobs: ["j1", "j2"], until: "all", timeout: 600_000 } } }, // all: cut at the wait
          { tool: { name: "job_wait", arguments: { jobs: ["j9"] } } },
          { text: "left j2 running" },
        ],
        [{ text: "told" }],
      ],
      w2: [[{ stop: "j2" }, { text: "refused" }]],
      lead: [[{ stop: "j2" }, { text: "stopped it" }]],
    });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead", driver: "claude" });
    b.addMember({ handle: "w2", permission: "worker", owner: "lead", driver: "claude" });
    wake(b, "w1");
    await until(() => settles(b, "w1").length === 1, "w1's run");
    const r = results(b, "w1").map((x) => ({ ...x, text: x.text.replace(/\n\[tools: [^\]]*\]$/, "") }));
    const head = (n: number, command: string): string => `job j${n} \\(\`${escape(command)}\`, started by @w1\\):\\n`;
    const one = `until [ -e '${gate}' ]; do sleep 0.02; done; echo one`;
    const running = (n: number): string => `${first("none (still running)")}\\[it is still running; its output so far follows, and all of it is written to ${escape(join(paths.jobsDir, `b${b.id}`, `j${n}.log`))}\\]\\n`;
    // Neither ended inside 150 ms: each is given as running, with its output so far.
    expect(r[2]!.isError).toBe(false);
    expect(r[2]!.text).toMatch(new RegExp(`^${head(1, one)}${running(1)}\\(no output yet\\)\\n\\n${head(2, "echo two; sleep 30")}${running(2)}two\\n$`));
    // Any: it returns when the first ends, with that job's result and the other's line.
    expect(r[4]!.isError).toBe(false);
    expect(r[4]!.text).toMatch(new RegExp(`^${head(1, one)}${first("0")}one\\n\\n${head(2, "echo two; sleep 30")}${running(2)}two\\n$`));
    expect(ended(b, 1)).toMatchObject({ delivered_to: ["w1"], owed: [] }); // given to the waiter: nobody is told again
    // All, with a timeout far over the cap: it is cut at the wait a command's own call has (here 0.4 s, 25 s in a daemon).
    expect(r[5]!.text).toMatch(new RegExp(`^${head(1, one)}${first("0")}\\[its last lines, at most 20\\]\\none\\n\\n${head(2, "echo two; sleep 30")}${running(2)}two\\n$`));
    expect(r[6]).toEqual({ text: "job j9: there is no such job on this board\n", isError: true });
    expect(alive(spawned(b, 2)!.pid)).toBe(true);

    // w2 did not start it, and w1 is not a worker of w2's: refused, and told whose it is.
    wake(b, "w2");
    await until(() => settles(b, "w2").length === 1, "w2's run");
    expect(results(b, "w2")[0]).toEqual({
      text: "EPERM: @w2 may not stop job j2: @w1 started it. A job is stopped by the member that started it, by a member that started that member (up to the lead), or by the human. Ask @w1.",
      isError: true,
    });
    expect(alive(spawned(b, 2)!.pid)).toBe(true);
    expect(jobEvents(b).some((e) => e.type === "job_stop")).toBe(false);

    // The lead started w1: it may. The starter is told of the end in a message of its own.
    b.post({ author: "human", thread: "main", body: "stop it", wake: ["lead"] });
    await until(() => settles(b, "lead").length === 1 && settles(b, "w1").length === 2, "the lead's run and w1's next");
    expect(JSON.parse(results(b, "lead")[0]!.text)).toMatchObject({ task_id: "j2", task_type: "local_bash", message: expect.stringMatching(/^stopped job j2\.\njob j2 \(`echo two; sleep 30`, started by @w1\):\nexit none \(stopped by @lead: no reason given\), /) });
    expect(ended(b, 2)).toMatchObject({ ended: "stopped", stopped_by: "lead", delivered_to: ["lead"], owed: ["w1"] });
    expect(alive(spawned(b, 2)!.pid)).toBe(false);
    expect(runs("w1")[1]!.input).toMatch(new RegExp(`^Job j2 has ended: \`echo two; sleep 30\`, which you started\\.\\n${first("none (stopped by @lead: no reason given)")}`));
  });

  it("6. a hook call that is cut, or a member whose connection drops, moves the job, and a stopped run stops it: no command is left running behind a failed tool call", async () => {
    // The long wait, so that the command is still its call's when the caller goes away.
    const b = hub.create({ cwd: work, lead: false });
    const other = hub.create({ cwd: work, lead: false });
    // w2's Claude Code dies once this file exists: the test makes it when it has seen the job start.
    const w2Dies = join(root, "w2-dies");
    await script({
      w1: [[{ bash: "echo a; sleep 30", cut: 150 }, { text: "gave up" }], [{ text: "told" }]],
      w2: [[{ bash: "echo b; sleep 30", die: w2Dies }], [{ text: "told" }]],
      w3: [[{ bash: "echo c; sleep 30" }]],
    });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    b.addMember({ handle: "w2", permission: "worker", driver: "claude" });
    other.addMember({ handle: "w3", permission: "worker", driver: "claude" });

    // The hook's request is given up: the call fails, and the command goes on as a tracked job.
    wake(b, "w1");
    await until(() => settles(b, "w1").length === 1, "w1's run");
    expect(results(b, "w1")[0]).toEqual({
      text: "The daemon did not answer this command (no answer within 150 ms). If the command had started, it goes on as a job of the board, and its end is sent to you as a message: do not run it again before that.",
      isError: true,
    });
    expect(jobEvents(b).filter((e) => e.type === "job_moved")).toEqual([{ type: "job_moved", job: 1, why: "caller_gone", after_ms: expect.any(Number) }]);
    expect(hub.jobs.get(`b${b.id}`, 1)?.owner).toBe("w1");
    expect(alive(spawned(b, 1)!.pid)).toBe(true);

    // Claude Code dies in the middle of the call: its run ends in an error, the command goes on as a tracked job.
    // It dies only once the job has started: on a fixed timer, a loaded daemon started the job after it had died.
    wake(b, "w2");
    await until(() => spawned(b, 2) !== undefined, "w2's command to start");
    await writeFile(w2Dies, "");
    await until(() => settles(b, "w2").length === 1 && jobEvents(b).filter((e) => e.type === "job_moved").length === 2, "w2's run to end and its job to move");
    expect(settles(b, "w2")[0]).toMatch(/^error: .*exited with 7/);
    expect(jobEvents(b).filter((e) => e.type === "job_moved")[1]).toMatchObject({ job: 2, why: "caller_gone" });
    expect(alive(spawned(b, 2)!.pid)).toBe(true);
    expect(b.fold.jobs.size).toBe(2);

    // Each end is reported to its starter, though the call that started it failed.
    await b.stopJob("human", 1, "not needed");
    await b.stopJob("human", 2, "not needed");
    await until(() => settles(b, "w1").length === 2 && settles(b, "w2").length === 2, "both to be told");
    expect(ended(b, 1)).toMatchObject({ ended: "stopped", stopped_by: "human", owed: ["w1"] });
    expect(ended(b, 2)).toMatchObject({ ended: "stopped", stopped_by: "human", owed: ["w2"] });
    expect(runs("w1")[1]!.input).toMatch(new RegExp(`^Job j1 has ended: \`echo a; sleep 30\`, which you started\\.\\n${first("none (stopped by @human: not needed)")}`));
    expect(runs("w2")[1]!.input).toMatch(new RegExp(`Job j2 has ended: \`echo b; sleep 30\`, which you started\\.\\n${first("none (stopped by @human: not needed)")}`));

    // A run that is stopped stops the command its call still waits for.
    wake(other, "w3");
    await until(() => spawned(other, 1) !== undefined, "w3's command");
    const pid = spawned(other, 1)!.pid;
    await other.interruptAll();
    expect(settles(other, "w3")).toEqual(["interrupted"]);
    // Its stop was recorded before the first signal; its end follows once its tree is gone.
    expect(jobEvents(other).filter((e) => e.type === "job_stop")).toEqual([{ type: "job_stop", job: 1, by: "w3", reason: "its run was stopped", timeout: false }]);
    await until(() => ended(other, 1) !== undefined, "the stopped command's end");
    expect(ended(other, 1)).toMatchObject({ ended: "stopped", stopped_by: "w3", owed: [] });
    expect(jobEvents(other).some((e) => e.type === "job_moved")).toBe(false);

    expect(hub.jobs.running()).toEqual([]);
    for (const p of [spawned(b, 1)!.pid, spawned(b, 2)!.pid, pid]) expect(alive(p)).toBe(false);
  });

  it("7. a job that ends in the background wakes its starter and each member that joined and was not given the result, with a message of its own; one whose end a waiter received wakes nobody", async () => {
    hub = openHub(WAIT_MS); // a call that joined a job waits no longer than this
    const b = hub.create({ cwd: work, lead: false });
    const quiet = hub.create({ cwd: work, lead: false });
    const gate = join(root, "gate");
    const command = `until [ -e '${gate}' ]; do sleep 0.02; done; seq 1 30; exit 4`;
    await script({
      w1: [[{ bash: { command, run_in_background: true } }, { text: "started" }], [{ text: "read it" }]],
      w2: [[{ bash: command }, { text: "joined" }], [{ text: "read it" }]],
      w3: [[{ bash: { command: "sleep 0.1; echo x", run_in_background: true } }, { tool: { name: "job_wait", arguments: { jobs: ["j1"] } } }, { text: "waited" }]],
    });
    for (const h of ["w1", "w2"]) b.addMember({ handle: h, permission: "worker", driver: "claude" });
    quiet.addMember({ handle: "w3", permission: "worker", driver: "claude" });
    wake(b, "w1");
    await until(() => settles(b, "w1").length === 1, "w1's run");
    wake(b, "w2");
    await until(() => settles(b, "w2").length === 1, "w2's run");
    expect(jobEvents(b).map((e) => e.type)).toEqual(["job_spawned", "job_joined"]);
    expect(results(b, "w2")[0]!.text).toMatch(new RegExp(`^${first("none (still running)")}\\[joined job j1: @w1 started this same command`));

    // It ends with nobody waiting: each of the two is sent its end, and that starts a run of each.
    await writeFile(gate, "");
    await until(() => settles(b, "w1").length === 2 && settles(b, "w2").length === 2, "both to be told");
    const end = ended(b, 1)!;
    expect(end).toMatchObject({ ended: "exited", exit_code: 4, delivered_to: [], owed: ["w1", "w2"], log: join(paths.jobsDir, `b${b.id}`, "j1.log") });
    const last20 = Array.from({ length: 20 }, (_, i) => String(i + 11)).join("\n");
    const message = (whose: string, then: string): RegExp =>
      new RegExp(`^Job j1 has ended: \`${escape(command)}\`, ${whose}\\.\\n${first("4")}\\[its last lines, at most 20; all of its output is in ${escape(end.log!)}\\]\\n${last20}\\n\\n${then}`);
    // The starter also reads the post that woke the other, which came after its last run, as one
    // line: it is of a thread the starter is in, and not for it. The other has nothing new.
    expect(runs("w1")[1]!.input).toMatch(message("which you started", `New posts on b${b.id} since you last ran:\\n\\n#general · post \\d+ · @human: go \\(2 B\\)$`));
    expect(runs("w2")[1]!.input).toMatch(message("which @w1 started and you joined", `No new posts on b${b.id} since you last ran\\.$`));
    // In the trace it is a message of its own, before the wake prompt.
    const kinds = store.traceEnvelopes(b.id, "w1").flatMap((t) => (t.event.type === "context" ? [t.event.kind] : []));
    expect(kinds.slice(-2)).toEqual(["job_end", "wake"]);
    expect(store.traceEnvelopes(b.id, "w1").filter((t) => t.event.type === "run_started").at(-1)!.event).toMatchObject({ trigger: { kind: "notified", from: "system" } });
    // Told once: nothing is left to tell either.
    expect([nothingPending(b, "w1"), nothingPending(b, "w2")]).toEqual([true, true]);
    expect([settles(b, "w1").length, settles(b, "w2").length]).toEqual([2, 2]);

    // A job whose end the member received while it waited: its end is owed to nobody, and no run starts.
    wake(quiet, "w3");
    await until(() => settles(quiet, "w3").length === 1, "w3's run");
    expect(results(quiet, "w3")[1]!.text).toMatch(new RegExp(`^job j1 \\(\`sleep 0\\.1; echo x\`, started by @w3\\):\\n${first("0")}x\\n`));
    expect(ended(quiet, 1)).toMatchObject({ exit_code: 0, delivered_to: ["w3"], owed: [] });
    expect(nothingPending(quiet, "w3")).toBe(true);
    expect(quiet.working).toBe(0);
    expect(runs("w3")).toHaveLength(1);
  });

  it("7b. a daemon that dies in the middle of a run: after the restart the member's run is picked up again, and it is told which of its jobs died, each in a message of its own, once", async () => {
    hub = openHub(20_000);
    const old = hub;
    const b = old.create({ cwd: work, lead: false });
    await script({
      w1: [
        [{ bash: { command: "echo behind; sleep 300", run_in_background: true } }, { bash: "echo waited; sleep 300" }, { text: "never said" }],
        [{ text: "picked up" }],
      ],
    });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    wake(b, "w1");
    await until(() => jobEvents(b).filter((e) => e.type === "job_spawned").length === 2, "both commands");
    const logs = [1, 2].map((n) => join(paths.jobsDir, `b${b.id}`, `j${n}.log`));
    await until(() => logs.every((f) => existsSync(f) && readFileSync(f, "utf8").length > 0), "their output");
    const cursor = store.cursor(b.id, "w1");

    // The daemon is gone in the middle of the second call: a new one on the same database. The run
    // never settled, and nothing recorded how the two jobs ended.
    hub = openHub(20_000);
    expect(hub.loadAll()).toEqual({ boards: 1, interrupted: 1, jobs: 2 });
    expect(store.cursor(b.id, "w1")).toBe(cursor); // the interrupted run moved nothing
    const now = hub.get(b.id);
    for (const n of [1, 2]) expect(ended(now, n)).toMatchObject({ owner: "w1", ended: "lost", ms: null, delivered_to: [], owed: ["w1"] });
    hub.startAll();
    await until(() => settles(now, "w1").length === 2, "the run that picks it up");
    expect(settles(now, "w1")).toEqual(["interrupted", "done"]);
    const input = runs("w1")[1]!.input;
    const died = (n: number, command: string, said: string): string =>
      `Job j${n} has ended: \`${command}\`, which you started.\nexit none (the daemon was not running when it ended, so how it ended is not known), time not known, cwd ${work}\n[its last lines, at most 20; all of its output is in ${logs[n - 1]}]\n${said}\n`;
    expect(input).toContain(died(1, "echo behind; sleep 300", "behind"));
    expect(input).toContain(died(2, "echo waited; sleep 300", "waited"));
    expect(input).toContain("Your previous run was interrupted");
    expect(input.indexOf("Job j2 has ended")).toBeLessThan(input.indexOf("Your previous run was interrupted")); // each its own message, before the posts
    // The cursor is past both ends now: told once.
    expect(store.cursor(b.id, "w1")).toBe(store.board(b.id)!.head_seq);
    expect(nothingPending(now, "w1")).toBe(true);
    expect(now.recover()).toEqual({ interrupted: [], jobs: [] });
  });

  it("8. each member has a temp folder of its own, set for its jobs and named in its environment text", async () => {
    const b = hub.create({ cwd: work, lead: false });
    const say = `echo "$TMPDIR" > '${root}'/tmp-$DAEMON_MEMBER; mktemp > '${root}'/made-$DAEMON_MEMBER`;
    await script({ w1: [[{ bash: say }, { text: "done" }]], w2: [[{ bash: say }, { text: "done" }]] });
    for (const h of ["w1", "w2"]) b.addMember({ handle: h, permission: "worker", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "go", wake: ["w1", "w2"] });
    await until(() => settles(b, "w1").length === 1 && settles(b, "w2").length === 1, "both runs");
    const folder = (h: string): string => readFileSync(join(root, `tmp-${h}`), "utf8").trim();
    for (const h of ["w1", "w2"]) {
      // Its jobs have it as TMPDIR, and what they make with mktemp is inside it.
      expect(folder(h)).toBe(b.tmpOf(h));
      expect(readFileSync(join(root, `made-${h}`), "utf8").startsWith(`${folder(h)}/`)).toBe(true);
      expect(statSync(folder(h)).mode & 0o777).toBe(0o700);
      // Claude Code itself has the same one, and the member's environment text names it.
      expect(runs(h)[0]!.tmp).toBe(folder(h));
      expect(runs(h)[0]!.input).toContain(`\n- temp folder: ${folder(h)} (yours alone, and TMPDIR in every command you run: put scratch files there, not in /tmp)\n`);
    }
    expect(folder("w1")).not.toBe(folder("w2"));
    expect(folder("w1").startsWith(`${tmpdir()}/`)).toBe(true);
    expect(folder("w1").startsWith(paths.home)).toBe(false);
  });

  it("9. the briefing is generated from the tool catalog: it describes the routing as the behaviour of Bash, TaskStop and job_wait, and holds no line the routing makes untrue", async () => {
    const b = hub.create({ cwd: work, leadDriver: "claude", leadModel: "sonnet" });
    await script({ w1: [[{ text: "read" }]], lead: [[{ text: "read" }]] });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead", driver: "claude" });
    wake(b, "w1");
    b.post({ author: "human", thread: "main", body: "go", wake: ["lead"] });
    await until(() => settles(b, "w1").length === 1 && settles(b, "lead").length === 1, "both runs");
    for (const h of ["w1", "lead"]) {
      const run = runs(h)[0]!;
      const briefing = run.args[run.args.indexOf("--append-system-prompt") + 1]!;
      // Bash, from the catalog's own text for it, word for word.
      expect(briefing).toContain(`- Bash {command, timeout?, run_in_background?}: ${shellDoc("claude")}\n    command: `);
      for (const said of [
        "as a job of the daemon",
        "It is a process of the daemon, not of Claude Code.", // 1
        "The result starts with `exit N, <time>, cwd <folder>`", // 2
        "Anything but exit 0 is a failed call", // 2
        "A wait is cut after 25 s: the command then goes on in the background as job `j<n>`, and the result says that the daemon moved it, gives the job id and names the file its output is written to.", // 4
        "With `run_in_background` the command is started as a job and the call returns its line at once, without waiting.", // 4
        "When a job ends in the background you are sent a message of its own: its exit code, time, folder, last 20 lines and that file.", // 7
        "The message starts a run if you are in none, so do not poll a job.", // 7
        "To wait for one inside a run use job_wait; to stop one, call TaskStop with the job id.", // 5
        "its result says which job it joined, who started it, how long it has run, and that the output is that run's", // 3
        "- TaskStop {task_id}: Stop a job of this board (`j<n>`) and everything it started: SIGTERM, then SIGKILL after 2 s. You may stop a job you started, and one started by a worker you started or by a worker below it; nobody else's, and a refusal says whose it is.", // 5
        "It stops nothing else: this session has no background tasks of Claude Code's own.",
        "- job_wait {jobs, until?, timeout?}: Wait for jobs of this board to end.", // 5
        "timeout: How long to wait at most, in ms. Default and most: 25000.",
        "A job you leave running goes on after your run ends, until it ends, is stopped or reaches its time limit. So before you reply, stop the jobs you no longer need.",
      ]) {
        expect(briefing, said).toContain(said);
      }
      // What the routing made untrue is gone: a command left running is no longer stopped with the run.
      expect(briefing).not.toMatch(/is stopped soon after|never say a server of yours is still running|wait for the commands you need before you reply/);
      // 8: the temp folder is in the environment text, which is the member's first message.
      expect(run.input).toContain(`- temp folder: ${b.tmpOf(h)} `);
      // One briefing for every member with the same tools: it names no folder and no member.
      expect(briefing).not.toContain(b.tmpOf(h));
    }
  });

  it("10. the ledger takes a shell command's time from its job: one that went on in the background counts as over 60 s by how long it ran, not by how long its call took", async () => {
    const b = hub.create({ cwd: work, lead: false });
    await script({ w1: [[{ bash: "echo quick" }, { bash: { command: "echo slow; sleep 300", run_in_background: true } }, { text: "done" }], [{ text: "told" }]] });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    wake(b, "w1");
    await until(() => settles(b, "w1").length === 1, "the run");
    const now = Date.now();
    // Its call returned at once, and the command runs on: not long yet, long once it has run a minute.
    expect(b.ledger(now).runs[0]).toMatchObject({ handle: "w1", driver: "claude", shell_calls: 2, shell_long: 0 });
    expect(b.ledger(now + 61_000).runs[0]).toMatchObject({ shell_calls: 2, shell_long: 1 });
    // Once it has ended, its time is the job's own, whenever the ledger is read.
    await b.stopJob("human", 2);
    await until(() => settles(b, "w1").length === 2, "w1 to be told");
    expect(ended(b, 2)!.ms).toBeLessThan(60_000);
    expect(b.ledger(now + 600_000).runs[0]).toMatchObject({ shell_calls: 2, shell_long: 0 });
  });
});

describe("what a Claude Code member's job can do", () => {
  it("the stuck-run case: a command that never ends leaves its run free to end, stays a tracked job, and stopping it leaves no process", async () => {
    hub = openHub(WAIT_MS);
    const b = hub.create({ cwd: work, lead: false });
    const childFile = join(root, "child.pid");
    await script({
      w1: [
        [{ bash: `setsid sleep 1000 & echo $! > '${childFile}'; echo stuck; while :; do sleep 1; done` }, { text: "it is still running; I leave it" }],
        [{ stop: "j1" }, { text: "stopped" }],
      ],
    });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    wake(b, "w1");
    await until(() => settles(b, "w1").length === 1, "the run to end");
    // The run ended by itself; the command did not, and the daemon still has it.
    expect(settles(b, "w1")).toEqual(["done"]);
    expect(results(b, "w1")[0]!.text).toMatch(new RegExp(`^${first("none (still running)")}\\[the daemon moved this command to the background as job j1 `));
    const leader = spawned(b, 1)!.pid;
    const child = Number(readFileSync(childFile, "utf8"));
    const job = hub.jobs.get(`b${b.id}`, 1)!;
    expect(job.owner).toBe("w1");
    expect([b.fold.jobs.size, alive(leader), alive(child)]).toEqual([1, true, true]);
    await until(() => job.known.some((m) => m.pid === child), "the child that left the group to be on record");
    expect(readdirSync(paths.processGroupsDir)).toContain(`${leader}-${spawned(b, 1)!.start}`);

    // Its starter stops it in a later run: the whole tree goes, the one that left the group too.
    wake(b, "w1", "stop it");
    await until(() => settles(b, "w1").length === 2, "the second run");
    expect(JSON.parse(results(b, "w1")[1]!.text)).toMatchObject({ task_id: "j1", message: expect.stringMatching(/^stopped job j1\./) });
    expect(ended(b, 1)).toMatchObject({ ended: "stopped", stopped_by: "w1", remained: [], owed: [] });
    expect([alive(leader), alive(child)]).toEqual([false, false]);
    expect([b.fold.jobs.size, hub.jobs.running().length]).toEqual([0, 0]);
    expect(readdirSync(paths.processGroupsDir).filter((n) => n.startsWith(`${leader}-`))).toEqual([]);
  });

  it("the lead is not sandboxed: its job commits and pushes to a local bare remote, and sees the display, session-bus and ssh-agent variables Claude Code's own shell saw", async () => {
    const remote = join(root, "remote.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    // What the daemon was started with, as far as a test can say: set here where the machine has none.
    const session = { DISPLAY: ":77", WAYLAND_DISPLAY: "wayland-77", XAUTHORITY: join(root, "xauth"), DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/77/bus", SSH_AUTH_SOCK: join(root, "agent.sock"), XDG_RUNTIME_DIR: "/run/user/77" };
    const saved = Object.fromEntries(Object.keys(session).map((k) => [k, process.env[k]]));
    Object.assign(process.env, session);
    try {
      const show = Object.keys(session).map((k) => `${k}=$${k}`).join(" ");
      const repo = join(work, "repo");
      mkdirSync(repo);
      const b = hub.create({ cwd: repo, leadDriver: "claude", leadModel: "sonnet" });
      await script({
        lead: [
          [
            { own: `echo "${show}" > '${root}/own-env'` }, // Claude Code's own shell, as it was
            { bash: `echo "${show}" > '${root}/job-env'` },
            { bash: "git init -q -b main . && echo one > a.txt && git add a.txt && git -c user.name=lead -c user.email=lead@example.invalid commit -q -m 'first' && git remote add origin ../../remote.git && git push -q origin main && git log --oneline | wc -l" },
            { text: "pushed" },
          ],
        ],
      });
      b.post({ author: "human", thread: "main", body: "go", wake: ["lead"] });
      await until(() => settles(b, "lead").length === 1, "the lead's run");
      const r = results(b, "lead");
      expect(r[2]).toEqual({ text: expect.stringMatching(new RegExp(`^${first("0", repo)}1\\n$`)), isError: false });
      expect(execFileSync("git", ["--git-dir", remote, "log", "--format=%an %s", "main"], { encoding: "utf8" })).toBe("lead first\n");
      const own = readFileSync(join(root, "own-env"), "utf8");
      expect(readFileSync(join(root, "job-env"), "utf8")).toBe(own);
      expect(own.trim()).toBe(Object.entries(session).map(([k, v]) => `${k}=${v}`).join(" "));
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
