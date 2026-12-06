import { readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { processStartTime } from "../agent/tools/shell.js";

const RECORD = /^(\d+)-(\d+)$/;
const POLL_MS = 20;

function killGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    // ESRCH: the group is already gone
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function removeRecord(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    // already gone
  }
}

/**
 * Ends the commands a killed daemon left behind. Returns how many process groups it signalled.
 * A record whose process is gone or has a different start time is only deleted: the pid may belong
 * to someone else now, and nothing is ever signalled on the strength of a stale record.
 */
export async function sweepOrphans(
  dir: string,
  log: (message: string) => void,
  options: { graceMs?: number } = {},
): Promise<number> {
  const graceMs = options.graceMs ?? 2000;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return 0;
    throw err;
  }

  const sweepOne = async (name: string): Promise<number> => {
    const match = RECORD.exec(name);
    if (match === null) return 0;
    const pgid = Number(match[1]);
    const recorded = match[2];
    // pgid 0 or 1 must never reach kill(): -0 is our own group.
    if (!Number.isSafeInteger(pgid) || pgid <= 1 || recorded === undefined) return 0;
    const path = join(dir, name);

    if (processStartTime(pgid) !== recorded) {
      await removeRecord(path);
      log(`stale process-group record ${name} removed, nothing signalled`);
      return 0;
    }

    killGroup(pgid, "SIGTERM");
    const deadline = Date.now() + graceMs;
    while (processStartTime(pgid) === recorded && Date.now() < deadline) {
      await sleep(Math.max(1, Math.min(POLL_MS, deadline - Date.now())));
    }
    const forced = processStartTime(pgid) === recorded;
    killGroup(pgid, "SIGKILL"); // also takes any straggler left in the group
    await removeRecord(path);
    log(`ended orphaned process group ${pgid}${forced ? " with SIGKILL" : ""}`);
    return 1;
  };

  const counts = await Promise.all(names.map(sweepOne));
  return counts.reduce((a, b) => a + b, 0);
}
