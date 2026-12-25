/**
 * What a member's branch and worktree hold that the main checkout does not: the commits, and each
 * file with its line counts, as `daemon board changes` shows them. It reads git and writes nothing.
 *
 * Git's output is read with `-z`, where a name stands as it is, never quoted. The functions that
 * parse it are pure.
 */
import { existsSync } from "node:fs";
import { lstat, open, readlink } from "node:fs/promises";
import { join } from "node:path";
import { git, WorktreeError, type WorktreeInfo } from "./worktree.js";

/** At most this many commits and files are listed; the rest is counted. */
export const MOST_COMMITS = 50;
export const MOST_FILES = 200;
/** A larger untracked file is listed without its line count. */
const COUNT_MAX_BYTES = 1024 * 1024;
/** Git takes a file with a NUL in its first bytes for a binary one. */
const BINARY_PROBE_BYTES = 8000;
/** Paths given to one git command, so that its arguments stay within the system's limit. */
const PATHS_AT_ONCE = 200;

export interface BranchCommit {
  sha: string;
  subject: string;
  at_ms: number;
}

export interface ChangedFile {
  path: string;
  /** The path it had before; only for "renamed". */
  from?: string;
  state: "added" | "changed" | "deleted" | "renamed";
  /**
   * Lines added and removed. Both null for a binary file; `added` alone null for an untracked file
   * that was not counted: too large, not a file (a repository inside the worktree) or not readable.
   */
  added: number | null;
  removed: number | null;
  /** A commit on the branch touches it. */
  committed: boolean;
  /** The worktree has it changed, staged or untracked. */
  uncommitted: boolean;
}

export interface BranchChanges {
  branch: string;
  /**
   * What the worktree has checked out when that is not `branch`: another branch's name, or "a
   * detached commit (…)". The commits and files are then those of the worktree, and merging
   * `branch` does not bring them. Null: the worktree is on `branch`, or is gone.
   */
  elsewhere: string | null;
  target: string;
  commits: BranchCommit[];
  commits_more: number;
  files: ChangedFile[];
  files_more: number;
}

/** One file of `git diff-index` or `git diff-tree` with `-z --raw --numstat`. */
export interface DiffEntry {
  path: string;
  from?: string;
  state: ChangedFile["state"];
  /** The file's blob on the old side. */
  oid: string;
  /** Git saw only that the file's stat differs from the index and did not compare what is in it. */
  unread: boolean;
  added: number | null;
  removed: number | null;
}

const lines = (text: string): number | null => (text === "-" ? null : Number(text));

/** Reads `-z --raw --numstat`: first a record a file with its state, then one a file with its line counts. */
export function parseDiff(out: string): DiffEntry[] {
  const tokens = out.split("\0");
  const files = new Map<string, DiffEntry>();
  let i = 0;
  while (tokens[i]?.startsWith(":") === true) {
    const [oldMode, newMode, oid = "", newOid = "", status = ""] = tokens[i++]!.slice(1).split(" ");
    const letter = status.charAt(0);
    const from = letter === "R" ? tokens[i++] : undefined;
    const path = tokens[i++] ?? "";
    files.set(path, {
      path,
      ...(from !== undefined ? { from } : {}),
      state: letter === "A" ? "added" : letter === "D" ? "deleted" : letter === "R" ? "renamed" : "changed",
      oid,
      unread: letter === "M" && oldMode === newMode && /^0+$/.test(newOid),
      added: 0,
      removed: 0,
    });
  }
  while (i < tokens.length) {
    const counts = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(tokens[i++]!);
    if (counts === null) continue; // what is after the last NUL
    let path = counts[3]!;
    if (path === "") {
      // A rename has no path here: the old one and the new one are the next two tokens.
      path = tokens[i + 1] ?? "";
      i += 2;
    }
    const file = files.get(path);
    if (file === undefined) continue;
    file.added = lines(counts[1]!);
    file.removed = lines(counts[2]!);
  }
  return [...files.values()];
}

/** The paths of `-z --name-status --no-renames`, from one diff or from a log of many commits. */
export function parseNames(out: string): string[] {
  const tokens = out.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]!.trim() === "") continue; // between two commits, and after the last NUL
    const path = tokens[++i];
    if (path !== undefined) paths.push(path);
  }
  return paths;
}

/** Reads `git log -z --format=%H%x00%ct%x00%s`. */
export function parseCommits(out: string): BranchCommit[] {
  const tokens = out.split("\0");
  const commits: BranchCommit[] = [];
  for (let i = 0; i + 2 < tokens.length; i += 3) commits.push({ sha: tokens[i]!, at_ms: Number(tokens[i + 1]) * 1000, subject: tokens[i + 2]! });
  return commits;
}

/** Reads `git status --porcelain=v2 -z --no-renames`: the changed or staged files, and the untracked ones. */
export function parseStatus(out: string): { changed: string[]; untracked: string[] } {
  const changed: string[] = [];
  const untracked: string[] = [];
  for (const record of out.split("\0")) {
    if (record.startsWith("? ")) untracked.push(record.slice(2));
    // The path is the last field, and may hold spaces: 8 fields come before it, 10 in a conflict.
    const fields = record.startsWith("1 ") ? 8 : record.startsWith("u ") ? 10 : 0;
    if (fields > 0) changed.push(record.split(" ").slice(fields).join(" "));
  }
  return { changed, untracked };
}

async function must(cwd: string, args: string[]): Promise<string> {
  const r = await git(cwd, args);
  if (!r.ok) throw new WorktreeError(`git ${args.find((a) => !a.startsWith("-")) ?? ""} failed: ${r.err}`);
  return r.out;
}

/**
 * What `w` holds that the main checkout's HEAD does not. Throws a WorktreeError when its folder and
 * its branch are both gone, or git fails.
 */
export async function branchChanges(w: WorktreeInfo): Promise<BranchChanges> {
  const path = existsSync(w.path) ? w.path : null;
  const [head, target, branch] = await Promise.all([
    must(w.repo, ["rev-parse", "--verify", "HEAD"]),
    must(w.repo, ["rev-parse", "--abbrev-ref", "HEAD"]),
    git(w.repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${w.branch}`]),
  ]);
  if (!branch.ok && path === null) throw new WorktreeError(`the worktree and its branch ${w.branch} are gone`);
  // While the worktree is there, everything is said of what it has checked out: its commits and
  // its files. That is the member's branch unless the member switched away from it, and then the
  // answer says where it is, for the commits of the two are not the same.
  const here = path === null ? null : await Promise.all([must(path, ["rev-parse", "--verify", "HEAD"]), git(path, ["symbolic-ref", "--quiet", "--short", "HEAD"])]);
  const tip = here === null ? branch.out : here[0];
  const on = here === null ? w.branch : here[1].ok ? here[1].out : `a detached commit (${here[0].slice(0, 7)})`;
  // No common commit: from the one the branch was made at.
  const base = (await git(w.repo, ["merge-base", head, tip])).out || w.base;
  const range = `${head}..${tip}`;
  const [log, count, touched, between, diff, status] = await Promise.all([
    must(w.repo, ["log", "-z", "--no-show-signature", "--encoding=UTF-8", `--max-count=${MOST_COMMITS}`, "--format=%H%x00%ct%x00%s", range, "--"]),
    must(w.repo, ["rev-list", "--count", range, "--"]),
    // `-c`: of a merge, only the files it changed itself, not those that came with the other side.
    must(w.repo, ["log", "-z", "--no-show-signature", "-c", "--no-renames", "--name-status", "--format=", range, "--"]),
    must(w.repo, ["diff-tree", "-r", "-z", "--no-renames", "--name-status", base, tip, "--"]),
    // Plumbing: `diff-index` compares with the files in the worktree and, unlike `git diff`, never
    // refreshes the index. So it also names a file that was only touched, which `differing` drops.
    path === null
      ? must(w.repo, ["diff-tree", "-r", "-z", "-M", "--raw", "--numstat", base, tip, "--"])
      : must(path, ["diff-index", "-z", "-M", "--raw", "--numstat", base, "--"]),
    // `status` refreshes the index in memory; without optional locks it does not write it back.
    path === null ? "" : must(path, ["--no-optional-locks", "status", "--porcelain=v2", "-z", "--no-renames", "--untracked-files=all"]),
  ]);
  const entries = parseDiff(diff);
  const work = parseStatus(status);
  const untracked = new Set(work.untracked);
  const doubtful = entries.filter((e) => (e.unread && e.added === null) || (e.state === "deleted" && untracked.has(e.path)));
  const same = path === null ? new Set<string>() : await sameAsBlob(path, doubtful);
  const files = changedFiles(entries, same, new Set([...parseNames(touched), ...parseNames(between)]), work);
  const listed = files.slice(0, MOST_FILES);
  // Only what is listed is read. The diff did not count these: git does not track them.
  await Promise.all(
    listed.map(async (f) => {
      if (path === null || !untracked.has(f.path)) return;
      const before = f.state === "changed" ? entries.find((e) => e.path === f.path) : undefined;
      Object.assign(f, before === undefined ? await untrackedLines(join(path, f.path)) : await linesSince(path, before));
    }),
  );
  const commits = parseCommits(log);
  return { branch: w.branch, elsewhere: on === w.branch ? null : on, target, commits, commits_more: Math.max(0, Number(count) - commits.length), files: listed, files_more: files.length - listed.length };
}

/**
 * The files that differ, in path order, from what git said. `same`: those whose content turned out
 * to be the old one. An untracked file's lines are not counted yet.
 */
export function changedFiles(entries: readonly DiffEntry[], same: ReadonlySet<string>, committed: ReadonlySet<string>, work: { changed: readonly string[]; untracked: readonly string[] }): ChangedFile[] {
  const untracked = new Set(work.untracked);
  const uncommitted = new Set([...work.changed, ...work.untracked]);
  const files = new Map<string, ChangedFile>();
  const put = (path: string, from: string | undefined, state: ChangedFile["state"], added: number | null, removed: number | null): void => {
    const either = (set: ReadonlySet<string>): boolean => set.has(path) || (from !== undefined && set.has(from));
    files.set(path, { path, ...(from !== undefined ? { from } : {}), state, added, removed, committed: either(committed), uncommitted: either(uncommitted) });
  };
  for (const path of untracked) if (!same.has(path)) put(path, undefined, "added", null, null);
  for (const e of entries) {
    // Only touched, or changed back to what it was.
    if (same.has(e.path) || (e.unread && e.added === 0 && e.removed === 0)) continue;
    // Taken out of the index and still in the folder: to git deleted and untracked, here one changed file.
    if (e.state === "deleted" && untracked.has(e.path)) put(e.path, undefined, "changed", null, null);
    else put(e.path, e.from, e.state, e.added, e.removed);
  }
  return [...files.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Those of `entries` whose file in the worktree holds what it held before. `hash-object` without `-w` stores nothing. */
async function sameAsBlob(cwd: string, entries: readonly DiffEntry[]): Promise<Set<string>> {
  const same = new Set<string>();
  // `hash-object` reads through a link, and one path it cannot read fails the whole call: only
  // files go to it. A link is the same when it points where the blob says; anything else is not.
  const kinds = await Promise.all(entries.map((e) => lstat(join(cwd, e.path)).then((s) => (s.isSymbolicLink() ? "link" : s.isFile() ? "file" : "other"), () => "other")));
  await Promise.all(
    entries.map(async (e, n) => {
      if (kinds[n] !== "link") return;
      const [target, blob] = await Promise.all([readlink(join(cwd, e.path)).catch(() => null), git(cwd, ["cat-file", "blob", e.oid])]);
      if (target !== null && blob.ok && blob.out === target.trim()) same.add(e.path);
    }),
  );
  const regular = entries.filter((_, n) => kinds[n] === "file");
  for (let i = 0; i < regular.length; i += PATHS_AT_ONCE) {
    const some = regular.slice(i, i + PATHS_AT_ONCE);
    const r = await git(cwd, ["hash-object", "--", ...some.map((e) => e.path)]);
    // A file that went meanwhile fails the call: these are then listed as changed.
    const oids = r.ok ? r.out.split("\n") : [];
    some.forEach((e, n) => void (oids[n] === e.oid && same.add(e.path)));
  }
  return same;
}

/** The line counts of a file git no longer tracks, against the blob it was. */
async function linesSince(cwd: string, before: DiffEntry): Promise<Pick<ChangedFile, "added" | "removed">> {
  // `git diff` is porcelain: with this setting off it leaves the index alone.
  const r = await git(cwd, ["--literal-pathspecs", "-c", "diff.autoRefreshIndex=false", "diff", "--no-ext-diff", "--no-textconv", "--numstat", "-z", before.oid, "--", before.path]);
  const counts = /^(\d+|-)\t(\d+|-)\t/.exec(r.out);
  return counts === null ? { added: null, removed: null } : { added: lines(counts[1]!), removed: lines(counts[2]!) };
}

/** An untracked file's lines, as git would count them once it is added: a last line without a newline is one too. */
async function untrackedLines(file: string): Promise<Pick<ChangedFile, "added" | "removed">> {
  try {
    const stat = await lstat(file);
    // Git keeps a link as the path it points to, which is one line.
    if (stat.isSymbolicLink()) return { added: 1, removed: 0 };
    if (!stat.isFile()) return { added: null, removed: 0 }; // a repository inside the worktree: not counted
    const handle = await open(file, "r");
    try {
      const buffer = Buffer.alloc(Math.min(stat.size, COUNT_MAX_BYTES));
      let read = 0;
      for (let n = -1; n !== 0 && read < buffer.length; read += n) n = (await handle.read(buffer, read, buffer.length - read, read)).bytesRead;
      const text = buffer.subarray(0, read);
      if (text.subarray(0, BINARY_PROBE_BYTES).includes(0)) return { added: null, removed: null };
      if (stat.size > COUNT_MAX_BYTES) return { added: null, removed: 0 };
      let added = read > 0 && text[read - 1] !== 0x0a ? 1 : 0;
      for (const byte of text) if (byte === 0x0a) added++;
      return { added, removed: 0 };
    } finally {
      await handle.close();
    }
  } catch {
    return { added: null, removed: 0 }; // it went meanwhile, or may not be read: not counted
  }
}
