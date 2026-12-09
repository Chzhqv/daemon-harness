/**
 * Part 9g, T-G5: a test env's teardown leaves no process of its scratch home running, a daemon that
 * its CLI started detached included. The test reads /proc itself to find what is left, and kills by
 * pid whatever it finds afterwards, so it leaves nothing on any build of the harness. Linux only.
 */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createEnv, waitFor } from "../helpers/harness.js";

/** Every process this test may read, but its own, whose environment holds exactly `HOME=<home>`. */
function withHome(home: string): number[] {
  const out: number[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      if (readFileSync(`/proc/${name}/environ`, "latin1").split("\0").includes(`HOME=${home}`)) out.push(Number(name));
    } catch {
      // gone, or not ours to read
    }
  }
  return out;
}

describe("the test harness's teardown", () => {
  it.runIf(process.platform === "linux")("T-G5. leaves no process whose environment holds the env's HOME: the daemon that `daemon daemon restart` started detached, which no child of the env tracks, goes too", { timeout: 90_000 }, async () => {
    const e = await createEnv();
    const home = e.home;
    let tornDown = false;
    try {
      const first = await e.startDaemon();
      const restarted = await e.run(["daemon", "restart"], 30_000);
      expect(restarted.code, restarted.stderr.join("\n")).toBe(0);
      const pid = Number(/^daemon restarted \(pid (\d+)\)$/.exec(restarted.stdout.at(-1) ?? "")?.[1] ?? 0);
      expect(pid).toBeGreaterThan(0);
      expect(pid).not.toBe(first.pid);
      expect(withHome(home)).toEqual([pid]);

      await e.teardown();
      tornDown = true;
      expect(withHome(home)).toEqual([]);
    } finally {
      if (!tornDown) await e.teardown();
      // Whatever is still there, on any harness: killed by pid.
      for (const pid of withHome(home)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // gone
        }
      }
      await waitFor(() => withHome(home).length === 0, 10_000, `the processes of ${home} to be gone`);
    }
  });
});
