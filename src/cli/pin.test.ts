/**
 * Part 8c, H. The human pins a post as it posts it, and pins or unpins a post later: through the
 * RPC (`board.post` with `pinned` or `supersedes`, and `board.pin`) and through the CLI
 * (`daemon post --pin` or `--supersedes`, `daemon board pin` and `unpin`), against the daemon's
 * handler on its socket. The pins are the human's: only the human takes them out.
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
import { main } from "./cli.js";

let home: string;
let paths: StatePaths;
let store: BoardStore;
let hub: BoardHub;
let server: UnixServer;
let savedHome: string | undefined;

beforeEach(async () => {
  // A short folder: a socket's path is limited to 108 bytes.
  home = await mkdtemp("/tmp/daemon-pin-");
  paths = statePaths(home);
  await mkdir(paths.stateDir, { recursive: true });
  await mkdir(join(home, "work"));
  store = BoardStore.open(paths.db);
  const model: ResolvedModel = { id: "fake/fake-model", provider: { id: "fake", url: "http://127.0.0.1:9" }, upstream: "fake-model" };
  hub = new BoardHub({ ...NO_WAKE_DELAY, store, paths, logMessage: () => {}, resolveModel: () => model });
  const control: DaemonControl = { info: { version: "t", build: "t", pid: 1, started_ms: Date.now() }, connections: 0, stopping: false, shutdown: () => {} };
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

/** A board with a lead; no post here wakes anyone, so nothing runs. */
function board(): BoardRuntime {
  const b = hub.create({ cwd: join(home, "work"), lead: false });
  b.addMember({ handle: "lead", permission: "orchestrator", model: "fake/fake-model" });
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

const dossier = (b: BoardRuntime): number[] => b.fold.dossier.map((p) => p.seq);

describe("H. the human's pins, through the RPC and the CLI", () => {
  it("RPC: board.post pins or supersedes as it posts; board.pin pins and unpins later", async () => {
    const b = board();
    const rule = (await call("board.post", { board: b.id, thread: "general", body: "Never push.", wake: [], pinned: true }))["seq"] as number;
    expect(dossier(b)).toEqual([rule]);
    expect(b.fold.humanPins.has(rule)).toBe(true);
    const later = b.post({ author: "lead", thread: "general", body: "Plan: three steps.", wake: [] }).seq;
    expect(await call("board.pin", { board: b.id, seq: later })).toEqual({ seq: b.fold.head, target: later, pinned: true });
    expect(dossier(b)).toEqual([rule, later]);
    expect(b.fold.humanPins.has(later)).toBe(true); // pinned by the human: the lead may not take it out
    const got = await call("board.get", { board: b.id, posts: 10 });
    expect((got["posts"] as { seq: number; pinned: boolean }[]).filter((p) => p.pinned).map((p) => p.seq)).toEqual([rule, later]);
    // The dossier is given only when asked for: whole and oldest first, also with no post asked for.
    expect("dossier" in got).toBe(false);
    const asked = await call("board.get", { board: b.id, posts: 0, dossier: true });
    expect(asked["posts"]).toEqual([]);
    expect(asked["dossier"]).toEqual([
      expect.objectContaining({ seq: rule, author: "human", body: "Never push.", pinned: true, superseded_by: null }),
      expect.objectContaining({ seq: later, author: "lead", body: "Plan: three steps.", pinned: true }),
    ]);

    expect(await call("board.pin", { board: b.id, seq: later, pinned: false })).toMatchObject({ target: later, pinned: false });
    const fixed = (await call("board.post", { board: b.id, thread: "general", body: "Never push to main.", wake: [], supersedes: rule, pinned: true }))["seq"] as number;
    expect(dossier(b)).toEqual([fixed]);
    expect(b.fold.postAt(rule)).toMatchObject({ pinned: false, superseded_by: fixed });
    expect(store.readBoard(b.id, 0).map((e) => (e["event"] as { type: string }).type).filter((t) => t === "pin_changed")).toHaveLength(2);
    // What was unpinned or superseded has left the dossier that board.get gives; an empty one is an empty list.
    expect(((await call("board.get", { board: b.id, posts: 0, dossier: true }))["dossier"] as { seq: number }[]).map((p) => p.seq)).toEqual([fixed]);
    await call("board.pin", { board: b.id, seq: fixed, pinned: false });
    expect((await call("board.get", { board: b.id, posts: 0, dossier: true }))["dossier"]).toEqual([]);
    await call("board.pin", { board: b.id, seq: fixed });

    await expect(call("board.pin", { board: b.id, seq: 999 })).rejects.toMatchObject({ code: code.REFUSED, message: "EINVALID: there is no post #999 on b1" });
    await expect(call("board.pin", { board: b.id, seq: rule })).rejects.toMatchObject({
      code: code.REFUSED,
      message: `EINVALID: #${rule} was superseded by #${fixed}, and a superseded post is neither pinned nor unpinned: pin #${fixed} instead`,
    });
  });

  it("CLI: daemon post --pin and --supersedes, daemon board pin and unpin, and what watch and show print of them", async () => {
    const b = board();
    const posted = await cli("post", "b1", "--thread", "general", "--wake", "none", "--pin", "--", "Never push.");
    expect(posted).toMatchObject({ code: 0, out: expect.stringMatching(/^#(\d+) posted in t2, pinned; woke nobody$/) });
    const rule = Number(/^#(\d+)/.exec(posted.out)![1]);
    expect(dossier(b)).toEqual([rule]);

    const plan = b.post({ author: "lead", thread: "general", body: "Plan: three steps.", wake: [] }).seq;
    expect(await cli("board", "pin", "b1", String(plan))).toEqual({ code: 0, out: `#${plan} pinned: every member is given it`, err: "" });
    expect(dossier(b)).toEqual([rule, plan]);
    expect(b.fold.humanPins.has(plan)).toBe(true);
    expect(await cli("board", "unpin", "b1", String(plan))).toEqual({ code: 0, out: `#${plan} unpinned`, err: "" });
    expect(dossier(b)).toEqual([rule]);

    const replaced = await cli("post", "b1", "--thread", "general", "--wake", "none", "--supersedes", String(rule), "--", "Never push to main.");
    expect(replaced).toMatchObject({ code: 0, out: expect.stringMatching(new RegExp(`^#(\\d+) posted in t2; #${rule} is superseded; woke nobody$`)) });
    const fixed = Number(/^#(\d+)/.exec(replaced.out)![1]);
    expect(dossier(b)).toEqual([]);

    // Refused by the board, and the command line's own mistakes.
    expect(await cli("board", "pin", "b1", String(rule))).toEqual({
      code: 1,
      out: "",
      err: `EINVALID: #${rule} was superseded by #${fixed}, and a superseded post is neither pinned nor unpinned: pin #${fixed} instead`,
    });
    expect(await cli("board", "pin", "b1")).toMatchObject({ code: 2, err: expect.stringContaining("board pin needs a post's seq, such as 7") });
    expect(await cli("post", "b1", "--supersedes", "x", "--", "hi")).toMatchObject({ code: 2, err: expect.stringContaining("not a post's seq: x") });

    const watch = await cli("board", "watch", "b1", "--no-follow");
    expect(watch.code).toBe(0);
    expect(watch.out).toContain(`[#general] @human · pinned\n    Never push.`);
    expect(watch.out).toContain(`@human pinned #${plan}`);
    expect(watch.out).toContain(`@human unpinned #${plan}`);
    expect(watch.out).toContain(`[#general] @human · supersedes #${rule}\n    Never push to main.`);
    const show = await cli("board", "show", "b1");
    expect(show.out).toContain(`#${rule} [#general] @human · superseded by #${fixed}\n`);
  });
});
