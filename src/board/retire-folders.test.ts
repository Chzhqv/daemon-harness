/**
 * Part 8a, I. A member's temp folder (its TMPDIR) and the folder of its Claude Code plugin are
 * removed at its retire, once its run has settled and its command stopped, and at its board's
 * archive. After a restore it runs again with both: the plugin answers its Bash through the daemon,
 * and its command writes into its temp folder. The fake `claude` (test/helpers/fake-claude.mjs).
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import type { ClaudeDriverConfig, ResolvedModel } from "../config.js";
import { openMemberApi, type MemberApi } from "../daemon/member-api.js";
import { MemberTokens } from "../daemon/tokens.js";
import { Jobs } from "../jobs/jobs.js";
import { statePaths, type StatePaths } from "../paths.js";
import { HUMAN } from "../proto/board.js";
import type { BoardRuntime } from "./board.js";
import { BoardHub } from "./hub.js";
import { BoardStore } from "./store.js";

const FAKE = fileURLToPath(new URL("../../test/helpers/fake-claude.mjs", import.meta.url));

let root: string;
let work: string;
let paths: StatePaths;
let store: BoardStore;
let hub: BoardHub;
let api: MemberApi;
let scenario: string;
let log: string;

async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "retire-folders-"));
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  work = join(root, "work");
  await mkdir(work);
  scenario = join(root, "scenario.json");
  log = join(root, "claude-log.ndjson");
  process.env["FAKE_CLAUDE_SCENARIO"] = scenario;
  process.env["FAKE_CLAUDE_LOG"] = log;
  const claude: ClaudeDriverConfig = { command: FAKE, resultGraceMs: 500 };
  store = BoardStore.open(join(paths.stateDir, "daemon.db"));
  const tokens = new MemberTokens();
  hub = new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: () => {},
    resolveModel: (): ResolvedModel => ({ id: "fake/fake-model", provider: { id: "fake", url: "http://127.0.0.1:9" }, upstream: "fake-model" }),
    modelTier: (id) => (id.includes("haiku") ? 1 : id.includes("sonnet") ? 2 : 3),
    claude,
    jobs: new Jobs({ logsDir: paths.jobsDir, recordsDir: paths.processGroupsDir, foregroundWaitMs: 20_000, graceMs: 300 }),
  });
  hub.memberSocket = { socket: paths.memberSocket, mint: (b, handle) => tokens.mint(b, handle) };
  api = await openMemberApi({ socket: paths.memberSocket, board: (id) => hub.get(id), tokens, log: () => {} });
});

afterEach(async () => {
  await hub.interruptAll();
  await hub.jobs.close("system", "the test is over");
  hub.closeAll();
  await api.close();
  store.close();
  delete process.env["FAKE_CLAUDE_SCENARIO"];
  delete process.env["FAKE_CLAUDE_LOG"];
  await rm(root, { recursive: true, force: true });
});

interface FakeRun {
  args: string[];
  pid: number;
  tmp: string | null;
}
/** Each run of `member` the fake saw. */
function runs(member: string): FakeRun[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .split("\n")
    .slice(0, -1) // what follows the last newline: nothing, or a line not finished yet
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as FakeRun & { member: string })
    .filter((r) => r.member === member);
}
/** The folders `member`'s run `n` was given: its plugin and its temp folder. */
function folders(member: string, n: number): { plugin: string; tmp: string } {
  const r = runs(member)[n]!;
  return { plugin: r.args[r.args.indexOf("--plugin-dir") + 1]!, tmp: r.tmp! };
}
const settles = (b: BoardRuntime, h: string): string[] =>
  store.traceEnvelopes(b.id, h).flatMap((t) => (t.event.type === "run_settled" ? [t.event.reason] : []));
const jobEnds = (b: BoardRuntime) => store.boardEnvelopes(b.id).flatMap((e) => (e.event.type === "job_ended" ? [e.event] : []));
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function board(): BoardRuntime {
  const b = hub.create({ cwd: work, lead: false });
  b.addMember({ handle: "lead", permission: "orchestrator", driver: "claude", model: "opus" });
  b.addMember({ handle: "w1", permission: "worker", owner: "lead", driver: "claude", model: "haiku" });
  b.addMember({ handle: "w2", permission: "worker", owner: "lead", driver: "claude", model: "haiku" });
  return b;
}
const wake = (b: BoardRuntime, h: string, body: string) => b.post({ author: HUMAN, thread: "general", body, wake: [h] });

describe("I. a member's folders go with it", () => {
  it("a retire removes its temp and plugin folders, and a working member's only after its run and command have stopped", async () => {
    await writeFile(
      scenario,
      JSON.stringify({
        w1: [[{ bash: 'echo scratch > "$TMPDIR/scratch.txt"; echo WROTE' }, { text: "done" }]],
        w2: [[{ bash: 'echo scratch > "$TMPDIR/scratch.txt"; sleep 30' }, { text: "never" }]],
      }),
    );
    const b = board();
    wake(b, "w1", "task one");
    await until(() => settles(b, "w1").length === 1, "w1's run");
    const one = folders("w1", 0);
    expect(existsSync(join(one.plugin, "hooks", "register.tsx"))).toBe(true);
    expect(readFileSync(join(one.tmp, "scratch.txt"), "utf8")).toBe("scratch\n");
    await b.retire("w1", HUMAN);
    expect([existsSync(one.plugin), existsSync(one.tmp)]).toEqual([false, false]);

    // A member killed in its run: its session and its command are stopped first.
    wake(b, "w2", "task two");
    await until(() => store.boardEnvelopes(b.id).some((e) => e.event.type === "job_spawned" && e.event.owner === "w2"), "w2's command");
    const two = folders("w2", 0);
    await until(() => existsSync(join(two.tmp, "scratch.txt")), "w2's scratch file");
    expect(await b.retire("w2", HUMAN)).toEqual(["w2"]);
    expect(settles(b, "w2")).toEqual(["interrupted"]);
    expect(alive(runs("w2")[0]!.pid)).toBe(false);
    // Its foreground command goes with its run, or with the retire's stop of its jobs.
    const end = jobEnds(b).find((e) => e.owner === "w2")!;
    expect(end.ended).toBe("stopped");
    expect(["its run was stopped", "its member was retired"]).toContain(end.reason);
    expect([existsSync(two.plugin), existsSync(two.tmp)]).toEqual([false, false]);
    // Another member's folders are its own.
    expect(one.tmp).not.toBe(two.tmp);
  });

  it("an archive removes every member's folders, and after a restore the member runs again with both", async () => {
    await writeFile(
      scenario,
      JSON.stringify({
        w1: [[{ text: "first" }], [{ bash: 'echo again > "$TMPDIR/again.txt"; echo WROTE-AGAIN' }, { text: "second" }]],
        lead: [[{ text: "lead here" }]],
      }),
    );
    const b = board();
    wake(b, "w1", "task one");
    wake(b, "lead", "hello");
    await until(() => settles(b, "w1").length === 1 && settles(b, "lead").length === 1, "both runs");
    const w1 = folders("w1", 0);
    const lead = folders("lead", 0);
    expect([w1.plugin, w1.tmp, lead.plugin, lead.tmp].every((d) => existsSync(d))).toBe(true);

    expect(await b.archive(HUMAN)).toBe(true);
    expect([w1.plugin, w1.tmp, lead.plugin, lead.tmp].map((d) => existsSync(d))).toEqual([false, false, false, false]);

    expect(b.restore(HUMAN)).toBe(true);
    wake(b, "w1", "task two");
    await until(() => settles(b, "w1").length === 2, "w1's run after the restore");
    expect(settles(b, "w1")).toEqual(["done", "done"]);
    expect(folders("w1", 1)).toEqual(w1);
    expect(existsSync(join(w1.plugin, "hooks", "register.tsx"))).toBe(true);
    // Its Bash went through the plugin to the daemon, and wrote into the temp folder made again.
    expect(jobEnds(b).filter((e) => e.owner === "w1")).toMatchObject([{ ended: "exited", exit_code: 0 }]);
    expect(readFileSync(join(w1.tmp, "again.txt"), "utf8")).toBe("again\n");
  });
});
