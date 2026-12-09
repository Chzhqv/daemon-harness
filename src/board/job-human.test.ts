/**
 * Part 9a, G, and the board side of F: the human's job control. A job the log shows running that
 * the engine does not have (its process is gone) is stopped by writing its end, once. A job that
 * has ended is reported as it ended, and nothing is written. The list and the log read.
 */
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import type { ResolvedModel } from "../config.js";
import { statePaths, type StatePaths } from "../paths.js";
import { HUMAN } from "../proto/board.js";
import { BoardError, type BoardRuntime } from "./board.js";
import { BoardHub } from "./hub.js";
import { BoardStore } from "./store.js";

let root: string;
let work: string;
let paths: StatePaths;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "daemon-jobh-"));
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  work = join(root, "work");
  await mkdir(work);
  fake = await startFakeModel();
  store = BoardStore.open(paths.db);
  hub = new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: () => {},
    resolveModel: (): ResolvedModel => ({ id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" }),
  });
});

afterEach(async () => {
  await hub.interruptAll();
  hub.closeAll();
  store.close();
  await fake.close();
  await rm(root, { recursive: true, force: true });
});

async function until(cond: () => boolean, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const ofType = (b: BoardRuntime, type: string) => store.boardEnvelopes(b.id).filter((env) => env.event.type === type);

/** A job the log shows running whose process is gone and that the engine never had: what a lost end leaves. */
async function goneJob(b: BoardRuntime, owner: string, joined: string[] = []): Promise<{ id: number; log: string }> {
  const id = b.fold.lastJob + 1;
  const log = join(paths.jobsDir, `b${b.id}`, `j${id}.log`);
  await mkdir(join(paths.jobsDir, `b${b.id}`), { recursive: true });
  await writeFile(log, "line one\nline two\n");
  const pid = spawnSync("true").pid!;
  store.appendBoard(b.id, [
    { type: "job_spawned", job: id, owner, command: "make build", cwd: work, pid, start: "1", log, foreground: false, timeout_ms: null },
    ...joined.map((member) => ({ type: "job_joined" as const, job: id, member })),
  ]);
  return { id, log };
}

describe("G: the human stops a job", () => {
  it("writes the end of a job whose process is gone, once, owed to its starter and those that joined it", async () => {
    const b = hub.create({ cwd: work, lead: false });
    b.addMember({ handle: "w1", permission: "worker", model: "fake/fake-model" });
    b.addMember({ handle: "w2", permission: "worker", model: "fake/fake-model" });
    fake.enqueueFor("You are @w1,", { text: "noted" });
    fake.enqueueFor("You are @w2,", { text: "noted" });
    const { id, log } = await goneJob(b, "w1", ["w2"]);
    // The log shows it running, with the member that joined it; the engine does not have it.
    expect(b.fold.jobs.get(id)).toMatchObject({ owner: "w1", joined: ["w2"] });
    expect(hub.jobs.get(`b${b.id}`, id)).toBeUndefined();

    const first = await b.stopJob(HUMAN, id, "tidying up");
    expect(first.already).toBe(false);
    const ends = ofType(b, "job_ended");
    expect(ends).toHaveLength(1);
    expect(ends[0]!.event).toMatchObject({
      job: id,
      owner: "w1",
      command: "make build",
      ended: "stopped",
      exit_code: null,
      stopped_by: "human",
      reason: "tidying up",
      tail: "line one\nline two\n",
      log,
      delivered_to: ["human"],
      owed: ["w1", "w2"],
      remained: [],
    });
    expect(first.report).toMatchObject({ state: "ended", event: { job: id, stopped_by: "human" } });
    expect(b.jobList(false)).toEqual([]);
    expect(b.jobList(true)[0]).toMatchObject({ id, state: "ended", end: { ended: "stopped", stopped_by: "human", reason: "tidying up" } });

    // Again: it has ended, it is reported as it ended, and nothing is written.
    const head = b.fold.head;
    const again = await b.stopJob(HUMAN, id, "once more");
    expect(again.already).toBe(true);
    expect(again.report).toMatchObject({ state: "ended", event: { reason: "tidying up" } });
    expect(b.fold.head).toBe(head);
    expect(ofType(b, "job_ended")).toHaveLength(1);

    // Its starter and the member that joined it are each told once.
    const settled = (h: string) => store.traceEnvelopes(b.id, h).filter((env) => env.event.type === "run_settled").length;
    await until(() => settled("w1") >= 1 && settled("w2") >= 1 && b.members().every((m) => m.status.state !== "working"), "both to be told");
    const told = (h: string): string[] =>
      store
        .traceEnvelopes(b.id, h)
        .flatMap((env) => (env.event.type === "context" && env.event.kind === "job_end" && env.event.text.includes(`Job j${id} has ended`) ? [env.event.text] : []));
    expect(told("w1")).toHaveLength(1);
    expect(told("w1")[0]).toContain("which you started.\nexit none (stopped by @human: tidying up)");
    expect(told("w2")).toHaveLength(1);
    expect(told("w2")[0]).toContain("which @w1 started and you joined.");
  });

  it("reports a job that ended by itself as it ended, and writes nothing; refuses a job that is not there", async () => {
    const b = hub.create({ cwd: work, lead: false });
    b.addMember({ handle: "w1", permission: "worker", model: "fake/fake-model" });
    const scope = b.jobScope("w1");
    // Its starter waits for it, so its end is owed to nobody and wakes nobody.
    const { job } = scope.engine.start({ scope: scope.scope, book: scope.book, owner: "w1", command: "echo done", cwd: work, foreground: true });
    await job.wait({ member: "w1" });
    await until(() => b.fold.endedJobs.has(job.id), "the job to end");
    const head = b.fold.head;
    const r = await b.stopJob(HUMAN, job.id, "not needed");
    expect(r.already).toBe(true);
    expect(r.report).toMatchObject({ state: "ended", event: { ended: "exited", exit_code: 0, stopped_by: null } });
    expect(b.fold.head).toBe(head);
    await expect(b.stopJob(HUMAN, 99)).rejects.toThrow(new BoardError("ENOTFOUND", `no job j99 on b${b.id}`));
  });

  it("refuses a member that may not stop a job whose process is gone, and writes nothing", async () => {
    const b = hub.create({ cwd: work, lead: false });
    b.addMember({ handle: "w1", permission: "worker", model: "fake/fake-model" });
    b.addMember({ handle: "w2", permission: "worker", model: "fake/fake-model" });
    const { id } = await goneJob(b, "w1");
    const head = b.fold.head;
    await expect(b.stopJob("w2", id)).rejects.toThrow(/EPERM|may not stop job/);
    expect(b.fold.head).toBe(head);
  });
});

describe("F, on the board: the list and the log", () => {
  it("lists the running jobs, and with all the ended ones; reads a log's tail by bytes or lines, and a log that is gone as empty", async () => {
    const b = hub.create({ cwd: work, lead: false });
    b.addMember({ handle: "w1", permission: "worker", model: "fake/fake-model" });
    const scope = b.jobScope("w1");
    const gate = join(root, "gate");
    const running = scope.engine.start({ scope: scope.scope, book: scope.book, owner: "w1", command: `printf 'a\\nb\\nc\\n'; while [ ! -e ${gate} ]; do sleep 0.02; done`, cwd: work, foreground: false }).job;
    const done = scope.engine.start({ scope: scope.scope, book: scope.book, owner: "w1", command: "printf 'é%.0s' $(seq 1 40000)", cwd: work, foreground: true }).job;
    await done.wait({ member: "w1" });
    await until(() => b.fold.endedJobs.has(done.id), "the second job to end");
    await until(() => b.jobLog(running.id).text === "a\nb\nc\n", "the first job's output");

    expect(b.jobList(false).map((j) => [j.id, j.state, j.owner, j.pid, j.log])).toEqual([[running.id, "running", "w1", running.pid, running.logPath]]);
    const all = b.jobList(true);
    expect(all.map((j) => [j.id, j.state])).toEqual([
      [running.id, "running"],
      [done.id, "ended"],
    ]);
    expect(all[0]).toMatchObject({ command: expect.stringContaining("printf"), cwd: work, foreground: false, end: null, started_ms: expect.any(Number) });

    // By lines, and by bytes: 40,000 two-byte characters are 80,000 bytes, more than the 64 KiB read.
    expect(b.jobLog(running.id, { lines: 2 })).toEqual({ job: running.id, text: "b\nc\n", cut: true, log: running.logPath });
    expect(b.jobLog(running.id)).toEqual({ job: running.id, text: "a\nb\nc\n", cut: false, log: running.logPath });
    const ended = b.jobList(true).find((j) => j.id === done.id)!;
    if (ended.log !== null) {
      const tail = b.jobLog(done.id);
      expect(tail.cut).toBe(true);
      expect(tail.text).toBe("é".repeat(32 * 1024));
      expect(b.jobLog(done.id, { bytes: 3 }).text).toBe("é");
      await rm(ended.log);
      expect(b.jobLog(done.id)).toEqual({ job: done.id, text: "", cut: false, log: ended.log });
    }
    expect(() => b.jobLog(99)).toThrow(/no job j99/);
    await writeFile(gate, "");
    await until(() => b.fold.endedJobs.has(running.id), "the first job to end");
  });

  it("reads only a log in the board's own folder of job logs, a link out of it included", async () => {
    const b = hub.create({ cwd: work, lead: false });
    const other = hub.create({ cwd: work, lead: false });
    const secret = join(root, "secret.txt");
    await writeFile(secret, "not a log\n");
    const theirs = await goneJob(other, "w9");
    const inside = await goneJob(b, "w1");
    // A job whose log is a file elsewhere, one whose log is another board's, and a link that leads out.
    const link = join(paths.jobsDir, `b${b.id}`, "link.log");
    await symlink(secret, link);
    for (const log of [secret, theirs.log, link]) {
      const id = b.fold.lastJob + 1;
      store.appendBoard(b.id, [{ type: "job_spawned", job: id, owner: "w1", command: "cat", cwd: work, pid: 1, start: "1", log, foreground: false, timeout_ms: null }]);
      expect(() => b.jobLog(id), log).toThrow(/is not in b\d+'s folder of job logs/);
    }
    expect(b.jobLog(inside.id).text).toBe("line one\nline two\n");
  });
});
