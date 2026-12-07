/** The oracle must see what the leak guard cannot, and must not blame a process that is still parented. */
import { execFileSync, spawn } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { killVerified, proc, strays, withMarker } from "../helpers/oracle.js";

// Each marker is a sleep length, so it is on the command line; `timeout` ends it if a test dies.
const mark = (n: number): string => `30.${process.pid}${n}`;
const used: string[] = [];

afterEach(() => {
  for (const m of used.splice(0)) for (const p of withMarker(m)) killVerified(p);
});

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 300));

describe.runIf(process.platform === "linux")("the stray oracle", () => {
  it.each([
    ["a clean environment, in /", (m: string) => `cd / && env -i /usr/bin/timeout 30 /bin/sleep ${m} >/dev/null 2>&1 &`],
    ["a new session", (m: string) => `setsid timeout 30 sleep ${m} >/dev/null 2>&1 &`],
    ["a double fork", (m: string) => `( ( timeout 30 sleep ${m} >/dev/null 2>&1 & ) & )`],
  ])("finds an orphan with %s", async (_name, command) => {
    const since = proc(process.pid)!.start;
    const m = mark(used.length + 1);
    used.push(m);
    execFileSync("/bin/sh", ["-c", command(m)]);
    await settle();
    expect(strays(since).filter((p) => p.cmd.includes(m)).length).toBeGreaterThan(0);
  });

  it("does not blame a child that is still parented", async () => {
    const since = proc(process.pid)!.start;
    const m = mark(9);
    used.push(m);
    const child = spawn("timeout", ["30", "sleep", m], { stdio: "ignore" });
    await settle();
    expect(withMarker(m).length).toBeGreaterThan(0);
    expect(strays(since).filter((p) => p.cmd.includes(m))).toEqual([]);
    child.kill("SIGKILL");
  });
});
