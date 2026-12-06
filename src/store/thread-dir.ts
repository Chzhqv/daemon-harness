/** Thread directories: `threads/t<id>/meta.json`, written once (SPEC section 6). */
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { metaFile, threadDir, type StatePaths } from "../paths.js";

export interface ThreadMeta {
  id: number;
  cwd: string;
  project_root: string;
  model: string;
  created_ms: number;
}

const ThreadMetaSchema = z.looseObject({
  id: z.number().int(),
  cwd: z.string(),
  project_root: z.string(),
  model: z.string(),
  created_ms: z.number().int(),
});

const THREAD_NAME = /^t(\d+)$/;

function fsyncPath(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function threadIdsOnDisk(paths: StatePaths): number[] {
  const ids: number[] = [];
  for (const name of readdirSync(paths.threadsDir)) {
    const match = THREAD_NAME.exec(name);
    if (match === null) continue;
    const id = Number(match[1]);
    if (Number.isSafeInteger(id) && id >= 1) ids.push(id);
  }
  return ids.sort((a, b) => a - b);
}

/** Writes meta.json through a temp file, fsync, rename, then fsyncs the directory. */
function writeMeta(paths: StatePaths, meta: ThreadMeta): void {
  const dir = threadDir(paths, meta.id);
  const final = metaFile(paths, meta.id);
  const temp = join(dir, "meta.json.tmp");
  const fd = openSync(temp, "w", 0o600);
  try {
    const data = Buffer.from(`${JSON.stringify(meta)}\n`, "utf8");
    let done = 0;
    while (done < data.length) done += writeSync(fd, data, done, data.length - done);
    fsyncSync(fd);
  } catch (err) {
    closeSync(fd);
    rmSync(temp, { force: true });
    throw err;
  }
  closeSync(fd);
  try {
    renameSync(temp, final);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
  fsyncPath(dir);
}

/**
 * Claims the next thread id (highest existing t<n> plus one; a directory with no readable meta.json
 * still counts) with an atomic mkdir, and writes its meta.json.
 */
export function createThreadDir(paths: StatePaths, meta: Omit<ThreadMeta, "id">): ThreadMeta {
  mkdirSync(paths.threadsDir, { recursive: true, mode: 0o700 });
  let id = (threadIdsOnDisk(paths).at(-1) ?? 0) + 1;
  for (;;) {
    try {
      mkdirSync(threadDir(paths, id), { mode: 0o700 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      id += 1;
    }
  }
  const full: ThreadMeta = { ...meta, id };
  writeMeta(paths, full);
  fsyncPath(paths.threadsDir);
  return full;
}

/** The thread's meta, or null when meta.json is missing, unreadable or not a valid meta. */
export function readThreadMeta(paths: StatePaths, id: number): ThreadMeta | null {
  return readMetaOrWhy(paths, id).meta;
}

function readMetaOrWhy(paths: StatePaths, id: number): { meta: ThreadMeta | null; why: string } {
  let text: string;
  try {
    text = readFileSync(metaFile(paths, id), "utf8");
  } catch (err) {
    return { meta: null, why: `meta.json unreadable: ${(err as NodeJS.ErrnoException).code ?? String(err)}` };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { meta: null, why: "meta.json is not valid JSON" };
  }
  const parsed = ThreadMetaSchema.safeParse(value);
  if (!parsed.success) return { meta: null, why: "meta.json has the wrong shape" };
  if (parsed.data.id !== id) return { meta: null, why: `meta.json names thread ${parsed.data.id}` };
  return { meta: parsed.data, why: "" };
}

/** Every thread with a readable meta.json, ascending by id. Others are reported through onSkip. */
export function listThreads(paths: StatePaths, onSkip?: (id: number, why: string) => void): ThreadMeta[] {
  let ids: number[];
  try {
    ids = threadIdsOnDisk(paths);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const out: ThreadMeta[] = [];
  for (const id of ids) {
    const { meta, why } = readMetaOrWhy(paths, id);
    if (meta === null) onSkip?.(id, why);
    else out.push(meta);
  }
  return out;
}
