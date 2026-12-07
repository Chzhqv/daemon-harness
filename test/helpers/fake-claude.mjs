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
 *   {"total": <usd>}              the session's total cost the final result reports (default 0.0123)
 *   {"parallel": ["<cmd>", ...]}  one model call with several Bash calls: like Claude Code, one
 *                                 assistant line per call, all with the same message id and usage
 *   {"resultUsage": {...}}        the usage the final result reports (default: one message's)
 *   {"tool": {name, arguments}}   calls one board tool the way the member plugin does: it reads the
 *                                 tools written into the plugin named by --plugin-dir, refuses one
 *                                 that is not there, forwards only the declared arguments to the
 *                                 member socket with the run's token; with `schema: true` its result
 *                                 also shows that tool's input schema, as the plugin holds it
 *   {"mcp": {name, arguments}}    calls one tool of the MCP server named in --mcp-config, like Claude Code;
 *                                 with `schema: true` its result also shows that tool's input schema,
 *                                 as the server listed it
 *   {"background": "<command>"}   starts it in its own process group; like Claude Code, this process
 *                                 then stays up after its result for as long as the command runs
 *   {"afterBackground": {text, total, bare?}}  once that command ends, one more turn with its own
 *                                 result; `bare`: a result with no assistant message before it
 * FAKE_CLAUDE_LOG names a file that gets one JSON line per run: its args, input and some env.
 * `--resume gone-session` answers like Claude Code does for a session it does not have.
 */
import { execSync, spawn } from "node:child_process";
import { request } from "node:http";
import { join } from "node:path";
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
    `${JSON.stringify({ member, args, input, cwd: process.cwd(), hasToken: (process.env.DAEMON_MEMBER_TOKEN ?? "").startsWith("dhm_"), env: Object.keys(process.env).sort(), tmp: process.env.TMPDIR ?? null, strict: process.env.DAEMON_STRICT_TOOLS ?? null, path0: (process.env.PATH ?? "").split(":")[0] })}\n`,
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
let total = 0.0123;
let background;
let after;
let resultUsage;

/** Starts the "daemon" server from --mcp-config, initializes it and calls one tool. */
async function mcpCall(name, toolArgs) {
  const at = args.indexOf("--mcp-config");
  const raw = args[at + 1];
  const config = JSON.parse(raw.trim().startsWith("{") ? raw : readFileSync(raw, "utf8"));
  const server = config.mcpServers.daemon;
  const child = spawn(server.command, server.args ?? [], { env: { ...process.env, ...(server.env ?? {}) }, stdio: ["pipe", "pipe", "inherit"] });
  const send = (m) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  let buf = "";
  const answers = new Map();
  child.stdout.on("data", (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const m = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      answers.get(m.id)?.(m);
    }
  });
  const ask = (rid, method, params) => new Promise((r) => { answers.set(rid, r); send({ id: rid, method, params }); });
  await ask(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } });
  send({ method: "notifications/initialized" });
  const list = await ask(2, "tools/list", {});
  const res = await ask(3, "tools/call", { name, arguments: toolArgs });
  child.stdin.end();
  return { tools: list.result.tools.map((t) => t.name), schema: list.result.tools.find((t) => t.name === name)?.inputSchema, ...res.result };
}
/** The board tools the plugin of this run holds. */
function pluginTools() {
  const dir = args[args.indexOf("--plugin-dir") + 1];
  const module = readFileSync(join(dir, "hooks", "register.tsx"), "utf8");
  return JSON.parse(/^const BOARD_TOOLS: ToolInfo\[\] = (.*);$/m.exec(module)[1]);
}

/** One board tool, as the plugin calls it. */
function toolCall(name, toolArgs) {
  const tools = pluginTools();
  const spec = tools.find((t) => t.name === name);
  const names = tools.map((t) => t.name);
  if (spec === undefined) return Promise.resolve({ text: `${name} is not one of your board tools.`, isError: true, names, schema: undefined });
  const body = JSON.stringify(Object.fromEntries(Object.keys(spec.inputSchema.properties ?? {}).filter((k) => toolArgs[k] !== undefined && toolArgs[k] !== null).map((k) => [k, toolArgs[k]])));
  return new Promise((resolve) => {
    const req = request(
      { socketPath: process.env.DAEMON_MEMBER_SOCKET, method: "POST", path: `/v1/tools/${name}`, headers: { "Content-Type": "application/json", "X-Daemon-Member-Token": process.env.DAEMON_MEMBER_TOKEN ?? "" } },
      (res) => {
        let text = "";
        res.on("data", (d) => (text += d));
        res.on("end", () => {
          const r = JSON.parse(text);
          resolve(res.statusCode === 200 ? { text: r.text, isError: r.is_error === true, names, schema: spec.inputSchema } : { text: r.message, isError: true, names, schema: spec.inputSchema });
        });
      },
    );
    req.on("error", (err) => resolve({ text: String(err.message), isError: true, names, schema: spec.inputSchema }));
    req.end(body);
  });
}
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
  } else if (step.parallel !== undefined) {
    step.parallel.forEach((command, i) => {
      const callId = `toolu_${id}_${i}`;
      out({ type: "assistant", message: { id: `msg_${id}`, model: "claude-fake-1", content: [{ type: "tool_use", id: callId, name: "Bash", input: { command } }], stop_reason: null, usage } });
      out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content: execSync(command, { encoding: "utf8", shell: "/bin/sh" }), is_error: false }] } });
    });
  } else if (step.resultUsage !== undefined) {
    resultUsage = step.resultUsage;
  } else if (step.background !== undefined) {
    // Like Claude Code: the call, then a result saying it runs in the background.
    const callId = `toolu_${id}`;
    out({ type: "assistant", message: { id: `msg_${id}`, model: "claude-fake-1", content: [{ type: "tool_use", id: callId, name: "Bash", input: { command: step.background, run_in_background: true } }], stop_reason: "tool_use", usage } });
    background = spawn("/bin/sh", ["-c", step.background], { detached: true, stdio: "ignore" });
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content: `Command running in background with ID: b${id}`, is_error: false }] } });
  } else if (step.afterBackground !== undefined) {
    after = step.afterBackground;
  } else if (step.total !== undefined) {
    total = step.total;
  } else if (step.tool !== undefined) {
    const callId = `toolu_${id}`;
    out({ type: "assistant", message: { id: `msg_${id}`, model: "claude-fake-1", content: [{ type: "tool_use", id: callId, name: step.tool.name, input: step.tool.arguments }], stop_reason: "tool_use", usage } });
    const r = await toolCall(step.tool.name, step.tool.arguments ?? {});
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content: `${r.text}\n[tools: ${r.names.join(",")}]${step.tool.schema === true ? `\n[schema: ${JSON.stringify(r.schema)}]` : ""}`, is_error: r.isError }] } });
  } else if (step.mcp !== undefined) {
    const callId = `toolu_${id}`;
    out({ type: "assistant", message: { id: `msg_${id}`, model: "claude-fake-1", content: [{ type: "tool_use", id: callId, name: `mcp__daemon__${step.mcp.name}`, input: step.mcp.arguments }], stop_reason: "tool_use", usage } });
    const r = await mcpCall(step.mcp.name, step.mcp.arguments);
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content: `${r.content[0].text}\n[tools: ${r.tools.join(",")}]${step.mcp.schema === true ? `\n[schema: ${JSON.stringify(r.schema)}]` : ""}`, is_error: r.isError === true } ] } });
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
out({ type: "result", subtype: "success", is_error: false, result: last, total_cost_usd: total, usage: resultUsage ?? usage });
if (background !== undefined && after !== undefined) {
  background.on("exit", () => {
    out({ type: "system", subtype: "init", model: "claude-fake-1", cwd: process.cwd() });
    if (after.bare !== true) out({ type: "assistant", message: { id: "msg_after", model: "claude-fake-1", content: [{ type: "text", text: after.text }], stop_reason: "end_turn", usage } });
    out({ type: "result", subtype: "success", is_error: false, result: after.text, total_cost_usd: after.total, usage });
  });
}
