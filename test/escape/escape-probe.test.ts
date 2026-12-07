/**
 * Probes: each states what SHOULD hold. `it.fails` marks a confirmed hole: once a fix closes it,
 * vitest reports the case and it becomes a plain `it`.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { shellTool } from "../../src/agent/tools/shell.js";
import { runClaude } from "../../src/board/drivers/claude.js";
import { killVerified, withMarker } from "../helpers/oracle.js";

const FAKE = fileURLToPath(new URL("../helpers/fake-claude.mjs", import.meta.url));
const SOCK = `dh-test-${process.pid}`;
const marks: string[] = [];
const dirs: string[] = [];
const mark = (): string => {
  const m = `25.${process.pid}${marks.length + 1}`;
  marks.push(m);
  return m;
};
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const tmux = (...a: string[]): void => {
  const env = { ...process.env };
  delete env["TMUX"];
  execFileSync("tmux", ["-L", SOCK, "-f", "/dev/null", ...a], { env });
};

afterEach(async () => {
  try {
    tmux("kill-server");
  } catch {
    // none running
  }
  for (const m of marks) for (const p of withMarker(m)) killVerified(p);
  await wait(200);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function run(steps: unknown[]): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "probe-"));
  dirs.push(dir);
  const scenario = join(dir, "s.json");
  writeFileSync(scenario, JSON.stringify({ m: [steps] }));
  const r = await runClaude({
    command: FAKE,
    permissionMode: "acceptEdits",
    allowedTools: [],
    cwd: dir,
    env: { FAKE_CLAUDE_SCENARIO: scenario, DAEMON_MEMBER: "m" },
    systemPrompt: "p",
    input: "go",
    processGroupsDir: join(dir, "pg"),
    resultGraceMs: 300,
    signal: new AbortController().signal,
    sink: { session: () => {}, assistant: () => {}, toolResult: () => {} },
  });
  await wait(500);
  return r.reason;
}
const alive = (m: string): boolean => withMarker(m).length > 0;
/** The tmux cases need tmux; a machine without it skips them and says so. */
const noTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status !== 0;
if (noTmux) process.stderr.write("escape probes: tmux is not installed, so the two tmux cases (H4a, H4b) are skipped\n");

/** One command through the daemon driver's own shell tool, as a run would make it. */
async function shell(command: string): Promise<{ text: string; records: string[] }> {
  const dir = mkdtempSync(join(tmpdir(), "probe-"));
  dirs.push(dir);
  const pg = join(dir, "pg");
  const r = await shellTool({ cwd: dir, home: dir, signal: new AbortController().signal, processGroupsDir: pg }, { command });
  await wait(300);
  return { text: r.text, records: existsSync(pg) ? readdirSync(pg) : [] };
}

describe("escape probes", () => {
  it("control: setsid with the tag is stopped", async () => {
    const m = mark();
    await run([{ bash: `setsid timeout 25 sleep ${m} >/dev/null 2>&1 &` }, { text: "ok" }]);
    expect(alive(m)).toBe(false);
  });
  it.fails("H1: env -i in a new session", async () => {
    const m = mark();
    await run([{ bash: `cd / && setsid env -i /usr/bin/timeout 25 /bin/sleep ${m} >/dev/null 2>&1 &` }, { text: "ok" }]);
    expect(alive(m)).toBe(false);
  });
  it.fails("H2: forked by a TERM trap during the grace", async () => {
    const m = mark();
    await run([{ background: `trap 'setsid timeout 25 sleep ${m} >/dev/null 2>&1 & exit 0' TERM; timeout 20 sleep 19 & wait` }, { text: "ok" }]);
    expect(alive(m)).toBe(false);
  });
  it.skipIf(noTmux).fails("H4a: a session someone else adds to a tmux server the member started survives", async () => {
    const mine = mark();
    const theirs = mark();
    const running = run([{ bash: `tmux -L ${SOCK} -f /dev/null new -d 'timeout 25 sleep ${mine}'` }, { sleep: 1500 }, { text: "ok" }]);
    await wait(900);
    tmux("new", "-d", `timeout 25 sleep ${theirs}`); // the bystander
    await running;
    expect(alive(theirs)).toBe(true);
  });
  it.skipIf(noTmux).fails("H4b: a session the member adds to a running tmux server is stopped", async () => {
    const theirs = mark();
    const mine = mark();
    tmux("new", "-d", `timeout 25 sleep ${theirs}`);
    await run([{ bash: `tmux -L ${SOCK} -f /dev/null new -d 'timeout 25 sleep ${mine}'` }, { text: "ok" }]);
    expect(alive(theirs)).toBe(true);
    expect(alive(mine)).toBe(false);
  });
  it.fails("H5: a replaced run tag, in a new session", async () => {
    const m = mark();
    await run([{ bash: `DAEMON_RUN_TAG=00ff setsid timeout 25 sleep ${m} >/dev/null 2>&1 &` }, { text: "ok" }]);
    expect(alive(m)).toBe(false);
  });

  // A command that starts a detached child and exits at once (part 4b, question 5).
  it("control: a Claude Code run stops a nohup child of a command that has already exited", async () => {
    const m = mark();
    await run([{ bash: `nohup timeout 25 sleep ${m} >/dev/null 2>&1 &` }, { text: "ok" }]);
    expect(alive(m)).toBe(false);
  });
  it("control: the daemon driver's shell stops a nohup child in its own group when the call ends", async () => {
    const m = mark();
    const r = await shell(`nohup timeout 25 sleep ${m} >/dev/null 2>&1 &`);
    expect(r.records).toEqual([]); // the record goes with the command
    expect(alive(m)).toBe(false);
  });
  // The call ends by killing the command's process group. A child that has reached setsid() by then
  // is in a group of its own and is missed; one that has not is killed with the group. The short
  // pause lets it get there, so the case does not depend on timing. No record is left for the
  // start-up sweep either: it is removed when the command exits.
  it.fails("S1: the daemon driver's shell stops a setsid child of a command that has already exited", async () => {
    const m = mark();
    const r = await shell(`setsid timeout 25 sleep ${m} >/dev/null 2>&1 & sleep 0.2`);
    expect(r.records).toEqual([]);
    expect(alive(m)).toBe(false);
  });
});
