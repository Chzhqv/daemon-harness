/**
 * What a member is given when a run starts. Of the posts since its cursor, a post that wakes it or
 * replies to one of its own comes with its body, another post of a thread it is in as a one-line
 * headline, and a post of a thread it is not in not at all. It all fits in 12 KiB: the oldest bodies
 * become headlines first, then the oldest headlines are counted in a closing note. The board's
 * threads and members are sent when they first appear and again only when they change, and the
 * trace records each wake by section.
 *
 * Posts by agents alone never start a run on these hubs (their delay is ten minutes): a backlog
 * written by agents waits for a human's post, a job's end or a wait's end, which start it at once.
 *
 * There is no test G: a job has no thread in the fold, so a wake does not list the jobs still
 * running in a thread.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import type { ResolvedModel } from "../config.js";
import { Jobs } from "../jobs/jobs.js";
import { statePaths, type StatePaths } from "../paths.js";
import type { TraceEvent } from "../proto/board.js";
import type { BoardRuntime } from "./board.js";
import { BoardHub } from "./hub.js";
import { STANDING_KINDS } from "../agent/project.js";
import { boardSections, closingNote, JOB_END_KIND, renderHeadline, renderPost, WAKE_BUDGET } from "./member.js";
import { BoardStore } from "./store.js";

let root: string;
let work: string;
let paths: StatePaths;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;
const stores: BoardStore[] = [];
const hubs: BoardHub[] = [];

/** A hub on the test's database. `foregroundWaitMs`: how long a shell call waits before its job moves to the background. */
function openHub(foregroundWaitMs?: number): BoardHub {
  store = BoardStore.open(join(paths.stateDir, "daemon.db"));
  stores.push(store);
  const jobs = new Jobs({ logsDir: paths.jobsDir, recordsDir: paths.processGroupsDir, graceMs: 300, ...(foregroundWaitMs !== undefined ? { foregroundWaitMs } : {}) });
  const h = new BoardHub({
    store,
    paths,
    jobs,
    logMessage: () => {},
    resolveModel: (): ResolvedModel => ({ id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" }),
    agentWakeDelayMs: 600_000,
    agentWakeDelayMaxMs: 600_000,
  });
  hubs.push(h);
  return h;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}
const call = (id: string, name: string, args: unknown) => ({ id, name, arguments: args });
const bytes = (text: string): number => Buffer.byteLength(text);
const events = (b: BoardRuntime, h: string): TraceEvent[] => store.traceEnvelopes(b.id, h).map((t) => t.event);
/** The texts of the member's `context` rows of one kind, oldest first. */
const contexts = (b: BoardRuntime, h: string, kind: string): string[] => events(b, h).flatMap((e) => (e.type === "context" && e.kind === kind ? [e.text] : []));
const wakes = (b: BoardRuntime, h: string): string[] => contexts(b, h, "wake");
const settled = (b: BoardRuntime, h: string): number => events(b, h).filter((e) => e.type === "run_settled").length;
type Sections = Extract<TraceEvent, { type: "wake_sections" }>;
const sectionsOf = (b: BoardRuntime, h: string): Sections[] => events(b, h).flatMap((e) => (e.type === "wake_sections" ? [e] : []));

/**
 * The posts a wake text gives, by seq: whole (a header line, then the body) or as a one-line
 * headline, and the count of its closing note (0 when it has none).
 */
function given(wake: string): { bodies: number[]; headlines: number[]; noted: number } {
  const out = { bodies: [] as number[], headlines: [] as number[], noted: 0 };
  for (const block of wake.split("\n\n")) {
    const post = /^#[\w-]+ · post (\d+) · @/.exec(block);
    if (post !== null) {
      (block.includes("\n") ? out.bodies : out.headlines).push(Number(post[1]));
      continue;
    }
    const note = /^\((\d+) older posts? of this wake (?:is|are) not shown; read (?:it|them) with board_read since=\d+\)$/.exec(block);
    if (note !== null) out.noted = Number(note[1]);
  }
  return out;
}
const shown = (g: { bodies: number[]; headlines: number[] }): number[] => [...g.bodies, ...g.headlines].sort((a, b) => a - b);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "daemon-wake-"));
  work = join(root, "work");
  await mkdir(work);
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  fake = await startFakeModel();
});

afterEach(async () => {
  for (const h of hubs.splice(0)) {
    await h.interruptAll();
    h.closeAll();
  }
  for (const s of stores.splice(0)) s.close();
  await fake.close();
  await rm(root, { recursive: true, force: true });
});

describe("what a member is given when a run starts", () => {
  it("A. a post that wakes the member or replies to its own comes whole, another of its threads as a headline, one of a thread it is not in not at all", async () => {
    hub = openHub();
    fake.enqueueFor("You are @w1", { text: "read them" });
    fake.enqueueFor("You are @w2", { text: "read them too" });
    const b = hub.create({ cwd: work, lead: false });
    b.addMember({ handle: "w1", permission: "worker" });
    b.addMember({ handle: "w2", permission: "worker" });
    // w1 is in #general, as every member is, and not in #main, the room of the human and the lead.
    const mine = b.post({ author: "w1", thread: "general", body: "MINE: which port do we use?", wake: [] }).seq;
    const note = b.post({ author: "human", thread: "general", body: "NOTE-LINE a note for nobody\nNOTE-REST of it", wake: [] }).seq;
    b.post({ author: "human", thread: "main", body: "MAIN-ONLY: a post of the human's room", wake: [] });
    const reply = b.post({ author: "w2", thread: "general", body: "REPLY-BODY: port 8080", wake: [], replyTo: mine }).seq;
    const aside = b.post({ author: "w2", thread: "general", body: "ASIDE-LINE w2 thinks aloud\nASIDE-REST of it", wake: [] }).seq;
    const everyone = b.post({ author: "human", thread: "general", body: "ALL-BODY: to every member", wake: ["all"] }).seq;
    const task = b.post({ author: "human", thread: "general", body: "TASK-BODY: w1, check the port", wake: ["w1"] }).seq;
    await until(() => settled(b, "w1") === 1 && settled(b, "w2") === 1 && b.working === 0, "the runs");

    const wake = wakes(b, "w1")[0]!;
    const g = given(wake);
    expect(g.bodies).toEqual([reply, everyone, task]);
    expect(g.headlines).toEqual([note, aside]);
    expect(g.noted).toBe(0);
    for (const body of ["REPLY-BODY: port 8080", "ALL-BODY: to every member", "TASK-BODY: w1, check the port"]) expect(wake).toContain(body);
    // A headline: where, who, the first line and the body's size, and none of the rest of the body.
    expect(wake).toContain(`#general · post ${note} · @human: NOTE-LINE a note for nobody (${bytes("NOTE-LINE a note for nobody\nNOTE-REST of it")} B)`);
    expect(wake).toContain(`#general · post ${aside} · @w2: ASIDE-LINE w2 thinks aloud (`);
    expect(wake).not.toContain("NOTE-REST");
    expect(wake).not.toContain("ASIDE-REST");
    // Nothing of #main, and not its own post.
    expect(wake).not.toContain("MAIN-ONLY");
    expect(wake).not.toContain("MINE:");
    expect(sectionsOf(b, "w1")[0]!.posts).toEqual({ bodies: 3, headlines: 2, noted: 0, other_threads: 1 });
  });

  it("B. nothing is lost: over a long mixed backlog every picked post is given whole, as a headline, or counted in the closing note", async () => {
    hub = openHub();
    fake.enqueueFor("You are @w1", { text: "read the first backlog" }, { text: "read the second" });
    const b = hub.create({ cwd: work, lead: false });
    b.addMember({ handle: "w1", permission: "worker" });
    b.addMember({ handle: "w2", permission: "worker" });
    const mine = b.post({ author: "w1", thread: "general", body: "w1's own question", wake: [] }).seq;
    /** Writes `n` posts in turn: one that wakes w1, one of #general for nobody, one of #main, a reply to w1. */
    const backlog = (n: number, tag: string): { picked: number[]; main: number } => {
      const picked: number[] = [];
      let main = 0;
      for (let i = 0; i < n; i++) {
        const body = `${tag}-${i} ${"x".repeat(300)}`;
        if (i % 4 === 0) picked.push(b.post({ author: "human", thread: "general", body, wake: ["w1"] }).seq);
        else if (i % 4 === 1) picked.push(b.post({ author: "human", thread: "general", body, wake: [] }).seq);
        else if (i % 4 === 2) {
          b.post({ author: "human", thread: "main", body, wake: [] });
          main += 1;
        } else picked.push(b.post({ author: "w2", thread: "general", body, wake: [], replyTo: mine }).seq);
      }
      return { picked, main };
    };

    // Sixty posts: forty-five are picked, thirty of them whole by rule; some bodies become headlines.
    const one = backlog(60, "first");
    await until(() => settled(b, "w1") === 1 && b.working === 0, "the first run");
    const g1 = given(wakes(b, "w1")[0]!);
    expect(shown(g1)).toEqual(one.picked);
    expect(g1.bodies.length).toBeGreaterThan(0);
    expect(g1.headlines.length).toBeGreaterThan(15);

    // Two hundred and forty: even their headlines do not fit, so the oldest are counted in the note.
    const two = backlog(240, "second");
    await until(() => settled(b, "w1") === 2 && b.working === 0, "the second run");
    const g2 = given(wakes(b, "w1")[1]!);
    expect(g2.noted).toBeGreaterThan(0);
    expect(g2.bodies.length + g2.headlines.length + g2.noted).toBe(two.picked.length);
    // The ones counted are the oldest; every other is shown.
    expect(shown(g2)).toEqual(two.picked.slice(g2.noted));

    const [s1, s2] = sectionsOf(b, "w1");
    expect(s1!.posts).toEqual({ bodies: g1.bodies.length, headlines: g1.headlines.length, noted: 0, other_threads: one.main });
    expect(s2!.posts).toEqual({ bodies: g2.bodies.length, headlines: g2.headlines.length, noted: g2.noted, other_threads: two.main });
  });

  it("C. on overflow the oldest bodies become headlines and the newest keep theirs, the text stays within 12 KiB, and the note comes only when a post is left out", async () => {
    hub = openHub();
    fake.enqueueFor("You are @lead", { text: "read the twenty" }, { text: "read the three hundred" });
    const b = hub.create({ cwd: work });
    // Twenty posts that wake the lead, of 1000 bytes each.
    const twenty = Array.from({ length: 20 }, (_, i) => b.post({ author: "human", thread: "main", body: `twenty-${i} ${"y".repeat(990)}`, wake: ["lead"] }).seq);
    await until(() => settled(b, "lead") === 1 && b.working === 0, "the first run");
    const first = wakes(b, "lead")[0]!;
    expect(bytes(first)).toBeLessThanOrEqual(12 * 1024);
    const g = given(first);
    expect(g.headlines.length).toBeGreaterThan(0);
    expect(g.bodies.length).toBeGreaterThan(0);
    // Every headline is older than every body, and the newest is whole.
    expect([...g.headlines, ...g.bodies]).toEqual(twenty);
    expect(g.noted).toBe(0);
    expect(first).not.toContain("not shown");
    // As many bodies as fit: the newest headline whole again would pass the budget.
    const s = sectionsOf(b, "lead")[0]!;
    expect(s.bytes).toBeLessThanOrEqual(WAKE_BUDGET);
    const newest = b.fold.postAt(g.headlines.at(-1)!)!;
    expect(s.bytes + bytes(renderPost(newest, b.fold)) - bytes(renderHeadline(newest, b.fold))).toBeGreaterThan(WAKE_BUDGET);

    // Three hundred posts: their headlines alone pass the budget, so the oldest are left out and counted.
    const many = Array.from({ length: 300 }, (_, i) => b.post({ author: "human", thread: "main", body: `many-${i} ${"z".repeat(200)}`, wake: ["lead"] }).seq);
    await until(() => settled(b, "lead") === 2 && b.working === 0, "the second run");
    const second = wakes(b, "lead")[1]!;
    expect(bytes(second)).toBeLessThanOrEqual(12 * 1024);
    const h = given(second);
    expect(h.bodies).toEqual([]);
    expect(h.noted).toBeGreaterThan(0);
    expect(h.headlines).toEqual(many.slice(h.noted));
    // The note names the read that starts with the oldest post left out.
    expect(second.endsWith(`\n\n${closingNote(h.noted, many[0]! - 1)}`)).toBe(true);
    expect(sectionsOf(b, "lead")[1]!.bytes).toBeLessThanOrEqual(WAKE_BUDGET);
    expect(WAKE_BUDGET).toBe(12 * 1024);
  });

  it("D. the board's threads and members are sent once while they do not change; a new member sends the roster again and not the threads", async () => {
    hub = openHub();
    fake.enqueueFor("You are @lead", { text: "one" }, { text: "two" }, { text: "three" }, { text: "four" });
    const b = hub.create({ cwd: work });
    for (const n of [1, 2, 3]) {
      b.post({ author: "human", thread: "main", body: `post ${n}`, wake: ["lead"] });
      await until(() => settled(b, "lead") === n && b.working === 0, `run ${n}`);
    }
    expect(contexts(b, "lead", "threads")).toEqual([`The threads of b${b.id}:\n- #main (t1) · @human @lead\n- #general (t2) · everyone`]);
    expect(contexts(b, "lead", "roster")).toEqual([`The members of b${b.id}:\n- @lead (daemon · orchestrator) (you)`]);
    // The model read them in its first run, and still has them.
    expect(JSON.stringify(fake.requests[0]!.body.messages)).toContain("The members of b");
    expect(sectionsOf(b, "lead").map((s) => s.sections.map((x) => x.name))).toEqual([["threads", "roster", "posts"], ["posts"], ["posts"]]);

    b.addMember({ handle: "w1", permission: "worker", owner: "lead" });
    b.post({ author: "human", thread: "main", body: "post 4", wake: ["lead"] });
    await until(() => settled(b, "lead") === 4 && b.working === 0, "run 4");
    expect(contexts(b, "lead", "roster")).toEqual([
      `The members of b${b.id}:\n- @lead (daemon · orchestrator) (you)`,
      `The members of b${b.id}:\n- @lead (daemon · orchestrator) (you)\n- @w1 (daemon · worker)`,
    ]);
    expect(contexts(b, "lead", "threads")).toHaveLength(1);
    expect(sectionsOf(b, "lead")[3]!.sections.map((x) => x.name)).toEqual(["roster", "posts"]);
    expect(JSON.stringify(fake.requests[3]!.body.messages)).toContain("- @w1 (daemon · worker)");
  });

  it("E. the threads and the members hold static facts only: the same board at two times, and with a member working or not, gives the same text", async () => {
    hub = openHub();
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    fake.enqueueFor("You are @w1", { text: "done at last", hold });
    fake.enqueueFor("You are @lead", { text: "seen while w1 works" }, { text: "seen after" });
    const b = hub.create({ cwd: work });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead" });
    const idle = boardSections(b.fold, "lead");
    b.post({ author: "human", thread: "general", body: "w1, start", wake: ["w1"] });
    await until(() => b.working === 1 && fake.requests.length === 1, "w1 at work");
    expect(b.members().find((m) => m.handle === "w1")!.status.state).toBe("working");
    expect(boardSections(b.fold, "lead")).toEqual(idle);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 3_600_000);
    try {
      expect(boardSections(b.fold, "lead")).toEqual(idle);
    } finally {
      vi.restoreAllMocks();
    }
    expect(idle).toEqual([
      { kind: "threads", text: `The threads of b${b.id}:\n- #main (t1) · @human @lead\n- #general (t2) · everyone` },
      { kind: "roster", text: `The members of b${b.id}:\n- @lead (daemon · orchestrator) (you)\n- @w1 (daemon · worker)` },
    ]);

    // The lead's runs, one while w1 works and one after: each section is in its trace once.
    b.post({ author: "human", thread: "main", body: "while w1 works", wake: ["lead"] });
    await until(() => settled(b, "lead") === 1, "the lead's first run");
    release();
    await until(() => settled(b, "w1") === 1 && b.working === 0, "w1's run");
    b.post({ author: "human", thread: "main", body: "now that w1 is done", wake: ["lead"] });
    await until(() => settled(b, "lead") === 2 && b.working === 0, "the lead's second run");
    expect(contexts(b, "lead", "roster")).toHaveLength(1);
    expect(contexts(b, "lead", "threads")).toHaveLength(1);
  });

  it("F. a job's end and the note of a met wait are given whole beside a backlog that passes the budget", async () => {
    hub = openHub(200);
    const gate = join(root, "gate");
    fake.enqueueFor(
      "You are @lead",
      { toolCalls: [call("c1", "shell", { command: `until [ -e '${gate}' ]; do sleep 0.02; done; seq 1 30` })] },
      { text: "the job runs" },
      { text: "read the job's end" },
      { text: "read the reports" },
    );
    const b = hub.create({ cwd: work, text: "start the job" });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead" });
    await until(() => settled(b, "lead") === 1, "the run that started the job");
    /**
     * `n` reports by w1 that wake the lead, of 500 bytes each. A word from the lead before every
     * nine keeps the wake guard quiet (ten worker posts in a row that wake someone).
     */
    const reportsOf = (tag: string, n: number): number[] =>
      Array.from({ length: n }, (_, i) => {
        if (i % 9 === 0) b.post({ author: "lead", thread: "general", body: "noted, go on", wake: [] });
        return b.post({ author: "w1", thread: "general", body: `${tag}-${i} ${"r".repeat(500)}`, wake: ["lead"] }).seq;
      });

    // Forty reports by w1 that wake the lead, 20 KB in all; then the job ends.
    const reports = reportsOf("report", 40);
    await writeFile(gate, "");
    await until(() => settled(b, "lead") === 2, "the run the job's end started");
    const end = contexts(b, "lead", JOB_END_KIND)[0]!;
    expect(end).toMatch(/^Job j1 has ended: `until /);
    expect(end.endsWith(`\n${Array.from({ length: 20 }, (_, i) => String(i + 11)).join("\n")}`)).toBe(true);
    const g = given(wakes(b, "lead")[1]!);
    expect(g.headlines.length).toBeGreaterThan(0);
    expect(shown(g)).toEqual(reports.slice(g.noted));
    const s = sectionsOf(b, "lead")[1]!;
    expect(s.sections.find((x) => x.name === "job j1")).toEqual({ name: "job j1", bytes: bytes(end) });
    expect(s.bytes).toBeLessThanOrEqual(WAKE_BUDGET);

    // Forty more, held by a wait on w1, which is met at once: w1 is in no run.
    const more = reportsOf("more", 40);
    b.pass("lead", { members: ["w1"] });
    await until(() => settled(b, "lead") === 3, "the run the wait's end started");
    const wake = wakes(b, "lead")[2]!;
    expect(wake.startsWith("Every member you awaited has stopped: @w1. Read their reports with board_read.\n\nNew posts on")).toBe(true);
    const m = given(wake);
    expect(m.headlines.length).toBeGreaterThan(0);
    expect(shown(m)).toEqual(more.slice(m.noted));
    expect(sectionsOf(b, "lead")[2]!.sections.map((x) => x.name)).toEqual(["wait", "posts"]);
    expect(bytes(wake)).toBeLessThanOrEqual(WAKE_BUDGET);
  });

  it("H. the trace holds each wake's sections with their sizes, which add up to what the run was given", async () => {
    hub = openHub();
    await writeFile(join(work, "notes.txt"), "NOTES-TEXT\n");
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    fake.enqueueFor("You are @lead", { text: "first answer", hold }, { text: "answer to the follow-up" });
    const b = hub.create({ cwd: work, text: "read @notes.txt" });
    await until(() => fake.requests.length === 1, "the first model call");
    b.post({ author: "human", thread: "main", body: "and a follow-up", wake: ["lead"] });
    release();
    await until(() => settled(b, "lead") === 1 && b.working === 0, "the run");

    const all = events(b, "lead");
    const [start, inbox] = sectionsOf(b, "lead");
    expect(start).toMatchObject({ run: 1, at: "start", posts: { bodies: 1, headlines: 0, noted: 0, other_threads: 0 } });
    expect(start!.sections.map((x) => x.name)).toEqual(["threads", "roster", "posts", "files"]);
    // What the start gave: every context row before the record, but the project's own.
    const given = all.slice(0, all.indexOf(start!)).flatMap((e) => (e.type === "context" && !(STANDING_KINDS as readonly string[]).includes(e.kind) ? [e.text] : []));
    expect(given.join("\n\n")).toContain("NOTES-TEXT");
    expect(start!.bytes).toBe(given.reduce((n, t) => n + bytes(t), 0));
    expect(inbox).toMatchObject({ run: 1, at: "inbox", sections: [{ name: "posts" }] });
    expect(inbox!.bytes).toBe(all.flatMap((e) => (e.type === "inbox" ? [bytes(e.text)] : [])).reduce((n, x) => n + x, 0));
    for (const s of [start!, inbox!]) expect(s.sections.reduce((n, x) => n + x.bytes, 0)).toBe(s.bytes);
  });

  it("I. a daemon killed in a run whose wake had headlines and a closing note gives the same posts again; the cursor did not move", async () => {
    hub = openHub();
    fake.enqueueFor("You are @lead", { toolCalls: [call("c1", "shell", { command: "sleep 60" })] });
    const b = hub.create({ cwd: work });
    // Two hundred posts of #general for nobody (headlines for the lead), then the human's post that wakes it.
    for (let i = 0; i < 200; i++) b.post({ author: "human", thread: "general", body: `note-${i} ${"n".repeat(100)}`, wake: [] });
    b.post({ author: "human", thread: "main", body: "the task", wake: ["lead"] });
    await until(() => b.working === 1 && events(b, "lead").some((e) => e.type === "assistant_message"), "the lead's shell call");
    const cursor = store.cursor(b.id, "lead");
    const first = given(wakes(b, "lead")[0]!);
    expect(first.headlines.length).toBeGreaterThan(0);
    expect(first.noted).toBeGreaterThan(0);

    // The daemon dies in the call: a new one on the same database closes the run, and the cursor stays.
    const oldHub = hub;
    hub = openHub();
    expect(hub.loadAll()).toMatchObject({ boards: 1, interrupted: 1 });
    expect(store.cursor(b.id, "lead")).toBe(cursor);
    fake.enqueueFor("You are @lead", { text: "picked up again" });
    hub.startAll();
    const b2 = hub.get(b.id);
    await until(() => settled(b2, "lead") === 2 && b2.working === 0, "the resumed run");
    const runs = events(b2, "lead").filter((e) => e.type === "run_started");
    // It covers the same posts; its range ends later, at the end of the lost job that recovery recorded.
    expect(runs[1]).toMatchObject({ trigger: { kind: "resumed" }, from_board_seq: cursor });
    const resumed = wakes(b2, "lead")[1]!;
    expect(resumed.startsWith("Your previous run was interrupted")).toBe(true);
    // The same posts: the note of the interruption takes room, so a few more of the oldest may be
    // counted instead of shown, and none is lost.
    const again = given(resumed);
    expect(again.noted).toBeGreaterThanOrEqual(first.noted);
    expect(again.bodies.length + again.headlines.length + again.noted).toBe(first.bodies.length + first.headlines.length + first.noted);
    expect(shown(again)).toEqual(shown(first).slice(shown(first).length - shown(again).length));
    expect(store.cursor(b.id, "lead")).toBe(store.board(b.id)!.head_seq);
    await oldHub.interruptAll();
  });
});
