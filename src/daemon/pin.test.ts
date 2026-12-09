/**
 * The js tool's QuickJS, pinned per build (T12, T13). Every daemon here is `runDaemon` in a real
 * process with only PATH and HOME in its environment, started from a script file: the js tool's
 * worker cannot run in a daemon started with `--input-type=module -e`, whose exec arguments it inherits.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { statePaths, type StatePaths } from "../paths.js";
import { RpcClient } from "../rpc/client.js";
import { connectUnix } from "../rpc/unix.js";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const MODULES = join(ROOT, "node_modules");
const PATH = process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin";
const WAIT_MS = 20_000;

/** What the js worker loads, copied whole. */
const WHOLE = ["quickjs-emscripten", "quickjs-emscripten-core", "@jitl/quickjs-ffi-types", "@jitl/quickjs-wasmfile-release-sync"];
/** The other builds of QuickJS, whose entries quickjs-emscripten's own entry requires: those files only. */
const ENTRY_ONLY = ["@jitl/quickjs-wasmfile-debug-sync", "@jitl/quickjs-wasmfile-release-asyncify", "@jitl/quickjs-wasmfile-debug-asyncify"];

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(what: string, fn: () => T | false | null | undefined | Promise<T | false | null | undefined>, ms = WAIT_MS): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value !== false && value !== null && value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(20);
  }
}

interface Env {
  home: string;
  paths: StatePaths;
  work: string;
  fake: FakeModel;
}

interface Daemon {
  proc: ChildProcess;
  pid: number;
  out: string;
  exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

const envs: Env[] = [];
const daemons: Daemon[] = [];
const clients: RpcClient[] = [];

async function makeEnv(): Promise<Env> {
  const home = await mkdtemp("/tmp/daemon-p-");
  const fake = await startFakeModel();
  const work = join(home, "work");
  mkdirSync(work, { recursive: true });
  mkdirSync(join(home, ".daemon"), { recursive: true });
  writeFileSync(join(home, ".daemon", "config.toml"), `default_model = "fake/scripted"\n\n[providers.fake]\nurl = ${JSON.stringify(fake.url)}\n`);
  const env: Env = { home, paths: statePaths(home), work, fake };
  envs.push(env);
  return env;
}

/** Starts `runDaemon` of the dist whose daemon/main.js is `main`, copying QuickJS from `source`. */
function startDaemon(env: Env, main: string, source: string): Daemon {
  const script = join(env.home, "run-daemon.mjs");
  writeFileSync(script, `import { runDaemon } from ${JSON.stringify(pathToFileURL(main).href)};\nprocess.exit(await runDaemon({ quickjsSource: ${JSON.stringify(source)} }));\n`);
  const proc = spawn(process.execPath, [script], { detached: true, cwd: env.home, env: { PATH, HOME: env.home }, stdio: ["ignore", "pipe", "pipe"] });
  const daemon = { proc, pid: proc.pid ?? 0, out: "", exitInfo: null } as Daemon;
  proc.stdout?.on("data", (c: Buffer) => (daemon.out += c.toString("utf8")));
  proc.stderr?.on("data", (c: Buffer) => (daemon.out += c.toString("utf8")));
  daemon.exited = new Promise((resolve) => {
    proc.once("exit", (code, signal) => resolve((daemon.exitInfo = { code, signal })));
    proc.once("error", () => resolve((daemon.exitInfo = { code: null, signal: null })));
  });
  daemons.push(daemon);
  return daemon;
}

const daemonLog = (env: Env): string => (existsSync(env.paths.log) ? readFileSync(env.paths.log, "utf8") : "");

async function waitReady(env: Env, daemon: Daemon): Promise<{ client: RpcClient; build: string }> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    if (daemon.exitInfo !== null) throw new Error(`daemon exited ${JSON.stringify(daemon.exitInfo)}: ${daemon.out}\n${daemonLog(env)}`);
    try {
      const client = new RpcClient(await connectUnix(env.paths.socket));
      clients.push(client);
      const init = await client.call("initialize", { protocol: 1, client: { name: "pin-test", version: "0" } });
      return { client, build: init.daemon.build };
    } catch (err) {
      if (Date.now() > deadline) throw new Error(`daemon never served: ${String(err)}\n${daemonLog(env)}`);
      await sleep(20);
    }
  }
}

async function stop(daemon: Daemon, client: RpcClient): Promise<void> {
  await client.call("daemon.shutdown", { force: false, reason: "test" });
  expect(await daemon.exited).toEqual({ code: 0, signal: null });
}

/** A folder laid out as node_modules whose packages are links to this repo's. */
function linkedSource(home: string, names: readonly string[]): string {
  const source = join(home, "quickjs-source");
  for (const name of names) {
    mkdirSync(dirname(join(source, name)), { recursive: true });
    symlinkSync(join(MODULES, name), join(source, name));
  }
  return source;
}

/** The pinned folder of `build`, as the state folder holds it. */
const pinOf = (env: Env, build: string): string => join(env.paths.stateDir, "builds", build.replaceAll("/", "_"), "quickjs");

/** Every file under `dir`, by its path from `dir`, sorted. */
function files(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((d) => !d.isDirectory())
    .map((d) => join(d.parentPath, d.name).slice(dir.length + 1))
    .sort();
}

/** Runs `return 1 + 2` in the lead's js tool on a new board, and returns what the tool gave back. */
async function jsCall(env: Env, client: RpcClient): Promise<string> {
  env.fake.enqueue({ toolCalls: [{ id: "j1", name: "js", arguments: { code: "return 1 + 2" } }] }, { text: "done" });
  const created = await client.call("board.create", { cwd: env.work, lead: true, text: "add them" });
  const board = created.board.id;
  const events = await waitFor("the lead's run to settle", async () => {
    const got = await client.call("trace.events", { board, handle: "lead", after_seq: 0 });
    const list = got.events.map((e) => e.event as { type: string; content?: Array<{ text?: string }> });
    return list.some((e) => e.type === "run_settled") ? list : null;
  });
  return events.flatMap((e) => (e.type === "tool_result" ? (e.content ?? []).map((c) => c.text ?? "") : [])).join("\n");
}

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  for (const daemon of daemons.splice(0)) {
    for (const target of [-daemon.pid, daemon.pid]) {
      try {
        process.kill(target, "SIGKILL");
      } catch {
        // gone
      }
    }
    await daemon.exited;
  }
  for (const env of envs.splice(0)) {
    await env.fake.close().catch(() => undefined);
    await rm(env.home, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("the js tool's QuickJS, pinned for the build", { timeout: 90_000 }, () => {
  it("T12. the js tool loads it from the copy the daemon made at its start: with no QuickJS in the package's own node_modules and the folder it was copied from removed, a js call still returns", async () => {
    const env = await makeEnv();
    // The package as an install leaves it, but its node_modules hold only what the rest of the daemon loads.
    const pkg = join(env.home, "pkg");
    cpSync(join(ROOT, "dist"), join(pkg, "dist"), { recursive: true });
    cpSync(join(ROOT, "package.json"), join(pkg, "package.json"));
    for (const name of ["zod", "ws", "smol-toml"]) {
      mkdirSync(join(pkg, "node_modules"), { recursive: true });
      symlinkSync(join(MODULES, name), join(pkg, "node_modules", name));
    }
    const source = linkedSource(env.home, [...WHOLE, ...ENTRY_ONLY]);
    const daemon = startDaemon(env, join(pkg, "dist", "daemon", "main.js"), source);
    const { client, build } = await waitReady(env, daemon);
    // What the copy was made from is gone, as a package is while an install replaces it.
    rmSync(source, { recursive: true, force: true });

    expect(await jsCall(env, client)).toMatch(/^return: 3/);
    const pin = pinOf(env, build);
    expect(daemonLog(env)).toContain(`"msg":"quickjs: copied to ${pin}"`);
    expect(existsSync(join(pin, "node_modules", "quickjs-emscripten", "package.json"))).toBe(true);
    expect(daemon.out).toBe("");
  });

  it("T13. it copies only what the worker loads, as files; a second start keeps the copy; the copies of other builds go", async () => {
    const env = await makeEnv();
    const other = join(env.paths.stateDir, "builds", "0.0.0+other", "quickjs", "node_modules", "quickjs-emscripten");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "package.json"), "{}\n");
    // All seven packages of QuickJS that are installed.
    const source = linkedSource(env.home, [...WHOLE, ...ENTRY_ONLY]);
    const main = join(ROOT, "dist", "daemon", "main.js");
    const first = startDaemon(env, main, source);
    const ready = await waitReady(env, first);
    const pin = pinOf(env, ready.build);

    // Only the packages the worker loads, the other builds' entries only, and no link.
    const pinned = join(pin, "node_modules");
    expect(existsSync(pinned), `${pinned} holds the copy`).toBe(true);
    expect(readdirSync(pinned).sort()).toEqual(["@jitl", "quickjs-emscripten", "quickjs-emscripten-core"]);
    expect(readdirSync(join(pinned, "@jitl")).sort()).toEqual([...WHOLE, ...ENTRY_ONLY].filter((n) => n.startsWith("@jitl/")).map((n) => n.slice(6)).sort());
    for (const name of WHOLE) expect(files(join(pinned, name)), name).toEqual(files(join(MODULES, name)));
    for (const name of ENTRY_ONLY) expect(files(join(pinned, name)), name).toEqual(["dist/index.js", "package.json"]);
    for (const file of files(pinned)) {
      expect(lstatSync(join(pinned, file)).isSymbolicLink(), file).toBe(false);
      const from = join(MODULES, file);
      expect(statSync(join(pinned, file)).size, file).toBe(statSync(from).size);
    }
    expect(readdirSync(dirname(pin))).toEqual(["quickjs"]);
    // Another build's copy is gone, and the log says so.
    expect(existsSync(join(env.paths.stateDir, "builds", "0.0.0+other"))).toBe(false);
    expect(readdirSync(join(env.paths.stateDir, "builds"))).toEqual([ready.build.replaceAll("/", "_")]);
    expect(daemonLog(env)).toContain(`"msg":"removed what other builds pinned: 0.0.0+other"`);
    expect(await jsCall(env, ready.client)).toMatch(/^return: 3/);

    // The next start of the same build finds the copy and keeps it as it is.
    const inode = statSync(pin).ino;
    await stop(first, ready.client);
    const second = startDaemon(env, main, source);
    const again = await waitReady(env, second);
    expect(again.build).toBe(ready.build);
    expect(statSync(pin).ino).toBe(inode);
    expect(daemonLog(env).split("\n").filter((l) => l.includes('"msg":"quickjs: '))).toEqual([
      expect.stringContaining(`"msg":"quickjs: copied to ${pin}"`),
      expect.stringContaining(`"msg":"quickjs: already in ${pin}"`),
    ]);
    expect(await jsCall(env, again.client)).toMatch(/^return: 3/);
  });

  it("a copy that cannot be made is logged, and the js tool loads QuickJS from where it is installed", async () => {
    const env = await makeEnv();
    const daemon = startDaemon(env, join(ROOT, "dist", "daemon", "main.js"), join(env.home, "no-such-folder"));
    const { client, build } = await waitReady(env, daemon);
    expect(daemonLog(env)).toMatch(/"msg":"quickjs: not pinned, so the js tool loads it from where it is installed: [^"]*no-such-folder/);
    expect(existsSync(pinOf(env, build))).toBe(false);
    expect(readdirSync(dirname(pinOf(env, build)))).toEqual([]);
    expect(await jsCall(env, client)).toMatch(/^return: 3/);
  });
});
