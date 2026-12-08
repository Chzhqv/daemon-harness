import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { processStartTime } from "../agent/tools/processes.js";
import { Jobs, looseBook } from "../jobs/jobs.js";
import { eventsFile, statePaths, threadDir, type StatePaths } from "../paths.js";
import { EventLog } from "../store/event-log.js";
import { createThreadDir } from "../store/thread-dir.js";
import {
  InvalidCwd,
  ThreadLoadError,
  ThreadNotFound,
  ThreadRegistry,
  UnknownModel,
} from "./registry.js";
import { THREAD_OWNER, threadScope } from "./thread.js";

let root: string;
let paths: StatePaths;
let work: string;
let fake: FakeModel;
let messages: string[];
let registries: ThreadRegistry[];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(cond: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting for a condition");
    await sleep(10);
  }
}

async function writeConfig(text: string): Promise<void> {
  await mkdir(dirname(paths.configFile), { recursive: true });
  await writeFile(paths.configFile, text);
}

function goodConfig(): string {
  return `default_model = "fake/fake-model"\n[providers.fake]\nurl = "${fake.url}"\n`;
}

function newRegistry(): ThreadRegistry {
  const r = new ThreadRegistry({ paths, logMessage: (m) => messages.push(m) });
  registries.push(r);
  return r;
}

function threadNames(): string[] {
  return existsSync(paths.threadsDir) ? readdirSync(paths.threadsDir) : [];
}

/** A thread dir whose log was cut right after run_started. */
function seedOpenRun(): number {
  const meta = createThreadDir(paths, { cwd: work, project_root: work, model: "fake/fake-model", created_ms: 1 });
  const log = EventLog.open(eventsFile(paths, meta.id), meta.id);
  log.append({ type: "status", status: { state: "running", run: 1, since: 1 } });
  log.append({
    type: "user_message",
    from: { kind: "user" },
    delivery: "auto",
    hops: 0,
    content: [{ type: "text", text: "hi" }],
  });
  log.append({ type: "run_started", run: 1, cause: { kind: "user" } });
  log.close();
  return meta.id;
}

async function seedCorrupt(): Promise<number> {
  const meta = createThreadDir(paths, { cwd: work, project_root: work, model: "fake/fake-model", created_ms: 1 });
  const good = JSON.stringify({ thread: meta.id, seq: 2, at_ms: 1, event: { type: "status", status: { state: "idle" } } });
  await writeFile(eventsFile(paths, meta.id), `this is not json\n${good}\n`);
  return meta.id;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "registry-test-"));
  paths = statePaths(join(root, "home"));
  work = join(root, "work");
  await mkdir(work, { recursive: true });
  fake = await startFakeModel();
  messages = [];
  registries = [];
  await writeConfig(goodConfig());
});

afterEach(async () => {
  for (const r of registries) {
    try {
      await r.interruptAll();
      r.closeAll();
    } catch {
      // ignore
    }
  }
  await fake.close();
  await rm(root, { recursive: true, force: true });
});

describe("ThreadRegistry.create and get", () => {
  it("creates a thread, writes its directory, and get returns the same runtime", () => {
    const registry = newRegistry();
    const rt = registry.create({ cwd: work });
    expect(rt.id).toBe(1);
    expect(existsSync(threadDir(paths, 1))).toBe(true);
    expect(rt.info).toMatchObject({ cwd: work, project_root: work, model: "fake/fake-model" });
    expect(rt.status).toEqual({ state: "idle" });
    expect(registry.get(1)).toBe(rt);
    expect(registry.get(1)).toBe(registry.get(1));
    expect(registry.loaded).toBe(1);
    expect(registry.running).toBe(0);
  });

  it("create with text starts a run that settles in the background", async () => {
    const registry = newRegistry();
    fake.enqueue({ text: "hello" });
    const rt = registry.create({ cwd: work, text: "hi" });
    expect(rt.log.envelopes().map((e) => e.event.type)).toEqual(["status", "user_message", "run_started"]);
    expect(registry.running).toBe(1);
    await until(() => rt.status.state === "idle");
    expect(registry.running).toBe(0);
  });

  it("uses an explicit model over the default", async () => {
    await writeConfig(`${goodConfig()}`);
    const registry = newRegistry();
    const rt = registry.create({ cwd: work, model: "fake/other" });
    expect(rt.info.model).toBe("fake/other");
  });

  it("ids rise", () => {
    const registry = newRegistry();
    expect([1, 2, 3].map(() => registry.create({ cwd: work }).id)).toEqual([1, 2, 3]);
    expect(registry.loaded).toBe(3);
  });

  it("rejects an unknown model and leaves no directory behind", async () => {
    const registry = newRegistry();
    expect(() => registry.create({ cwd: work, model: "nope/model" })).toThrow(UnknownModel);
    try {
      registry.create({ cwd: work, model: "nope/model" });
    } catch (err) {
      expect((err as Error).message).toContain("nope/model");
      expect((err as Error).message).toContain(paths.configFile);
    }
    expect(() => registry.create({ cwd: work, model: "no-slash" })).toThrow(UnknownModel);
    expect(threadNames()).toEqual([]);
    expect(registry.loaded).toBe(0);
  });

  it("treats no model and no default as unknown, and a broken config as unknown", async () => {
    const registry = newRegistry();
    await writeConfig("");
    expect(() => registry.create({ cwd: work })).toThrow(UnknownModel);
    await writeConfig("this = = broken");
    expect(() => registry.create({ cwd: work })).toThrow(UnknownModel);
    expect(threadNames()).toEqual([]);
  });

  it("rejects a bad cwd and leaves no directory behind", async () => {
    const registry = newRegistry();
    const file = join(root, "a-file");
    await writeFile(file, "x");
    for (const cwd of ["relative/dir", join(root, "missing"), file, ""]) {
      expect(() => registry.create({ cwd })).toThrow(InvalidCwd);
    }
    expect(threadNames()).toEqual([]);
  });

  it("picks up config changes without a new registry", async () => {
    const registry = newRegistry();
    await writeConfig("");
    expect(() => registry.create({ cwd: work })).toThrow(UnknownModel);
    await writeConfig(goodConfig());
    expect(registry.create({ cwd: work }).info.model).toBe("fake/fake-model");
    await writeConfig(`default_model = "fake/changed"\n[providers.fake]\nurl = "${fake.url}"\n`);
    expect(registry.create({ cwd: work }).info.model).toBe("fake/changed");
  });
});

describe("ThreadRegistry.get", () => {
  it("throws ThreadNotFound for an unknown thread and for a directory without meta", () => {
    const registry = newRegistry();
    expect(() => registry.get(42)).toThrow(ThreadNotFound);
    mkdirSync(threadDir(paths, 7), { recursive: true });
    expect(() => registry.get(7)).toThrow(ThreadNotFound);
  });

  it("loads a thread from disk on first use, once", () => {
    const id = seedOpenRun();
    const registry = newRegistry();
    expect(registry.loaded).toBe(0);
    const rt = registry.get(id);
    expect(registry.loaded).toBe(1);
    expect(registry.get(id)).toBe(rt);
    expect(rt.status).toMatchObject({ state: "running" });
    expect(registry.running).toBe(1);
  });

  it("never opens a log twice: the one runtime and the one log see every append", () => {
    const registry = newRegistry();
    const created = registry.create({ cwd: work });
    const again = registry.get(created.id);
    expect(again).toBe(created);
    expect(again.log).toBe(created.log);
    created.log.append({ type: "status", status: { state: "idle" } });
    expect(again.log.head).toBe(1);
    expect(again.log.read(0).map((r) => r["seq"])).toEqual([1]);
  });

  it("fails only the corrupt thread with ThreadLoadError", async () => {
    const bad = await seedCorrupt();
    const good = seedOpenRun();
    const registry = newRegistry();
    expect(() => registry.get(bad)).toThrow(ThreadLoadError);
    expect(() => registry.get(bad)).toThrow(ThreadLoadError);
    expect(registry.get(good).id).toBe(good);
    expect(registry.loaded).toBe(1);
  });
});

describe("ThreadRegistry.recoverAll", () => {
  it("recovers the healthy thread, fails the corrupt one and logs a skipped directory", async () => {
    const healthy = seedOpenRun();
    const bad = await seedCorrupt();
    const noMeta = bad + 1;
    mkdirSync(threadDir(paths, noMeta), { recursive: true });
    const settled = seedOpenRun();
    const registry = newRegistry();

    const result = registry.recoverAll();
    expect(result).toEqual({ recovered: [healthy, settled], failed: [bad] });
    expect(registry.loaded).toBe(0);
    expect(messages.some((m) => m.includes(`thread ${bad}`))).toBe(true);
    expect(messages.some((m) => m.includes(`t${noMeta}`))).toBe(true);
    expect(messages.some((m) => m.includes(`thread ${healthy}`) && m.includes("run 1"))).toBe(true);

    const rt = registry.get(healthy);
    expect(rt.status).toEqual({ state: "interrupted" });
    expect(rt.log.envelopes().map((e) => e.event.type).slice(-2)).toEqual(["run_settled", "status"]);
    expect(registry.get(settled).status).toEqual({ state: "interrupted" });
    expect(registry.recoverAll().recovered).toContain(healthy);
    expect(registry.get(healthy).log.head).toBe(5);
  });

  it("is a no-op with no state directory", () => {
    expect(newRegistry().recoverAll()).toEqual({ recovered: [], failed: [] });
  });

  it("a recovered thread can run again with the next run number", async () => {
    const id = seedOpenRun();
    const registry = newRegistry();
    registry.recoverAll();
    const rt = registry.get(id);
    fake.enqueue({ text: "again" });
    rt.start("more", {
      id: "fake/fake-model",
      provider: { id: "fake", url: fake.url },
      upstream: "fake-model",
    });
    await until(() => rt.status.state === "idle");
    const runs = rt.log.envelopes().flatMap((e) => (e.event.type === "run_started" ? [e.event.run] : []));
    expect(runs).toEqual([1, 2]);
  });
});

describe("ThreadRegistry counts and shutdown", () => {
  it("counts running and loaded threads, and interruptAll stops every run", async () => {
    const registry = newRegistry();
    const never = new Promise<void>(() => undefined);
    fake.enqueue({ text: "a", hold: never }, { text: "b", hold: never });
    const one = registry.create({ cwd: work, text: "one" });
    const two = registry.create({ cwd: work, text: "two" });
    const idle = registry.create({ cwd: work });
    expect(registry.loaded).toBe(3);
    expect(registry.running).toBe(2);
    await fake.waitForRequests(2);

    await registry.interruptAll();
    expect(registry.running).toBe(0);
    expect(one.status).toEqual({ state: "interrupted" });
    expect(two.status).toEqual({ state: "interrupted" });
    expect(idle.status).toEqual({ state: "idle" });
    expect(registry.loaded).toBe(3);
  });

  it("interruptAll stops a thread's run and its background job side by side: both are being stopped in the same turn, though both ignore SIGTERM", async () => {
    const jobs = new Jobs({ logsDir: paths.jobsDir, recordsDir: paths.processGroupsDir, graceMs: 300 });
    const registry = new ThreadRegistry({ paths, logMessage: (m) => messages.push(m), jobs });
    registries.push(registry);
    const stubborn = (file: string): string => `trap '' TERM; echo $$ > '${file}'; while :; do sleep 0.05; done`;
    const [waitedFile, behindFile] = [join(root, "pid-waited"), join(root, "pid-behind")];
    const written = (file: string): boolean => existsSync(file) && readFileSync(file, "utf8").trim() !== "";
    const alive = (file: string): boolean => processStartTime(Number(readFileSync(file, "utf8"))) !== null;

    // One command the thread's run waits for, and one job of the same thread in the background.
    fake.enqueue({ toolCalls: [{ id: "c1", name: "shell", arguments: { command: stubborn(waitedFile) } }] });
    const thread = registry.create({ cwd: work, text: "start" });
    const scope = threadScope(thread.id);
    const behind = jobs.start({ scope, book: looseBook(100), owner: THREAD_OWNER, command: stubborn(behindFile), cwd: work, foreground: false }).job;
    await until(() => written(waitedFile) && written(behindFile));
    const waited = jobs.running(scope).find((j) => j !== behind)!;
    expect([waited.foreground, behind.foreground, waited.stopping, behind.stopping]).toEqual([true, false, false, false]);

    const stopped = registry.interruptAll();
    // Before anything is awaited: the run's stop has reached its command, and the other job is being stopped too.
    expect([waited.stopping, behind.stopping]).toEqual([true, true]);
    await stopped;
    expect([waited.running, behind.running, alive(waitedFile), alive(behindFile)]).toEqual([false, false, false, false]);
    expect(thread.status).toEqual({ state: "interrupted" });
    expect(jobs.running()).toEqual([]);
  });

  it("closeAll closes the logs and forgets the runtimes", async () => {
    const registry = newRegistry();
    const rt = registry.create({ cwd: work });
    await registry.interruptAll();
    registry.closeAll();
    expect(registry.loaded).toBe(0);
    expect(() => rt.log.append({ type: "status", status: { state: "idle" } })).toThrow();
    const reloaded = registry.get(rt.id);
    expect(reloaded).not.toBe(rt);
    expect(reloaded.log.head).toBe(0);
  });
});
