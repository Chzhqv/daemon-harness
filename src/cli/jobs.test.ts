/**
 * Part 9a, F: the human's job control through the RPC and the CLI, against a real daemon and the
 * fake Claude. A Claude Code member's command whose caller goes away goes on as a job of the board;
 * the human lists it, reads its log and stops it. No process of it is left, its end says the human
 * stopped it, and its starter is told once. A second stop reports the end and writes nothing.
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createEnv, gateExists, isProcessAlive, readGatePid, slowCommand, waitFor, type TestEnv } from "../../test/helpers/harness.js";
import { statePaths } from "../paths.js";
import { connectDaemon } from "./connect.js";

const FAKE = fileURLToPath(new URL("../../test/helpers/fake-claude.mjs", import.meta.url));

let env: TestEnv | undefined;

afterEach(async () => {
  const e = env;
  env = undefined;
  if (e) await e.teardown();
});

type Row = { seq: number; event: Record<string, unknown> };

async function cli(e: TestEnv, args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  const r = await e.run(args);
  return { code: r.code, out: r.stdout.join("\n"), err: r.stderr.join("\n") };
}

async function boardEvents(e: TestEnv, board: string): Promise<Record<string, unknown>[]> {
  const r = await cli(e, ["board", "watch", board, "--json", "--no-follow"]);
  if (r.code !== 0) throw new Error(`board watch exited ${String(r.code)}: ${r.err}`);
  return r.out
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => (JSON.parse(l) as Row).event);
}

const ofType = (events: Record<string, unknown>[], type: string) => events.filter((ev) => ev["type"] === type);

describe("F: the human's job control, through the RPC and the CLI", () => {
  it("lists a member's running job, reads its log and stops it: no process is left, its end names the human, its starter is told once; a second stop writes nothing", { timeout: 60_000 }, async () => {
    const e = (env = await createEnv());
    const scenario = join(e.home, "scenario.json");
    const runLog = join(e.home, "claude-runs.jsonl");
    // The command prints two lines, starts a child in a session of its own, and runs until released.
    const child = `setsid sh -c 'echo $$ > ${e.gatesDir}/pid-child; exec sleep 300' >/dev/null 2>&1 &`;
    const command = `echo first line; echo second line; ${child} ${slowCommand(e.gatesDir, "job")}`;
    // The lead's Claude Code goes away in the middle of its call, once the command has started: its
    // caller is gone, as a dropped connection is, and the command goes on as a job of the board.
    writeFileSync(scenario, JSON.stringify({ lead: [[{ bash: command, die: join(e.gatesDir, "started-job") }], [{ text: "told" }]] }));
    const wrapper = join(e.home, "claude");
    writeFileSync(wrapper, `#!/bin/sh\nFAKE_CLAUDE_SCENARIO='${scenario}' FAKE_CLAUDE_LOG='${runLog}' exec '${process.execPath}' '${FAKE}' "$@"\n`);
    chmodSync(wrapper, 0o755);
    writeFileSync(join(e.home, ".daemon", "config.toml"), `${readFileSync(join(e.home, ".daemon", "config.toml"), "utf8")}\n[drivers.claude]\ncommand = ${JSON.stringify(wrapper)}\n`);

    const daemon = await e.startDaemon();
    const created = await cli(e, ["board", "new", "--cwd", e.workDir, "--driver", "claude", "--", "run the long job"]);
    expect(created.code, created.err).toBe(0);
    const board = created.out.trim();
    expect(board).toMatch(/^b\d+$/);
    const boardId = Number(board.slice(1));

    // The call was dropped and the command goes on: moved to the background, the caller gone.
    await waitFor(async () => ofType(await boardEvents(e, board), "job_moved").length === 1, 20_000, "the job to move to the background");
    await waitFor(() => existsSync(join(e.gatesDir, "pid-child")), 10_000, "the session child");
    expect(ofType(await boardEvents(e, board), "job_moved")[0]).toMatchObject({ job: 1, why: "caller_gone" });
    const leader = readGatePid(e.gatesDir, "job");
    const sessionChild = readGatePid(e.gatesDir, "child");
    expect([isProcessAlive(leader), isProcessAlive(sessionChild)]).toEqual([true, true]);

    // The list, as text and as JSON, and through the RPC.
    const listed = await cli(e, ["job", "list", board]);
    expect(listed.code, listed.err).toBe(0);
    expect(listed.out).toMatch(new RegExp(`^j1  running \\d+\\.\\ds  @lead  pid ${leader}  in ${e.workDir}: echo first line; echo second line; setsid`));
    const json = await cli(e, ["job", "list", board, "--json"]);
    expect(json.code, json.err).toBe(0);
    const log = join(e.stateDir, "jobs", board, "j1.log");
    expect(json.out.split("\n").map((l) => JSON.parse(l) as unknown)).toEqual([
      { id: 1, owner: "lead", command, cwd: e.workDir, state: "running", pid: leader, started_ms: expect.any(Number), log, foreground: false, joined: [], end: null },
    ]);
    const { client } = await connectDaemon(statePaths(e.home));
    try {
      expect((await client.call("job.list", { board: boardId, all: false })).jobs.map((j) => [j.id, j.state, j.owner])).toEqual([[1, "running", "lead"]]);

      // Its log: the whole tail, its last line, and through the RPC its last bytes.
      const read = await cli(e, ["job", "read", board, "j1"]);
      expect(read).toEqual({ code: 0, out: "first line\nsecond line", err: "" });
      const last = await cli(e, ["job", "read", board, "1", "--lines", "1"]);
      expect(last).toEqual({ code: 0, out: "second line", err: `(earlier output left out; the whole log is ${log})` });
      expect(await client.call("job.read", { board: boardId, job: 1, bytes: 5 })).toEqual({ job: 1, text: "line\n", cut: true, log });

      // The human stops it: its whole tree is gone, and its end names the human.
      const stopped = await cli(e, ["job", "stop", board, "j1", "--reason", "not needed"]);
      expect(stopped.code, stopped.err).toBe(0);
      expect(stopped.out).toMatch(/^j1 stopped by @human after \d+\.\ds \(not needed\)$/);
      expect([isProcessAlive(leader), isProcessAlive(sessionChild)]).toEqual([false, false]);
      expect(gateExists(e.gatesDir, "go", "job")).toBe(false);
      const ends = ofType(await boardEvents(e, board), "job_ended");
      expect(ends).toHaveLength(1);
      expect(ends[0]).toMatchObject({ job: 1, owner: "lead", command, ended: "stopped", exit_code: null, stopped_by: "human", reason: "not needed", log, delivered_to: ["human"], owed: ["lead"], remained: [] });
      expect(String(ends[0]?.["tail"])).toBe("first line\nsecond line\n");
      expect(await cli(e, ["job", "list", board])).toEqual({ code: 0, out: "no running jobs", err: "" });
      const all = await cli(e, ["job", "list", board, "--all", "--json"]);
      expect(JSON.parse(all.out)).toMatchObject({ id: 1, state: "ended", end: { ended: "stopped", stopped_by: "human", reason: "not needed" } });

      // Its starter is told once: its next run starts with the end, and no other run has it.
      // Whole lines only: what follows the last newline is nothing, or a line not finished yet.
      const lines = (): string[] => (existsSync(runLog) ? readFileSync(runLog, "utf8").split("\n").slice(0, -1).filter((l) => l.trim() !== "") : []);
      await waitFor(() => lines().length === 2, 20_000, "the lead to be told");
      const runs = lines().map((l) => JSON.parse(l) as { member: string; input: string });
      expect(runs.map((r) => r.member)).toEqual(["lead", "lead"]);
      expect(runs[1]?.input).toMatch(/^Job j1 has ended: `echo first line; .*`, which you started\.\nexit none \(stopped by @human: not needed\)/);
      expect(runs.filter((r) => r.input.includes("Job j1 has ended"))).toHaveLength(1);
      const trace = await cli(e, ["trace", board, "lead", "--json"]);
      const told = trace.out
        .split("\n")
        .filter((l) => l.trim() !== "")
        .map((l) => (JSON.parse(l) as Row).event)
        .filter((ev) => ev["type"] === "context" && ev["kind"] === "job_end" && String(ev["text"]).includes("Job j1 has ended"));
      expect(told).toHaveLength(1);

      // Again, through the RPC: it is reported as it ended, and nothing is written.
      const before = (await boardEvents(e, board)).length;
      const again = await client.call("job.stop", { board: boardId, job: 1, reason: "once more" });
      expect(again).toMatchObject({ already: true, job: { id: 1, state: "ended", end: { stopped_by: "human", reason: "not needed" } } });
      const again2 = await cli(e, ["job", "stop", board, "j1"]);
      expect(again2.out).toMatch(/^j1 had already ended: stopped by @human after \d+\.\ds \(not needed\)$/);
      expect((await boardEvents(e, board)).length).toBe(before);
      expect(await cli(e, ["job", "stop", board, "j7"])).toMatchObject({ code: 1, err: expect.stringContaining("no job j7 on " + board) });
    } finally {
      client.close();
    }

    const stop = await cli(e, ["daemon", "stop"]);
    expect(stop.code, stop.err).toBe(0);
    await daemon.waitForExit(10_000);
  });
});
