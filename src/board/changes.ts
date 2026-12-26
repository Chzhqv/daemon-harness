/**
 * What a member's branch and worktree hold that the main checkout does not: the commits, and each
 * file with its line counts, as `daemon board changes` shows them, and one file's diff, as `daemon
 * board diff` does. It reads git and writes nothing.
 *
 * Git's lists are read with `-z`, where a name stands as it is, never quoted. The functions that
 * parse its output are pure.
 */
import { constants, existsSync } from "node:fs";
import { lstat, open, readlink } from "node:fs/promises";
import { join } from "node:path";
import { git, gitStart, WorktreeError, type WorktreeInfo } from "./worktree.js";

/** At most this many commits and files are listed; the rest is counted. */
export const MOST_COMMITS = 50;
export const MOST_FILES = 200;
/** At most this much of one file's diff is returned: lines (hunk headers among them) and bytes of their text. */
export const DIFF_MAX_LINES = 2000;
export const DIFF_MAX_BYTES = 256 * 1024;
/** A longer line of a diff is cut to this many characters, the last one an ellipsis. */
export const DIFF_LINE_CHARS = 2000;
/** What is read of git's patch. More than is returned, since long lines are cut only after they are read. */
const PATCH_READ_BYTES = 4 * 1024 * 1024;
/** A larger untracked file is listed without its line count, and its diff has no lines. */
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

export interface DiffLine {
  /** note: what git says of the line above it, "No newline at end of file". */
  kind: "context" | "added" | "removed" | "note";
  /** The line without its first character (` `, `+`, `-` or `\ `). */
  text: string;
}

export interface DiffHunk {
  /** The whole `@@ … @@` line. */
  header: string;
  lines: DiffLine[];
}

/** One file's diff, between the merge base and what the worktree holds (or the branch, with the folder gone). */
export interface FileDiff extends Pick<BranchChanges, "branch" | "elsewhere" | "target"> {
  path: string;
  /** The path it had before; only for "renamed". */
  from?: string;
  state: ChangedFile["state"];
  /** Git takes it for a binary file: `hunks` is then empty and `cut` false. */
  binary: boolean;
  /**
   * Empty for a file that is not binary: with `cut` false there is no line to show (an empty file,
   * only a new name or mode, a repository inside the worktree); with `cut` true it is an untracked
   * text file over 1 MB, of which nothing is shown.
   */
  hunks: DiffHunk[];
  /** The diff is longer than the limits, and `hunks` is only its start. */
  cut: boolean;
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

/**
 * Reads the patch of one file into hunks, up to `most`. A hunk's header says how many lines it has,
 * so a line in it that reads `--- a` or `+++ b` is never taken for the header of a file. A file that
 * became a link has two parts in git's patch, whose hunks follow each other here.
 */
export function parsePatch(patch: string, most: { lines: number; bytes: number } = { lines: DIFF_MAX_LINES, bytes: DIFF_MAX_BYTES }): Pick<FileDiff, "binary" | "hunks" | "cut"> {
  const hunks: DiffHunk[] = [];
  // The lines that the open hunk still has to come, of the old side and of the new one.
  let before = 0;
  let after = 0;
  let count = 0;
  let bytes = 0;
  for (const line of patch.split("\n")) {
    const hunk = hunks.at(-1);
    const inside = before > 0 || after > 0;
    const header = inside ? null : /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    const note = line.startsWith("\\ ");
    if (line === "") continue; // after the last newline: an empty line of the file has its first character
    if (!inside && header === null && !(note && hunk !== undefined)) {
      if (/^Binary files .* differ$/.test(line)) return { binary: true, hunks: [], cut: false };
      continue; // what git says of the file before its hunks
    }
    const whole = header !== null ? line : line.slice(note ? 2 : 1);
    const text = whole.length > DIFF_LINE_CHARS ? `${whole.slice(0, DIFF_LINE_CHARS - 1)}…` : whole;
    count += 1;
    bytes += Buffer.byteLength(text) + 1;
    if (count > most.lines || bytes > most.bytes) {
      if (hunk?.lines.length === 0) hunks.pop();
      return { binary: false, hunks, cut: true };
    }
    if (header !== null) {
      before = Number(header[1] ?? 1);
      after = Number(header[2] ?? 1);
      hunks.push({ header: text, lines: [] });
      continue;
    }
    const kind = note ? "note" : line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : "context";
    if (kind === "removed" || kind === "context") before--;
    if (kind === "added" || kind === "context") after--;
    hunk!.lines.push({ kind, text });
  }
  return { binary: false, hunks, cut: false };
}

async function must(cwd: string, args: string[]): Promise<string> {
  const r = await git(cwd, args);
  if (!r.ok) throw new WorktreeError(`git ${args.find((a) => !a.startsWith("-")) ?? ""} failed: ${r.err}`);
  return r.out;
}

/** Where a member's worktree stands against the main checkout. */
interface Place {
  /** The worktree's folder; null when it is gone, and the branch alone answers. */
  path: string | null;
  /** The main checkout's commit, and the branch it has checked out. */
  head: string;
  target: string;
  /** The commit compared with it, and what has it checked out. */
  tip: string;
  on: string;
  /** Where the two parted: files are compared with this commit. */
  base: string;
}

/** Throws a WorktreeError when the folder and the branch are both gone, or git fails. */
async function locate(w: WorktreeInfo): Promise<Place> {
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
  return { path, head, target, tip, on, base };
}

/** What `changedFiles` needs of git, but for which files a commit touches. */
async function differences(repo: string, { path, base, tip }: Place): Promise<{ entries: DiffEntry[]; same: Set<string>; work: { changed: string[]; untracked: string[] } }> {
  const [diff, status] = await Promise.all([
    // Plumbing: `diff-index` compares with the files in the worktree and, unlike `git diff`, never
    // refreshes the index. So it also names a file that was only touched, which `differing` drops.
    path === null
      ? must(repo, ["diff-tree", "-r", "-z", "-M", "--raw", "--numstat", base, tip, "--"])
      : must(path, ["diff-index", "-z", "-M", "--raw", "--numstat", base, "--"]),
    // `status` refreshes the index in memory; without optional locks it does not write it back.
    path === null ? "" : must(path, ["--no-optional-locks", "status", "--porcelain=v2", "-z", "--no-renames", "--untracked-files=all"]),
  ]);
  const entries = parseDiff(diff);
  const work = parseStatus(status);
  const untracked = new Set(work.untracked);
  const doubtful = entries.filter((e) => (e.unread && e.added === null) || (e.state === "deleted" && untracked.has(e.path)));
  return { entries, same: path === null ? new Set() : await sameAsBlob(path, doubtful), work };
}

/**
 * What `w` holds that the main checkout's HEAD does not. Throws a WorktreeError when its folder and
 * its branch are both gone, or git fails.
 */
export async function branchChanges(w: WorktreeInfo): Promise<BranchChanges> {
  const at = await locate(w);
  const { path, target, on } = at;
  const range = `${at.head}..${at.tip}`;
  const [log, count, touched, between, { entries, same, work }] = await Promise.all([
    must(w.repo, ["log", "-z", "--no-show-signature", "--encoding=UTF-8", `--max-count=${MOST_COMMITS}`, "--format=%H%x00%ct%x00%s", range, "--"]),
    must(w.repo, ["rev-list", "--count", range, "--"]),
    // `-c`: of a merge, only the files it changed itself, not those that came with the other side.
    must(w.repo, ["log", "-z", "--no-show-signature", "-c", "--no-renames", "--name-status", "--format=", range, "--"]),
    must(w.repo, ["diff-tree", "-r", "-z", "--no-renames", "--name-status", at.base, at.tip, "--"]),
    differences(w.repo, at),
  ]);
  const untracked = new Set(work.untracked);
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

/** A patch as it is, whatever the user's git config says, with three lines of context. */
const PATCH = ["-p", "-U3", "--inter-hunk-context=0", "--no-color", "--no-ext-diff", "--no-textconv"];

/**
 * The diff of one file that `branchChanges` finds, one after its first 200 too. Throws a
 * WorktreeError as that does, for a path that is none of those files, and for a file that cannot
 * be read. Since the path must be one that git named inside the worktree, no other file is read:
 * not by `..`, by an absolute path, or through a link, which git names and shows as the link.
 */
export async function branchDiff(w: WorktreeInfo, name: string): Promise<FileDiff> {
  const at = await locate(w);
  const { entries, same, work } = await differences(w.repo, at);
  const file = changedFiles(entries, same, new Set(), work).find((f) => f.path === name);
  if (file === undefined) throw new WorktreeError(`${JSON.stringify(name)} does not differ on ${at.on}`);
  // Git's output is read as UTF-8, so a name in another encoding has come here with U+FFFD in
  // place of its bytes: given back to git it names no file, and the answer would be an empty diff.
  if ([file.path, file.from ?? ""].some((p) => p.includes("\uFFFD"))) throw new WorktreeError(`the name of ${JSON.stringify(name)} is not UTF-8: its diff cannot be asked for by name`);
  const loose = at.path !== null && work.untracked.includes(name) ? at.path : null;
  const diff =
    loose === null
      ? await patch(at.path ?? w.repo, [...(at.path === null ? ["diff-tree", "-r", "-M", ...PATCH, at.base, at.tip] : ["diff-index", "-M", ...PATCH, at.base]), "--", ...pathspecs(file, entries)])
      : file.state === "added"
        ? await untrackedDiff(join(loose, name))
        : // Taken out of the index and still in the folder: compared with the blob it was, as in `linesSince`.
          await patch(loose, ["--literal-pathspecs", "-c", "diff.autoRefreshIndex=false", "diff", ...PATCH, entries.find((e) => e.path === name)!.oid, "--", name]);
  return { branch: w.branch, elsewhere: at.on === w.branch ? null : at.on, target: at.target, path: name, ...(file.from !== undefined ? { from: file.from } : {}), state: file.state, ...diff };
}

/**
 * Names `file` and nothing else to git; a renamed file by both its names, or git sees no rename.
 * `:(literal)`: a name is no pattern, whatever is in it. It still stands for what is under a folder
 * of that name, so where a file took a folder's place, or a folder a file's, the other files are
 * excluded by name (`--literal-pathspecs` would not allow that).
 */
function pathspecs(file: Pick<ChangedFile, "path" | "from">, entries: readonly DiffEntry[]): string[] {
  const own = [file.path, ...(file.from !== undefined ? [file.from] : [])];
  const others = entries.flatMap((e) => [e.path, ...(e.from !== undefined ? [e.from] : [])]).filter((p) => !own.includes(p) && own.some((o) => p.startsWith(`${o}/`)));
  return [...own.map((p) => `:(literal)${p}`), ...others.map((p) => `:(exclude,literal)${p}`)];
}

/** Runs git for one file's patch and reads as much of it as is returned. */
async function patch(cwd: string, args: string[]): Promise<Pick<FileDiff, "binary" | "hunks" | "cut">> {
  // With this setting on, an empty line of context would come without its first character.
  const r = await gitStart(cwd, ["-c", "diff.suppressBlankEmpty=false", ...args], PATCH_READ_BYTES);
  if (!r.ok) throw new WorktreeError(`git diff failed: ${r.err}`);
  if (r.whole) return parsePatch(r.out);
  // The last line that was read is a part of one. It is left out, unless it is so long that it is cut anyway.
  const end = r.out.lastIndexOf("\n") + 1;
  return { ...parsePatch(r.out.length - end > DIFF_LINE_CHARS + 1 ? r.out : r.out.slice(0, end)), cut: true };
}

/** An untracked file as all added, in the words git would have once it is added. */
async function untrackedDiff(file: string): Promise<Pick<FileDiff, "binary" | "hunks" | "cut">> {
  let held: Untracked;
  try {
    held = await readUntracked(file);
  } catch (err) {
    throw new WorktreeError(`the file cannot be read: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (held.kind !== "text") return { binary: held.kind === "binary", hunks: [], cut: held.kind === "large" };
  const text = held.bytes.toString("utf8");
  if (text === "") return { binary: false, hunks: [], cut: false };
  const lines = text.split("\n");
  const ended = lines.at(-1) === "";
  if (ended) lines.pop();
  return parsePatch([`@@ -0,0 +1${lines.length === 1 ? "" : `,${lines.length}`} @@`, ...lines.map((l) => `+${l}`), ...(ended ? [] : ["\\ No newline at end of file"]), ""].join("\n"));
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

/** What an untracked file holds. large: a text file over 1 MB. other: not a file, but a repository inside the worktree. */
type Untracked = { kind: "text"; bytes: Buffer } | { kind: "binary" | "large" | "other" };

/** Reads an untracked file, never through a link: git keeps a link as the path it points to. Throws when it cannot be read. */
async function readUntracked(file: string): Promise<Untracked> {
  const stat = await lstat(file);
  if (stat.isSymbolicLink()) return { kind: "text", bytes: await readlink(file, { encoding: "buffer" }) };
  if (!stat.isFile()) return { kind: "other" };
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buffer = Buffer.alloc(Math.min(stat.size, COUNT_MAX_BYTES));
    let read = 0;
    for (let n = -1; n !== 0 && read < buffer.length; read += n) n = (await handle.read(buffer, read, buffer.length - read, read)).bytesRead;
    const bytes = buffer.subarray(0, read);
    if (bytes.subarray(0, BINARY_PROBE_BYTES).includes(0)) return { kind: "binary" };
    return stat.size > COUNT_MAX_BYTES ? { kind: "large" } : { kind: "text", bytes };
  } finally {
    await handle.close();
  }
}

/** An untracked file's lines, as git would count them once it is added: a last line without a newline is one too. */
async function untrackedLines(file: string): Promise<Pick<ChangedFile, "added" | "removed">> {
  try {
    const held = await readUntracked(file);
    if (held.kind === "binary") return { added: null, removed: null };
    if (held.kind !== "text") return { added: null, removed: 0 }; // not counted
    let added = held.bytes.length > 0 && held.bytes.at(-1) !== 0x0a ? 1 : 0;
    for (const byte of held.bytes) if (byte === 0x0a) added++;
    return { added, removed: 0 };
  } catch {
    return { added: null, removed: 0 }; // it went meanwhile, or may not be read: not counted
  }
}
