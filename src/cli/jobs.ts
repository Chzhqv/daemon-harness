/**
 * The job commands of the CLI: the human lists a board's jobs, reads a job's log and stops a job.
 * Each returns its exit code and prints only through `Output`. Exit codes: 0 fine, 1 refused or
 * failed, 2 usage or the daemon cannot be reached.
 */
import type { StatePaths } from "../paths.js";
import type { BoardId } from "../proto/board.js";
import type { JobViewWire } from "../proto/rpc.js";
import { withDaemon, type Output } from "./commands.js";

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

function oneLine(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** How a job stands: running for how long, or how it ended. */
export function jobState(j: JobViewWire, now = Date.now()): string {
  if (j.end === null) return `running ${seconds(Math.max(0, now - j.started_ms))}`;
  const after = j.end.ms === null ? "" : ` after ${seconds(j.end.ms)}`;
  switch (j.end.ended) {
    case "exited":
      return `exited ${j.end.exit_code ?? "?"}${after}`;
    case "signalled":
      return `killed by ${j.end.signal ?? "a signal"}${after}`;
    case "stopped":
      return `stopped by @${j.end.stopped_by ?? "?"}${after}${j.end.reason !== null ? ` (${j.end.reason})` : ""}`;
    case "timed_out":
      return `stopped at its time limit${after}`;
    default:
      return "ended while the daemon was not running";
  }
}

/** `daemon job list`: one line a job, oldest first. */
export async function jobList(paths: StatePaths, opts: { board: BoardId; all: boolean; json: boolean }, output: Output): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    const { jobs } = await client.call("job.list", { board: opts.board, all: opts.all });
    if (opts.json) {
      for (const j of jobs) output.out(JSON.stringify(j));
      return 0;
    }
    if (jobs.length === 0) output.out(opts.all ? "no jobs" : "no running jobs");
    for (const j of jobs) output.out(`j${j.id}  ${jobState(j)}  @${j.owner}  pid ${j.pid}  in ${j.cwd}: ${oneLine(j.command)}`);
    return 0;
  });
}

/** `daemon job read`: the tail of a job's log on stdout; a note on stderr when earlier output was left out. */
export async function jobRead(paths: StatePaths, opts: { board: BoardId; job: number; lines?: number }, output: Output): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    const r = await client.call("job.read", { board: opts.board, job: opts.job, ...(opts.lines !== undefined ? { lines: opts.lines } : {}) });
    if (r.text !== "") output.out(r.text.endsWith("\n") ? r.text.slice(0, -1) : r.text);
    if (r.cut) output.err(`(earlier output left out${r.log !== null ? `; the whole log is ${r.log}` : ""})`);
    return 0;
  });
}

/** `daemon job stop`: stops a job as the human, and says how it ended. */
export async function jobStop(paths: StatePaths, opts: { board: BoardId; job: number; reason?: string }, output: Output): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    const r = await client.call("job.stop", { board: opts.board, job: opts.job, ...(opts.reason !== undefined ? { reason: opts.reason } : {}) });
    output.out(r.already ? `j${r.job.id} had already ended: ${jobState(r.job)}` : `j${r.job.id} ${jobState(r.job)}`);
    return 0;
  });
}
