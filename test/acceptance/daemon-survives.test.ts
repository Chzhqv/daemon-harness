import { readFileSync, readdirSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeToolCall, RecordedRequest } from "../helpers/fake-model.js";
import {
  createEnv,
  gateExists,
  isProcessAlive,
  parseEnvelopes,
  parseThreadId,
  readGatePid,
  readLog,
  releaseGate,
  slowCommand,
  threadDir,
  waitFor,
  waitForLines,
} from "../helpers/harness.js";
import type { Child, Envelope, TestEnv } from "../helpers/harness.js";

// SPEC section 13: one continuous scenario with real processes and real signals.

let env: TestEnv | undefined;

afterEach(async () => {
  const e = env;
  env = undefined;
  if (e) await e.teardown();
});

// ---------------------------------------------------------------------------
// Local helpers
// ---------------------------------------------------------------------------

async function step<T>(name: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`[${name}] ${msg}`, { cause: err });
  }
}

function asRecord(v: unknown, what = "value"): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw new Error(`${what} is not an object: ${JSON.stringify(v)}`);
  }
  return v as Record<string, unknown>;
}

function asArray(v: unknown, what = "value"): unknown[] {
  if (!Array.isArray(v)) throw new Error(`${what} is not an array: ${JSON.stringify(v)}`);
  return v;
}

/** Text of a Content[] (or a plain string, or OpenAI-style parts). */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        const r = asRecord(part, "content part");
        return typeof r["text"] === "string" ? r["text"] : "";
      })
      .join("");
  }
  return "";
}

/** Seqs are exactly 1..N in order: no gap, no duplicate, and N > 0. */
function assertGapless(envelopes: readonly Envelope[], label: string): void {
  expect(envelopes.length, `${label}: stream must not be empty`).toBeGreaterThan(0);
  envelopes.forEach((e, i) => {
    expect(e.seq, `${label}: seq at position ${i} (want ${i + 1})`).toBe(i + 1);
  });
}

function seqsOf(envelopes: readonly Envelope[]): number[] {
  return envelopes.map((e) => e.seq);
}

function eventsOfType(envelopes: readonly Envelope[], type: string): Envelope[] {
  return envelopes.filter((e) => e.event.type === type);
}

interface ExpectedCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

/**
 * Every tool call (parsed from assistant_message content) has exactly one tool_result,
 * in call order, after the message that made the call. Returns the tool_result events.
 */
function assertToolPairing(
  envelopes: readonly Envelope[],
  expected: readonly ExpectedCall[],
  label: string,
): Array<Record<string, unknown>> {
  const calls: Array<{ id: string; code: string; index: number }> = [];
  envelopes.forEach((e, index) => {
    if (e.event.type !== "assistant_message") return;
    for (const entry of asArray(e.event["content"], "assistant_message.content")) {
      const r = asRecord(entry, "content entry");
      if (r["type"] === "tool_call") {
        calls.push({ id: String(r["id"]), code: String(r["code"]), index });
      }
    }
  });
  expect(
    calls.map((c) => c.id),
    `${label}: tool_call ids across assistant_messages`,
  ).toEqual(expected.map((c) => c.id));

  const prefix = "$daemon-native ";
  calls.forEach((c, i) => {
    const want = expected[i];
    if (!want) throw new Error("unreachable");
    expect(c.code.startsWith(prefix), `${label}: code of ${c.id} starts with ${prefix}`).toBe(true);
    expect(JSON.parse(c.code.slice(prefix.length)), `${label}: code of ${c.id}`).toEqual({
      name: want.name,
      args: want.args,
    });
  });

  const results: Array<Record<string, unknown>> = [];
  const resultIndexes: number[] = [];
  envelopes.forEach((e, index) => {
    if (e.event.type === "tool_result") {
      results.push(e.event);
      resultIndexes.push(index);
    }
  });
  expect(
    results.map((r) => r["call_id"]),
    `${label}: tool_result call_ids, exactly one per call, in call order`,
  ).toEqual(expected.map((c) => c.id));
  resultIndexes.forEach((ri, i) => {
    const call = calls[i];
    expect(ri, `${label}: tool_result ${call?.id ?? "?"} comes after its assistant_message`).toBeGreaterThan(
      call?.index ?? Number.POSITIVE_INFINITY,
    );
  });
  return results;
}

function toolMessages(req: RecordedRequest): Array<{ id: string; text: string }> {
  const body = asRecord(req.body, "request body");
  return asArray(body["messages"], "messages")
    .map((m) => asRecord(m, "message"))
    .filter((m) => m["role"] === "tool")
    .map((m) => ({ id: String(m["tool_call_id"]), text: contentText(m["content"]) }));
}

function assertMidRun(e: TestEnv, name: string, what: string): void {
  expect(gateExists(e.gatesDir, "started", name), `${what}: started-${name} must exist`).toBe(true);
  expect(gateExists(e.gatesDir, "go", name), `${what}: go-${name} must not exist`).toBe(false);
  expect(isProcessAlive(readGatePid(e.gatesDir, name)), `${what}: slow command ${name} is running`).toBe(true);
}

function assertAlive(child: Child, what: string): void {
  expect(child.exitCode, `${what}: exitCode before kill`).toBeNull();
  expect(child.signalCode, `${what}: signalCode before kill`).toBeNull();
}

async function killWithSigkill(child: Child, what: string): Promise<void> {
  assertAlive(child, what);
  child.sendSignal("SIGKILL");
  await child.waitForExit(5_000, `${what} to die`);
  expect(child.signalCode, `${what}: signalCode after kill`).toBe("SIGKILL");
}

async function runJson(e: TestEnv, args: string[], what: string): Promise<{ code: number | null; json: Record<string, unknown> }> {
  const r = await e.run(args, 15_000);
  return { code: r.code, json: asRecord(JSON.parse(r.stdout.join("\n")), `${what} stdout`) };
}

// ---------------------------------------------------------------------------
// The scenario
// ---------------------------------------------------------------------------

describe("acceptance: runs outlive clients, daemon crashes recover", () => {
  it("survives client death, daemon death, a torn log, and a graceful restart", { timeout: 60_000 }, async () => {
    env = await createEnv();
    const e = env;
    const G = e.gatesDir;
    const writtenPath = join(e.workDir, "out.txt");
    const writtenContent = "written by the write tool\nsecond line\n";

    const shell = (id: string, gate: string): FakeToolCall => ({
      id,
      name: "shell",
      arguments: { command: slowCommand(G, gate) },
    });
    const shellArgs = (gate: string): Record<string, unknown> => ({ command: slowCommand(G, gate) });

    // Script for step 2.
    e.fake.enqueue(
      { text: "starting", toolCalls: [shell("call_1", "1"), shell("call_2", "2")] },
      { toolCalls: [shell("call_3", "3")] },
      { toolCalls: [{ id: "call_w", name: "write", arguments: { path: writtenPath, content: writtenContent } }] },
      { text: "all finished" },
    );
    const expectedA: ExpectedCall[] = [
      { id: "call_1", name: "shell", args: shellArgs("1") },
      { id: "call_2", name: "shell", args: shellArgs("2") },
      { id: "call_3", name: "shell", args: shellArgs("3") },
      { id: "call_w", name: "write", args: { path: writtenPath, content: writtenContent } },
    ];

    // ---- Step 1: start the daemon; status reports its pid -------------------------------------
    let daemon = await step("step 1: start daemon", async () => {
      const d = await e.startDaemon();
      assertAlive(d, "step 1: daemon");
      const status = await runJson(e, ["daemon", "status", "--json"], "daemon status");
      expect(status.code, "step 1: daemon status exit code").toBe(0);
      expect(status.json["pid"], "step 1: status --json reports the daemon pid").toBe(d.pid);
      expect(status.json["running"], "step 1: nothing is running yet").toBe(0);
      return d;
    });

    // ---- Step 2: daemon new --follow; read the thread id ------------------------------------------
    const promptA = "run the first script";
    const { client, idA } = await step("step 2: start daemon new --follow", async () => {
      const c = e.spawn(["new", "--follow", "--cwd", e.workDir, promptA]);
      await waitForLines(c, 1, 10_000, "step 2: first stdout line (thread id) of daemon new --follow");
      const id = parseThreadId(c.stdout[0]);
      expect(c.stdout[0]?.trim(), "step 2: first line is the bare thread id").toBe(`t${id}`);
      return { client: c, idA: id };
    });

    // ---- Step 3: kill the client mid-run; the run goes on --------------------------------------
    await step("step 3: client death", async () => {
      await waitFor(() => gateExists(G, "started", "1"), 10_000, "step 3: started-1 (first slow tool is running)");
      assertMidRun(e, "1", "step 3 before kill");
      await killWithSigkill(client, "step 3: daemon new --follow client");
      assertAlive(daemon, "step 3: daemon after client death");
      expect(isProcessAlive(daemon.pid), "step 3: daemon pid alive").toBe(true);
      const status = await runJson(e, ["daemon", "status", "--json"], "daemon status");
      expect(status.code, "step 3: daemon status exit code").toBe(0);
      expect(status.json["running"], "step 3: the run is still going with its client dead").toBe(1);
      expect(gateExists(G, "go", "1"), "step 3: no gate has been released").toBe(false);
      expect(
        readdirSync(G).filter((n) => n.startsWith("go-")),
        "step 3: no go-* files at all",
      ).toEqual([]);
      assertMidRun(e, "1", "step 3 after kill");
    });

    // ---- Step 4: new monitor, release gates one at a time --------------------------------------
    const envelopesA = await step("step 4: monitor and finish the run", async () => {
      const monitor = e.spawn(["monitor", `t${idA}`, "--json"]);
      assertAlive(monitor, "step 4: monitor");
      await waitForLines(monitor, 1, 10_000, "step 4: monitor prints its first event");

      assertMidRun(e, "1", "step 4 before releasing gate 1");
      releaseGate(G, "1");
      await waitFor(() => gateExists(G, "started", "2"), 10_000, "step 4: started-2 after go-1");
      assertMidRun(e, "2", "step 4 before releasing gate 2");
      releaseGate(G, "2");
      await waitFor(() => gateExists(G, "started", "3"), 10_000, "step 4: started-3 after go-2");
      assertMidRun(e, "3", "step 4 before releasing gate 3");
      releaseGate(G, "3");

      const exit = await monitor.waitForExit(20_000, "step 4: monitor to exit after the run finishes");
      expect(exit.signal, "step 4: monitor signal").toBeNull();
      expect(exit.code, `step 4: monitor exit code (stderr: ${monitor.stderr.join(" | ")})`).toBe(0);

      const envelopes = parseEnvelopes(monitor.stdout, "step 4 monitor");
      assertGapless(envelopes, "step 4 monitor");
      expect(envelopes.every((x) => x.thread === idA), "step 4: every envelope names the thread").toBe(true);
      for (const x of envelopes) {
        expect(Object.keys(x).sort(), "step 4: envelope fields").toEqual(["at_ms", "event", "seq", "thread"]);
      }

      // Each printed line equals the matching log line once parsed.
      const log = readLog(e.home, idA);
      expect(log.endsWithNewline, "step 4: log ends with a newline").toBe(true);
      assertGapless(log.lines, "step 4 events.jsonl");
      expect(envelopes.length, "step 4: monitor printed every log line").toBe(log.lines.length);
      envelopes.forEach((x, i) => {
        expect(x, `step 4: monitor line ${i + 1} equals events.jsonl line ${i + 1}`).toEqual(log.lines[i]);
      });

      // Event content.
      const userMsgs = eventsOfType(envelopes, "user_message");
      expect(userMsgs.length, "step 4: user_message count").toBe(1);
      expect(contentText(userMsgs[0]?.event["content"]), "step 4: user_message carries the prompt").toContain(promptA);
      expect(eventsOfType(envelopes, "run_started").length, "step 4: run_started count").toBe(1);
      expect(eventsOfType(envelopes, "assistant_message").length, "step 4: four model turns").toBe(4);

      const results = assertToolPairing(envelopes, expectedA, "step 4");
      results.forEach((r, i) => {
        expect(r["is_error"], `step 4: tool_result ${i + 1} is_error`).toBe(false);
        expect(r["cell"], `step 4: tool_result ${i + 1} cell`).toBe(0);
      });
      expect(contentText(results[0]?.["content"]), "step 4: result 1 output").toContain("done-1");
      expect(contentText(results[1]?.["content"]), "step 4: result 2 output").toContain("done-2");
      expect(contentText(results[2]?.["content"]), "step 4: result 3 output").toContain("done-3");

      const settled = eventsOfType(envelopes, "run_settled");
      expect(settled.length, "step 4: run_settled count").toBe(1);
      expect(settled[settled.length - 1]?.event["reason"], "step 4: last run settled done").toBe("done");
      const lastAssistant = eventsOfType(envelopes, "assistant_message").at(-1);
      expect(contentText(lastAssistant?.event["content"]), "step 4: final assistant text").toContain("all finished");

      // The fake server saw every turn, with tool results in the request messages.
      const reqs = e.fake.requests;
      expect(reqs.length, "step 4: the fake model saw exactly 4 requests").toBe(4);
      const tm = reqs.map((r) => toolMessages(r));
      expect(tm[0], "step 4: request 1 has no tool messages").toEqual([]);
      expect(tm[1]?.map((m) => m.id), "step 4: request 2 tool message ids").toEqual(["call_1", "call_2"]);
      expect(tm[1]?.[0]?.text, "step 4: request 2 carries done-1").toContain("done-1");
      expect(tm[1]?.[1]?.text, "step 4: request 2 carries done-2").toContain("done-2");
      expect(tm[2]?.map((m) => m.id), "step 4: request 3 tool message ids").toEqual(["call_1", "call_2", "call_3"]);
      expect(tm[2]?.[2]?.text, "step 4: request 3 carries done-3").toContain("done-3");
      expect(tm[3]?.map((m) => m.id), "step 4: request 4 tool message ids").toEqual([
        "call_1",
        "call_2",
        "call_3",
        "call_w",
      ]);

      // The write call really wrote.
      expect(readFileSync(writtenPath, "utf8"), "step 4: file made by the write tool").toBe(writtenContent);

      // A second monitor after the run ended sees the same stream; --after k sees only seqs over k.
      const again = await e.run(["monitor", `t${idA}`, "--json"], 15_000);
      expect(again.code, "step 4: second monitor exit code").toBe(0);
      expect(parseEnvelopes(again.stdout, "step 4 second monitor"), "step 4: second monitor stream").toEqual(envelopes);
      const k = 3;
      expect(envelopes.length, "step 4: enough events to test --after").toBeGreaterThan(k + 1);
      const after = await e.run(["monitor", `t${idA}`, "--after", String(k), "--json"], 15_000);
      expect(after.code, "step 4: monitor --after exit code").toBe(0);
      const afterEnvs = parseEnvelopes(after.stdout, "step 4 monitor --after");
      expect(seqsOf(afterEnvs), `step 4: monitor --after ${k} prints only seqs over ${k}`).toEqual(
        seqsOf(envelopes.filter((x) => x.seq > k)),
      );
      expect(afterEnvs, "step 4: monitor --after content").toEqual(envelopes.filter((x) => x.seq > k));
      return envelopes;
    });
    expect(envelopesA.length).toBeGreaterThan(0);

    // ---- Step 5: daemon death mid-run, torn log, recovery --------------------------------------
    const logA0 = readLog(e.home, idA).bytes;

    e.fake.enqueue({ toolCalls: [shell("call_b1", "b1"), shell("call_b2", "b2")] });
    const expectedB: ExpectedCall[] = [
      { id: "call_b1", name: "shell", args: shellArgs("b1") },
      { id: "call_b2", name: "shell", args: shellArgs("b2") },
    ];
    const promptB = "run the second script";

    const b = await step("step 5: start second run and attach a monitor", async () => {
      const r = await e.run(["new", "--cwd", e.workDir, promptB], 15_000);
      expect(r.signal, "step 5: daemon new signal").toBeNull();
      expect(r.code, `step 5: daemon new without --follow exits 0 at once (stderr: ${r.stderr.join(" | ")})`).toBe(0);
      expect(r.stdout.length, "step 5: daemon new prints exactly the id").toBe(1);
      const id = parseThreadId(r.stdout[0]);
      expect(id, "step 5: new thread id follows the previous one").toBe(idA + 1);

      await waitFor(() => gateExists(G, "started", "b1"), 10_000, "step 5: started-b1");
      assertMidRun(e, "b1", "step 5 before attaching the monitor");
      const mon = e.spawn(["monitor", `t${id}`, "--json"]);
      await waitForLines(mon, 1, 10_000, "step 5: attached monitor prints at least one line");
      return { id, mon, printedBeforeKill: mon.stdout.length };
    });
    const idB = b.id;
    const attached = b.mon;
    const pidB1 = readGatePid(G, "b1");

    const tornText = `{"thread":${idB},"seq":999,"at_ms":12`;
    const { beforeTorn, logA1 } = await step("step 5: kill the daemon mid-run", async () => {
      assertMidRun(e, "b1", "step 5 before daemon kill");
      expect(gateExists(G, "started", "b2"), "step 5: second call has not started").toBe(false);
      assertAlive(attached, "step 5: attached monitor");
      await killWithSigkill(daemon, "step 5: daemon");
      expect(daemon.exitCode, "step 5: daemon killed, not exited").toBeNull();
      expect(isProcessAlive(pidB1), "step 5: orphaned slow shell outlives the daemon").toBe(true);

      // Down: status exits 1 without hanging; thread show exits 2 with the standard message.
      const status = await e.run(["daemon", "status"], 5_000);
      expect(status.code, "step 5: daemon status exit code while down").toBe(1);
      const show = await e.run(["thread", `t${idB}`, "show"], 5_000);
      expect(show.code, "step 5: thread show exit code while down").toBe(2);
      expect(show.stderr.join("\n"), "step 5: thread show stderr while down").toMatch(/no daemon running/);

      // The log parses and is gapless.
      const log = readLog(e.home, idB);
      expect(log.endsWithNewline, "step 5: log ends with a newline before the tear").toBe(true);
      assertGapless(log.lines, "step 5 log after daemon kill");
      const before = Buffer.from(log.bytes);

      // Simulate a torn write.
      appendFileSync(log.path, tornText);
      return { beforeTorn: before, logA1: readLog(e.home, idA).bytes };
    });
    expect(Buffer.compare(logA1, logA0), "step 5: thread A log unchanged by the daemon kill").toBe(0);

    daemon = await step("step 5: restart daemon over a stale socket", async () => {
      expect(isProcessAlive(daemon.pid), "step 5: old daemon is gone").toBe(false);
      return await e.startDaemon();
    });

    await step("step 5: recovery results", async () => {
      // thread show: interrupted.
      const show = await e.run(["thread", `t${idB}`, "show", "--json"], 15_000);
      expect(show.code, `step 5: thread show --json exit code (stderr: ${show.stderr.join(" | ")})`).toBe(0);
      const info = asRecord(JSON.parse(show.stdout.join("\n")), "thread show --json");
      expect(asRecord(asRecord(info["thread"], "thread")["status"], "thread.status")["state"], "step 5: thread.status.state").toBe(
        "interrupted",
      );
      expect(asRecord(asRecord(info["snapshot"], "snapshot")["status"], "snapshot.status")["state"], "step 5: snapshot.status.state").toBe(
        "interrupted",
      );

      // Monitor from seq 0.
      const mon = await e.run(["monitor", `t${idB}`, "--json"], 15_000);
      expect(mon.code, `step 5: monitor exit code on an interrupted thread (stderr: ${mon.stderr.join(" | ")})`).toBe(1);
      expect(mon.stdout.join("\n"), "step 5: no trace of the torn line on stdout").not.toMatch(/"seq":\s*999|"at_ms":\s*12\b/);
      const envs = parseEnvelopes(mon.stdout, "step 5 monitor");
      assertGapless(envs, "step 5 monitor");
      expect(
        envs.some((x) => x.seq === 999),
        "step 5: no seq 999",
      ).toBe(false);

      // Both calls of the turn get the interrupted tool_result, in call order, then settle, then status.
      const results = assertToolPairing(envs, expectedB, "step 5");
      results.forEach((r, i) => {
        expect(r["is_error"], `step 5: tool_result ${i + 1} is_error`).toBe(true);
        expect(r["cell"], `step 5: tool_result ${i + 1} cell`).toBe(0);
        expect(contentText(r["content"]).toLowerCase(), `step 5: tool_result ${i + 1} text`).toContain("interrupted");
      });
      const n = envs.length;
      const [r1, r2, settled, status] = [envs[n - 4], envs[n - 3], envs[n - 2], envs[n - 1]];
      expect(r1?.event["call_id"], "step 5: fourth from last is tool_result b1").toBe("call_b1");
      expect(r1?.event.type).toBe("tool_result");
      expect(r2?.event["call_id"], "step 5: third from last is tool_result b2").toBe("call_b2");
      expect(r2?.event.type).toBe("tool_result");
      expect(settled?.event.type, "step 5: second from last event").toBe("run_settled");
      expect(settled?.event["reason"], "step 5: run_settled reason").toBe("interrupted");
      const started = eventsOfType(envs, "run_started");
      expect(started.length, "step 5: one run_started").toBe(1);
      expect(settled?.event["run"], "step 5: run_settled names the run").toBe(started[0]?.event["run"]);
      expect(status?.event.type, "step 5: last event").toBe("status");
      expect(asRecord(status?.event["status"], "status.status")["state"], "step 5: last status").toBe("interrupted");

      // The log: begins with exactly the pre-tear bytes, torn tail gone, torn bytes preserved.
      const log = readLog(e.home, idB);
      expect(log.endsWithNewline, "step 5: log ends with a newline after recovery").toBe(true);
      expect(log.bytes.length, "step 5: recovery appended events").toBeGreaterThan(beforeTorn.length);
      expect(
        Buffer.compare(log.bytes.subarray(0, beforeTorn.length), beforeTorn),
        "step 5: log begins with exactly the bytes recorded before the torn line",
      ).toBe(0);
      expect(log.raw, "step 5: torn text is not in the log").not.toContain(tornText);
      assertGapless(log.lines, "step 5 log after recovery");
      expect(envs, "step 5: monitor output equals the log").toEqual(log.lines);

      const tornFiles = readdirSync(threadDir(e.home, idB)).filter((f) => f.startsWith("events.jsonl.torn-"));
      expect(tornFiles.length, "step 5: exactly one events.jsonl.torn-* file").toBe(1);
      expect(readFileSync(join(threadDir(e.home, idB), tornFiles[0] ?? ""), "utf8"), "step 5: torn file holds the torn bytes").toBe(
        tornText,
      );

      // The attached monitor reconnected by itself, printed no duplicate, and exited 1.
      const exit = await attached.waitForExit(30_000, "step 5: attached monitor to exit after reconnecting");
      expect(exit.signal, "step 5: attached monitor signal").toBeNull();
      expect(exit.code, `step 5: attached monitor exit code (stderr: ${attached.stderr.join(" | ")})`).toBe(1);
      expect(attached.stderr.length, "step 5: attached monitor printed a reconnect notice on stderr").toBeGreaterThan(0);
      const attachedEnvs = parseEnvelopes(attached.stdout, "step 5 attached monitor");
      assertGapless(attachedEnvs, "step 5 attached monitor (no duplicate, no gap)");
      expect(attachedEnvs.length, "step 5: attached monitor printed events after the reconnect").toBeGreaterThan(
        b.printedBeforeKill,
      );
      expect(attachedEnvs, "step 5: attached monitor stream equals the log").toEqual(log.lines);

      // The orphaned shell is gone.
      await waitFor(() => !isProcessAlive(pidB1), 5_000, "step 5: pid-b1 process gone after restart");
      expect(gateExists(G, "started", "b2"), "step 5: the second call never started").toBe(false);

      // The first thread is idle and its log unchanged.
      const showA = await e.run(["thread", `t${idA}`, "show", "--json"], 15_000);
      expect(showA.code, "step 5: thread A show exit code").toBe(0);
      const infoA = asRecord(JSON.parse(showA.stdout.join("\n")), "thread A show --json");
      expect(asRecord(asRecord(infoA["thread"], "thread")["status"], "thread.status")["state"], "step 5: thread A is idle").toBe(
        "idle",
      );
      expect(Buffer.compare(readLog(e.home, idA).bytes, logA0), "step 5: thread A log unchanged").toBe(0);
    });

    // Graceful stop and start adds no event: recovery is idempotent.
    await step("step 5: graceful stop and start is idempotent", async () => {
      const bytesA = readLog(e.home, idA).bytes;
      const bytesB = readLog(e.home, idB).bytes;
      const status = await runJson(e, ["daemon", "status", "--json"], "daemon status");
      expect(status.json["running"], "step 5: nothing running, so stop needs no --force").toBe(0);

      const stop = await e.run(["daemon", "stop"], 15_000);
      expect(stop.code, `step 5: daemon stop exit code (stderr: ${stop.stderr.join(" | ")})`).toBe(0);
      const exit = await daemon.waitForExit(10_000, "step 5: daemon process to exit after stop");
      expect(exit.signal, "step 5: daemon exited, not killed").toBeNull();
      expect(exit.code, `step 5: daemon exit code (stderr: ${daemon.stderr.join(" | ")})`).toBe(0);

      daemon = await e.startDaemon();
      expect(Buffer.compare(readLog(e.home, idA).bytes, bytesA), "step 5: thread A log byte-identical after restart").toBe(0);
      expect(Buffer.compare(readLog(e.home, idB).bytes, bytesB), "step 5: thread B log byte-identical after restart").toBe(0);
    });

    // A new thread runs to done.
    await step("step 5: a new thread runs to done after recovery", async () => {
      e.fake.enqueue(
        { toolCalls: [{ id: "call_r", name: "shell", arguments: { command: "echo after-recovery" } }] },
        { text: "recovered fine" },
      );
      const follow = e.spawn(["new", "--follow", "--cwd", e.workDir, "run after recovery"]);
      await waitForLines(follow, 1, 10_000, "step 5: daemon new --follow prints the new thread id");
      const idC = parseThreadId(follow.stdout[0]);
      expect(idC, "step 5: new thread id is fresh").toBe(idB + 1);
      const exit = await follow.waitForExit(20_000, "step 5: daemon new --follow after recovery to exit");
      expect(exit.signal, "step 5: follow client signal").toBeNull();
      expect(exit.code, `step 5: follow client exit code (stderr: ${follow.stderr.join(" | ")})`).toBe(0);

      const log = readLog(e.home, idC);
      assertGapless(log.lines, "step 5 new thread log");
      const settled = eventsOfType(log.lines, "run_settled");
      expect(settled.length, "step 5: new thread run_settled count").toBe(1);
      expect(settled[0]?.event["reason"], "step 5: new thread settled done").toBe("done");
      const results = assertToolPairing(
        log.lines,
        [{ id: "call_r", name: "shell", args: { command: "echo after-recovery" } }],
        "step 5 new thread",
      );
      expect(results[0]?.["is_error"], "step 5: new thread tool_result is_error").toBe(false);
      expect(contentText(results[0]?.["content"]), "step 5: new thread tool output").toContain("after-recovery");

      // Model saw: 4 (run A) + 1 (run B, never resumed) + 2 (new thread).
      expect(e.fake.requests.length, "step 5: total model requests (an interrupted run never resumes)").toBe(7);
    });
  });
});
