/**
 * Part 9a, A and D. The human's own Claude Code session on a board: the session plugin attaches it
 * through the member API with the owner token, and it becomes a client member there, which no
 * driver runs. A: which board, thread and handle an attach gives. D: what the session's routes
 * refuse (no token, a member's token, a tool the session is not offered, a handle that is not a
 * client of the board), and that the owner token opens none of a member's routes.
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import { BoardHub } from "../board/hub.js";
import { BoardStore } from "../board/store.js";
import type { ResolvedModel } from "../config.js";
import { statePaths, type StatePaths } from "../paths.js";
import { MEMBER_TOKEN_HEADER, openMemberApi, type MemberApi } from "./member-api.js";
import { attachSession } from "./session.js";
import { MemberTokens, ownerToken } from "./tokens.js";

let root: string;
let work: string;
let paths: StatePaths;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;
let api: MemberApi;
let tokens: MemberTokens;
let owner: string;

function call(method: string, path: string, o: { bearer?: string; member?: string; body?: unknown } = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (o.bearer !== undefined) headers["Authorization"] = `Bearer ${o.bearer}`;
    if (o.member !== undefined) headers[MEMBER_TOKEN_HEADER] = o.member;
    if (o.body !== undefined) headers["Content-Type"] = "application/json";
    const req = request({ socketPath: api.socket, method, path, headers }, (res) => {
      let text = "";
      res.on("data", (d: Buffer) => (text += d.toString("utf8")));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text === "" ? null : JSON.parse(text) }));
    });
    req.on("error", reject);
    req.end(o.body === undefined ? undefined : JSON.stringify(o.body));
  });
}
/** `bearer`: the token sent as `Authorization: Bearer`; null sends none. */
const attach = (body: unknown, bearer: string | null = owner): Promise<{ status: number; body: any }> =>
  call("POST", "/v1/session/attach", { ...(bearer !== null ? { bearer } : {}), body });
const clientTool = (board: number, handle: string, name: string, args: unknown, bearer: string | null = owner): Promise<{ status: number; body: any }> =>
  call("POST", `/v1/boards/b${board}/tools/${name}?handle=${encodeURIComponent(handle)}`, { ...(bearer !== null ? { bearer } : {}), body: args });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "daemon-sess-"));
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  work = join(root, "work");
  await mkdir(work);
  fake = await startFakeModel();
  // A clock that moves a millisecond at each write: which board was written to last is never a tie.
  let clock = Date.now();
  store = BoardStore.open(paths.db, { now: () => (clock += 1) });
  hub = new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: () => {},
    resolveModel: (): ResolvedModel => ({ id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" }),
  });
  tokens = new MemberTokens();
  owner = ownerToken(paths.stateDir);
  api = await openMemberApi({ socket: paths.memberSocket, board: (id) => hub.get(id), tokens, ownerToken: owner, attach: (req) => attachSession(hub, req), log: () => {} });
});

afterEach(async () => {
  await api.close();
  await hub.interruptAll();
  hub.closeAll();
  store.close();
  await fake.close();
  await rm(root, { recursive: true, force: true });
});

describe("A: a session attaches to a board as a client", () => {
  it("makes a board in a folder that has none, and lands on #main as @claude", async () => {
    const r = await attach({ cwd: work, session_id: "s1" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ handle: "claude", thread: { id: 1, slug: "main" } });
    const b = hub.get(r.body.board);
    expect(b.fold.cwd).toBe(work);
    // No lead: the session starts the members it wants.
    expect(b.members().map((m) => [m.handle, m.permission, m.driver, m.owner])).toEqual([["claude", "client", null, null]]);
    expect(r.body.head_seq).toBe(b.fold.head);
  });

  it("finds the project's newest board that is not archived, from the project's root or a folder below it", async () => {
    const older = hub.create({ cwd: work, lead: false });
    const newer = hub.create({ cwd: work, lead: false });
    const archived = hub.create({ cwd: work, lead: false });
    await archived.archive("human");
    hub.create({ cwd: tmpdir(), lead: false }); // another folder's board
    expect((await attach({ cwd: work })).body.board).toBe(newer.id);
    // A post makes the older board the newest one.
    older.post({ author: "human", thread: "general", body: "back to this one", wake: [] });
    expect((await attach({ cwd: work })).body.board).toBe(older.id);
    // A folder below a repository's root finds the board of its root.
    execFileSync("git", ["init", "-q", work]);
    await mkdir(join(work, "src", "deep"), { recursive: true });
    expect((await attach({ cwd: join(work, "src", "deep") })).body.board).toBe(older.id);
  });

  it("attaches to the board and the thread it names, and asks for a new board only when told to", async () => {
    const b = hub.create({ cwd: work, lead: false });
    expect((await attach({ cwd: work, board: `b${b.id}`, thread: "general" })).body).toMatchObject({ board: b.id, thread: { id: 2, slug: "general" } });
    expect((await attach({ cwd: work, board: b.id, thread: "t1" })).body).toMatchObject({ board: b.id, thread: { id: 1, slug: "main" } });
    const fresh = await attach({ cwd: work, new_board: true, title: "another" });
    expect(fresh.body.board).not.toBe(b.id);
    expect(hub.get(fresh.body.board).fold.title).toBe("another");
  });

  it("is the same member for every session that asks for its handle, and the next free one when a member that is no client has it", async () => {
    const b = hub.create({ cwd: work, lead: false });
    expect((await attach({ cwd: work })).body.handle).toBe("claude");
    expect((await attach({ cwd: work })).body.handle).toBe("claude");
    expect(b.members().filter((m) => m.permission === "client")).toHaveLength(1);
    // A worker that has the handle keeps it; the session gets the next one.
    b.addMember({ handle: "ann", permission: "worker", model: "fake/fake-model" });
    expect((await attach({ cwd: work, handle: "ann" })).body.handle).toBe("ann-2");
    // A retired client's handle is never taken again.
    await b.retire("claude", "human");
    expect((await attach({ cwd: work, handle: "claude" })).body.handle).toBe("claude-2");
    expect(b.members().filter((m) => m.permission === "client" && m.status.state !== "retired").map((m) => m.handle)).toEqual(["ann-2", "claude-2"]);
  });

  it("refuses a board or a thread that is not there, and adds no member for it", async () => {
    const b = hub.create({ cwd: work, lead: false });
    const gone = await attach({ cwd: work, board: "b99" });
    expect(gone.status).toBe(404);
    expect(gone.body.message).toMatch(/board b99 not found/);
    const noThread = await attach({ cwd: work, board: b.id, thread: "nope" });
    expect(noThread.status).toBe(404);
    expect(noThread.body.message).toMatch(/no thread nope/);
    expect(b.members()).toEqual([]);
    const archived = hub.create({ cwd: work, lead: false });
    await archived.archive("human");
    expect((await attach({ cwd: work, board: archived.id })).body.message).toMatch(/archived/);
    expect((await attach({ cwd: "relative/path" })).status).toBe(400);
    expect((await attach({ cwd: join(work, "missing") })).status).toBe(400);
  });

  it("posts in any thread, as the human does, and is woken only by a post that names it", async () => {
    const r = await attach({ cwd: work });
    const b = hub.get(r.body.board);
    b.addMember({ handle: "lead", permission: "orchestrator", model: "fake/fake-model" });
    // #main is the human's and the lead's; the session posts there all the same.
    const posted = await clientTool(b.id, "claude", "board_post", { thread: "main", body: "from the session", wake: [] });
    expect(posted.body).toEqual({ text: expect.stringMatching(/^posted #\d+ in #main \(t1\); woke nobody$/), is_error: false });
    expect(b.posts().at(-1)).toMatchObject({ author: "claude", thread: 1, body: "from the session" });
  });
});

describe("D: what the session's routes refuse", () => {
  it("takes only the owner token: no token and a member's token are refused", async () => {
    const b = hub.create({ cwd: work });
    const r = await attach({ cwd: work });
    expect((await attach({ cwd: work }, null)).status).toBe(401);
    expect((await attach({ cwd: work }, "dho_made-up")).status).toBe(401);
    const run = tokens.mint(b.id, "lead");
    // A member's token, as a member sends it and as a bearer token.
    expect((await call("POST", "/v1/session/attach", { member: run.token, body: { cwd: work } })).status).toBe(401);
    expect((await attach({ cwd: work }, run.token)).status).toBe(401);
    expect((await clientTool(b.id, r.body.handle, "board_read", {}, run.token)).status).toBe(401);
    expect((await call("POST", `/v1/boards/b${b.id}/tools/board_read?handle=claude`, { member: run.token, body: {} })).status).toBe(401);
    // And the owner token is no member's token.
    expect((await call("GET", "/v1/me", { member: owner })).status).toBe(401);
    expect((await call("GET", "/v1/me", { bearer: owner })).status).toBe(401);
  });

  it("refuses a tool the session is not offered before it reads the body", async () => {
    const r = await attach({ cwd: work });
    for (const name of ["board_pass", "job_stop", "skill", "desktop_screenshot", "thread"]) {
      const refused = await clientTool(r.body.board, "claude", name, {});
      expect(refused.status, name).toBe(403);
      expect(refused.body.message).toMatch(new RegExp(`^${name} is not one of the session's board tools`));
    }
    expect((await call("POST", `/v1/boards/b${r.body.board}/tools/board_pass?handle=claude`, { bearer: owner, body: "not json at all" })).status).toBe(403);
  });

  it("refuses a handle that is not an active client of that board", async () => {
    const r = await attach({ cwd: work });
    const b = hub.get(r.body.board);
    b.addMember({ handle: "lead", permission: "orchestrator", model: "fake/fake-model" });
    const other = hub.create({ cwd: work, lead: false });
    for (const [board, handle] of [[b.id, "lead"], [b.id, "nobody"], [b.id, ""], [other.id, "claude"]] as const) {
      const refused = await clientTool(board, handle, "board_read", {});
      expect(refused.status, `${board} @${handle}`).toBe(403);
      expect(refused.body.message).toMatch(/is not a client of/);
    }
    await b.retire("claude", "human");
    expect((await clientTool(b.id, "claude", "board_read", {})).status).toBe(403);
    expect((await clientTool(99, "claude", "board_read", {})).status).toBe(404);
  });

  it("answers a tool that ran and failed as a member's is answered: 200 with the error text", async () => {
    const r = await attach({ cwd: work });
    const bad = await clientTool(r.body.board, "claude", "board_post", { thread: "no-such-thread", body: "x", wake: [] });
    expect(bad.status).toBe(200);
    expect(bad.body).toEqual({ text: expect.stringMatching(/^ENOTFOUND: no thread no-such-thread/), is_error: true });
  });
});
