import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { processStartTime, recordText } from "../agent/tools/processes.js";
import { sweepOrphans, type SweptJob } from "./orphans.js";

let dir: string;
const spawned: ChildProcess[] = [];
const logs: string[] = [];
const log = (m: string) => logs.push(m);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orphans-"));
  logs.length = 0;
});

afterEach(async () => {
  for (const c of spawned.splice(0)) {
    if (c.pid !== undefined) {
      try {
        process.kill(-c.pid, "SIGKILL");
      } catch {
        // gone
      }
    }
  }
  await rm(dir, { recursive: true, force: true });
});

const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));
const exited = (c: ChildProcess) =>
  c.exitCode !== null || c.signalCode !== null
    ? Promise.resolve()
    : new Promise<void>((r) => c.once("exit", () => r()));

function startSleep(): ChildProcess {
  const c = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  spawned.push(c);
  return c;
}

/** A group leader that ignores SIGTERM; resolves once the trap is in place. */
async function startStubborn(): Promise<ChildProcess> {
  const c = spawn("/bin/sh", ["-c", 'trap "" TERM; echo ready; sleep 30'], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  spawned.push(c);
  await new Promise<void>((r) => c.stdout?.once("data", () => r()));
  return c;
}

async function record(c: ChildProcess, start?: string): Promise<string> {
  const pid = c.pid as number;
  const name = `${pid}-${start ?? processStartTime(pid)}`;
  await writeFile(join(dir, name), "");
  return name;
}

describe("sweepOrphans", () => {
  it("ends a live orphan and deletes its record", async () => {
    const c = startSleep();
    await record(c);
    expect(await sweepOrphans(dir, log, { graceMs: 1000 })).toBe(1);
    await exited(c);
    expect(c.signalCode).toBe("SIGTERM");
    expect(await readdir(dir)).toEqual([]);
    expect(logs.length).toBeGreaterThan(0);
  });

  it("kills with SIGKILL a group that ignores SIGTERM, after the grace period", async () => {
    const c = await startStubborn();
    await record(c);
    const t0 = Date.now();
    expect(await sweepOrphans(dir, log, { graceMs: 400 })).toBe(1);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(380);
    await exited(c);
    expect(processStartTime(c.pid as number)).toBeNull();
    expect(await readdir(dir)).toEqual([]);
  });

  it("ends the whole group, not just the leader", async () => {
    const c = spawn("/bin/sh", ["-c", "sleep 30 & echo $!; wait"], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    spawned.push(c);
    const out = await new Promise<string>((r) => c.stdout?.once("data", (d: Buffer) => r(d.toString())));
    const child = Number(out.trim());
    await record(c);
    expect(await sweepOrphans(dir, log, { graceMs: 1000 })).toBe(1);
    // The sweep has sent the kill; the kernel ends the child a moment later.
    const end = Date.now() + 10_000;
    while (processStartTime(child) !== null && Date.now() < end) await sleepMs(5);
    expect(processStartTime(child)).toBeNull();
  });

  it("leaves a process alive when the start time differs, and deletes the record", async () => {
    const c = startSleep();
    const start = processStartTime(c.pid as number) as string;
    await record(c, String(Number(start) + 1));
    expect(await sweepOrphans(dir, log, { graceMs: 200 })).toBe(0);
    expect(await readdir(dir)).toEqual([]);
    await sleepMs(100);
    expect(c.exitCode).toBeNull();
    expect(c.signalCode).toBeNull();
    expect(processStartTime(c.pid as number)).toBe(start);
  });

  it("deletes the record of a dead pid", async () => {
    const c = spawn("true", [], { detached: true, stdio: "ignore" });
    spawned.push(c);
    const start = processStartTime(c.pid as number) ?? "12345";
    await exited(c);
    await record(c, start);
    expect(await sweepOrphans(dir, log, { graceMs: 200 })).toBe(0);
    expect(await readdir(dir)).toEqual([]);
  });

  it("ends the processes a record names below its leader, though they left its group and tree", async () => {
    const leader = startSleep();
    const escaped = startSleep(); // a group of its own, like a `setsid` command
    const reused = startSleep(); // recorded with another start time: someone else's pid now
    const start = (c: ChildProcess) => processStartTime(c.pid as number) as string;
    const name = `${leader.pid}-${start(leader)}`;
    await writeFile(join(dir, name), `${leader.pid}\n${escaped.pid} ${start(escaped)}\n${reused.pid} ${Number(start(reused)) + 1}\n`);
    expect(await sweepOrphans(dir, log, { graceMs: 1000 })).toBe(1);
    await exited(leader);
    await exited(escaped);
    await sleepMs(100);
    expect(processStartTime(reused.pid as number)).not.toBeNull();
    expect(await readdir(dir)).toEqual([]);
    expect(logs.join("\n")).toContain("1 process(es) recorded below it");
  });

  it("ends a recorded process whose leader is already gone", async () => {
    const leader = spawn("true", [], { detached: true, stdio: "ignore" });
    spawned.push(leader);
    const leaderStart = processStartTime(leader.pid as number) ?? "12345";
    await exited(leader);
    const escaped = startSleep();
    await writeFile(join(dir, `${leader.pid}-${leaderStart}`), `${leader.pid}\n${escaped.pid} ${processStartTime(escaped.pid as number)}\n`);
    expect(await sweepOrphans(dir, log, { graceMs: 1000 })).toBe(1);
    await exited(escaped);
  });

  it("ends the processes carrying a record's tag, though nobody saw them", async () => {
    const leader = startSleep();
    const tag = `feed${process.pid.toString(16)}`;
    const tagged = spawn("sleep", ["30"], { detached: true, stdio: "ignore", env: { ...process.env, DAEMON_RUN_TAG: tag } });
    spawned.push(tagged);
    await writeFile(join(dir, `${leader.pid}-${processStartTime(leader.pid as number)}`), `${leader.pid}\ntag ${tag}\n`);
    expect(await sweepOrphans(dir, log, { graceMs: 1000 })).toBe(1);
    await exited(leader);
    await exited(tagged);
  });

  it("tells which jobs it found: a leader with the recorded start time is stopped; a pid that is someone else's now, and a dead one, are not signalled", async () => {
    const found: SweptJob[] = [];
    const onJob = (j: SweptJob): number => found.push(j);
    const running = startSleep();
    const reused = startSleep();
    const dead = spawn("true", [], { detached: true, stdio: "ignore" });
    await exited(dead);
    const start = (c: ChildProcess): string => processStartTime(c.pid as number) as string;
    await writeFile(join(dir, `${running.pid}-${start(running)}`), recordText(running.pid as number, [], "aa11", { scope: "b3", id: 1 }));
    // The same pid, another start time: the job's leader is gone and its pid belongs to a bystander.
    await writeFile(join(dir, `${reused.pid}-${Number(start(reused)) + 1}`), recordText(reused.pid as number, [], "bb22", { scope: "b3", id: 2 }));
    await writeFile(join(dir, `${dead.pid}-12345`), recordText(dead.pid as number, [], "cc33", { scope: "b4", id: 9 }));
    // A record that is not a job's (a Claude Code run) is swept as before and not reported.
    const claude = startSleep();
    await writeFile(join(dir, `${claude.pid}-${start(claude)}`), recordText(claude.pid as number, [], "dd44"));

    expect(await sweepOrphans(dir, log, { graceMs: 200, onJob })).toBe(2);
    expect(found.sort((a, b) => a.id - b.id)).toEqual([
      { scope: "b3", id: 1, leaderAlive: true, remained: [] },
      { scope: "b3", id: 2, leaderAlive: false, remained: [] },
      { scope: "b4", id: 9, leaderAlive: false, remained: [] },
    ]);
    // Gone when the sweep returns; the bystander was never signalled.
    expect(processStartTime(running.pid as number)).toBeNull();
    expect(processStartTime(claude.pid as number)).toBeNull();
    expect([reused.exitCode, reused.signalCode, processStartTime(reused.pid as number)]).toEqual([null, null, start(reused)]);
    expect(await readdir(dir)).toEqual([]);
  });

  it("returns 0 for a missing directory", async () => {
    expect(await sweepOrphans(join(dir, "nope"), log)).toBe(0);
  });

  it("ignores names that do not match, and never signals pgid 0 or 1", async () => {
    for (const name of ["notes.txt", "12-", "-5", "abc-123", "1-1", "0-5", "12-34-56"]) {
      await writeFile(join(dir, name), "");
    }
    expect(await sweepOrphans(dir, log, { graceMs: 100 })).toBe(0);
    const left = (await readdir(dir)).sort();
    expect(left).toContain("notes.txt");
    expect(left).toContain("1-1");
    expect(left).toContain("0-5");
    expect(left).toContain("12-34-56");
  });

  it("handles records concurrently: two orphans cost about one grace period", async () => {
    const a = await startStubborn();
    const b = await startStubborn();
    await record(a);
    await record(b);
    const t0 = Date.now();
    expect(await sweepOrphans(dir, log, { graceMs: 600 })).toBe(2);
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(550);
    expect(took).toBeLessThan(1100);
    await exited(a);
    await exited(b);
    expect(await readdir(dir)).toEqual([]);
  });
});
