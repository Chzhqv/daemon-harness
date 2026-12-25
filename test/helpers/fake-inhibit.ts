/**
 * A `systemd-inhibit` for tests: a shell script that takes no lock. It appends its pid and its
 * arguments to a file, then runs the command it was given after its options, so the pipe and `cat`
 * behave as with the real program. No test runs the real one.
 */
import { chmodSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** What the real program is started with. */
export const INHIBIT_ARGV = ["--what=sleep:idle", "--who=Daemon Harness", "--why=agents are working", "--mode=block", "cat"];

/** Replaces itself with the command, so the recorded pid is `cat`'s. */
export const RUN_EXEC = 'exec "$@"';
/** Runs the command as its child and waits for it, as the real program does: two processes in one group. */
export const RUN_CHILD = '"$@"\nexit $?';

/**
 * Writes the script as `<dir>/systemd-inhibit` and returns its path. `run` is what it does after it
 * has recorded its start and dropped its options, with the command in `"$@"`.
 */
export function fakeInhibit(dir: string, calls: string, run: string = RUN_EXEC): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "systemd-inhibit");
  writeFileSync(
    file,
    `#!/bin/sh\n{ echo "pid $$"; printf '%s\\n' "$@"; } >> '${calls}'\nwhile [ $# -gt 0 ]; do case "$1" in --*) shift ;; *) break ;; esac; done\n${run}\n`,
  );
  chmodSync(file, 0o755);
  return file;
}

/** Every start the script recorded, in order: its pid and its arguments, one per element. */
export function inhibitStarts(calls: string): { pid: number; args: string[] }[] {
  let text: string;
  try {
    text = readFileSync(calls, "utf8");
  } catch {
    return [];
  }
  const out: { pid: number; args: string[] }[] = [];
  for (const line of text.split("\n").slice(0, -1)) {
    if (line.startsWith("pid ")) out.push({ pid: Number(line.slice(4)), args: [] });
    else out.at(-1)?.args.push(line);
  }
  return out;
}

/** The command names of the live processes of a process group, zombies left out. Reads /proc: Linux only. */
export function groupOf(pgid: number): string[] {
  const out: string[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "latin1");
      const close = stat.lastIndexOf(")");
      const f = stat.slice(close + 2).split(" ");
      if (f[0] !== "Z" && f[0] !== "X" && Number(f[2]) === pgid) out.push(stat.slice(stat.indexOf("(") + 1, close));
    } catch {
      // gone
    }
  }
  return out.sort();
}
