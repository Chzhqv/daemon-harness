import { readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_SOURCE, parseRecord, processStartTime, recordTag, stopTree, taggedProcesses, type TreeMember } from "../agent/tools/processes.js";

const RECORD = /^(\d+)-(\d+)$/;

async function removeRecord(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    // already gone
  }
}

/**
 * Ends the commands a killed daemon left behind. Returns how many records it signalled for.
 * A record names a group leader (in its file name, with its start time) and, one `pid start` per
 * line after the first, the processes seen below it, which may have left its group or its tree.
 * A `tag <tag>` line names the environment tag every process of the run carries.
 * A pid whose start time differs from the record's is someone else's now and is never signalled.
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

    let text = "";
    try {
      text = await readFile(path, "utf8");
    } catch {
      // unreadable: the leader alone is still known from the name
    }
    const leader = processStartTime(pgid) === recorded;
    const known: TreeMember[] = parseRecord(text)
      .filter((m) => processStartTime(m.pid) === m.start)
      .map((m) => ({ pid: m.pid, pgid: m.pid, start: m.start }));
    const tag = recordTag(text);
    if (tag !== undefined) {
      for (const t of taggedProcesses(tag)) if (!known.some((k) => k.pid === t.pid)) known.push(t);
    }

    if (!leader && known.length === 0) {
      await removeRecord(path);
      log(`stale process-group record ${name} removed, nothing signalled`);
      return 0;
    }

    const { forced } = await stopTree(leader ? pgid : undefined, known, graceMs, DEFAULT_SOURCE);
    await removeRecord(path);
    log(`ended orphaned process group ${pgid}${known.length > 0 ? ` and ${known.length} process(es) recorded below it` : ""}${forced ? " with SIGKILL" : ""}`);
    return 1;
  };

  const counts = await Promise.all(names.map(sweepOne));
  return counts.reduce((a, b) => a + b, 0);
}
