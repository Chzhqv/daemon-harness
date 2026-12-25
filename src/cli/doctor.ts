/**
 * `daemon doctor`: checks this install and says, for what is wrong, how to fix it. One line a check:
 * `ok`, `warn` or `FAIL`, what was found, and under a warn or a fail one `fix:` line.
 *
 * It changes nothing: every check only reads, the database is opened read-only, and no daemon is
 * started, stopped or asked for more than its status. It needs no daemon.
 *
 * Each check is a function of `DoctorFacts`, so a test gives it a scratch home, an environment and
 * stand-ins for the external programs. A check that throws becomes a `fail` line and the rest still
 * run. No value of the config file is printed: counts and yes or no only, since it holds API keys.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statfsSync, statSync, type Stats } from "node:fs";
import { userInfo } from "node:os";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SCHEMA_VERSION } from "../board/store.js";
import { ConfigError, loadConfig, type Config } from "../config.js";
import type { StatePaths } from "../paths.js";
import { buildString, VERSION } from "../version.js";
import { describeError, type Output } from "./commands.js";
import { connectDaemon, NoDaemon, type Session } from "./connect.js";
import { serviceStatusLine } from "./service.js";
import { claudeSetup, claudeStatusLine } from "./setup.js";

export type CheckStatus = "ok" | "warn" | "fail";

/** One check's line, and one row of `--json`. */
export interface CheckResult {
  check: string;
  status: CheckStatus;
  detail: string;
  /** Under a warn or a fail: how to fix it. Null when the check itself threw, so no fix is known. */
  fix: string | null;
}

type Outcome = Omit<CheckResult, "check">;

/**
 * What an external program did. `code` is null when it did not exit by itself: the time limit, or a
 * signal; or it was never started, and `failed` is then the reason's code (`EACCES`).
 */
export interface Ran {
  code: number | null;
  out: string;
  failed?: string;
}

export interface DoctorFacts {
  paths: StatePaths;
  env: NodeJS.ProcessEnv;
  /** Runs an external program and waits for it; null when there is no program of that name. */
  run: (command: string, args: readonly string[]) => Ran | null;
  /** The running Node's version, such as "26.13.0". */
  node: string;
  /** `engines.node` of package.json; throws when it cannot be read. */
  engines: () => string;
  /** This command's build id (`buildString()`), and the version, which is the id of a build that was given none. */
  build: string;
  version: string;
  /** The user's id. */
  uid: number;
  /** The bytes this user can still write on the file system that holds `path`. */
  freeBytes: (path: string) => number;
  /** `daemon setup`'s line for the session plugin. */
  pluginLine: () => string;
}

const ok = (detail: string): Outcome => ({ status: "ok", detail, fix: null });
const warn = (detail: string, fix: string): Outcome => ({ status: "warn", detail, fix });
const fail = (detail: string, fix: string): Outcome => ({ status: "fail", detail, fix });

/** How long an external program may take. */
const RUN_LIMIT_MS = 5_000;
/** How long the database check waits for another program's lock on the database. */
export const DB_BUSY_MS = 2_000;
/** SQLite's primary result code for a database that stayed locked. */
const SQLITE_BUSY = 5;
/** Less free space than this in the state folder's file system is a warn. */
const LOW_DISK_BYTES = 1024 ** 3;

/** A path under the home folder as `~/…`. The fix lines give the whole path, to be copied. */
function tilde(paths: StatePaths, file: string): string {
  return file.startsWith(`${paths.home}/`) ? `~${file.slice(paths.home.length)}` : file;
}

function size(bytes: number): string {
  for (const [unit, n] of [["GiB", 1024 ** 3], ["MiB", 1024 ** 2], ["KiB", 1024]] as const) {
    if (bytes >= n) return `${(bytes / n).toFixed(1)} ${unit}`;
  }
  return `${bytes} B`;
}

/** A file's permission bits as `chmod` takes them: 600. */
const octal = (bits: number): string => bits.toString(8).padStart(3, "0");

const firstLine = (text: string): string => text.trim().split("\n")[0] ?? "";

const errno = (err: unknown): string | undefined => (err as NodeJS.ErrnoException).code;

/**
 * The config, or null when it cannot be read. The config check says why; the other checks then go
 * by the defaults, as the daemon does.
 */
function configOrNull(paths: StatePaths): Config | null {
  try {
    return loadConfig(paths);
  } catch {
    return null;
  }
}

/** The running Node against `engines.node`, read as `>=<version>`: the only form it has had. */
export function checkNode(f: DoctorFacts): Outcome {
  const needs = f.engines();
  const min = /^>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(needs.trim());
  if (min === null) throw new Error(`package.json's engines.node is ${JSON.stringify(needs)}; this check reads only >=<version>`);
  const have = f.node.split(".").map((n) => Number.parseInt(n, 10));
  let older = false;
  for (let i = 0; i < 3; i++) {
    const [h, m] = [have[i] ?? 0, Number(min[i + 1] ?? 0)];
    if (h === m) continue;
    older = h < m;
    break;
  }
  const detail = `${f.node} (needs ${needs})`;
  return older ? fail(detail, "run scripts/first-install.sh in the checkout: it puts the pinned Node into .tools/node, and the daemon launcher uses that one") : ok(detail);
}

/** Whether this command's build has an id. Without one the id is the version alone, as `buildString()` gives it. */
export function checkBuild(f: DoctorFacts): Outcome {
  if (f.build !== f.version) return ok(f.build);
  return warn(`${f.build}, with no build id (compiled by hand, or outside a git checkout): daemon daemon upgrade cannot tell this build from another`, "npm run build, in the git checkout");
}

/** The config file: whether it is there, whether `loadConfig` reads it, and who can read it. */
export function checkConfig(f: DoctorFacts): Outcome {
  const file = f.paths.configFile;
  const shown = tilde(f.paths, file);
  let bits: number;
  try {
    bits = statSync(file).mode & 0o777;
  } catch (err) {
    // What `loadConfig` takes as no config.
    if (errno(err) === "ENOENT" || errno(err) === "ENOTDIR") return ok(`no ${shown}: the defaults apply`);
    throw err;
  }
  let config: Config;
  try {
    config = loadConfig(f.paths);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    // Its message names the file and the place in it, a line or a key, never a value.
    return fail(err.message, "correct the file, or move it aside: without it the defaults apply");
  }
  const mode = octal(bits);
  // It holds API keys.
  if ((bits & 0o044) !== 0) return warn(`${shown} can be read by others (mode ${mode})`, `chmod 600 ${file}`);
  const keys = [...config.providers.values()].filter((p) => p.apiKey !== undefined).length;
  return ok(`${shown}: ${config.providers.size} provider(s), ${keys} with an API key, default model ${config.defaultModel !== undefined ? "set" : "not set"}, mode ${mode}`);
}

/** The state folder: there, a folder, and the user's. One that is missing is made by the daemon. */
export function checkState(f: DoctorFacts): Outcome {
  const dir = f.paths.stateDir;
  const shown = tilde(f.paths, dir);
  let stat: Stats;
  try {
    stat = statSync(dir);
  } catch (err) {
    if (errno(err) === "ENOENT") return ok(`no ${shown} yet: the daemon makes it at its start`);
    throw err;
  }
  if (!stat.isDirectory()) return fail(`${shown} is not a folder`, `move ${dir} aside: the daemon makes the folder at its start`);
  if (stat.uid !== f.uid) return fail(`${shown} belongs to user ${stat.uid}, not to you (${f.uid})`, `sudo chown -R ${f.uid} ${dir}`);
  return ok(`${shown} (yours, mode ${octal(stat.mode & 0o777)})`);
}

/**
 * The database, opened read-only and closed again: `quick_check`, the schema version against the one
 * this build writes, the number of boards and the file's size. None yet is fine: nothing has run.
 */
export function checkDatabase(f: DoctorFacts, busyMs = DB_BUSY_MS): Outcome {
  const file = f.paths.db;
  let bytes: number;
  try {
    bytes = statSync(file).size;
  } catch (err) {
    if (errno(err) === "ENOENT" || errno(err) === "ENOTDIR") return ok("none yet: nothing has run");
    throw err;
  }
  // What it takes on disk: while a daemon has it open, the newest writes are in the -wal file beside it.
  try {
    bytes += statSync(`${file}-wal`).size;
  } catch {
    // no -wal file: all of it is in the one file
  }
  // The -wal and -shm files go with it: a new database must not find an old one's.
  const fix = `stop the daemon, then move ${file}* aside to start fresh`;
  // A read-only connection to a database in WAL mode makes the -wal and -shm files when they are not
  // there, and leaves them. With no -wal file nobody has the database open and all of it is in the
  // one file, so that file is read as it stands (`immutable`), which makes and locks nothing.
  const read = (immutable: boolean): Outcome => {
    const url = pathToFileURL(file);
    if (immutable) url.searchParams.set("immutable", "1");
    const db = new DatabaseSync(url, { readOnly: true, timeout: busyMs });
    try {
      const checked = db.prepare("PRAGMA quick_check").all() as { quick_check: string }[];
      const first = checked[0]?.quick_check ?? "no answer";
      if (first !== "ok") {
        return fail(`quick_check: ${first.replace(/\s+/g, " ")}${checked.length > 1 ? ` (and ${checked.length - 1} more)` : ""}`, fix);
      }
      // A file with no table is one the daemon has not written yet: it makes the tables at its start.
      if ((db.prepare("SELECT COUNT(*) AS n FROM sqlite_master").get() as { n: number }).n === 0) return ok(`empty (${size(bytes)}): the daemon makes its tables at its start`);
      const schema = (db.prepare("SELECT value FROM meta WHERE key = 'schema'").get() as { value: string } | undefined)?.value;
      if (schema !== String(SCHEMA_VERSION)) return fail(`schema ${schema ?? "unknown"}, and this build writes ${SCHEMA_VERSION}`, fix);
      const boards = (db.prepare("SELECT COUNT(*) AS n FROM boards").get() as { n: number }).n;
      return ok(`${boards} board(s), ${size(bytes)}, schema ${schema}`);
    } catch (err) {
      // Another program holds it for the moment (a daemon that starts or stops): nothing was
      // checked, and nothing says the log is broken.
      const errcode = (err as { errcode?: unknown }).errcode;
      if (typeof errcode === "number" && (errcode & 0xff) === SQLITE_BUSY) {
        return warn(`${tilde(f.paths, file)} is locked by another program just now, so it was not checked`, "run daemon doctor again");
      }
      return fail(`${tilde(f.paths, file)}: ${describeError(err)}`, fix);
    } finally {
      db.close();
    }
  };
  const alone = !existsSync(`${file}-wal`);
  const outcome = read(alone);
  // A daemon that opened the database meanwhile writes beside the file that was read as it stood:
  // what was read may be half of a change. It is read again, as one reader among others.
  return alone && existsSync(`${file}-wal`) ? read(false) : outcome;
}

/** Whether a daemon answers on the socket, and whether it runs this command's build, as `daemon daemon status` compares them. */
export async function checkDaemon(f: DoctorFacts): Promise<Outcome> {
  let session: Session;
  try {
    session = await connectDaemon(f.paths);
  } catch (err) {
    if (err instanceof NoDaemon) return ok("not running: daemon daemon run");
    return fail(`cannot reach the daemon: ${describeError(err)}`, `see ${f.paths.log}`);
  }
  try {
    const status = await session.client.call("daemon.status", {});
    const pid = session.daemon.pid;
    if (status.build === f.build) return ok(`running (pid ${pid}, build ${status.build})`);
    return warn(`running (pid ${pid}) on build ${status.build || "unknown"}; this command is build ${f.build}`, "daemon daemon upgrade");
  } finally {
    session.client.close();
  }
}

/** What `<program> --version` printed, or that it did not end well. `name` is what the lines call the program. */
function versionLine(ran: Ran, name: string): Outcome {
  if (ran.code === 0) return ok(firstLine(ran.out));
  if (ran.failed !== undefined) return warn(`${name} could not be started (${ran.failed})`, "see that it is a program this user may run");
  const how = ran.code === null ? `did not run to its end (the limit is ${RUN_LIMIT_MS / 1000} s)` : `exited ${ran.code}`;
  return warn(`${name} --version ${how}`, "run it by hand to see why");
}

/**
 * Claude Code, as a member's run starts it: `[drivers.claude] command` when the config names one,
 * else `claude` on the PATH. Only `--version` is run, which makes no model call. A command from the
 * config is a value of the config: it is run, and never shown.
 */
export function checkClaude(f: DoctorFacts): Outcome {
  const configured = configOrNull(f.paths)?.claude?.command;
  const cannot = "members with the Claude Code driver cannot run";
  if (configured === undefined) {
    const ran = f.run("claude", ["--version"]);
    if (ran === null) return warn(`claude is not on the PATH: ${cannot}`, "install Claude Code and sign in, or put claude on the PATH of the daemon");
    return versionLine(ran, "claude");
  }
  const name = "the command of [drivers.claude]";
  const fix = `correct command under [drivers.claude] in ${f.paths.configFile}`;
  let ran: Ran | null;
  try {
    ran = f.run(configured, ["--version"]);
  } catch {
    // The error may name the command.
    ran = { code: null, out: "" };
  }
  if (ran === null) return warn(`${name} is not a program that can be found: ${cannot}`, fix);
  const line = versionLine(ran, name);
  return line.status === "ok" ? ok(`${line.detail} (${name})`) : warn(line.detail, fix);
}

/** git, which a member's worktree needs. */
export function checkGit(f: DoctorFacts): Outcome {
  const ran = f.run("git", ["--version"]);
  if (ran === null) return warn("git is not on the PATH: members cannot be given a worktree", "install git");
  return versionLine(ran, "git");
}

/**
 * Desktop notifications, as the daemon decides them (`daemon/notify.ts`): `notify-send` and a session
 * bus, unless `[notify] desktop = false`. The daemon goes by its own environment; this is the one
 * the command was run in, which a daemon started from here gets.
 */
export function checkNotify(f: DoctorFacts): Outcome {
  if (configOrNull(f.paths)?.notifyDesktop === false) return ok("turned off: [notify] desktop = false");
  const without = `or set [notify] desktop = false in ${f.paths.configFile} to do without them`;
  if (f.run("notify-send", ["--version"]) === null) {
    return warn("notify-send is not on the PATH: desktop notifications will not show", `install it (Debian: libnotify-bin), ${without}`);
  }
  if (!f.env["DBUS_SESSION_BUS_ADDRESS"]) {
    return warn("DBUS_SESSION_BUS_ADDRESS is not set here: a daemon started from this shell shows no desktop notifications", `start the daemon in your desktop session, or as the service (daemon setup service), ${without}`);
  }
  return ok("notify-send is on the PATH and a session bus is set");
}

/** A line of `daemon setup` less the name it starts with, which the check's own name replaces. */
const setupState = (line: string): string => line.replace(/^\S+\s+/, "").replace(/\s*\n\s*/g, " ").trim();

/** The systemd service, as `daemon setup` says it: information, never a failure. */
export function checkService(f: DoctorFacts): Outcome {
  return ok(setupState(serviceStatusLine(f.paths)));
}

/** The session plugin, as `daemon setup` says it: information, never a failure. */
export function checkPlugin(f: DoctorFacts): Outcome {
  return ok(setupState(f.pluginLine()));
}

/** Free space where the database and the jobs' logs grow. */
export function checkDisk(f: DoctorFacts): Outcome {
  // A state folder that is not there yet will be made in the nearest folder above it that is.
  let dir = f.paths.stateDir;
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
  const free = f.freeBytes(dir);
  const detail = `${size(free)} free on the file system of ${tilde(f.paths, f.paths.stateDir)}`;
  return free < LOW_DISK_BYTES ? warn(`${detail}: under 1 GiB`, "free some space there: the database and the jobs' logs grow") : ok(detail);
}

/** Every check, in the order of the lines. */
export const CHECKS: readonly (readonly [string, (f: DoctorFacts) => Outcome | Promise<Outcome>])[] = [
  ["node", checkNode],
  ["build", checkBuild],
  ["config", checkConfig],
  ["state", checkState],
  ["database", checkDatabase],
  ["daemon", checkDaemon],
  ["claude", checkClaude],
  ["git", checkGit],
  ["notify", checkNotify],
  ["service", checkService],
  ["plugin", checkPlugin],
  ["disk", checkDisk],
];

/** Runs every check in order; `each` hears of a result as soon as its check is done. A check that throws is a fail. */
export async function runChecks(f: DoctorFacts, each?: (result: CheckResult) => void): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const [check, run] of CHECKS) {
    let outcome: Outcome;
    try {
      outcome = await run(f);
    } catch (err) {
      outcome = { status: "fail", detail: describeError(err).replace(/\s+/g, " "), fix: null };
    }
    const result = { check, ...outcome };
    results.push(result);
    each?.(result);
  }
  return results;
}

const LABEL: Record<CheckStatus, string> = { ok: "ok", warn: "warn", fail: "FAIL" };

/** A result as it is printed: its line, and the fix under what was found. */
export function checkLines(r: CheckResult): string[] {
  const lines = [`${LABEL[r.status].padEnd(6)}${r.check.padEnd(12)}${r.detail}`];
  if (r.fix !== null) lines.push(`${" ".repeat(18)}fix: ${r.fix}`);
  return lines;
}

/** The last line: `1 failed, 1 warning, 8 ok`. */
export function summaryLine(results: readonly CheckResult[]): string {
  const count = (status: CheckStatus): number => results.filter((r) => r.status === status).length;
  return `${count("fail")} failed, ${count("warn")} warning${count("warn") === 1 ? "" : "s"}, ${count("ok")} ok`;
}

/** Runs a program and waits for it, for `limitMs` at most; null when there is none of that name. What it writes to stderr is dropped. */
export function runProgram(command: string, args: readonly string[], limitMs = RUN_LIMIT_MS): Ran | null {
  const r = spawnSync(command, args, { encoding: "utf8", timeout: limitMs, stdio: ["ignore", "pipe", "ignore"] });
  const why = r.error === undefined ? undefined : errno(r.error);
  if (why === "ENOENT") return null;
  // The time limit is an error of the call too, of a program that did run. Any other is one that never started.
  if (why !== undefined && why !== "ETIMEDOUT") return { code: null, out: "", failed: why };
  return { code: r.status, out: r.stdout ?? "" };
}

/** The facts of this process and this user. */
export function realFacts(paths: StatePaths): DoctorFacts {
  return {
    paths,
    env: process.env,
    run: runProgram,
    node: process.versions.node,
    engines: () => {
      // The package root: src/ and dist/ both sit directly under it.
      const file = fileURLToPath(new URL("../../package.json", import.meta.url));
      const node = (JSON.parse(readFileSync(file, "utf8")) as { engines?: { node?: unknown } }).engines?.node;
      if (typeof node !== "string") throw new Error(`${file} names no engines.node`);
      return node;
    },
    build: buildString(),
    version: VERSION,
    // Not `userInfo()`: it throws for a user id that has no passwd entry (a container).
    uid: process.getuid === undefined ? userInfo().uid : process.getuid(),
    freeBytes: (path) => {
      const fs = statfsSync(path);
      return fs.bavail * fs.bsize;
    },
    pluginLine: () => claudeStatusLine(claudeSetup(paths)),
  };
}

/**
 * `daemon doctor [--json]`: a line as each check is done, so a check that hangs shows which, then the
 * counts; with `--json`, one array of the results. Exit code 1 when a check failed; warnings are 0.
 */
export async function doctor(facts: DoctorFacts, opts: { json: boolean }, output: Output): Promise<number> {
  const results = await runChecks(facts, (result) => {
    if (!opts.json) for (const line of checkLines(result)) output.out(line);
  });
  output.out(opts.json ? JSON.stringify(results) : summaryLine(results));
  return results.some((r) => r.status === "fail") ? 1 : 0;
}
