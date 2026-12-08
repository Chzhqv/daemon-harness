/**
 * Phase E: the `js` tool. Scripts call the tools they are handed, see results or errors, cannot reach
 * Node, and are stopped by their time limit or by the run.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../../test/helpers/fake-model.js";
import { scratchJobs } from "../../../test/helpers/jobs.js";
import { BoardHub } from "../../board/hub.js";
import { BoardStore } from "../../board/store.js";
import type { ResolvedModel } from "../../config.js";
import { statePaths } from "../../paths.js";
import { jsArgs, jsSchema, runJs } from "./js.js";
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
