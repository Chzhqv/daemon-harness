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

function git(cwd: string, args: string[]): Promise<{ ok: boolean; out: string; err: string }> {
  return new Promise((done) => {
    execFile("git", ["-C", cwd, ...args], { timeout: GIT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      done({ ok: error === null, out: String(stdout).trim(), err: String(stderr).trim() || (error?.message ?? "") });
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
  if (existsSync(path)) throw new WorktreeError(`${path} already exists`);
  await mkdir(join(o.stateDir, "worktrees", `b${o.board}`), { recursive: true, mode: 0o700 });
  const branch = branchFor(o.board, o.handle);
  const add = await git(repo, ["worktree", "add", "-b", branch, path, head.out]);
  if (!add.ok) throw new WorktreeError(`git worktree add failed: ${add.err}`);
  const inside = relative(repo, resolve(o.from));
  const cwd = inside === "" || inside.startsWith("..") || isAbsolute(inside) ? path : join(path, inside);
  return { repo, branch, path, base: head.out, cwd };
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

/** The worktree recorded in a member's options, if any. */
export function worktreeOf(options: Record<string, unknown>): WorktreeInfo | null {
  const w = options["worktree"];
  if (typeof w !== "object" || w === null) return null;
  const r = w as Record<string, unknown>;
  if (typeof r["repo"] !== "string" || typeof r["branch"] !== "string" || typeof r["path"] !== "string") return null;
  return { repo: r["repo"], branch: r["branch"], path: r["path"], base: typeof r["base"] === "string" ? r["base"] : "" };
}
