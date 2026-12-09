/**
 * Phase E: the `js` tool. Scripts call the tools they are handed, see results or errors, cannot reach
 * Node, and are stopped by their time limit or by the run.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startFakeModel, type FakeModel } from "../../../test/helpers/fake-model.js";
import { scratchJobs } from "../../../test/helpers/jobs.js";
import { BoardHub } from "../../board/hub.js";
import { BoardStore } from "../../board/store.js";
import type { ResolvedModel } from "../../config.js";
import { statePaths } from "../../paths.js";
import { Jobs } from "../../jobs/jobs.js";
import type { BoardRuntime } from "../../board/board.js";
import { jsArgs, jsSchema, runJs, SLEEP_WOKEN, type JsUnread } from "./js.js";
import type { ToolOutcome } from "./registry.js";
import { runTool, TOOL_SCHEMAS } from "./registry.js";
import { NO_WAKE_DELAY } from "../../../test/helpers/wake-delay.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "daemon-js-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A fake tool host: `echo` returns its args, `fail` errors, `slow` waits for its signal. */
function host() {
  const seen: { name: string; args: unknown }[] = [];
  const call = async (name: string, args: unknown, signal: AbortSignal): Promise<ToolOutcome> => {
    seen.push({ name, args });
    if (name === "fail") return { text: "ENOENT: no such file", isError: true };
    if (name === "slow") {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return { text: "stopped", isError: true };
    }
    return { text: JSON.stringify(args), isError: false };
  };
  return { seen, call };
}

const js = (code: string, extra: Partial<Parameters<typeof runJs>[0]> = {}) => {
  const h = host();
  return runJs({ code, tools: ["echo", "fail", "slow"], call: h.call, signal: new AbortController().signal, ...extra }).then((r) => ({ ...r, seen: h.seen }));
};

describe("runJs", () => {
  it("awaits tools, runs plain JavaScript, and returns a value with logs and a call list", async () => {
    const r = await js(`
      const a = JSON.parse(await tools.echo({ n: 1 }));
      const b = JSON.parse(await tools.echo({ n: 2 }));
      console.log("sum is", a.n + b.n);
      return { total: a.n + b.n, list: [a, b].map((x) => x.n * 10) };`);
    expect(r.isError).toBe(false);
    expect(r.text).toContain('"total": 3');
    expect(r.text).toContain("console:\nsum is 3");
    expect(r.text).toMatch(/tool calls \(2\): echo ok \d+ms; echo ok \d+ms/);
    expect(r.seen).toEqual([
      { name: "echo", args: { n: 1 } },
      { name: "echo", args: { n: 2 } },
    ]);
  });

  it("turns a tool error into a throw the script can catch", async () => {
    const caught = await js(`try { await tools.fail({}); } catch (e) { return "caught " + e.message; }`);
    expect(caught.text).toBe("return: caught ENOENT: no such file\n\ntool calls (1): fail error " + caught.text.match(/(\d+)ms/)![1] + "ms");
    const uncaught = await js(`await tools.fail({}); return "never";`);
    expect(uncaught.isError).toBe(true);
    expect(uncaught.text).toMatch(/^error: Error: ENOENT: no such file/);
  });

  it("runs calls in parallel with Promise.all", async () => {
    const r = await js(`return (await Promise.all([1, 2, 3].map((n) => tools.echo({ n })))).length;`);
    expect(r.text).toMatch(/^return: 3/);
  });

  it("has no Node, fetch or process", async () => {
    const r = await js(`return [typeof require, typeof process, typeof fetch, typeof globalThis.Deno].join(",");`);
    expect(r.text).toMatch(/^return: undefined,undefined,undefined,undefined/);
  });

  it("reports a syntax error with the line the model wrote", async () => {
    const r = await js(`const ok = 1;\nthis is not javascript`);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^error: SyntaxError: .*\(line 2\)/);
  });

  it("stops an endless loop at the time limit, without blocking the daemon meanwhile", async () => {
    let ticks = 0;
    const tick = setInterval(() => (ticks += 1), 20);
    const started = Date.now();
    const r = await js(`while (true) {}`, { timeoutMs: 600 });
    clearInterval(tick);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/time limit/);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(ticks).toBeGreaterThan(10); // the main thread kept running while the script looped
  });

  it("T-G3c. its time limit is on the monotonic clock: with the wall clock 10 minutes off between the deadline's computation and the worker's looks, an endless loop runs its whole limit and is stopped by the worker's own interrupt, with its logs, before the backstop", async () => {
    // The worker's wall clock cannot be moved from this thread. This thread's is set 10 minutes back
    // instead, so the worker sees the wall clock 10 minutes ahead of the one this thread sets the
    // deadline by, as when the clock jumps right after the call.
    const wall = Date.now.bind(Date);
    const moved = vi.spyOn(Date, "now").mockImplementation(() => wall() - 10 * 60_000);
    const t0 = performance.now();
    let r: Awaited<ReturnType<typeof js>>;
    try {
      r = await js(`console.log("looping"); while (true) {}`, { timeoutMs: 600 });
    } finally {
      moved.mockRestore();
    }
    expect(Math.floor(performance.now() - t0)).toBeGreaterThanOrEqual(600);
    expect(r.text).toMatch(/^error: the script ran past its 0.6 s time limit/);
    // The worker's own answer: the backstop, 250 ms after the deadline, would have no console lines.
    expect(r.text).toContain("console:\nlooping");
  });

  it("stops a script waiting on a tool at the time limit, and stops the tool too", async () => {
    const r = await js(`await tools.slow({}); return 1;`, { timeoutMs: 300 });
    expect(r.text).toMatch(/^error: the script ran past its 0.3 s time limit/);
  });

  it("stops when the run is stopped", async () => {
    const run = new AbortController();
    setTimeout(() => run.abort(), 100);
    const r = await js(`await tools.slow({}); return 1;`, { signal: run.signal });
    expect(r.text).toMatch(/^error: the run was stopped/);
  });

  it("parses its arguments and describes the tools it offers", () => {
    expect(jsArgs({ code: "return 1", timeout: 5 })).toEqual({ code: "return 1", timeoutMs: 5 });
    expect(jsArgs({ nope: 1 })).toBeNull();
    const schema = jsSchema(TOOL_SCHEMAS);
    expect(schema.description).toContain("tools.read({path, offset?, limit?})");
    expect(schema.description).toContain("tools.shell({command, cwd?, timeout?, fresh?})");
  });

  it("drives the real native tools", async () => {
    await writeFile(join(root, "a.txt"), "alpha");
    await writeFile(join(root, "b.txt"), "beta");
    const ctx = { cwd: root, home: root, jobs: scratchJobs(root).scope, signal: new AbortController().signal };
    const r = await runJs({
      code: `const names = (await tools.shell({ command: "ls" })).split("\\n").filter((l) => l.endsWith(".txt"));
             const out = {};
             for (const n of names) out[n] = await tools.read({ path: n });
             await tools.write({ path: "joined.txt", content: Object.values(out).join("+") });
             return out;`,
      tools: ["read", "write", "shell"],
      call: (name, args, signal) => runTool({ ...ctx, signal }, name, args),
      signal: ctx.signal,
    });
    expect(r.isError).toBe(false);
    expect(r.text).toContain('"a.txt": "alpha"');
    expect(r.text).toContain('"b.txt": "beta"');
    const { readFile } = await import("node:fs/promises");
    expect(await readFile(join(root, "joined.txt"), "utf8")).toBe("alpha+beta");
  });
});

describe("js on a board", () => {
  let fake: FakeModel;
  afterEach(async () => {
    await fake.close();
  });

  it("is offered to every member, runs its board tools, and leaves spawn and retire out", async () => {
    fake = await startFakeModel();
    const paths = statePaths(join(root, "home"));
    await mkdir(paths.stateDir, { recursive: true });
    const work = join(root, "work");
    await mkdir(work);
    const store = BoardStore.open(join(paths.stateDir, "daemon.db"));
    const hub = new BoardHub({
      ...NO_WAKE_DELAY,
      store,
      paths,
      logMessage: () => {},
      resolveModel: (): ResolvedModel => ({ id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" }),
    });
    try {
      fake.enqueueFor(
        "You are @lead",
        {
          toolCalls: [
            {
              id: "j1",
              name: "js",
              arguments: {
                code: `const n = await tools.board_sql({ query: "SELECT count(*) AS n FROM posts" });
                       await tools.board_post({ thread: "main", body: "posts so far: " + n.split("\\n")[1], wake: [] });
                       let spawn = "allowed"; try { await tools.member_spawn({ handle: "x", brief: "b" }); } catch (e) { spawn = "blocked"; }
                       return typeof tools.member_spawn === "undefined" ? "no spawn tool" : spawn;`,
              },
            },
          ],
        },
        { text: "done" },
      );
      const b = hub.create({ cwd: work, text: "count the posts and tell me" });
      const end = Date.now() + 8000;
      while (!(fake.requests.length === 2 && b.working === 0) && Date.now() < end) await new Promise((r) => setTimeout(r, 10));

      const names = fake.requests[0]!.body.tools.map((t: { function: { name: string } }) => t.function.name);
      expect(names).toContain("js");
      const result = store.traceEnvelopes(b.id, "lead").find((t) => t.event.type === "tool_result")!.event;
      const text = result.type === "tool_result" ? (result.content[0] as { text: string }).text : "";
      expect(text).toMatch(/^return: no spawn tool/);
      expect(text).toMatch(/tool calls \(2\): board_sql ok \d+ms; board_post ok \d+ms/);
      expect(b.posts({ thread: 1 }).at(-1)).toMatchObject({ author: "lead", body: "posts so far: 1" });
      expect(b.members().map((m) => m.handle)).toEqual(["lead"]);
    } finally {
      await hub.interruptAll();
      hub.closeAll();
      store.close();
    }
  });
});

/** A member's messages as `sleep` sees them, set by the test: whether one waits, and who listens. */
function messages(): JsUnread & { arrive(): void; poke(): void; listening(): number } {
  let waiting = false;
  const listeners = new Set<() => void>();
  return {
    waiting: () => waiting,
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    arrive() {
      waiting = true;
      for (const l of [...listeners]) l();
    },
    /** Something arrived that is no message for the member. */
    poke() {
      for (const l of [...listeners]) l();
    },
    listening: () => listeners.size,
  };
}

async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("sleep in a script", () => {
  it("pauses an awaited script for its time, and with nothing waiting runs to its end", async () => {
    const unread = messages();
    const started = Date.now();
    const r = await js("await sleep(300); return 'slept'", { unread });
    expect(r).toMatchObject({ isError: false });
    expect(r.text).toMatch(/^return: slept/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
    // A change that brings no message leaves it asleep.
    const second = js("await sleep(300); return 'slept'", { unread });
    await until(() => unread.listening() === 1, "the sleep");
    unread.poke();
    expect((await second).text).toMatch(/^return: slept/);
    expect(unread.listening()).toBe(0);
  });

  it("ends with the error that a message is waiting once one arrives, and at once when one is already waiting", async () => {
    const unread = messages();
    const started = Date.now();
    const asleep = js("try { await sleep(60000); return 'slept'; } catch (e) { throw e; }", { unread });
    await until(() => unread.listening() === 1, "the sleep");
    unread.arrive();
    const r = await asleep;
    expect(r.isError).toBe(true);
    expect(r.text).toBe(`error: Error: ${SLEEP_WOKEN}`);
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(unread.listening()).toBe(0);
    // Already waiting: the next sleep ends before it begins, and a script may catch it and go on.
    const caught = await js("let said = ''; try { await sleep(60000); } catch (e) { said = e.message; } return said;", { unread });
    expect(caught.text).toBe(`return: ${SLEEP_WOKEN}`);
  });

  it("leaves a tool call the script waits for alone, and stops a sleep with the script", async () => {
    const unread = messages();
    unread.arrive();
    // A tool call is not a sleep: it runs to its own end while a message waits.
    const r = await js("return await tools.echo({ a: 1 });", { unread });
    expect(r.text).toMatch(/^return: \{"a":1\}/);
    // The time limit ends a sleep that would outlast it, and nothing is left listening.
    const quiet = messages();
    const limited = await js("await sleep(60000);", { unread: quiet, timeoutMs: 200 });
    expect(limited.text).toMatch(/^error: the script ran past its 0.2 s time limit/);
    expect(quiet.listening()).toBe(0);
  });
});

describe("sleep in a daemon-driver member's script (G)", () => {
  let fake: FakeModel;
  let store: BoardStore;
  let hub: BoardHub;
  let work: string;

  /** A hub whose commands move to the background after `foregroundWaitMs`. */
  async function open(foregroundWaitMs = 20_000): Promise<void> {
    fake = await startFakeModel();
    const paths = statePaths(join(root, "home"));
    await mkdir(paths.stateDir, { recursive: true });
    work = join(root, "work");
    await mkdir(work);
    store = BoardStore.open(join(paths.stateDir, "daemon.db"));
    hub = new BoardHub({
      ...NO_WAKE_DELAY,
      store,
      paths,
      logMessage: () => {},
      jobs: new Jobs({ logsDir: paths.jobsDir, recordsDir: paths.processGroupsDir, foregroundWaitMs, graceMs: 300 }),
      resolveModel: (): ResolvedModel => ({ id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" }),
    });
  }
  afterEach(async () => {
    await hub.interruptAll();
    await hub.jobs.close("system", "the test is over");
    hub.closeAll();
    store.close();
    await fake.close();
  });
  const results = (b: BoardRuntime): { text: string; isError: boolean }[] =>
    store.traceEnvelopes(b.id, "lead").flatMap((t) => (t.event.type === "tool_result" ? [{ text: (t.event.content[0] as { text: string }).text, isError: t.event.is_error }] : []));
  const inbox = (b: BoardRuntime): string[] => store.traceEnvelopes(b.id, "lead").flatMap((t) => (t.event.type === "inbox" ? [t.event.text] : []));
  const sleepFor = (id: string, code: string) => ({ toolCalls: [{ id, name: "js", arguments: { code } }] });

  it("a human's post that wakes the member ends a script asleep in js with the error that a message is waiting, and the post comes next in the same run", async () => {
    await open();
    fake.enqueueFor("You are @lead", sleepFor("s1", "await sleep(60000); return 'slept'"), { text: "read the post" });
    const b = hub.create({ cwd: work, text: "go" });
    await until(() => b.asleep === 1, "the script's sleep");
    // A post by an agent would not: it waits for the run to settle (I in src/board/inbox.test.ts).
    b.post({ author: "human", thread: "main", body: "REPORT: done", wake: ["lead"] });
    await until(() => b.working === 0 && fake.requests.length === 2, "the run");
    expect(results(b)).toEqual([{ text: `error: Error: ${SLEEP_WOKEN}`, isError: true }]);
    expect(inbox(b)).toEqual([expect.stringContaining("REPORT: done")]);
    expect(JSON.stringify(fake.requests[1]!.body.messages.at(-1))).toContain("REPORT: done");
    expect(b.asleep).toBe(0);
  });

  it("a job's end owed to the member ends its sleep the same way", async () => {
    await open(100);
    fake.enqueueFor(
      "You are @lead",
      { toolCalls: [{ id: "c1", name: "shell", arguments: { command: "sleep 0.5; echo finished" } }] },
      sleepFor("s1", "await sleep(60000); return 'slept'"),
      { text: "read the end" },
    );
    const b = hub.create({ cwd: work, text: "go" });
    await until(() => b.working === 0 && fake.requests.length === 3, "the run");
    const [moved, slept] = results(b);
    expect(moved!.text).toMatch(/moved this command to the background as job j1/);
    expect(slept).toEqual({ text: `error: Error: ${SLEEP_WOKEN}`, isError: true });
    expect(inbox(b)).toEqual([expect.stringMatching(/^Job j1 has ended/)]);
  });

  it("the same sleep with nothing waiting runs to its end, and a command the script waits for is not cut by a post", async () => {
    await open();
    fake.enqueueFor(
      "You are @lead",
      sleepFor("s1", "await sleep(300); return 'slept'"),
      sleepFor("s2", "return await tools.shell({ command: 'sleep 0.6; echo finished' })"),
      { text: "done" },
    );
    const b = hub.create({ cwd: work, text: "go" });
    await until(() => store.boardEnvelopes(b.id).some((e) => e.event.type === "job_spawned"), "the command");
    b.post({ author: "human", thread: "main", body: "a word meanwhile", wake: ["lead"] });
    await until(() => b.working === 0 && fake.requests.length === 3, "the run");
    const [slept, waited] = results(b);
    expect(slept).toEqual({ text: "return: slept", isError: false });
    expect(waited!.isError).toBe(false);
    expect(waited!.text).toMatch(/^return: exit 0, [\d.]+s, cwd .*\nfinished/);
    expect(inbox(b)).toEqual([expect.stringContaining("a word meanwhile")]);
  });
});
