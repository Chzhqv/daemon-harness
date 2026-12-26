/**
 * `daemon board export`, through the CLI against the daemon's handler: a board with two threads of
 * posts, a pinned post, a superseded post, a retired member, a job and a post that tries to break the
 * document, on standard output and in a file, and what the command refuses.
 */
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import type { BoardRuntime } from "../board/board.js";
import { BoardHub } from "../board/hub.js";
import { BoardStore } from "../board/store.js";
import { DaemonHandler, type DaemonControl } from "../daemon/handler.js";
import { ThreadRegistry } from "../daemon/registry.js";
import { statePaths } from "../paths.js";
import { serveConnection } from "../rpc/server.js";
import { listenUnix, type UnixServer } from "../rpc/unix.js";
import { main } from "./cli.js";

let home: string;
let work: string;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;
let server: UnixServer;
let savedHome: string | undefined;

beforeEach(async () => {
  home = await mkdtemp("/tmp/daemon-export-"); // short: a socket's path is limited to 108 bytes
  work = join(home, "work");
  const paths = statePaths(home);
  await mkdir(paths.stateDir, { recursive: true });
  await mkdir(work);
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
  await hub.jobs.close("system", "the test is over");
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

/** A heading line, then a code fence that is never closed. */
const HOSTILE = "# Done\n\nIt builds:\n\n```\nnpm run build";

/**
 * b1: the human pins a rule in #general and supersedes it; the lead makes #auth; the worker is
 * woken there, runs one command as a job, posts the hostile body and is retired, which the board
 * notes in a post of its own: six posts. Only the worker calls the model: three calls in one run.
 */
async function busyBoard(): Promise<BoardRuntime> {
  const b = hub.create({ cwd: work, lead: false, title: "Login fix" });
  b.addMember({ handle: "lead", permission: "orchestrator" });
  b.addMember({ handle: "w1", permission: "worker", owner: "lead" });
  expect((await cli("post", "b1", "--thread", "general", "--wake", "none", "--pin", "--", "Never push.")).out).toBe("#5 posted in t2, pinned; woke nobody");
  expect((await cli("post", "b1", "--thread", "general", "--wake", "none", "--pin", "--supersedes", "5", "--", "Never push to main.")).out).toBe("#6 posted in t2, pinned; #5 is superseded; woke nobody");
  expect((await cli("board", "thread", "new", "b1", "auth", "--title", "Auth work", "--participants", "lead,w1")).code).toBe(0);
  fake.enqueue(
    { toolCalls: [{ id: "build", name: "shell", arguments: { command: "echo built | cat" } }], usage: { prompt_tokens: 1200, completion_tokens: 30, cost: 0.25 } },
    { toolCalls: [{ id: "say", name: "board_post", arguments: { thread: "auth", body: HOSTILE, wake: [], kind: "finding" } }] },
    { text: "done" },
  );
  expect((await cli("post", "b1", "--thread", "auth", "--wake", "w1", "--", "w1: run the build.")).out).toBe("#8 posted in t3; woke @w1");
  expect((await cli("board", "wait", "b1")).code).toBe(0);
  expect((await cli("post", "b1", "--thread", "auth", "--wake", "none", "--", "Thanks.")).out).toBe("#12 posted in t3; woke nobody");
  expect((await cli("member", "retire", "b1", "w1")).out).toBe("retired @w1");
  return b;
}

/** The document with its times and the job's time made the same on every run. */
const steady = (text: string): string => text.replace(/\d{4}-\d\d-\d\d \d\d:\d\d/g, "<time>").replace(/\| \d+\.\ds \|$/gm, "| <s> |");

const EXPECTED = (cwd: string): string =>
  [
    "# Login fix",
    "",
    "- Board: b1",
    `- Working folder: \`${cwd}\``,
    "- Created: <time>",
    "- Last event: <time>",
    "- Archived: no",
    "",
    "## Members",
    "",
    "| Member | Role | Driver | Model | Retired | Runs | Model calls | Input | Cache write | Cache read | Output | Cost |",
    "| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    "| @lead | orchestrator | daemon | `fake/fake-model` | no | 0 | 0 | 0 | 0 | 0 | 0 | $0.0000 |",
    "| @w1 | worker | daemon | `fake/fake-model` | yes | 1 | 3 | 1,220 | 0 | 0 | 40 | $0.2500 |",
    "| Total |  |  |  |  | 1 | 3 | 1,220 | 0 | 0 | 40 | $0.2500 |",
    "",
    "## Dossier",
    "",
    "The posts pinned now, oldest first, each as the members are given it.",
    "",
    "```text",
    "#general · post 6 · @human · pinned · supersedes #5",
    "Never push to main.",
    "```",
    "",
    "## Thread #general",
    "",
    "### #5 @human · <time> · superseded by #6",
    "",
    "```text",
    "Never push.",
    "```",
    "",
    "### #6 @human · <time> · pinned · supersedes #5",
    "",
    "```text",
    "Never push to main.",
    "```",
    "",
    "## Thread #auth: Auth work (archived)",
    "",
    "### #8 @human · <time> · woke @w1",
    "",
    "```text",
    "w1: run the build.",
    "```",
    "",
    "### #11 @w1 · <time> · finding",
    "",
    "````text",
    "# Done",
    "",
    "It builds:",
    "",
    "```",
    "npm run build",
    "````",
    "",
    "### #12 @human · <time>",
    "",
    "```text",
    "Thanks.",
    "```",
    "",
    // The board's own note of the retire.
    "### #14 @system · <time> · system",
    "",
    "```text",
    "retired @w1 · by @human",
    "```",
    "",
    "## Thread #main",
    "",
    "No posts.",
    "",
    "## Jobs",
    "",
    "| Job | Member | Command | Ended | Exit code | Time |",
    "| --- | --- | --- | --- | ---: | ---: |",
    "| j1 | @w1 | `echo built \\| cat` | exited | 0 | <s> |",
  ].join("\n");

it("prints the whole board as Markdown, and the same for the board once it is archived", { timeout: 60_000 }, async () => {
  const b = await busyBoard();
  // The retire of its only worker archived #auth by itself.
  expect(b.fold.threads.get(3)?.archived).toBe(true);
  const r = await cli("board", "export", "b1");
  expect({ code: r.code, err: r.err }).toEqual({ code: 0, err: "" });
  expect(steady(r.out)).toBe(EXPECTED(work));
  // Its numbers are the ledger's, as `daemon board cost` prints them: calls, input, cache write, cache read, output, cost.
  const cost = (await cli("board", "cost", "b1")).out.split("\n").find((l) => l.startsWith("b1 "))!.trim().split(/ {2,}/);
  expect([cost[2], cost[7], cost[8], cost[9], cost[10], cost[11]]).toEqual(["3", "1,220", "0", "0", "40", "$0.2500"]);
  // Nothing of the job's output, its log or the daemon's state folder is in it.
  expect(r.out).not.toContain("built\n");
  expect(r.out).not.toContain(statePaths(home).stateDir);

  expect((await cli("board", "archive", "b1")).code).toBe(0);
  const archived = await cli("board", "export", "b1");
  expect({ code: archived.code, err: archived.err }).toEqual({ code: 0, err: "" });
  expect(steady(archived.out)).toBe(EXPECTED(work).replace("- Archived: no", "- Archived: yes"));
});

it("--out writes the document to a file of mode 0600, and replaces a file that is there only with --force", { timeout: 60_000 }, async () => {
  await busyBoard();
  const printed = (await cli("board", "export", "b1")).out;
  const file = join(home, "board.md");
  expect(await cli("board", "export", "b1", "--out", file)).toEqual({ code: 0, out: `b1 exported to ${file}: 6 posts`, err: "" });
  expect(readFileSync(file, "utf8")).toBe(`${printed}\n`);
  expect(statSync(file).mode & 0o777).toBe(0o600);

  // A file that is there, and that others may read, is left as it is.
  writeFileSync(file, "mine\n");
  chmodSync(file, 0o644);
  expect(await cli("board", "export", "b1", "--out", file)).toEqual({ code: 1, out: "", err: `daemon board export: ${file} exists; give --force to replace it` });
  expect(readFileSync(file, "utf8")).toBe("mine\n");
  expect(statSync(file).mode & 0o777).toBe(0o644);

  expect(await cli("board", "export", "b1", "--force", `--out=${file}`)).toEqual({ code: 0, out: `b1 exported to ${file}: 6 posts`, err: "" });
  expect(readFileSync(file, "utf8")).toBe(`${printed}\n`);
  expect(statSync(file).mode & 0o777).toBe(0o600);

  // A device is written to and its mode is left alone.
  const before = statSync("/dev/null").mode;
  expect(await cli("board", "export", "b1", "--force", "--out", "/dev/null")).toEqual({ code: 0, out: "b1 exported to /dev/null: 6 posts", err: "" });
  expect(statSync("/dev/null").mode).toBe(before);

  // A folder that is not there: nothing is written.
  const lost = join(home, "none", "board.md");
  const failed = await cli("board", "export", "b1", "--out", lost);
  expect({ code: failed.code, out: failed.out }).toEqual({ code: 1, out: "" });
  expect(failed.err).toMatch(new RegExp(`^daemon board export: cannot write ${lost}: ENOENT`));
  expect(existsSync(lost)).toBe(false);
});

it("reads a board of more events than one call returns, and counts one post as one post", async () => {
  const b = hub.create({ cwd: work, lead: false });
  b.addMember({ handle: "lead", permission: "orchestrator" });
  const one = join(home, "one.md");
  b.post({ author: "lead", thread: 2, body: "post 1", wake: [] });
  expect(await cli("board", "export", "b1", "--out", one)).toEqual({ code: 0, out: `b1 exported to ${one}: 1 post`, err: "" });
  for (let i = 2; i <= 620; i++) b.post({ author: "lead", thread: 2, body: `post ${i}`, wake: [] });
  const r = await cli("board", "export", "b1");
  expect(r.code).toBe(0);
  const heads = r.out.split("\n").filter((l) => l.startsWith("### #"));
  expect(heads).toHaveLength(620);
  // Three events come before the first post: 623 events, which is more than the 500 of one call.
  expect(b.fold.head).toBe(623);
  expect(heads[0]).toMatch(/^### #4 @lead · /);
  expect(heads[619]).toMatch(/^### #623 @lead · /);
  // The last post, then the thread that has none.
  expect(r.out.endsWith("```text\npost 620\n```\n\n## Thread #main\n\nNo posts.")).toBe(true);
  const all = join(home, "all.md");
  expect((await cli("board", "export", "b1", "--out", all)).out).toBe(`b1 exported to ${all}: 620 posts`);
});

it("refuses a board that is not there and a command line it cannot read", async () => {
  expect(await cli("board", "export", "b9")).toEqual({ code: 1, out: "", err: "ENOTFOUND: board b9 not found" });
  const file = join(home, "none.md");
  expect((await cli("board", "export", "b9", "--out", file)).code).toBe(1);
  expect(existsSync(file)).toBe(false);

  const usage: [string[], string][] = [
    [[], "board export needs a board id, such as b1"],
    [["x"], "not a board id: x"],
    [["b1", "b2"], "unexpected argument b2"],
    [["b1", "--out"], "--out needs a value"],
    [["b1", "--force"], "--force goes with --out"],
    [["b1", "--json"], "unknown flag --json"],
    [["b1", "--no-traces-note"], "unknown flag --no-traces-note"],
  ];
  for (const [args, message] of usage) {
    expect(await cli("board", "export", ...args), args.join(" ")).toEqual({ code: 2, out: "", err: `daemon: ${message}\nrun "daemon --help" for usage` });
  }
  expect(await cli("board")).toEqual({ code: 2, out: "", err: `daemon: board needs a command: new, list, show, watch, wait, cost, export, branches, changes, diff, budget, merge, recipe, check, pin, unpin or thread\nrun "daemon --help" for usage` });
  expect((await cli("--help")).out).toContain("daemon board export <board> [--out <file> [--force]]");
});
