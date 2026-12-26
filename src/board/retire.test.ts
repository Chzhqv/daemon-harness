/**
 * The retire rules alone: when a worker is idle, the subtree a retire takes, the handle a spawn gets
 * for a retired one and the successor named for it, the note, and when a topic thread is archived.
 */
import { describe, expect, it } from "vitest";
import type { BoardEvent } from "../proto/board.js";
import { BoardFold } from "./fold.js";
import { handleBase, IDLE_RETIRE_MS, isIdle, nextFreeHandle, retireNote, subtree, successor, threadSettled, type IdleFacts } from "./retire.js";

/** A fold of `events`, one seq and one millisecond apart. */
class Log {
  readonly fold = new BoardFold(1);
  #seq = 0;
  constructor() {
    this.add({ type: "created", cwd: "/b", project_root: "/b" });
  }
  add(event: BoardEvent): this {
    this.#seq += 1;
    this.fold.apply({ board: 1, seq: this.#seq, at_ms: this.#seq * 10, event });
    return this;
  }
  member(handle: string, permission: "orchestrator" | "worker" | "client", owner: string | null = null): this {
    return this.add({ type: "member_added", handle, permission, owner, driver: permission === "client" ? null : "claude", cwd: "/b", options: {} });
  }
  retire(handle: string): this {
    return this.add({ type: "member_retired", handle, by: "human", reason: "done" });
  }
  post(author: string, thread: number, wake: string[] = []): this {
    return this.add({ type: "posted", thread, author, kind: "chat", body: "x", wake, refs: [], origin: "explicit" });
  }
}

const quiet = (): IdleFacts => ({
  eligible: true,
  busy: false,
  quietMs: IDLE_RETIRE_MS,
  topicMs: null,
  pending: false,
  wait: false,
  liveChild: false,
  job: false,
  awaitsReply: false,
  openAlert: false,
  followed: false,
  later: false,
});

describe("retire rules", () => {
  it("a worker is idle only when quiet for the window with nothing holding it", () => {
    expect(IDLE_RETIRE_MS).toBe(15 * 60_000);
    expect(isIdle(quiet())).toBe(true);
    expect(isIdle({ ...quiet(), topicMs: IDLE_RETIRE_MS + 1 })).toBe(true);
    const holds: [string, Partial<IdleFacts>][] = [
      ["not eligible", { eligible: false }],
      ["busy", { busy: true }],
      ["quiet for less than the window", { quietMs: IDLE_RETIRE_MS - 1 }],
      ["a recent topic post", { topicMs: 60_000 }],
      ["pending work", { pending: true }],
      ["a wait", { wait: true }],
      ["an active child", { liveChild: true }],
      ["a running job", { job: true }],
      ["a post still waiting for a reply", { awaitsReply: true }],
      ["an open alert", { openAlert: true }],
      ["a follower", { followed: true }],
      ["an open later post that wakes it", { later: true }],
    ];
    for (const [what, hold] of holds) expect(isIdle({ ...quiet(), ...hold }), what).toBe(false);
    // The window is a parameter: a test shortens it.
    expect(isIdle({ ...quiet(), quietMs: 300 }, 300)).toBe(true);
    expect(isIdle({ ...quiet(), quietMs: 299 }, 300)).toBe(false);
  });

  it("a retire takes the whole subtree deepest first and walks through retired members", () => {
    const log = new Log().member("lead", "orchestrator").member("a", "worker", "lead").member("a1", "worker", "a").member("a11", "worker", "a1").member("b", "worker", "lead");
    expect(subtree(log.fold.members, "a")).toEqual(["a11", "a1"]);
    log.retire("a1");
    expect(subtree(log.fold.members, "a"), "a retired middle still leads to its children").toEqual(["a11"]);
    expect(subtree(log.fold.members, "b")).toEqual([]);
    expect(log.fold.subtree("lead")).toEqual(["a11", "b", "a"]);
  });

  it("a spawn of a retired handle gets the next free suffix, and the successor is the newest active one that joined after the retire", () => {
    expect(handleBase("env")).toBe("env");
    expect(handleBase("env-12")).toBe("env");
    expect(handleBase("ui-board")).toBe("ui-board");
    expect(handleBase("w-")).toBe("w-");
    const taken = ["env", "env-2"];
    expect(nextFreeHandle("env", (c) => taken.includes(c))).toBe("env-3");
    expect(nextFreeHandle("env-2", (c) => taken.includes(c))).toBe("env-3");
    expect(nextFreeHandle("x".repeat(32), () => false)).toHaveLength(32);
    expect(nextFreeHandle("env", () => true)).toBeNull();

    // `env-2` was there before `env` retired: it is no successor of `env`; `env-3`, spawned after, is.
    const log = new Log().member("env", "worker").member("env-2", "worker").member("other", "worker");
    log.retire("env");
    expect(successor(log.fold.members, "env")).toBeNull();
    log.member("env-3", "worker");
    expect(successor(log.fold.members, "env")).toBe("env-3");
    expect(successor(log.fold.members, "other"), "an active handle has no successor").toBeNull();
    log.retire("env-3");
    expect(successor(log.fold.members, "env")).toBeNull();
  });

  it("the retire note says why", () => {
    expect(retireNote("x", "x", "done", 0)).toBe("retired @x · done");
    expect(retireNote("x", "y", "done", 1)).toBe("retired @x · by @y (+1 worker)");
    expect(retireNote("x", "y", "killed", 2)).toBe("retired @x · by @y · aborted (+2 workers)");
    expect(retireNote("x", "system", "idle", 0)).toBe("retired @x · idle 15m");
    expect(retireNote("x", "system", "idle", 0, 300)).toBe("retired @x · idle 0.3s");
  });

  it("a topic thread is settled once its workers retired and nothing waits for the human", () => {
    const log = new Log().member("lead", "orchestrator").member("b", "worker", "lead").member("r", "worker", "lead");
    log.add({ type: "thread_created", thread: 3, slug: "pair", title: null, created_by: "lead", participants: ["lead", "b", "r"] });
    const t = 3;
    expect(threadSettled(log.fold, t), "active workers keep it open").toBe(false);
    log.retire("b");
    expect(threadSettled(log.fold, t), "one active worker keeps it open").toBe(false);
    log.retire("r");
    expect(threadSettled(log.fold, t), "the lead does not hold it open").toBe(true);
    expect(threadSettled(log.fold, 1), "#main never").toBe(false);
    expect(threadSettled(log.fold, 2), "#general never").toBe(false);

    // A post that wakes the human, newer than the human's last post, holds it until the human answers.
    log.post("lead", t, ["human"]);
    expect(threadSettled(log.fold, t)).toBe(false);
    log.post("human", t);
    expect(threadSettled(log.fold, t)).toBe(true);
    // A client counts as the human.
    log.member("app", "client").post("lead", t, ["human"]);
    expect(threadSettled(log.fold, t)).toBe(false);
    log.post("app", t);
    expect(threadSettled(log.fold, t)).toBe(true);

    // A thread of everyone, or with no worker on it, is never settled.
    log.add({ type: "thread_created", thread: 4, slug: "all", title: null, created_by: "lead", participants: "all" });
    log.add({ type: "thread_created", thread: 5, slug: "leads", title: null, created_by: "lead", participants: ["lead"] });
    expect([threadSettled(log.fold, 4), threadSettled(log.fold, 5)]).toEqual([false, false]);
  });
});
