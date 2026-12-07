#!/usr/bin/env node
/**
 * A stand-in for `claude -p --output-format stream-json`, for the Claude Code driver's tests.
 *
 * FAKE_CLAUDE_SCENARIO names a JSON file: { "<member handle>": [run1Steps, run2Steps, ...] }. Each run
 * takes the next list; a step is one of
 *   {"text": "..."}               an assistant text message
 *   {"bash": "<command>"}         a Bash tool call, really run (with the run's environment)
 *   {"sleep": <ms>}               waits
 *   {"error": "..."}              ends with an error result
 *   {"exit": <code>}              exits without a result
 * FAKE_CLAUDE_LOG names a file that gets one JSON line per run: its args, input and some env.
 * `--resume gone-session` answers like Claude Code does for a session it does not have.
 */
import { execSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const at = args.indexOf("--resume");
const resume = at >= 0 ? args[at + 1] : undefined;
let raw = "";
for await (const chunk of process.stdin) raw += chunk;
const input = JSON.parse(raw.trim().split("\n")[0]).message.content;
const member = process.env.DAEMON_MEMBER ?? "?";

if (process.env.FAKE_CLAUDE_LOG) {
  appendFileSync(
    process.env.FAKE_CLAUDE_LOG,
    `${JSON.stringify({ member, args, input, cwd: process.cwd(), hasToken: (process.env.DAEMON_TOKEN ?? "").startsWith("dhm_"), path0: (process.env.PATH ?? "").split(":")[0] })}\n`,
  );
}

const session = resume === "gone-session" ? "x" : (resume ?? `sess-${member}-${process.pid}`);
const out = (m) => process.stdout.write(`${JSON.stringify({ ...m, session_id: session })}\n`);

if (resume === "gone-session") {
  out({ type: "result", subtype: "error_during_execution", is_error: true, result: "No conversation found with session ID: gone-session" });
  process.exit(1);
}

const scenario = JSON.parse(readFileSync(process.env.FAKE_CLAUDE_SCENARIO, "utf8"));
const counter = `${process.env.FAKE_CLAUDE_SCENARIO}.${member}.n`;
const n = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0;
writeFileSync(counter, String(n + 1));
const steps = (scenario[member] ?? [])[n] ?? [{ text: "nothing scripted" }];

out({ type: "system", subtype: "init", model: "claude-fake-1", cwd: process.cwd() });
let id = 0;
let last = "";
const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2, cache_creation_input_tokens: 1 };
for (const step of steps) {
  id += 1;
  if (step.text !== undefined) {
    last = step.text;
    out({ type: "assistant", message: { id: `msg_${id}`, model: "claude-fake-1", content: [{ type: "text", text: step.text }], stop_reason: "end_turn", usage } });
  } else if (step.bash !== undefined) {
    const callId = `toolu_${id}`;
    out({ type: "assistant", message: { id: `msg_${id}`, model: "claude-fake-1", content: [{ type: "tool_use", id: callId, name: "Bash", input: { command: step.bash } }], stop_reason: "tool_use", usage } });
    let text;
    let isError = false;
    try {
      text = execSync(step.bash, { encoding: "utf8", shell: "/bin/sh", stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      isError = true;
      text = `${err.stdout ?? ""}${err.stderr ?? ""}`;
    }
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content: text, is_error: isError }] } });
  } else if (step.sleep !== undefined) {
    await new Promise((r) => setTimeout(r, step.sleep));
  } else if (step.error !== undefined) {
    out({ type: "result", subtype: "error_during_execution", is_error: true, result: step.error, total_cost_usd: 0.001 });
    process.exit(1);
  } else if (step.exit !== undefined) {
    process.stderr.write("fake claude: exiting early\n");
    process.exit(step.exit);
  }
}
out({ type: "result", subtype: "success", is_error: false, result: last, total_cost_usd: 0.0123, usage });
