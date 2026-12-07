import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { capResult, resolvePath, ToolError, type ToolContext } from "./common.js";

export interface ShellContext extends ToolContext {
  processGroupsDir: string;
  /** Added to the daemon's environment for shell commands (e.g. DAEMON_URL and DAEMON_TOKEN). */
  env?: Readonly<Record<string, string>>;
}

export interface ShellOutcome {
  text: string;
  isError: boolean;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const KILL_GRACE_MS = 2000;
const CLOSE_WAIT_MS = 200;
const KEEP_BYTES = 40_000;

const ArgsSchema = z.object({
  command: z.string(),
  workdir: z.string().optional(),
  timeoutMs: z.number().int().positive().optional(),
});

/**
 * Field 22 (starttime) of /proc/<pid>/stat, as a string. Null when the process is gone or a zombie.
 * Field 2 is "(comm)" and comm may hold spaces and ")", so the fields after it start after the last ")".
 */
export function processStartTime(pid: number): string | null {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "latin1");
  } catch {
    return null;
  }
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  // After ")" come fields 3, 4, ...: the state is fields[0], so field 22 is fields[19].
  const fields = stat.slice(close + 1).trim().split(/\s+/);
  if (fields[0] === "Z" || fields[0] === "X") return null;
  const start = fields[19];
  return start !== undefined && /^\d+$/.test(start) ? start : null;
}

/** The first and last KEEP_BYTES of a stream; the middle is counted and dropped. */
class Capture {
  private head: Buffer[] = [];
  private headLen = 0;
  private tail: Buffer = Buffer.alloc(0);
  dropped = 0;

  push(chunk: Buffer): void {
    let rest = chunk;
    if (this.headLen < KEEP_BYTES) {
      const take = Math.min(KEEP_BYTES - this.headLen, rest.length);
      this.head.push(Buffer.from(rest.subarray(0, take)));
      this.headLen += take;
      rest = rest.subarray(take);
    }
    if (rest.length === 0) return;
    const joined = this.tail.length === 0 ? rest : Buffer.concat([this.tail, rest]);
    if (joined.length > KEEP_BYTES) {
      this.dropped += joined.length - KEEP_BYTES;
      this.tail = Buffer.from(joined.subarray(joined.length - KEEP_BYTES));
    } else {
      this.tail = Buffer.from(joined);
    }
  }

  text(label: string): string {
    const head = Buffer.concat(this.head);
    if (this.dropped === 0) return Buffer.concat([head, this.tail]).toString("utf8");
    const headCut = trimIncompleteEnd(head);
    const tailCut = trimIncompleteStart(this.tail);
    const dropped = this.dropped + (head.length - headCut.length) + (this.tail.length - tailCut.length);
    return `${headCut.toString("utf8")}\n[... ${dropped} bytes of ${label} dropped ...]\n${tailCut.toString("utf8")}`;
  }
}

/** Drops a trailing partial UTF-8 sequence. */
function trimIncompleteEnd(buf: Buffer): Buffer {
  for (let back = 1; back <= Math.min(3, buf.length); back++) {
    const byte = buf[buf.length - back];
    if (byte === undefined) break;
    if ((byte & 0xc0) === 0x80) continue; // continuation byte, keep looking for the lead
    const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return need > back ? buf.subarray(0, buf.length - back) : buf;
  }
  return buf;
}

/** Drops leading continuation bytes left by cutting in the middle of a character. */
function trimIncompleteStart(buf: Buffer): Buffer {
  let i = 0;
  while (i < buf.length && i < 3 && ((buf[i] ?? 0) & 0xc0) === 0x80) i++;
  return buf.subarray(i);
}

function killGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    // ESRCH: nothing left in the group. Anything else cannot be helped here.
  }
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function shellTool(ctx: ShellContext, args: unknown): Promise<ShellOutcome> {
  const parsed = ArgsSchema.safeParse(args);
  if (!parsed.success) throw new ToolError("EARGS", parsed.error.message);
  if (ctx.signal.aborted) throw new ToolError("EABORTED", "the run was stopped before the command started");
  const { command, workdir, timeoutMs = DEFAULT_TIMEOUT_MS } = parsed.data;
  const cwd = workdir === undefined ? ctx.cwd : resolvePath(ctx, workdir);

  return new Promise<ShellOutcome>((resolveOutcome, rejectOutcome) => {
    let child: ChildProcess;
    try {
      child = spawn("/bin/sh", ["-c", command], {
        cwd,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: ctx.env === undefined ? process.env : { ...process.env, ...ctx.env },
      });
    } catch (err) {
      rejectOutcome(new ToolError("ESPAWN", `cannot start the command: ${errMessage(err)}`));
      return;
    }

    let settled = false;
    const pid = child.pid;
    if (pid === undefined) {
      // Node reports a spawn failure (a missing cwd, for one) as an 'error' event.
      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        rejectOutcome(new ToolError("ESPAWN", `cannot start the command: ${errMessage(err)}`));
      });
      return;
    }
    child.on("error", () => {}); // later errors (a failed kill) are not fatal

    const stdout = new Capture();
    const stderr = new Capture();
    child.stdout?.on("data", (c: Buffer) => stdout.push(c));
    child.stderr?.on("data", (c: Buffer) => stderr.push(c));

    let recordPath: string | null = null;
    let exitCode: number | null = null;
    let exited = false;
    let timedOut = false;
    let aborted = false;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let closeTimer: NodeJS.Timeout | undefined;

    function onAbort(): void {
      if (settled || exited) return;
      aborted = true;
      stop();
    }

    const cleanup = (): void => {
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
      clearTimeout(closeTimer);
      ctx.signal.removeEventListener("abort", onAbort);
      if (recordPath !== null) {
        try {
          unlinkSync(recordPath);
        } catch {
          // already gone
        }
        recordPath = null;
      }
    };

    const finish = (): void => {
      if (settled) return;
      settled = true;
      killGroup(pid, "SIGKILL"); // nothing a tool call started outlives it
      cleanup();
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolveOutcome(render(exitCode, timedOut, aborted, timeoutMs, stdout, stderr));
    };

    function stop(): void {
      killGroup(pid as number, "SIGTERM");
      killTimer ??= setTimeout(() => killGroup(pid as number, "SIGKILL"), KILL_GRACE_MS);
    }

    try {
      const start = processStartTime(pid);
      if (start !== null) {
        mkdirSync(ctx.processGroupsDir, { recursive: true, mode: 0o700 });
        const path = join(ctx.processGroupsDir, `${pid}-${start}`);
        recordPath = path;
        writeFileSync(path, `${pid}\n`);
      }
    } catch (err) {
      killGroup(pid, "SIGKILL");
      settled = true;
      cleanup();
      child.stdout?.destroy();
      child.stderr?.destroy();
      rejectOutcome(new ToolError("ERECORD", `cannot write the process-group record: ${errMessage(err)}`));
      return;
    }

    child.on("exit", (code) => {
      exited = true;
      exitCode = code;
      clearTimeout(timeoutTimer);
      // A background child may hold the pipes open, so 'close' may never come.
      closeTimer = setTimeout(finish, CLOSE_WAIT_MS);
    });
    child.on("close", finish);

    timeoutTimer = setTimeout(() => {
      if (settled || exited) return;
      timedOut = true;
      stop();
    }, timeoutMs);

    if (ctx.signal.aborted) onAbort();
    else ctx.signal.addEventListener("abort", onAbort, { once: true });
  });
}

function render(
  code: number | null,
  timedOut: boolean,
  aborted: boolean,
  timeoutMs: number,
  stdout: Capture,
  stderr: Capture,
): ShellOutcome {
  let out: string;
  let isError: boolean;
  if (timedOut) {
    out = `exit none (killed after ${timeoutMs} ms), timedOut: true`;
    isError = true;
  } else if (aborted || code === null) {
    out = "exit none (killed)";
    isError = true;
  } else {
    out = `exit ${code}`;
    isError = code === 126 || code === 127;
  }
  out += "\n";
  const droppedTotal = stdout.dropped + stderr.dropped;
  if (droppedTotal > 0) out += `output dropped: ${droppedTotal} bytes\n`;
  const so = stdout.text("stdout");
  const se = stderr.text("stderr");
  for (const [label, text] of [
    ["stdout", so],
    ["stderr", se],
  ] as const) {
    if (text.length === 0) continue;
    out += `${label}:\n${text}`;
    if (!text.endsWith("\n")) out += "\n";
  }
  if (so.length === 0 && se.length === 0) out += "(no output)";
  return { text: capResult(out), isError };
}
