/**
 * The member API: HTTP and JSON on a Unix socket, for a member's own process. The run's token, in a
 * header, says who is calling; nothing in a path does.
 */
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import type { BoardRuntime } from "../board/board.js";
import { BoardHub } from "../board/hub.js";
import { BoardStore } from "../board/store.js";
import type { ResolvedModel } from "../config.js";
import { statePaths, type StatePaths } from "../paths.js";
import { MEMBER_TOKEN_HEADER, openMemberApi, type MemberApi } from "./member-api.js";
import { MemberTokens } from "./tokens.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";

let root: string;
let paths: StatePaths;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;
let api: MemberApi;
let tokens: MemberTokens;
let b: BoardRuntime;

function call(method: string, path: string, o: { token?: string; body?: string } = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath: api.socket, method, path, headers: { ...(o.token !== undefined ? { [MEMBER_TOKEN_HEADER]: o.token } : {}), ...(o.body !== undefined ? { "Content-Type": "application/json" } : {}) } },
      (res) => {
        let text = "";
        res.on("data", (d: Buffer) => (text += d.toString("utf8")));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text === "" ? null : JSON.parse(text) }));
      },
    );
    req.on("error", reject);
    req.end(o.body);
  });
}
const tool = (token: string, name: string, args: unknown): Promise<{ status: number; body: any }> => call("POST", `/v1/tools/${name}`, { token, body: JSON.stringify(args) });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "daemon-mapi-"));
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  const work = join(root, "work");
  await mkdir(work);
  fake = await startFakeModel();
  store = BoardStore.open(paths.db);
  hub = new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: () => {},
    resolveModel: (): ResolvedModel => ({ id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" }),
  });
  tokens = new MemberTokens();
  api = await openMemberApi({ socket: paths.memberSocket, board: (id) => hub.get(id), tokens, log: () => {} });
  b = hub.create({ cwd: work });
  b.addMember({ handle: "w1", permission: "worker", owner: "lead" });
});

afterEach(async () => {
  await api.close();
  await hub.interruptAll();
  hub.closeAll();
  store.close();
  await fake.close();
  await rm(root, { recursive: true, force: true });
});

describe("the member API", () => {
  it("listens on a socket only its owner can open, and removes it when closed", async () => {
    expect((await stat(paths.memberSocket)).mode & 0o777).toBe(0o600);
    expect(await call("GET", "/health")).toEqual({ status: 200, body: { ok: true } });
    await api.close();
    await expect(stat(paths.memberSocket)).rejects.toThrow(/ENOENT/);
    api = await openMemberApi({ socket: paths.memberSocket, board: (id) => hub.get(id), tokens, log: () => {} }); // for afterEach
  });

  it("needs the run's token, and forgets it when the run ends", async () => {
    expect((await call("GET", "/v1/me")).status).toBe(401);
    expect((await call("GET", "/v1/me", { token: "dhm_made-up" })).status).toBe(401);
    expect((await tool("dhm_made-up", "board_post", { thread: "general", body: "x", wake: [] })).status).toBe(401);
    const run = tokens.mint(b.id, "w1");
    expect((await call("GET", "/v1/me", { token: run.token })).status).toBe(200);
    run.revoke();
    const after = await call("GET", "/v1/me", { token: run.token });
    expect(after).toEqual({ status: 401, body: { message: "a member token is needed, and it is good only while its run lasts" } });
  });

  it("says who a token is, with the board tools of its role", async () => {
    const lead = tokens.mint(b.id, "lead");
    const w1 = tokens.mint(b.id, "w1");
    expect((await call("GET", "/v1/me", { token: lead.token })).body).toEqual({
      board: b.id,
      handle: "lead",
      permission: "orchestrator",
      tools: ["board_post", "board_read", "board_pass", "board_sql", "job_wait", "job_stop", "member_spawn", "member_retire", "thread", "skill"],
    });
    // A worker with no cheaper tier to spawn is offered no spawn tool.
    expect((await call("GET", "/v1/me", { token: w1.token })).body).toMatchObject({ handle: "w1", permission: "worker", tools: ["board_post", "board_read", "board_pass", "board_sql", "job_wait", "job_stop", "thread", "skill"] });
  });

  it("runs a board tool as the token's member, with the text a run would see", async () => {
    const w1 = tokens.mint(b.id, "w1");
    const posted = await tool(w1.token, "board_post", { thread: "general", body: "done:\n- `a.txt`", wake: [] });
    expect(posted.status).toBe(200);
    expect(posted.body).toEqual({ text: expect.stringMatching(/^posted #\d+/), is_error: false });
    const last = b.posts().at(-1)!;
    expect([last.author, last.body]).toEqual(["w1", "done:\n- `a.txt`"]);
    const read = await tool(w1.token, "board_read", {});
    expect(read.body.is_error).toBe(false);
    expect(read.body.text).toMatch(/a\.txt/);
    // A tool that ran and failed is a 200 with the error text, not an HTTP error.
    const bad = await tool(w1.token, "board_post", { thread: "no-such-thread", body: "x", wake: [] });
    expect(bad.status).toBe(200);
    expect(bad.body.is_error).toBe(true);
    expect(await tool(w1.token, "board_post", { body: "no thread" })).toMatchObject({ status: 200, body: { is_error: true, text: expect.stringMatching(/^EINVALID/) } });
  });

  it("refuses a tool the member's role is not offered", async () => {
    const w1 = tokens.mint(b.id, "w1");
    const lead = tokens.mint(b.id, "lead");
    const members = b.fold.members.size;
    const refused = await tool(w1.token, "member_spawn", { brief: "x" });
    expect(refused).toEqual({ status: 403, body: { message: "member_spawn is not one of your board tools (board_post, board_read, board_pass, board_sql, job_wait, job_stop, thread, skill)" } });
    expect((await tool(w1.token, "desktop_screenshot", {})).status).toBe(403); // not given the desktop
    expect(b.fold.members.size).toBe(members);
    // The lead has it.
    const spawned = await tool(lead.token, "member_spawn", { brief: "a task" });
    expect(spawned.body).toMatchObject({ is_error: false, text: expect.stringMatching(/^spawned @w2/) });
  });

  it("answers a request it cannot serve with a status and a message", async () => {
    const w1 = tokens.mint(b.id, "w1");
    expect((await call("GET", "/v1/nope", { token: w1.token })).status).toBe(404);
    expect((await call("GET", "/v1/tools/board_read", { token: w1.token })).status).toBe(405);
    expect((await call("POST", "/v1/me", { token: w1.token })).status).toBe(405);
    expect(await call("POST", "/v1/tools/board_read", { token: w1.token, body: "{not json" })).toMatchObject({ status: 400, body: { message: expect.stringMatching(/one JSON object/) } });
    expect((await call("POST", "/v1/tools/board_read", { token: w1.token, body: "[1]" })).status).toBe(400);
    expect((await call("POST", "/v1/tools/board_read", { token: w1.token })).body.is_error).toBe(false); // no body: no arguments
    expect((await call("POST", "/v1/tools/board_read", { token: w1.token, body: "x".repeat(17 * 1024 * 1024) })).status).toBe(413);
  });

  it("serves the shell route only with POST and a run's token, and starts nothing for a member that is in no run", async () => {
    const w1 = tokens.mint(b.id, "w1");
    expect((await call("GET", "/v1/shell", { token: w1.token })).status).toBe(405);
    expect((await call("POST", "/v1/shell", { body: JSON.stringify({ command: "true" }) })).status).toBe(401);
    expect((await call("POST", "/v1/shell", { token: w1.token, body: "not json" })).status).toBe(400);
    // A token, but no run of the member: the same text a run would see, and no job.
    expect(await call("POST", "/v1/shell", { token: w1.token, body: JSON.stringify({ command: "touch ran" }) })).toEqual({
      status: 200,
      body: { text: "EINVALID: @w1 has no run, and a command is run only during one", is_error: true },
    });
    expect(store.boardEnvelopes(b.id).some((e) => e.event.type === "job_spawned")).toBe(false);
    // A stop reaches the board for every member, whatever its tool for it is called: here there is no such job.
    expect(await tool(w1.token, "job_stop", { job: "j7" })).toEqual({ status: 200, body: { text: `ENOTFOUND: no job j7 on b${b.id}`, is_error: true } });
    expect(await tool(w1.token, "job_stop", { job: "seven" })).toEqual({ status: 200, body: { text: 'EINVALID: "seven" is not a job id: a job id looks like j3', is_error: true } });
  });

  it("gives a token no way to act on another board", async () => {
    const other = hub.create({ cwd: join(root, "work"), lead: false });
    other.addMember({ handle: "w1", permission: "worker" });
    const mine = tokens.mint(b.id, "w1");
    await tool(mine.token, "board_post", { thread: "general", body: "only here", wake: [] });
    expect(other.posts().some((p) => p.body === "only here")).toBe(false);
    expect(b.posts().some((p) => p.body === "only here")).toBe(true);
    expect((await call("GET", "/v1/me", { token: mine.token })).body.board).toBe(b.id);
  });
});
