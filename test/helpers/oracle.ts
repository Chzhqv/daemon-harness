/**
 * Finds what a test left running without using the code under test: no run tag, no process tree.
 *
 * A process cannot leave the cgroup it was born in by clearing its environment, changing directory,
 * calling setsid or forking twice. So a stray is a process in this cgroup, born after `since`, that
 * has been orphaned (its chain of new processes hangs from init or `systemd`). A process something
 * else is still parenting, such as a command the same terminal started meanwhile, is not one.
 *
 * Not seen: work handed to another service (dockerd, a tmux server that already ran,
 * `systemd-run`), a process that moved itself to another cgroup, and anything without cgroup v2.
 * Linux only. Reading never signals anything.
 */
import { readFileSync, readdirSync } from "node:fs";

export interface Proc {
  pid: number;
  ppid: number;
  /** Clock ticks since boot, from /proc/<pid>/stat. */
  start: number;
  comm: string;
  cmd: string;
}

function read(path: string): string | null {
  try {
    return readFileSync(path, "latin1");
  } catch {
    return null; // gone, or not ours
  }
}

export function proc(pid: number): Proc | null {
  const stat = read(`/proc/${pid}/stat`);
  if (stat === null) return null;
  const open = stat.indexOf("(");
  const close = stat.lastIndexOf(")");
  const f = stat.slice(close + 2).split(" ");
  if (f[0] === "Z" || f[0] === "X") return null;
  const cmd = (read(`/proc/${pid}/cmdline`) ?? "").split("\0").join(" ").trim();
  return { pid, ppid: Number(f[1]), start: Number(f[19]), comm: stat.slice(open + 1, close), cmd };
}

export function allProcesses(): Proc[] {
  let names: string[];
  try {
    names = readdirSync("/proc");
  } catch {
    return [];
  }
  return names.filter((n) => /^\d+$/.test(n)).flatMap((n) => proc(Number(n)) ?? []);
}

/** The cgroup v2 path of `pid`; null where there is none. */
export function cgroupOf(pid: number | "self"): string | null {
  const m = /^0::(.*)$/m.exec(read(`/proc/${pid}/cgroup`) ?? "");
  return m?.[1] ?? null;
}

/** Orphaned processes of this cgroup born at or after `since` (a `Proc.start`). */
export function strays(since: number): Proc[] {
  const own = cgroupOf("self");
  if (own === null) return [];
  const all = allProcesses();
  const byPid = new Map(all.map((p) => [p.pid, p]));
  const orphaned = (p: Proc): boolean => {
    let top = p;
    for (;;) {
      const parent = byPid.get(top.ppid);
      if (top.ppid <= 1 || parent === undefined || parent.comm === "systemd") return true;
      if (parent.start < since) return false;
      top = parent;
    }
  };
  return all.filter((p) => p.pid !== process.pid && p.start >= since && cgroupOf(p.pid) === own && orphaned(p));
}

/** Processes whose command line holds `marker`, wherever they are. */
export function withMarker(marker: string): Proc[] {
  return allProcesses().filter((p) => p.pid !== process.pid && p.cmd.includes(marker));
}

/** SIGKILLs `p` only if that pid is still the same process. */
export function killVerified(p: Proc): void {
  if (proc(p.pid)?.start !== p.start) return;
  try {
    process.kill(p.pid, "SIGKILL");
  } catch {
    // already gone
  }
}
