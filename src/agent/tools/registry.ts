/**
 * The four native tools of M1 (SPEC section 10): their schemas for the model and one entry point that
 * runs a call by name. `runTool` never rejects; every failure is a result the model can read.
 */
import { FOREGROUND_WAIT_MS, OUTPUT_BYTES } from "../../jobs/jobs.js";
import { END_LINES } from "../../jobs/log.js";
import type { ToolSchema } from "../provider.js";
import { ToolError } from "./common.js";
import { editTool, readTool, writeTool } from "./fs-tools.js";
import { shellTool, type ShellContext } from "./shell.js";

export interface ToolOutcome {
  text: string;
  isError: boolean;
}

function object(properties: Record<string, unknown>, required: string[]): Record<string, unknown> {
  const schema: Record<string, unknown> = { type: "object", properties };
  if (required.length > 0) schema["required"] = required;
  schema["additionalProperties"] = false;
  return schema;
}

function prop(description: string, type: string): Record<string, unknown> {
  return { type, description };
}

const READ_DOC =
  "Read a UTF-8 text file. `offset` is the 1-based first line and `limit` the number of lines. A binary file fails with EBINARY. Returns the text; a window past the end of the file says so. A result over 10k tokens (40,000 bytes) keeps its first and last 20,000 bytes, after a first line saying how many bytes were left out; read the file again with offset/limit to see the rest.";
const WRITE_DOC =
  "Write a UTF-8 text file atomically, creating parent directories. Replaces the whole file. Returns the number of bytes written.";
const EDIT_DOC =
  "Replace text in a UTF-8 file. `oldString` must occur exactly once unless `replaceAll` is true; a missing or ambiguous match writes nothing, and so does an `oldString` identical to `newString` (reported as no change). Returns the number of replacements.";
/**
 * What running a command does, said once for both drivers: the daemon driver's `shell` and a Claude
 * Code member's `Bash` are the same job with the same result. They differ in two things, and each
 * text names only what its own tool has: how a job is stopped (`job_stop`, or `TaskStop` with the job
 * id), and how the same command is started again while it runs (`fresh`, which Bash has not).
 */
export function shellDoc(dialect: "daemon" | "claude"): string {
  const stop = dialect === "claude" ? "call TaskStop with the job id" : "use job_stop";
  return (
    "Run a shell command with bash -o pipefail -c, as a job of the daemon, and wait for it. " +
    (dialect === "claude" ? "It is a process of the daemon, not of Claude Code. Every command starts in your working directory: a `cd` holds for that one command only. " : "") +
    "The result starts with `exit N, <time>, cwd <folder>`; the output follows, stdout and stderr together in the order they were written. " +
    "Anything but exit 0 is a failed call: a non-zero exit, a command that could not run (126/127), a signal, a stop, a timeout. A pipeline fails when any command in it fails, so `cmd | tail` reports the failure of `cmd`. " +
    `A wait is cut after ${FOREGROUND_WAIT_MS / 1000} s: the command then goes on in the background as job \`j<n>\`, and the result says that the daemon moved it, gives the job id and names the file its output is written to. ` +
    (dialect === "claude" ? "With `run_in_background` the command is started as a job and the call returns its line at once, without waiting. " : "") +
    `When a job ends in the background you are sent a message of its own: its exit code, time, folder, last ${END_LINES} lines and that file. The message starts a run if you are in none, so do not poll a job. To wait for one inside a run use job_wait; to stop one, ${stop}. ` +
    (dialect === "claude"
      ? "The same command in the same folder, while that job runs in the background, is not started a second time: the call joins the job and waits for it again, and its result says which job it joined, who started it, how long it has run, and that the output is that run's. To run the command anew, stop the job, when you may, and run it again. "
      : "The same command in the same folder, while that job runs in the background, joins it and waits for it again, and the result says which job it joined, who started it and how long it has run; it is not started a second time unless `fresh` is true. ") +
    "A command whose own call still waits for it is never joined. " +
    `Output over ${OUTPUT_BYTES} bytes keeps its first and last halves, with a line between them that counts what was left out and names the file holding all of it; filter the output in the command (head, tail, grep) rather than printing it all.`
  );
}

/** The time limit of a command, the same argument under both drivers. */
export const SHELL_TIMEOUT_DOC =
  "A time limit in ms: the command and everything it started are stopped when it has run this long, in the background too. Without it, a command that moved to the background has no time limit.";

export const TOOL_SCHEMAS: ToolSchema[] = [
  {
    name: "read",
    description: READ_DOC,
    parameters: object(
      {
        path: prop("File path, relative to the thread cwd or absolute. A leading ~/ is the home directory.", "string"),
        offset: prop("First line to return, 1-based.", "integer"),
        limit: prop("Maximum number of lines to return.", "integer"),
      },
      ["path"],
    ),
  },
  {
    name: "write",
    description: WRITE_DOC,
    parameters: object(
      {
        path: prop("File path, relative to the thread cwd or absolute. Parent directories are created.", "string"),
        content: prop("The complete new file contents. The write is atomic and replaces the whole file.", "string"),
      },
      ["path", "content"],
    ),
  },
  {
    name: "edit",
    description: EDIT_DOC,
    parameters: object(
      {
        path: prop("File path, relative to the thread cwd or absolute.", "string"),
        oldString: prop("Exact text to find. It must occur exactly once unless replaceAll is true.", "string"),
        newString: prop("Replacement text.", "string"),
        replaceAll: prop("Replace every occurrence instead of requiring exactly one. Default false.", "boolean"),
      },
      ["path", "oldString", "newString"],
    ),
  },
  {
    name: "shell",
    description: shellDoc("daemon"),
    parameters: object(
      {
        command: prop("Command line run with bash -o pipefail -c in the thread environment.", "string"),
        cwd: prop("The folder to run this command in, relative to the thread cwd or absolute. Use it instead of `cd`.", "string"),
        timeout: prop(SHELL_TIMEOUT_DOC, "integer"),
        fresh: prop("Start the command even when the same command is already running in the same folder. Default false: join the running one.", "boolean"),
      },
      ["command"],
    ),
  },
];

/** Runs one tool call. Never rejects: an unknown tool, a ToolError or any other throw is an error outcome. */
export async function runTool(ctx: ShellContext, name: string, args: unknown): Promise<ToolOutcome> {
  try {
    switch (name) {
      case "read":
        return { text: await readTool(ctx, args), isError: false };
      case "write":
        return { text: await writeTool(ctx, args), isError: false };
      case "edit":
        return { text: await editTool(ctx, args), isError: false };
      case "shell":
        return await shellTool(ctx, args);
      default:
        return { text: `ENOTOOL: unknown tool ${JSON.stringify(name)}`, isError: true };
    }
  } catch (err) {
    if (err instanceof ToolError) return { text: `${err.code}: ${err.message}`, isError: true };
    return { text: `EINTERNAL: ${err instanceof Error ? err.message : String(err)}`, isError: true };
  }
}
