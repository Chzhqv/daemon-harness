/**
 * `daemon notify test`: runs `[notify] command` once, here, with a notice made up for the test, so
 * the human sees what the command prints and how it ends. The daemon reads nothing the command
 * prints (it may hold what the command line holds), so this is where a command that fails is looked
 * at. It needs no daemon: it reads the config itself, and runs the command as the daemon does.
 */
import { spawn } from "node:child_process";
import type { Notice } from "../board/board.js";
import { loadConfig } from "../config.js";
import { noticeEnv, noticeInput } from "../daemon/notify.js";
import type { StatePaths } from "../paths.js";
import { describeError, type Output } from "./commands.js";

const TEST_TIMEOUT_MS = 30_000;
/** After the command's exit, how long what it printed is still read: a process it left behind may hold its output open. */
const OUTPUT_GRACE_MS = 500;

/** The notice the test sends: a post that wakes the human, on a board that is not there. */
export const TEST_NOTICE: Notice = { board: 1, title: "A test", kind: "post", from: "lead", text: "This is a test notice, sent by `daemon notify test`.\nNo board wrote it." };

export interface NotifyTestOptions {
  /** For tests. */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

/** Exit code 0: the command exited 0. 1: none is set, the config cannot be read, or the command failed or ran too long. */
export async function notifyTest(paths: StatePaths, output: Output, o: NotifyTestOptions = {}): Promise<number> {
  let command: string | undefined;
  try {
    command = loadConfig(paths).notifyCommand;
  } catch (err) {
    output.err(`daemon notify test: ${describeError(err)}`);
    return 1;
  }
  if (command === undefined) {
    output.err(`daemon notify test: no command is set: add \`command = '…'\` under [notify] in ${paths.configFile}`);
    return 1;
  }
  const timeoutMs = o.timeoutMs ?? TEST_TIMEOUT_MS;
  const shell = command;
  return new Promise<number>((resolve) => {
    let child;
    try {
      child = spawn("/bin/sh", ["-c", shell], { env: noticeEnv(TEST_NOTICE, o.env), detached: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      output.err(`daemon notify test: the command could not be started: ${describeError(err)}`);
      resolve(1);
      return;
    }
    const said = { out: "", err: "" };
    let done = false;
    let grace: NodeJS.Timeout | undefined;
    const finish = (problem: string | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(grace);
      child.stdout.destroy();
      child.stderr.destroy();
      child.stdin.destroy();
      if (said.out.trim() !== "") output.out(said.out.trimEnd());
      if (said.err.trim() !== "") output.err(said.err.trimEnd());
      if (problem === null) output.out("the command exited 0: the daemon runs it like this with each notice");
      else output.err(`daemon notify test: the command ${problem}`);
      resolve(problem === null ? 0 : 1);
    };
    const timer = setTimeout(() => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL"); // its group, as the daemon stops it
      } catch {
        // already gone
      }
      finish(`did not end within ${timeoutMs} ms and was stopped; the daemon stops it then too`);
    }, timeoutMs);
    let result: string | null | undefined;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (said.out += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (said.err += chunk));
    child.on("error", (err) => finish(`could not be started: ${err.message}`));
    child.on("exit", (code, signal) => {
      result = code === 0 ? null : code !== null ? `exited ${code}` : `was killed (${signal ?? "?"})`;
      grace = setTimeout(() => finish(result ?? null), OUTPUT_GRACE_MS);
    });
    child.on("close", () => {
      if (result !== undefined) finish(result);
    });
    child.stdin.on("error", () => {}); // a command that reads nothing closes its input early
    child.stdin.end(noticeInput(TEST_NOTICE));
  });
}
