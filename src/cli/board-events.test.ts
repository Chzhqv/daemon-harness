import { describe, expect, it } from "vitest";
import { renderBoardEvent } from "./board.js";

const line = (seq: number, event: Record<string, unknown>): string => renderBoardEvent({ seq, event }, new Map());

describe("job events as lines", () => {
  it("says who started a job, where it went, who joined, who stops it and how it ended", () => {
    expect(line(7, { type: "job_spawned", job: 3, owner: "w1", command: "npm test\nnpm run build", foreground: true })).toBe("#7 job j3 started by @w1: npm test npm run build");
    expect(line(8, { type: "job_spawned", job: 4, owner: "w1", command: "x".repeat(300), foreground: false })).toBe(`#8 job j4 started by @w1 in the background: ${"x".repeat(99)}…`);
    expect(line(9, { type: "job_moved", job: 3, why: "wait_cut", after_ms: 25_004 })).toBe("#9 job j3 moved to the background after 25.0s (the wait was cut)");
    expect(line(10, { type: "job_moved", job: 3, why: "caller_gone", after_ms: 1200 })).toBe("#10 job j3 moved to the background after 1.2s (its caller went away)");
    expect(line(11, { type: "job_joined", job: 3, member: "w2" })).toBe("#11 @w2 joined job j3");
    expect(line(12, { type: "job_stop", job: 3, by: "lead", reason: "not needed" })).toBe("#12 job j3 is being stopped by @lead: not needed");
    expect(line(13, { type: "job_ended", job: 3, ended: "stopped", stopped_by: "lead", reason: "not needed", ms: 31_500 })).toBe("#13 job j3 ended: stopped by @lead (not needed) after 31.5s");
    expect(line(14, { type: "job_ended", job: 4, ended: "exited", exit_code: 2, ms: 40 })).toBe("#14 job j4 ended: exit 2 after 0.0s");
    expect(line(15, { type: "job_ended", job: 5, ended: "signalled", signal: "SIGSEGV", ms: 900 })).toBe("#15 job j5 ended: killed by SIGSEGV after 0.9s");
    expect(line(16, { type: "job_ended", job: 6, ended: "timed_out", stopped_by: "system", reason: "it ran past its time limit of 5000 ms", ms: 5100 })).toBe(
      "#16 job j6 ended: timed out and was stopped (it ran past its time limit of 5000 ms) after 5.1s",
    );
    expect(line(17, { type: "job_ended", job: 7, ended: "lost", reason: "the daemon was not running when it ended", ms: null })).toBe("#17 job j7 ended: not known (the daemon was not running when it ended)");
    expect(line(18, { type: "job_ended", job: 8, ended: "exited", exit_code: 0, ms: 31_000, owed: ["w1", "w2"] })).toBe("#18 job j8 ended: exit 0 after 31.0s -> @w1 @w2");
    expect(line(19, { type: "job_delivered", job: 8, member: "w1" })).toBe("#19 @w1 asked for the end of job j8 and was given it");
  });
});

describe("wait events as lines", () => {
  it("says whom a member waits for, for how long, and how its wait ended", () => {
    expect(line(20, { type: "wait_armed", member: "lead", members: ["w1", "w2"], timeout_ms: null })).toBe("#20 @lead waits for @w1 @w2 to stop");
    expect(line(21, { type: "wait_armed", member: "lead", members: ["w1"], timeout_ms: 600_000 })).toBe("#21 @lead waits for @w1 to stop (at most 600.0s)");
    expect(line(22, { type: "wait_ended", member: "lead", why: "met", members: ["w1", "w2"], working: [] })).toBe("#22 @lead's wait is over: @w1 @w2 have stopped -> @lead");
    expect(line(23, { type: "wait_ended", member: "lead", why: "timed_out", members: ["w1", "w2"], working: ["w2"] })).toBe("#23 @lead's wait timed out; still working: @w2 -> @lead");
    expect(line(24, { type: "wait_ended", member: "lead", why: "woken", members: ["w1"], working: [] })).toBe("#24 @lead's wait ended: something it did not wait for woke it");
    expect(line(25, { type: "wait_ended", member: "lead", why: "passed", members: ["w1"], working: [] })).toBe("#25 @lead's wait ended: it passed without one");
  });
});
