import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { descendants, groupExists, parsePs, parsePsEnv, parseRecord, pidMark, processStartTime, processTable, RUN_TAG_VAR, recordJob, recordTag, recordText, stopTree, tableReads, taggedProcesses, tagScans, treeBelow, type PidMark, type TableSource } from "./processes.js";

const hasSetsid = spawnSync("sh", ["-c", "command -v setsid"]).status === 0;
const hasPs = spawnSync("sh", ["-c", "command -v ps"]).status === 0;
const sources: TableSource[] = process.platform === "linux" ? ["proc", ...(hasPs ? (["ps"] as const) : [])] : ["ps"];

let dir: string;
const spawned: ChildProcess[] = [];
const pids: number[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "processes-"));
});

afterEach(async () => {
  for (const c of spawned.splice(0)) {
    try {
      process.kill(-(c.pid as number), "SIGKILL");
    } catch {
      // gone
    }
  }
  for (const p of pids.splice(0)) {
    try {
      process.kill(p, "SIGKILL");
    } catch {
      // gone
    }
  }
  await rm(dir, { recursive: true, force: true });
});

const until = async (cond: () => boolean, what: string, ms = 5000): Promise<void> => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

/** Runs `script` in a new group; resolves once it has written `n` lines of pids to its stdout. */
async function tree(script: string, n: number): Promise<{ root: ChildProcess; pids: number[] }> {
  const root = spawn("/bin/sh", ["-c", script], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  spawned.push(root);
  let out = "";
  await new Promise<void>((resolve) => {
    root.stdout?.on("data", (d: Buffer) => {
      out += d.toString();
      if (out.trim().split("\n").length >= n) resolve();
    });
  });
  const found = out.trim().split("\n").map(Number);
  pids.push(...found);
  return { root, pids: found };
}

/**
 * Whether a tree of four with one `setsid` child has stopped changing: all four are there, and the
 * `setsid` child has left its parent's group. Until then two reads of the tree, one after the
 * other, can differ in that child's group, and a test that compares two reads must wait for this.
 */
const settled = (members: { pid: number; pgid: number }[], root: number): boolean =>
  members.length >= 4 && members.some((m) => m.pid !== root && m.pgid === m.pid);

describe("parsePs", () => {
  it("reads pid, parent, group, zombie state and the start as epoch seconds", () => {
    const text = [
      "    1     0     1 Ss   Mon Dec  7 09:00:00 2026",
      "  812     1   812 S    Mon Dec  7 11:21:47 2026",
      "  813   812   812 Z+   Mon Dec  7 11:21:48 2026",
      "garbage line",
      "",
    ].join("\n");
    const t = parsePs(text);
    expect(t.map((p) => [p.pid, p.ppid, p.pgid, p.zombie])).toEqual([
      [1, 0, 1, false],
      [812, 1, 812, false],
      [813, 812, 812, true],
    ]);
    expect(Number(t[2]?.start) - Number(t[1]?.start)).toBe(1);
    expect(t[1]?.start).toMatch(/^\d+$/);
  });
});

describe("parsePsEnv", () => {
  it("finds the pids whose environment holds the whole tag", () => {
    const text = ["  10 sleep 5 A=1 DAEMON_RUN_TAG=ab B=2", "  11 sleep 5 DAEMON_RUN_TAG=abc", "  12 grep DAEMON_RUN_TAG=ab", "x 13 DAEMON_RUN_TAG=ab"].join("\n");
    expect(parsePsEnv(text, "DAEMON_RUN_TAG=ab")).toEqual([10, 12]);
  });
});

describe("records", () => {
  it("carry the run's tag on their own line, which the pid lines skip", () => {
    const text = recordText(40, [{ pid: 41, pgid: 41, start: "900" }], "0a1b");
    expect(text).toBe("40\ntag 0a1b\n41 900\n");
    expect(recordTag(text)).toBe("0a1b");
    expect(recordTag("40\n41 900\n")).toBeUndefined();
    expect(parseRecord(text)).toEqual([{ pid: 41, start: "900" }]);
  });

  it("carry the job they belong to on its own line, which the pid lines skip", () => {
    const text = recordText(100, [{ pid: 101, pgid: 100, start: "7" }], "ab12", { scope: "b3", id: 12 });
    expect(text).toBe("100\ntag ab12\njob b3 12\n101 7\n");
    expect(recordJob(text)).toEqual({ scope: "b3", id: 12 });
    expect(recordTag(text)).toBe("ab12");
    expect(parseRecord(text)).toEqual([{ pid: 101, start: "7" }]);
    expect(recordJob(recordText(100, [], "ab12"))).toBeUndefined();
  });

  it("round-trip the processes seen below a leader, skipping the leader line", () => {
    const text = recordText(40, [{ pid: 41, pgid: 41, start: "900" }, { pid: 42, pgid: 40, start: "901" }]);
    expect(text).toBe("40\n41 900\n42 901\n");
    expect(parseRecord(text)).toEqual([{ pid: 41, start: "900" }, { pid: 42, start: "901" }]);
    expect(parseRecord("40\n")).toEqual([]);
    expect(parseRecord("40\n1 5\n0 5\nx y\n7\n")).toEqual([]);
  });
});

describe.each(sources)("the process table from %s", (source) => {
  it("names the live process and not a dead one", async () => {
    expect(processStartTime(process.pid, source)).toMatch(/^\d+$/);
    expect(processStartTime(process.pid, source)).toBe(processStartTime(process.pid, source));
    const c = spawn("true", [], { stdio: "ignore" });
    await new Promise((r) => c.once("exit", r));
    expect(processStartTime(c.pid as number, source)).toBeNull();
  });

  it.runIf(hasSetsid)("finds every process below a root, a setsid one in its own group too", async () => {
    const { root, pids: [inGroup, ownGroup] } = await tree(`sleep 30 & echo $!; setsid sleep 30 & echo $!; wait`, 2);
    await until(() => descendants(root.pid as number, processTable(source)).length >= 2, "the tree");
    const below = descendants(root.pid as number, processTable(source));
    expect(below.find((d) => d.pid === inGroup)?.pgid).toBe(root.pid);
    expect(below.find((d) => d.pid === ownGroup)?.pgid).toBe(ownGroup);
  });

  it.runIf(hasSetsid)("stops the tree: the root's group, a setsid child, and a known process that left it", async () => {
    // The escaped one: started by a shell that has exited since, so it is no longer below the root.
    const { pids: [escaped] } = await tree(`(setsid sleep 30 & echo $!)`, 1);
    const knownStart = processStartTime(escaped as number, source) as string;
    const { root, pids: [inGroup, ownGroup] } = await tree(`sleep 30 & echo $!; setsid sleep 30 & echo $!; wait`, 2);
    await until(() => descendants(root.pid as number, processTable(source)).length >= 2, "the tree");
    const r = await stopTree(root.pid, [{ pid: escaped as number, pgid: escaped as number, start: knownStart }], 1000, source);
    expect(r).toEqual({ signalled: true, forced: false, remained: [] });
    // Gone when stopTree resolves: no wait here.
    for (const p of [root.pid as number, inGroup as number, ownGroup as number, escaped as number]) {
      expect(processStartTime(p, source), `pid ${p}`).toBeNull();
    }
  });

  it.runIf(hasSetsid)("finds and stops a tagged process that left its tree before anyone looked", async () => {
    const tag = `t${process.pid}${Date.now().toString(16)}`;
    const shell = spawn("/bin/sh", ["-c", "setsid sleep 30 > /dev/null 2>&1 & echo $!"], {
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, [RUN_TAG_VAR]: tag },
    });
    const pid = Number(await new Promise<string>((r) => shell.stdout?.once("data", (d: Buffer) => r(d.toString()))));
    pids.push(pid);
    await new Promise((r) => shell.once("exit", r));
    await until(() => taggedProcesses(tag, source).some((t) => t.pid === pid), "the tagged process");
    expect(descendants(process.pid, processTable(source)).some((d) => d.pid === pid)).toBe(false);
    expect((await stopTree(undefined, [], 1000, source, tag)).signalled).toBe(true);
    await until(() => processStartTime(pid, source) === null, "the tagged process to end");
  });

  it("never signals a known pid whose start time differs (a reused pid)", async () => {
    const c = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    spawned.push(c);
    const start = processStartTime(c.pid as number, source) as string;
    const r = await stopTree(undefined, [{ pid: c.pid as number, pgid: c.pid as number, start: String(Number(start) + 1) }], 200, source);
    expect(r.signalled).toBe(false);
    expect(processStartTime(c.pid as number, source)).toBe(start);
  });

  it("waits the grace for a process that cleans up on SIGTERM, and SIGKILLs one that ignores it", async () => {
    const marker = join(dir, "bye");
    const polite = spawn("/bin/sh", ["-c", `trap 'sleep 0.5; echo bye > "${marker}"; exit 0' TERM; echo ready; while :; do sleep 0.1; done`], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    spawned.push(polite);
    await new Promise((r) => polite.stdout?.once("data", r));
    expect(await stopTree(polite.pid, [], 2000, source)).toEqual({ signalled: true, forced: false, remained: [] });
    expect(existsSync(marker) && readFileSync(marker, "utf8").trim()).toBe("bye");

    const stubborn = spawn("/bin/sh", ["-c", `trap '' TERM; echo ready; while :; do sleep 0.1; done`], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    spawned.push(stubborn);
    await new Promise((r) => stubborn.stdout?.once("data", r));
    const t0 = Date.now();
    expect(await stopTree(stubborn.pid, [], 300, source)).toEqual({ signalled: true, forced: true, remained: [] });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(280);
    expect(processStartTime(stubborn.pid as number, source)).toBeNull(); // gone when stopTree resolves
  });

  it("T-G3b. its grace is on the monotonic clock: with the wall clock moved 10 minutes ahead once the stop has begun, a process that ignores SIGTERM gets its SIGKILL no earlier than the grace", async () => {
    const stubborn = spawn("/bin/sh", ["-c", `trap '' TERM; echo ready; while :; do sleep 0.05; done`], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    spawned.push(stubborn);
    await new Promise((r) => stubborn.stdout?.once("data", r));
    const grace = 1000;
    const kill = process.kill.bind(process);
    let killedAt: number | null = null;
    const sent = vi.spyOn(process, "kill").mockImplementation((target, signal) => {
      if (signal === "SIGKILL") killedAt ??= performance.now();
      return kill(target, signal);
    });
    const wall = Date.now.bind(Date);
    let moved: { mockRestore(): void } | undefined;
    try {
      const t0 = performance.now();
      const stopping = stopTree(stubborn.pid, [], grace, source);
      // The stop has sent SIGTERM and set its deadline: the wall clock jumps 10 minutes ahead.
      moved = vi.spyOn(Date, "now").mockImplementation(() => wall() + 10 * 60_000);
      const r = await stopping;
      expect(r).toEqual({ signalled: true, forced: true, remained: [] });
      expect(killedAt).not.toBeNull();
      // On the monotonic clock, from the call: the whole grace passed before the SIGKILL.
      expect(Math.floor(killedAt! - t0)).toBeGreaterThanOrEqual(grace);
      expect(processStartTime(stubborn.pid as number, source)).toBeNull();
    } finally {
      moved?.mockRestore();
      sent.mockRestore();
    }
  });

  it("returns only when what it killed is gone: nothing is left the moment it resolves", async () => {
    // Many times over, so a return that comes a moment before the death is caught. There is no
    // wait between the return and the look.
    for (let i = 0; i < 25; i++) {
      const stubborn = spawn("/bin/sh", ["-c", `trap '' TERM; echo ready; while :; do sleep 0.1; done`], {
        detached: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      spawned.push(stubborn);
      await new Promise((r) => stubborn.stdout?.once("data", r));
      const r = await stopTree(stubborn.pid, [], 20, source);
      const left = processStartTime(stubborn.pid as number, "proc");
      expect({ ...r, left }).toEqual({ signalled: true, forced: true, remained: [], left: null });
    }
  });

  // Pid 2 is the kernel's own (kthreadd) and root's, so a signal from this user is refused.
  it.runIf(process.platform === "linux" && process.getuid?.() !== 0)("says what remained when the wait for a killed process runs out", async () => {
    const start = processStartTime(2, source) as string;
    const t0 = Date.now();
    const r = await stopTree(undefined, [{ pid: 2, pgid: 0, start }], 30, source, undefined, 60);
    expect(r).toEqual({ signalled: true, forced: true, remained: [2] });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(85); // the grace, then the bounded wait
    expect(processStartTime(2, source)).toBe(start);
  });

  it.runIf(hasSetsid)("never signals a group it has seen empty: a leader that has exited, and a group that empties during the grace", async () => {
    const kill = vi.spyOn(process, "kill");
    try {
      // A leader that has exited, with nothing left in its group: its id is not signalled at all.
      const done = spawn("true", [], { detached: true, stdio: "ignore" });
      await new Promise((r) => done.once("exit", r));
      expect(await stopTree(done.pid, [], 100, source)).toEqual({ signalled: false, forced: false, remained: [] });
      expect(kill.mock.calls.filter(([target]) => target === -(done.pid as number))).toEqual([]);

      // The root's own group ends at SIGTERM while a setsid child ignores it: after the grace only
      // the child's group gets the SIGKILL.
      const { root, pids: [own] } = await tree(`setsid sh -c 'trap "" TERM; echo $$; while :; do sleep 0.1; done' & wait`, 1);
      await until(() => descendants(root.pid as number, processTable(source)).length >= 1, "the tree");
      kill.mockClear();
      expect(await stopTree(root.pid, [], 300, source)).toEqual({ signalled: true, forced: true, remained: [] });
      const sent = kill.mock.calls.map(([target, signal]) => `${String(signal)} ${String(target)}`);
      expect(sent).toContain(`SIGTERM ${-(root.pid as number)}`);
      expect(sent).toContain(`SIGKILL ${-(own as number)}`);
      expect(sent).not.toContain(`SIGKILL ${-(root.pid as number)}`);
    } finally {
      kill.mockRestore();
    }
  });

  it("never signals its own group or pid 1", async () => {
    const r = await stopTree(1, [{ pid: process.pid, pgid: process.pid, start: processStartTime(process.pid, source) as string }], 100, source);
    expect(r.signalled).toBe(false);
  });
});

it.runIf(process.platform === "linux" && hasSetsid)("the tree read from the kernel's child lists is the tree read from the whole table", async () => {
  const { root } = await tree(`sleep 30 & echo $!; setsid sleep 30 & echo $!; (sleep 30 & echo $!; wait) & wait`, 3);
  const shape = (members: { pid: number; pgid: number; start: string }[]) => members.map((d) => `${d.pid}:${d.pgid}:${d.start}`).sort();
  await until(() => settled(treeBelow(root.pid as number), root.pid as number), "the tree, with the setsid child in a group of its own");
  expect(shape(treeBelow(root.pid as number))).toEqual(shape(descendants(root.pid as number, processTable("proc"))));
  expect(treeBelow(root.pid as number, "ps").length).toBe(4); // any other source reads the table
});

it.runIf(process.platform === "linux")("finds a tagged process without a table, and says whether a group has a member", async () => {
  const tag = `t${process.pid}${Date.now().toString(16)}`;
  const c = spawn("sleep", ["30"], { detached: true, stdio: "ignore", env: { ...process.env, [RUN_TAG_VAR]: tag } });
  spawned.push(c);
  const pid = c.pid as number;
  await until(() => taggedProcesses(tag).length === 1, "the tagged process");
  expect(taggedProcesses(tag)).toEqual([{ pid, pgid: pid, start: processStartTime(pid) }]);
  expect(taggedProcesses(tag)).toEqual(taggedProcesses(tag, "proc", processTable("proc")));
  expect(taggedProcesses(`${tag}0`)).toEqual([]); // the whole tag, not a prefix
  expect(groupExists(pid)).toBe(true);
  process.kill(-pid, "SIGKILL");
  await new Promise((r) => c.once("exit", r));
  expect(groupExists(pid)).toBe(false);
  expect(groupExists(0)).toBe(false);
  expect(groupExists(1)).toBe(false);
});

it.runIf(process.platform === "linux")("with a mark of the pid counter, the tag scan reads only the pids given out since, and every pid when the counter may have gone round", async () => {
  const tag = `m${process.pid}${Date.now().toString(16)}`;
  const start = (): ChildProcess => {
    const c = spawn("sleep", ["30"], { detached: true, stdio: "ignore", env: { ...process.env, [RUN_TAG_VAR]: tag } });
    spawned.push(c);
    return c;
  };
  const before = start();
  await until(() => taggedProcesses(tag).length === 1, "the first tagged process");
  const mark = pidMark();
  expect(mark).not.toBeNull();
  if (mark === null) return;
  expect(mark.pid).toBeGreaterThanOrEqual(before.pid as number);
  const after = start();
  await until(() => taggedProcesses(tag).length === 2, "the second tagged process");
  expect(mark.tasks).toBeGreaterThan(1);
  const found = (since?: PidMark): number[] => taggedProcesses(tag, "proc", undefined, since).map((t) => t.pid).sort((a, b) => a - b);
  const both = [before.pid as number, after.pid as number].sort((a, b) => a - b);
  /** Which kind of search a call made: of the new pids only, or of every pid. */
  const kind = (since?: PidMark): { pids: number[]; search: "fresh" | "every" } => {
    const was = tagScans();
    const pids = found(since);
    const now = tagScans();
    expect(now.every - was.every + (now.fresh - was.fresh)).toBe(1);
    return { pids, search: now.fresh > was.fresh ? "fresh" : "every" };
  };

  // Since the mark: only the one started after it. The one before is not even read.
  expect(kind(mark)).toEqual({ pids: [after.pid], search: "fresh" });
  expect(kind()).toEqual({ pids: both, search: "every" });
  // The counter is below the mark: it wrapped once, so low pids were given out since, as were those above the mark.
  expect(kind({ ...mark, pid: 4_000_000_000 })).toEqual({ pids: both, search: "fresh" });
  const pidMax = Number(readFileSync("/proc/sys/kernel/pid_max", "utf8"));
  // So many processes since the mark that the counter may have gone all the way round: every pid is
  // read. Counted from the mark, not from 0: a machine started lately has created fewer than a round.
  expect(kind({ ...mark, forks: mark.forks - pidMax })).toEqual({ pids: both, search: "every" });
  // The counter passes over pids in use, so it goes round sooner where many are: with enough of
  // them at the mark, a round cannot be ruled out however few processes were created since.
  expect(kind({ ...mark, tasks: Math.ceil(pidMax / 3) })).toEqual({ pids: both, search: "every" });
  expect(kind({ ...mark, tasks: Math.floor(pidMax / 3) - 1000 })).toEqual({ pids: [after.pid], search: "fresh" });
  // A mark from the future (a counter that was reset): nothing is assumed, every pid is read.
  expect(kind({ ...mark, forks: mark.forks + 1_000_000_000 })).toEqual({ pids: both, search: "every" });
});

it.runIf(process.platform === "linux" && hasSetsid)(
  "200 short jobs, each leaving a tagged child in a new session: the search of the pids given out since the job began finds what the search of every pid finds, every time",
  async () => {
    const jobsRun = 200;
    const sideBySide = 8;
    const comm = (pid: number): string => {
      try {
        return readFileSync(`/proc/${pid}/comm`, "utf8").trim();
      } catch {
        return "";
      }
    };
    let narrow = 0;
    const one = async (i: number): Promise<void> => {
      const tag = `s${process.pid}x${i}x${Date.now().toString(16)}`;
      // As the job engine does: the mark first, then the process, tagged, in a group of its own.
      const mark = pidMark();
      expect(mark).not.toBeNull();
      if (mark === null) return;
      // The job ends at once. What it leaves has left its group and its session, so only the tag names it.
      const job = spawn("/bin/sh", ["-c", "setsid sleep 30 >/dev/null 2>&1 & echo $!"], { detached: true, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, [RUN_TAG_VAR]: tag } });
      let out = "";
      job.stdout?.on("data", (d: Buffer) => (out += d.toString()));
      await new Promise<void>((resolve) => job.once("close", () => resolve()));
      const child = Number(out.trim());
      expect(child, `job ${i} printed its child's pid`).toBeGreaterThan(1);
      pids.push(child);
      // Both searches must look at the same thing: wait until the child is `sleep` and changes no more.
      const end = Date.now() + 15_000;
      while (comm(child) !== "sleep") {
        if (Date.now() > end) throw new Error(`job ${i}: its child ${child} never became sleep`);
        await new Promise((r) => setTimeout(r, 1));
      }
      const was = tagScans();
      const sinceMark = taggedProcesses(tag, "proc", undefined, mark);
      if (tagScans().fresh > was.fresh) narrow += 1;
      const everyPid = taggedProcesses(tag, "proc");
      expect(sinceMark, `job ${i}: since the mark, against every pid`).toEqual(everyPid);
      expect(everyPid.map((t) => t.pid), `job ${i}: the child is found`).toEqual([child]);
      process.kill(child, "SIGKILL");
    };
    // Several at a time, so that pids are given out to others between a job's mark and its search.
    for (let i = 0; i < jobsRun; i += sideBySide) await Promise.all(Array.from({ length: Math.min(sideBySide, jobsRun - i) }, (_, k) => one(i + k)));
    // The comparison proves something only where the first search was the narrow one. It is, unless
    // this machine has so many tasks for its pid_max that a round of the counter cannot be ruled out.
    const pidMax = Number(readFileSync("/proc/sys/kernel/pid_max", "utf8"));
    const tasks = pidMark()?.tasks ?? 0;
    if (3 * tasks + 100_000 < pidMax - 300) expect(narrow).toBe(jobsRun);
  },
  120_000,
);

it.runIf(process.platform === "linux")("a stop looks at what it signalled directly and reads the whole table only now and then", async () => {
  // Ignores SIGTERM, so the stop waits out the whole grace of 600 ms, twelve polls, and then kills it.
  const c = spawn("/bin/sh", ["-c", 'trap "" TERM; echo ready; while :; do sleep 0.05; done'], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  spawned.push(c);
  await new Promise<void>((r) => c.stdout?.once("data", () => r()));
  const pid = c.pid as number;
  const before = tableReads();
  const t0 = Date.now();
  const r = await stopTree(pid, [], 600, "proc");
  const reads = tableReads() - before;
  expect(r).toEqual({ signalled: true, forced: true, remained: [] });
  expect(Date.now() - t0).toBeGreaterThanOrEqual(590);
  expect(processStartTime(pid)).toBeNull();
  // One at the start, one at every fifth poll, one when the grace is over; none is needed to see it gone.
  expect(reads).toBeGreaterThanOrEqual(2);
  expect(reads).toBeLessThanOrEqual(5);

  // One that goes at SIGTERM: the table is read once, to find the tree, and not again.
  const polite = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  spawned.push(polite);
  const again = tableReads();
  expect(await stopTree(polite.pid as number, [], 600, "proc")).toEqual({ signalled: true, forced: false, remained: [] });
  expect(tableReads() - again).toBe(1);
});

it.runIf(process.platform === "linux")("a group that one look finds without a member is never signalled again, even when the next look shows members", async () => {
  // Two groups that ignore SIGTERM. One look is made to say that the first has no member, as it
  // would for a group that ended and whose id another group then took. It must get no SIGKILL.
  const stubborn = async (): Promise<number> => {
    const c = spawn("/bin/sh", ["-c", 'trap "" TERM; echo ready; exec sleep 30'], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    spawned.push(c);
    await new Promise<void>((r) => c.stdout?.once("data", () => r()));
    return c.pid as number;
  };
  const a = await stubborn();
  const b = await stubborn();
  const real = process.kill.bind(process);
  const sent: [number, string | number][] = [];
  let lied = false;
  const spy = vi.spyOn(process, "kill").mockImplementation((pid: number, signal?: string | number) => {
    sent.push([pid, signal ?? "SIGTERM"]);
    if (pid === -a && signal === 0 && !lied) {
      lied = true;
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    }
    return real(pid, signal);
  });
  try {
    const r = await stopTree(a, [{ pid: b, pgid: b, start: processStartTime(b) as string }], 300, "proc");
    expect(r).toEqual({ signalled: true, forced: true, remained: [] });
  } finally {
    spy.mockRestore();
  }
  expect(lied).toBe(true);
  expect(sent).toContainEqual([-a, "SIGTERM"]);
  expect(sent).toContainEqual([-b, "SIGKILL"]);
  // After the look that found it empty, nothing more is sent to the first group: no signal, and no question.
  const from = sent.findIndex(([pid, signal]) => pid === -a && signal === 0);
  expect(sent.slice(from + 1).filter(([pid]) => pid === -a)).toEqual([]);
  expect(processStartTime(a)).not.toBeNull(); // it was never killed: the test's own cleanup ends it
  expect(processStartTime(b)).toBeNull();
});

it.runIf(process.platform === "linux" && hasPs && hasSetsid)("ps and /proc agree on a tree's shape", async () => {
  const { root } = await tree(`sleep 30 & echo $!; setsid sleep 30 & echo $!; (sleep 30 & echo $!; wait) & wait`, 3);
  const shape = (s: TableSource) =>
    descendants(root.pid as number, processTable(s))
      .map((d) => `${d.pid}:${d.pgid}`)
      .sort();
  await until(() => settled(descendants(root.pid as number, processTable("proc")), root.pid as number), "the tree, with the setsid child in a group of its own");
  expect(shape("ps")).toEqual(shape("proc"));
});
