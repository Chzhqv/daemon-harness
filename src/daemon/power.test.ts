/**
 * The sleep inhibitor (`[power] keep_awake`), driven by hand: the setting, the work and the clock are
 * the test's, and `systemd-inhibit` is a script that records its start and runs `cat` (see
 * test/helpers/fake-inhibit.ts). No real inhibitor is taken.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { INHIBIT_ARGV, RUN_CHILD, RUN_EXEC, fakeInhibit, groupOf, inhibitStarts } from "../../test/helpers/fake-inhibit.js";
import { statePaths } from "../paths.js";
import { CHECK_MS, HOLD_AWAKE_MS, INHIBIT_ARGS, INHIBIT_PROGRAM, KILL_AFTER_MS, LINGER_MS, keepAwake, keepAwakeSetting, workAhead, type KeepAwake, type KeepAwakeOptions } from "./power.js";

const TAKEN = "power: keeping the computer awake while members work";
const RELEASED = "power: released";

let root: string;
let calls: string;
let logs: string[];
const rigs: Rig[] = [];

/** One inhibitor under test: the setting, the work and the clock are fields the test sets. */
interface Rig {
  power: KeepAwake;
  on: boolean;
  busy: boolean;
  /** The monotonic clock, in ms. */
  t: number;
}

function rig(program: string, extra: Partial<KeepAwakeOptions> = {}): Rig {
  const world = { on: true, busy: false, t: 0 };
  const power = keepAwake({ enabled: () => world.on, busy: () => world.busy, log: (m) => logs.push(m), program, now: () => world.t, ...extra });
  const r: Rig = Object.assign(world, { power });
  rigs.push(r);
  return r;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "daemon-power-"));
  calls = join(root, "calls");
  logs = [];
});

afterEach(async () => {
  await Promise.all(rigs.splice(0).map((r) => r.power.stop()));
  // Whatever a failed test left of a group it started.
  for (const s of inhibitStarts(calls)) {
    try {
      process.kill(-s.pid, "SIGKILL");
    } catch {
      // gone, as it should be
    }
  }
  rmSync(root, { recursive: true, force: true });
});

async function until(cond: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 10_000;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Lets a failed spawn be reported: Node does that on the next tick. */
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const held = (r: Rig): Promise<void> => until(() => r.power.state() === "holding", "the inhibitor to be held");

it("runs systemd-inhibit from the PATH, blocks sleep and idle, and waits 60 s before it lets go", () => {
  expect([INHIBIT_PROGRAM, [...INHIBIT_ARGS]]).toEqual(["systemd-inhibit", INHIBIT_ARGV]);
  expect([LINGER_MS, CHECK_MS, KILL_AFTER_MS]).toEqual([60_000, 2_000, 3_000]);
});

it("is taken when work starts, with exactly the arguments, and is not started twice while it is held", async () => {
  const r = rig(fakeInhibit(join(root, "bin"), calls));
  r.power.check();
  expect(r.power.state()).toBe("idle");
  r.busy = true;
  r.power.check();
  await held(r);
  const [first] = inhibitStarts(calls);
  expect(first?.args).toEqual(["--what=sleep:idle", "--who=Daemon Harness", "--why=agents are working", "--mode=block", "cat"]);
  expect(groupOf(first!.pid)).toEqual(["cat"]); // the script became the command: the real `cat` holds the pipe
  for (let i = 0; i < 5; i++) r.power.check();
  expect(r.power.state()).toBe("holding");
  // The stop waits for every process it ever started, so a second one would have recorded itself by now.
  await r.power.stop();
  expect(inhibitStarts(calls)).toHaveLength(1);
  expect(logs).toEqual([TAKEN, RELEASED]);
});

it.each([
  ["the command in the program's place", RUN_EXEC, ["cat"]],
  ["the command as the program's child, as with the real one", RUN_CHILD, ["cat", "systemd-inhibit"]],
])("is released 60 s after the work has ended, and work that starts again inside that time keeps the same inhibitor (%s)", async (_name, run, processes) => {
  const r = rig(fakeInhibit(join(root, "bin"), calls, run));
  r.busy = true;
  r.power.check();
  await held(r);
  const pid = inhibitStarts(calls)[0]!.pid;
  expect(groupOf(pid)).toEqual(processes);

  r.busy = false;
  r.t = 1_000;
  r.power.check(); // the work is first seen to be over
  r.t = 60_999;
  r.power.check();
  expect(r.power.state()).toBe("holding");
  r.busy = true; // a second run, inside the 60 s
  r.power.check();
  r.busy = false;
  r.t = 70_000;
  r.power.check(); // the 60 s start again here
  r.t = 129_999;
  r.power.check();
  expect([r.power.state(), groupOf(pid), logs]).toEqual(["holding", processes, [TAKEN]]);

  r.t = 130_000;
  r.power.check();
  expect(r.power.state()).toBe("idle");
  await until(() => groupOf(pid).length === 0, "the program and its cat to be gone");
  await until(() => logs.length === 2, "the release to be logged");
  expect(logs).toEqual([TAKEN, RELEASED]);
  expect(inhibitStarts(calls)).toHaveLength(1); // one inhibitor, from the first run to the release

  // Work after the release takes a new one.
  r.busy = true;
  r.power.check();
  await held(r);
  expect(inhibitStarts(calls)).toHaveLength(2);
  expect(logs).toEqual([TAKEN, RELEASED, TAKEN]);
});

it("is released at once when the setting is turned off while it is held, and taken when it is turned on while work is under way", async () => {
  const r = rig(fakeInhibit(join(root, "bin"), calls));
  r.on = false;
  r.busy = true;
  r.power.check();
  expect(r.power.state()).toBe("off");
  r.on = true;
  r.power.check();
  await held(r);
  const pid = inhibitStarts(calls)[0]!.pid;

  r.on = false;
  r.power.check(); // the work goes on, and no time has passed
  expect(r.power.state()).toBe("off");
  await until(() => groupOf(pid).length === 0, "the inhibitor to be gone");
  await r.power.stop();
  expect(logs).toEqual([TAKEN, RELEASED]);
  expect(inhibitStarts(calls)).toHaveLength(1); // nothing was started while it was off
});

it("logs one line when the program is missing and does not try again, until the setting is turned off and on", async () => {
  const program = join(root, "bin", "systemd-inhibit"); // never written
  const line = `power: ${program} is not installed, so the computer is not kept awake`;
  const r = rig(program);
  r.busy = true;
  r.power.check();
  await until(() => logs.length === 1, "the failure to be logged");
  expect(r.power.state()).toBe("unavailable");
  for (let i = 0; i < 5; i++) {
    r.power.check();
    await turn();
  }
  expect(logs).toEqual([line]);

  r.on = false;
  r.power.check();
  expect(r.power.state()).toBe("off");
  r.on = true;
  r.power.check(); // the setting changed: one more try
  await until(() => logs.length === 2, "the second failure to be logged");
  for (let i = 0; i < 5; i++) {
    r.power.check();
    await turn();
  }
  await r.power.stop();
  expect(logs).toEqual([line, line]);
});

it("logs one line, with what the program said, when it exits at once with an error, and does not start it again", async () => {
  const program = fakeInhibit(join(root, "bin"), calls, "echo 'Failed to inhibit: no logind\n  here' >&2\nexit 1");
  const r = rig(program);
  r.busy = true;
  r.power.check();
  await until(() => logs.length === 1, "the failure to be logged");
  expect(r.power.state()).toBe("unavailable");
  for (let i = 0; i < 5; i++) {
    r.power.check();
    await turn();
  }
  await r.power.stop();
  expect(inhibitStarts(calls)).toHaveLength(1);
  expect(logs).toEqual([`power: ${program} exited with code 1, so the computer is not kept awake: Failed to inhibit: no logind here`]);
});

it("is released by the stop, which returns once the process is gone, and nothing is taken afterwards", async () => {
  const r = rig(fakeInhibit(join(root, "bin"), calls, RUN_CHILD));
  r.busy = true;
  r.power.check();
  await held(r);
  const pid = inhibitStarts(calls)[0]!.pid;
  expect(groupOf(pid)).toEqual(["cat", "systemd-inhibit"]);
  await r.power.stop();
  expect(groupOf(pid)).toEqual([]);
  expect(logs).toEqual([TAKEN, RELEASED]);

  r.power.check();
  r.power.start();
  await r.power.stop();
  expect(inhibitStarts(calls)).toHaveLength(1);
  expect(logs).toEqual([TAKEN, RELEASED]);
});

it("kills the process group of a program that does not end when its pipe is closed", async () => {
  // It starts a child that never reads its input, answers as `cat` would, and waits for the child.
  const r = rig(fakeInhibit(join(root, "bin"), calls, "sleep 300 &\necho\nwait"), { killAfterMs: 200 });
  r.busy = true;
  r.power.check();
  await held(r);
  const pid = inhibitStarts(calls)[0]!.pid;
  await until(() => groupOf(pid).join() === "sleep,systemd-inhibit", "the program's child to run");
  r.on = false;
  r.power.check();
  expect(groupOf(pid)).toEqual(["sleep", "systemd-inhibit"]); // the pipe is closed, and it does not care
  // The child holds the program's output open: the stop returns only if the whole group was killed.
  await r.power.stop();
  expect(groupOf(pid)).toEqual([]);
  expect(logs).toEqual([TAKEN, RELEASED]);
});

it("says unavailable once the program is killed while it held the lock, and cat, left behind, ends too", async () => {
  const program = fakeInhibit(join(root, "bin"), calls, RUN_CHILD);
  const r = rig(program, { killAfterMs: 200 });
  r.busy = true;
  r.power.check();
  await held(r);
  const pid = inhibitStarts(calls)[0]!.pid;
  expect(groupOf(pid)).toEqual(["cat", "systemd-inhibit"]);
  // The program only, not its group: `cat` holds the pipes the daemon reads. Node closes the
  // child's standard input when the child exits, so `cat` ends and the pipes close.
  process.kill(pid, "SIGKILL");
  await until(() => r.power.state() === "unavailable", "the lost lock to show");
  await until(() => groupOf(pid).length === 0, "cat to end");
  await until(() => logs.length === 2, "the loss to be logged");
  expect(logs).toEqual([TAKEN, `power: ${program} was ended by SIGKILL, so the computer is not kept awake`]);
  // It is not taken again by itself.
  for (let i = 0; i < 5; i++) {
    r.power.check();
    await turn();
  }
  expect(inhibitStarts(calls)).toHaveLength(1);
  expect(r.power.state()).toBe("unavailable");
});

it("counts as work what is under way, and a member on hold that runs again by itself within six hours", () => {
  expect(HOLD_AWAKE_MS).toBe(6 * 60 * 60_000);
  const asked: number[] = [];
  const boards = {
    busy: false,
    soon: false,
    resumesWithin(ms: number): boolean {
      asked.push(ms);
      return this.soon;
    },
  };
  const ahead = workAhead(boards);
  expect(ahead()).toBe(false);
  boards.soon = true;
  expect(ahead()).toBe(true);
  boards.soon = false;
  boards.busy = true;
  expect(ahead()).toBe(true);
  // The holds are asked about with the six hours, and not at all while work is under way.
  expect(asked).toEqual([HOLD_AWAKE_MS, HOLD_AWAKE_MS]);
});

it("checks at the start and then on a timer that does not keep the process alive", async () => {
  const timers = vi.spyOn(globalThis, "setInterval");
  try {
    const r = rig(fakeInhibit(join(root, "bin"), calls), { checkMs: 10 });
    expect(r.power.state()).toBe("off"); // the setting is not read before the first check
    r.power.start();
    expect(r.power.state()).toBe("idle");
    const timer = timers.mock.results.at(-1)?.value as NodeJS.Timeout;
    expect(timer.hasRef()).toBe(false);
    // From here only the timer checks.
    r.busy = true;
    await held(r);
    const pid = inhibitStarts(calls)[0]!.pid;
    r.busy = false;
    await until(() => {
      r.t += 30_000; // the test's clock runs on until a check has seen 60 s without work
      return r.power.state() === "idle";
    }, "the timer's checks to release it");
    await until(() => groupOf(pid).length === 0, "the inhibitor to be gone");
    expect(inhibitStarts(calls)).toHaveLength(1);
  } finally {
    timers.mockRestore();
  }
});

it("reads the setting at each call, off by default, and keeps the last value while the config cannot be read", () => {
  const paths = statePaths(join(root, "home"));
  mkdirSync(join(paths.home, ".daemon"), { recursive: true });
  const setting = keepAwakeSetting(paths);
  expect(setting()).toBe(false); // no config file
  writeFileSync(paths.configFile, "[power]\nkeep_awake = true\n");
  expect(setting()).toBe(true);
  writeFileSync(paths.configFile, "[power\nkeep_awake = ");
  expect(setting()).toBe(true); // a typo drops nothing
  writeFileSync(paths.configFile, "[power]\nkeep_awake = false\n");
  expect(setting()).toBe(false);
  writeFileSync(paths.configFile, `[power]\nkeep_awake = "yes"\n`);
  expect(setting()).toBe(false); // and takes nothing
  writeFileSync(paths.configFile, "[power]\nkeep_awake = true\n");
  expect(setting()).toBe(true);
  writeFileSync(paths.configFile, `default_model = "x/y"\n`);
  expect(setting()).toBe(false); // not named: off
});
