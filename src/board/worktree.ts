/**
 * Git worktrees for members: a worker that gets `workspace: "worktree"` works in its own checkout on
 * its own branch, so several workers can edit one project at once without overwriting each other.
 * The lead merges their branches when they report.
 *
 * Every git call is asynchronous, so a slow git never blocks the daemon.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rmdir } from "node:fs/promises";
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

/** Runs git in `cwd`. `out` is trimmed at both ends, so output whose first field may start with a blank does not go through it. */
export function git(cwd: string, args: string[]): Promise<{ ok: boolean; out: string; err: string }> {
  return new Promise((done) => {
    execFile("git", ["-C", cwd, ...args], { timeout: GIT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      done({ ok: error === null, out: String(stdout).trim(), err: String(stderr).trim() || (error?.message ?? "") });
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
}

const shellWord = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);

/** What is left of `w`; null when both its folder and its branch are gone. Changes nothing. */
export async function branchState(w: WorktreeInfo): Promise<BranchState | null> {
  const path = existsSync(w.path) ? w.path : null;
  const [exists, main, count, status, bytes] = await Promise.all([
    git(w.repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${w.branch}`]),
    git(w.repo, ["rev-parse", "--abbrev-ref", "HEAD"]),
    git(w.repo, ["rev-list", "--count", `HEAD..refs/heads/${w.branch}`]),
    // Every untracked file, not a new folder as one line: the count is of files, as `board.changes` lists them.
    path === null ? null : git(path, ["status", "--porcelain", "--untracked-files=all"]),
    path === null ? null : diskBytes(path),
  ]);
  if (path === null && !exists.ok) return null;
  const ahead = count.ok ? Number(count.out) : 0;
  return {
    repo: w.repo,
    branch: w.branch,
    target: main.ok ? main.out : "HEAD",
    path,
    ahead,
    uncommitted: status === null || status.out === "" ? 0 : status.out.split("\n").length,
    bytes,
    merge: ahead > 0 ? `git -C ${shellWord(w.repo)} merge ${shellWord(w.branch)}` : null,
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
