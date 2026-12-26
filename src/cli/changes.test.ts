/** `daemon board changes` and `daemon board diff` through the CLI against the daemon's handler, with a real repository. */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import { BoardHub } from "../board/hub.js";
import { BoardStore } from "../board/store.js";
import { DaemonHandler, type DaemonControl } from "../daemon/handler.js";
import { ThreadRegistry } from "../daemon/registry.js";
import { statePaths } from "../paths.js";
import { serveConnection } from "../rpc/server.js";
import { listenUnix, type UnixServer } from "../rpc/unix.js";
import { renderChanges, renderDiff } from "./board.js";
import { main } from "./cli.js";

let home: string;
let repo: string;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;
let server: UnixServer;
let savedHome: string | undefined;

/** Noon on 2026-12-24 where the test runs: the CLI prints a commit's local day. */
const NOON = new Date(2026, 11, 24, 12).toISOString();
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: NOON, GIT_COMMITTER_DATE: NOON } }).trim();

beforeEach(async () => {
  home = await mkdtemp("/tmp/daemon-chg-"); // short: a socket's path is limited to 108 bytes
  repo = join(home, "repo");
  await mkdir(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "user.email", "t@t");
  await writeFile(join(repo, "a.txt"), "one\n");
  await writeFile(join(repo, "gone.txt"), "x\n");
  await writeFile(join(repo, "old.txt"), "1\n2\n3\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "first");
  const paths = statePaths(home);
  await mkdir(paths.stateDir, { recursive: true });
  fake = await startFakeModel();
  store = BoardStore.open(paths.db);
  hub = new BoardHub({ ...NO_WAKE_DELAY, store, paths, logMessage: () => {}, resolveModel: () => ({ id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" }) });
  const control: DaemonControl = { info: { version: "t", build: "t", pid: 1, started_ms: Date.now() }, connections: 0, stopping: false, shutdown: () => {} };
  const handler = new DaemonHandler({ registry: new ThreadRegistry({ paths, logMessage: () => {} }), control, boards: { hub, store } });
  server = await listenUnix(paths.socket, (socket) => void serveConnection(socket, handler));
  savedHome = process.env["HOME"];
  process.env["HOME"] = home;
});

afterEach(async () => {
  if (savedHome === undefined) delete process.env["HOME"];
  else process.env["HOME"] = savedHome;
  await server.close();
  await hub.interruptAll();
  hub.closeAll();
  store.close();
  await fake.close();
  await rm(home, { recursive: true, force: true });
});

async function cli(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

it("prints the commits, the files and the totals, of a retired member too, and the answer as JSON", async () => {
  const b = hub.create({ cwd: repo, lead: false });
  const w = await b.spawnMember({ handle: "w1", permission: "worker", workspace: "worktree" });
  expect(await cli("board", "changes", "b1", "w1")).toEqual({ code: 0, out: "@w1  daemon/b1/w1  nothing differs from main", err: "" });

  await writeFile(join(w.cwd, "a.txt"), "one\ntwo\n");
  git(w.cwd, "rm", "-q", "gone.txt");
  git(w.cwd, "mv", "old.txt", "new name.txt");
  git(w.cwd, "commit", "-qam", "the work");
  await writeFile(join(w.cwd, "a.txt"), "two\n");
  await writeFile(join(w.cwd, "bin"), "\0");
  await writeFile(join(w.cwd, "new\nline"), "x\n");
  const sha = git(w.cwd, "rev-parse", "HEAD");
  const text = [
    "@w1  daemon/b1/w1  into main",
    "commits:",
    `  ${sha.slice(0, 7)}  2026-12-24  the work`,
    "files:",
    "  M  +1 -1  a.txt  (uncommitted)",
    "  A  binary  bin  (uncommitted)",
    "  D  +0 -1  gone.txt",
    '  A  +1 -0  "new\\nline"  (uncommitted)',
    "  R  +0 -0  old.txt -> new name.txt",
    "1 commit(s), 5 file(s): +2 -2, 3 with uncommitted changes",
  ].join("\n");
  expect(await cli("board", "changes", "b1", "w1")).toEqual({ code: 0, out: text, err: "" });
  await b.retire("w1", "human");
  const events = store.boardEnvelopes(b.id).length;
  expect((await cli("board", "changes", "b1", "w1")).out).toBe(text);

  const json = await cli("board", "changes", "b1", "w1", "--json");
  expect(JSON.parse(json.out)).toEqual(await b.changes("w1"));
  expect(JSON.parse(json.out)).toMatchObject({ handle: "w1", branch: "daemon/b1/w1", target: "main", commits: [{ sha, subject: "the work", at_ms: Date.parse(NOON) }], commits_more: 0, files_more: 0 });
  // Reading writes no event, and asks no model.
  expect([store.boardEnvelopes(b.id).length, fake.requests.length]).toEqual([events, 0]);
});

it("says how much a cut list leaves out, and which file was too large to count", () => {
  const file = { path: "f", state: "added" as const, added: 4, removed: 0, committed: true, uncommitted: false };
  // A commit's day is the local one: late in the evening west of UTC it is not UTC's next day.
  const late = new Date(2026, 11, 25, 23, 30).getTime();
  expect(renderChanges({ handle: "w1", branch: "x", elsewhere: null, target: "main", commits: [{ sha: "0123456789", subject: "s", at_ms: late }], commits_more: 0, files: [], files_more: 0 })[2]).toBe("  0123456  2026-12-25  s");
  expect(renderChanges({ handle: "w1", branch: "x", elsewhere: "feature", target: "main", commits: [], commits_more: 0, files: [], files_more: 0 })).toEqual([
    "@w1  x  nothing differs from main",
    "the worktree is on feature, not on x: this is what the worktree holds, and merging x does not bring it",
  ]);
  expect(renderChanges({ handle: "w1", branch: "x", elsewhere: null, target: "main", commits: [{ sha: "0123456789", subject: "s", at_ms: new Date(2026, 11, 24, 12).getTime() }], commits_more: 2, files: [file, { ...file, path: "big", added: null, uncommitted: true }], files_more: 12 })).toEqual([
    "@w1  x  into main",
    "commits:",
    "  0123456  2026-12-24  s",
    "  and 2 more commit(s)",
    "files:",
    "  A  +4 -0  f",
    "  A  not counted  big  (uncommitted)",
    "  and 12 more file(s)",
    "3 commit(s), 14 file(s); of the 2 listed: +4 -0, 1 with uncommitted changes",
  ]);
});

it("refuses an unknown board or member, one with no worktree, and one whose branch is gone", async () => {
  const b = hub.create({ cwd: repo, lead: false });
  b.addMember({ handle: "shared", permission: "worker" });
  await b.spawnMember({ handle: "w1", permission: "worker", workspace: "worktree" });
  await b.retire("w1", "human"); // merged and clean: its worktree and branch are removed
  // An unknown board is refused in the words `board branches` has for it.
  const unknown = await cli("board", "changes", "b9", "w1");
  expect(unknown).toEqual(await cli("board", "branches", "b9"));
  expect(unknown.code).toBe(1);
  const refused = async (handle: string) => {
    const r = await cli("board", "changes", "b1", handle);
    expect([r.code, r.out]).toEqual([1, ""]);
    return r.err;
  };
  expect(await refused("nobody")).toContain("ENOTFOUND: no member @nobody on b1");
  expect(await refused("shared")).toContain("EINVALID: @shared has no worktree of its own");
  expect(await refused("w1")).toContain("EINVALID: @w1: the worktree and its branch daemon/b1/w1 are gone");
});

it("prints one file's diff, of a retired member too, and the answer as JSON", async () => {
  const b = hub.create({ cwd: repo, lead: false });
  const w = await b.spawnMember({ handle: "w1", permission: "worker", workspace: "worktree" });
  await writeFile(join(w.cwd, "a.txt"), "ONE\ntwo");
  git(w.cwd, "mv", "old.txt", "new name.txt");
  git(w.cwd, "rm", "-q", "gone.txt");
  git(w.cwd, "commit", "-qam", "the work");
  await writeFile(join(w.cwd, "new name.txt"), "1\n2\n3\n4\n");
  await writeFile(join(w.cwd, "bin"), "\0");
  await writeFile(join(w.cwd, "new\nline"), "x\n");
  await writeFile(join(w.cwd, "-dash"), "x\n");
  const diff = async (...args: string[]): Promise<string[]> => {
    const r = await cli("board", "diff", "b1", "w1", ...args);
    expect([r.code, r.err]).toEqual([0, ""]);
    return r.out.split("\n");
  };
  const text = ["M  +2 -1  a.txt", "@@ -1 +1,2 @@", "-one", "+ONE", "+two", "\\ No newline at end of file"];
  expect(await diff("a.txt")).toEqual(text);
  expect(await diff("new name.txt")).toEqual(["R  +1 -0  old.txt -> new name.txt", "@@ -1,3 +1,4 @@", " 1", " 2", " 3", "+4"]);
  expect(await diff("gone.txt")).toEqual(["D  +0 -1  gone.txt", "@@ -1 +0,0 @@", "-x"]);
  expect(await diff("bin")).toEqual(["A  binary  bin", "(binary)"]);
  expect(await diff("new\nline")).toEqual(['A  +1 -0  "new\\nline"', "@@ -0,0 +1 @@", "+x"]);
  expect(await diff("--", "-dash")).toEqual(["A  +1 -0  -dash", "@@ -0,0 +1 @@", "+x"]);

  await b.retire("w1", "human");
  const events = store.boardEnvelopes(b.id).length;
  expect(await diff("a.txt")).toEqual(text);
  const json = JSON.parse((await diff("a.txt", "--json")).join("\n"));
  expect(json).toEqual(await b.diff("w1", "a.txt"));
  expect(json).toMatchObject({ handle: "w1", branch: "daemon/b1/w1", elsewhere: null, target: "main", path: "a.txt", state: "changed", binary: false, cut: false });
  // Reading writes no event, and asks no model.
  expect([store.boardEnvelopes(b.id).length, fake.requests.length]).toEqual([events, 0]);
});

it("says that a diff was cut, that a file was too large to show, and where a worktree is that left its branch", () => {
  const d = { handle: "w1", branch: "x", elsewhere: null, target: "main", path: "f", state: "added" as const, binary: false, hunks: [], cut: false };
  expect(renderDiff(d)).toEqual(["A  +0 -0  f"]);
  expect(renderDiff({ ...d, cut: true })).toEqual(["A  not counted  f", "(cut: the diff is longer)"]);
  expect(renderDiff({ ...d, elsewhere: "feature", hunks: [{ header: "@@ -0,0 +1,9 @@", lines: [{ kind: "added", text: "a" }] }], cut: true })).toEqual([
    "A  not counted  f",
    "the worktree is on feature, not on x: this is what the worktree holds, and merging x does not bring it",
    "@@ -0,0 +1,9 @@",
    "+a",
    "(cut: the diff is longer)",
  ]);
});

it("refuses a diff as it refuses the changes, and one of a file that does not differ", async () => {
  const b = hub.create({ cwd: repo, lead: false });
  b.addMember({ handle: "shared", permission: "worker" });
  await b.spawnMember({ handle: "w1", permission: "worker", workspace: "worktree" });
  for (const [board, handle] of [["b9", "w1"], ["b1", "nobody"], ["b1", "shared"]]) {
    const refused = await cli("board", "diff", board!, handle!, "a.txt");
    expect([refused.code, refused.out]).toEqual([1, ""]);
    expect(refused).toEqual(await cli("board", "changes", board!, handle!));
  }
  for (const path of ["a.txt", "../a.txt", join(repo, "a.txt")]) {
    const r = await cli("board", "diff", "b1", "w1", path);
    expect([r.code, r.out]).toEqual([1, ""]);
    expect(r.err).toContain(`EINVALID: @w1: ${JSON.stringify(path)} does not differ on daemon/b1/w1`);
  }
  await b.retire("w1", "human"); // merged and clean: its worktree and branch are removed
  expect((await cli("board", "diff", "b1", "w1", "a.txt")).err).toContain("EINVALID: @w1: the worktree and its branch daemon/b1/w1 are gone");
});

it.each([
  [[], "board diff needs a board id, such as b1"],
  [["b1"], "board diff needs a handle"],
  [["b1", "w1"], "board diff needs a file's path, as board changes lists it"],
  [["b1", "w1", "a", "b"], "unexpected argument b"],
  [["b1", "w1", "a", "--all"], "unknown flag --all"],
])("takes a board, a handle, a path and --json only: %j", async (args, message) => {
  const r = await cli("board", "diff", ...args);
  expect(r.code).toBe(2);
  expect(r.err).toContain(message);
});

it.each([
  [[], "board changes needs a board id, such as b1"],
  [["b1"], "board changes needs a handle"],
  [["b1", "w1", "w2"], "w2"],
  [["b1", "w1", "--all"], "unknown flag --all"],
])("takes a board, a handle and --json only: %j", async (args, message) => {
  const r = await cli("board", "changes", ...args);
  expect(r.code).toBe(2);
  expect(r.err).toContain(message);
});
