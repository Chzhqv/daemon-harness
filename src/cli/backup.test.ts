/**
 * `daemon backup`, `backup list` and `backup verify`, through the CLI on a real database in a scratch
 * home. No daemon runs and no model is called: the command reads the database file itself. The store
 * stands in for the daemon, since it is how the daemon writes.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BoardStore } from "../board/store.js";
import { statePaths, type StatePaths } from "../paths.js";
import type { BoardEvent } from "../proto/board.js";
import { main } from "./cli.js";

const CLI = join(fileURLToPath(new URL("../../", import.meta.url)), "dist", "cli", "main.js");
const TABLES = ["sqlite_schema", "meta", "boards", "board_events", "threads", "members", "posts", "post_wakes", "trace_events"];

let home: string;
let paths: StatePaths;
/** The default folder of backups. */
let dir: string;
let savedHome: string | undefined;
const stores: BoardStore[] = [];
const children: ChildProcess[] = [];

beforeEach(() => {
  home = mkdtempSync("/tmp/daemon-backup-");
  paths = statePaths(home);
  dir = join(paths.stateDir, "backups");
  savedHome = process.env["HOME"];
  process.env["HOME"] = home;
});

afterEach(() => {
  vi.useRealTimers();
  if (savedHome === undefined) delete process.env["HOME"];
  else process.env["HOME"] = savedHome;
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  for (const store of stores.splice(0)) store.close();
  rmSync(home, { recursive: true, force: true });
});

async function cli(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** Sets the clock of 2026-12-25, local time, so the name the command gives a backup is known. */
function clock(hours: number, minutes: number, seconds: number): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 25, hours, minutes, seconds));
}

const post = (body: string): BoardEvent => ({ type: "posted", thread: 2, author: "human", kind: "chat", body, wake: [], refs: [], origin: "explicit" });

/** A database with two boards, six board events and one trace event, written as the daemon writes. */
function seed(): BoardStore {
  const store = BoardStore.open(paths.db);
  stores.push(store);
  const one = store.createBoard({ cwd: home, project_root: home, title: "one" }).board;
  store.appendBoard(one, [{ type: "member_added", handle: "lead", permission: "orchestrator", cwd: home, options: {} }, post("first"), post("second")]);
  store.appendTrace(one, "lead", { type: "context", kind: "wake", text: "what the lead was given" });
  const two = store.createBoard({ cwd: home, project_root: home, title: "two" }).board;
  store.appendBoard(two, [post("on the other board")]);
  return store;
}
const SEEDED = "2 boards, 6 events, 1 trace event";

/** Every row of every table, and the schema: what two databases must share to be equal. */
function dump(file: string): Record<string, string[]> {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Object.fromEntries(TABLES.map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all().map((row) => JSON.stringify(row)).sort()]));
  } finally {
    db.close();
  }
}

const mode = (path: string): number => statSync(path).mode & 0o777;
const kB = (file: string): string => `${Math.ceil(statSync(file).size / 1e3)} kB`;

it("writes a checked copy that reads back equal, with the store open and with it closed, and adds nothing to the log", async () => {
  clock(10, 15, 0);
  const store = seed();
  const before = dump(paths.db);
  expect(before["board_events"]).toHaveLength(6);

  const file = join(dir, "daemon-20261225-101500.db");
  expect(await cli("backup")).toEqual({ code: 0, out: `wrote ${file}: ${kB(file)}, ${SEEDED}`, err: "" });
  expect(readdirSync(dir)).toEqual(["daemon-20261225-101500.db"]); // and no temporary file
  expect(dump(file)).toEqual(before);
  expect(dump(paths.db)).toEqual(before);
  expect([mode(dir), mode(file)]).toEqual([0o700, 0o600]);

  expect(await cli("backup", "verify", file)).toEqual({ code: 0, out: `${file}: ok, ${SEEDED}`, err: "" });
  expect(readdirSync(dir)).toEqual(["daemon-20261225-101500.db"]); // reading it left nothing beside it

  // The restore by hand: the copy as daemon.db of a state folder, opened as the daemon opens it.
  const restoredDb = join(home, "restored", "daemon.db");
  mkdirSync(join(home, "restored"));
  copyFileSync(file, restoredDb);
  const restored = BoardStore.open(restoredDb);
  stores.push(restored);
  expect(restored.boards()).toEqual(store.boards());
  for (const board of [1, 2]) expect(restored.boardEnvelopes(board)).toEqual(store.boardEnvelopes(board));
  expect(restored.traceEnvelopes(1, "lead")).toEqual(store.traceEnvelopes(1, "lead"));

  // The daemon stopped: no other connection is open. The same second has a backup already.
  store.close();
  const second = join(dir, "daemon-20261225-101500-2.db");
  const r = await cli("backup", "--json");
  expect({ ...r, out: JSON.parse(r.out) as unknown }).toEqual({ code: 0, err: "", out: { file: second, bytes: statSync(second).size, boards: 2, events: 6, trace_events: 1, removed: [] } });
  expect(dump(second)).toEqual(before);
  expect(mode(second)).toBe(0o600);
});

it("holds what a killed daemon left in the write-ahead log", async () => {
  seed();
  // The files as a kill -9 leaves them: the commits are in daemon.db-wal, and nothing has the database open.
  const crashed = statePaths(join(home, "crashed"));
  mkdirSync(crashed.stateDir, { recursive: true });
  for (const suffix of ["", "-wal"]) copyFileSync(`${paths.db}${suffix}`, `${crashed.db}${suffix}`);
  expect(statSync(`${crashed.db}-wal`).size).toBeGreaterThan(0);
  process.env["HOME"] = crashed.home;
  const r = await cli("backup", "--json");
  expect(r.code).toBe(0);
  expect(dump((JSON.parse(r.out) as { file: string }).file)).toEqual(dump(paths.db));
});

it("is not kept out by a write in progress, keeps that write out of nothing, and holds none of it", async () => {
  clock(10, 15, 0);
  seed();
  const before = dump(paths.db);
  const writer = new DatabaseSync(paths.db);
  try {
    writer.exec("BEGIN IMMEDIATE");
    writer.exec("INSERT INTO board_events(board, seq, thread_id, at_ms, type, json) VALUES (1, 5, NULL, 0, 'posted', '{}')");
    expect(await cli("backup")).toMatchObject({ code: 0, err: "" });
    writer.exec("COMMIT");
  } finally {
    writer.close();
  }
  expect(dump(join(dir, "daemon-20261225-101500.db"))).toEqual(before);
  expect(dump(paths.db)["board_events"]).toHaveLength(7);
});

it("a backup taken by another process while the store writes holds a prefix of the events with no gap, and never half a write", { timeout: 120_000 }, async () => {
  // As the daemon has it: WAL, and a write that meets a lock fails at once.
  const store = BoardStore.open(paths.db);
  stores.push(store);
  const board = store.createBoard({ cwd: home, project_root: home }).board;
  // Enough rows that the copy takes a while.
  const filler = "x".repeat(4000);
  store.appendBoard(
    board,
    Array.from({ length: 2500 }, () => post(filler)),
  );
  const seeded = store.board(board)!.head_seq;
  expect(seeded).toBe(2501);

  // Until one backup had a write commit after its snapshot began and before the copy got its name.
  let inside = false;
  for (let round = 0; round < 20 && !inside; round++) {
    const child = spawn(process.execPath, [CLI, "backup", "--json", "--keep", "1"], { env: { ...process.env, HOME: home }, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    const tmp = join(dir, `daemon-backup-${child.pid}.tmp`);
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    let code: number | null | undefined;
    child.once("close", (c) => (code = c));

    // Two events a write. A write that began and ended while the copy had its temporary name is noted.
    const during: number[] = [];
    while (code === undefined) {
      const had = existsSync(tmp);
      const envs = store.appendBoard(board, [post("a"), post("b")]); // throws when the backup keeps the writer out
      if (had && existsSync(tmp)) during.push(envs[1]!.seq);
      await new Promise((r) => setImmediate(r));
    }
    expect(code, err).toBe(0);

    const made = JSON.parse(out) as { file: string; events: number };
    const copy = new DatabaseSync(made.file, { readOnly: true });
    try {
      expect(copy.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
      const seqs = (copy.prepare("SELECT seq FROM board_events WHERE board = ? ORDER BY seq").all(board) as { seq: number }[]).map((r) => r.seq);
      const head = seqs.length;
      expect(seqs).toEqual(Array.from({ length: head }, (_, i) => i + 1));
      expect(head).toBeGreaterThanOrEqual(seeded);
      expect(head).toBeLessThanOrEqual(store.board(board)!.head_seq);
      expect((head - seeded) % 2).toBe(0);
      // The projections of the same transactions are in the copy with the events, and no others.
      expect(copy.prepare("SELECT head_seq FROM boards WHERE id = ?").get(board)).toEqual({ head_seq: head });
      expect(copy.prepare("SELECT count(*) AS n FROM posts WHERE board_id = ?").get(board)).toEqual({ n: head - 1 });
      expect(made.events).toBe(head);
      // Committed while the copy was not yet renamed, and not in the copy: it came after the snapshot.
      inside = during.some((seq) => seq > head);
    } finally {
      copy.close();
    }
  }
  expect(inside).toBe(true);
});

it("gives a second and a third backup of one second the names -2 and -3, and leaves the files that have the names alone", async () => {
  clock(10, 15, 0);
  seed().close();
  mkdirSync(dir);
  for (const name of ["daemon-20261225-101500.db", "daemon-20261225-101500-2.db"]) writeFileSync(join(dir, name), "taken");
  const third = join(dir, "daemon-20261225-101500-3.db");
  expect(await cli("backup")).toEqual({ code: 0, out: `wrote ${third}: ${kB(third)}, ${SEEDED}`, err: "" });
  for (const name of ["daemon-20261225-101500.db", "daemon-20261225-101500-2.db"]) expect(readFileSync(join(dir, name), "utf8")).toBe("taken");
  expect(readdirSync(dir).sort()).toEqual(["daemon-20261225-101500-2.db", "daemon-20261225-101500-3.db", "daemon-20261225-101500.db"]);
});

it("backups that run at once into one folder each get a name of their own, none fails, and a good backup is left", { timeout: 120_000 }, async () => {
  seed().close();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "daemon-20260101-000000.db"), "old");
  const run = (keep: number): Promise<{ code: number | null; out: string; err: string }> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, "backup", "--json", "--keep", String(keep)], { env: { ...process.env, HOME: home }, stdio: ["ignore", "pipe", "pipe"] });
      children.push(child);
      let out = "";
      let err = "";
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr.on("data", (d: Buffer) => (err += d.toString()));
      child.once("close", (code) => resolve({ code, out, err }));
    });
  const wrote = (runs: { out: string }[]): string[] => runs.map((r) => (JSON.parse(r.out) as { file: string }).file);

  // With room for all of them, nothing is removed: six runs leave six backups under six names.
  for (let round = 1; round <= 3; round++) {
    const runs = await Promise.all(Array.from({ length: 6 }, () => run(50)));
    for (const r of runs) expect(r.code, r.err).toBe(0);
    expect(new Set(wrote(runs)).size).toBe(6);
    for (const file of wrote(runs)) expect(existsSync(file), file).toBe(true);
    expect(readdirSync(dir).length).toBe(1 + 6 * round);
  }
  for (const name of readdirSync(dir).filter((n) => n !== "daemon-20260101-000000.db")) expect(await cli("backup", "verify", join(dir, name)), name).toMatchObject({ code: 0 });

  // With room for one, each removes what was there before it began. None fails because another
  // removed an old backup first, and the one that got its name last is left, whole.
  for (let round = 0; round < 3; round++) {
    const runs = await Promise.all(Array.from({ length: 6 }, () => run(1)));
    for (const r of runs) expect(r.code, r.err).toBe(0);
    const left = readdirSync(dir);
    expect(left.filter((name) => !wrote(runs).includes(join(dir, name)))).toEqual([]);
    expect(left.length).toBeGreaterThanOrEqual(1);
    for (const name of left) expect(await cli("backup", "verify", join(dir, name)), name).toMatchObject({ code: 0 });
  }
});

it("--out makes the folder, and --keep removes only the command's own older backups from it", async () => {
  clock(10, 15, 0);
  seed().close();
  const out = join(home, "elsewhere", "copies");
  expect((await cli("backup", "--out", out)).code).toBe(0);
  const first = join(out, "daemon-20261225-101500.db");
  expect([mode(out), mode(first)]).toEqual([0o700, 0o600]);
  expect(existsSync(dir)).toBe(false);

  const own = ["daemon-20260101-000000.db", "daemon-20260102-000000.db", "daemon-20260102-000000-2.db", "daemon-20260103-000000.db"];
  const strangers = ["daemon.db", "daemon-20260101-000000.db.bak", "daemon-20260101-000000-1.db", "daemon-2026-01-01.db", "xdaemon-20260101-000000.db", "notes.txt"];
  for (const name of [...own, ...strangers]) writeFileSync(join(out, name), "old");
  mkdirSync(join(out, "daemon-20250101-000000.db")); // a folder with a backup's name is no backup

  clock(10, 15, 1);
  const made = join(out, "daemon-20261225-101501.db");
  expect(await cli("backup", "--out", out, "--keep", "3")).toEqual({
    code: 0,
    out: [`wrote ${made}: ${kB(made)}, ${SEEDED}`, `removed ${join(out, "daemon-20260102-000000-2.db")}`, `removed ${join(out, "daemon-20260102-000000.db")}`, `removed ${join(out, "daemon-20260101-000000.db")}`].join("\n"),
    err: "",
  });
  expect(readdirSync(out).sort()).toEqual(["daemon-20250101-000000.db", "daemon-20260103-000000.db", "daemon-20261225-101500.db", "daemon-20261225-101501.db", ...strangers].sort());

  clock(10, 15, 2);
  const last = join(out, "daemon-20261225-101502.db");
  const r = await cli("backup", "--out", out, "--keep", "1", "--json");
  expect((JSON.parse(r.out) as { removed: string[] }).removed).toEqual([made, first, join(out, "daemon-20260103-000000.db")]);
  expect(readdirSync(out).sort()).toEqual(["daemon-20250101-000000.db", "daemon-20261225-101502.db", ...strangers].sort());
  for (const name of strangers) expect(readFileSync(join(out, name), "utf8")).toBe("old");
  expect(await cli("backup", "verify", last)).toMatchObject({ code: 0 });
});

it("keeps five by default: the backup it wrote, also when others have later names, and the four newest others", async () => {
  clock(10, 15, 0);
  seed().close();
  mkdirSync(dir);
  const others = ["daemon-20260101-000000.db", "daemon-20270101-000000.db", "daemon-20270102-000000.db", "daemon-20270103-000000.db", "daemon-20270104-000000.db", "daemon-20270105-000000.db"];
  for (const name of others) writeFileSync(join(dir, name), "old");
  const r = await cli("backup", "--json");
  expect((JSON.parse(r.out) as { removed: string[] }).removed).toEqual([join(dir, "daemon-20270101-000000.db"), join(dir, "daemon-20260101-000000.db")]);
  expect(readdirSync(dir).sort()).toEqual(["daemon-20261225-101500.db", "daemon-20270102-000000.db", "daemon-20270103-000000.db", "daemon-20270104-000000.db", "daemon-20270105-000000.db"]);
});

it("removes what an interrupted backup left, and leaves a running backup's file and every other file alone", async () => {
  clock(10, 15, 0);
  seed().close();
  mkdirSync(dir);
  const gone = 99_999_999; // above any pid Linux gives a process
  // This process's own name is of an earlier one with its pid; the runner's parent stands in for a backup still at work.
  const left = [`daemon-backup-${gone}.tmp`, `daemon-backup-${gone}.tmp-journal`, `daemon-backup-${process.pid}.tmp`];
  const kept = [`daemon-backup-${process.ppid}.tmp`, `daemon-backup-${gone}.tmp.txt`, "daemon-backup-x.tmp", "other.tmp"];
  for (const name of [...left, ...kept]) writeFileSync(join(dir, name), "half a copy");
  expect(await cli("backup")).toMatchObject({ code: 0, err: "" });
  expect(readdirSync(dir).sort()).toEqual(["daemon-20261225-101500.db", ...kept].sort());
});

it("a database that cannot be copied gives exit 1 and the reason, leaves no file and removes no older backup", async () => {
  seed().close();
  mkdirSync(dir);
  writeFileSync(join(dir, "daemon-20260101-000000.db"), "old");
  // Every page after the first, overwritten.
  const rest = statSync(paths.db).size - 4096;
  const fd = openSync(paths.db, "r+");
  writeSync(fd, Buffer.alloc(rest, 0xff), 0, rest, 4096);
  closeSync(fd);
  expect(await cli("backup", "--keep", "1")).toEqual({ code: 1, out: "", err: `daemon backup: cannot copy ${paths.db}: database disk image is malformed` });
  expect(readdirSync(dir)).toEqual(["daemon-20260101-000000.db"]);
  expect(await cli("backup", "verify", paths.db)).toEqual({ code: 1, out: "", err: `daemon backup verify: ${paths.db}: database disk image is malformed` });
});

it("a copy that fails its check is deleted, with exit 1 and the reason, and no older backup is removed", async () => {
  seed().close();
  mkdirSync(dir);
  writeFileSync(join(dir, "daemon-20260101-000000.db"), "old");
  // One changed byte in the key of the meta table's row, which its index holds too: the two no longer
  // agree. The pages are whole, so the copy takes both as they are, and only the check finds it.
  const data = readFileSync(paths.db);
  const places: number[] = [];
  for (let at = data.indexOf("schema"); at >= 0; at = data.indexOf("schema", at + 1)) places.push(at);
  expect(places).toHaveLength(2);
  const last = places[0]! + "schema".length - 1;
  data[last] = data[last]! ^ 1;
  writeFileSync(paths.db, data);

  const reason = "integrity_check: row 1 missing from index sqlite_autoindex_meta_1";
  expect(await cli("backup", "--keep", "1")).toEqual({ code: 1, out: "", err: `daemon backup: the copy of ${paths.db} failed its check and was deleted: ${reason}` });
  expect(readdirSync(dir)).toEqual(["daemon-20260101-000000.db"]);
  expect(await cli("backup", "verify", paths.db)).toEqual({ code: 1, out: "", err: `daemon backup verify: ${paths.db}: ${reason}` });
});

it("with no database it says so and makes no folder; a folder that cannot be made is an error with its reason", async () => {
  expect(await cli("backup")).toEqual({ code: 1, out: "", err: `daemon backup: no database at ${paths.db}: nothing to back up` });
  expect(existsSync(dir)).toBe(false);

  seed().close();
  writeFileSync(join(home, "a-file"), "");
  const r = await cli("backup", "--out", join(home, "a-file", "sub"));
  expect(r).toMatchObject({ code: 1, out: "" });
  expect(r.err).toMatch(/^daemon backup: ENOTDIR: not a directory, mkdir /);
});

it("list shows a folder's backups, newest first, with size and time, and nothing else", async () => {
  expect(await cli("backup", "list")).toEqual({ code: 0, out: `no backups in ${dir}`, err: "" });
  expect(await cli("backup", "list", "--json")).toEqual({ code: 0, out: "[]", err: "" });

  const out = join(home, "copies");
  mkdirSync(out);
  const sized: [string, number][] = [
    ["daemon-20261225-101500-10.db", 3_400_000_000],
    ["daemon-20261225-101500-2.db", 2_500_000],
    ["daemon-20261225-101500.db", 1500],
    ["daemon-20261224-235959.db", 1],
  ];
  // Sparse: a size, and no bytes on the disk.
  for (const [name, bytes] of [...sized].reverse()) {
    writeFileSync(join(out, name), "");
    truncateSync(join(out, name), bytes);
  }
  for (const name of ["notes.txt", "daemon.db", "daemon-backup-1.tmp"]) writeFileSync(join(out, name), "not a backup");
  const times = ["2026-12-25 10:15:00", "2026-12-25 10:15:00", "2026-12-25 10:15:00", "2026-12-24 23:59:59"];
  expect((await cli("backup", "list", "--out", out)).out.split("\n")).toEqual([
    `${join(out, "daemon-20261225-101500-10.db")}  3.4 GB  ${times[0]}`,
    `${join(out, "daemon-20261225-101500-2.db")}  2.5 MB  ${times[1]}`,
    `${join(out, "daemon-20261225-101500.db")}  2 kB  ${times[2]}`,
    `${join(out, "daemon-20261224-235959.db")}  1 kB  ${times[3]}`,
  ]);
  const r = await cli("backup", "list", "--json", "--out", out);
  expect({ ...r, out: JSON.parse(r.out) as unknown }).toEqual({ code: 0, err: "", out: sized.map(([name, bytes], i) => ({ file: join(out, name), bytes, time: times[i] })) });
});

it("verify exits 1 with the reason for a file that is missing, is no database, or is not the daemon's", async () => {
  const missing = join(home, "none.db");
  expect(await cli("backup", "verify", missing)).toEqual({ code: 1, out: "", err: `daemon backup verify: ${missing}: no such file` });

  const text = join(home, "text.db");
  writeFileSync(text, "these are words, and no database\n".repeat(200));
  expect(await cli("backup", "verify", text)).toEqual({ code: 1, out: "", err: `daemon backup verify: ${text}: file is not a database` });

  const other = join(home, "other.db");
  const db = new DatabaseSync(other);
  db.exec("CREATE TABLE t(n)");
  db.close();
  expect(await cli("backup", "verify", other)).toEqual({ code: 1, out: "", err: `daemon backup verify: ${other}: not a daemon database (no such table: boards)` });
});

it.each([
  [["backup", "--keep", "0"], "--keep must be a whole number, 1 or more, not 0"],
  [["backup", "--keep", "two"], "--keep must be a whole number, 1 or more, not two"],
  [["backup", "--keep=1.5"], "--keep must be a whole number, 1 or more, not 1.5"],
  [["backup", "--keep"], "--keep needs a value"],
  [["backup", "--keep", "-1"], "--keep needs a value"],
  [["backup", "--out"], "--out needs a value"],
  [["backup", "--bogus"], "unknown flag --bogus"],
  [["backup", "restore"], "unknown backup command restore"],
  [["backup", "--json", "list"], "unexpected argument list"],
  [["backup", "list", "extra"], "unexpected argument extra"],
  [["backup", "list", "--keep", "2"], "unknown flag --keep"],
  [["backup", "verify"], "backup verify needs a backup's file"],
  [["backup", "verify", "a.db", "b.db"], "unexpected argument b.db"],
  [["backup", "verify", "--json", "a.db"], "unknown flag --json"],
])("refuses %j as usage: %s", async (argv, message) => {
  seed().close();
  expect(await cli(...argv)).toEqual({ code: 2, out: "", err: `daemon: ${message}\nrun "daemon --help" for usage` });
  expect(existsSync(dir)).toBe(false);
});

it("--help lists the backup commands", async () => {
  const { out } = await cli("--help");
  for (const line of ["daemon backup [--out <dir>] [--keep <n>] [--json]", "daemon backup list [--out <dir>] [--json]", "daemon backup verify <file>"]) expect(out).toContain(line);
});
