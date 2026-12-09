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

  it("is offered exactly the session's tools, and a briefing that names only those", async () => {
    const r = await attach({ cwd: work });
    expect(r.body.tools.map((t: any) => t.name)).toEqual(["board_read", "board_sql", "board_post", "job_wait", "member_spawn", "member_retire", "thread"]);
    const post = r.body.tools.find((t: any) => t.name === "board_post");
    expect(post.parameters.required).toEqual(["body", "wake"]);
    expect(post.parameters.properties.thread.description).toMatch(/Default: your active thread/);
    expect(Object.keys(post.parameters.properties)).toContain("pin");
    const spawn = r.body.tools.find((t: any) => t.name === "member_spawn");
    expect(spawn.parameters.properties.permission).toEqual({ type: "string", enum: ["worker", "orchestrator"], description: expect.any(String) });
    expect(r.body.tools.find((t: any) => t.name === "thread").parameters.properties.action.enum).toEqual(["new", "rename", "archive", "join", "board_new", "board_switch"]);
    expect(r.body.tools.find((t: any) => t.name === "job_wait").description).not.toMatch(/sent to you as a message/);
    const briefing: string = r.body.briefing;
    expect(briefing).toMatch(new RegExp(`^You are @claude, the human's own Claude Code session on board b${r.body.board}, .* Its folder is ${work}\\. Your active thread is #main \\(t1\\)\\.`));
    const named = new Set([...briefing.matchAll(/\b(board_[a-z]+|job_[a-z]+|member_[a-z]+|skill|thread)\b/g)].map((m) => m[1]!));
    for (const name of named) expect(["board_read", "board_sql", "board_post", "job_wait", "member_spawn", "member_retire", "thread"], name).toContain(name);
    for (const absent of ["board_pass", "job_stop", "skill"]) expect(briefing).not.toContain(absent);
    // Joined to another thread, it says so.
    expect((await attach({ cwd: work, board: r.body.board, thread: "general" })).body.briefing).toMatch(/Your active thread is #general \(t2\)\./);
  });

  it("starts a worker or a lead with the human's rights, and retires any member", async () => {
    const r = await attach({ cwd: work });
    const b = hub.get(r.body.board);
    fake.enqueue({ text: "on it" });
    fake.enqueue({ text: "leading" });
    const worker = await clientTool(b.id, "claude", "member_spawn", { brief: "count the files" });
    expect(worker.body).toEqual({ text: expect.stringMatching(/^spawned @w1 \(fake\/fake-model\); brief posted #\d+ in #general$/), is_error: false });
    const lead = await clientTool(b.id, "claude", "member_spawn", { brief: "run this board", permission: "orchestrator" });
    expect(lead.body.text).toMatch(/^spawned @lead /);
    expect(b.members().filter((m) => m.permission !== "client").map((m) => [m.handle, m.permission, m.owner])).toEqual([["w1", "worker", "claude"], ["lead", "orchestrator", "claude"]]);
    // The brief is the session's post in #general, and wakes the new member.
    expect(b.posts().filter((p) => p.author === "claude").map((p) => [p.thread, p.body, p.wake])).toEqual([[2, "count the files", ["w1"]], [2, "run this board", ["lead"]]]);
    // A lead asks for a lead in vain: only the human, and its own session, start one.
    const run = tokens.mint(b.id, "lead");
    const asked = await call("POST", "/v1/tools/member_spawn", { member: run.token, body: { brief: "x", permission: "orchestrator" } });
    expect(asked.body).toEqual({ text: "EPERM: only the human starts a lead", is_error: true });
    run.revoke();
    // The session retires a lead too, which only the human may.
    expect((await clientTool(b.id, "claude", "member_retire", { handle: "lead" })).body).toEqual({ text: "retired @lead", is_error: false });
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

const poll = (board: number, handle: string, since: number, waitMs = 0): Promise<{ status: number; body: any }> =>
  call("GET", `/v1/boards/b${board}/events?handle=${handle}&since=${since}&wait_ms=${waitMs}`, { bearer: owner });

async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("B: the session's long poll, on the daemon's side", () => {
  it("gives the events after `since` at once, and of the posts only those that name the session in `wake`", async () => {
    const r = await attach({ cwd: work });
    const b = hub.get(r.body.board);
    b.addMember({ handle: "lead", permission: "orchestrator", model: "fake/fake-model" });
    const since = b.fold.head;
    const named = b.post({ author: "lead", thread: "general", body: "for the session", wake: ["claude"] });
    b.post({ author: "lead", thread: "general", body: "for nobody", wake: [] });
    b.post({ author: "lead", thread: "general", body: "for all", wake: ["all"] });
    b.post({ author: "claude", thread: "general", body: "the session's own", wake: ["lead"] });
    const got = await poll(b.id, "claude", since, 5_000);
    expect(got.status).toBe(200);
    expect(got.body.events.map((e: any) => e.seq)).toEqual([since + 1, since + 2, since + 3, since + 4]);
    expect(got.body).toMatchObject({ head_seq: b.fold.head, has_more: false, jobs_ended_for_handle: [] });
    expect(got.body.wakes_for_handle).toEqual([{ seq: named.seq, thread: 2, slug: "general", author: "lead", kind: "chat", body: "for the session" }]);
  });

  it("waits for the first event after `since`, and an empty poll returns after its wait with nothing", async () => {
    const r = await attach({ cwd: work });
    const b = hub.get(r.body.board);
    const head = b.fold.head;
    const t0 = Date.now();
    const empty = await poll(b.id, "claude", head, 300);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
    expect(empty.body).toEqual({ events: [], head_seq: head, has_more: false, wakes_for_handle: [], jobs_ended_for_handle: [] });
    const waiting = poll(b.id, "claude", head, 20_000);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const t1 = Date.now();
    b.post({ author: "human", thread: "main", body: "wake up", wake: ["claude"] });
    const got = await waiting;
    expect(Date.now() - t1).toBeLessThan(5_000);
    expect(got.body.wakes_for_handle.map((w: any) => w.body)).toEqual(["wake up"]);
    expect(got.body.head_seq).toBe(b.fold.head);
  });

  it("gives at most 500 events an answer, and the seq to go on from", async () => {
    const r = await attach({ cwd: work });
    const b = hub.get(r.body.board);
    const since = b.fold.head;
    for (let i = 0; i < 520; i++) b.post({ author: "human", thread: "general", body: `post ${i}`, wake: i === 510 ? ["claude"] : [] });
    const first = await poll(b.id, "claude", since);
    expect([first.body.events.length, first.body.has_more, first.body.head_seq, first.body.wakes_for_handle.length]).toEqual([500, true, since + 500, 0]);
    const second = await poll(b.id, "claude", first.body.head_seq);
    expect([second.body.events.length, second.body.has_more, second.body.head_seq]).toEqual([20, false, b.fold.head]);
    expect(second.body.wakes_for_handle.map((w: any) => w.body)).toEqual(["post 510"]);
  });

  it("gives the end of a job owed to the session, in the words a member is told it, and job_wait works for it", async () => {
    const r = await attach({ cwd: work });
    const b = hub.get(r.body.board);
    b.addMember({ handle: "w1", permission: "worker", model: "fake/fake-model" });
    const gate = join(root, "gate");
    const command = `while [ ! -e ${gate} ]; do sleep 0.05; done; echo finished`;
    const w1 = b.jobScope("w1");
    const job = w1.engine.start({ scope: w1.scope, book: w1.book, owner: "w1", command, cwd: work, foreground: false }).job;
    // The session waits on a member's job like a member does; a wait that ends first owes it nothing.
    const waited = await clientTool(b.id, "claude", "job_wait", { jobs: [`j${job.id}`], timeout: 200 });
    expect(waited.body.text).toMatch(/still running/);
    // The session runs no command on the daemon, so here it is made to join the job as a member
    // does by running the same command: then its end is owed to it.
    const mine = b.jobScope("claude");
    expect(mine.engine.start({ scope: mine.scope, book: mine.book, owner: "claude", command, cwd: work, foreground: false }).joined).toBe(true);
    const since = b.fold.head;
    const { writeFile } = await import("node:fs/promises");
    await writeFile(gate, "");
    await until(() => b.fold.endedJobs.has(job.id), "the job to end");
    const got = await poll(b.id, "claude", since, 5_000);
    expect(got.body.jobs_ended_for_handle).toEqual([{ seq: b.fold.endedJobs.get(job.id)!.seq, job: job.id, text: expect.stringMatching(new RegExp(`^Job j${job.id} has ended: .*which @w1 started and you joined\\.\nexit 0, `)) }]);
    expect(got.body.jobs_ended_for_handle[0].text).toMatch(/finished/);
    // Asked again from before it, the end is given again: the session's `since` is what moves.
    expect((await poll(b.id, "claude", since)).body.jobs_ended_for_handle).toHaveLength(1);
    expect((await poll(b.id, "claude", got.body.head_seq)).body.jobs_ended_for_handle).toEqual([]);
  });

  it("takes the owner token and a client of the board, and only GET", async () => {
    const r = await attach({ cwd: work });
    expect((await call("GET", `/v1/boards/b${r.body.board}/events?handle=claude&since=0`)).status).toBe(401);
    expect((await call("GET", `/v1/boards/b${r.body.board}/events?handle=lead&since=0`, { bearer: owner })).status).toBe(403);
    expect((await call("POST", `/v1/boards/b${r.body.board}/events?handle=claude&since=0`, { bearer: owner, body: {} })).status).toBe(405);
    expect((await call("GET", `/v1/boards/b${r.body.board}/events?handle=claude&since=-1`, { bearer: owner })).status).toBe(400);
    expect((await call("GET", `/v1/boards/b99/events?handle=claude&since=0`, { bearer: owner })).status).toBe(404);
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
    for (const name of ["board_pass", "job_stop", "skill", "desktop_screenshot"]) {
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
