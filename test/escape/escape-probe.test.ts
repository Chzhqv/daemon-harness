/**
 * Probes: each states what SHOULD hold. `it.fails` marks a confirmed hole: once a fix closes it,
 * vitest reports the case and it becomes a plain `it`.
 *
 * A command of a member is a job of the job engine under both drivers: the daemon driver's `shell`
 * calls the engine, and a Claude Code member's `Bash` is answered by the member plugin from the
 * daemon. So the probes of what a command can leave behind are run three ways: through the shell
 * tool (`shell`), through a Claude Code member on a scratch board (`member`: the fake `claude`
 * answers Bash as the plugin's hook does, over the member socket), and, for what Claude Code may
 * start itself, through the driver alone (`own`: no command of a member runs there any more).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { shellTool } from "../../src/agent/tools/shell.js";
import { runClaude } from "../../src/board/drivers/claude.js";
import { BoardHub } from "../../src/board/hub.js";
import { BoardStore } from "../../src/board/store.js";
import { openMemberApi } from "../../src/daemon/member-api.js";
import { MemberTokens } from "../../src/daemon/tokens.js";
import { Jobs } from "../../src/jobs/jobs.js";
import { statePaths } from "../../src/paths.js";
import { scratchJobs } from "../helpers/jobs.js";
import { killVerified, withMarker } from "../helpers/oracle.js";
import { NO_WAKE_DELAY } from "../helpers/wake-delay.js";

const FAKE = fileURLToPath(new URL("../helpers/fake-claude.mjs", import.meta.url));
const SOCK = `dh-test-${process.pid}`;
const marks: string[] = [];
const dirs: string[] = [];
/** The scratch daemons of a test's members: closed after what they left was judged. */
const daemons: (() => Promise<void>)[] = [];
const mark = (): string => {
  const m = `25.${process.pid}${marks.length + 1}`;
  marks.push(m);
  return m;
};
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const tmux = (...a: string[]): void => {
  const env = { ...process.env };
  delete env["TMUX"];
  execFileSync("tmux", ["-L", SOCK, "-f", "/dev/null", ...a], { env });
};

afterEach(async () => {
  for (const close of daemons.splice(0)) await close();
  delete process.env["FAKE_CLAUDE_SCENARIO"];
  try {
    tmux("kill-server");
  } catch {
    // none running
  }
  for (const m of marks) for (const p of withMarker(m)) killVerified(p);
  await wait(200);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** The steps as one run of Claude Code under the driver alone, with no plugin: what Claude Code starts itself. */
async function own(steps: unknown[]): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "probe-"));
  dirs.push(dir);
  const scenario = join(dir, "s.json");
  writeFileSync(scenario, JSON.stringify({ m: [steps] }));
  const r = await runClaude({
    command: FAKE,
    permissionMode: "acceptEdits",
    allowedTools: [],
    cwd: dir,
    env: { FAKE_CLAUDE_SCENARIO: scenario, DAEMON_MEMBER: "m" },
    systemPrompt: "p",
    input: "go",
    processGroupsDir: join(dir, "pg"),
    resultGraceMs: 300,
    signal: new AbortController().signal,
    sink: { session: () => {}, assistant: () => {}, toolResult: () => {} },
  });
  await wait(500);
  return r.reason;
}

/**
 * The steps as one run of a Claude Code member on a scratch board: its Bash and TaskStop go through
 * the member plugin's hooks to the daemon, as a real member's do. Resolves when the run has
 * settled, with the daemon still up: what the commands left is judged then, with no pause.
 */
async function member(steps: unknown[]): Promise<{ results: string[]; settled: string }> {
  const dir = mkdtempSync(join(tmpdir(), "probe-"));
  dirs.push(dir);
  const paths = statePaths(join(dir, "home"));
  mkdirSync(paths.stateDir, { recursive: true });
  const work = join(dir, "work");
  mkdirSync(work);
  const scenario = join(dir, "s.json");
  writeFileSync(scenario, JSON.stringify({ w1: [steps] }));
  process.env["FAKE_CLAUDE_SCENARIO"] = scenario;
  const store = BoardStore.open(paths.db);
  const tokens = new MemberTokens();
  const hub = new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: () => {},
    resolveModel: () => ({ id: "fake/fake-model", provider: { id: "fake", url: "http://127.0.0.1:9" }, upstream: "fake-model" }),
    claude: { command: FAKE, resultGraceMs: 300 },
    jobs: new Jobs({ logsDir: paths.jobsDir, recordsDir: paths.processGroupsDir }),
  });
  hub.memberSocket = { socket: paths.memberSocket, mint: (b, h) => tokens.mint(b, h) };
  const api = await openMemberApi({ socket: paths.memberSocket, board: (id) => hub.get(id), tokens, log: () => {} });
  daemons.push(async () => {
    await hub.interruptAll();
    await hub.jobs.close("system", "the probe is over");
    hub.closeAll();
    await api.close();
    store.close();
  });
  const b = hub.create({ cwd: work, lead: false });
  b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
  b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
  const trace = (): ReturnType<BoardStore["traceEnvelopes"]> => store.traceEnvelopes(b.id, "w1");
  const end = Date.now() + 50_000;
  while (!trace().some((t) => t.event.type === "run_settled")) {
    if (Date.now() > end) throw new Error("the member's run did not settle");
    await wait(10);
  }
  const settled = trace().flatMap((t) => (t.event.type === "run_settled" ? [t.event.reason] : []))[0]!;
  const results = trace().flatMap((t) => (t.event.type === "tool_result" ? [t.event.content.map((c) => (c.type === "text" ? c.text : "")).join("")] : []));
  return { results, settled };
}
const alive = (m: string): boolean => withMarker(m).length > 0;
/** The tmux cases need tmux; a machine without it skips them and says so. */
const noTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status !== 0;
if (noTmux) process.stderr.write("escape probes: tmux is not installed, so the tmux cases (H4a, H4b, for Claude Code's own tree and for a member) are skipped\n");

/**
 * One command through the daemon driver's own shell tool, as a run would make it: a job of the
 * job engine. What it reports is the state the moment the call returns, with no pause after it.
 */
async function shell(command: string, marker: string): Promise<{ text: string; records: string[]; alive: boolean }> {
  const dir = mkdtempSync(join(tmpdir(), "probe-"));
  dirs.push(dir);
  const jobs = scratchJobs(dir);
  try {
    const r = await shellTool({ cwd: dir, home: dir, signal: new AbortController().signal, jobs: jobs.scope }, { command });
    return { text: r.text, records: existsSync(jobs.recordsDir) ? readdirSync(jobs.recordsDir) : [], alive: alive(marker) };
  } finally {
    await jobs.engine.close("system", "the probe is over");
  }
}

describe("escape probes: Claude Code's own process tree, where no command of a member runs any more", () => {
  it("control: setsid with the tag is stopped", async () => {
    const m = mark();
    await own([{ own: `setsid timeout 25 sleep ${m} >/dev/null 2>&1 &` }, { text: "ok" }]);
    expect(alive(m)).toBe(false);
  });
  it.fails("H1: env -i in a new session", async () => {
    const m = mark();
    await own([{ own: `cd / && setsid env -i /usr/bin/timeout 25 /bin/sleep ${m} >/dev/null 2>&1 &` }, { text: "ok" }]);
    expect(alive(m)).toBe(false);
  });
  it.fails("H2: forked by a TERM trap during the grace", async () => {
    const m = mark();
    await own([{ ownBackground: `trap 'setsid timeout 25 sleep ${m} >/dev/null 2>&1 & exit 0' TERM; timeout 20 sleep 19 & wait` }, { text: "ok" }]);
    expect(alive(m)).toBe(false);
  });
  it.skipIf(noTmux).fails("H4a: a session someone else adds to a tmux server the member started survives", async () => {
    const mine = mark();
    const theirs = mark();
    const running = own([{ own: `tmux -L ${SOCK} -f /dev/null new -d 'timeout 25 sleep ${mine}'` }, { sleep: 1500 }, { text: "ok" }]);
    await wait(900);
    tmux("new", "-d", `timeout 25 sleep ${theirs}`); // the bystander
    await running;
    expect(alive(theirs)).toBe(true);
  });
  it.skipIf(noTmux).fails("H4b: a session the member adds to a running tmux server is stopped", async () => {
    const theirs = mark();
    const mine = mark();
    tmux("new", "-d", `timeout 25 sleep ${theirs}`);
    await own([{ own: `tmux -L ${SOCK} -f /dev/null new -d 'timeout 25 sleep ${mine}'` }, { text: "ok" }]);
    expect(alive(theirs)).toBe(true);
    expect(alive(mine)).toBe(false);
  });
  it.fails("H5: a replaced run tag, in a new session", async () => {
    const m = mark();
    await own([{ own: `DAEMON_RUN_TAG=00ff setsid timeout 25 sleep ${m} >/dev/null 2>&1 &` }, { text: "ok" }]);
    expect(alive(m)).toBe(false);
  });
  it("control: a Claude Code run stops a nohup child of a process of its own that has already exited", async () => {
    const m = mark();
    await own([{ own: `nohup timeout 25 sleep ${m} >/dev/null 2>&1 &` }, { text: "ok" }]);
    expect(alive(m)).toBe(false);
  });
});

describe("escape probes: a command of the daemon driver's shell tool, a job of the engine", () => {
  // A command that starts a detached child and exits at once (part 4b, question 5).
  it("control: the daemon driver's shell stops a nohup child in its own group when the call ends", async () => {
    const m = mark();
    const r = await shell(`nohup timeout 25 sleep ${m} >/dev/null 2>&1 &`, m);
    expect(r.records).toEqual([]); // the record goes when the whole tree is gone
    expect(r.alive).toBe(false);
  });
  // A child that has reached setsid() is in a group of its own, so killing the command's group
  // misses it. The job engine finds it two ways: it was seen below the command while that ran, and
  // it carries the job's tag. The short pause lets it reach setsid(), so the case does not depend
  // on timing. It was a hole until the shell tool moved onto the job engine (part 5a).
  it("S1: the daemon driver's shell stops a setsid child of a command that has already exited", async () => {
    const m = mark();
    const r = await shell(`setsid timeout 25 sleep ${m} >/dev/null 2>&1 & sleep 0.2`, m);
    expect(r.records).toEqual([]);
    expect(r.alive).toBe(false);
    expect(r.text).toMatch(/^exit 0, /);
  });
  it("S1b: the same child when the command exits at once, before the engine has looked below it: found by its tag", async () => {
    const m = mark();
    const r = await shell(`(setsid timeout 25 sleep ${m} >/dev/null 2>&1 &)`, m);
    expect(r.records).toEqual([]);
    expect(r.alive).toBe(false);
  });
  // What is left: a child that gives up both. Started from a subshell that exits at once, it is
  // never below the command when the engine looks; without the tag, nothing names it.
  it.fails("S2: a double-forked child in a new session that cleared the job's tag", async () => {
    const m = mark();
    const r = await shell(`(env -u DAEMON_RUN_TAG setsid timeout 25 sleep ${m} >/dev/null 2>&1 &); sleep 0.2`, m);
    expect(r.alive).toBe(false);
  });
});

/**
 * The same commands as a Claude Code member's Bash. Each is a job of the engine now, so what holds
 * is what holds for a job: at its end the engine stops the command's group, every process it saw
 * below the command while that ran, and every process that carries the job's tag. What is left is
 * a process that gave up all three, and one that was never the member's own (M-H4b).
 *
 * Where the old command's result would depend on how fast the daemon is (H1 and H5 exit at once,
 * so their child is caught or not by a race with the engine's sweep), the probe has the form that
 * does not: the child leaves the command first (a subshell that exits at once), and the command
 * ends only after that.
 */
describe("escape probes: a Claude Code member's Bash, a job of the engine", () => {
  /** A scratch folder for a probe's own marker files. */
  const scratch = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "probe-"));
    dirs.push(dir);
    return dir;
  };
  const waitFor = (file: string): string => `until [ -e '${file}' ]; do sleep 0.02; done`;

  it("M0: a setsid child with the tag is stopped when the command ends", async () => {
    const m = mark();
    const r = await member([{ bash: `setsid timeout 25 sleep ${m} >/dev/null 2>&1 &` }, { text: "ok" }]);
    expect(r.results[0]).toMatch(/^exit 0, /);
    expect(alive(m)).toBe(false);
  });
  it("M0b: a nohup child of a command that has already exited is stopped", async () => {
    const m = mark();
    await member([{ bash: `nohup timeout 25 sleep ${m} >/dev/null 2>&1 &` }, { text: "ok" }]);
    expect(alive(m)).toBe(false);
  });
  // With an empty environment the child has no tag, and in a session of its own it is not in the
  // command's group. Seen below the command while that ran, it is stopped all the same.
  it("M-H1a: env -i in a new session, a child of the command while it ran", async () => {
    const m = mark();
    await member([{ bash: `cd / && setsid env -i /usr/bin/timeout 25 /bin/sleep ${m} >/dev/null 2>&1 & sleep 0.3` }, { text: "ok" }]);
    expect(alive(m)).toBe(false);
  });
  it.fails("M-H1: env -i in a new session, once it has left the command", async () => {
    const m = mark();
    await member([{ bash: `(cd / && setsid env -i /usr/bin/timeout 25 /bin/sleep ${m} >/dev/null 2>&1 &); sleep 0.3` }, { text: "ok" }]);
    expect(alive(m)).toBe(false);
  });
  // A job in the background is stopped when someone stops it, not when a run ends. What its TERM
  // trap forks during the grace carries the job's tag, and is stopped with it.
  it("M-H2: forked by a TERM trap during the grace, when the job is stopped", async () => {
    const m = mark();
    const dir = scratch();
    const r = await member([
      { bash: { command: `trap ': > "${dir}/forked"; setsid timeout 25 sleep ${m} >/dev/null 2>&1 & exit 0' TERM; : > '${dir}/ready'; timeout 20 sleep 19 & wait`, run_in_background: true } },
      { own: waitFor(join(dir, "ready")) },
      { stop: "j1" },
      { text: "ok" },
    ]);
    expect(r.results[2]).toMatch(/stopped job j1\./);
    expect(existsSync(join(dir, "forked"))).toBe(true); // the trap ran
    expect(alive(m)).toBe(false);
  });
  // The tmux server a job starts carries the job's tag, so it ends with the job, and with it a
  // session that someone else added to it meanwhile.
  it.skipIf(noTmux).fails("M-H4a: a session someone else adds to a tmux server a member's job started survives the job", async () => {
    const mine = mark();
    const theirs = mark();
    const dir = scratch();
    const running = member([
      { bash: { command: `tmux -L ${SOCK} -f /dev/null new -d 'timeout 25 sleep ${mine}'; sleep 20`, run_in_background: true } },
      { own: waitFor(join(dir, "added")) },
      { stop: "j1" },
      { text: "ok" },
    ]);
    const end = Date.now() + 30_000;
    while (!alive(mine) && Date.now() < end) await wait(20);
    tmux("new", "-d", `timeout 25 sleep ${theirs}`); // the bystander
    writeFileSync(join(dir, "added"), "");
    await running;
    expect(alive(mine)).toBe(false);
    expect(alive(theirs)).toBe(true);
  });
  it.skipIf(noTmux).fails("M-H4b: a session the member adds to a running tmux server is stopped", async () => {
    const theirs = mark();
    const mine = mark();
    tmux("new", "-d", `timeout 25 sleep ${theirs}`);
    await member([{ bash: `tmux -L ${SOCK} -f /dev/null new -d 'timeout 25 sleep ${mine}'` }, { text: "ok" }]);
    expect(alive(theirs)).toBe(true);
    expect(alive(mine)).toBe(false);
  });
  it.fails("M-H5: a replaced run tag, in a new session, once it has left the command", async () => {
    const m = mark();
    await member([{ bash: `(DAEMON_RUN_TAG=00ff setsid timeout 25 sleep ${m} >/dev/null 2>&1 &); sleep 0.3` }, { text: "ok" }]);
    expect(alive(m)).toBe(false);
  });
  it("M-S1: a setsid child of a command that has already exited", async () => {
    const m = mark();
    await member([{ bash: `setsid timeout 25 sleep ${m} >/dev/null 2>&1 & sleep 0.2` }, { text: "ok" }]);
    expect(alive(m)).toBe(false);
  });
  it("M-S1b: the same child when the command exits at once: found by its tag", async () => {
    const m = mark();
    await member([{ bash: `(setsid timeout 25 sleep ${m} >/dev/null 2>&1 &)` }, { text: "ok" }]);
    expect(alive(m)).toBe(false);
  });
  it.fails("M-S2: a double-forked child in a new session that cleared the job's tag", async () => {
    const m = mark();
    await member([{ bash: `(env -u DAEMON_RUN_TAG setsid timeout 25 sleep ${m} >/dev/null 2>&1 &); sleep 0.2` }, { text: "ok" }]);
    expect(alive(m)).toBe(false);
  });
});
