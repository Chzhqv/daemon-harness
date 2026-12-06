import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { ToolError, capResult, resolvePath, type ToolContext } from "./common.js";

const BINARY_PROBE_BYTES = 8192;

const readArgs = z.object({
  path: z.string().min(1),
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).optional(),
});

const writeArgs = z.object({
  path: z.string().min(1),
  content: z.string(),
});

const editArgs = z.object({
  path: z.string().min(1),
  oldString: z.string().min(1),
  newString: z.string(),
  replaceAll: z.boolean().optional(),
});

function parseArgs<S extends z.ZodType>(schema: S, args: unknown): z.output<S> {
  const parsed = schema.safeParse(args);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "args"}: ${issue.message}`)
      .join("; ");
    throw new ToolError("EARGS", `invalid arguments: ${detail}`);
  }
  return parsed.data;
}

function ensureNotAborted(ctx: ToolContext): void {
  if (ctx.signal.aborted) throw new ToolError("EABORTED", "the run was aborted");
}

/** Converts a Node system error into a ToolError carrying its errno-style code. */
function toToolError(err: unknown): unknown {
  if (err instanceof ToolError) return err;
  if (err instanceof Error && typeof (err as NodeJS.ErrnoException).code === "string") {
    const code = (err as NodeJS.ErrnoException).code as string;
    // Node's messages already start with the code ("ENOENT: no such file ..."); drop it so runTool does not repeat it.
    const prefix = `${code}: `;
    const message = err.message.startsWith(prefix) ? err.message.slice(prefix.length) : err.message;
    return new ToolError(code, message);
  }
  return err;
}

export async function readTool(ctx: ToolContext, args: unknown): Promise<string> {
  ensureNotAborted(ctx);
  const a = parseArgs(readArgs, args);
  if (a.offset === 0) {
    throw new ToolError("EARGS", "offset is 1-based; use 1 for the first line");
  }
  const file = resolvePath(ctx, a.path);

  let data: Buffer;
  try {
    data = await readFile(file);
  } catch (err) {
    throw toToolError(err);
  }
  if (data.subarray(0, BINARY_PROBE_BYTES).includes(0)) {
    throw new ToolError("EBINARY", `${a.path} looks binary (NUL byte in the first 8 KiB)`);
  }

  const text = data.toString("utf8");
  if (text === "") return "";
  // Each element keeps its own line terminator, so the joined window is byte-exact.
  const lines = text.split(/(?<=\n)/);
  const offset = a.offset ?? 1;
  if (offset > lines.length) {
    return capResult(
      `(offset ${offset} is past the end of the file, which has ${lines.length} lines)`,
    );
  }
  const end = a.limit === undefined ? lines.length : offset - 1 + a.limit;
  return capResult(lines.slice(offset - 1, end).join(""));
}

export async function writeTool(ctx: ToolContext, args: unknown): Promise<string> {
  ensureNotAborted(ctx);
  const a = parseArgs(writeArgs, args);
  const file = resolvePath(ctx, a.path);
  await atomicWrite(file, a.content);
  return `wrote ${Buffer.byteLength(a.content, "utf8")} bytes`;
}

export async function editTool(ctx: ToolContext, args: unknown): Promise<string> {
  ensureNotAborted(ctx);
  const a = parseArgs(editArgs, args);
  if (a.oldString === a.newString) {
    throw new ToolError("ENOCHANGE", "oldString and newString are equal; nothing to change");
  }
  const file = resolvePath(ctx, a.path);

  let original: string;
  try {
    original = await readFile(file, "utf8");
  } catch (err) {
    throw toToolError(err);
  }

  const count = original.split(a.oldString).length - 1;
  if (count === 0) throw new ToolError("ENOMATCH", "oldString was not found in the file");
  if (count > 1 && a.replaceAll !== true) {
    throw new ToolError(
      "EAMBIGUOUS",
      `oldString matches ${count} times; set replaceAll or make oldString unique`,
    );
  }

  // Splice by index so that newString is inserted literally ("$&" and "$1" are not special).
  const updated =
    a.replaceAll === true
      ? original.split(a.oldString).join(a.newString)
      : splice(original, original.indexOf(a.oldString), a.oldString.length, a.newString);

  await atomicWrite(file, updated);
  const replacements = a.replaceAll === true ? count : 1;
  return replacements === 1 ? "1 replacement" : `${replacements} replacements`;
}

function splice(text: string, start: number, length: number, insert: string): string {
  return text.slice(0, start) + insert + text.slice(start + length);
}

/** Writes via a temp file in the same directory, fsync and rename; keeps an existing file's mode. */
async function atomicWrite(file: string, content: string): Promise<void> {
  const dir = dirname(file);
  const temp = join(dir, `.${basename(file)}.${randomUUID()}.tmp`);
  try {
    await mkdir(dir, { recursive: true });
    let mode: number | undefined;
    try {
      mode = (await stat(file)).mode & 0o7777;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const handle = await open(temp, "wx", mode ?? 0o666);
    try {
      await handle.writeFile(content, "utf8");
      if (mode !== undefined) await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, file);
  } catch (err) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw toToolError(err);
  }
}
