/**
 * The process table, read the same way on Linux and macOS, and stopping a whole process tree.
 *
 * - Linux reads /proc/<pid>/stat. Anywhere else (macOS) one `ps -A` call gives the same fields;
 *   Node has no binding for the system's own process calls, and `ps` needs no native code.
 * - A process is named by its pid and its start time: a pid is reused, the pair is not. Nothing is
 *   ever signalled by pid alone unless its start time was just checked.
 * - A run can also be found by a tag in its environment (RUN_TAG_VAR), which every process it starts
 *   inherits: one that left its tree (`setsid nohup ... &`) before anyone saw it is still found.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";

export interface ProcessInfo {
  pid: number;
  ppid: number;
  pgid: number;
  /** Opaque: equal for one process, different for a later process with the same pid. */
  start: string;
  zombie: boolean;
}

/** A process seen below a tree's root, remembered so it is still known after it leaves the tree. */
export interface TreeMember {
  pid: number;
  pgid: number;
  start: string;
}

export type TableSource = "proc" | "ps";

export const DEFAULT_SOURCE: TableSource = process.platform === "linux" ? "proc" : "ps";

const POLL_MS = 50;
/** While something signalled is still there by a direct look, the whole table is read at every fifth poll. */
const TABLE_EVERY = 5;

/** The environment variable that tags every process a run starts. */
export const RUN_TAG_VAR = "DAEMON_RUN_TAG";

/** The fields of /proc/<pid>/stat after "(comm)"; comm may hold spaces and ")", so split after the last ")". */
function statFields(stat: string): string[] | null {
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  return stat.slice(close + 1).trim().split(/\s+/);
}

function procEntry(pid: number): ProcessInfo | null {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "latin1");
  } catch {
    return null;
  }
  const f = statFields(stat);
  // f[0] is field 3 (state), so ppid is f[1], pgrp f[2] and starttime (field 22) f[19].
  if (f === null || f[19] === undefined || !/^\d+$/.test(f[19])) return null;
  return { pid, ppid: Number(f[1]), pgid: Number(f[2]), start: f[19], zombie: f[0] === "Z" || f[0] === "X" };
}

function procTable(): ProcessInfo[] {
  const out: ProcessInfo[] = [];
  let names: string[];
  try {
    names = readdirSync("/proc");
  } catch {
    return out;
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const e = procEntry(Number(name));
    if (e !== null) out.push(e);
  }
  return out;
}

/**
 * Parses `ps -o pid=,ppid=,pgid=,stat=,lstart=` output (C locale). lstart ("Mon Dec  7 11:21:47 2026")
 * holds spaces, so it comes last and is the rest of the line; the start is kept as epoch seconds, so
 * it fits a record's file name like a /proc start time does.
 */
export function parsePs(text: string): ProcessInfo[] {
  const out: ProcessInfo[] = [];
  for (const line of text.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 5) continue;
    const [pid, ppid, pgid, stat] = parts;
    if (!/^\d+$/.test(pid ?? "") || !/^\d+$/.test(ppid ?? "") || !/^\d+$/.test(pgid ?? "")) continue;
    const at = Date.parse(parts.slice(4).join(" "));
    if (!Number.isFinite(at)) continue;
    out.push({ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), start: String(Math.round(at / 1000)), zombie: (stat ?? "").startsWith("Z") });
  }
  return out;
}

function ps(args: string[]): string | null {
  try {
    return execFileSync("ps", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
      env: { ...process.env, LC_ALL: "C" }, // English month and day names, which Date.parse reads
    });
  } catch {
    return null; // `ps -p` exits 1 when there is no such process
  }
}

/** Every process on the machine; empty when the table cannot be read. */
/** How many times this process has read the whole table: what a stop costs is counted in these. */
let tablesRead = 0;
export function tableReads(): number {
  return tablesRead;
}

export function processTable(source: TableSource = DEFAULT_SOURCE): ProcessInfo[] {
  tablesRead += 1;
  if (source === "proc") return procTable();
  const text = ps(["-A", "-o", "pid=,ppid=,pgid=,stat=,lstart="]);
  return text === null ? [] : parsePs(text);
}

/** The start time of `pid`; null when it is gone or a zombie. */
export function processStartTime(pid: number, source: TableSource = DEFAULT_SOURCE): string | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (source === "proc") {
    const e = procEntry(pid);
    return e === null || e.zombie ? null : e.start;
  }
  const text = ps(["-o", "pid=,ppid=,pgid=,stat=,lstart=", "-p", String(pid)]);
  const e = text === null ? undefined : parsePs(text)[0];
  return e === undefined || e.zombie ? null : e.start;
}

/** The pids in `ps ... -o pid=,command=` output (with the environment) that carry `needle`. */
export function parsePsEnv(text: string, needle: string): number[] {
  const out: number[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s/.exec(line);
    if (m === null) continue;
    // Whole words only: `X=ab` must not match `X=abc`.
    if (` ${line.slice(m[0].length)} `.includes(` ${needle} `)) out.push(Number(m[1]));
  }
  return out;
}

/**
 * Where the kernel's pid counter stands: the pid it gave out last, how many processes and threads
 * it has ever created, and how many exist. Linux gives pids out in rising order, passes over the
 * ones in use, and starts again low when it reaches pid_max, so two marks tell which pids can
 * have been given out between them.
 *
 * Checked against the source of Linux 6.12 (`alloc_pid` in kernel/pid.c, `copy_process` in
 * kernel/fork.c, fs/proc/loadavg.c and fs/proc/stat.c): a pid comes from a cyclic allocation
 * between 300 (RESERVED_PIDS) and pid_max; the last field of /proc/loadavg is that allocation's
 * cursor less one, and the number after the slash is the count of tasks; the `processes` line of
 * /proc/stat is counted at the very end of a fork that succeeded.
 */
export interface PidMark {
  pid: number;
  forks: number;
  tasks: number;
}

/** The lowest pid the kernel gives out again after it has gone round (RESERVED_PIDS in the kernel). */
const FIRST_REUSED_PID = 300;
/**
 * A task keeps at most three pid numbers in use: its own, its group's and its session's, whose
 * leaders may be gone. (The kernel frees a number when no task has it in any of those roles:
 * `__change_pid` in kernel/pid.c.)
 */
const PIDS_PER_TASK = 3;

/** Reads the mark; null where the kernel does not tell (anything but Linux). */
export function pidMark(): PidMark | null {
  try {
    // "0.20 0.18 0.12 1/480 11206": running/existing tasks, then the pid given out last.
    const load = readFileSync("/proc/loadavg", "latin1").trim().split(/\s+/);
    const pid = Number(load[4]);
    const tasks = Number(load[3]?.split("/")[1]);
    const forks = /^processes (\d+)$/m.exec(readFileSync("/proc/stat", "latin1"));
    if (!Number.isSafeInteger(pid) || pid < 1 || !Number.isSafeInteger(tasks) || tasks < 1 || forks === null) return null;
    return { pid, forks: Number(forks[1]), tasks };
  } catch {
    return null;
  }
}

/**
 * Says which pids can have been given out since `since`, or null when any pid can have been: the
 * counter cannot be read, or it may have gone all the way round.
 *
 * A round is pid_max - 300 steps of the counter, and each step is either a process created or a
 * pid in use that was passed over. So the counter cannot be back at the mark while the processes
 * created since, plus every pid that was in use at the mark, are fewer than a round.
 *
 * This trusts the kernel's count of processes created. Two things move the counter without it: a
 * privileged write to `ns_last_pid` (a checkpoint restore does one), and a fork that fails after
 * its pid was taken (at a cgroup's process limit, or because its parent was being killed). A
 * caller that cannot rule a whole round of those out (a search long after the mark) must search
 * every pid. One thing is outside the range whatever the count says: a process that a privileged
 * program gave a pid of its choice (`clone3` with `set_tid`, which needs CAP_CHECKPOINT_RESTORE
 * over the pid namespace). Nothing a member runs as the user can do that.
 *
 * Call it after listing the pids, so that every pid listed was given out before this reads the counter.
 */
function givenOutSince(since: PidMark): ((pid: number) => boolean) | null {
  const now = pidMark();
  if (now === null) return null;
  let max: number;
  try {
    max = Number(readFileSync("/proc/sys/kernel/pid_max", "latin1").trim());
  } catch {
    return null;
  }
  const created = now.forks - since.forks;
  if (!Number.isSafeInteger(max) || created < 0 || created + PIDS_PER_TASK * since.tasks >= max - FIRST_REUSED_PID) return null;
  // Less than a whole round: either the counter only rose, or it wrapped once and is below the mark.
  return now.pid >= since.pid ? (pid) => pid > since.pid && pid <= now.pid : (pid) => pid > since.pid || pid <= now.pid;
}

/** How many searches for a tag read every process's environment, and how many only the new pids'. */
const scans = { every: 0, fresh: 0 };
export function tagScans(): { every: number; fresh: number } {
  return { ...scans };
}

/**
 * The live processes whose environment carries the tag (only the user's own are readable).
 * `since`, a mark taken before the tagged run was started, narrows the search to the pids that
 * can have been given out after it: a job's end then reads a handful of environments, not every
 * process's.
 */
export function taggedProcesses(tag: string, source: TableSource = DEFAULT_SOURCE, table?: ProcessInfo[], since?: PidMark | null): TreeMember[] {
  const needle = `${RUN_TAG_VAR}=${tag}`;
  if (source === "proc" && table === undefined) {
    // No table at hand: read each environment, and the state of the few that carry the tag. This
    // is what a job's end costs, so it must not read every process's state as a table does.
    const out: TreeMember[] = [];
    let names: string[];
    try {
      names = readdirSync("/proc");
    } catch {
      return out;
    }
    const candidate = since === undefined || since === null ? null : givenOutSince(since);
    if (candidate === null) scans.every += 1;
    else scans.fresh += 1;
    for (const name of names) {
      if (!/^\d+$/.test(name)) continue;
      if (candidate !== null && !candidate(Number(name))) continue;
      try {
        if (!readFileSync(`/proc/${name}/environ`, "latin1").split("\0").includes(needle)) continue;
      } catch {
        continue; // gone, or not ours
      }
      const e = procEntry(Number(name));
      if (e !== null && !e.zombie) out.push({ pid: e.pid, pgid: e.pgid, start: e.start });
    }
    return out;
  }
  scans.every += 1;
  table ??= processTable(source);
  const byPid = new Map(table.filter((p) => !p.zombie).map((p) => [p.pid, p]));
  let pids: number[];
  if (source === "proc") {
    pids = [];
    for (const p of byPid.keys()) {
      try {
        if (readFileSync(`/proc/${p}/environ`, "latin1").split("\0").includes(needle)) pids.push(p);
      } catch {
        // gone, or not ours
      }
    }
  } else {
    // BSD ps (macOS) shows the environment with -E; procps ps (Linux) with `e`.
    const text = ps(process.platform === "darwin" ? ["-A", "-E", "-ww", "-o", "pid=,command="] : ["-A", "e", "-ww", "-o", "pid=,command="]);
    pids = text === null ? [] : parsePsEnv(text, needle);
  }
  const out: TreeMember[] = [];
  for (const pid of pids) {
    const p = byPid.get(pid);
    if (p !== undefined) out.push({ pid, pgid: p.pgid, start: p.start });
  }
  return out;
}

/** The live processes below `root` (children, grandchildren, ...), however they were grouped. */
export function descendants(root: number, table: ProcessInfo[] = processTable()): TreeMember[] {
  const children = new Map<number, ProcessInfo[]>();
  for (const p of table) {
    if (p.zombie || p.pid === p.ppid) continue;
    const list = children.get(p.ppid);
    if (list === undefined) children.set(p.ppid, [p]);
    else list.push(p);
  }
  const out: TreeMember[] = [];
  const seen = new Set([root]);
  const queue = [root];
  while (queue.length > 0) {
    const parent = queue.pop() as number;
    for (const c of children.get(parent) ?? []) {
      if (seen.has(c.pid)) continue;
      seen.add(c.pid);
      out.push({ pid: c.pid, pgid: c.pgid, start: c.start });
      queue.push(c.pid);
    }
  }
  return out;
}

/** Whether the kernel lists a process's children (Linux, built with CONFIG_PROC_CHILDREN). */
const CHILD_LISTS = process.platform === "linux" && existsSync(`/proc/${process.pid}/task/${process.pid}/children`);

/** The pids of `pid`'s children, from the kernel's own list: each thread's `children` file. */
function childPids(pid: number): number[] {
  const out: number[] = [];
  let tids: string[];
  try {
    tids = readdirSync(`/proc/${pid}/task`);
  } catch {
    return out; // gone
  }
  for (const tid of tids) {
    try {
      for (const word of readFileSync(`/proc/${pid}/task/${tid}/children`, "latin1").split(" ")) {
        if (/^\d+$/.test(word)) out.push(Number(word));
      }
    } catch {
      // that thread has ended
    }
  }
  return out;
}

/**
 * The live processes below `root`, like `descendants`, but read from the tree itself where the
 * kernel lists children: the cost follows the size of the tree, not of the machine. A whole table
 * takes about 10 ms on a desktop with 450 processes, too much for a look every tenth of a second.
 */
export function treeBelow(root: number, source: TableSource = DEFAULT_SOURCE): TreeMember[] {
  if (source !== "proc" || !CHILD_LISTS) return descendants(root, processTable(source));
  const out: TreeMember[] = [];
  const seen = new Set([root]);
  const queue = [root];
  while (queue.length > 0) {
    const parent = queue.pop() as number;
    for (const pid of childPids(parent)) {
      if (seen.has(pid)) continue;
      seen.add(pid);
      const e = procEntry(pid);
      if (e === null || e.zombie) continue; // a zombie has no children left: they were handed on
      out.push({ pid, pgid: e.pgid, start: e.start });
      queue.push(pid);
    }
  }
  return out;
}

/**
 * Whether process group `pgid` has a member, zombies included. One system call, no table. A group
 * that has none is gone for good: its id is free for an unrelated group, so a caller that has seen
 * this say false must never signal that group again.
 */
export function groupExists(pgid: number): boolean {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"; // it is there, and not ours to signal
  }
}

function send(target: number, signal: NodeJS.Signals): void {
  try {
    process.kill(target, signal);
  } catch {
    // ESRCH: already gone. EPERM: not ours to stop.
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** How long `stopTree` waits, after SIGKILL, for what it killed to be gone. */
export const GONE_WAIT_MS = 2000;

export interface StopResult {
  /** Something was found and signalled. */
  signalled: boolean;
  /** SIGKILL was needed: something outlasted the grace. */
  forced: boolean;
  /** The pids still running when the wait after SIGKILL ran out (a process this user may not signal, for one). */
  remained: number[];
}

/**
 * The one stop sequence, for a job, a Claude Code run and the start-up sweep. It stops `root`'s
 * process group and everything below `root`, plus the `known` processes that still run with their
 * recorded start time (ones that left the tree since) and those tagged with `tag`. SIGTERM first,
 * SIGKILL for whatever is left after `graceMs`. Read the tree while `root` is alive: once it has
 * exited, its children belong to someone else and only `known` still names them. `root` may be a
 * leader that has exited: its group is then signalled only if it still has a live member.
 *
 * It resolves only when what it signalled is gone (a zombie counts as gone: it runs nothing), so a
 * caller may say "nothing is left" the moment it has the answer. The kernel takes a moment to act on
 * a SIGKILL; that wait is bounded by `goneWaitMs`, and `remained` names what outlasted it.
 */
export async function stopTree(
  root: number | undefined,
  known: Iterable<TreeMember>,
  graceMs: number,
  source: TableSource = DEFAULT_SOURCE,
  tag?: string,
  goneWaitMs: number = GONE_WAIT_MS,
): Promise<StopResult> {
  let table = processTable(source);
  if (tag !== undefined) known = [...known, ...taggedProcesses(tag, source, table)];
  const own = table.find((p) => p.pid === process.pid)?.pgid ?? process.pid;
  const safe = (n: number): boolean => Number.isSafeInteger(n) && n > 1 && n !== process.pid && n !== own;

  const live = (t: ProcessInfo[]): Map<number, ProcessInfo> => new Map(t.filter((p) => !p.zombie).map((p) => [p.pid, p]));
  let byPid = live(table);
  const pids = new Map<number, string>(); // pid -> start
  const groups = new Set<number>();
  if (root !== undefined && safe(root)) {
    groups.add(root);
    for (const d of descendants(root, table)) {
      pids.set(d.pid, d.start);
      groups.add(d.pgid);
    }
  }
  for (const k of known) {
    const now = byPid.get(k.pid);
    if (now === undefined || now.start !== k.start) continue; // gone, or a reused pid
    pids.set(k.pid, k.start);
    if (now.pgid === k.pid) groups.add(k.pid); // its own group: safe to signal as a whole
  }
  for (const p of [...pids.keys()]) if (!safe(p)) pids.delete(p);
  /**
   * A group is signalled only while the table read last shows a live member in it. One seen empty
   * is dropped for good: its id may be an unrelated group's by the next signal.
   */
  const dropEmptyGroups = (): void => {
    const peopled = new Set<number>();
    for (const p of byPid.values()) peopled.add(p.pgid);
    for (const g of [...groups]) if (!safe(g) || !peopled.has(g)) groups.delete(g);
  };
  dropEmptyGroups();
  if (groups.size === 0 && pids.size === 0) return { signalled: false, forced: false, remained: [] };

  /** What is still running of what was signalled, in the table read last. */
  const left = (): number[] => {
    const out: number[] = [];
    for (const p of byPid.values()) if (groups.has(p.pgid) || pids.get(p.pid) === p.start) out.push(p.pid);
    return out;
  };
  const look = (): number[] => {
    table = processTable(source);
    byPid = live(table);
    return left();
  };

  /**
   * A direct look, without a table: false when no signalled group has a member and no signalled
   * process still runs, which is certain. True may be a zombie nobody has reaped yet, which only
   * a table tells from a live process. Reading a whole table at every poll costs about 12 ms of
   * this thread each time, so the table is read only now and then, and when a decision needs it.
   *
   * A group found without a member is dropped at that moment, for good: every group is asked at
   * every look, so none that was once empty is still in the set when the next signal is sent.
   */
  const direct = source === "proc";
  const somethingThere = (): boolean => {
    let there = false;
    for (const g of [...groups]) {
      if (groupExists(g)) there = true;
      else groups.delete(g);
    }
    if (there) return true;
    for (const [pid, start] of pids) if (processStartTime(pid, source) === start) return true;
    return false;
  };

  for (const g of groups) send(-g, "SIGTERM");
  for (const p of pids.keys()) send(p, "SIGTERM");
  // The grace and the wait after SIGKILL are on the monotonic clock: a change of the wall clock
  // neither cuts the grace short nor makes it longer.
  const deadline = performance.now() + graceMs;
  for (let poll = 1; ; poll += 1) {
    const last = performance.now() >= deadline;
    if (direct && !somethingThere()) return { signalled: true, forced: false, remained: [] };
    // The table: at every poll where there is no direct look, else at every fifth and at the end.
    if ((!direct || last || poll % TABLE_EVERY === 0) && look().length === 0) return { signalled: true, forced: false, remained: [] };
    if (last) break;
    await sleep(Math.max(1, Math.min(POLL_MS, deadline - performance.now())));
  }
  dropEmptyGroups();
  for (const g of groups) send(-g, "SIGKILL");
  for (const [pid, start] of pids) if (byPid.get(pid)?.start === start) send(pid, "SIGKILL");
  // A SIGKILL cannot be refused by the process, but it is not dead the moment kill() returns.
  const end = performance.now() + goneWaitMs;
  for (let pause = 1; ; pause = Math.min(pause * 2, POLL_MS)) {
    const last = performance.now() >= end;
    if (direct && !somethingThere()) return { signalled: true, forced: true, remained: [] };
    if (!direct || last || pause >= POLL_MS) {
      const remained = look();
      if (remained.length === 0 || last) return { signalled: true, forced: true, remained };
    }
    await sleep(Math.max(1, Math.min(pause, end - performance.now())));
  }
}

/**
 * A process-group record: the leader's pid on line 1, then `tag <tag>` when the run has one, then
 * `job <scope> <n>` when it is a job's, then `pid start` for each process seen below it.
 */
export function recordText(leader: number, members: Iterable<TreeMember>, tag?: string, job?: { scope: string; id: number }): string {
  let text = `${leader}\n`;
  if (tag !== undefined) text += `tag ${tag}\n`;
  if (job !== undefined) text += `job ${job.scope} ${job.id}\n`;
  for (const m of members) text += `${m.pid} ${m.start}\n`;
  return text;
}

/** The job a record belongs to, if it is a job's: its scope (a board, `b3`) and its number. */
export function recordJob(text: string): { scope: string; id: number } | undefined {
  const m = /^job (\S+) (\d+)$/m.exec(text);
  return m === null ? undefined : { scope: m[1] as string, id: Number(m[2]) };
}

/** The tag line of a record, if any. */
export function recordTag(text: string): string | undefined {
  const m = /^tag ([0-9a-f]+)$/m.exec(text);
  return m?.[1];
}

/** The `pid start` lines of a record (line 1, the leader, and the tag line are skipped). */
export function parseRecord(text: string): { pid: number; start: string }[] {
  const out: { pid: number; start: string }[] = [];
  for (const line of text.split("\n").slice(1)) {
    const at = line.indexOf(" ");
    if (at <= 0) continue;
    const pid = Number(line.slice(0, at));
    const start = line.slice(at + 1).trim();
    if (Number.isSafeInteger(pid) && pid > 1 && start !== "") out.push({ pid, start });
  }
  return out;
}
