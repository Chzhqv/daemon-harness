/**
 * The member plugin: what makes a Claude Code session a board member. The daemon writes it into its
 * state folder, one folder per member, and starts `claude -p` with `--plugin-dir`. It is a Claude
 * Code plugin whose hooks file names one module (`hooks/register.tsx`), and that module:
 *
 * - adds the member's board tools, with the schemas the daemon built for this member (written into
 *   the module when it is generated: nothing is fetched at run time), and sends each call to the
 *   member API on the daemon's Unix socket with the run's token, forwarding exactly the arguments
 *   the schema declares;
 * - removes Claude Code's own subagent, messaging, scheduling, goal and worktree tools, denies every
 *   subagent spawn, and blocks the slash commands that start them;
 * - with the strict list on, keeps only the file, search, web, skill, script and shell tools;
 * - strips the prompt sections that contradict the board, and adds one line about files and search
 *   built from the tools the session really has.
 *
 * It has no briefing of its own: the daemon passes the briefing as the system prompt. Every hook
 * that gates something fails closed.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const MEMBER_PLUGIN_NAME = "daemon-member";

/** What a member's process reads from its environment. */
export const ENV_MEMBER_SOCKET = "DAEMON_MEMBER_SOCKET";
export const ENV_MEMBER_TOKEN = "DAEMON_MEMBER_TOKEN";
export const ENV_STRICT_TOOLS = "DAEMON_STRICT_TOOLS";

/** With the strict list on, the only Claude Code tools a member keeps (as far as the session has them). */
export const KEPT_TOOLS: readonly string[] = [
  "Read",
  "Edit",
  "Write",
  "NotebookEdit",
  "Glob",
  "Grep",
  "LSP",
  "WebFetch",
  "WebSearch",
  "Skill",
  "REPL",
  "Bash",
  "TaskStop",
  "GetTask",
];

/** Removed from every member, strict list or not: the board does these jobs. */
export const REMOVED_TOOLS: readonly string[] = [
  "Agent",
  "Task",
  "ListAgents",
  "SendMessage",
  "Workflow",
  "FetchInboxMessage",
  "Monitor",
  "ScheduleWakeup",
  "CronCreate",
  "CronDelete",
  "CronList",
  "RemoteTrigger",
  "EnterWorktree",
  "ExitWorktree",
  "SetGoal",
  "GetGoal",
  "PauseGoal",
  "SendToProject",
  "SendToProjectContext",
];

export const BLOCKED_COMMANDS: readonly string[] = ["agents", "subtask", "fork", "tasks"];

export interface PluginTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

const MODULE = String.raw`import type { EngineInterface, Register, ToolInfo } from 'claude-code';

const KEPT_TOOLS = new Set<string>(__DAEMON_KEPT_TOOLS__);
const REMOVED_TOOLS = new Set<string>(__DAEMON_REMOVED_TOOLS__);
const BLOCKED_COMMANDS: string[] = __DAEMON_BLOCKED_COMMANDS__;
const STRIPPED_PROMPT_SECTIONS = /teammate|agent_team|subagent|worktree|cron|remote_trigger|schedule_wakeup/i;

/** This member's board tools, written in by the daemon from its one catalog. A call forwards exactly
 * the arguments its schema declares. */
const BOARD_TOOLS: ToolInfo[] = __DAEMON_BOARD_TOOLS__;
const BOARD_TOOL_NAMES = new RegExp('^(' + BOARD_TOOLS.map((t) => t.name).join('|') + ')$');

/** The argument names a board tool's schema declares. */
function declared(tool: ToolInfo): string[] {
  const props = (tool.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
  return Object.keys(props);
}

/** Copies the listed keys of raw that are set. */
function pick(raw: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    if (raw[k] !== undefined && raw[k] !== null) out[k] = raw[k];
  }
  return out;
}

type MemberEnv = { socket: string; token: string; strict: boolean };

async function readMemberEnv($: EngineInterface): Promise<MemberEnv> {
  const socket = (await $.env.get('DAEMON_MEMBER_SOCKET'))?.trim() ?? '';
  const token = (await $.env.get('DAEMON_MEMBER_TOKEN'))?.trim() ?? '';
  const strict = (await $.env.get('DAEMON_STRICT_TOOLS'))?.trim() === '1';
  return { socket, token, strict };
}

async function memberFetch<T>(
  $: EngineInterface,
  env: MemberEnv,
  path: string,
  init: { method?: 'GET' | 'POST' | 'DELETE'; body?: unknown } = {},
): Promise<T> {
  if (!env.socket) {
    throw new Error('DAEMON_MEMBER_SOCKET is not set in the member environment');
  }
  const headers: Record<string, string> = {};
  if (init.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (env.token) {
    headers['X-Daemon-Member-Token'] = env.token;
  }
  const resp = await $.http.fetch('http://daemon' + path, {
    socketPath: env.socket,
    method: init.method ?? 'GET',
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  let parsed: unknown = null;
  try {
    parsed = resp.text ? JSON.parse(resp.text) : null;
  } catch {
    parsed = resp.text;
  }
  if (!resp.ok) {
    const msg =
      parsed && typeof parsed === 'object' && 'message' in parsed
        ? String((parsed as { message: unknown }).message)
        : 'daemon HTTP ' + resp.status + ': ' + (resp.text || 'request failed');
    throw new Error(msg);
  }
  return parsed as T;
}

export const register: Register = (on) => {
  // The board's tools in, Claude Code's own team tools out; with the strict list, only the kept ones.
  on('tool.list', async ($, e, next) => {
    const listed = await next(e);
    if (listed.value === undefined) return listed;
    const env = await readMemberEnv($);
    const filtered = listed.value.filter((t) => (env.strict ? KEPT_TOOLS.has(t.name) : !REMOVED_TOOLS.has(t.name)));
    const existing = new Set(filtered.map((t) => t.name));
    for (const tool of BOARD_TOOLS) {
      if (!existing.has(tool.name)) {
        filtered.push(tool);
      }
    }
    return { value: filtered };
  }).catch(() => ({ value: BOARD_TOOLS }));

  // The board tools, over the daemon's member socket with the run's token.
  on('tool.call', { tool: BOARD_TOOL_NAMES }, async ($, e) => {
    try {
      const env = await readMemberEnv($);
      const raw = e as unknown as Record<string, unknown>;
      const toolName = String(e.tool);
      const spec = BOARD_TOOLS.find((t) => t.name === toolName);
      if (!spec) return { deny: toolName + ' is not one of your board tools.' };
      const res = await memberFetch<{ text?: string; is_error?: boolean }>($, env, '/v1/tools/' + encodeURIComponent(toolName), {
        method: 'POST',
        body: pick(raw, declared(spec)),
      });
      const text = String(res?.text ?? '');
      // A hook cannot set isError on its own result; a deny is what the model reads as an error result.
      if (res?.is_error) return { deny: text };
      return { result: text };
    } catch (err) {
      return { deny: err instanceof Error ? err.message : String(err) };
    }
  }).catch(() => ({ deny: 'the board tool handler failed' }));

  // No Claude Code subagents: a member starts workers on the board.
  on('agent.spawn', () => ({
    deny: 'Claude Code subagents are off for board members; start a worker on the board instead.',
  })).catch(() => ({
    deny: 'Claude Code subagents are off for board members.',
  }));

  // The slash commands that start them. (Listing commands is never asked of a plugin under --print.)
  on('command.run', { command: BLOCKED_COMMANDS }, () => ({
    text: 'This command is off for board members.',
    isTextDisplayOnly: true,
  })).catch(() => ({
    text: 'This command is off for board members.',
    isTextDisplayOnly: true,
  }));

  // Strip the sections that contradict the board. The briefing itself is the system prompt the
  // daemon passes; this module adds only the files and search line, which depends on the tools the
  // session really has.
  on('prompt.section', async ($, e, next) => {
    if (STRIPPED_PROMPT_SECTIONS.test(e.name)) {
      return { text: null };
    }
    return next(e);
  });

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e);
    const sections = composed.sections.filter((s) => !STRIPPED_PROMPT_SECTIONS.test(s.id));
    const note = await filesNote($).catch(() => '');
    return { sections: note ? [...sections, { id: 'daemon:files', text: note, scope: 'session' as const }] : sections };
  });
};

/**
 * The files and search line, built from the tools this session really has: the engine's pool
 * (which $.tool.list() returns without this module's own filter) cut to the kept list.
 */
async function filesNote($: EngineInterface): Promise<string> {
  const have = new Set((await $.tool.list()).map((t) => t.name).filter((n) => KEPT_TOOLS.has(n)));
  const edit = ['Read', 'Edit', 'Write'].filter((n) => have.has(n));
  const search = ['Grep', 'Glob'].filter((n) => have.has(n));
  const lines = ['## Files and search'];
  if (edit.length > 0) lines.push('- Edit files with ' + edit.join('/') + '.');
  lines.push(
    search.length > 0
      ? '- Search with ' + search.join('/') + '; they need no shell.'
      : '- This session has no Grep or Glob tool: search file contents with rg (grep -rn where rg is missing) and file names with find, through Bash.',
  );
  return lines.join('\n');
}
`;

/** The plugin's files for one member, with its board tools written in. */
export function memberPluginFiles(tools: readonly PluginTool[]): [path: string, content: string][] {
  const manifest = {
    name: MEMBER_PLUGIN_NAME,
    version: "1.0.0",
    description: "A daemon board member: its board tools, and no Claude Code subagents, schedules or worktrees",
    author: { name: "daemon" },
  };
  const baked = tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters }));
  const module = MODULE.replace("__DAEMON_KEPT_TOOLS__", () => JSON.stringify(KEPT_TOOLS))
    .replace("__DAEMON_REMOVED_TOOLS__", () => JSON.stringify(REMOVED_TOOLS))
    .replace("__DAEMON_BLOCKED_COMMANDS__", () => JSON.stringify(BLOCKED_COMMANDS))
    .replace("__DAEMON_BOARD_TOOLS__", () => JSON.stringify(baked));
  return [
    [".claude-plugin/plugin.json", `${JSON.stringify(manifest, null, 2)}\n`],
    ["hooks/hooks.json", `${JSON.stringify({ modules: ["./register.tsx"] }, null, 2)}\n`],
    ["hooks/register.tsx", module],
  ];
}

/**
 * Writes the plugin into `dir` and returns `dir`. A file that already holds the same text is left
 * alone, so a member whose tools did not change starts every run from the same bytes.
 */
export function writeMemberPlugin(dir: string, tools: readonly PluginTool[]): string {
  for (const [path, content] of memberPluginFiles(tools)) {
    const file = join(dir, path);
    let old: string | null = null;
    try {
      old = readFileSync(file, "utf8");
    } catch {
      old = null;
    }
    if (old === content) continue;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, content, { mode: 0o600 });
  }
  return dir;
}

/**
 * Whether a variable of the daemon's own environment must not reach a member. The daemon may have
 * been started from an IDE terminal, a Claude Code session or a build tool; their session markers
 * and tokens mean nothing to a member, and some break it (`CLAUDECODE` marks `claude` as nested,
 * `ELECTRON_RUN_AS_NODE` turns an Electron program into plain Node).
 */
export function isInheritedSessionVar(name: string): boolean {
  const exact = [
    "ELECTRON_RUN_AS_NODE",
    "CLAUDECODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_SSE_PORT",
    "CLAUDE_CODE_EXPERIMENTAL_CODE_MODE",
    "CLAUDE_AGENT_SDK_VERSION",
    "DAEMON_TOKEN",
    "DAEMON_URL",
    ENV_MEMBER_TOKEN,
    ENV_MEMBER_SOCKET,
    ENV_STRICT_TOOLS,
    "INIT_CWD",
  ];
  const prefixes = ["TAURI_", "npm_", "VSCODE_", "VITEST"];
  return exact.includes(name) || prefixes.some((p) => name.startsWith(p));
}

/** The daemon's environment without what a member must not inherit. */
export function memberBaseEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !isInheritedSessionVar(k)) out[k] = v;
  return out;
}

/** `name {arg, arg?}`: a tool and its arguments, optional ones marked, from its schema. */
function signature(t: PluginTool): string {
  const props = Object.keys((t.parameters["properties"] as Record<string, unknown> | undefined) ?? {});
  const required = new Set((t.parameters["required"] as string[] | undefined) ?? []);
  return `${t.name} {${props.map((p) => (required.has(p) ? p : `${p}?`)).join(", ")}}`;
}

/**
 * The part of a Claude Code member's briefing about its tools, from the same catalog as the schemas.
 * Under Code Mode the model is not shown tool descriptions, so what each board tool is for is said
 * here. It names no member: every member with the same tools gets the same text.
 */
export function claudeBriefing(tools: readonly PluginTool[], o: { codeMode: boolean; checked: boolean }): string {
  const board = tools.filter((t) => !t.name.startsWith("desktop_"));
  const desktop = tools.filter((t) => t.name.startsWith("desktop_"));
  // Under Code Mode the model reads neither a tool's description nor its schema, so all of both is
  // here. Without it a lead still briefed its workers wrongly from one sentence each, so it is the same.
  const whole = (t: PluginTool): string[] => {
    const props = (t.parameters["properties"] ?? {}) as Record<string, { description?: unknown; enum?: unknown }>;
    const args = Object.entries(props).flatMap(([name, p]) => {
      const says = [Array.isArray(p.enum) ? `one of ${p.enum.join(", ")}` : "", typeof p.description === "string" ? p.description : ""].filter((x) => x !== "").join(". ");
      return says === "" ? [] : [`    ${name}: ${says}`];
    });
    return [`- ${signature(t)}: ${t.description.replace(/\n/g, "\n  ")}`, ...args];
  };
  const lines = [
    "You run as Claude Code. Your board tools are ordinary tools of this session:",
    ...board.flatMap(whole),
    o.codeMode
      ? "This session runs in Code Mode: call every tool, the board tools included, from inside a REPL script, never directly (a direct call is refused). One script can make several calls. Each tool takes one object of named arguments, never positional ones: await board_post({thread: \"general\", body: \"...\", wake: [\"lead\"]}). A long, multi-line body is fine."
      : "Call them directly; a long, multi-line body is fine.",
    "Claude Code's own subagents, schedules and worktrees are off: start a worker with member_spawn instead, if you have it.",
    "Nobody reads your final reply: anything the board should know, post it with board_post, and wake whoever must act on it.",
    "Your run ends with your final reply, and anything you left running (a server, a background command) is stopped soon after. So wait for the commands you need before you reply, and never say a server of yours is still running.",
    o.checked
      ? "Shell commands: some are allowed without asking and the rest are refused, since nobody is there to approve them. So run one simple command per call from your working directory: no `cd other/dir && ...`, no `(...)` subshells, no `;` chains, and use relative paths like `.venv/bin/pytest`. Write files only inside your working directory."
      : "Shell commands run without asking anyone, so take care: work inside your working directory, and ask on the board before deleting anything you did not create.",
    "The daemon's own files (its config, token and database) are not yours to read: if a board tool refuses something, its message says what to do instead.",
  ];
  if (desktop.length > 0) {
    lines.push(
      `Desktop tools: ${desktop.map(signature).join("; ")}.`,
      "desktop_screenshot prints the PNG's path: open it with Read to see it. Coordinates are pixels of the last screenshot. Example: desktop_open {target: \"https://example.com\"}, then desktop_screenshot {delay_ms: 2000}, then Read the printed path.",
    );
  }
  return lines.join("\n");
}
