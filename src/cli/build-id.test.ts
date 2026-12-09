/**
 * Part 9f, T-FA1 to T-FA4: `daemon daemon upgrade` decides by what was built. Each test runs the user's
 * own flow (edit, build, upgrade) in a scratch copy of the package, never in the repository. The copy
 * holds src/, tsconfig.json, tsconfig.build.json, package.json, .gitignore and scripts/, with
 * node_modules a link to the repository's; it lies outside the repository, is a git repository of its
 * own and runs its own `npm run build`. Its CLI starts its daemon (`daemon daemon run`, in a session of
 * its own) in a scratch home from `createEnv`, outside the copy, and every command is the copy's CLI.
 * No upgrade here passes --always. Part 9g's T-G6 starts the copy's daemon with a module load hook of
 * its own (Node's `--import`), which rewrites the copy's `dist/build.json` while the daemon loads.
 */
import { execFile, spawn } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { VERSION } from "../version.js";
import { createEnv, isProcessAlive, REPO_ROOT, waitFor, type Child, type RunResult, type TestEnv } from "../../test/helpers/harness.js";

/** What the copy holds of the repository. */
const COPIED = ["src", "scripts", "tsconfig.json", "tsconfig.build.json", "package.json", ".gitignore"];
/** The daemon's start line in src/daemon/main.ts, which the tests change to see which code runs. */
const START = "log(`daemon starting: pid";
/** A build under load is slow. */
const TEST_MS = 240_000;

let env: TestEnv | undefined;
let scratch: string | undefined;
/** Every daemon a test started, directly or through the CLI: each test's end stops them by pid. */
const daemons = new Set<number>();

afterEach(async () => {
  for (const pid of daemons) {
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, "SIGKILL");
      } catch {
        // gone
      }
    }
  }
  for (const pid of daemons) await waitFor(() => !isProcessAlive(pid), 10_000, `daemon ${pid} to be gone`);
  daemons.clear();
  const e = env;
  env = undefined;
  if (e) await e.teardown();
  if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

interface Ran {
  code: number | null;
  out: string;
  err: string;
}

/** Runs a command in the scratch folder's world: its own HOME, no git config, no update check. */
function run(cwd: string, cmd: string, args: string[]): Promise<Ran> {
  const root = scratch!;
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        cwd,
        timeout: 180_000,
        maxBuffer: 16 * 1024 * 1024,
        env: {
          PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
          HOME: join(root, "home"),
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CEILING_DIRECTORIES: root,
          npm_config_update_notifier: "false",
        },
      },
      (err, stdout, stderr) => {
        const code = err === null ? 0 : typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : null;
        resolve({ code, out: stdout, err: err !== null && code === null ? `${stderr}${err.message}` : stderr });
      },
    );
  });
}

async function git(copy: string, ...args: string[]): Promise<string> {
  const r = await run(copy, "git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "init.defaultBranch=main", ...args]);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`);
  return r.out.trim();
}

const build = (copy: string): Promise<Ran> => run(copy, "npm", ["run", "build"]);

/** Replaces `from` (found once) with `to` in a file of the copy. */
function edit(copy: string, file: string, from: string, to: string): void {
  const path = join(copy, file);
  const text = readFileSync(path, "utf8");
  expect(text.split(from)).toHaveLength(2);
  writeFileSync(path, text.replace(from, to));
}

/** A file's bytes, or null when it is not there. */
function bytesOrNull(path: string): string | null {
  return existsSync(path) ? readFileSync(path).toString("latin1") : null;
}

interface Status {
  pid: number;
  started_ms: number;
  build: string;
}

async function status(e: TestEnv): Promise<Status> {
  const r = await e.run(["daemon", "status", "--json"]);
  expect(r.code, r.stderr.join("\n")).toBe(0);
  return JSON.parse(r.stdout.join("")) as Status;
}

/** `daemon daemon upgrade`, no --always. A daemon it says it started is stopped at the test's end. */
async function upgrade(e: TestEnv): Promise<RunResult> {
  const r = await e.run(["daemon", "upgrade"], 60_000);
  const pid = Number(/^daemon started \(pid (\d+)\)$/.exec(r.stdout.at(-1) ?? "")?.[1] ?? 0);
  if (pid > 0) daemons.add(pid);
  return r;
}

/** The daemon's own lines in daemon.log, in order. */
function logged(e: TestEnv): string[] {
  const file = join(e.stateDir, "daemon.log");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        return [(JSON.parse(line) as { msg: string }).msg];
      } catch {
        return [];
      }
    });
}

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A copy committed and built, with its daemon started; the daemon runs the copy's first commit. */
async function started(): Promise<{ e: TestEnv; copy: string; daemon: Child; rev: string }> {
  const { e, copy, rev } = await built();
  const daemon = await e.startDaemon(60_000);
  daemons.add(daemon.pid);
  return { e, copy, daemon, rev };
}

/** A copy committed and built, and a scratch home whose commands run the copy's CLI; no daemon yet. */
async function built(): Promise<{ e: TestEnv; copy: string; rev: string }> {
  scratch = mkdtempSync(join(tmpdir(), "daemon-build-id-"));
  mkdirSync(join(scratch, "home"));
  const copy = join(scratch, "pkg");
  mkdirSync(copy);
  for (const name of COPIED) cpSync(join(REPO_ROOT, name), join(copy, name), { recursive: true });
  symlinkSync(join(REPO_ROOT, "node_modules"), join(copy, "node_modules"));
  await git(copy, "init", "-q");
  await git(copy, "add", "-A");
  await git(copy, "commit", "-q", "-m", "base");
  const rev = await git(copy, "rev-parse", "--short=7", "HEAD");
  const done = await build(copy);
  expect(done.code, `${done.out}${done.err}`).toBe(0);
  const e = (env = await createEnv({ cli: join(copy, "dist", "cli", "main.js") }));
  return { e, copy, rev };
}

describe("the build id comes from the build", () => {
  it("T-FA1. an uncommitted edit, built, is upgraded into without --always: the same pid with a new start, the build <old>.dirty-<8 hex>, the edited start line running, and only that build pinned; the same tree built again is the same build", { timeout: TEST_MS }, async () => {
    const { e, copy, daemon, rev } = await started();
    const before = await status(e);
    expect(before).toMatchObject({ pid: daemon.pid, build: `${VERSION}+${rev}` });

    edit(copy, "src/daemon/main.ts", START, "log(`daemon starting (edited): pid");
    const built = await build(copy);
    expect(built.code, `${built.out}${built.err}`).toBe(0);
    const up = await upgrade(e);
    const next = /^upgrading daemon \S+ -> (\S+)$/.exec(up.stdout[0] ?? "")?.[1] ?? "(none)";
    expect({ code: up.code, out: up.stdout, err: up.stderr }).toEqual({
      code: 0,
      out: [`upgrading daemon ${before.build} -> ${next}`, `daemon upgraded (pid ${daemon.pid}, build ${next})`],
      err: [],
    });
    expect(next).toMatch(new RegExp(`^${escaped(before.build)}\\.dirty-[0-9a-f]{8}$`));
    const after = await status(e);
    expect(after).toMatchObject({ pid: daemon.pid, build: next });
    expect(after.started_ms).toBeGreaterThan(before.started_ms);
    expect(daemon.exited).toBe(false);
    expect(logged(e)).toContain(`daemon starting (edited): pid ${daemon.pid}, build ${next}`);
    expect(readdirSync(join(e.stateDir, "builds"))).toEqual([next]);

    const again = await build(copy);
    expect(again.code, `${again.out}${again.err}`).toBe(0);
    const same = await upgrade(e);
    expect({ code: same.code, out: same.stdout, err: same.stderr }).toEqual({ code: 0, out: [`daemon already runs this build (${next})`], err: [] });
    expect(await status(e)).toMatchObject({ pid: daemon.pid, started_ms: after.started_ms, build: next });
  });

  it("T-FA2. a commit with no build is no upgrade: the daemon is left as it was and status says nothing differs; once it is built, the upgrade acts: the same pid with a new start, the build <version>+<new rev> and its start line", { timeout: TEST_MS }, async () => {
    const { e, copy, daemon } = await started();
    const before = await status(e);

    edit(copy, "src/daemon/main.ts", START, "log(`daemon starting (v2): pid");
    await git(copy, "commit", "-q", "-am", "v2");
    const rev = await git(copy, "rev-parse", "--short=7", "HEAD");
    const skipped = await upgrade(e);
    expect({ code: skipped.code, out: skipped.stdout, err: skipped.stderr }).toEqual({ code: 0, out: [`daemon already runs this build (${before.build})`], err: [] });
    expect(await status(e)).toMatchObject({ pid: daemon.pid, started_ms: before.started_ms, build: before.build });
    const human = await e.run(["daemon", "status"]);
    expect(human.code, human.stderr.join("\n")).toBe(0);
    expect(human.stdout.filter((l) => l.startsWith("build: "))).toEqual([`build: ${before.build}`]);

    const built = await build(copy);
    expect(built.code, `${built.out}${built.err}`).toBe(0);
    const up = await upgrade(e);
    expect({ code: up.code, out: up.stdout, err: up.stderr }).toEqual({
      code: 0,
      out: [`upgrading daemon ${before.build} -> ${VERSION}+${rev}`, `daemon upgraded (pid ${daemon.pid}, build ${VERSION}+${rev})`],
      err: [],
    });
    const after = await status(e);
    expect(after).toMatchObject({ pid: daemon.pid, build: `${VERSION}+${rev}` });
    expect(after.started_ms).toBeGreaterThan(before.started_ms);
    expect(logged(e)).toContain(`daemon starting (v2): pid ${daemon.pid}, build ${VERSION}+${rev}`);
  });

  it("T-FA3. a build with a type error fails, and leaves the compiled file of that source and dist/build.json byte for byte as they were; the upgrade then finds nothing new", { timeout: TEST_MS }, async () => {
    const { e, copy } = await started();
    const before = await status(e);
    const compiled = join(copy, "dist", "version.js");
    const stamp = join(copy, "dist", "build.json");
    const was = { compiled: bytesOrNull(compiled), stamp: bytesOrNull(stamp) };
    expect(was.compiled).not.toBeNull();

    appendFileSync(join(copy, "src", "version.ts"), `\nexport const broken: number = "not a number";\n`);
    const failed = await build(copy);
    expect(failed.code).not.toBe(0);
    expect(bytesOrNull(compiled)).toBe(was.compiled);
    expect(bytesOrNull(stamp)).toBe(was.stamp);
    expect(failed.err).toContain("so dist/build.json is as it was");

    const same = await upgrade(e);
    expect({ code: same.code, out: same.stdout, err: same.stderr }).toEqual({ code: 0, out: [`daemon already runs this build (${before.build})`], err: [] });
  });

  it("T-FA4. the daemon reads the id once, at its start: dist/build.json rewritten with another valid id while it runs changes no id it gives", { timeout: TEST_MS }, async () => {
    const { e, copy, daemon } = await started();
    const before = await status(e);
    writeFileSync(join(copy, "dist", "build.json"), `${JSON.stringify({ build: "9.9.9+fffffff" })}\n`);
    expect(await status(e)).toMatchObject({ pid: daemon.pid, started_ms: before.started_ms, build: before.build });
  });

  it("T-G6. the daemon reads the id before it loads the code: dist/build.json rewritten as the daemon loads dist/daemon/main.js, as a build that finishes while it starts would, leaves it the id from before, older than its code; upgrade without --always then acts, and the daemon runs the rewritten id", { timeout: TEST_MS }, async () => {
    const { e, copy, rev } = await built();
    const first = `${VERSION}+${rev}`;
    const rewritten = "9.9.9+fffffff";
    const stamp = join(copy, "dist", "build.json");
    expect(JSON.parse(readFileSync(stamp, "utf8"))).toEqual({ build: first });
    // A module load hook of the test's, outside the copy: the first time a process loads the copy's
    // dist/daemon/main.js, it writes another valid id into dist/build.json. The exec in place loads
    // the hook again (it is in Node's exec arguments), so a marker makes it act once.
    const marker = join(scratch!, "build-json-rewritten");
    const hook = join(scratch!, "rewrite-build-json.mjs");
    const target = pathToFileURL(realpathSync(join(copy, "dist", "daemon", "main.js"))).href;
    writeFileSync(
      hook,
      [
        `import { existsSync, writeFileSync } from "node:fs";`,
        `import { registerHooks } from "node:module";`,
        `registerHooks({`,
        `  load(url, context, nextLoad) {`,
        `    if (url === ${JSON.stringify(target)} && !existsSync(${JSON.stringify(marker)})) {`,
        `      writeFileSync(${JSON.stringify(marker)}, "");`,
        `      writeFileSync(${JSON.stringify(stamp)}, ${JSON.stringify(`${JSON.stringify({ build: rewritten })}\n`)});`,
        `    }`,
        `    return nextLoad(url, context);`,
        `  },`,
        `});`,
        ``,
      ].join("\n"),
    );
    const daemon = spawn(process.execPath, ["--import", pathToFileURL(hook).href, join(copy, "dist", "cli", "main.js"), "daemon", "run"], {
      cwd: e.home,
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: e.home },
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    const pid = daemon.pid ?? 0;
    daemons.add(pid);
    let stderr = "";
    daemon.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
    await waitFor(async () => {
      if (daemon.exitCode !== null) throw new Error(`the daemon exited ${daemon.exitCode}: ${stderr}`);
      return (await e.run(["daemon", "status", "--json"])).code === 0;
    }, 60_000, "the daemon to answer");
    // The hook acted while the daemon started.
    expect({ marker: existsSync(marker), stamp: JSON.parse(readFileSync(stamp, "utf8")) as unknown }).toEqual({ marker: true, stamp: { build: rewritten } });

    const before = await status(e);
    const up = await upgrade(e);
    expect({ status: before.build, code: up.code, out: up.stdout, err: up.stderr }).toEqual({
      status: first,
      code: 0,
      out: [`upgrading daemon ${first} -> ${rewritten}`, `daemon upgraded (pid ${pid}, build ${rewritten})`],
      err: [],
    });
    const after = await status(e);
    expect(after).toMatchObject({ pid, build: rewritten });
    expect(after.started_ms).toBeGreaterThan(before.started_ms);
    const starts = logged(e).filter((m) => m.startsWith("daemon starting"));
    expect(starts).toEqual([`daemon starting: pid ${pid}, build ${first}`, `daemon starting: pid ${pid}, build ${rewritten}`]);
    console.log(`T-G6 daemon.log, the two starts:\n${starts.join("\n")}`);
  });
});
