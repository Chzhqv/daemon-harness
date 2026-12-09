/**
 * Part 8c, E for the daemon driver and F. The board's dossier is a section of the wake, beside the
 * threads and the roster: a member is given it at its next run once, not again while it does not
 * change, again when it changes (an emptied dossier says so to a member that was given one), and
 * again with the summary after its own compaction. It takes at most 4 KiB: the oldest pins stay
 * whole and the rest are pointed to, and it counts in the 12 KiB wake, so the posts get what is left.
 *
 * Posts by agents alone never start a run on these hubs (their delay is ten minutes): a backlog
 * written by agents waits for a human's post, which starts the run at once.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { COMPACTED_PREFIX } from "../agent/context.js";
import type { ResolvedModel } from "../config.js";
import { statePaths, type StatePaths } from "../paths.js";
import type { TraceEvent } from "../proto/board.js";
import type { BoardRuntime } from "./board.js";
import { BoardHub } from "./hub.js";
import { boardTool, dossierText, renderPost, WAKE_BUDGET } from "./member.js";
import { BoardStore } from "./store.js";

let root: string;
let work: string;
let paths: StatePaths;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;
/** The provider's context window, in tokens, for the next resolve; a small one forces a compaction. */
let contextCap: number | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dossier-wake-"));
  work = join(root, "work");
  await mkdir(work);
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  fake = await startFakeModel();
  contextCap = undefined;
  store = BoardStore.open(join(paths.stateDir, "daemon.db"));
  hub = new BoardHub({
    store,
    paths,
    logMessage: () => {},
    resolveModel: (): ResolvedModel => ({ id: "fake/fake-model", provider: { id: "fake", url: fake.url, ...(contextCap !== undefined ? { context: contextCap } : {}) }, upstream: "fake-model" }),
    agentWakeDelayMs: 600_000,
    agentWakeDelayMaxMs: 600_000,
  });
});

afterEach(async () => {
  await hub.interruptAll();
  hub.closeAll();
  store.close();
  await fake.close();
  await rm(root, { recursive: true, force: true });
});

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}
const bytes = (text: string): number => Buffer.byteLength(text);
const events = (b: BoardRuntime, h: string): TraceEvent[] => store.traceEnvelopes(b.id, h).map((t) => t.event);
const dossiers = (b: BoardRuntime, h: string): string[] => events(b, h).flatMap((e) => (e.type === "context" && e.kind === "dossier" ? [e.text] : []));
const settled = (b: BoardRuntime, h: string): number => events(b, h).filter((e) => e.type === "run_settled").length;
type Sections = Extract<TraceEvent, { type: "wake_sections" }>;
const starts = (b: BoardRuntime, h: string): Sections[] => events(b, h).flatMap((e) => (e.type === "wake_sections" && e.at === "start" ? [e] : []));
/** What the model was sent for `h`'s requests, as text. */
const sent = (h: string): string[] => fake.requests.filter((r) => JSON.stringify(r.body.messages).includes(`You are @${h},`)).map((r) => JSON.stringify(r.body.messages));
const quoted = (text: string): string => JSON.stringify(text).slice(1, -1);

function board(): BoardRuntime {
  const b = hub.create({ cwd: work, lead: false });
  b.addMember({ handle: "lead", permission: "orchestrator" });
  b.addMember({ handle: "w1", permission: "worker", owner: "lead" });
  return b;
}

describe("E. the daemon driver: the dossier as a section of the wake", () => {
  it("reaches each member's next run once, is not sent again while unchanged, and again when it changes or empties", async () => {
    for (const h of ["lead", "w1"]) fake.enqueueFor(`You are @${h},`, { text: "1" }, { text: "2" }, { text: "3" }, { text: "4" }, { text: "5" });
    const b = board();
    const decision = b.post({ author: "human", thread: "general", body: "Decision: the log is append-only.", wake: [], pinned: true }).seq;
    let n = 0;
    const wakeBoth = async (): Promise<void> => {
      n += 1;
      b.post({ author: "human", thread: "general", body: `task ${n}`, wake: ["lead", "w1"] });
      await until(() => settled(b, "lead") === n && settled(b, "w1") === n && b.working === 0, `run ${n}`);
    };

    await wakeBoth();
    const first = dossierText(b.fold)!;
    expect(first).toBe(`The dossier of b${b.id}: the posts the lead or the human pinned, for every member to keep, oldest first.\n\n${renderPost(b.fold.postAt(decision)!, b.fold)}`);
    for (const h of ["lead", "w1"]) {
      expect(dossiers(b, h), h).toEqual([first]);
      expect(starts(b, h)[0]!.sections.map((s) => s.name), h).toEqual(["dossier", "threads", "roster", "posts"]);
      expect(sent(h)[0], h).toContain(quoted(first));
    }

    await wakeBoth(); // nothing changed
    for (const h of ["lead", "w1"]) {
      expect(dossiers(b, h), h).toEqual([first]);
      expect(starts(b, h)[1]!.sections.map((s) => s.name), h).toEqual(["posts"]);
    }

    const plan = b.post({ author: "lead", thread: "general", body: "Plan: two steps.", wake: [], pinned: true }).seq;
    await wakeBoth(); // a new pin
    const second = dossierText(b.fold)!;
    expect(second).toContain(`· post ${decision} · @human · pinned\nDecision`);
    expect(second.indexOf(`post ${decision}`)).toBeLessThan(second.indexOf(`post ${plan}`));
    for (const h of ["lead", "w1"]) {
      expect(dossiers(b, h), h).toEqual([first, second]);
      expect(sent(h)[2], h).toContain(quoted(second));
    }

    b.pin("human", decision, false);
    b.pin("lead", plan, false);
    await wakeBoth(); // nothing is pinned any more
    const empty = `The dossier of b${b.id} is empty: nothing is pinned now.`;
    for (const h of ["lead", "w1"]) expect(dossiers(b, h), h).toEqual([first, second, empty]);

    await wakeBoth();
    for (const h of ["lead", "w1"]) {
      expect(dossiers(b, h), h).toHaveLength(3);
      expect(starts(b, h)[4]!.sections.map((s) => s.name), h).toEqual(["posts"]);
    }
  });

  it("a board with nothing pinned has no dossier section", async () => {
    fake.enqueueFor("You are @lead,", { text: "1" });
    const b = board();
    b.post({ author: "human", thread: "main", body: "hello", wake: ["lead"] });
    await until(() => settled(b, "lead") === 1 && b.working === 0, "the run");
    expect(dossiers(b, "lead")).toEqual([]);
    expect(starts(b, "lead")[0]!.sections.map((s) => s.name)).toEqual(["threads", "roster", "posts"]);
  });

  it("after the daemon driver's own compaction the model is given the dossier again, before the summary", async () => {
    contextCap = 1500; // tokens; the 8400-character post below is about 2100
    fake.enqueueFor("You are @lead,", { text: "SUMMARY-XYZ: the human sent a long text; nothing done yet." }, { text: "done" });
    const b = board();
    b.post({ author: "human", thread: "general", body: "Decision: never push to main.", wake: [], pinned: true });
    b.post({ author: "human", thread: "main", body: "lorem ipsum ".repeat(700), wake: ["lead"] });
    await until(() => fake.requests.length === 2 && b.working === 0, "the run");
    expect(events(b, "lead").map((e) => e.type)).toContain("compacted");
    const after = JSON.stringify(fake.requests[1]!.body.messages);
    const dossier = dossiers(b, "lead")[0]!;
    expect(after).toContain(quoted(dossier));
    expect(after.indexOf(quoted(dossier))).toBeLessThan(after.indexOf(COMPACTED_PREFIX));
    expect(after).toContain("SUMMARY-XYZ");
    expect(after).not.toContain("lorem ipsum lorem ipsum");
  });
});

describe("F. the dossier's bound inside the wake's", () => {
  it("past 4 KiB the oldest pins stay whole and the rest is pointed to; the posts get what is left, and the whole wake stays within WAKE_BUDGET", async () => {
    fake.enqueueFor("You are @w1,", { text: "read" });
    const b = board();
    const pins: number[] = [];
    for (let i = 0; i < 12; i++) pins.push(b.post({ author: "lead", thread: "general", body: `Pin ${i}: ${"p".repeat(560)}`, wake: [], pinned: true }).seq);
    // A backlog that by itself passes the budget: forty posts of the lead's that wake w1, held back by the delay.
    for (let i = 0; i < 40; i++) b.post({ author: "lead", thread: "general", body: `note ${i} ${"n".repeat(500)}`, wake: ["w1"] });
    b.post({ author: "human", thread: "general", body: "read the board", wake: ["w1"] });
    await until(() => settled(b, "w1") === 1 && b.working === 0, "the run");

    const [dossier] = dossiers(b, "w1");
    expect(bytes(dossier!)).toBeLessThanOrEqual(4096);
    const whole = pins.filter((seq) => dossier!.includes(renderPost(b.fold.postAt(seq)!, b.fold)));
    expect(whole.length).toBeGreaterThan(0);
    expect(whole).toEqual(pins.slice(0, whole.length)); // the oldest, in order
    const last = whole.at(-1)!;
    expect(dossier!.endsWith(`\n\n[${pins.length - whole.length} more pinned posts are not shown here: board_read with pinned_only: true and since: ${last}]`)).toBe(true);
    expect(dossier).not.toContain(`Pin ${whole.length}:`);
    // The read it points to gives exactly the rest.
    const rest = (await boardTool(b, "w1", "board_read", { pinned_only: true, since: last }, new AbortController().signal))!.text;
    expect([...rest.matchAll(/ · post (\d+) · /g)].map((m) => Number(m[1]))).toEqual(pins.slice(whole.length));

    const [start] = starts(b, "w1");
    expect(start!.sections[0]).toEqual({ name: "dossier", bytes: bytes(dossier!) });
    expect(start!.bytes).toBeLessThanOrEqual(WAKE_BUDGET);
    expect(start!.bytes).toBeGreaterThan(WAKE_BUDGET - 600); // the posts took what the dossier left
    expect(start!.posts.headlines + start!.posts.noted).toBeGreaterThan(0);
  });

  it("an oldest pin larger than the section by itself is shown cut, with the query that reads the rest of it, and the next is pointed to", () => {
    const b = board();
    const big = b.post({ author: "human", thread: "main", body: `Spec: ${"s".repeat(6000)}`, wake: [], pinned: true }).seq;
    const next = b.post({ author: "lead", thread: "general", body: "Plan: one step.", wake: [], pinned: true }).seq;
    const text = dossierText(b.fold)!;
    expect(bytes(text)).toBeLessThanOrEqual(4096);
    expect(text).toContain(`#main · post ${big} · @human · pinned\nSpec: sss`);
    expect(text).toMatch(new RegExp(`\\n\\[#${big} cut: \\d+ of \\d+ bytes shown; the rest: board_sql "SELECT substr\\(body, \\d+\\) FROM posts WHERE seq = ${big}"\\]\\n\\n`));
    expect(text.endsWith(`\n\n[1 more pinned post is not shown here: board_read with pinned_only: true and since: ${big}]`)).toBe(true);
    expect(text).not.toContain(`post ${next}`);
  });
});
