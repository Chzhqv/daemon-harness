/**
 * `daemon backup`: a consistent copy of the state database (`daemon.db`), taken whether the daemon
 * runs or not. It talks to no daemon and writes nothing into the database: a backup is a copy of the
 * log, not a fact in it.
 *
 * The copy is SQLite's `VACUUM INTO`, from a connection of its own opened read-only. The daemon's
 * database is in WAL mode, where a reader holds one snapshot and keeps no writer out, so the daemon,
 * whose writes do not wait for a lock, goes on writing; the copy holds what was committed when it
 * began. It is written under a temporary name, checked, and only then given its final name.
 */
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { StatePaths } from "../paths.js";
import { describeError, type Output } from "./commands.js";

/** How many backups a folder keeps when `--keep` is not given. */
export const BACKUP_KEEP = 5;
/** How long a connection of this command waits for a lock that keeps it out, such as another process recovering the database after a crash. */
const BUSY_MS = 5000;
/** A backup's name: `daemon-YYYYMMDD-HHMMSS.db`, with `-2`, `-3`, … when that second has one already. */
const NAME = /^daemon-(\d{8})-(\d{6})(?:-([2-9]|[1-9]\d+))?\.db$/;
/** The copy before its check, named by the process that writes it, and the journal SQLite keeps beside it meanwhile. */
const TEMP = /^daemon-backup-([1-9]\d*)\.tmp(?:-journal)?$/;

/** What a backup holds. */
interface Held {
  boards: number;
  events: number;
  trace_events: number;
}

interface Backup {
  file: string;
  bytes: number;
  /** The time in its name, local: `YYYY-MM-DD HH:MM:SS`. */
  time: string;
}

/** Where backups go when `--out` names no folder. */
const backupsDir = (paths: StatePaths): string => join(paths.stateDir, "backups");

const count = (n: number, what: string): string => `${n} ${what}${n === 1 ? "" : "s"}`;
const holds = (h: Held): string => `${count(h.boards, "board")}, ${count(h.events, "event")}, ${count(h.trace_events, "trace event")}`;
const size = (bytes: number): string => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.ceil(bytes / 1e3)} kB`);

function fsyncPath(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Whether a process has this pid. One that is not ours to signal exists. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Removes what an interrupted backup left in `dir`: this command's temporary files whose process is
 * gone. One whose process still runs is another backup at work, and is left to it.
 */
function removeStale(dir: string): void {
  for (const name of readdirSync(dir)) {
    const pid = Number(TEMP.exec(name)?.[1]);
    if (Number.isNaN(pid) || (pid !== process.pid && alive(pid))) continue;
    rmSync(join(dir, name), { force: true });
  }
}

/** Copies the database into `tmp`, as it was committed when the copy began, and syncs the copy. */
function copy(source: string, tmp: string): void {
  // Made first, empty and private: SQLite would make it readable by others.
  closeSync(openSync(tmp, "wx", 0o600));
  const db = new DatabaseSync(source, { readOnly: true, timeout: BUSY_MS });
  try {
    db.prepare("VACUUM INTO ?").run(tmp);
  } finally {
    db.close();
  }
  fsyncPath(tmp);
}

/** Opens a database read-only, checks it and counts what it holds. Throws with the reason when it is not sound. */
function inspect(file: string): Held {
  const db = new DatabaseSync(file, { readOnly: true, timeout: BUSY_MS });
  try {
    const rows = db.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
    if (rows.length !== 1 || rows[0]?.integrity_check !== "ok") throw new Error(`integrity_check: ${rows.map((r) => r.integrity_check).join("; ")}`);
    const rowsOf = (table: string): number => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    try {
      return { boards: rowsOf("boards"), events: rowsOf("board_events"), trace_events: rowsOf("trace_events") };
    } catch (err) {
      throw new Error(`not a daemon database (${describeError(err)})`);
    }
  } finally {
    db.close();
  }
}

/**
 * Gives the checked copy the first name of this second that no file has, and returns it. The name
 * is taken with a hard link, which fails where a file is already there, so two backups that end
 * in the same second never share a name and neither replaces the other. A filesystem without hard
 * links gets a rename to a name that was free when it was looked at.
 */
function place(tmp: string, dir: string, now: Date): string {
  const two = (n: number): string => String(n).padStart(2, "0");
  const stamp = `${String(now.getFullYear()).padStart(4, "0")}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
  for (let n = 1; ; n++) {
    const file = join(dir, `daemon-${stamp}${n === 1 ? "" : `-${n}`}.db`);
    try {
      linkSync(tmp, file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      if (existsSync(file)) continue;
      renameSync(tmp, file);
      return file;
    }
    rmSync(tmp, { force: true });
    return file;
  }
}

/** The backups in `dir`, newest first by the time in their names. Any other file is not listed. */
function backupsIn(dir: string): Backup[] {
  if (!existsSync(dir)) return [];
  const found: { key: string; n: number; backup: Backup }[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const m = NAME.exec(entry.name);
    if (m === null || !entry.isFile()) continue;
    const [, day = "", clock = "", n = "1"] = m;
    const file = join(dir, entry.name);
    const time = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)} ${clock.slice(0, 2)}:${clock.slice(2, 4)}:${clock.slice(4)}`;
    let bytes: number;
    try {
      bytes = statSync(file).size;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue; // another backup's run removed it just now
      throw err;
    }
    found.push({ key: day + clock, n: Number(n), backup: { file, bytes, time } });
  }
  return found.sort((a, b) => (a.key === b.key ? b.n - a.n : a.key < b.key ? 1 : -1)).map((f) => f.backup);
}

/**
 * `daemon backup`: writes one backup into `dir` (default: the state folder's `backups/`), then keeps
 * the one it wrote and the newest `keep - 1` of the others, and removes the older ones.
 */
export function backup(paths: StatePaths, opts: { dir?: string; keep: number; json: boolean }, output: Output): number {
  const dir = opts.dir ?? backupsDir(paths);
  const tmp = join(dir, `daemon-backup-${process.pid}.tmp`);
  try {
    if (!existsSync(paths.db)) throw new Error(`no database at ${paths.db}: nothing to back up`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    removeStale(dir);
    // The backups that are here before this one is written. Only these can be removed below, so a
    // backup that another run writes meanwhile is never taken for an old one.
    const before = backupsIn(dir);
    let held: Held;
    let file: string;
    try {
      try {
        copy(paths.db, tmp);
      } catch (err) {
        throw new Error(`cannot copy ${paths.db}: ${describeError(err)}`);
      }
      try {
        held = inspect(tmp);
      } catch (err) {
        throw new Error(`the copy of ${paths.db} failed its check and was deleted: ${describeError(err)}`);
      }
      file = place(tmp, dir, new Date());
    } catch (err) {
      for (const left of [tmp, `${tmp}-journal`]) rmSync(left, { force: true });
      throw err;
    }
    try {
      fsyncPath(dir);
    } catch {
      // a filesystem that cannot sync a folder still has the file
    }
    // Only now, with the new backup checked and in place, do older ones go.
    const removed = before
      .filter((b) => b.file !== file)
      .slice(opts.keep - 1)
      .map((b) => b.file);
    for (const old of removed) rmSync(old, { force: true }); // gone already, when another run removed it first
    const bytes = statSync(file).size;
    if (opts.json) output.out(JSON.stringify({ file, bytes, ...held, removed }));
    else {
      output.out(`wrote ${file}: ${size(bytes)}, ${holds(held)}`);
      for (const old of removed) output.out(`removed ${old}`);
    }
    return 0;
  } catch (err) {
    output.err(`daemon backup: ${describeError(err)}`);
    return 1;
  }
}

/** `daemon backup list`: the backups in `dir`, newest first, one line each. */
export function backupList(paths: StatePaths, opts: { dir?: string; json: boolean }, output: Output): number {
  const dir = opts.dir ?? backupsDir(paths);
  const backups = backupsIn(dir);
  if (opts.json) {
    output.out(JSON.stringify(backups));
    return 0;
  }
  if (backups.length === 0) output.out(`no backups in ${dir}`);
  for (const b of backups) output.out(`${b.file}  ${size(b.bytes)}  ${b.time}`);
  return 0;
}

/** `daemon backup verify`: checks one backup and says what it holds. Exit 1 when it is not sound. */
export function backupVerify(opts: { file: string }, output: Output): number {
  try {
    if (!existsSync(opts.file)) throw new Error("no such file");
    output.out(`${opts.file}: ok, ${holds(inspect(opts.file))}`);
    return 0;
  } catch (err) {
    output.err(`daemon backup verify: ${opts.file}: ${describeError(err)}`);
    return 1;
  }
}
