/** `board.search`'s text side (`search.ts`) and its query (`BoardStore.searchPosts`), on a real database file. */
import { mkdtemp, rm } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BoardEvent } from "../proto/board.js";
import { searchPattern, snippet } from "./search.js";
import { BoardStore } from "./store.js";

/** `w00 w01 ... w59`: 239 characters, `wNN` at 4 × NN. */
const WORDS = Array.from({ length: 60 }, (_, i) => `w${String(i).padStart(2, "0")}`).join(" ");

describe("searchPattern", () => {
  it("is a LIKE pattern with `%`, `_` and the backslash made literal", () => {
    expect(searchPattern("Hello world")).toEqual({ op: "LIKE", pattern: "%Hello world%" });
    expect(searchPattern("100%_a\\b")).toEqual({ op: "LIKE", pattern: "%100\\%\\_a\\\\b%" });
    expect(searchPattern('*"[?]')).toEqual({ op: "LIKE", pattern: '%*"[?]%' });
    // No letter of these has two cases, so LIKE compares them as they are.
    expect(searchPattern("日本語 ok")).toEqual({ op: "LIKE", pattern: "%日本語 ok%" });
  });

  it("is a GLOB pattern with a class per letter when a letter outside ASCII has two cases", () => {
    expect(searchPattern("Привет")).toEqual({ op: "GLOB", pattern: "*[Пп][рР][иИ][вВ][еЕ][тТ]*" });
    expect(searchPattern("é*?[a]_%")).toEqual({ op: "GLOB", pattern: "*[éÉ][*][?][[][aA]]_%*" });
    // The upper case of ß is two letters, so it has one form.
    expect(searchPattern("ßä")).toEqual({ op: "GLOB", pattern: "*ß[äÄ]*" });
  });
});

describe("snippet", () => {
  it("is the whole body on one line when that is short", () => {
    expect(snippet("  one\n\n\ttwo   three \n", "TWO")).toBe("one two three");
    expect(snippet("ПРИВЕТ,\nмир", "привет")).toBe("ПРИВЕТ, мир");
  });

  it("cuts a long body around a match at its start, in its middle and at its end", () => {
    expect(snippet(WORDS, "W00", 40)).toBe("w00 w01 w02 w03 w04 w05 w06 w07 w08 w09…");
    expect(snippet(WORDS, "W30", 40)).toBe("… w26 w27 w28 w29 w30 w31 w32 w33 w34 w…");
    expect(snippet(WORDS, "W59", 40)).toBe("…w50 w51 w52 w53 w54 w55 w56 w57 w58 w59");
  });

  it("is 160 characters by default, the `…` marks included", () => {
    const body = `${WORDS} needle ${WORDS}`;
    const s = snippet(body, "needle");
    expect(s).toHaveLength(160);
    expect(s.startsWith("…") && s.endsWith("…")).toBe(true);
    expect(s.indexOf("needle")).toBe(77); // (160 - 6) / 2
  });

  it("finds the first match, with the query's characters literal", () => {
    // `.` and `+` are not a regular expression's: the match is the last word, not the first.
    expect(snippet(`abc aac ${WORDS} a.c`, "A.C", 40)).toBe("…w51 w52 w53 w54 w55 w56 w57 w58 w59 a.c");
    expect(snippet(`aac ${WORDS} a+c`, "a+c", 40)).toBe("…w51 w52 w53 w54 w55 w56 w57 w58 w59 a+c");
    expect(snippet(`${WORDS} (x) [y] {z} ^$ |\\`, "[y] {z} ^$ |\\", 40)).toBe("…4 w55 w56 w57 w58 w59 (x) [y] {z} ^$ |\\");
    expect(snippet(`w30 ${WORDS}`, "w30", 40)).toBe("w30 w00 w01 w02 w03 w04 w05 w06 w07 w08…");
  });

  it("never cuts a character of two code units in half", () => {
    const face = "😀"; // two UTF-16 code units
    // The cut at the end falls inside the second face: that face is left out whole.
    expect(snippet(`needle${face.repeat(10)}`, "needle", 10)).toBe(`needle${face}…`);
    // The cut at the start falls inside a face: the snippet starts with the next one.
    expect(snippet(`${face.repeat(10)}needle`, "needle", 10)).toBe(`…${face}needle`);
    // At any length: no half of a pair, never longer than asked, and the match is in it.
    const half = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    for (const body of [`${face.repeat(20)} needle ${face.repeat(20)}`, `a${face.repeat(20)} needle a${face.repeat(20)}`]) {
      for (let max = 10; max <= 40; max++) {
        const s = snippet(body, "needle", max);
        expect(half.test(s), `${max}: ${s}`).toBe(false);
        expect(s.length, `${max}: ${s}`).toBeLessThanOrEqual(max);
        expect(s, String(max)).toContain("needle");
      }
    }
  });

  it("keeps one space where the match starts in a run of whitespace", () => {
    expect(snippet("x  \n y", " y")).toBe("x y");
    expect(snippet(" \n lead in", " lead")).toBe("lead in");
  });

  it("shows a match longer than the line from its start", () => {
    expect(snippet(`intro ${WORDS}`, WORDS.slice(0, 100), 40)).toBe("…w00 w01 w02 w03 w04 w05 w06 w07 w08 w0…");
    expect(snippet(WORDS, WORDS.slice(0, 100), 40)).toBe("w00 w01 w02 w03 w04 w05 w06 w07 w08 w09…");
  });

  it("is the body's start when nothing matches", () => {
    expect(snippet(" abc\ndef ", "zzz")).toBe("abc def");
    expect(snippet(WORDS, "zzz", 40)).toBe("w00 w01 w02 w03 w04 w05 w06 w07 w08 w09…");
    // Half a surrogate pair, as a JSON client can send it: no match, and no error.
    expect(snippet("abc", "\ud83d")).toBe("abc");
    expect(searchPattern("\ud83d").op).toBe("LIKE");
  });
});

describe("BoardStore.searchPosts", () => {
  let home: string;
  let store: BoardStore;
  let clock: number;

  beforeEach(async () => {
    home = await mkdtemp("/tmp/daemon-search-");
    clock = 1_000;
    store = BoardStore.open(`${home}/daemon.db`, { synchronous: "NORMAL", now: () => clock });
  });

  afterEach(async () => {
    store.close();
    await rm(home, { recursive: true, force: true });
  });

  const posted = (author: string, body: string): BoardEvent => ({ type: "posted", thread: 1, author, kind: "chat", body, wake: [], refs: [], origin: "explicit" });
  const board = (): number => store.createBoard({ cwd: home, project_root: home }).board;
  /** Appends one post per body, each a millisecond after the one before; returns their seqs. */
  const post = (id: number, author: string, ...bodies: string[]): number[] =>
    bodies.map((body) => {
      clock += 1;
      return store.appendBoard(id, [posted(author, body)])[0]!.seq;
    });
  const found = (text: string, boards: number[], more: { author?: string; sinceMs?: number; limit?: number } = {}): string[] =>
    store.searchPosts({ text, boards, limit: 20, ...more }).posts.map((p) => `b${p.board_id}#${p.seq} ${p.body}`);

  it("matches the text literally, whatever the letters' case", () => {
    const b = board();
    post(b, "human", "100% done", "100 percent done", "snake_case", "snakeXcase", 'say "hi" *now*', "say hi now", "C:\\temp\\new", "C:/temp/new", "Привет, мир", "ÄRGER [a] *b* c?", "arger a b c");
    expect(found("100%", [b])).toEqual(["b1#2 100% done"]);
    expect(found("%", [b])).toEqual(["b1#2 100% done"]);
    expect(found("E_C", [b])).toEqual(["b1#4 snake_case"]);
    expect(found("_", [b])).toEqual(["b1#4 snake_case"]);
    expect(found('"HI" *', [b])).toEqual(['b1#6 say "hi" *now*']);
    expect(found("\\TEMP\\", [b])).toEqual(["b1#8 C:\\temp\\new"]);
    expect(found("ПРИВЕТ, М", [b])).toEqual(["b1#10 Привет, мир"]);
    expect(found("ärger [A] *B* C?", [b])).toEqual(["b1#11 ÄRGER [a] *b* c?"]);
    expect(found("ä", [b])).toEqual(["b1#11 ÄRGER [a] *b* c?"]);
    expect(found("done", [b])).toEqual(["b1#3 100 percent done", "b1#2 100% done"]);
    expect(found("'; DROP TABLE posts; --", [b])).toEqual([]);
    expect(store.searchPosts({ text: "done", boards: [b], limit: 20 }).total).toBe(2);
  });

  it("keeps to the boards, the author and the time it is given, and counts past the limit", () => {
    const b1 = board();
    const b2 = board();
    post(b1, "human", "alpha one");
    post(b2, "lead", "alpha two");
    const from = clock + 1;
    post(b1, "lead", "alpha three");
    post(b2, "human", "ALPHA four");
    expect(found("alpha", [b1, b2])).toEqual(["b2#3 ALPHA four", "b1#3 alpha three", "b2#2 alpha two", "b1#2 alpha one"]);
    expect(found("alpha", [b2])).toEqual(["b2#3 ALPHA four", "b2#2 alpha two"]);
    expect(found("alpha", [])).toEqual([]);
    expect(found("alpha", [b1, b2], { author: "lead" })).toEqual(["b1#3 alpha three", "b2#2 alpha two"]);
    expect(found("alpha", [b1, b2], { sinceMs: from })).toEqual(["b2#3 ALPHA four", "b1#3 alpha three"]);
    expect(found("alpha", [b1, b2], { sinceMs: from, author: "human" })).toEqual(["b2#3 ALPHA four"]);
    expect(store.searchPosts({ text: "alpha", boards: [b1, b2], limit: 3 })).toEqual({
      total: 4,
      posts: [
        { board_id: 2, seq: 3, thread_id: 1, at_ms: from + 1, author: "human", body: "ALPHA four" },
        { board_id: 1, seq: 3, thread_id: 1, at_ms: from, author: "lead", body: "alpha three" },
        { board_id: 2, seq: 2, thread_id: 1, at_ms: from - 1, author: "lead", body: "alpha two" },
      ],
    });
  });

  it("orders posts of one millisecond by board, then seq, newest first", () => {
    const b1 = board();
    const b2 = board();
    store.appendBoard(b1, [posted("human", "same a"), posted("human", "same b")]);
    store.appendBoard(b2, [posted("human", "same c")]);
    expect(found("same", [b1, b2])).toEqual(["b2#2 same c", "b1#3 same b", "b1#2 same a"]);
  });

  it("searches 50,000 posts, and prints how long each search took", () => {
    const words = "the board lead worker posted a report about tests and the build failed because of timeout in module parser fixed merged branch review needs another pass on error handling within daemon socket".split(" ");
    let seed = 1;
    const next = (): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return (t ^ (t >>> 14)) >>> 0;
    };
    // 50 boards of 1,000 posts of 50 to 400 words; every 5,000th post has two marks in its middle.
    const boards: number[] = [];
    let bytes = 0;
    for (let b = 0; b < 50; b++) {
      const id = board();
      boards.push(id);
      const events: BoardEvent[] = [];
      for (let k = 0; k < 1000; k++) {
        const n = 50 + (next() % 350);
        const body = Array.from({ length: n }, () => words[next() % words.length]!);
        if (k === 0 && b % 5 === 0) body[n >> 1] = "Needle_100% Парсер";
        const text = body.join(" ");
        bytes += Buffer.byteLength(text);
        clock += 1;
        events.push(posted(k % 3 === 0 ? "human" : "lead", text));
      }
      store.appendBoard(id, events);
    }

    const run = (text: string, more: { boards?: number[]; author?: string; limit?: number } = {}): { ms: number; total: number; posts: number } => {
      const t0 = performance.now();
      const r = store.searchPosts({ text, boards, limit: 20, ...more });
      return { ms: Math.round(performance.now() - t0), total: r.total, posts: r.posts.length };
    };
    const timed = {
      "a rare word (LIKE)": run("needle_100%"),
      "a phrase (LIKE)": run("timeout in module"),
      "a word of nearly every post (LIKE), 200 returned": run("timeout", { limit: 200 }),
      "no match (LIKE)": run("no such words"),
      "an author with no post (LIKE)": run("timeout in module", { author: "nobody" }),
      "one board (LIKE)": run("timeout in module", { boards: [boards[0]!] }),
      "a rare word outside ASCII (GLOB)": run("ПАРСЕР"),
      "no match outside ASCII (GLOB)": run("парсеры"),
    };
    expect(Object.fromEntries(Object.entries(timed).map(([what, r]) => [what, { total: r.total, posts: r.posts }]))).toEqual({
      "a rare word (LIKE)": { total: 10, posts: 10 },
      "a phrase (LIKE)": { total: 318, posts: 20 },
      "a word of nearly every post (LIKE), 200 returned": { total: 49098, posts: 200 },
      "no match (LIKE)": { total: 0, posts: 0 },
      "an author with no post (LIKE)": { total: 0, posts: 0 },
      "one board (LIKE)": { total: 9, posts: 9 },
      "a rare word outside ASCII (GLOB)": { total: 10, posts: 10 },
      "no match outside ASCII (GLOB)": { total: 0, posts: 0 },
    });
    // The times are printed, not bounded: beside another test run the same searches took three to four times longer.
    console.log(`searchPosts over 50,000 posts (${Math.round(bytes / 1e6)} MB of bodies): ${Object.entries(timed).map(([what, r]) => `${what} ${r.ms} ms`).join("; ")}`);
  }, 120_000);
});
