/**
 * The `shell` tool of the daemon driver. A command is a job of the daemon's job engine
 * (`src/jobs/jobs.ts`), which starts it, records it, limits it and stops it. This file turns the
 * tool's arguments into a job and the job's end into the text the model reads.
 */
import { z } from "zod";
import { JobError, OUTPUT_BYTES, type Job, type JobEnded, type JobScope } from "../../jobs/jobs.js";
import { capResult, resolvePath, ToolError, type ToolContext } from "./common.js";

export { processStartTime } from "./processes.js";

export interface ShellContext extends ToolContext {
  /** The job engine, and whose jobs this context's commands are. */
  jobs: JobScope;
  /** Added to the daemon's environment for shell commands (e.g. DAEMON_URL and DAEMON_TOKEN). */
  env?: Readonly<Record<string, string>>;
  /** Recorded as the reason when `signal` stops a command that is still waited for. Default: its run was stopped. */
  stoppedWhy?: string;
}

export interface ShellOutcome {
  text: string;
  isError: boolean;
}

const ArgsSchema = z.strictObject({
  command: z.string(),
  cwd: z.string().optional(),
  /** A time limit in ms: the one word and unit of every tool's time limit. */
  timeout: z.number().int().positive().optional(),
  fresh: z.boolean().optional(),
});

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

/** Every result starts with this line: the exit code (or why there is none), the time and the folder. */
function firstLine(exit: string, ms: number, cwd: string): string {
  return `exit ${exit}, ${seconds(ms)}, cwd ${cwd}\n`;
}

export async function shellTool(ctx: ShellContext, args: unknown): Promise<ShellOutcome> {
  const parsed = ArgsSchema.safeParse(args);
  if (!parsed.success) throw new ToolError("EARGS", parsed.error.message);
  if (ctx.signal.aborted) throw new ToolError("EABORTED", "the run was stopped before the command started");
  const { command, timeout, fresh } = parsed.data;
  const cwd = parsed.data.cwd === undefined ? ctx.cwd : resolvePath(ctx, parsed.data.cwd);
  const { engine, scope, book, owner } = ctx.jobs;

  let started: { job: Job; joined: boolean };
  try {
    started = engine.start({
      scope,
      book,
      owner,
      command,
      cwd,
      foreground: true,
      ...(ctx.env !== undefined ? { env: ctx.env } : {}),
      ...(timeout !== undefined ? { timeoutMs: timeout } : {}),
      ...(fresh !== undefined ? { fresh } : {}),
    });
  } catch (err) {
    if (err instanceof JobError) throw new ToolError(err.code, err.message);
    throw err;
  }
  const { job, joined } = started;
  const joinedAfterMs = Date.now() - job.spawnedMs;
  const note = joined
    ? `[joined job j${job.id}: the same command was already running here, started ${seconds(joinedAfterMs)} before this call, and this is its result; pass fresh: true to start it again instead]\n`
    : "";

  // Only the call that started a job moves it to the background or, when its run stops, stops it.
  const result = await job.wait({
    member: owner,
    starter: !joined,
    stop: ctx.signal,
    ...(ctx.stoppedWhy !== undefined ? { stopReason: ctx.stoppedWhy } : {}),
  });
  if (result.state === "ended") return renderEnd(job, result.end, note);

  const limit = job.timeoutMs === null ? "it has no time limit" : `it is stopped when it has run ${job.timeoutMs} ms`;
  const where =
    result.moved !== null
      ? `the daemon moved this command to the background as job j${job.id} after waiting ${seconds(result.ms)}: it is still running, and ${limit}`
      : `job j${job.id} is still running in the background, and ${limit}`;
  const so = job.excerpt(OUTPUT_BYTES).text;
  const text =
    firstLine("none (still running)", result.ms, job.cwd) +
    note +
    `[${where}. Its output is written to ${job.logPath}. The same command in the same folder joins it and waits for it again; it is not started a second time.]\n` +
    (so.length > 0 ? so : "(no output yet)");
  return { text: capResult(text), isError: false };
}

function renderEnd(job: Job, end: JobEnded, note: string): ShellOutcome {
  let exit: string;
  switch (end.ended) {
    case "exited":
      exit = String(end.exitCode);
      break;
    case "signalled":
      exit = `none (killed by ${end.signal ?? "a signal"})`;
      break;
    case "timed_out":
      exit = `none (timed out: ${end.reason ?? "it ran past its time limit"})`;
      break;
    case "stopped":
      exit = `none (stopped by @${end.stoppedBy ?? "system"}: ${end.reason ?? "no reason given"})`;
      break;
    default:
      exit = "none (how it ended is not known)";
  }
  const left = end.remained.length > 0 ? `[pid ${end.remained.join(", ")} of this command could not be stopped and may still be running]\n` : "";
  const out = end.output.text;
  const text = firstLine(exit, end.ms, job.cwd) + note + left + (out.length > 0 ? out : "(no output)");
  // Status comes from the exit code: anything but a plain exit 0 is a failed call.
  return { text: capResult(text), isError: !(end.ended === "exited" && end.exitCode === 0) };
}
