/** `daemon notify test`: the human's command, run once in front of them with a made-up notice. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { statePaths, type StatePaths } from "../paths.js";
import { main } from "./cli.js";
import { notifyTest, TEST_NOTICE } from "./notify.js";

let home: string;
let paths: StatePaths;
let savedHome: string | undefined;
const env: NodeJS.ProcessEnv = { PATH: process.env["PATH"] ?? "/usr/bin:/bin" };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "daemon-notify-test-"));
  paths = statePaths(home);
  mkdirSync(dirname(paths.configFile), { recursive: true });
  savedHome = process.env["HOME"];
  process.env["HOME"] = home;
});
afterEach(() => {
  if (savedHome === undefined) delete process.env["HOME"];
  else process.env["HOME"] = savedHome;
  rmSync(home, { recursive: true, force: true });
});

const setCommand = (command: string): void => writeFileSync(paths.configFile, `[notify]\ncommand = ${JSON.stringify(command)}\n`);
async function run(timeoutMs?: number): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await notifyTest(paths, { out: (l) => out.push(l), err: (l) => err.push(l) }, { env, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
  return { code, out, err };
}
function alive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "latin1");
    return !["Z", "X"].includes(stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3));
  } catch {
    return false;
  }
}

it("runs the command with a made-up notice and shows what it prints", async () => {
  setCommand(`echo "$DAEMON_NOTICE_KIND $DAEMON_NOTICE_BOARD $DAEMON_NOTICE_FROM: $DAEMON_NOTICE_SUMMARY"; cat; echo warned >&2`);
  const r = await run();
  expect(r.code).toBe(0);
  const [vars, json, verdict] = r.out.join("\n").split("\n");
  expect(vars).toBe("post b1 lead: A test (b1): @lead wrote to you");
  expect(JSON.parse(json ?? "")).toMatchObject({ kind: "post", board: "b1", from: "lead", text: TEST_NOTICE.text });
  expect(verdict).toBe("the command exited 0: the daemon runs it like this with each notice");
  expect(r.err).toEqual(["warned"]);
});

it("shows what a failing command said, and how it ended", async () => {
  setCommand(`echo 'no route' >&2; exit 7`);
  expect(await run()).toEqual({ code: 1, out: [], err: ["no route", "daemon notify test: the command exited 7"] });
});

it("stops a command that runs too long, with what it started", async () => {
  const pidFile = join(home, "pid");
  setCommand(`sleep 60 & echo $! > '${pidFile}'; echo started; wait`);
  const r = await run(300);
  expect(r).toEqual({ code: 1, out: ["started"], err: ["daemon notify test: the command did not end within 300 ms and was stopped; the daemon stops it then too"] });
  const pid = Number(readFileSync(pidFile, "utf8"));
  const end = Date.now() + 5000;
  while (alive(pid) && Date.now() < end) await new Promise((r2) => setTimeout(r2, 10));
  expect(alive(pid)).toBe(false);
});

it("does not wait for a process the command leaves behind", async () => {
  const pidFile = join(home, "pid");
  // It keeps the command's output open, as a server the command starts would.
  setCommand(`setsid sleep 30 & echo $! > '${pidFile}'; echo sent`);
  try {
    const began = Date.now();
    expect(await run()).toEqual({ code: 0, out: ["sent", "the command exited 0: the daemon runs it like this with each notice"], err: [] });
    expect(Date.now() - began).toBeLessThan(10_000);
  } finally {
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8"));
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // gone already
      }
      const end = Date.now() + 5000;
      while (alive(pid) && Date.now() < end) await new Promise((r2) => setTimeout(r2, 10));
    }
  }
});

it("says so when no command is set or the config cannot be read, and runs nothing", async () => {
  expect(await run()).toEqual({ code: 1, out: [], err: [`daemon notify test: no command is set: add \`command = '…'\` under [notify] in ${paths.configFile}`] });
  writeFileSync(paths.configFile, "[notify]\ndesktop = false\n");
  expect((await run()).err[0]).toMatch(/no command is set/);
  // A config that cannot be read: its text is never printed.
  writeFileSync(paths.configFile, '[notify\ncommand = "echo secret-token"\n');
  const broken = await run();
  expect(broken.code).toBe(1);
  expect(broken.out).toEqual([]);
  expect(broken.err).toHaveLength(1);
  expect(broken.err[0]).toMatch(/^daemon notify test: /);
  expect(broken.err[0]).not.toContain("secret-token");
});

it("is `daemon notify test` on the command line", async () => {
  setCommand(`echo "to $DAEMON_NOTICE_FROM" > '${join(home, "ran")}'`);
  const out: string[] = [];
  const err: string[] = [];
  const output = { out: (l: string) => out.push(l), err: (l: string) => err.push(l) };
  expect(await main(["notify", "test"], output)).toBe(0);
  expect(readFileSync(join(home, "ran"), "utf8")).toBe("to lead\n");
  expect(out).toEqual(["the command exited 0: the daemon runs it like this with each notice"]);
  expect(await main(["notify"], output)).toBe(2);
  expect(await main(["notify", "send"], output)).toBe(2);
  expect(await main(["notify", "test", "now"], output)).toBe(2);
  expect(err.join("\n")).toMatch(/notify needs a command: test/);
});
