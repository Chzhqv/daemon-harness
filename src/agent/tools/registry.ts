/**
 * The four native tools of M1 (SPEC section 10): their schemas for the model and one entry point that
 * runs a call by name. `runTool` never rejects; every failure is a result the model can read.
 */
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
const SHELL_DOC =
  "Run a shell command with /bin/sh -c and wait for it. Returns `exit N` followed by the raw stdout and stderr sections. A non-zero exit is a result, not a failure; only a command that could not run (126/127), a signal, a kill or a timeout is a failed call. `timeoutMs` kills the command when it runs that long, and a kill reports `timedOut: true`. A pipeline's exit is its last command's, so `cmd | tail` reports 0 when `cmd` failed. A result over 10k tokens (40,000 bytes) keeps its first and last 20,000 bytes, after a first line saying how many bytes were left out; filter the output in the command (head, tail, grep) rather than printing it all.";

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
    description: SHELL_DOC,
    parameters: object(
      {
        command: prop("Command line run with /bin/sh -c in the thread environment.", "string"),
        workdir: prop("Working directory for this command only, relative to the thread cwd.", "string"),
        timeoutMs: prop("Kill the whole process group after this many milliseconds. Default 120000.", "integer"),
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
