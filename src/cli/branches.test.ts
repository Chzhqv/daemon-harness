/** `daemon board branches` through the CLI against the daemon's handler, with a real repository: what merging each branch would do. */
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
import { mergeLine } from "./board.js";
import { main } from "./cli.js";

let home: string;
let repo: string;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;
let server: UnixServer;
let savedHome: string | undefined;

const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

beforeEach(async () => {
  home = await mkdtemp("/tmp/daemon-br-"); // short: a socket's path is limited to 108 bytes
  repo = join(home, "repo");
  await mkdir(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "user.email", "t@t");
  await writeFile(join(repo, "a.txt"), "one\n");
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

it("says under each branch with commits what merging it would do, and gives it as JSON", async () => {
  const b = hub.create({ cwd: repo, lead: false });
  const add = async (handle: string, files: Record<string, string>): Promise<string> => {
    const w = await b.spawnMember({ handle, permission: "worker", workspace: "worktree" });
    for (const [name, text] of Object.entries(files)) await writeFile(join(w.cwd, name), text);
    if (Object.keys(files).length > 0) {
      git(w.cwd, "add", ".");
      git(w.cwd, "commit", "-q", "-m", "work");
    }
    return w.cwd;
  };
  const w1 = await add("w1", { "new.txt": "x\n" });
  const w2 = await add("w2", { "a.txt": "branch\n", "c\nd": "branch\n" });
  const w3 = await add("w3", {});
  const w4 = await add("w4", {});
  git(w4, "checkout", "-q", "--orphan", "other");
  git(w4, "commit", "-q", "-m", "alone");
  git(w4, "branch", "-f", "daemon/b1/w4", "other");
  await writeFile(join(repo, "a.txt"), "main\n");
  await writeFile(join(repo, "c\nd"), "main\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "on main");

  const events = store.boardEnvelopes(b.id).length;
  const r = await cli("board", "branches", "b1");
  expect([r.code, r.err]).toEqual([0, ""]);
  expect(r.out.replace(/\d+ MB/g, "N MB").split("\n")).toEqual([
    "@w1  daemon/b1/w1  1 commit(s) not in main, N MB",
    `    ${w1}`,
    `    git -C ${repo} merge daemon/b1/w1`,
    "    merges cleanly",
    "@w2  daemon/b1/w2  1 commit(s) not in main, N MB",
    `    ${w2}`,
    `    git -C ${repo} merge daemon/b1/w2`,
    '    would conflict in 2 file(s): a.txt, "c\\nd"',
    "@w3  daemon/b1/w3  nothing to merge into main, N MB",
    `    ${w3}`,
    "@w4  daemon/b1/w4  1 commit(s) not in main, N MB",
    `    ${w4}`,
    `    git -C ${repo} merge daemon/b1/w4`,
    "    merge not checked: the two have no common commit",
  ]);
  const json = JSON.parse((await cli("board", "branches", "b1", "--json")).out) as { handle: string; merge_check: unknown }[];
  expect(json.map((x) => [x.handle, x.merge_check])).toEqual([
    ["w1", { state: "clean" }],
    ["w2", { state: "conflicts", files: ["a.txt", "c\nd"], files_more: 0 }],
    ["w3", null],
    ["w4", { state: "unknown", reason: "the two have no common commit" }],
  ]);
  // Reading writes no event, and asks no model.
  expect([store.boardEnvelopes(b.id).length, fake.requests.length]).toEqual([events, 0]);
});

it("says how many more files would conflict, and that git named none", () => {
  expect(mergeLine({ state: "conflicts", files: ["a.ts", "b.ts"], files_more: 3 })).toBe("would conflict in 5 file(s): a.ts, b.ts and 3 more");
  expect(mergeLine({ state: "conflicts", files: [], files_more: 0 })).toBe("would conflict; git names no file");
});
