/** `daemon attention` and `daemon attention clear`, through the CLI against the daemon's handler. */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import { BoardHub } from "../board/hub.js";
import { BoardStore } from "../board/store.js";
import { DaemonHandler, type DaemonControl } from "../daemon/handler.js";
import { ThreadRegistry } from "../daemon/registry.js";
import { statePaths } from "../paths.js";
import { AttentionItemSchema, type AttentionItem } from "../proto/board.js";
import { serveConnection } from "../rpc/server.js";
import { listenUnix, type UnixServer } from "../rpc/unix.js";
import { main } from "./cli.js";
import { ago, itemLine, renderAttention } from "./attention.js";

describe("what waits for the human, as text", () => {
  const now = new Date(2026, 11, 25, 12, 0).getTime();
  const MIN = 60_000;
  const item = (over: Partial<AttentionItem>): AttentionItem => ({ board: 3, title: "Shop", kind: "post", from: "lead", thread: "main", seq: 12, at_ms: now - 5 * MIN, text: "Merge it?", resumes_ms: null, from_retired: false, ...over });

  it("says how long ago in the largest unit that fits", () => {
    expect([0, 59_999, MIN, 59 * MIN, 60 * MIN, 47 * 60 * MIN + 59 * MIN, 48 * 60 * MIN, 30 * 24 * 60 * MIN].map(ago)).toEqual([
      "just now",
      "just now",
      "1 min ago",
      "59 min ago",
      "1 h ago",
      "47 h ago",
      "2 d ago",
      "30 d ago",
    ]);
  });

  it("prints each item with the start of its text and the command that answers it", () => {
    expect(renderAttention([], now)).toEqual(["nothing waits for you"]);
    expect(renderAttention([item({})], now)).toEqual([
      "1 thing waits for you",
      "",
      "b3 Shop · @lead in #main · #12 · 5 min ago",
      "  Merge it?",
      '  answer: daemon post b3 -- "<your answer>"',
      "",
      "seen the posts? daemon attention clear [<board>]",
    ]);
    const text = renderAttention(
      [
        item({ title: null, from: "w1", thread: "auth", seq: 40, at_ms: now - 3 * 60 * MIN, text: `line one\n\n  line two ${"x".repeat(300)}` }),
        item({ board: 5, from: "system", seq: 7, text: "[health] @w1 run 3 failed: no route" }),
      ],
      now,
    );
    expect(text[0]).toBe("2 things wait for you, the oldest first");
    expect(text[2]).toBe("b3 · @w1 in #auth · #40 · 3 h ago");
    expect(text[3]).toBe(`  line one line two ${"x".repeat(181)}…`); // 200 characters of the text, on one line
    expect(text[3]!.length).toBe(202);
    expect(text[4]).toBe('  answer: daemon post b3 --thread auth --wake w1 -- "<your answer>"');
    // A member retired since cannot be woken: the answer goes to its thread without it.
    expect(renderAttention([item({ from: "w1", thread: "auth", from_retired: true })], now)[4]).toBe('  answer: daemon post b3 --thread auth -- "<your answer>"');
    expect(renderAttention([item({ from_retired: true })], now)[4]).toBe('  answer: daemon post b3 -- "<your answer>"');
    // A post of the daemon has no answer to give.
    expect(text.slice(5)).toEqual(["", "b5 Shop · @system in #main · #7 · 5 min ago", "  [health] @w1 run 3 failed: no route", "", "seen the posts? daemon attention clear [<board>]"]);
  });

  it("says of a hold when the member goes on", () => {
    const later = new Date(2026, 11, 25, 15, 0).getTime();
    const tomorrow = new Date(2026, 11, 26, 9, 5).getTime();
    expect(itemLine(item({ kind: "hold", from: "w1", thread: null, resumes_ms: later }), now)).toBe("b3 Shop · @w1 is on hold at a usage limit · 5 min ago · goes on by itself at 15:00");
    expect(itemLine(item({ kind: "hold", from: "w1", thread: null, resumes_ms: tomorrow }), now)).toBe("b3 Shop · @w1 is on hold at a usage limit · 5 min ago · goes on by itself at 2026-12-26 09:05");
    expect(itemLine(item({ kind: "hold", from: "w1", thread: null }), now)).toBe("b3 Shop · @w1 is on hold at a usage limit · 5 min ago · a post that wakes it starts it again");
    // A hold cannot be marked seen, so with holds only there is no line that offers it.
    expect(renderAttention([item({ kind: "hold", from: "w1", thread: null, text: "" })], now)).toEqual([
      "1 thing waits for you",
      "",
      "b3 Shop · @w1 is on hold at a usage limit · 5 min ago · a post that wakes it starts it again",
    ]);
  });
});

describe("daemon attention", () => {
  let home: string;
  let fake: FakeModel;
  let store: BoardStore;
  let hub: BoardHub;
  let server: UnixServer;
  let savedHome: string | undefined;

  beforeEach(async () => {
    home = await mkdtemp("/tmp/daemon-attn-"); // short: a socket's path is limited to 108 bytes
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
  /** A board whose lead asks the human `body` in #main, then ends its run. */
  async function boardThatAsks(title: string, body: string): Promise<number> {
    const b = hub.create({ cwd: home, title, lead: false });
    b.addMember({ handle: "lead", permission: "orchestrator" });
    fake.enqueue({ toolCalls: [{ id: "c1", name: "board_post", arguments: { thread: "main", body, wake: ["human"] } }] }, { text: "done" });
    expect((await cli("post", `b${b.id}`, "--wake", "lead", "go")).code).toBe(0);
    expect((await cli("board", "wait", `b${b.id}`)).code).toBe(0);
    return b.id;
  }

  it("lists what waits over every board, and clears a board or all of them", async () => {
    expect(await cli("attention")).toEqual({ code: 0, out: "nothing waits for you", err: "" });
    expect(await cli("attention", "clear")).toEqual({ code: 0, out: "nothing waits for you", err: "" });
    const one = await boardThatAsks("Shop", "Merge it?");
    const two = await boardThatAsks("Docs", "Which title?");

    const listed = (await cli("attention")).out.split("\n");
    expect(listed[0]).toBe("2 things wait for you, the oldest first");
    expect(listed.filter((l) => l.startsWith("b"))).toEqual([
      expect.stringMatching(new RegExp(`^b${one} Shop · @lead in #main · #\\d+ · just now$`)),
      expect.stringMatching(new RegExp(`^b${two} Docs · @lead in #main · #\\d+ · just now$`)),
    ]);
    expect(listed).toContain("  Merge it?");
    expect(listed).toContain(`  answer: daemon post b${two} -- "<your answer>"`);

    const json = await cli("attention", "--json");
    const items = AttentionItemSchema.array().parse(JSON.parse(json.out));
    expect(items.map((i) => [i.board, i.kind, i.from, i.thread, i.text])).toEqual([[one, "post", "lead", "main", "Merge it?"], [two, "post", "lead", "main", "Which title?"]]);

    // One board: the other's item stays. What was cleared is printed.
    const cleared = await cli("attention", "clear", `b${one}`);
    expect(cleared.code).toBe(0);
    expect(cleared.out).toMatch(new RegExp(`^seen: b${one} Shop · @lead in #main · #\\d+ · just now$`));
    expect((await cli("attention")).out.split("\n")[0]).toBe("1 thing waits for you");
    expect(await cli("attention", "clear", `b${one}`)).toEqual({ code: 0, out: `b${one}: nothing waits for you`, err: "" });
    expect((await cli("board", "watch", `b${one}`, "--no-follow")).out).toMatch(/@human has seen what waited for them through #\d+$/m);

    // An answer takes the other out too, and all of them is then none.
    expect((await cli("post", `b${two}`, "--wake", "none", "the second")).code).toBe(0);
    expect((await cli("attention")).out).toBe("nothing waits for you");
    expect(store.boardEnvelopes(two).filter((e) => e.event.type === "human_seen")).toEqual([]);
  });

  it("clears every board at once", async () => {
    const one = await boardThatAsks("Shop", "Merge it?");
    const two = await boardThatAsks("Docs", "Which title?");
    const cleared = await cli("attention", "clear");
    expect(cleared.out.split("\n").map((l) => l.split(" ·")[0])).toEqual([`seen: b${one} Shop`, `seen: b${two} Docs`]);
    expect((await cli("attention")).out).toBe("nothing waits for you");
  });

  it("clears the posts and leaves a member on hold listed", async () => {
    const one = await boardThatAsks("Shop", "Merge it?");
    // The lead's next run is held at a usage limit with no known reset.
    store.appendTrace(one, "lead", { type: "run_settled", run: 9, reason: "error", error: "usage limit", held_through: 1 });
    const hold = new RegExp(`^b${one} Shop · @lead is on hold at a usage limit · just now · a post that wakes it starts it again$`);
    expect((await cli("attention")).out.split("\n")[0]).toBe("2 things wait for you, the oldest first");

    const cleared = (await cli("attention", "clear")).out.split("\n");
    expect(cleared).toHaveLength(2);
    expect(cleared[0]).toMatch(new RegExp(`^seen: b${one} Shop · @lead in #main · #\\d+ · just now$`));
    expect(cleared[1]).toMatch(new RegExp(`^still on hold: ${hold.source.slice(1)}`));
    const seen = store.boardEnvelopes(one).filter((e) => e.event.type === "human_seen").length;
    expect(seen).toBe(1);

    // Only the hold is left: nothing offers to clear it, and clearing again writes nothing.
    const left = (await cli("attention")).out.split("\n");
    expect(left).toEqual(["1 thing waits for you", "", expect.stringMatching(hold), "  usage limit"]);
    expect((await cli("attention", "clear", `b${one}`)).out).toMatch(/^still on hold: /);
    expect(store.boardEnvelopes(one).filter((e) => e.event.type === "human_seen").length).toBe(seen);
  });

  it("refuses a wrong command line, and a board it does not have", async () => {
    expect((await cli("attention", "nope")).code).toBe(2);
    expect((await cli("attention", "--all")).code).toBe(2);
    expect((await cli("attention", "clear", "b1", "b2")).code).toBe(2);
    expect((await cli("attention", "clear", "one")).code).toBe(2);
    // A board that is not there is said so, as `daemon board show` says it, and not "nothing waits".
    expect(await cli("attention", "clear", "b99")).toEqual({ code: 1, out: "", err: (await cli("board", "show", "b99")).err });
    expect((await cli("attention", "clear", "b99")).err).toMatch(/b99 not found/);
    // A board that is there with nothing waiting, archived or not, has nothing to clear.
    const b = hub.create({ cwd: home, title: "Quiet", lead: false });
    expect(await cli("attention", "clear", `b${b.id}`)).toEqual({ code: 0, out: `b${b.id}: nothing waits for you`, err: "" });
    expect((await cli("board", "archive", `b${b.id}`)).code).toBe(0);
    expect(await cli("attention", "clear", `b${b.id}`)).toEqual({ code: 0, out: `b${b.id}: nothing waits for you`, err: "" });
  });

  it("prints an answer command that the daemon takes, also when the member that asked has been retired", async () => {
    const b = hub.create({ cwd: home, title: "Shop", lead: false });
    b.addMember({ handle: "lead", permission: "orchestrator" });
    b.addMember({ handle: "w1", permission: "orchestrator" });
    // @w1 asks in #general and ends its run.
    fake.enqueueFor("You are @w1", { toolCalls: [{ id: "c1", name: "board_post", arguments: { thread: "general", body: "Which port?", wake: ["human"] } }] }, { text: "done" });
    expect((await cli("post", `b${b.id}`, "--thread", "general", "--wake", "w1", "go")).code).toBe(0);
    expect((await cli("board", "wait", `b${b.id}`)).code).toBe(0);
    const answerOf = async (): Promise<string[]> => {
      const line = (await cli("attention")).out.split("\n").find((l) => l.startsWith("  answer: ")) ?? "";
      // The line as a shell would cut it, with an answer in place of the placeholder.
      return line.slice("  answer: daemon ".length).replace(' -- "<your answer>"', "").split(" ");
    };
    expect(await answerOf()).toEqual(["post", `b${b.id}`, "--thread", "general", "--wake", "w1"]);

    expect((await cli("member", "retire", `b${b.id}`, "w1")).code).toBe(0);
    // Waking the retired member is refused, so the line no longer names it.
    expect((await cli("post", `b${b.id}`, "--thread", "general", "--wake", "w1", "--", "8080")).code).toBe(1);
    const args = await answerOf();
    expect(args).toEqual(["post", `b${b.id}`, "--thread", "general"]);
    expect((await cli(...args, "--", "8080")).code).toBe(0);
    expect(await cli("attention")).toEqual({ code: 0, out: "nothing waits for you", err: "" });
  });
});
