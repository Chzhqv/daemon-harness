/**
 * `daemon doctor`. First each check with injected facts: a scratch home, an environment and stand-ins
 * for the external programs. Then the command through `main`, with HOME in a scratch folder and a
 * PATH that holds only tiny fake programs, so the real `claude`, `git` and `notify-send` are never
 * run and the real home is never read. No model is called and no daemon process is started: the
 * daemon check talks to the daemon's handler on the scratch socket.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BoardStore } from "../board/store.js";
import { loadConfig } from "../config.js";
import { DaemonHandler, type DaemonControl } from "../daemon/handler.js";
import { ThreadRegistry } from "../daemon/registry.js";
import { statePaths, type StatePaths } from "../paths.js";
import { serveConnection } from "../rpc/server.js";
import { listenUnix, type UnixServer } from "../rpc/unix.js";
import { buildString, VERSION } from "../version.js";
import { main } from "./cli.js";
import {
  CHECKS,
  checkBuild,
  checkClaude,
  checkConfig,
  checkDaemon,
  checkDatabase,
  checkDisk,
  checkGit,
  checkLines,
  checkNode,
  checkNotify,
  checkPlugin,
  checkService,
  checkState,
  runChecks,
  runProgram,
  summaryLine,
  type CheckResult,
  type DoctorFacts,
  type Ran,
} from "./doctor.js";
import { serviceFile } from "./service.js";

const CLI = join(fileURLToPath(new URL("../../", import.meta.url)), "dist", "cli", "main.js");
const GIB = 1024 ** 3;
const UID = userInfo().uid;
const NAMES = ["node", "build", "config", "state", "database", "daemon", "claude", "git", "notify", "service", "plugin", "disk"];

let root: string;
let home: string;
let bin: string;
let paths: StatePaths;
let servers: UnixServer[];
/** What the injected `run` was asked to run. */
let ran: string[];

beforeEach(() => {
  root = mkdtempSync("/tmp/daemon-doc-"); // short: a socket's path is limited to 108 bytes
  home = join(root, "home");
  bin = join(root, "bin");
  for (const d of [home, bin]) mkdirSync(d);
  paths = statePaths(home);
  servers = [];
  ran = [];
});

afterEach(async () => {
  for (const server of servers) await server.close();
  rmSync(root, { recursive: true, force: true });
});

/** What each program prints for `--version`. */
const VERSIONS: Record<string, Ran> = {
  claude: { code: 0, out: "2.1.340 (Claude Code)\n" },
  git: { code: 0, out: "git version 2.47.3\n" },
  "notify-send": { code: 0, out: "notify-send 0.8.6\n" },
};

/** The facts of a healthy install in the scratch home; `over` replaces some of them. */
function facts(over: Partial<DoctorFacts> = {}): DoctorFacts {
  return {
    paths,
    env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/nowhere" },
    run: (command, args) => {
      ran.push([command, ...args].join(" "));
      return VERSIONS[command] ?? null;
    },
    node: "26.13.0",
    engines: () => ">=26",
    build: "0.1.0+abc1234",
    version: "0.1.0",
    uid: UID,
    freeBytes: () => 5 * GIB,
    pluginLine: () => "claude   installed  (daemon setup claude)",
    ...over,
  };
}

/** `run` with some programs answering otherwise; null: not there. */
function runWith(over: Record<string, Ran | null>): DoctorFacts["run"] {
  return (command, args) => {
    ran.push([command, ...args].join(" "));
    return command in over ? (over[command] ?? null) : (VERSIONS[command] ?? null);
  };
}

function writeConfig(text: string, mode = 0o600): void {
  mkdirSync(dirname(paths.configFile), { recursive: true });
  writeFileSync(paths.configFile, text);
  chmodSync(paths.configFile, mode);
}

function makeStateDir(): void {
  mkdirSync(paths.stateDir, { recursive: true });
  chmodSync(paths.stateDir, 0o700);
}

/** A real database with `boards` boards, written by the store and closed. */
function makeDatabase(boards: number): void {
  makeStateDir();
  const store = BoardStore.open(paths.db);
  for (let i = 0; i < boards; i++) store.createBoard({ cwd: home, project_root: home });
  store.close();
}

/** The daemon's own handler on the scratch socket, saying it runs `build`. */
async function serve(build: string): Promise<void> {
  makeStateDir();
  const control: DaemonControl = { info: { version: "t", build, pid: 4242, started_ms: Date.now() }, connections: 0, stopping: false, shutdown: () => {} };
  const handler = new DaemonHandler({ registry: new ThreadRegistry({ paths, logMessage: () => {} }), control });
  servers.push(await listenUnix(paths.socket, (socket) => void serveConnection(socket, handler)));
}

/** Every file under `dir`, with its size and the time it was last written. */
function snapshot(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[]).sort().map((name) => {
    const stat = statSync(join(dir, name));
    return stat.isDirectory() ? `${name}/` : `${name} ${stat.size} ${stat.mtimeMs}`;
  });
}

const VALID_CONFIG = `default_model = "acme/small"

[providers.acme]
url = "https://acme.example/v1/chat/completions"
api_key = "sk-test"

[providers.local]
url = "http://127.0.0.1:9/v1/chat/completions"
`;

const DB_FIX = (): string => `stop the daemon, then move ${paths.db}* aside to start fresh`;

describe("each check, with injected facts", () => {
  it("node: the running Node against engines.node", () => {
    expect(checkNode(facts())).toEqual({ status: "ok", detail: "26.13.0 (needs >=26)", fix: null });
    expect(checkNode(facts({ node: "26.2.0", engines: () => ">=26.2.0" }))).toEqual({ status: "ok", detail: "26.2.0 (needs >=26.2.0)", fix: null });
    expect(checkNode(facts({ node: "27.0.0", engines: () => ">=26.5" })).status).toBe("ok");
    expect(checkNode(facts({ node: "25.9.1" }))).toEqual({
      status: "fail",
      detail: "25.9.1 (needs >=26)",
      fix: "run scripts/first-install.sh in the checkout: it puts the pinned Node into .tools/node, and the daemon launcher uses that one",
    });
    expect(checkNode(facts({ node: "26.1.9", engines: () => ">=26.2" })).status).toBe("fail");
    // Another form of range is not guessed at.
    expect(() => checkNode(facts({ engines: () => "^26 || ^28" }))).toThrow(`package.json's engines.node is "^26 || ^28"; this check reads only >=<version>`);
  });

  it("build: an id is ok, the version alone is a warn", () => {
    expect(checkBuild(facts())).toEqual({ status: "ok", detail: "0.1.0+abc1234", fix: null });
    expect(checkBuild(facts({ build: "0.1.0" }))).toEqual({
      status: "warn",
      detail: "0.1.0, with no build id (compiled by hand, or outside a git checkout): daemon daemon upgrade cannot tell this build from another",
      fix: "npm run build, in the git checkout",
    });
  });

  it("config: none is fine; one that loads is counted, never quoted", () => {
    expect(checkConfig(facts())).toEqual({ status: "ok", detail: "no ~/.daemon/config.toml: the defaults apply", fix: null });
    writeConfig(VALID_CONFIG);
    expect(checkConfig(facts())).toEqual({ status: "ok", detail: "~/.daemon/config.toml: 2 provider(s), 1 with an API key, default model set, mode 600", fix: null });
    writeConfig("[notify]\ndesktop = true\n", 0o400);
    expect(checkConfig(facts())).toEqual({ status: "ok", detail: "~/.daemon/config.toml: 0 provider(s), 0 with an API key, default model not set, mode 400", fix: null });
  });

  it("config: a warn when the group or others can read it", () => {
    writeConfig(VALID_CONFIG, 0o644);
    expect(checkConfig(facts())).toEqual({ status: "warn", detail: "~/.daemon/config.toml can be read by others (mode 644)", fix: `chmod 600 ${paths.configFile}` });
    chmodSync(paths.configFile, 0o640);
    expect(checkConfig(facts())).toEqual({ status: "warn", detail: "~/.daemon/config.toml can be read by others (mode 640)", fix: `chmod 600 ${paths.configFile}` });
  });

  it("config: a fail with loadConfig's own message when it cannot be read", () => {
    const fix = "correct the file, or move it aside: without it the defaults apply";
    writeConfig("[providers.acme]\nurl = 5\n");
    expect(checkConfig(facts())).toEqual({ status: "fail", detail: `invalid config file ${paths.configFile}: providers.acme.url is not valid`, fix });
    writeConfig(`default_model = "acme/small"\napi_key = "sk-never-closed\n`);
    const r = checkConfig(facts());
    expect(r).toEqual({ status: "fail", detail: expect.stringMatching(new RegExp(`^invalid TOML in config file ${paths.configFile} at line 2, column \\d+$`)), fix });
    expect(() => loadConfig(paths)).toThrow(r.detail);
  });

  it("state: not there yet is fine; there, it must be a folder of the user's", () => {
    expect(checkState(facts())).toEqual({ status: "ok", detail: "no ~/.local/state/daemon-harness yet: the daemon makes it at its start", fix: null });
    makeStateDir();
    expect(checkState(facts())).toEqual({ status: "ok", detail: "~/.local/state/daemon-harness (yours, mode 700)", fix: null });
    expect(checkState(facts({ uid: UID + 1 }))).toEqual({
      status: "fail",
      detail: `~/.local/state/daemon-harness belongs to user ${UID}, not to you (${UID + 1})`,
      fix: `sudo chown -R ${UID + 1} ${paths.stateDir}`,
    });
    rmSync(paths.stateDir, { recursive: true });
    writeFileSync(paths.stateDir, "");
    expect(checkState(facts())).toEqual({ status: "fail", detail: "~/.local/state/daemon-harness is not a folder", fix: `move ${paths.stateDir} aside: the daemon makes the folder at its start` });
  });

  it("database: none yet is fine; a real one is counted, and reading it leaves the folder as it was", () => {
    expect(checkDatabase(facts())).toEqual({ status: "ok", detail: "none yet: nothing has run", fix: null });
    makeDatabase(2);
    const before = snapshot(paths.stateDir);
    expect(before).toHaveLength(1); // daemon.db alone: the store closed it
    const kib = (statSync(paths.db).size / 1024).toFixed(1);
    expect(checkDatabase(facts())).toEqual({ status: "ok", detail: `2 board(s), ${kib} KiB, schema 1`, fix: null });
    expect(snapshot(paths.stateDir)).toEqual(before);
  });

  it("database: reads what a daemon that holds it open has written, and not yet moved into the file", () => {
    makeStateDir();
    const store = BoardStore.open(paths.db);
    try {
      store.createBoard({ cwd: home, project_root: home });
      // The -shm file is the readers' and writers' shared index, not data: a reader may mark it.
      const data = (): string[] => snapshot(paths.stateDir).filter((line) => !line.startsWith("daemon.db-shm "));
      const before = data();
      expect(readdirSync(paths.stateDir).sort()).toEqual(["daemon.db", "daemon.db-shm", "daemon.db-wal"]);
      expect(statSync(`${paths.db}-wal`).size).toBeGreaterThan(0);
      // The size is what it takes on disk: the file and the write-ahead log beside it.
      const onDisk = ((statSync(paths.db).size + statSync(`${paths.db}-wal`).size) / 1024).toFixed(1);
      expect(checkDatabase(facts())).toEqual({ status: "ok", detail: `1 board(s), ${onDisk} KiB, schema 1`, fix: null });
      expect(data()).toEqual(before);
      expect(readdirSync(paths.stateDir).sort()).toEqual(["daemon.db", "daemon.db-shm", "daemon.db-wal"]);
      // The store still writes: the read took no lock that stays.
      store.createBoard({ cwd: home, project_root: home });
    } finally {
      store.close();
    }
  });

  it("database: an empty file is one the daemon has not written yet", () => {
    makeStateDir();
    writeFileSync(paths.db, "");
    expect(checkDatabase(facts())).toEqual({ status: "ok", detail: "empty (0 B): the daemon makes its tables at its start", fix: null });
    expect(statSync(paths.db).size).toBe(0);
  });

  it("database: a fail for another schema, for a file that is no database, and for what quick_check finds", () => {
    makeDatabase(1);
    let db = new DatabaseSync(paths.db);
    db.exec("UPDATE meta SET value = '7' WHERE key = 'schema'");
    db.close();
    expect(checkDatabase(facts())).toEqual({ status: "fail", detail: "schema 7, and this build writes 1", fix: DB_FIX() });

    // A board has no title, and the table now says it must have one: quick_check finds the row.
    db = new DatabaseSync(paths.db, { defensive: false });
    db.exec("UPDATE meta SET value = '1' WHERE key = 'schema'");
    db.exec("PRAGMA writable_schema = ON");
    db.exec("UPDATE sqlite_master SET sql = replace(sql, 'title TEXT', 'title TEXT NOT NULL') WHERE name = 'boards'");
    db.exec("PRAGMA writable_schema = OFF");
    db.close();
    expect(checkDatabase(facts())).toEqual({ status: "fail", detail: "quick_check: NULL value in boards.title", fix: DB_FIX() });

    rmSync(paths.db);
    writeFileSync(paths.db, "this is text, not a database\n".repeat(200));
    expect(checkDatabase(facts())).toEqual({ status: "fail", detail: "~/.local/state/daemon-harness/daemon.db: file is not a database", fix: DB_FIX() });
  });

  it("daemon: none is fine; one that answers is compared by its build", async () => {
    expect(await checkDaemon(facts())).toEqual({ status: "ok", detail: "not running: daemon daemon run", fix: null });
    await serve("0.1.0+abc1234");
    expect(await checkDaemon(facts())).toEqual({ status: "ok", detail: "running (pid 4242, build 0.1.0+abc1234)", fix: null });
    expect(await checkDaemon(facts({ build: "0.1.0+fff9999" }))).toEqual({
      status: "warn",
      detail: "running (pid 4242) on build 0.1.0+abc1234; this command is build 0.1.0+fff9999",
      fix: "daemon daemon upgrade",
    });
  });

  it("daemon: one from before builds had an id is a warn too", async () => {
    await serve("");
    expect(await checkDaemon(facts())).toMatchObject({ status: "warn", detail: "running (pid 4242) on build unknown; this command is build 0.1.0+abc1234" });
  });

  it("daemon: a socket that takes the connection and does not answer the handshake is a fail", async () => {
    makeStateDir();
    servers.push(await listenUnix(paths.socket, (socket) => socket.destroy()));
    expect(await checkDaemon(facts())).toEqual({ status: "fail", detail: "cannot reach the daemon: connection closed", fix: `see ${paths.log}` });
  });

  it("database: one that another program holds locked is a warn to try again, not a broken log", () => {
    makeStateDir();
    const store = BoardStore.open(paths.db);
    store.createBoard({ cwd: home, project_root: home });
    store.close();
    // A connection that keeps the whole database to itself, as a daemon does for a moment when it
    // recovers its write-ahead log.
    const holder = new DatabaseSync(paths.db);
    try {
      holder.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN IMMEDIATE; CREATE TABLE held_by_the_test(x); ");
      expect(existsSync(`${paths.db}-wal`)).toBe(true);
      const started = performance.now();
      expect(checkDatabase(facts(), 100)).toEqual({
        status: "warn",
        detail: "~/.local/state/daemon-harness/daemon.db is locked by another program just now, so it was not checked",
        fix: "run daemon doctor again",
      });
      // It waited for the lock, for as long as it was told to.
      expect(performance.now() - started).toBeGreaterThanOrEqual(90);
      holder.exec("ROLLBACK");
    } finally {
      holder.close();
    }
    // Let go of, it is checked as any other.
    expect(checkDatabase(facts())).toMatchObject({ status: "ok", detail: expect.stringMatching(/^1 board\(s\), /) });
  });

  it("claude: what --version prints; missing or failing is a warn", () => {
    expect(checkClaude(facts())).toEqual({ status: "ok", detail: "2.1.340 (Claude Code)", fix: null });
    expect(ran).toEqual(["claude --version"]);
    expect(checkClaude(facts({ run: runWith({ claude: null }) }))).toEqual({
      status: "warn",
      detail: "claude is not on the PATH: members with the Claude Code driver cannot run",
      fix: "install Claude Code and sign in, or put claude on the PATH of the daemon",
    });
    expect(checkClaude(facts({ run: runWith({ claude: { code: 3, out: "" } }) }))).toEqual({ status: "warn", detail: "claude --version exited 3", fix: "run it by hand to see why" });
    expect(checkClaude(facts({ run: runWith({ claude: { code: null, out: "" } }) }))).toEqual({
      status: "warn",
      detail: "claude --version did not run to its end (the limit is 5 s)",
      fix: "run it by hand to see why",
    });
    // One that was never started is not said to have met the time limit.
    expect(checkClaude(facts({ run: runWith({ claude: { code: null, out: "", failed: "EACCES" } }) }))).toEqual({
      status: "warn",
      detail: "claude could not be started (EACCES)",
      fix: "see that it is a program this user may run",
    });
  });

  it("claude: the command the config names is the one that is run, and it is never shown", () => {
    const command = "/opt/wrapped/claude-bin";
    const fix = `correct command under [drivers.claude] in ${paths.configFile}`;
    writeConfig(`[drivers.claude]\ncommand = "${command}"\n`);
    const found = checkClaude(facts({ run: runWith({ [command]: { code: 0, out: "2.1.340 (Claude Code)\n" } }) }));
    expect(found).toEqual({ status: "ok", detail: "2.1.340 (Claude Code) (the command of [drivers.claude])", fix: null });
    expect(ran).toEqual([`${command} --version`]);
    const missing = checkClaude(facts());
    expect(missing).toEqual({ status: "warn", detail: "the command of [drivers.claude] is not a program that can be found: members with the Claude Code driver cannot run", fix });
    const failing = checkClaude(facts({ run: runWith({ [command]: { code: 2, out: "" } }) }));
    expect(failing).toEqual({ status: "warn", detail: "the command of [drivers.claude] --version exited 2", fix });
    // An error that names the command is not passed on.
    const thrown = checkClaude(
      facts({
        run: (c) => {
          throw new Error(`cannot run ${c}`);
        },
      }),
    );
    expect(thrown).toEqual({ status: "warn", detail: "the command of [drivers.claude] --version did not run to its end (the limit is 5 s)", fix });
    expect(JSON.stringify([found, missing, failing, thrown])).not.toContain("wrapped");
  });

  it("git: what --version prints; missing or failing is a warn", () => {
    expect(checkGit(facts())).toEqual({ status: "ok", detail: "git version 2.47.3", fix: null });
    expect(ran).toEqual(["git --version"]);
    expect(checkGit(facts({ run: runWith({ git: null }) }))).toEqual({ status: "warn", detail: "git is not on the PATH: members cannot be given a worktree", fix: "install git" });
    expect(checkGit(facts({ run: runWith({ git: { code: 1, out: "" } }) }))).toEqual({ status: "warn", detail: "git --version exited 1", fix: "run it by hand to see why" });
  });

  it("notify: notify-send and a session bus, unless the config turns notifications off", () => {
    const without = `or set [notify] desktop = false in ${paths.configFile} to do without them`;
    const noProgram = { status: "warn", detail: "notify-send is not on the PATH: desktop notifications will not show", fix: `install it (Debian: libnotify-bin), ${without}` };
    const noBus = {
      status: "warn",
      detail: "DBUS_SESSION_BUS_ADDRESS is not set here: a daemon started from this shell shows no desktop notifications",
      fix: `start the daemon in your desktop session, or as the service (daemon setup service), ${without}`,
    };
    expect(checkNotify(facts())).toEqual({ status: "ok", detail: "notify-send is on the PATH and a session bus is set", fix: null });
    expect(ran).toEqual(["notify-send --version"]);
    expect(checkNotify(facts({ run: runWith({ "notify-send": null }) }))).toEqual(noProgram);
    expect(checkNotify(facts({ env: {} }))).toEqual(noBus);
    expect(checkNotify(facts({ env: { DBUS_SESSION_BUS_ADDRESS: "" } }))).toEqual(noBus);

    writeConfig("[notify]\ndesktop = false\n");
    expect(checkNotify(facts({ env: {}, run: runWith({ "notify-send": null }) }))).toEqual({ status: "ok", detail: "turned off: [notify] desktop = false", fix: null });
    // As in the daemon, a config that cannot be read turns nothing off.
    writeConfig("[notify]\ndesktop = false\nthis is not TOML\n");
    expect(checkNotify(facts({ env: {} }))).toEqual(noBus);
  });

  it("service and plugin: what daemon setup says, as information", () => {
    expect(checkService(facts())).toEqual({ status: "ok", detail: "not installed  (daemon setup service)", fix: null });
    mkdirSync(dirname(serviceFile(paths)), { recursive: true });
    writeFileSync(serviceFile(paths), "[Unit]\n");
    expect(checkService(facts())).toEqual({ status: "ok", detail: "installed  (daemon setup service)", fix: null });

    expect(checkPlugin(facts())).toEqual({ status: "ok", detail: "installed  (daemon setup claude)", fix: null });
    const noClaude = "claude   claude is not on PATH: install Claude Code, then run this again  (daemon setup claude)";
    expect(checkPlugin(facts({ pluginLine: () => noClaude }))).toEqual({ status: "ok", detail: "claude is not on PATH: install Claude Code, then run this again  (daemon setup claude)", fix: null });
    // What a failing `claude plugin list` wrote can be several lines: the check stays one line.
    const loud = "claude   cannot read the plugin list: Error: boom\n    at main (cli.js:1)\n  try again  (daemon setup claude)";
    expect(checkPlugin(facts({ pluginLine: () => loud }))).toEqual({ status: "ok", detail: "cannot read the plugin list: Error: boom at main (cli.js:1) try again  (daemon setup claude)", fix: null });
  });

  it("disk: under 1 GiB free where the state folder is, or will be, is a warn", () => {
    const asked: string[] = [];
    const free = (bytes: number): DoctorFacts["freeBytes"] => (path) => {
      asked.push(path);
      return bytes;
    };
    expect(checkDisk(facts({ freeBytes: free(5 * GIB) }))).toEqual({ status: "ok", detail: "5.0 GiB free on the file system of ~/.local/state/daemon-harness", fix: null });
    expect(checkDisk(facts({ freeBytes: free(GIB) }))).toEqual({ status: "ok", detail: "1.0 GiB free on the file system of ~/.local/state/daemon-harness", fix: null });
    makeStateDir();
    expect(checkDisk(facts({ freeBytes: free(300 * 1024 ** 2) }))).toEqual({
      status: "warn",
      detail: "300.0 MiB free on the file system of ~/.local/state/daemon-harness: under 1 GiB",
      fix: "free some space there: the database and the jobs' logs grow",
    });
    expect(checkDisk(facts({ freeBytes: free(0) }))).toMatchObject({ status: "warn", detail: "0 B free on the file system of ~/.local/state/daemon-harness: under 1 GiB" });
    // With no state folder yet, the nearest folder above it that is there is asked.
    expect(asked).toEqual([home, home, paths.stateDir, paths.stateDir]);
  });

  it("a check that throws is a fail line of its own, and the others still run", async () => {
    const results = await runChecks(
      facts({
        engines: () => {
          throw new Error("no package.json\n  to read");
        },
        freeBytes: () => {
          throw new Error("statfs failed");
        },
      }),
    );
    expect(CHECKS.map(([name]) => name)).toEqual(NAMES);
    expect(results.map((r) => `${r.check} ${r.status}`)).toEqual(["node fail", "build ok", "config ok", "state ok", "database ok", "daemon ok", "claude ok", "git ok", "notify ok", "service ok", "plugin ok", "disk fail"]);
    expect(results[0]).toEqual({ check: "node", status: "fail", detail: "no package.json to read", fix: null });
    expect(results[11]).toEqual({ check: "disk", status: "fail", detail: "statfs failed", fix: null });
    expect(summaryLine(results)).toBe("2 failed, 0 warnings, 10 ok");
  });

  it("the real run gives a program's exit code and output, null when there is none, and stops one at its time limit", () => {
    const script = (name: string, body: string): string => {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
      return join(bin, name);
    };
    expect(runProgram(script("says", "echo 'says 1.2'; echo 'to stderr' >&2"), ["--version"])).toEqual({ code: 0, out: "says 1.2\n" });
    expect(runProgram(script("fails", "exit 3"), ["--version"])).toEqual({ code: 3, out: "" });
    expect(runProgram(join(bin, "nothing-of-this-name"), ["--version"])).toBeNull();
    // A file that may not be run was never started: that is said, and it is not the time limit.
    writeFileSync(join(bin, "not-a-program"), "#!/bin/sh\necho no\n");
    chmodSync(join(bin, "not-a-program"), 0o644);
    expect(runProgram(join(bin, "not-a-program"), ["--version"])).toEqual({ code: null, out: "", failed: "EACCES" });
    // The script execs the sleep, so the signal at the limit ends the only process there is.
    const started = performance.now();
    expect(runProgram(script("hangs", "exec /bin/sleep 30"), ["--version"], 200)).toEqual({ code: null, out: "" });
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("prints a result as one line, with the fix under what was found", () => {
    const results: CheckResult[] = [
      { check: "node", status: "ok", detail: "26.13.0 (needs >=26)", fix: null },
      { check: "config", status: "warn", detail: "~/.daemon/config.toml can be read by others (mode 644)", fix: "chmod 600 /home/u/.daemon/config.toml" },
      { check: "database", status: "fail", detail: "quick_check: row 12 missing from index", fix: null },
    ];
    expect(results.flatMap(checkLines)).toEqual([
      "ok    node        26.13.0 (needs >=26)",
      "warn  config      ~/.daemon/config.toml can be read by others (mode 644)",
      "                  fix: chmod 600 /home/u/.daemon/config.toml",
      "FAIL  database    quick_check: row 12 missing from index",
    ]);
    expect(summaryLine(results)).toBe("1 failed, 1 warning, 1 ok");
  });
});

describe("daemon doctor, through main", () => {
  let saved: Record<string, string | undefined>;

  /** A fake program on the scratch PATH: it notes how it was called, then runs `body`. */
  function program(name: string, body: string): void {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${root}/calls'\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }

  /** How the fake programs were called. */
  function calls(): string[] {
    return existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf8").trim().split("\n") : [];
  }

  beforeEach(() => {
    saved = {};
    for (const [key, value] of Object.entries({ HOME: home, PATH: bin, DBUS_SESSION_BUS_ADDRESS: "unix:path=/nowhere" })) {
      saved[key] = process.env[key];
      process.env[key] = value;
    }
    // A call that is not one of these two, `claude -p` among them, fails the fake and shows in `calls`.
    program("claude", `case "$*" in\n  "--version") echo '2.1.340 (Claude Code)' ;;\n  "plugin list --json") echo '[]' ;;\n  *) echo "unexpected: $*" >&2; exit 1 ;;\nesac`);
    program("git", "echo 'git version 2.47.3'");
    program("notify-send", "echo 'notify-send 0.8.6'");
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function cli(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  /**
   * The report in parts. The disk's line depends on the machine the tests run on, so it is taken out
   * and matched by its form; the last line is the counts.
   */
  function report(out: string): { lines: string[]; disk: string; counts: string } {
    const lines = out.split("\n");
    const counts = lines.pop() ?? "";
    const at = lines.findIndex((l) => /^(ok|warn) +disk /.test(l));
    const disk = lines[at] ?? "";
    lines.splice(at, disk.startsWith("warn") ? 2 : 1);
    return { lines, disk, counts };
  }

  /** The counts a report must end with, given how many of its checks failed: the warnings are counted from its lines. */
  function countsOf(out: string, failed: number): string {
    const warnings = out.split("\n").filter((l) => l.startsWith("warn")).length;
    return `${failed} failed, ${warnings} warning${warnings === 1 ? "" : "s"}, ${NAMES.length - failed - warnings} ok`;
  }

  /** The build's line for this checkout: a warn when its `dist/` was given no id. */
  const buildLines = (): string[] =>
    buildString() !== VERSION
      ? [`ok    build       ${buildString()}`]
      : [`warn  build       ${VERSION}, with no build id (compiled by hand, or outside a git checkout): daemon daemon upgrade cannot tell this build from another`, "                  fix: npm run build, in the git checkout"];

  const DISK = /^(ok {4}|warn {2})disk {8}[\d.]+ (GiB|MiB|KiB|B) free on the file system of ~\/\.local\/state\/daemon-harness/;

  it("a healthy install: every line is ok, exit 0, nothing is written, and the programs are asked only for their version and the plugin list", async () => {
    const r = await cli("doctor");
    expect(r.err).toBe("");
    const { lines, disk, counts } = report(r.out);
    expect(lines).toEqual([
      `ok    node        ${process.versions.node} (needs >=26)`,
      ...buildLines(),
      "ok    config      no ~/.daemon/config.toml: the defaults apply",
      "ok    state       no ~/.local/state/daemon-harness yet: the daemon makes it at its start",
      "ok    database    none yet: nothing has run",
      "ok    daemon      not running: daemon daemon run",
      "ok    claude      2.1.340 (Claude Code)",
      "ok    git         git version 2.47.3",
      "ok    notify      notify-send is on the PATH and a session bus is set",
      "ok    service     not installed  (daemon setup service)",
      "ok    plugin      not installed  (daemon setup claude)",
    ]);
    expect(disk).toMatch(DISK);
    expect(counts).toBe(countsOf(r.out, 0));
    expect(r.code).toBe(0);
    expect(calls()).toEqual(["claude --version", "git --version", "notify-send --version", "claude plugin list --json"]);
    expect(readdirSync(home)).toEqual([]);
  });

  it("changes no file of a home that has a config, a database and the service", async () => {
    writeConfig(VALID_CONFIG);
    makeDatabase(3);
    mkdirSync(dirname(serviceFile(paths)), { recursive: true });
    writeFileSync(serviceFile(paths), "[Unit]\n");
    const before = snapshot(home);
    const r = await cli("doctor");
    expect(r.code).toBe(0);
    const { lines } = report(r.out);
    expect(lines).toContain("ok    config      ~/.daemon/config.toml: 2 provider(s), 1 with an API key, default model set, mode 600");
    expect(lines).toContain("ok    state       ~/.local/state/daemon-harness (yours, mode 700)");
    expect(lines).toContain(`ok    database    3 board(s), ${(statSync(paths.db).size / 1024).toFixed(1)} KiB, schema 1`);
    expect(lines).toContain("ok    service     installed  (daemon setup service)");
    expect(snapshot(home)).toEqual(before);
  });

  it("a config that others can read is a warn with its fix, and still exit 0", async () => {
    writeConfig(VALID_CONFIG, 0o644);
    const r = await cli("doctor");
    const { lines, counts } = report(r.out);
    const at = lines.indexOf("warn  config      ~/.daemon/config.toml can be read by others (mode 644)");
    expect(at).toBeGreaterThan(0);
    expect(lines[at + 1]).toBe(`                  fix: chmod 600 ${paths.configFile}`);
    expect(counts).toBe(countsOf(r.out, 0));
    expect(counts).not.toMatch(/ 0 warnings/);
    expect(r.code).toBe(0);
  });

  it("a database file that is not a database is a fail with its fix, and exit 1", async () => {
    makeStateDir();
    writeFileSync(paths.db, "this is text, not a database\n".repeat(200));
    const r = await cli("doctor");
    const { lines, counts } = report(r.out);
    const at = lines.indexOf("FAIL  database    ~/.local/state/daemon-harness/daemon.db: file is not a database");
    expect(at).toBeGreaterThan(0);
    expect(lines[at + 1]).toBe(`                  fix: ${DB_FIX()}`);
    // The checks after the one that failed still ran.
    expect(lines.slice(at + 2).map((l) => l.split(/ +/)[1])).toEqual(["daemon", "claude", "git", "notify", "service", "plugin"]);
    expect(counts).toBe(countsOf(r.out, 1));
    expect(r.code).toBe(1);
    expect(r.err).toBe("");
  });

  it("--json prints one array that holds the same checks", async () => {
    writeConfig(VALID_CONFIG, 0o644);
    makeStateDir();
    writeFileSync(paths.db, "this is text, not a database\n".repeat(200));
    const text = await cli("doctor");
    const json = await cli("doctor", "--json");
    expect(json.code).toBe(1);
    expect(json.err).toBe("");
    expect(json.out.split("\n")).toHaveLength(1);
    const rows = JSON.parse(json.out) as CheckResult[];
    expect(rows.map((r) => r.check)).toEqual(NAMES);
    for (const row of rows) expect(Object.keys(row)).toEqual(["check", "status", "detail", "fix"]);
    expect(rows[2]).toEqual({ check: "config", status: "warn", detail: "~/.daemon/config.toml can be read by others (mode 644)", fix: `chmod 600 ${paths.configFile}` });
    expect(rows[4]).toEqual({ check: "database", status: "fail", detail: "~/.local/state/daemon-harness/daemon.db: file is not a database", fix: DB_FIX() });
    expect(rows[6]).toEqual({ check: "claude", status: "ok", detail: "2.1.340 (Claude Code)", fix: null });
    // Row for row what the lines say, the disk's free space aside.
    const printed = rows.filter((r) => r.check !== "disk").flatMap(checkLines);
    expect(report(text.out).lines).toEqual(printed);
  });

  it("never prints a value of the config, whether it loads or not", async () => {
    const secrets = ["sk-doctor-test-0123456789", "secret-host.example", "hidden-model", "/opt/secret-wrapper/claude-bin", "secret-modules", "127.0.0.1:7791", ":9977"];
    const config = `default_model = "acme/hidden-model"

[providers.acme]
url = "https://secret-host.example/v1/chat/completions"
api_key = "sk-doctor-test-0123456789"

[server]
http = "127.0.0.1:7791"

[desktop]
enabled = true
display = ":9977"

[drivers.claude]
command = "/opt/secret-wrapper/claude-bin"

[projects."~/work"]
worktree_setup = "ln -s ../secret-modules node_modules"
`;
    const variants = {
      loads: config,
      "a value of the wrong type": `${config}\n[providers.other]\nurl = 5\napi_key = "sk-doctor-test-0123456789"\n`,
      "not TOML": `${config}\n[providers.other]\napi_key = "sk-doctor-test-0123456789\n`,
    };
    let seen = 0;
    for (const [name, text] of Object.entries(variants)) {
      writeConfig(text);
      const outputs = [await cli("doctor"), await cli("doctor", "--json")];
      for (const r of outputs) {
        for (const secret of secrets) expect(`${r.out}\n${r.err}`, `${name}: ${secret}`).not.toContain(secret);
      }
      // The config's line is there, so the file was read.
      expect(outputs[0]?.out, name).toMatch(name === "loads" ? /^ok {4}config {6}~\/\.daemon\/config\.toml: 1 provider\(s\), 1 with an API key, default model set, mode 600$/m : /^FAIL {2}config {6}invalid /m);
      // A config that loads names the command that was tried in place of `claude`; one that does
      // not load names none, as for the daemon, so `claude` on the PATH was asked for its version.
      const asked = calls().slice(seen).filter((c) => c.startsWith("claude "));
      seen = calls().length;
      const once = name === "loads" ? ["claude plugin list --json"] : ["claude --version", "claude plugin list --json"];
      expect(asked, name).toEqual([...once, ...once]);
    }
  });

  it("says a daemon runs, and warns when it runs another build", async () => {
    await serve(buildString());
    const same = await cli("doctor");
    expect(report(same.out).lines).toContain(`ok    daemon      running (pid 4242, build ${buildString()})`);
    expect(same.code).toBe(0);
    await servers.pop()?.close();

    await serve("0.0.0+other");
    const other = await cli("doctor");
    const { lines } = report(other.out);
    const at = lines.indexOf(`warn  daemon      running (pid 4242) on build 0.0.0+other; this command is build ${buildString()}`);
    expect(at).toBeGreaterThan(0);
    expect(lines[at + 1]).toBe("                  fix: daemon daemon upgrade");
    expect(other.code).toBe(0);
  });

  it("takes --json and nothing else: exit 2", async () => {
    expect(await cli("doctor", "now")).toEqual({ code: 2, out: "", err: 'daemon: unexpected argument now\nrun "daemon --help" for usage' });
    expect(await cli("doctor", "--fix")).toEqual({ code: 2, out: "", err: 'daemon: unknown flag --fix\nrun "daemon --help" for usage' });
    expect(calls()).toEqual([]);
    expect((await cli("--help")).out).toContain("\n  daemon doctor [--json]     (checks this install, one line a check, and says how to fix what is wrong; changes nothing)");
  });

  it("the built command runs the same checks and ends by itself", () => {
    // Its environment is the scratch home and the fake programs alone, so it has no session bus.
    const r = spawnSync(process.execPath, [CLI, "doctor", "--json"], { encoding: "utf8", env: { HOME: home, PATH: bin }, timeout: 30_000 });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    const rows = JSON.parse(r.stdout) as CheckResult[];
    expect(rows.map((row) => row.check)).toEqual(NAMES);
    expect(rows[0]).toEqual({ check: "node", status: "ok", detail: `${process.versions.node} (needs >=26)`, fix: null });
    expect(rows[1]).toMatchObject({ check: "build", detail: expect.stringContaining(buildString()) });
    expect(rows[8]).toMatchObject({ check: "notify", status: "warn", detail: "DBUS_SESSION_BUS_ADDRESS is not set here: a daemon started from this shell shows no desktop notifications" });
    expect(readdirSync(home)).toEqual([]);
  });
});
