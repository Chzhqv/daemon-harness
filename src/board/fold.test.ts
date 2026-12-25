import { describe, expect, it } from "vitest";
import { BoardEventSchema, parseMentions, type BoardEnvelope, type BoardEvent } from "../proto/board.js";
import { BoardFold, deliverable, heldBy, immediate, laterSlot } from "./fold.js";

function build(events: BoardEvent[]): { fold: BoardFold; envs: BoardEnvelope[] } {
  const fold = new BoardFold(1);
  const envs: BoardEnvelope[] = [];
  events.forEach((event, i) => {
    const env = { board: 1, seq: i + 1, at_ms: 1000 + i, event };
    envs.push(env);
    fold.apply(env);
  });
  return { fold, envs };
}

const created: BoardEvent = { type: "created", cwd: "/w", project_root: "/w" };
const member = (handle: string, permission: "orchestrator" | "worker", owner?: string): BoardEvent => ({
  type: "member_added",
  handle,
  permission,
  owner: owner ?? null,
  cwd: "/w",
  options: {},
});
const post = (thread: number, author: string, wake: string[]): BoardEvent => ({
  type: "posted",
  thread,
  author,
  kind: "chat",
  body: "b",
  wake,
  refs: [],
  origin: "explicit",
});

describe("BoardFold", () => {
  it("seeds #main for the human and #general for everyone", () => {
    const { fold } = build([created]);
    expect(fold.threads.get(1)?.slug).toBe("main");
    expect(fold.threads.get(1)?.participants).toEqual(["human"]);
    expect(fold.threads.get(2)?.participants).toBe("all");
  });

  it("invites a woken member into an explicit thread, from that post on", () => {
    const { fold } = build([created, member("w1", "worker"), post(1, "human", []), post(1, "human", ["w1"])]);
    expect(fold.wasParticipant(1, "w1", 3)).toBe(false);
    expect(fold.wasParticipant(1, "w1", 4)).toBe(true);
  });

  it("counts a member in an all-thread only from when it joined", () => {
    const { fold } = build([created, post(2, "human", []), member("w1", "worker")]);
    expect(fold.wasParticipant(2, "w1", 2)).toBe(false);
    expect(fold.wasParticipant(2, "w1", 3)).toBe(true);
  });

  it("walks owner chains and subtrees deepest first", () => {
    const { fold } = build([created, member("lead", "orchestrator"), member("a", "worker", "lead"), member("b", "worker", "a")]);
    expect(fold.ownerChain("b")).toEqual(["a", "lead"]);
    expect(fold.subtree("lead")).toEqual(["b", "a"]);
  });
});

describe("deliverable", () => {
  it("keeps the running jobs and the last job number: spawned, moved, joined, being stopped, ended", () => {
    const spawned = (job: number, owner: string): BoardEvent => ({
      type: "job_spawned",
      job,
      owner,
      command: "npm test",
      cwd: "/w",
      pid: 100 + job,
      start: "5",
      log: `/s/jobs/b1/j${job}.log`,
      foreground: true,
      timeout_ms: null,
    });
    const { fold } = build([
      created,
      member("lead", "orchestrator"),
      spawned(1, "lead"),
      spawned(2, "lead"),
      { type: "job_moved", job: 1, why: "wait_cut", after_ms: 25_000 },
      { type: "job_joined", job: 1, member: "w1" },
      { type: "job_joined", job: 1, member: "w1" },
      { type: "job_stop", job: 1, by: "lead", reason: "not needed", timeout: false },
      { type: "job_stop", job: 1, by: "system", reason: "the daemon is stopping", timeout: false },
      {
        type: "job_ended",
        job: 2,
        owner: "lead",
        command: "npm test",
        cwd: "/w",
        ended: "exited",
        exit_code: 0,
        signal: null,
        stopped_by: null,
        reason: null,
        ms: 12,
        tail: "ok\n",
        log: null,
        delivered_to: ["lead"],
        owed: [],
        remained: [],
      },
    ]);
    expect(fold.lastJob).toBe(2);
    expect([...fold.jobs.keys()]).toEqual([1]); // job 2 has ended
    const job = fold.jobs.get(1);
    expect(job).toMatchObject({ owner: "lead", pid: 101, start: "5", foreground: false, joined: ["w1"], spawned_ms: 1002 });
    expect(job?.stop).toEqual({ by: "lead", reason: "not needed", timeout: false }); // the first stop names it
  });

  it("wakes nobody for a job event that is not an end", () => {
    const { fold, envs } = build([
      created,
      member("lead", "orchestrator"),
      { type: "job_spawned", job: 1, owner: "lead", command: "true", cwd: "/w", pid: 9, start: "1", log: "/l", foreground: true, timeout_ms: null },
      { type: "job_moved", job: 1, why: "wait_cut", after_ms: 25_000 },
      { type: "job_joined", job: 1, member: "w1" },
      { type: "job_stop", job: 1, by: "lead", reason: "enough", timeout: false },
    ]);
    for (const env of envs.slice(2)) for (const h of ["lead", "w1", "human"]) expect(deliverable(h, env, fold)).toBeNull();
  });

  it("7. a job's end is deliverable to the members it is owed to, and to none that was given it: by its own wait, or by asking afterwards", () => {
    const ended = (job: number, deliveredTo: string[], owed: string[]): BoardEvent => ({
      type: "job_ended",
      job,
      owner: "w1",
      command: "npm test",
      cwd: "/w",
      ended: "exited",
      exit_code: 0,
      signal: null,
      stopped_by: null,
      reason: null,
      ms: 31_000,
      tail: "ok\n",
      log: "/s/jobs/b1/j1.log",
      delivered_to: deliveredTo,
      owed,
      remained: [],
    });
    const events: BoardEvent[] = [
      created,
      member("lead", "orchestrator"),
      member("w1", "worker", "lead"),
      member("w2", "worker", "lead"),
      ended(1, ["w2"], ["w1"]), // seq 5: in the background; w2 had joined and was waiting, w1 was not
      ended(2, ["w1"], []), // seq 6: never left the foreground: its starter's call has it
      ended(3, [], ["w1", "w2"]), // seq 7: nobody was waiting
    ];
    const before = build(events);
    const at = (envs: BoardEnvelope[], seq: number): BoardEnvelope => envs[seq - 1]!;
    expect(deliverable("w1", at(before.envs, 5), before.fold)).toEqual({ kind: "notified", seq: 5, from: "system", thread: 2, job: 1 });
    expect(deliverable("w2", at(before.envs, 5), before.fold)).toBeNull(); // its wait was answered
    expect(deliverable("lead", at(before.envs, 5), before.fold)).toBeNull(); // not its job
    for (const h of ["w1", "w2", "lead"]) expect(deliverable(h, at(before.envs, 6), before.fold)).toBeNull();
    expect(deliverable("w1", at(before.envs, 7), before.fold)?.job).toBe(3);
    expect(deliverable("w2", at(before.envs, 7), before.fold)?.job).toBe(3);
    expect([before.fold.jobEndGiven(1, "w2"), before.fold.jobEndGiven(1, "w1"), before.fold.jobEndGiven(9, "w1")]).toEqual([true, false, false]);
    expect(before.fold.endedJobs.get(3)).toMatchObject({ seq: 7, event: { job: 3, owed: ["w1", "w2"] } });

    // w1 asked for job 3 after it had ended and was given it: that end is no longer owed to w1.
    const after = build([...events, { type: "job_delivered", job: 3, member: "w1" }]);
    expect(deliverable("w1", at(after.envs, 7), after.fold)).toBeNull();
    expect(deliverable("w2", at(after.envs, 7), after.fold)?.job).toBe(3);
    expect(deliverable("w1", at(after.envs, 5), after.fold)?.job).toBe(1); // another job's end is untouched
    expect(deliverable("w1", at(after.envs, 8), after.fold)).toBeNull(); // the record itself wakes nobody

    // A log written before ends said who they are owed to: such an end wakes nobody.
    const old = BoardEventSchema.parse({ ...ended(4, [], []), owed: undefined });
    expect(old.type === "job_ended" && old.owed).toEqual([]);
  });

  it("delivers a post to whoever it wakes, never to its author", () => {
    const { fold, envs } = build([created, member("lead", "orchestrator"), post(1, "lead", ["lead", "human"])]);
    expect(deliverable("lead", envs[2]!, fold)).toBeNull();
    expect(deliverable("human", envs[2]!, fold)).toEqual({ kind: "notified", seq: 3, from: "lead", thread: 1 });
  });

  it("delivers wake all only to agents participating in the thread, never to the human", () => {
    const { fold, envs } = build([
      created,
      member("lead", "orchestrator"),
      member("w1", "worker"),
      { type: "thread_participants_added", thread: 1, handles: ["lead"] },
      post(1, "lead", ["all"]),
      post(2, "lead", ["all"]),
    ]);
    expect(deliverable("w1", envs[4]!, fold)).toBeNull(); // not in #main
    expect(deliverable("w1", envs[5]!, fold)).not.toBeNull(); // #general is everyone's
    expect(deliverable("human", envs[5]!, fold)).toBeNull();
  });

  it("does not deliver a post that only mentions", () => {
    const { fold, envs } = build([created, member("w1", "worker"), { ...post(2, "human", []), body: "@w1 look" } as BoardEvent]);
    expect(deliverable("w1", envs[2]!, fold)).toBeNull();
  });
});

describe("waits", () => {
  const armed = (members: string[], timeout_ms: number | null = null): BoardEvent => ({ type: "wait_armed", member: "lead", members, timeout_ms });
  const ended = (why: "met" | "timed_out" | "woken" | "passed"): BoardEvent => ({ type: "wait_ended", member: "lead", why, members: ["w1", "w2"], working: [] });

  it("keeps a member's armed wait, its deadline counted from the event, until it ends, is replaced or the member is retired", () => {
    const base = [created, member("lead", "orchestrator"), member("w1", "worker", "lead"), member("w2", "worker", "lead")];
    const { fold } = build([...base, armed(["w1", "w2"], 5000)]);
    expect(fold.waits.get("lead")).toEqual({ seq: 5, members: ["w1", "w2"], deadline: 1004 + 5000 });
    expect(build([...base, armed(["w1", "w2"])]).fold.waits.get("lead")?.deadline).toBeNull();
    expect(build([...base, armed(["w1", "w2"]), armed(["w2"])]).fold.waits.get("lead")).toEqual({ seq: 6, members: ["w2"], deadline: null });
    for (const why of ["met", "timed_out", "woken", "passed"] as const) expect(build([...base, armed(["w1"]), ended(why)]).fold.waits.has("lead")).toBe(false);
    expect(build([...base, armed(["w1"]), { type: "member_retired", handle: "lead", by: "human", reason: "done" }]).fold.waits.has("lead")).toBe(false);
    // The wait of one member is no other's.
    expect(build([...base, armed(["w1"]), { type: "member_retired", handle: "w1", by: "lead", reason: "done" }]).fold.waits.has("lead")).toBe(true);
  });

  it("tells the member that waited, and nobody else, that its wait was met or timed out; a wait woken or passed tells nobody", () => {
    const base = [created, member("lead", "orchestrator"), member("w1", "worker", "lead"), armed(["w1"])];
    for (const why of ["met", "timed_out"] as const) {
      const { fold, envs } = build([...base, ended(why)]);
      expect(deliverable("lead", envs[4]!, fold)).toEqual({ kind: "notified", seq: 5, from: "system", thread: 2, wait: why });
      expect(deliverable("w1", envs[4]!, fold)).toBeNull();
      expect(deliverable("human", envs[4]!, fold)).toBeNull();
    }
    for (const why of ["woken", "passed"] as const) {
      const { fold, envs } = build([...base, ended(why)]);
      expect(deliverable("lead", envs[4]!, fold)).toBeNull();
    }
    // The wait itself is no message.
    const { fold, envs } = build(base);
    expect(deliverable("lead", envs[3]!, fold)).toBeNull();
  });

  it("holds only posts by the members waited for; a human or system post, a job's end, a wait's end and anyone else's post start the run at once or end the wait", () => {
    const { fold, envs } = build([
      created,
      member("lead", "orchestrator"),
      member("w1", "worker", "lead"),
      member("w2", "worker", "lead"),
      armed(["w1"]),
      post(2, "w1", ["lead"]),
      post(2, "w2", ["lead"]),
      post(1, "human", ["lead"]),
      post(2, "system", ["lead"]),
      { type: "job_ended", job: 1, owner: "lead", command: "x", cwd: "/w", ended: "exited", exit_code: 0, signal: null, stopped_by: null, reason: null, ms: 5, tail: "", log: null, delivered_to: [], owed: ["lead"], remained: [] },
      ended("met"),
    ]);
    const wait = fold.waits.get("lead") ?? { seq: 5, members: ["w1"], deadline: null };
    const d = (i: number) => deliverable("lead", envs[i]!, fold)!;
    expect([5, 6, 7, 8, 9, 10].map((i) => immediate(d(i), fold))).toEqual([false, false, true, true, true, true]);
    expect([5, 6, 7, 8, 9, 10].map((i) => heldBy(wait, d(i), fold))).toEqual([true, false, false, false, false, false]);
    expect(heldBy(undefined, d(5), fold)).toBe(false);
  });
});

describe("later posts", () => {
  const MIN = 60_000;
  const set = (later: number, due_ms: number, every_ms: number | null = null): BoardEvent => ({ type: "later_set", later, thread: 2, body: "check the deploy", wake: ["w1"], due_ms, every_ms, by: "human" });
  const fired = (later: number, slot_ms: number, post = 9): BoardEvent => ({ type: "later_fired", later, slot_ms, post });
  const cancelled = (later: number, by = "human"): BoardEvent => ({ type: "later_cancelled", later, by });
  const base = [created, member("w1", "worker")];

  it("keeps a one-time later post open, due at its time, until it is posted once", () => {
    const { fold } = build([...base, set(1, 5000)]);
    expect([...fold.laters.values()]).toEqual([{ id: 1, thread: 2, body: "check the deploy", wake: ["w1"], due_ms: 5000, every_ms: null, by: "human", next_ms: 5000 }]);
    expect(fold.endedLaters.size).toBe(0);

    const after = build([...base, set(1, 5000), fired(1, 5000)]).fold;
    expect(after.laters.size).toBe(0);
    expect(after.endedLaters.get(1)).toBe("posted");
    // A fire of a later post that is not open changes nothing.
    expect(build([...base, set(1, 5000), fired(1, 5000), fired(1, 5000), fired(7, 5000)]).fold.endedLaters).toEqual(new Map([[1, "posted"]]));
  });

  it("a repeating one is due next at the first slot after its last fired slot: after zero, one and several fires, and after a fire that skipped slots", () => {
    const next = (...fires: number[]): number | undefined => build([...base, set(1, 5000, 10 * MIN), ...fires.map((slot) => fired(1, slot))]).fold.laters.get(1)?.next_ms;
    expect(next()).toBe(5000);
    expect(next(5000)).toBe(5000 + 10 * MIN);
    expect(next(5000, 5000 + 10 * MIN, 5000 + 20 * MIN)).toBe(5000 + 30 * MIN);
    // One fire for the latest of four slots that passed while nothing could post: the next is one interval after it.
    expect(next(5000 + 30 * MIN)).toBe(5000 + 40 * MIN);
    // A slot between two of its own is followed by the next of its own.
    expect(next(5000 + 25 * MIN)).toBe(5000 + 30 * MIN);
    // It stays open, with what it posts.
    expect(build([...base, set(1, 5000, 10 * MIN), fired(1, 5000)]).fold.laters.get(1)).toMatchObject({ id: 1, body: "check the deploy", wake: ["w1"], due_ms: 5000, every_ms: 10 * MIN });
  });

  it("the slot to post for at a time is the latest that has passed: none before the next slot, that slot at its time, and the last of those missed", () => {
    expect(laterSlot({ next_ms: 5000, every_ms: null }, 4999)).toBeNull();
    expect(laterSlot({ next_ms: 5000, every_ms: null }, 5000)).toBe(5000);
    expect(laterSlot({ next_ms: 5000, every_ms: null }, 5000 + 90 * MIN)).toBe(5000);
    const every = { next_ms: 5000, every_ms: 10 * MIN };
    expect(laterSlot(every, 4999)).toBeNull();
    expect(laterSlot(every, 5000)).toBe(5000);
    expect(laterSlot(every, 5000 + 10 * MIN - 1)).toBe(5000);
    expect(laterSlot(every, 5000 + 10 * MIN)).toBe(5000 + 10 * MIN);
    expect(laterSlot(every, 5000 + 35 * MIN)).toBe(5000 + 30 * MIN);
  });

  it("a cancelled later post is open no more, whether it repeats or not, and one that is over is not cancelled again", () => {
    const { fold } = build([...base, set(1, 5000), set(2, 6000, 10 * MIN), fired(2, 6000), cancelled(1), cancelled(2, "system")]);
    expect(fold.laters.size).toBe(0);
    expect(fold.endedLaters).toEqual(new Map([[1, "cancelled"], [2, "cancelled"]]));
    // Posted for its one time, then a cancel: it stays posted.
    expect(build([...base, set(1, 5000), fired(1, 5000), cancelled(1)]).fold.endedLaters.get(1)).toBe("posted");
    expect(build([...base, cancelled(4)]).fold.endedLaters.size).toBe(0);
  });

  it("numbers count from 1 per board, and the open ones are counted without those posted or cancelled", () => {
    const one = build([...base, set(1, 5000), set(2, 6000), set(3, 7000, 10 * MIN), fired(1, 5000), cancelled(2)]);
    expect(one.fold.lastLater).toBe(3);
    expect([...one.fold.laters.keys()]).toEqual([3]);
    // Another board's fold has its own count.
    const other = new BoardFold(2);
    other.apply({ board: 2, seq: 1, at_ms: 1000, event: created });
    expect(other.lastLater).toBe(0);
    other.apply({ board: 2, seq: 2, at_ms: 1001, event: set(1, 5000) });
    expect([other.lastLater, other.laters.size]).toEqual([1, 1]);
  });

  it("wakes nobody by itself: the post made of it does", () => {
    const { fold, envs } = build([...base, set(1, 5000, 10 * MIN), post(2, "human", ["w1"]), fired(1, 5000, 4), cancelled(1)]);
    for (const i of [2, 4, 5]) for (const h of ["w1", "human"]) expect(deliverable(h, envs[i]!, fold)).toBeNull();
    expect(deliverable("w1", envs[3]!, fold)).toEqual({ kind: "notified", seq: 4, from: "human", thread: 2 });
  });

  it("the three events pass the schema, and a `later_set` without a wake list wakes nobody", () => {
    for (const e of [set(1, 5000), set(2, 5000, MIN), fired(1, 5000), cancelled(1)]) expect(BoardEventSchema.parse(e)).toEqual(e);
    const bare = BoardEventSchema.parse({ type: "later_set", later: 1, thread: 2, body: "x", due_ms: 5000, every_ms: null, by: "human" });
    expect(bare.type === "later_set" && bare.wake).toEqual([]);
    expect(BoardEventSchema.safeParse({ ...set(1, 5000), later: 0 }).success).toBe(false);
    expect(BoardEventSchema.safeParse({ ...set(1, 5000), every_ms: 0 }).success).toBe(false);
  });
});

describe("parseMentions", () => {
  it("finds @handles in prose, once each, and ignores emails", () => {
    expect(parseMentions("hi @lead and @w-1, again @lead; mail a@b.c")).toEqual(["lead", "w-1"]);
  });
});
