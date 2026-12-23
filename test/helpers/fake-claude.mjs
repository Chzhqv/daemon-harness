#!/usr/bin/env node
/**
 * A stand-in for `claude -p --output-format stream-json`, for the Claude Code driver's tests.
 *
 * Stdin is read as Claude Code reads `--input-format stream-json`, as the probe of the installed
 * Claude Code (2.1.339) showed it: one user frame per line, read as it comes. The first is the run's
 * message. A frame written while a turn runs is taken into that turn at its next tool boundary,
 * after the tool's result; one still waiting when the turn's `result` is out is read in a turn of
 * its own (`init`, the frame, the turn, its own `result`). With `--replay-user-messages` each frame
 * read is printed back (`isReplay: true`), the run's message right after `init`. With stdin open it
 * waits for more; it ends once stdin is closed and every frame written was read.
 *
 * FAKE_CLAUDE_SCENARIO names a JSON file: { "<member handle>": [run1Steps, run2Steps, ...] }. Each run
 * takes the next list; a step is one of
 *   {"text": "..."}               an assistant text message
 *   {"bash": "<command>"}         a Bash tool call, answered the way the member plugin answers it:
 *   {"bash": {command, timeout?,  when the plugin named by --plugin-dir has a hook on Bash, the
 *             run_in_background?}} arguments it forwards go to the member socket's shell route
 *                                 with the run's token, and the reply is the result. Like Claude
 *                                 Code, a call with an argument Bash's own schema does not have is
 *                                 refused before any hook. A plugin with no such hook leaves the
 *                                 command to this process, as Claude Code's own shell would run it.
 *                                 With `"cut": <ms>` beside it the request is given up after that
 *                                 long, as a hook's request is at its limit; with `"die": "<file>"`
 *                                 this process exits once that file exists, the call unanswered
 *                                 (the test makes it when it has seen the job start: a fixed
 *                                 timer could fire before a loaded daemon started the job)
 *   {"stop": "j3"}                a TaskStop call with that task id, answered the way the plugin
 *                                 answers it: the board's stop, in the shape TaskStop's result has
 *   {"own": "<command>"}          a command this process runs itself: a process of Claude Code's own
 *   {"sleep": <ms>}               waits
 *   {"quiet": <ms>}               as a run's first step: waits before its first line, the `init`
 *   {"compact": {...}}            Claude Code compacts the session: a `system` frame of subtype
 *                                 `compact_boundary` with this as its `compact_metadata`
 *                                 (`trigger`, `pre_tokens`); null: a frame without it
 *   {"limit": {...}}              a `rate_limit_event` line with this as its `rate_limit_info`
 *                                 (`status`, `resetsAt` in seconds, `errorCode`); `resetsIn`: <ms>
 *                                 in place of `resetsAt` counts from now
 *   {"error": "..."}              ends with an error result
 *   {"exit": <code>}              exits without a result
 *                                 With `"stderr": "..."` beside either, that is what it writes to stderr first
 *   {"total": <usd>}              the session's total cost the final result reports (default 0.0123)
 *   {"parallel": ["<cmd>", ...]}  one model call with several Bash calls, each answered as `bash`
 *                                 is: like Claude Code, one assistant line per call, all with the
 *                                 same message id and usage
 *   {"resultUsage": {...}}        the usage the final result reports (default: one message's)
 *   {"tool": {name, arguments}}   calls one board tool the way the member plugin does: it reads the
 *                                 tools written into the plugin named by --plugin-dir, refuses one
 *                                 that is not there, forwards only the declared arguments to the
 *                                 member socket with the run's token; with `schema: true` its result
 *                                 also shows that tool's input schema, as the plugin holds it; with
 *                                 `"unseen": true` beside it, it prints neither the call nor its
 *                                 result, as a call of a Code Mode script has no line in the stream
 *   {"ownBackground": "<command>"} starts it in its own process group, as a background task of
 *                                 Claude Code's own; this process then stays up after its result
 *                                 for as long as the command runs
 *   {"afterBackground": {text, total, bare?}}  once that command ends, one more turn with its own
 *                                 result; `bare`: a result with no assistant message before it
 *   {"untilFrame": true}          waits, printing nothing, until a frame has been written to it that
 *                                 it has not taken yet (or stdin is closed): a frame that comes after
 *                                 the turn's last tool boundary, so it is read in a turn of its own
 *   {"onFrame": [steps]}          the steps of the next turn a frame starts on its own; without one,
 *                                 such a turn says "noted"
 *   {"deaf": true}                from here it reads no frame (Claude Code stuck): one written to it
 *                                 is never taken into a turn nor printed back
 *   {"selfTurn": <ms>}            as a run's first step: before the run's message is read, a turn it
 *                                 starts on its own (a task notification, `init`, a `result` with no
 *                                 text), as Claude Code does on --resume for a background task that
 *                                 ended meanwhile; then it waits that long before reading the message
 *   {"stream": {ms, every?,       a model call that is still being written: for `ms`, every `every` ms
 *     started?, ended?}}          (default 200) a piece of thinking, then of text, as `stream_event`
 *                                 lines, and no `assistant` line; it makes the file `started` names
 *                                 at its first piece and `ended` after its last. Without
 *                                 --include-partial-messages it prints nothing meanwhile
 * With --include-partial-messages, as Claude Code does with it, each text message is streamed first:
 * `stream_event` lines for the message's start, its block's start, its text and its block's stop,
 * then the `assistant` line, then the message's delta and stop. Tool calls come whole, as before.
 * FAKE_CLAUDE_LOG names a file that gets one JSON line per run: its args, input, pid, what its stdin
 * is (`stdin`, from /proc) and some env. FAKE_CLAUDE_FRAMES names a file that gets a line, with its
 * member, pid and time (`at`), for each frame after the first when it arrives (`frame`) and when it
 * is read (`replayed`), for each `result` it prints (`result`), and when its stdin is closed
 * (`stdinClosed`).
 * `--resume gone-session` answers like Claude Code does for a session it does not have, reading
 * nothing; with `"$gone": {"frames": n}` in the scenario only once n frames, its message the first,
 * were written to it.
 */
import { execSync, spawn } from "node:child_process";
import { request } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { appendFileSync, existsSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const at = args.indexOf("--resume");
const resume = at >= 0 ? args[at + 1] : undefined;
const replays = args.includes("--replay-user-messages");
const partial = args.includes("--include-partial-messages");
const member = process.env.DAEMON_MEMBER ?? "?";
const logFrame = (m) => {
  if (process.env.FAKE_CLAUDE_FRAMES) appendFileSync(process.env.FAKE_CLAUDE_FRAMES, `${JSON.stringify({ member, pid: process.pid, at: Date.now(), ...m })}\n`);
};

// Stdin: the frames read and not yet taken into a turn, oldest first.
const received = [];
let seen = 0;
let stdinEnded = false;
let wakeUp;
const stdinLines = createInterface({ input: process.stdin });
stdinLines.on("line", (line) => {
  if (line.trim() === "") return;
  const content = JSON.parse(line).message.content;
  seen += 1;
  if (seen > 1) logFrame({ frame: content });
  received.push(content);
  wakeUp?.();
});
stdinLines.on("close", () => {
  stdinEnded = true;
  logFrame({ stdinClosed: true });
  wakeUp?.();
});
/** Resolves at the next frame written, or when stdin is closed. */
const changed = () => new Promise((resolve) => (wakeUp = () => ((wakeUp = undefined), resolve())));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

while (received.length === 0 && !stdinEnded) await changed();
if (received.length === 0) {
  process.stderr.write("fake claude: no input\n");
  process.exit(1);
}
const input = received.shift();
let stdinLink = null;
try {
  stdinLink = readlinkSync("/proc/self/fd/0");
} catch {
  // not Linux
}

if (process.env.FAKE_CLAUDE_LOG) {
  appendFileSync(
    process.env.FAKE_CLAUDE_LOG,
    `${JSON.stringify({ member, args, input, pid: process.pid, stdin: stdinLink, cwd: process.cwd(), hasToken: (process.env.DAEMON_MEMBER_TOKEN ?? "").startsWith("dhm_"), env: Object.keys(process.env).sort(), tmp: process.env.TMPDIR ?? null, strict: process.env.DAEMON_STRICT_TOOLS ?? null })}\n`,
  );
}

const session = resume === "gone-session" ? "x" : (resume ?? `sess-${member}-${process.pid}`);
const out = (m) => {
  if (m.type === "result") logFrame({ result: m.result });
  process.stdout.write(`${JSON.stringify({ ...m, session_id: session })}\n`);
};
const scenario = process.env.FAKE_CLAUDE_SCENARIO ? JSON.parse(readFileSync(process.env.FAKE_CLAUDE_SCENARIO, "utf8")) : {};

if (resume === "gone-session") {
  const want = scenario.$gone?.frames ?? 1;
  while (seen < want && !stdinEnded) await changed();
  out({ type: "result", subtype: "error_during_execution", is_error: true, result: "No conversation found with session ID: gone-session" });
  process.exit(1);
}

const counter = `${process.env.FAKE_CLAUDE_SCENARIO}.${member}.n`;
const n = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0;
writeFileSync(counter, String(n + 1));
const steps = (scenario[member] ?? [])[n] ?? [{ text: "nothing scripted" }];

let id = 0;
let last = "";
let total = 0.0123;
let background;
let after;
let resultUsage;
let deaf = false;
let replayId = 0;
const frameTurns = [];

/** Claude Code has read a frame: with --replay-user-messages it prints it back. */
function replay(content, logged) {
  if (replays) out({ type: "user", message: { role: "user", content }, parent_tool_use_id: null, uuid: `replay-${++replayId}`, timestamp: new Date().toISOString(), isReplay: true });
  if (logged) logFrame({ replayed: content });
}

/** At a tool boundary the frames written since are taken into the running turn, each printed back there. */
function boundary() {
  while (!deaf && received.length > 0) replay(received.shift(), true);
}

// The steps that open a run, in their order: a wait before the first line, a turn of its own.
for (const step of steps) {
  if (step.quiet !== undefined) await sleep(step.quiet);
  else if (step.selfTurn !== undefined) {
    out({ type: "system", subtype: "task_notification", task_id: "bself", status: "completed", summary: "a background task of an earlier run" });
    out({ type: "system", subtype: "init", model: "claude-fake-1", cwd: process.cwd() });
    out({ type: "result", subtype: "success", is_error: false, result: "", total_cost_usd: 0.0001, usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
    await sleep(step.selfTurn);
  } else break;
}
out({ type: "system", subtype: "init", model: "claude-fake-1", cwd: process.cwd() });
replay(input, false);

/** The hooks module of this run's plugin; empty when the run was given no plugin. */
function pluginModule() {
  const at = args.indexOf("--plugin-dir");
  return at < 0 ? "" : readFileSync(join(args[at + 1], "hooks", "register.tsx"), "utf8");
}

/** The board tools the plugin of this run holds. */
function pluginTools() {
  return JSON.parse(/^const BOARD_TOOLS: ToolInfo\[\] = (.*);$/m.exec(pluginModule())[1]);
}

/** One request to the member socket, as a hook makes it. `cutMs`: given up after that long, the connection closed. */
function memberPost(path, body, cutMs) {
  return new Promise((resolve) => {
    const req = request(
      { socketPath: process.env.DAEMON_MEMBER_SOCKET, method: "POST", path, headers: { "Content-Type": "application/json", "X-Daemon-Member-Token": process.env.DAEMON_MEMBER_TOKEN ?? "" } },
      (res) => {
        let text = "";
        res.on("data", (d) => (text += d));
        res.on("end", () => {
          clearTimeout(timer);
          const r = JSON.parse(text);
          resolve(res.statusCode === 200 ? { text: r.text, isError: r.is_error === true } : { text: r.message, isError: true });
        });
      },
    );
    const timer = cutMs === undefined ? undefined : setTimeout(() => req.destroy(new Error(`no answer within ${cutMs} ms`)), cutMs);
    req.on("error", (err) => {
      clearTimeout(timer);
      resolve({ text: String(err.message), isError: true, failed: true });
    });
    req.end(JSON.stringify(body));
  });
}

/** What Bash's own input schema has: Claude Code refuses a call with anything else before any hook runs. */
const BASH_SCHEMA = ["command", "timeout", "description", "run_in_background", "dangerouslyDisableSandbox"];

/** One Bash call. `input` is the call's arguments. */
async function bashCall(input, o = {}) {
  const unexpected = Object.keys(input).filter((k) => !BASH_SCHEMA.includes(k));
  if (unexpected.length > 0) {
    return { text: `InputValidationError: Bash failed due to the following issue:\nAn unexpected parameter \`${unexpected[0]}\` was provided`, isError: true };
  }
  const module = pluginModule();
  if (!/on\('tool\.run', \{ tool: 'Bash' \}/.test(module)) {
    // No hook: Claude Code's own shell, a process of this one.
    try {
      return { text: execSync(input.command, { encoding: "utf8", shell: "/bin/sh", stdio: ["ignore", "pipe", "pipe"] }), isError: false };
    } catch (err) {
      return { text: `${err.stdout ?? ""}${err.stderr ?? ""}`, isError: true };
    }
  }
  const forwarded = JSON.parse(/^const BASH_ARGUMENTS: string\[\] = (.*);$/m.exec(module)[1]);
  const limit = Number(/^const FETCH_LIMIT_MS: number = (\d+);$/m.exec(module)[1]);
  const body = Object.fromEntries(forwarded.filter((k) => input[k] !== undefined && input[k] !== null).map((k) => [k, input[k]]));
  if (o.die !== undefined) {
    setInterval(() => {
      if (existsSync(o.die)) process.exit(7);
    }, 10);
  }
  const r = await memberPost("/v1/shell", body, o.cut ?? limit);
  if (r.failed === true) {
    return { text: `The daemon did not answer this command (${r.text}). If the command had started, it goes on as a job of the board, and its end is sent to you as a message: do not run it again before that.`, isError: true };
  }
  return r;
}

/** One TaskStop call, as the plugin's hook answers it. */
async function stopCall(taskId) {
  const id = String(taskId).trim();
  if (!/^j?[0-9]+$/.test(id)) return { text: `TaskStop stops a job of the board by its job id, for example j3; ${JSON.stringify(id)} is not a job id.`, isError: true };
  const r = await memberPost("/v1/tools/job_stop", { job: id });
  if (r.isError) return r;
  // Claude Code shows the model a TaskStop result as the JSON of its object.
  return { text: JSON.stringify({ message: r.text, task_id: id.startsWith("j") ? id : `j${id}`, task_type: "local_bash" }), isError: false };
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

let eventId = 0;
/** One `stream_event` line, printed only with --include-partial-messages. */
function streamEvent(event) {
  if (partial) out({ type: "stream_event", event, parent_tool_use_id: null, uuid: `event-${++eventId}` });
}

/** A text message as Claude Code prints it: streamed first when partial messages are on, then whole. */
function textMessage(msgId, text) {
  streamEvent({ type: "message_start", message: { id: msgId, type: "message", role: "assistant", model: "claude-fake-1", content: [], stop_reason: null, usage } });
  streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
  streamEvent({ type: "content_block_stop", index: 0 });
  out({ type: "assistant", message: { id: msgId, model: "claude-fake-1", content: [{ type: "text", text }], stop_reason: "end_turn", usage } });
  streamEvent({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: usage.output_tokens } });
  streamEvent({ type: "message_stop" });
}

/** A model call still being written: thinking, then text, a piece every `every` ms for `ms`, and no message. */
async function stream(o) {
  const every = o.every ?? 200;
  const end = Date.now() + o.ms;
  streamEvent({ type: "message_start", message: { id: `msg_${id}`, type: "message", role: "assistant", model: "claude-fake-1", content: [], stop_reason: null, usage } });
  streamEvent({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } });
  let block = 0;
  for (let n = 0; Date.now() < end; n++) {
    if (block === 0 && Date.now() >= end - o.ms / 2) {
      streamEvent({ type: "content_block_stop", index: 0 });
      streamEvent({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } });
      block = 1;
    }
    streamEvent({ type: "content_block_delta", index: block, delta: block === 0 ? { type: "thinking_delta", thinking: `thought ${n} ` } : { type: "text_delta", text: `word ${n} ` } });
    if (n === 0 && o.started !== undefined) writeFileSync(o.started, "");
    await sleep(every);
  }
  if (o.ended !== undefined) writeFileSync(o.ended, "");
}

/** Runs a turn's steps. After each tool's result, the frames written meanwhile join the turn. */
async function runSteps(list) {
  for (const step of list) {
    id += 1;
    if (step.text !== undefined) {
      last = step.text;
      textMessage(`msg_${id}`, step.text);
    } else if (step.stream !== undefined) {
      await stream(step.stream);
    } else if (step.bash !== undefined) {
      const callId = `toolu_${id}`;
      const input = typeof step.bash === "string" ? { command: step.bash } : step.bash;
      out({ type: "assistant", message: { id: `msg_${id}`, model: "claude-fake-1", content: [{ type: "tool_use", id: callId, name: "Bash", input }], stop_reason: "tool_use", usage } });
      const r = await bashCall(input, { cut: step.cut, die: step.die });
      out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content: r.text, is_error: r.isError }] } });
      boundary();
    } else if (step.stop !== undefined) {
      const callId = `toolu_${id}`;
      out({ type: "assistant", message: { id: `msg_${id}`, model: "claude-fake-1", content: [{ type: "tool_use", id: callId, name: "TaskStop", input: { task_id: step.stop } }], stop_reason: "tool_use", usage } });
      const r = await stopCall(step.stop);
      out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content: r.text, is_error: r.isError }] } });
      boundary();
    } else if (step.own !== undefined) {
      // A process of this one, shown as a tool call: what a command was before the plugin answered Bash.
      const callId = `toolu_${id}`;
      out({ type: "assistant", message: { id: `msg_${id}`, model: "claude-fake-1", content: [{ type: "tool_use", id: callId, name: "Own", input: { command: step.own } }], stop_reason: "tool_use", usage } });
      let text;
      let isError = false;
      try {
        text = execSync(step.own, { encoding: "utf8", shell: "/bin/sh", stdio: ["ignore", "pipe", "pipe"] });
      } catch (err) {
        isError = true;
        text = `${err.stdout ?? ""}${err.stderr ?? ""}`;
      }
      out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content: text, is_error: isError }] } });
      boundary();
    } else if (step.parallel !== undefined) {
      for (const [i, command] of step.parallel.entries()) {
        const callId = `toolu_${id}_${i}`;
        out({ type: "assistant", message: { id: `msg_${id}`, model: "claude-fake-1", content: [{ type: "tool_use", id: callId, name: "Bash", input: { command } }], stop_reason: null, usage } });
        const r = await bashCall({ command });
        out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content: r.text, is_error: r.isError }] } });
      }
      boundary();
    } else if (step.resultUsage !== undefined) {
      resultUsage = step.resultUsage;
    } else if (step.ownBackground !== undefined) {
      // A background task of this process's own: the call, then a result saying it runs in the background.
      const callId = `toolu_${id}`;
      out({ type: "assistant", message: { id: `msg_${id}`, model: "claude-fake-1", content: [{ type: "tool_use", id: callId, name: "Own", input: { command: step.ownBackground, run_in_background: true } }], stop_reason: "tool_use", usage } });
      background = spawn("/bin/sh", ["-c", step.ownBackground], { detached: true, stdio: "ignore" });
      out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content: `Command running in background with ID: b${id}`, is_error: false }] } });
      boundary();
    } else if (step.afterBackground !== undefined) {
      after = step.afterBackground;
    } else if (step.total !== undefined) {
      total = step.total;
    } else if (step.tool !== undefined) {
      const callId = `toolu_${id}`;
      const seen = step.unseen !== true;
      if (seen) out({ type: "assistant", message: { id: `msg_${id}`, model: "claude-fake-1", content: [{ type: "tool_use", id: callId, name: step.tool.name, input: step.tool.arguments }], stop_reason: "tool_use", usage } });
      const r = await toolCall(step.tool.name, step.tool.arguments ?? {});
      if (seen) out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content: `${r.text}\n[tools: ${r.names.join(",")}]${step.tool.schema === true ? `\n[schema: ${JSON.stringify(r.schema)}]` : ""}`, is_error: r.isError }] } });
      boundary();
    } else if (step.compact !== undefined) {
      out({ type: "system", subtype: "compact_boundary", uuid: `compact-${id}`, ...(step.compact !== null ? { compact_metadata: step.compact } : {}) });
    } else if (step.sleep !== undefined) {
      await sleep(step.sleep);
    } else if (step.untilFrame !== undefined) {
      while (received.length === 0 && !stdinEnded) await changed();
    } else if (step.onFrame !== undefined) {
      frameTurns.push(step.onFrame);
    } else if (step.deaf !== undefined) {
      deaf = true;
    } else if (step.limit !== undefined) {
      const { resetsIn, ...info } = step.limit;
      out({ type: "rate_limit_event", rate_limit_info: { ...info, ...(resetsIn !== undefined ? { resetsAt: (Date.now() + resetsIn) / 1000 } : {}) }, uuid: `limit-${id}` });
    } else if (step.error !== undefined) {
      if (step.stderr !== undefined) process.stderr.write(`${step.stderr}\n`);
      out({ type: "result", subtype: "error_during_execution", is_error: true, result: step.error, total_cost_usd: 0.001 });
      process.exit(1);
    } else if (step.exit !== undefined) {
      process.stderr.write(`${step.stderr ?? "fake claude: exiting early"}\n`);
      process.exit(step.exit);
    }
  }
}

await runSteps(steps);
out({ type: "result", subtype: "success", is_error: false, result: last, total_cost_usd: total, usage: resultUsage ?? usage });
if (background !== undefined && after !== undefined) {
  background.on("exit", () => {
    out({ type: "system", subtype: "init", model: "claude-fake-1", cwd: process.cwd() });
    if (after.bare !== true) textMessage("msg_after", after.text);
    out({ type: "result", subtype: "success", is_error: false, result: after.text, total_cost_usd: after.total, usage });
  });
}
// With stdin open it waits for more: each frame not taken into a turn is read in a turn of its own,
// also one still waiting when stdin is closed. It ends when stdin is closed and nothing waits.
for (;;) {
  if (!deaf && received.length > 0) {
    out({ type: "system", subtype: "init", model: "claude-fake-1", cwd: process.cwd() });
    replay(received.shift(), true);
    last = "";
    await runSteps(frameTurns.shift() ?? [{ text: "noted" }]);
    out({ type: "result", subtype: "success", is_error: false, result: last, total_cost_usd: total, usage });
    continue;
  }
  if (stdinEnded) break;
  await changed();
}
stdinLines.close();
