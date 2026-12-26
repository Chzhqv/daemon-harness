/**
 * Git worktrees for members: a worker that gets `workspace: "worktree"` works in its own checkout on
 * its own branch, so several workers can edit one project at once without overwriting each other.
 * The lead merges their branches when they report.
 *
 * Every git call is asynchronous, so a slow git never blocks the daemon.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, rmdir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

/** What `member_added.options.worktree` records. */
export interface WorktreeInfo {
  /** The repository's top level (its main worktree). */
  repo: string;
  branch: string;
  /** The worktree's top level. */
  path: string;
  /** The commit the branch started from. */
  base: string;
}

export class WorktreeError extends Error {}

const GIT_TIMEOUT_MS = 60_000;

/**
 * Runs git in `cwd`. `out` is trimmed at both ends, so output whose first field may start with a blank does not go through it.
 * `code` is null when git did not exit by itself. `late`: it was stopped at the time limit.
 */
export function git(cwd: string, args: string[], o: { env?: Record<string, string>; timeoutMs?: number } = {}): Promise<{ ok: boolean; out: string; err: string; code: number | null; late: boolean }> {
  return new Promise((done) => {
    execFile("git", ["-C", cwd, ...args], { timeout: o.timeoutMs ?? GIT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, ...o.env } }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === "number" ? error.code : null;
      done({ ok: error === null, out: String(stdout).trim(), err: String(stderr).trim() || (error?.message ?? ""), code, late: error?.killed === true });
    });
  });
}

/**
 * Runs git in `cwd` for output that may be long: at most its first `most` bytes come back, as they are
 * (not trimmed), and git is stopped there. `whole`: that was all of it.
 */
export function gitStart(cwd: string, args: string[], most: number): Promise<{ ok: boolean; out: string; whole: boolean; err: string }> {
  return new Promise((done) => {
    execFile("git", ["-C", cwd, ...args], { timeout: GIT_TIMEOUT_MS, maxBuffer: most, encoding: "buffer" }, (error, stdout, stderr) => {
      const whole = error?.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
      done({ ok: error === null || !whole, out: stdout.toString("utf8"), whole, err: stderr.toString("utf8").trim() || (error?.message ?? "") });
    });
  });
}

/** The top level of the git repository containing `dir`, or null. */
export async function repoRoot(dir: string): Promise<string | null> {
  const r = await git(dir, ["rev-parse", "--show-toplevel"]);
  return r.ok && r.out !== "" ? r.out : null;
}

export function branchFor(board: number, handle: string): string {
  return `daemon/b${board}/${handle}`;
}

/**
 * Creates `<stateDir>/worktrees/b<board>/<handle>` on a new branch from the repository's HEAD.
 * `from` is the directory the member would otherwise work in (the board cwd, or a repo inside it);
 * the member's cwd is the same place inside the new worktree.
 */
export async function createWorktree(o: { from: string; stateDir: string; board: number; handle: string }): Promise<WorktreeInfo & { cwd: string }> {
  const repo = await repoRoot(o.from);
  if (repo === null) {
    throw new WorktreeError(
      `${o.from} is not inside a git repository, so it cannot have worktrees; give "repo" (a repository folder inside the board's directory) or use workspace "shared"`,
    );
  }
  const head = await git(repo, ["rev-parse", "HEAD"]);
  if (!head.ok) throw new WorktreeError(`${repo} has no commit yet; a worktree needs one to branch from`);
  const path = join(o.stateDir, "worktrees", `b${o.board}`, o.handle);
  const branch = branchFor(o.board, o.handle);
  // Left by a spawn that a crash cut before its member was added: it goes when it holds no work.
  if (existsSync(path)) await cleanupWorktree({ repo, branch, path, base: head.out });
  if (existsSync(path)) throw new WorktreeError(`${path} already exists`);
  await mkdir(join(o.stateDir, "worktrees", `b${o.board}`), { recursive: true, mode: 0o700 });
  const add = await git(repo, ["worktree", "add", "-b", branch, path, head.out]);
  if (!add.ok) throw new WorktreeError(`git worktree add failed: ${add.err}`);
  const inside = relative(repo, resolve(o.from));
  const cwd = inside === "" || inside.startsWith("..") || isAbsolute(inside) ? path : join(path, inside);
  return { repo, branch, path, base: head.out, cwd };
}

/**
 * Removes a worktree whose member never came to be, with whatever a setup command put in it, and its
 * branch. Only for one made in the same call: nobody has worked in it.
 */
export async function discardWorktree(w: WorktreeInfo): Promise<void> {
  await git(w.repo, ["worktree", "remove", "--force", w.path]);
  await git(w.repo, ["branch", "-D", w.branch]);
  await rmdir(dirname(w.path)).catch(() => {});
}

/** The files in the worktree that git would list as changed or new. */
export async function untidy(w: WorktreeInfo): Promise<string[]> {
  const status = await git(w.path, ["status", "--porcelain"]);
  return status.out === "" ? [] : status.out.split("\n").map((l) => l.trim().replace(/^\S+\s+/, ""));
}

export type CleanupResult =
  | { removed: true }
  | { removed: false; reason: string };

/**
 * Removes a worktree and its branch when nothing would be lost: no uncommitted changes, and the branch
 * is merged into the branch the main worktree has checked out. Otherwise keeps both and says why.
 */
export async function cleanupWorktree(w: WorktreeInfo): Promise<CleanupResult> {
  if (existsSync(w.path)) {
    const status = await git(w.path, ["status", "--porcelain"]);
    if (!status.ok) return { removed: false, reason: `git status failed: ${status.err}` };
    if (status.out !== "") return { removed: false, reason: `it has uncommitted changes (${w.path})` };
  }
  const main = await git(w.repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const target = main.ok ? main.out : "HEAD";
  const merged = await git(w.repo, ["merge-base", "--is-ancestor", w.branch, "HEAD"]);
  const exists = await git(w.repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${w.branch}`]);
  if (exists.ok && !merged.ok) {
    return { removed: false, reason: `branch ${w.branch} has commits not merged into ${target}; merge it with: git merge ${w.branch}` };
  }
  if (existsSync(w.path)) {
    const rm = await git(w.repo, ["worktree", "remove", w.path]);
    if (!rm.ok) return { removed: false, reason: `git worktree remove failed: ${rm.err}` };
  }
  if (exists.ok) {
    const del = await git(w.repo, ["branch", "-d", w.branch]);
    if (!del.ok) return { removed: false, reason: `git branch -d failed: ${del.err}` };
  }
  await rmdir(dirname(w.path)).catch(() => {}); // the board's folder, once its last worktree is gone
  return { removed: true };
}

/** At most this many files that would conflict are named; the rest is counted. */
export const MOST_CONFLICTS = 20;
/** A longer reason why a merge was not checked is cut to this many characters, the last one an ellipsis. */
const REASON_CHARS = 200;

/** What merging a branch into the main checkout's HEAD would do. */
export type MergeCheck =
  | { state: "clean" }
  /** `files` in path order. It is empty when git names none: some conflicts between renamed folders belong to no file. */
  | { state: "conflicts"; files: string[]; files_more: number }
  | { state: "unknown"; reason: string };

/** The paths that `git merge-tree --write-tree -z --name-only --no-messages` names after the tree: each once, in path order. */
export function parseConflicts(out: string): string[] {
  const names = out.split("\0").slice(1).filter((name) => name !== "");
  return [...new Set(names)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** One entry of GIT_ALTERNATE_OBJECT_DIRECTORIES, a list with `:` between its entries: quoted when it would not be read as one. */
export const alternateEntry = (dir: string): string => (/^"|:/.test(dir) ? `"${dir.replace(/["\\]/g, "\\$&")}"` : dir);

/** Git's own answer that it cannot do such a merge. It holds until the daemon starts again. */
let gitTooOld = false;

/**
 * Merges `branch` into the HEAD of `repo` in memory, as `git merge` there would, and says how that
 * went. Uncommitted files on either side are not looked at. Never throws.
 *
 * `merge-tree --write-tree` stores the merged tree and files as objects. They go into a folder of
 * their own under `scratch`, removed afterwards, and the repository's objects are only read.
 *
 * The exit codes (0 clean, 1 conflicts, or with no output a commit it could not read, 128 a failure, 129 an option it does not know) and the
 * output (the tree, then the paths, each ended by a NUL) are those of git 2.47.3.
 */
export async function mergeCheck(repo: string, branch: string, scratch: string, timeoutMs = GIT_TIMEOUT_MS): Promise<MergeCheck> {
  const unknown = (reason: string): MergeCheck => ({ state: "unknown", reason: reason.length > REASON_CHARS ? `${reason.slice(0, REASON_CHARS - 1)}…` : reason });
  const failed = (r: { err: string; late: boolean }): MergeCheck => unknown(r.late ? `git gave no answer within ${timeoutMs / 1000} s` : `git failed: ${r.err.split("\n")[0]}`);
  const tooOld = "this git cannot try a merge; git 2.38 or later can";
  if (gitTooOld) return unknown(tooOld);
  const objects = await git(repo, ["rev-parse", "--git-path", "objects"], { timeoutMs });
  if (!objects.ok) return failed(objects);
  let dir: string | null = null;
  try {
    await mkdir(scratch, { recursive: true, mode: 0o700 });
    dir = await mkdtemp(join(scratch, "merge-"));
    const env = { GIT_OBJECT_DIRECTORY: dir, GIT_ALTERNATE_OBJECT_DIRECTORIES: alternateEntry(resolve(repo, objects.out)) };
    // By its short name, as the merge command has it: where a file and a folder want one path, git
    // puts that name into the path it gives the file (`cart~daemon_b1_w1`).
    const merge = await git(repo, ["merge-tree", "--write-tree", "-z", "--name-only", "--no-messages", "HEAD", branch], { env, timeoutMs });
    if (merge.code === 0) return { state: "clean" };
    // A merge that conflicts prints the tree first. With 1 and nothing printed, git could not read
    // one of the two commits (the branch went meanwhile): a failure, not a conflict.
    if (merge.code === 1 && merge.out !== "") {
      const files = parseConflicts(merge.out);
      return { state: "conflicts", files: files.slice(0, MOST_CONFLICTS), files_more: Math.max(0, files.length - MOST_CONFLICTS) };
    }
    if (merge.code === 129) {
      gitTooOld = true;
      return unknown(tooOld);
    }
    // Asked for by its exit code: git's message for it comes in the user's language.
    const base = merge.late ? null : await git(repo, ["merge-base", "HEAD", branch], { timeoutMs });
    return base?.code === 1 ? unknown("the two have no common commit") : failed(merge);
  } catch (err) {
    return unknown(`no temporary folder: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    if (dir !== null) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** One member's worktree or branch that is still there, as `daemon board branches` lists it. */
export interface BranchState {
  repo: string;
  branch: string;
  /** What `branch` would be merged into: the branch the main worktree has checked out ("HEAD" when detached). */
  target: string;
  /** The worktree's folder; null when it is gone and only the branch is left. */
  path: string | null;
  /** Commits on `branch` that `target` does not have. 0: merged, or nothing was committed. */
  ahead: number;
  /** Files changed or new in the worktree and not committed. */
  uncommitted: number;
  /** What the worktree takes on disk, in bytes; null when it is gone or could not be measured. */
  bytes: number | null;
  /** Merges the branch, as a shell command; null when there is nothing to merge. */
  merge: string | null;
  /** What that merge would do; null when there is nothing to merge. */
  merge_check: MergeCheck | null;
}

const shellWord = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);

/**
 * What is left of `w`; null when both its folder and its branch are gone. Changes nothing.
 * `scratch`: where the check of the merge makes its temporary folder.
 */
export async function branchState(w: WorktreeInfo, scratch: string): Promise<BranchState | null> {
  const path = existsSync(w.path) ? w.path : null;
  const counted = git(w.repo, ["rev-list", "--count", `HEAD..refs/heads/${w.branch}`]).then((r) => (r.ok ? Number(r.out) : 0));
  const [exists, main, ahead, check, status, bytes] = await Promise.all([
    git(w.repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${w.branch}`]),
    git(w.repo, ["rev-parse", "--abbrev-ref", "HEAD"]),
    counted,
    counted.then((n) => (n > 0 ? mergeCheck(w.repo, w.branch, scratch) : null)),
    // Every untracked file, not a new folder as one line: the count is of files, as `board.changes` lists them.
    // Without optional locks: a plain `status` takes the index's lock and may write the index, and
    // the member's own `git add` or `git commit` at that moment would fail on the lock.
    path === null ? null : git(path, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=all"]),
    path === null ? null : diskBytes(path),
  ]);
  if (path === null && !exists.ok) return null;
  return {
    repo: w.repo,
    branch: w.branch,
    target: main.ok ? main.out : "HEAD",
    path,
    ahead,
    uncommitted: status === null || status.out === "" ? 0 : status.out.split("\n").length,
    bytes,
    merge: ahead > 0 ? `git -C ${shellWord(w.repo)} merge ${shellWord(w.branch)}` : null,
    merge_check: check,
  };
}

/** The size of a folder on disk, by `du`; null when it does not say within the time limit. */
function diskBytes(dir: string): Promise<number | null> {
  return new Promise((done) => {
    execFile("du", ["-sk", "--", dir], { timeout: GIT_TIMEOUT_MS }, (_err, stdout) => {
      const kb = /^(\d+)\s/.exec(String(stdout));
      done(kb === null ? null : Number(kb[1]) * 1024);
    });
  });
}

/** The worktree recorded in a member's options, if any. */
export function worktreeOf(options: Record<string, unknown>): WorktreeInfo | null {
  const w = options["worktree"];
  if (typeof w !== "object" || w === null) return null;
  const r = w as Record<string, unknown>;
  if (typeof r["repo"] !== "string" || typeof r["branch"] !== "string" || typeof r["path"] !== "string") return null;
  return { repo: r["repo"], branch: r["branch"], path: r["path"], base: typeof r["base"] === "string" ? r["base"] : "" };
}
