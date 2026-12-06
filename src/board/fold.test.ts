import { describe, expect, it } from "vitest";
import { parseMentions, type BoardEnvelope, type BoardEvent } from "../proto/board.js";
import { BoardFold, deliverable } from "./fold.js";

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

describe("parseMentions", () => {
  it("finds @handles in prose, once each, and ignores emails", () => {
    expect(parseMentions("hi @lead and @w-1, again @lead; mail a@b.c")).toEqual(["lead", "w-1"]);
  });
});
