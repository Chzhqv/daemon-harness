/**
 * The `shell` tool of the daemon driver and the `Bash` of a Claude Code member. A command is a job
 * of the daemon's job engine (`src/jobs/jobs.ts`), which starts it, records it, limits it and stops
 * it. This file turns a call's arguments into a job and the job's end into the text the model
 * reads: the same text for both, whatever the arguments were called.
 */
import { z } from "zod";
import { JobError, OUTPUT_BYTES, type Job, type JobEnded, type JobScope } from "../../jobs/jobs.js";
import { logIfThere } from "../../jobs/log.js";
import type { JobEnd } from "../../proto/board.js";
import { capResult, resolvePath, ToolError, type ToolContext } from "./common.js";

export { processStartTime } from "./processes.js";

export interface ShellContext extends ToolContext {
  /** The job engine, and whose jobs this context's commands are. */
  jobs: JobScope;
  /** Added to the daemon's environment for shell commands (e.g. DAEMON_URL and DAEMON_TOKEN). */
  env?: Readonly<Record<string, string>>;
  /** The whole environment `env` is added to, in place of the daemon's own. */
  baseEnv?: Readonly<Record<string, string>>;
  /** Recorded as the reason when `signal` stops a command that is still waited for. Default: its run was stopped. */
  stoppedWhy?: string;
  /** Fires when the caller went away without its run being stopped (a closed connection): the command goes on as a job. */
  gone?: AbortSignal;
  /**
   * How this member is told to wait for, stop and start again a job: the daemon driver has
   * `job_stop` and `fresh`; a Claude Code member has `TaskStop` and no `fresh`. Default "daemon".
   */
  dialect?: "daemon" | "claude";
  /** Whether this member may stop a job of `owner`. Unset: it is told how, and that only some may. */
  mayStop?: (owner: string) => boolean;
}

export interface ShellOutcome {
  text: string;
  isError: boolean;
}

/** A time limit is `timeout`, in ms, in every tool. */
const ArgsSchema = z.strictObject({
  command: z.string(),
  cwd: z.string().optional(),
  timeout: z.number().int().positive().optional(),
  fresh: z.boolean().optional(),
});

/**
 * What Claude Code's own Bash takes, and no more: its schema is closed, so a call with another
 * argument never reaches the daemon. `description` and `dangerouslyDisableSandbox` say nothing to
 * the daemon and are dropped.
 */
const BashArgsSchema = z.strictObject({
  command: z.string(),
  timeout: z.number().int().positive().optional(),
  run_in_background: z.boolean().optional(),
  description: z.string().optional(),
  dangerouslyDisableSandbox: z.boolean().optional(),
});

/** The arguments of a Claude Code member's Bash that mean something here. */
export const BASH_ARGUMENTS: readonly string[] = ["command", "timeout", "run_in_background"];

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

/** Every result starts with this line: the exit code (or why there is none), the time and the folder. */
export function firstLine(exit: string, ms: number | null, cwd: string): string {
  return `exit ${exit}, ${ms === null ? "time not known" : seconds(ms)}, cwd ${cwd}\n`;
}

/** What stands after `exit` for each way a job can end. */
export function exitText(e: { ended: JobEnd; exitCode: number | null; signal: string | null; stoppedBy: string | null; reason: string | null }): string {
  switch (e.ended) {
    case "exited":
      return String(e.exitCode);
    case "signalled":
      return `none (killed by ${e.signal ?? "a signal"})`;
    case "timed_out":
      return `none (timed out: ${e.reason ?? "it ran past its time limit"})`;
    case "stopped":
      return `none (stopped by @${e.stoppedBy ?? "system"}: ${e.reason ?? "no reason given"})`;
    case "lost":
      return `none (${e.reason ?? "how it ended is not known"})`;
    default:
      return "none (how it ended is not known)";
  }
}

/** How a member waits for and stops job `id`, in the words of its own tools. */
export function jobHowTo(id: number, dialect: "daemon" | "claude" = "daemon"): { wait: string; stop: string } {
  return {
    wait: `job_wait {jobs: ["j${id}"]}`,
    stop: dialect === "claude" ? `TaskStop {task_id: "j${id}"}` : `job_stop {job: "j${id}"}`,
  };
}

interface ShellCall {
  command: string;
  cwd: string;
  timeoutMs?: number;
  fresh?: boolean;
  /** Start it and return at once, without waiting. */
  background?: boolean;
}

/** The daemon driver's `shell` tool. */
export async function shellTool(ctx: ShellContext, args: unknown): Promise<ShellOutcome> {
  const parsed = ArgsSchema.safeParse(args);
  if (!parsed.success) throw new ToolError("EARGS", parsed.error.message);
  const { command, timeout, fresh } = parsed.data;
  const cwd = parsed.data.cwd === undefined ? ctx.cwd : resolvePath(ctx, parsed.data.cwd);
  return runShell(ctx, { command, cwd, ...(timeout !== undefined ? { timeoutMs: timeout } : {}), ...(fresh !== undefined ? { fresh } : {}) });
}

/** A Claude Code member's `Bash`, with Bash's own arguments: the same job, the same result. */
export async function bashTool(ctx: ShellContext, args: unknown): Promise<ShellOutcome> {
  const parsed = BashArgsSchema.safeParse(args);
  if (!parsed.success) throw new ToolError("EARGS", parsed.error.message);
  const { command, timeout, run_in_background: background } = parsed.data;
  return runShell(ctx, { command, cwd: ctx.cwd, ...(timeout !== undefined ? { timeoutMs: timeout } : {}), ...(background === true ? { background: true } : {}) });
}

async function runShell(ctx: ShellContext, call: ShellCall): Promise<ShellOutcome> {
  if (ctx.signal.aborted) throw new ToolError("EABORTED", "the run was stopped before the command started");
  const { engine, scope, book, owner } = ctx.jobs;
  const dialect = ctx.dialect ?? "daemon";

  let started: { job: Job; joined: boolean };
  try {
    started = engine.start({
      scope,
      book,
      owner,
      command: call.command,
      cwd: call.cwd,
      foreground: call.background !== true,
      ...(ctx.env !== undefined ? { env: ctx.env } : {}),
      ...(ctx.baseEnv !== undefined ? { baseEnv: ctx.baseEnv } : {}),
      ...(call.timeoutMs !== undefined ? { timeoutMs: call.timeoutMs } : {}),
      ...(call.fresh !== undefined ? { fresh: call.fresh } : {}),
    });
  } catch (err) {
    if (err instanceof JobError) throw new ToolError(err.code, err.message);
    throw err;
  }
  const { job, joined } = started;
  const how = jobHowTo(job.id, dialect);
  const note = joined ? joinedNote(ctx, job, how) : "";
  const limit = job.timeoutMs === null ? "it has no time limit" : `it is stopped when it has run ${job.timeoutMs} ms`;
  // What a member does about a job that runs on: nothing (its end comes as a message), wait, or stop it.
  const log = logIfThere(job.logPath);
  const then = `${log !== null ? `Its output is written to ${log}. ` : ""}When it ends you are sent a message, which starts a run if you are in none: so do not poll it. To wait for it inside this run: ${how.wait}. To stop it: ${how.stop}.`;
  const running = (ms: number, where: string, withLimit = true): ShellOutcome => {
    const so = job.excerpt(OUTPUT_BYTES).text;
    return { text: capResult(firstLine("none (still running)", ms, job.cwd) + note + `[${where}${withLimit ? `, and ${limit}` : ""}. ${then}]\n` + (so.length > 0 ? so : "(no output yet)")), isError: false };
  };

  // A background start is answered at once, with the job's line: nobody waits for it, a call that joined neither.
  if (call.background === true) {
    return running(Date.now() - job.spawnedMs, joined ? `job j${job.id} is still running in the background` : `job j${job.id} was started in the background: it is running`);
  }

  // Only the call that started a job moves it to the background or, when its run stops, stops it.
  const result = await job.wait({
    member: owner,
    starter: !joined,
    stop: ctx.signal,
    ...(ctx.gone !== undefined ? { gone: ctx.gone } : {}),
    ...(ctx.stoppedWhy !== undefined ? { stopReason: ctx.stoppedWhy } : {}),
  });
  if (result.state === "ended") return renderEnd(job, result.end, note);
  const moved = `the daemon moved this command to the background as job j${job.id} after waiting ${seconds(result.ms)}`;
  // A wait can be over while the job is already ending: its time limit ran out, or someone stopped
  // it, a moment before. Then only its end is still to come, and the member is sent it.
  const ending = job.exited ? "the command itself has exited, and what it left running is being stopped" : job.stopping ? "it is being stopped" : null;
  if (ending !== null) return running(result.ms, `${result.moved !== null ? moved : `job j${job.id} is in the background`}: ${ending}`, false);
  return running(result.ms, result.moved !== null ? `${moved}: it is still running` : `job j${job.id} is still running in the background`);
}

/**
 * What a call is told when it joined a job: whose run this is and for how long it has run, that the
 * output is that run's and not a new one's, and how to get a new run.
 */
function joinedNote(ctx: ShellContext, job: Job, how: { wait: string; stop: string }): string {
  const who = job.owner === ctx.jobs.owner ? "you" : `@${job.owner}`;
  const age = seconds(Date.now() - job.spawnedMs);
  const head = `[joined job j${job.id}: ${who} started this same command in this folder ${age} before this call, and it is still that run. What follows is that run's output and result, not a new run's.`;
  if ((ctx.dialect ?? "daemon") === "daemon") return `${head} To start it again instead, pass fresh: true; to stop that run, ${how.stop}.]\n`;
  const may = ctx.mayStop?.(job.owner);
  const again =
    may === false
      ? `You may not stop it (it is @${job.owner}'s): to have it run anew, ask @${job.owner}, or wait for this run to end and run the command again.`
      : `To run it anew, stop that run with ${how.stop}${may === undefined ? " (its starter, a member that started its starter, or the human may)" : ""} and run the command again.`;
  return `${head} ${again}]\n`;
}

function renderEnd(job: Job, end: JobEnded, note: string): ShellOutcome {
  const left = end.remained.length > 0 ? `[pid ${end.remained.join(", ")} of this command could not be stopped and may still be running]\n` : "";
  const out = end.output.text;
  const text = firstLine(exitText(end), end.ms, job.cwd) + note + left + (out.length > 0 ? out : "(no output)");
  // Status comes from the exit code: anything but a plain exit 0 is a failed call.
  return { text: capResult(text), isError: !(end.ended === "exited" && end.exitCode === 0) };
}
