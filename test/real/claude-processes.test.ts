/**
 * The Claude Code driver against the real `claude` CLI: what a member leaves running must not outlive
 * its run, and each run's cost must add up to the session's. Costs a few cents (haiku).
 *
 *   DAEMON_REAL_CLAUDE=1 npx vitest run --config vitest.real.config.ts
 *
 * Every case runs in a temporary directory with the daemon's own `claude` arguments, keeps what it saw
 * in <dir>/stream.json (kept when a case fails, and its path printed), and ends by checking that no
 * process is left with its working directory in that directory.
 */
import { mkdtempSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Content, Usage } from "../../src/proto/events.js";
import { runClaude, type ClaudeRunResult } from "../../src/board/drivers/claude.js";
import { proc, strays } from "../helpers/oracle.js";

const enabled = process.env["DAEMON_REAL_CLAUDE"] === "1";
const MODEL = process.env["DAEMON_REAL_CLAUDE_MODEL"] ?? "haiku";

interface Seen {
  at: number;
  kind: "session" | "assistant" | "tool_result";
  text: string;
  cost?: number;
  sessionCost?: number;
}

interface Run {
  dir: string;
  result: ClaudeRunResult;
  seen: Seen[];
  endedAt: number;
}

let dirs: { dir: string; failed: boolean }[] = [];

afterEach((ctx) => {
  for (const d of dirs) {
    if (ctx.task.result?.state === "fail") console.log(`kept for reading: ${d.dir}`);
    else rmSync(d.dir, { recursive: true, force: true });
  }
  dirs = [];
});

function text(content: Content[]): string {
  return content
    .map((c) => (c.type === "text" ? c.text : c.type === "tool_call" ? `[call ${JSON.stringify(c)}]` : `[${c.type}]`))
    .join(" ");
}

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

async function portOpen(port: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1000) });
    return true;
  } catch {
    return false;
  }
}

/** Processes whose working directory is inside `dir`: what a run left behind. */
function inside(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const cwd = readlinkSync(`/proc/${name}/cwd`);
      if (cwd === dir || cwd.startsWith(`${dir}/`)) out.push(name);
    } catch {
      // gone, or not ours
    }
  }
  return out;
}

async function expectNothingLeft(dir: string): Promise<void> {
  const end = Date.now() + 1500;
  while (inside(dir).length > 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  expect(inside(dir), "processes left running in the run's directory").toEqual([]);
  expect(readdirSync(join(dir, ".pg")), "process-group records left").toEqual([]);
  // A survivor that changed directory is not "inside" any more: ask the oracle too.
  expect(strays(proc(process.pid)!.start).map((p) => p.cmd), "orphaned processes left").toEqual([]);
}

async function run(
  prompt: string,
  opts: { dir?: string; sessionId?: string; sessionCostMicros?: number; abortWhen?: (s: Seen) => boolean } = {},
): Promise<Run> {
  // Outside the leak guard's own TMPDIR, which it deletes: a failed case's directory is kept.
  const dir = opts.dir ?? mkdtempSync(join(process.env["DAEMON_TEST_TMP_BASE"] ?? tmpdir(), "real-claude-"));
  if (opts.dir === undefined) dirs.push({ dir, failed: false });
  const seen: Seen[] = [];
  const ac = new AbortController();
  const note = (s: Seen): void => {
    seen.push(s);
    if (opts.abortWhen?.(s) === true && !ac.signal.aborted) ac.abort();
  };
  const result = await runClaude({
    command: "claude",
    permissionMode: "acceptEdits",
    allowedTools: ["Bash", "Read", "Write", "Glob", "Grep"],
    cwd: dir,
    env: {},
    model: MODEL,
    ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
    ...(opts.sessionCostMicros !== undefined ? { sessionCostMicros: opts.sessionCostMicros } : {}),
    systemPrompt: "You are being tested by an automated harness. Do exactly what the user asks, with no extra steps, and keep replies to one line.",
    input: prompt,
    processGroupsDir: join(dir, ".pg"),
    signal: ac.signal,
    sink: {
      session: (id) => note({ at: Date.now(), kind: "session", text: id }),
      assistant: (m: { content: Content[]; usage: Usage }) =>
        note({
          at: Date.now(),
          kind: "assistant",
          text: text(m.content),
          cost: m.usage.cost_usd_micros,
          ...(typeof m.usage["session_cost_usd_micros"] === "number" ? { sessionCost: m.usage["session_cost_usd_micros"] as number } : {}),
        }),
      toolResult: (r) => note({ at: Date.now(), kind: "tool_result", text: r.text.slice(0, 500) }),
    },
  });
  const endedAt = Date.now();
  writeFileSync(join(dir, `stream-${endedAt}.json`), JSON.stringify({ prompt, result, seen }, null, 2));
  return { dir, result, seen, endedAt };
}

const costs = (r: Run): number => r.seen.reduce((a, s) => a + (s.cost ?? 0), 0);
const lastSessionCost = (r: Run): number | undefined => r.seen.filter((s) => s.sessionCost !== undefined).at(-1)?.sessionCost;
/** When the last message with a cost was recorded: the run's last result. */
const lastResultAt = (r: Run): number => r.seen.filter((s) => s.sessionCost !== undefined).at(-1)?.at ?? r.endedAt;

describe.runIf(enabled && process.platform === "linux")("real Claude Code: processes and cost", () => {
  it("stops a server it started in the background, about 10 s after its last result", async () => {
    const port = await freePort();
    const r = await run(
      `Use the Bash tool with run_in_background set to true to run: python3 -m http.server ${port} --bind 127.0.0.1\n` +
        `Then use the Bash tool to run: for i in 1 2 3 4 5; do curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:${port}/ && break; sleep 1; done\n` +
        `Then reply with only the status code it printed.`,
    );
    expect(r.result.reason).toBe("done");
    expect(r.seen.some((s) => s.kind === "tool_result" && s.text.includes("200"))).toBe(true);
    expect(r.endedAt - lastResultAt(r)).toBeLessThan(15_000);
    expect(await portOpen(port)).toBe(false);
    await expectNothingLeft(r.dir);
  });

  it("stops a long background command it did not wait for", async () => {
    const r = await run("Use the Bash tool with run_in_background set to true to run: sleep 120\nDo not wait for it. Reply with only the word started.");
    expect(r.result.reason).toBe("done");
    expect(r.endedAt - lastResultAt(r)).toBeLessThan(15_000);
    await expectNothingLeft(r.dir);
  });

  it("stops a server when the run is stopped", async () => {
    const port = await freePort();
    const r = await run(
      `Use the Bash tool with run_in_background set to true to run: python3 -m http.server ${port} --bind 127.0.0.1\n` +
        `Then use the Bash tool to run: sleep 60\nThen reply done.`,
      { abortWhen: (s) => s.kind === "tool_result" && /background/i.test(s.text) },
    );
    expect(r.result.reason).toBe("interrupted");
    expect(await portOpen(port)).toBe(false);
    await expectNothingLeft(r.dir);
  });

  it("stops a process that put itself in a new session and left the shell", async () => {
    const r = await run(
      "Use the Bash tool (not in the background) to run exactly: setsid nohup sleep 300 > /dev/null 2>&1 & echo $!\nThen reply with only the number it printed.",
    );
    expect(r.result.reason).toBe("done");
    await expectNothingLeft(r.dir);
  });

  it("keeps a turn that starts after a background command ends, counts each run's cost once, and resumes", async () => {
    const first = await run(
      "Use the Bash tool with run_in_background set to true to run: sleep 3 && echo finished > done.txt\nDo not wait for it. Reply with only the word started.",
    );
    expect(first.result.reason).toBe("done");
    const total1 = lastSessionCost(first);
    expect(total1).toBeGreaterThan(0);
    expect(costs(first)).toBe(total1); // a new session: the run's cost is the session's
    await expectNothingLeft(first.dir);
    const turns = first.seen.filter((s) => s.sessionCost !== undefined).length;
    console.log(`first run: ${turns} result(s); later turn kept: ${turns > 1}`);

    const second = await run("Reply with only the word ok.", {
      dir: first.dir,
      sessionId: first.result.sessionId as string,
      sessionCostMicros: total1 as number,
    });
    expect(second.result.reason).toBe("done");
    expect(second.result.sessionId).toBe(first.result.sessionId);
    const total2 = lastSessionCost(second) as number;
    expect(total2).toBeGreaterThan(total1 as number);
    expect(costs(second)).toBe(total2 - (total1 as number));
    await expectNothingLeft(second.dir);
  });
});
