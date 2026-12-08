/**
 * `board_read` bounded (B, C, D): at most 8 KiB, oldest first, a mark that says how to go on when a
 * read stops early, a post larger than the bound shown cut with the query that reads the rest, and
 * each of its arguments. Called as a member calls it (`boardTool`); no run is started: the posts are
 * the human's and wake nobody.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import type { ResolvedModel } from "../config.js";
import { statePaths, type StatePaths } from "../paths.js";
import type { BoardRuntime } from "./board.js";
import { BoardHub } from "./hub.js";
import { boardTool } from "./member.js";
import { BoardStore } from "./store.js";

let root: string;
let work: string;
let paths: StatePaths;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;
let b: BoardRuntime;

const KIB8 = 8 * 1024;
const MARK = /\n\[… (\d+) more posts: board_read offset=(\d+)\]$/;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "daemon-read-"));
  work = join(root, "work");
  await mkdir(work);
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  fake = await startFakeModel();
  store = BoardStore.open(join(paths.stateDir, "daemon.db"));
  hub = new BoardHub({
    store,
    paths,
    logMessage: () => {},
    resolveModel: (): ResolvedModel => ({ id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" }),
    agentWakeDelayMs: 600_000,
    agentWakeDelayMaxMs: 600_000,
  });
  b = hub.create({ cwd: work });
  b.addMember({ handle: "w1", permission: "worker", owner: "lead" });
  b.addMember({ handle: "w2", permission: "worker", owner: "lead" });
});

afterEach(async () => {
  await hub.interruptAll();
  hub.closeAll();
  store.close();
  await fake.close();
  await rm(root, { recursive: true, force: true });
});

/** `board_read` as `handle` with `args`: its text. */
async function read(args: Record<string, unknown>, handle = "w1"): Promise<string> {
  const out = await boardTool(b, handle, "board_read", args, new AbortController().signal);
  expect(out?.isError).toBe(false);
  return out!.text;
}
const bytes = (s: string): number => Buffer.byteLength(s);
/** The seqs of the posts a read shows, whole or cut, in order. */
const seqsShown = (text: string): number[] => [...text.matchAll(/^#[\w-]+ · post (\d+) · @/gm)].map((m) => Number(m[1]));
/** The human's posts in `thread`, waking nobody: `n` of them, each `size` bytes of body. */
function posts(n: number, size: number, thread = "general", tag = "p"): number[] {
  return Array.from({ length: n }, (_, i) => {
    const head = `${tag}${i} `;
    return b.post({ author: "human", thread, body: head + "x".repeat(size - head.length), wake: [] }).seq;
  });
}
/** Every post on the board, oldest first, by reading on from each mark; and each read's text. */
async function readToEnd(args: Record<string, unknown>): Promise<{ seqs: number[]; texts: string[] }> {
  const seqs: number[] = [];
  const texts: string[] = [];
  let offset: number | undefined;
  for (let i = 0; i < 100; i++) {
    const text = await read({ ...args, ...(offset !== undefined ? { offset } : {}) });
    texts.push(text);
    seqs.push(...seqsShown(text));
    const mark = MARK.exec(text);
    if (mark === null) return { seqs, texts };
    offset = Number(mark[2]);
  }
  throw new Error("the reads never ended");
}

describe("board_read is bounded and says where it goes on", () => {
  it("B. a board whose posts pass 8 KiB together: a read is at most 8 KiB and ends with the mark, and reading on from each mark gives every post once, in order", async () => {
    posts(40, 500);
    const all = b.fold.posts.map((p) => p.seq);
    expect(all.reduce((n, s) => n + bytes(b.fold.postAt(s)!.body), 0)).toBeGreaterThan(2 * KIB8);

    const first = await read({});
    expect(bytes(first)).toBeLessThanOrEqual(KIB8);
    expect(first.startsWith("members: @lead (orchestrator, waiting), @w1 (worker, waiting), @w2 (worker, waiting)\n\n")).toBe(true);
    const mark = MARK.exec(first);
    expect(mark).not.toBeNull();
    // Oldest first: the read starts with the board's first post, and the mark counts what is left.
    const shown = seqsShown(first);
    expect(shown).toEqual(all.slice(0, shown.length));
    expect(Number(mark![2])).toBe(shown.length);
    expect(Number(mark![1])).toBe(all.length - shown.length);

    const whole = await readToEnd({});
    expect(whole.seqs).toEqual(all);
    expect(new Set(whole.seqs).size).toBe(whole.seqs.length);
    expect(whole.texts.length).toBeGreaterThan(2);
    for (const t of whole.texts) expect(bytes(t)).toBeLessThanOrEqual(KIB8);
    // Every read but the last is full to within one post, and only the last has no mark.
    expect(whole.texts.slice(0, -1).every((t) => MARK.test(t))).toBe(true);
    expect(MARK.test(whole.texts.at(-1)!)).toBe(false);
  });

  it("C. a post larger than the bound is shown cut, with the note that says how much is shown and the query that reads the rest", async () => {
    const [small] = posts(1, 300);
    // 9000 two-byte characters: a cut at a byte count must not split one.
    const body = `big start ${"ж".repeat(9000)} big end`;
    const big = b.post({ author: "human", thread: "general", body, wake: [] }).seq;

    // After a post that fits, the big one is left for the next read, with the mark.
    const first = await read({});
    expect(seqsShown(first)).toEqual([small]);
    expect(MARK.exec(first)?.slice(1)).toEqual(["1", "1"]);

    const cut = await read({ offset: 1 });
    expect(bytes(cut)).toBeLessThanOrEqual(KIB8);
    expect(seqsShown(cut)).toEqual([big]);
    expect(MARK.test(cut)).toBe(false);
    const note = /\n\[#(\d+) cut: (\d+) of (\d+) bytes shown; the rest: board_sql "SELECT substr\(body, (\d+)\) FROM posts WHERE seq = (\d+)"\]$/.exec(cut);
    expect(note).not.toBeNull();
    const [, seq, keep, of, from, where] = note!.map(Number);
    expect([seq, where]).toEqual([big, big]);
    const post = cut.slice(cut.indexOf("#general · post"), cut.length - note![0].length);
    expect(bytes(post)).toBe(keep);
    expect(of).toBe(bytes(`#general · post ${big} · @human\n${body}`));
    // What is shown is the post's first part, whole characters only, and the query starts right after it.
    const shownBody = post.slice(post.indexOf("\n") + 1);
    expect(body.startsWith(shownBody)).toBe(true);
    expect(post).not.toContain("�");
    expect(from).toBe(Array.from(shownBody).length + 1);
    const rest = await b.sql("w1", `SELECT substr(body, ${from}) FROM posts WHERE seq = ${big}`);
    expect(rest.isError).toBe(false);
    const cell = rest.text.split("\n")[1]!;
    expect(body.slice(shownBody.length).startsWith(cell.replace(/…$/, ""))).toBe(true);
    expect(cell.length).toBeGreaterThan(100);

    // Alone and asked for by its seq, it is cut the same way.
    const alone = await read({ seqs: [big] });
    expect(alone.endsWith(note![0])).toBe(true);
    expect(bytes(alone)).toBeLessThanOrEqual(KIB8);
  });
});

describe("board_read's arguments (D)", () => {
  it("thread: only that thread's posts, by slug or id, and the mark counts within the thread", async () => {
    const general = posts(20, 600, "general", "g");
    const main = posts(3, 100, "main", "m");
    expect(seqsShown(await read({ thread: "main" }, "lead"))).toEqual(main);
    expect(seqsShown(await read({ thread: `t${b.resolveThread("main").id}` }, "lead"))).toEqual(main);
    const first = await read({ thread: "general" });
    const shown = seqsShown(first);
    expect(shown).toEqual(general.slice(0, shown.length));
    expect(MARK.exec(first)?.slice(1)).toEqual([String(general.length - shown.length), String(shown.length)]);
    expect((await readToEnd({ thread: "general" })).seqs).toEqual(general);
  });

  it("seqs: only those posts, oldest first, after a line for each seq that is no post", async () => {
    const [a, , c] = posts(3, 50);
    const text = await read({ seqs: [c, 99_999, a] });
    expect(seqsShown(text)).toEqual([a, c]);
    expect(text).toMatch(/^members: [^\n]*\n\n\[no post #99999\]\n#general · post /);
    // A seq that is a board event but no post is no post either.
    const event = store.boardEnvelopes(b.id).find((e) => e.event.type === "member_added")!.seq;
    expect(await read({ seqs: [event] })).toMatch(new RegExp(`\\n\\n\\[no post #${event}\\]\\n\\(no posts\\)$`));
  });

  it("since: only posts after that seq", async () => {
    const all = posts(5, 50);
    expect(seqsShown(await read({ since: all[1]! }))).toEqual(all.slice(2));
    expect(await read({ since: all.at(-1)! })).toMatch(/\n\n\(no posts\)$/);
  });

  it("only_waking_me: only posts that wake the reader, by name or as one of all in the thread, and never its own", async () => {
    const quiet = b.post({ author: "human", thread: "general", body: "to nobody", wake: [] }).seq;
    const toW1 = b.post({ author: "lead", thread: "general", body: "to w1", wake: ["w1"] }).seq;
    const toW2 = b.post({ author: "lead", thread: "general", body: "to w2", wake: ["w2"] }).seq;
    const toAll = b.post({ author: "lead", thread: "general", body: "to all", wake: ["all"] }).seq;
    const own = b.post({ author: "w1", thread: "general", body: "from w1", wake: ["w2"] }).seq;
    expect(seqsShown(await read({ only_waking_me: true }))).toEqual([toW1, toAll]);
    expect(seqsShown(await read({ only_waking_me: true }, "w2"))).toEqual([toW2, toAll, own]);
    expect(seqsShown(await read({}))).toEqual([quiet, toW1, toW2, toAll, own]);
  });

  it("offset: skips that many matching posts, and past the last says so", async () => {
    const all = posts(4, 50);
    expect(seqsShown(await read({ offset: 2 }))).toEqual(all.slice(2));
    expect(await read({ offset: 9 })).toMatch(/\n\n\(no posts at offset 9 of 4\)$/);
  });

  it("max_bytes: a smaller bound, held between 512 and 8 KiB, the members line counted inside it", async () => {
    posts(30, 400);
    const mid = await read({ max_bytes: 2000 });
    expect(bytes(mid)).toBeLessThanOrEqual(2000);
    expect(bytes(mid)).toBeGreaterThan(2000 - 600);
    expect(MARK.test(mid)).toBe(true);
    const least = await read({ max_bytes: 10 });
    expect(bytes(least)).toBeLessThanOrEqual(512);
    expect(bytes(least)).toBeGreaterThan(300);
    expect(MARK.test(least)).toBe(true);
    const most = await read({ max_bytes: 1_000_000 });
    expect(bytes(most)).toBeLessThanOrEqual(KIB8);
    expect(bytes(most)).toBeGreaterThan(KIB8 - 600);
    expect(await read({})).toBe(most);

    // Thirty members do not fit in 512 bytes: their line ends with how many more and where they are.
    for (let i = 0; i < 30; i++) b.addMember({ handle: `helper${i}`, permission: "worker", owner: "lead" });
    const crowded = await read({ max_bytes: 512 });
    expect(bytes(crowded)).toBeLessThanOrEqual(512);
    expect(crowded.split("\n")[0]).toMatch(/^members: @lead \(orchestrator, waiting\), .*… \d+ more: board_sql "SELECT handle, permission FROM members WHERE retired_by IS NULL"$/);
    expect(seqsShown(crowded).length).toBeGreaterThan(0);
    expect(MARK.test(crowded)).toBe(true);
  });
});
