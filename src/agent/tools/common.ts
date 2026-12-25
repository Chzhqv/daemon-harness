import { resolve } from "node:path";

export class ToolError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "ToolError";
  }
}

export interface ToolContext {
  cwd: string; // the thread's working directory
  home: string; // for a leading ~/
  signal: AbortSignal; // aborted when the run stops
}

/** Resolves a tool path: absolute stays, "~" and "~/x" use home, anything else is relative to cwd. */
export function resolvePath(ctx: ToolContext, path: string): string {
  if (path === "~") return resolve(ctx.home);
  if (path.startsWith("~/")) return resolve(ctx.home, path.slice(2));
  return resolve(ctx.cwd, path);
}

/**
 * Resolves a path for the file tools, refusing the daemon's own files: its config (which holds API
 * keys), its owner token, its database, the database's backups in the state folder (`daemon
 * backup` without `--out`; each is a whole copy of it) and the per-run tool configs. A member's
 * `shell` is not checked: this stops the file tools only.
 */
export function memberPath(ctx: ToolContext, path: string): string {
  const file = resolvePath(ctx, path);
  const config = resolve(ctx.home, ".daemon");
  const state = resolve(ctx.home, ".local", "state", "daemon-harness");
  const own =
    file === config ||
    file.startsWith(`${config}/`) ||
    file === `${state}/token` ||
    file.startsWith(`${state}/daemon.db`) ||
    file === `${state}/backups` ||
    file.startsWith(`${state}/backups/`);
  if (own) throw new ToolError("EPERM", "the daemon's own files (its config, token and database) are not a member's to read or change");
  return file;
}

export const RESULT_CAP_BYTES = 40_000;
const KEEP_EACH_END_BYTES = 20_000;

/** Caps a tool result: short text is returned as is; longer text keeps its first and last 20,000 bytes. */
export function capResult(text: string): string {
  const total = Buffer.byteLength(text, "utf8");
  if (total <= RESULT_CAP_BYTES) return text;
  const head = takeHead(text, KEEP_EACH_END_BYTES);
  const tail = takeTail(text, KEEP_EACH_END_BYTES);
  const omitted = total - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8");
  return `[${omitted} bytes left out of this result]\n${head}${tail}`;
}

/** The longest whole-code-point prefix of text within n UTF-8 bytes. */
function takeHead(text: string, n: number): string {
  let used = 0;
  let end = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, "utf8");
    if (used + size > n) break;
    used += size;
    end += ch.length;
  }
  return text.slice(0, end);
}

/** The longest whole-code-point suffix of text within n UTF-8 bytes. */
function takeTail(text: string, n: number): string {
  let used = 0;
  let i = text.length;
  while (i > 0) {
    let start = i - 1;
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff && start > 0) {
      const high = text.charCodeAt(start - 1);
      if (high >= 0xd800 && high <= 0xdbff) start--;
    }
    const size = Buffer.byteLength(text.slice(start, i), "utf8");
    if (used + size > n) break;
    used += size;
    i = start;
  }
  return text.slice(i);
}
