/** `[notify] command`: the human's own command, run with each notice. Every command here is a small shell line. */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { Notice } from "../board/board.js";
import { commandNotifier, type CommandNotifier } from "./notify.js";

let root: string;
let out: string;
let logs: string[];
let made: CommandNotifier[];
const notice: Notice = { board: 3, title: "Shop", kind: "post", from: "lead", text: "Merge it?\n  <b>2 & 3</b>" };
const env: NodeJS.ProcessEnv = { PATH: process.env["PATH"] ?? "/usr/bin:/bin" };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "daemon-notify-command-"));
  out = join(root, "out");
  logs = [];
  made = [];
});
afterEach(() => {
  for (const n of made) n.stop(); // no command outlives its test
  rmSync(root, { recursive: true, force: true });
});

function notifier(command: string | (() => string | undefined), timeoutMs?: number): CommandNotifier {
  const n = commandNotifier({ command: typeof command === "string" ? () => command : command, log: (m) => logs.push(m), env, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
  made.push(n);
  return n;
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what = "the command"): Promise<void> {
  const end = Date.now() + 5000;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}
const written = (): string => (existsSync(out) ? readFileSync(out, "utf8") : "");
const lines = (): string[] => written().split("\n").filter((l) => l !== "");
function alive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "latin1");
    return !["Z", "X"].includes(stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3));
  } catch {
    return false;
  }
}

it("gives the command the notice in its environment and whole on its input", async () => {
  notifier(`{ printf '%s|' "$DAEMON_NOTICE_KIND" "$DAEMON_NOTICE_BOARD" "$DAEMON_NOTICE_TITLE" "$DAEMON_NOTICE_FROM" "$DAEMON_NOTICE_SUMMARY" "$DAEMON_NOTICE_BODY"; echo; cat; echo END; } > '${out}'`).send(notice);
  await until(() => written().endsWith("END\n"));
  const [vars, json] = lines();
  expect(vars).toBe("post|b3|Shop|lead|Shop (b3): @lead wrote to you|Merge it? <b>2 & 3</b>|");
  expect(JSON.parse(json ?? "")).toEqual({
    kind: "post",
    board: "b3",
    title: "Shop",
    from: "lead",
    summary: "Shop (b3): @lead wrote to you",
    body: "Merge it? <b>2 & 3</b>",
    text: "Merge it?\n  <b>2 & 3</b>",
  });
  expect(logs).toEqual([]);
});

it("hands a post over as data: nothing in it is run", async () => {
  const text = `$(touch '${root}/a') \`touch '${root}/b'\` '; touch '${root}/c' # "; touch '${root}/d'`;
  notifier(`printf '%s' "$DAEMON_NOTICE_TEXT" > '${out}'; echo done >> '${root}/ran'`).send({ ...notice, title: null, from: "$(touch x)", text });
  await until(() => existsSync(join(root, "ran")));
  expect(written()).toBe(text);
  for (const name of ["a", "b", "c", "d"]) expect(existsSync(join(root, name)), name).toBe(false);
});

it("runs one command at a time, in the order of the notices", async () => {
  const n = notifier(`echo "start $DAEMON_NOTICE_FROM" >> '${out}'; sleep 0.15; echo "end $DAEMON_NOTICE_FROM" >> '${out}'`);
  for (const from of ["a", "b", "c"]) n.send({ ...notice, from });
  await until(() => lines().length === 6);
  expect(lines()).toEqual(["start a", "end a", "start b", "end b", "start c", "end c"]);
});

it("logs a command that fails, with what it said, and goes on with the next notice", async () => {
  const n = notifier(`if [ "$DAEMON_NOTICE_FROM" = bad ]; then echo 'no route' >&2; exit 7; fi; echo "ok $DAEMON_NOTICE_FROM" >> '${out}'`);
  n.send({ ...notice, from: "bad" });
  n.send({ ...notice, from: "good" });
  await until(() => lines().length === 1);
  expect(lines()).toEqual(["ok good"]);
  expect(logs).toEqual(["notify: the command exited 7: no route"]);
});

it("stops a command that runs too long, with what it started, and goes on", async () => {
  const pidFile = join(root, "pid");
  const n = notifier(`if [ "$DAEMON_NOTICE_FROM" = slow ]; then sleep 60 & echo $! > '${pidFile}'; wait; fi; echo "ok $DAEMON_NOTICE_FROM" >> '${out}'`, 300);
  n.send({ ...notice, from: "slow" });
  n.send({ ...notice, from: "next" });
  await until(() => lines().length === 1);
  expect(lines()).toEqual(["ok next"]);
  expect(logs).toEqual(["notify: the command did not end within 300 ms and was stopped"]);
  const pid = Number(readFileSync(pidFile, "utf8"));
  await until(() => !alive(pid), "the command's child to be gone");
});

it("runs nothing while no command is set, and reads the setting at each notice", async () => {
  let command: string | undefined;
  const n = notifier(() => command);
  n.send(notice);
  await sleep(150);
  expect(existsSync(out)).toBe(false);
  command = `echo "one $DAEMON_NOTICE_FROM" >> '${out}'`;
  n.send(notice);
  await until(() => lines().length === 1);
  expect(lines()).toEqual(["one lead"]);

  // Turned off while notices wait: they are dropped, and the one that runs ends by itself.
  command = `echo "start $DAEMON_NOTICE_FROM" >> '${out}'; sleep 0.2; echo "end $DAEMON_NOTICE_FROM" >> '${out}'`;
  n.send({ ...notice, from: "a" });
  await until(() => lines().includes("start a")); // it runs now, whenever the command before it was seen to end
  n.send({ ...notice, from: "b" });
  command = undefined;
  await until(() => lines().includes("end a"));
  await sleep(300);
  expect(lines()).toEqual(["one lead", "start a", "end a"]);
  expect(logs).toEqual([]);
});

it("drops a notice once a hundred wait, and says so", async () => {
  const n = notifier(`sleep 60`);
  for (let i = 0; i < 103; i++) n.send(notice); // one runs, a hundred wait, two are dropped
  expect(logs).toEqual(Array.from({ length: 2 }, () => "notify: 100 notices wait for the command, so one more is dropped"));
});

it("at the daemon's stop, ends the command that runs and forgets the rest, with no word of it", async () => {
  const pidFile = join(root, "pid");
  const n = notifier(`echo $$ > '${pidFile}'; echo "start $DAEMON_NOTICE_FROM" >> '${out}'; sleep 60`);
  n.send({ ...notice, from: "a" });
  n.send({ ...notice, from: "b" });
  await until(() => lines().length === 1); // written after the pid
  const pid = Number(readFileSync(pidFile, "utf8"));
  expect(alive(pid)).toBe(true);
  n.stop();
  await until(() => !alive(pid), "the command to be gone");
  n.send({ ...notice, from: "c" });
  await sleep(200);
  expect(lines()).toEqual(["start a"]);
  expect(logs).toEqual([]);
});

it("logs a command that the shell does not find", async () => {
  notifier("definitely-not-a-command-xyz").send(notice);
  await until(() => logs.length === 1);
  expect(logs[0]).toMatch(/^notify: the command exited 127: .*not found/);
});
