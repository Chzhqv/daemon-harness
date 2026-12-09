/**
 * The session plugin: what puts the human's own interactive Claude Code session on a board, as the
 * board's client member. `daemon setup claude` writes it as a local marketplace in the daemon's
 * state folder and installs it for the user; every Claude Code session of the user's then loads it.
 * Its hooks module (`hooks/register.tsx`):
 *
 * - attaches the session at its start and at each turn until that works: to the board and thread
 *   it had (kept per session id, so a resumed session comes back to them), else to its folder's
 *   board. A daemon that is down is tried again at the next turn or tool call;
 * - adds the board tools the daemon gives at attach, with their schemas, and sends each call to
 *   the daemon as the session's handle; `thread`'s join, board_switch and board_new attach again
 *   (another thread, another board, a new board), its new, rename and archive go to the daemon;
 * - long-polls the board and gives the session, through `$.prompt.submit`, each post that wakes it
 *   and each job end owed to it, once;
 * - removes Claude Code's own subagent, messaging, timer, goal and worktree tools, denies every
 *   subagent spawn, and takes out and blocks the slash commands that start them;
 * - strips the prompt sections that contradict the board and adds the briefing from attach.
 *
 * The session's own Bash, TaskStop and background tasks stay Claude Code's own. The socket and the
 * owner token's file are written in when the module is made: the module reads no path from its
 * environment. In a member's own Claude Code (`DAEMON_MEMBER_TOKEN` set), which loads the user's
 * plugins too, every hook passes through and nothing attaches. Every hook that gates something
 * fails closed.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CLIENT_TOOL_NAMES, SESSION_MOVES } from "../board/member.js";
import { BLOCKED_COMMANDS, ENV_MEMBER_TOKEN, REMOVED_TOOLS, STRIPPED_PROMPT_SECTIONS } from "../board/drivers/claude-plugin.js";
import { SESSION_POLL_WAIT_MS } from "./member-api.js";

/** The local marketplace `daemon setup claude` writes, and the plugin in it. */
export const SESSION_MARKETPLACE = "daemon-local";
export const SESSION_PLUGIN = "daemon";
export const SESSION_PLUGIN_ID = `${SESSION_PLUGIN}@${SESSION_MARKETPLACE}`;

/**
 * Claude Code's own tools the session loses: a member's, and the code review findings tool and the
 * two event tools (`Poll`, `Yield`) whose deliveries the board's wakes replace.
 */
export const SESSION_REMOVED_TOOLS: readonly string[] = [...REMOVED_TOOLS, "ReportFindings", "Poll", "Yield"];
/** Tools removed by the start of their name. */
export const SESSION_REMOVED_PREFIXES: readonly string[] = ["self_hosted_runner_"];

/** What is written into the module. */
export interface SessionPluginPaths {
  /** The daemon's member socket. */
  socket: string;
  /** The file that holds the owner token. */
  tokenFile: string;
  /** How long one poll asks the daemon to wait, in ms; default the daemon's longest wait. */
  pollWaitMs?: number;
}

const MODULE = String.raw`import type { EngineInterface, Register, ToolInfo } from 'claude-code';

/** Written in by 'daemon setup claude', for the daemon it was run for. */
const SOCKET: string = __DAEMON_SOCKET__;
const TOKEN_FILE: string = __DAEMON_TOKEN_FILE__;
const REMOVED_TOOLS = new Set<string>(__DAEMON_REMOVED_TOOLS__);
const REMOVED_PREFIXES: string[] = __DAEMON_REMOVED_PREFIXES__;
const BLOCKED_COMMANDS: string[] = __DAEMON_BLOCKED_COMMANDS__;
const STRIPPED_PROMPT_SECTIONS = /__DAEMON_STRIPPED_SECTIONS__/i;
/** The board tools this module answers; their schemas come from the daemon at attach. */
const BOARD_TOOL_NAMES = new RegExp('^(' + (__DAEMON_BOARD_TOOL_NAMES__ as string[]).join('|') + ')$');
/** The thread actions this module answers itself, by attaching again; the daemon runs the others. */
const SESSION_MOVES: string[] = __DAEMON_SESSION_MOVES__;
/** How long one poll asks the daemon to wait for something new, in ms. */
const POLL_WAIT_MS: number = __DAEMON_POLL_WAIT_MS__;
/** How long a request to the daemon may take: the longest the daemon holds one, and 10 s more. */
const FETCH_LIMIT_MS = POLL_WAIT_MS + 10000;

type Binding = { board: string; thread: number; slug: string; handle: string; cwd: string };
type AttachReply = {
  board: number | string;
  handle: string;
  thread: { id: number; slug: string; title: string | null };
  head_seq: number;
  tools: { name: string; description: string; parameters: Record<string, unknown> }[];
  briefing: string;
};
type Feed = {
  events?: { seq: number }[];
  head_seq?: number;
  has_more?: boolean;
  wakes_for_handle?: { seq: number; thread: number; slug: string; author: string; kind: string; body: string }[];
  jobs_ended_for_handle?: { seq: number; job: number; text: string }[];
};
type Want = { board?: string; thread?: string; new_board?: boolean; title?: string; cwd?: string };

/** Whether this is a member's own Claude Code (DAEMON_MEMBER_TOKEN set): then the module does nothing. */
let member: boolean | undefined;
/** The owner token; undefined until read. */
let token: string | null | undefined;
let binding: Binding | null = null;
let tools: ToolInfo[] = [];
let briefing = '';
/** The attach under way that no tool call asked for, which the hooks share. */
let attaching: Promise<Binding> | null = null;
/** The poll: it asks after this seq; one request at a time, of the current generation only. */
let since = 0;
let generation = 0;
let inFlight: number | null = null;
let timer: { cancel(): void } | null = null;

async function isMember($: EngineInterface): Promise<boolean> {
  // Set in a member's own Claude Code. The engine takes only a literal name here.
  if (member === undefined) member = ((await $.env.get(__DAEMON_MEMBER_TOKEN_VAR__)) ?? '').trim() !== '';
  return member;
}

function removed(name: string): boolean {
  return REMOVED_TOOLS.has(name) || REMOVED_PREFIXES.some((p) => name.startsWith(p));
}

async function ownerToken($: EngineInterface): Promise<string | null> {
  if (token !== undefined) return token;
  try {
    token = String(await $.fs.read(TOKEN_FILE)).trim() || null;
  } catch {
    token = null;
  }
  return token;
}

/** A request to the daemon's member socket with the owner token. A 401 or 403 reads the token again and tries once more. */
async function daemon<T>($: EngineInterface, path: string, init: { method?: 'GET' | 'POST'; body?: unknown } = {}, retried = false): Promise<T> {
  const headers: Record<string, string> = {};
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  const owner = await ownerToken($);
  if (owner) headers['Authorization'] = 'Bearer ' + owner;
  const resp = await $.http.fetch('http://daemon' + path, {
    socketPath: SOCKET,
    method: init.method ?? 'GET',
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    timeoutMs: FETCH_LIMIT_MS,
  });
  if ((resp.status === 401 || resp.status === 403) && !retried) {
    token = undefined;
    return daemon<T>($, path, init, true);
  }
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

/**
 * Attaches the session: to what 'want' names, else to the board and thread it had, else to its
 * folder's board. On a new board (or a new handle) the poll starts again from the board's head.
 */
function attach($: EngineInterface, want: Want = {}): Promise<Binding> {
  const moving = want.board !== undefined || want.thread !== undefined || want.new_board === true;
  if (moving) return attachOnce($, want);
  if (attaching === null) {
    attaching = attachOnce($, want).finally(() => {
      attaching = null;
    });
  }
  return attaching;
}

async function attachOnce($: EngineInterface, want: Want): Promise<Binding> {
  const sessionId = await $.session.id();
  const key = 'daemon:binding:' + sessionId;
  const stored = ((await $.store.get(key)) ?? null) as Partial<Binding> | null;
  const moving = want.board !== undefined || want.thread !== undefined || want.new_board === true;
  const cwd = want.cwd ?? (await $.session.cwd());
  const reply = await daemon<AttachReply>($, '/v1/session/attach', {
    method: 'POST',
    body: {
      session_id: sessionId,
      cwd,
      board: moving ? want.board : stored?.board,
      thread: moving ? want.thread : stored?.thread,
      handle: binding?.handle ?? stored?.handle,
      new_board: want.new_board,
      title: want.title,
    },
  });
  const next: Binding = {
    board: 'b' + String(reply.board).replace(/^b/, ''),
    thread: reply.thread.id,
    slug: reply.thread.slug,
    handle: reply.handle,
    cwd,
  };
  const names = (list: { name: string }[]) => list.map((t) => t.name).sort().join(',');
  const toolsChanged = names(tools) !== names(reply.tools);
  const moved = binding === null || binding.board !== next.board || binding.handle !== next.handle;
  binding = next;
  tools = reply.tools.map((t) => ({ name: t.name, description: t.description, mcp: false, inputSchema: t.parameters }) as ToolInfo);
  briefing = reply.briefing;
  await $.store.set(key, next);
  if (toolsChanged) {
    try {
      $.ui.invalidate('tool.list');
    } catch {
      // The list is asked again at the next change.
    }
  }
  if (moved) {
    generation += 1;
    since = reply.head_seq;
    schedulePoll($, 0);
  }
  return next;
}

function cancelTimer(): void {
  if (timer !== null) {
    try {
      timer.cancel();
    } catch {
      // Already run.
    }
    timer = null;
  }
}

function schedulePoll($: EngineInterface, ms: number): void {
  const gen = generation;
  cancelTimer();
  timer = $.clock.after(ms, () => {
    timer = null;
    void pollOnce($, gen);
  });
}

/** One long poll: what wakes the session and the job ends owed to it, given once each. */
async function pollOnce($: EngineInterface, gen: number): Promise<void> {
  if (gen !== generation || inFlight === gen || binding === null) return;
  inFlight = gen;
  let delay = 250;
  try {
    const b = binding;
    const data = await daemon<Feed>(
      $,
      '/v1/boards/' + b.board + '/events?handle=' + encodeURIComponent(b.handle) + '&since=' + since + '&wait_ms=' + POLL_WAIT_MS,
    );
    if (gen !== generation) return;
    const events = Array.isArray(data.events) ? data.events : [];
    const last = events.length > 0 ? events[events.length - 1]!.seq : 0;
    const next = data.has_more ? last : Math.max(last, data.head_seq ?? 0);
    if (next > since) since = next;
    const lines: string[] = [];
    for (const w of data.wakes_for_handle ?? []) {
      lines.push('[board ' + b.board + '/t' + w.thread + ' #' + w.seq + ' (' + w.kind + ') from @' + w.author + ']\n' + w.body);
    }
    for (const j of data.jobs_ended_for_handle ?? []) {
      lines.push('[board ' + b.board + ' job j' + j.job + ' ended]\n' + j.text);
    }
    if (lines.length > 0) {
      try {
        await $.prompt.submit({ text: lines.join('\n\n') });
      } catch {
        // A session that takes no prompt from a plugin (-p) is not given it.
      }
    }
    delay = data.has_more || events.length > 0 ? 50 : 250;
  } catch {
    delay = 3000;
  } finally {
    if (inFlight === gen) inFlight = null;
    if (gen === generation) schedulePoll($, delay);
  }
}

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

function text(v: unknown): string | undefined {
  return (typeof v === 'string' || typeof v === 'number') && String(v).trim() !== '' ? String(v).trim() : undefined;
}

/**
 * The thread tool's moves (SESSION_MOVES), the session's own attach: to another thread, another
 * board or a new board. Its other actions (new, rename, archive) are the daemon's.
 */
async function threadTool($: EngineInterface, action: string, raw: Record<string, unknown>): Promise<{ result: string } | { deny: string }> {
  let b: Binding;
  if (action === 'join') {
    const thread = text(raw.thread);
    if (thread === undefined) return { deny: 'thread with action "join" needs thread: a thread of this board, by slug or id, e.g. "main" or "t3".' };
    const at = binding ?? (await attach($));
    b = await attach($, { board: at.board, thread });
  } else if (action === 'board_switch') {
    const board = text(raw.board);
    if (board === undefined) return { deny: 'thread with action "board_switch" needs board, e.g. "b3".' };
    b = await attach($, { board });
  } else {
    b = await attach($, { new_board: true, title: text(raw.title), cwd: text(raw.cwd) ?? binding?.cwd });
  }
  return { result: 'You are @' + b.handle + ' on board ' + b.board + '; your active thread is #' + b.slug + ' (t' + b.thread + ').' };
}

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    const started = await next(e);
    if (await isMember($)) return started;
    try {
      await attach($, { cwd: e.cwd });
    } catch {
      // The daemon may be down: tried again at the next turn or tool call.
    }
    return started;
  });

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined && binding === null && !(await isMember($))) {
      try {
        await attach($);
      } catch {
        // Tried again at the next turn or tool call.
      }
    }
    return next(e);
  });

  // Claude Code's own team, timer and worktree tools out; the board tools the daemon gave in.
  on('tool.list', async ($, e, next) => {
    const listed = await next(e);
    if (listed.value === undefined || (await isMember($))) return listed;
    if (binding === null) {
      try {
        await attach($);
      } catch {
        // No daemon: no board tool.
      }
    }
    const kept = listed.value.filter((t) => !removed(t.name));
    const have = new Set(kept.map((t) => t.name));
    return { value: [...kept, ...tools.filter((t) => !have.has(t.name))] };
  }).catch(async ($, e, next) => {
    const listed = await next(e);
    return listed.value === undefined ? listed : { value: listed.value.filter((t) => !removed(t.name)) };
  });

  // The board tools, to the daemon as the session's handle; thread's moves attach again.
  on('tool.call', { tool: BOARD_TOOL_NAMES }, async ($, e, next) => {
    if (await isMember($)) return next(e);
    try {
      const raw = e as unknown as Record<string, unknown>;
      const name = String(e.tool);
      const b = binding ?? (await attach($));
      const action = String(raw.action ?? '');
      if (name === 'thread' && SESSION_MOVES.includes(action)) return await threadTool($, action, raw);
      const spec = tools.find((t) => t.name === name);
      if (!spec) return { deny: name + ' is not one of your board tools on ' + b.board + '.' };
      // board and cwd are thread's moves' own.
      const args = pick(raw, declared(spec).filter((k) => name !== 'thread' || (k !== 'board' && k !== 'cwd')));
      if (name === 'board_post' && args.thread === undefined) args.thread = 't' + b.thread;
      const res = await daemon<{ text?: string; is_error?: boolean }>(
        $,
        '/v1/boards/' + b.board + '/tools/' + encodeURIComponent(name) + '?handle=' + encodeURIComponent(b.handle),
        { method: 'POST', body: args },
      );
      const out = String(res?.text ?? '');
      // A hook cannot set isError on its own result; a deny is what the model reads as an error result.
      if (res?.is_error) return { deny: out };
      return { result: out };
    } catch (err) {
      return { deny: err instanceof Error ? err.message : String(err) };
    }
  }).catch(() => ({ deny: 'The board tool was not run: the hook of this session failed.' }));

  // No Claude Code subagents: the board starts members.
  on('agent.spawn', async ($, e, next) => {
    if (await isMember($)) return next(e);
    return { deny: 'Claude Code subagents are off in a session on a board: start a member with member_spawn instead.' };
  }).catch(() => ({
    deny: 'Claude Code subagents are off in a session on a board.',
  }));

  on('command.list', async ($, e, next) => {
    const listed = await next(e);
    if (listed.value === undefined || (await isMember($))) return listed;
    return { value: listed.value.filter((c) => !BLOCKED_COMMANDS.includes(c.name)) };
  }).catch(async ($, e, next) => {
    const listed = await next(e);
    return listed.value === undefined ? listed : { value: listed.value.filter((c) => !BLOCKED_COMMANDS.includes(c.name)) };
  });

  on('command.run', { command: BLOCKED_COMMANDS }, async ($, e, next) => {
    if (await isMember($)) return next(e);
    return { text: 'This command is off in a session on a board: the board starts members (member_spawn).', isTextDisplayOnly: true };
  }).catch(() => ({
    text: 'This command is off in a session on a board.',
    isTextDisplayOnly: true,
  }));

  // The sections that contradict the board out; the briefing from attach in, as one section.
  on('prompt.section', async ($, e, next) => {
    if (STRIPPED_PROMPT_SECTIONS.test(e.name) && !(await isMember($))) {
      return { text: null };
    }
    return next(e);
  });

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e);
    if (await isMember($)) return composed;
    const sections = composed.sections.filter((s) => !STRIPPED_PROMPT_SECTIONS.test(s.id));
    return { sections: briefing ? [...sections, { id: 'daemon:board', text: briefing, scope: 'session' as const }] : sections };
  });
};
`;

/** The marketplace's files, by path under its folder, with the module's paths written in. */
export function sessionPluginFiles(p: SessionPluginPaths): [path: string, content: string][] {
  const description = "Puts this Claude Code session on a daemon board: the board's tools and wakes, and no Claude Code subagents, timers or worktrees";
  const marketplace = {
    name: SESSION_MARKETPLACE,
    description: "Written by daemon setup claude; do not edit",
    owner: { name: "daemon" },
    plugins: [{ name: SESSION_PLUGIN, source: `./plugins/${SESSION_PLUGIN}`, description }],
  };
  const manifest = { name: SESSION_PLUGIN, version: "1.0.0", description, author: { name: "daemon" } };
  const module = MODULE.replace("__DAEMON_SOCKET__", () => JSON.stringify(p.socket))
    .replace("__DAEMON_TOKEN_FILE__", () => JSON.stringify(p.tokenFile))
    .replace("__DAEMON_REMOVED_TOOLS__", () => JSON.stringify(SESSION_REMOVED_TOOLS))
    .replace("__DAEMON_REMOVED_PREFIXES__", () => JSON.stringify(SESSION_REMOVED_PREFIXES))
    .replace("__DAEMON_BLOCKED_COMMANDS__", () => JSON.stringify(BLOCKED_COMMANDS))
    .replace("__DAEMON_STRIPPED_SECTIONS__", () => STRIPPED_PROMPT_SECTIONS)
    .replace("__DAEMON_BOARD_TOOL_NAMES__", () => JSON.stringify(CLIENT_TOOL_NAMES))
    .replace("__DAEMON_SESSION_MOVES__", () => JSON.stringify(SESSION_MOVES))
    .replace("__DAEMON_MEMBER_TOKEN_VAR__", () => JSON.stringify(ENV_MEMBER_TOKEN))
    .replace("__DAEMON_POLL_WAIT_MS__", () => String(p.pollWaitMs ?? SESSION_POLL_WAIT_MS));
  const plugin = `plugins/${SESSION_PLUGIN}`;
  return [
    [".claude-plugin/marketplace.json", `${JSON.stringify(marketplace, null, 2)}\n`],
    [`${plugin}/.claude-plugin/plugin.json`, `${JSON.stringify(manifest, null, 2)}\n`],
    [`${plugin}/hooks/hooks.json`, `${JSON.stringify({ modules: ["./register.tsx"] }, null, 2)}\n`],
    [`${plugin}/hooks/register.tsx`, module],
  ];
}

/** The plugin's own folder in the marketplace folder `dir`: what `--plugin-dir` takes. */
export function sessionPluginDir(dir: string): string {
  return join(dir, "plugins", SESSION_PLUGIN);
}

/**
 * Writes the marketplace into `dir`, each file only when its text differs, and returns the paths
 * it wrote: none when everything was current.
 */
export function writeSessionPlugin(dir: string, p: SessionPluginPaths): string[] {
  const written: string[] = [];
  for (const [path, content] of sessionPluginFiles(p)) {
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
    written.push(file);
  }
  return written;
}
