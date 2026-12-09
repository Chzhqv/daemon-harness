/**
 * Part 9d, K. The human makes, renames and archives threads with the `thread` tool's rules and
 * messages: through the RPC (`board.thread`) and through the CLI (`daemon board thread new`,
 * `rename` and `archive`), against the daemon's handler on its socket. The CLI prints the tool's
 * reply; a refusal is the board's, and exits 1.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import type { BoardRuntime } from "../board/board.js";
import { BoardHub } from "../board/hub.js";
import { BoardStore } from "../board/store.js";
import type { ResolvedModel } from "../config.js";
import { DaemonHandler, type DaemonControl } from "../daemon/handler.js";
import { ThreadRegistry } from "../daemon/registry.js";
import { statePaths, type StatePaths } from "../paths.js";
import { code } from "../proto/rpc.js";
import { serveConnection } from "../rpc/server.js";
import { listenUnix, type UnixServer } from "../rpc/unix.js";
import { connectDaemon } from "./connect.js";
import { main } from "./main.js";

let home: string;
let paths: StatePaths;
let store: BoardStore;
let hub: BoardHub;
let server: UnixServer;
let savedHome: string | undefined;
/** Whether the daemon is stopping, as its control says. */
let stopping: boolean;

beforeEach(async () => {
  // A short folder: a socket's path is limited to 108 bytes.
  home = await mkdtemp("/tmp/daemon-thr-");
  paths = statePaths(home);
  await mkdir(paths.stateDir, { recursive: true });
  await mkdir(join(home, "work"));
  store = BoardStore.open(paths.db);
  const model: ResolvedModel = { id: "fake/fake-model", provider: { id: "fake", url: "http://127.0.0.1:9" }, upstream: "fake-model" };
  hub = new BoardHub({ ...NO_WAKE_DELAY, store, paths, logMessage: () => {}, resolveModel: () => model });
  stopping = false;
  const control: DaemonControl = {
    info: { version: "t", build: "t", pid: 1, started_ms: Date.now() },
    connections: 0,
    get stopping() {
      return stopping;
    },
    shutdown: () => {},
  };
  const handler = new DaemonHandler({ registry: new ThreadRegistry({ paths, logMessage: () => {} }), control, boards: { hub, store } });
  server = await listenUnix(paths.socket, (socket) => {
    serveConnection(socket, handler);
  });
  // The CLI finds the daemon's socket from HOME.
  savedHome = process.env["HOME"];
  process.env["HOME"] = home;
});

afterEach(async () => {
  if (savedHome === undefined) delete process.env["HOME"];
  else process.env["HOME"] = savedHome;
  await server.close();
  hub.closeAll();
  store.close();
  await rm(home, { recursive: true, force: true });
});

/** A board with a lead and its worker w1; nothing here wakes anyone, so nothing runs. */
function board(): BoardRuntime {
  const b = hub.create({ cwd: join(home, "work"), lead: false });
  b.addMember({ handle: "lead", permission: "orchestrator", model: "fake/fake-model" });
  b.addMember({ handle: "w1", permission: "worker", owner: "lead", model: "fake/fake-model" });
  return b;
}

async function call(method: string, params: unknown): Promise<Record<string, unknown>> {
  const { client } = await connectDaemon(paths);
  try {
    return (await client.callRaw(method, params)) as Record<string, unknown>;
  } finally {
    client.close();
  }
}

async function cli(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const exit = await main(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code: exit, out: out.join("\n"), err: err.join("\n") };
}

describe("K. the human's threads, through the RPC and the CLI", () => {
  it("RPC: board.thread makes, renames, archives and unarchives as the human; the board's refusals are its errors", async () => {
    const b = board();
    // The human is never listed among a thread's participants.
    expect(await call("board.thread", { board: b.id, action: "new", slug: "auth", participants: ["w1"], title: "Auth" })).toEqual({
      text: "created #auth (t3) — Auth · @w1",
      thread: { id: 3, slug: "auth", title: "Auth", created_by: "human", participants: ["w1"], archived: false },
    });
    expect(await call("board.thread", { board: b.id, action: "rename", thread: "t3" })).toMatchObject({ text: "renamed #auth (t3) · @w1", thread: { title: null } });
    expect(await call("board.thread", { board: b.id, action: "archive", thread: "auth" })).toMatchObject({ text: "archived #auth (t3) · @w1", thread: { archived: true } });
    expect(await call("board.thread", { board: b.id, action: "archive", thread: 3, archived: false })).toMatchObject({ text: "reopened #auth (t3) · @w1", thread: { archived: false } });
    expect(store.boardEnvelopes(b.id).slice(-4).map((e) => e.event.type)).toEqual(["thread_created", "thread_renamed", "thread_archived", "thread_reopened"]);

    await expect(call("board.thread", { board: b.id, action: "archive", thread: "general" })).rejects.toMatchObject({ code: code.REFUSED, message: "EINVALID: cannot archive the built-in thread t2" });
    await expect(call("board.thread", { board: b.id, action: "new", slug: "x" })).rejects.toMatchObject({
      code: code.REFUSED,
      message: 'EINVALID: thread action="new" requires `participants` (handles, or ["all"]).',
    });
    await expect(call("board.thread", { board: b.id, action: "rename", thread: "nope" })).rejects.toMatchObject({ code: code.BOARD_NOT_FOUND, message: expect.stringMatching(/^ENOTFOUND: no thread nope on b1/) });
    await expect(call("board.thread", { board: 99, action: "new", slug: "x", participants: "all" })).rejects.toMatchObject({ code: code.BOARD_NOT_FOUND });
    // A daemon that is stopping takes no new thread.
    stopping = true;
    await expect(call("board.thread", { board: b.id, action: "new", slug: "late", participants: "all" })).rejects.toMatchObject({ code: code.SHUTTING_DOWN });
    expect(b.threads().map((t) => t.slug)).toEqual(["main", "general", "auth"]);
  });

  it("CLI: daemon board thread new, rename and archive print the tool's reply; a refusal exits 1 with the board's message", async () => {
    const b = board();
    // --participants left out: everyone.
    expect(await cli("board", "thread", "new", "b1", "room")).toEqual({ code: 0, out: "created #room (t3) · everyone", err: "" });
    expect(b.threads().find((t) => t.slug === "room")).toMatchObject({ created_by: "human", participants: "all" });
    expect(await cli("board", "thread", "new", "b1", "auth", "--title", "Auth work", "--participants", "w1,lead")).toEqual({ code: 0, out: "created #auth (t4) — Auth work · @w1 @lead", err: "" });
    expect(await cli("board", "thread", "new", "b1", "hall", "--participants", "all")).toEqual({ code: 0, out: "created #hall (t5) · everyone", err: "" });
    expect(await cli("board", "thread", "rename", "b1", "auth", "--title", "Auth v2")).toEqual({ code: 0, out: "renamed #auth (t4) — Auth v2 · @w1 @lead", err: "" });
    // No --title: the title is cleared.
    expect(await cli("board", "thread", "rename", "b1", "t4")).toEqual({ code: 0, out: "renamed #auth (t4) · @w1 @lead", err: "" });
    expect(await cli("board", "thread", "archive", "b1", "auth")).toEqual({ code: 0, out: "archived #auth (t4) · @w1 @lead", err: "" });
    expect(b.threads().find((t) => t.slug === "auth")!.archived).toBe(true);
    expect(await cli("board", "thread", "archive", "b1", "4", "--unarchive")).toEqual({ code: 0, out: "reopened #auth (t4) · @w1 @lead", err: "" });
    expect(b.threads().find((t) => t.slug === "auth")).toMatchObject({ title: null, archived: false });

    // Refused by the board: exit 1 with its message, and nothing written.
    const head = b.fold.head;
    expect(await cli("board", "thread", "archive", "b1", "main")).toEqual({ code: 1, out: "", err: "EINVALID: cannot archive the built-in thread t1" });
    expect(await cli("board", "thread", "new", "b1", "auth")).toEqual({ code: 1, out: "", err: "EINVALID: thread `auth` already exists on board b1" });
    expect(await cli("board", "thread", "new", "b1", "Bad")).toEqual({ code: 1, out: "", err: "EINVALID: invalid thread slug `Bad`: must match [a-z0-9][a-z0-9_-]{0,31}" });
    expect(await cli("board", "thread", "new", "b1", "x", "--participants", "w9")).toEqual({ code: 1, out: "", err: "EINVALID: unknown participant @w9; active handles: @human, @lead, @w1" });
    expect(b.fold.head).toBe(head);
    // The command line's own mistakes: exit 2.
    expect(await cli("board", "thread")).toMatchObject({ code: 2, err: expect.stringContaining("board thread needs an action: new, rename or archive") });
    expect(await cli("board", "thread", "new", "b1")).toMatchObject({ code: 2, err: expect.stringContaining("board thread new needs the thread's slug") });
    expect(await cli("board", "thread", "archive", "b1")).toMatchObject({ code: 2, err: expect.stringContaining("board thread archive needs the thread") });
    expect(await cli("board", "thread", "close", "b1", "auth")).toMatchObject({ code: 2, err: expect.stringContaining("unknown board thread action close") });

    // What watch prints of them.
    const watch = await cli("board", "watch", "b1", "--no-follow");
    expect(watch.code).toBe(0);
    expect(watch.out).toMatch(/^#\d+ thread #auth created by @human$/m);
    expect(watch.out).toMatch(/^#\d+ thread #auth renamed "Auth v2"$/m);
    expect(watch.out).toMatch(/^#\d+ thread #auth title cleared$/m);
    expect(watch.out).toMatch(/^#\d+ thread #auth archived$/m);
    expect(watch.out).toMatch(/^#\d+ thread #auth reopened$/m);
  });
});
