/** The member plugin's files, the environment filter and the tool briefing. */
import { mkdtemp, readFile, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BASH_ARGUMENTS } from "../../agent/tools/shell.js";
import { FOREGROUND_WAIT_MS } from "../../jobs/jobs.js";
import { CLAUDE_SHELL_TOOLS } from "../member.js";
import {
  BLOCKED_COMMANDS,
  claudeBriefing,
  isInheritedSessionVar,
  KEPT_TOOLS,
  memberBaseEnv,
  MEMBER_FETCH_LIMIT_MS,
  memberPluginFiles,
  REFUSED_SHELL_TOOLS,
  REMOVED_TOOLS,
  writeMemberPlugin,
  type PluginTool,
} from "./claude-plugin.js";

const POST: PluginTool = {
  name: "board_post",
  description: "Post in a thread. It wakes exactly the handles in wake.",
  parameters: { type: "object", properties: { thread: { type: "string" }, body: { type: "string" }, wake: { type: "array" }, kind: { type: "string" } }, required: ["thread", "body", "wake"] },
};
const SPAWN: PluginTool = { name: "member_spawn", description: "Start a worker and brief it. Returns its handle.", parameters: { type: "object", properties: { brief: { type: "string" }, model: { type: "string", enum: ["haiku"] } }, required: ["brief"] } };

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "member-plugin-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("the member plugin", () => {
  it("is a plugin whose hooks file names one module, with the member's tools written in", () => {
    const files = new Map(memberPluginFiles([POST, SPAWN]));
    expect([...files.keys()]).toEqual([".claude-plugin/plugin.json", "hooks/hooks.json", "hooks/register.tsx"]);
    expect(JSON.parse(files.get(".claude-plugin/plugin.json")!)).toMatchObject({ name: "daemon-member" });
    expect(JSON.parse(files.get("hooks/hooks.json")!)).toEqual({ modules: ["./register.tsx"] });
    const module = files.get("hooks/register.tsx")!;
    expect(module).not.toMatch(/__DAEMON_[A-Z_]+__/); // every placeholder filled
    const baked = JSON.parse(/^const BOARD_TOOLS: ToolInfo\[\] = (.*);$/m.exec(module)![1]!) as { name: string; inputSchema: unknown }[];
    expect(baked).toEqual([
      { name: "board_post", description: POST.description, inputSchema: POST.parameters },
      { name: "member_spawn", description: SPAWN.description, inputSchema: SPAWN.parameters },
    ]);
    expect(JSON.parse(/^const KEPT_TOOLS = new Set<string>\((.*)\);$/m.exec(module)![1]!)).toEqual(KEPT_TOOLS);
    expect(JSON.parse(/^const REMOVED_TOOLS = new Set<string>\((.*)\);$/m.exec(module)![1]!)).toEqual(REMOVED_TOOLS);
    expect(JSON.parse(/^const BLOCKED_COMMANDS: string\[\] = (.*);$/m.exec(module)![1]!)).toEqual(BLOCKED_COMMANDS);
  });

  it("keeps the short tool list, and removes the team tools from every member", () => {
    // No GetTask: the installed Claude Code has no such tool, and a job is waited for with job_wait.
    expect(KEPT_TOOLS).toEqual(["Read", "Edit", "Write", "NotebookEdit", "Glob", "Grep", "LSP", "WebFetch", "WebSearch", "Skill", "REPL", "Bash", "TaskStop"]);
    for (const t of ["Agent", "SendMessage", "Workflow", "Monitor", "ScheduleWakeup", "CronCreate", "CronDelete", "CronList", "EnterWorktree", "ExitWorktree", "SetGoal", "RemoteTrigger"]) {
      expect(REMOVED_TOOLS, t).toContain(t);
      expect(KEPT_TOOLS, t).not.toContain(t);
    }
  });

  it("gates every hook so that a failure closes it", () => {
    const module = new Map(memberPluginFiles([POST])).get("hooks/register.tsx")!;
    // A failed tool list leaves only the board tools; a failed call, spawn or command is refused.
    expect(module).toContain(".catch(() => ({ value: BOARD_TOOLS }))");
    expect(module).toContain(".catch(() => ({ deny: 'the board tool handler failed' }))");
    expect(module).toMatch(/on\('agent\.spawn', \(\) => \(\{\s*deny: /);
    expect(module).toMatch(/\.catch\(\(\) => \(\{\s*deny: 'Claude Code subagents are off for board members\.',\s*\}\)\)/);
    expect(module).toMatch(/on\('command\.run', \{ command: BLOCKED_COMMANDS \}/);
    expect(module).not.toContain("command.list"); // never asked of a plugin under --print
    // The files line is built from the tools the session really has: no Grep or Glob, so rg and find.
    expect(module).toContain("(await $.tool.list()).map((t) => t.name)");
    expect(module).toContain("This session has no Grep or Glob tool: search file contents with rg (grep -rn where rg is missing) and file names with find, through Bash.");
    // A board tool call forwards only the declared arguments, to the member socket, with the token.
    expect(module).toContain("body: pick(raw, declared(spec))");
    expect(module).toContain("headers['X-Daemon-Member-Token'] = env.token");
    expect(module).toContain("socketPath: env.socket");
  });

  it("1. answers every Bash call from the daemon and never passes one on: no path is left to Claude Code's own shell", () => {
    const module = new Map(memberPluginFiles([POST])).get("hooks/register.tsx")!;
    // The hook on Bash takes no `next`, so it cannot hand a call to Claude Code's own shell; it
    // sends the command to the shell route with the arguments the daemon reads, and no others.
    const hook = /on\('tool\.run', \{ tool: 'Bash' \}, async \(\$, e\) => \{([\s\S]*?)\n  \}\)\.catch\(\(\) => \(\{ deny: 'The command was not run: the shell hook of this session failed\.' \}\)\);/.exec(module);
    expect(hook).not.toBeNull();
    expect(hook![1]).not.toMatch(/\bnext\b/);
    expect(hook![1]).toContain("memberFetch<{ text?: string; is_error?: boolean }>($, env, '/v1/shell', {");
    expect(hook![1]).toContain("body: pick(raw, BASH_ARGUMENTS)");
    expect(JSON.parse(/^const BASH_ARGUMENTS: string\[\] = (.*);$/m.exec(module)![1]!)).toEqual(BASH_ARGUMENTS);
    // 2. A result is an object in Bash's own output shape; anything but exit 0 is a deny, which the model reads as an error.
    expect(hook![1]).toContain("if (res?.is_error) return { deny: text };");
    expect(hook![1]).toContain("return { result: { stdout: text, stderr: '', interrupted: false, isImage: false } as never };");
    // A daemon that cannot be asked refuses the call; it is never run another way.
    expect(hook![1]).toMatch(/catch \(err\) \{[\s\S]*deny:\s*'The daemon did not answer this command/);
    // The other tools that would start a process of Claude Code's own are refused, and Bash is the one shell tool.
    expect(JSON.parse(/\(([^()]*) as string\[\]\)\.join/.exec(module)![1]!)).toEqual(REFUSED_SHELL_TOOLS);
    expect(module).toMatch(/on\('tool\.call', \{ tool: REFUSED_SHELL_TOOLS \}, \(\) => \(\{\s*deny: /);
    expect(module.match(/on\('tool\.run'/g)).toHaveLength(1);
  });

  it("5. answers TaskStop with a job id from the daemon, in the shape TaskStop's own result has, and passes no other id on", () => {
    const module = new Map(memberPluginFiles([POST])).get("hooks/register.tsx")!;
    const hook = /on\('tool\.call', \{ tool: 'TaskStop' \}, async \(\$, e\) => \{([\s\S]*?)\n  \}\)\.catch\(\(\) => \(\{ deny: 'The job was not stopped: the stop hook of this session failed\.' \}\)\);/.exec(module);
    expect(hook).not.toBeNull();
    expect(hook![1]).not.toMatch(/\bnext\b/);
    expect(hook![1]).toContain("'/v1/tools/job_stop', { method: 'POST', body: { job: id } }");
    expect(hook![1]).toContain("return { result: { message: text, task_id: id.startsWith('j') ? id : 'j' + id, task_type: 'local_bash' } as never };");
    expect(hook![1]).toContain("is not a job id.");
    // No result and no text of the plugin names a task tool this session has not, or a task id of Claude Code's own.
    expect(module).not.toMatch(/GetTask|TaskOutput|backgroundTaskId|shell_id: /);
  });

  it("gives every request to the daemon a time limit of its own: the foreground wait and 10 s more", () => {
    const module = new Map(memberPluginFiles([POST])).get("hooks/register.tsx")!;
    expect(MEMBER_FETCH_LIMIT_MS).toBe(FOREGROUND_WAIT_MS + 10_000);
    expect(MEMBER_FETCH_LIMIT_MS).toBe(35_000);
    expect(module).toContain(`const FETCH_LIMIT_MS: number = ${MEMBER_FETCH_LIMIT_MS};`);
    expect(module).toContain("timeoutMs: FETCH_LIMIT_MS,");
    expect(module.match(/\$\.http\.fetch\(/g)).toHaveLength(1); // the one place a request is made
  });

  it("writes the same bytes once: a member whose tools did not change keeps its files", async () => {
    writeMemberPlugin(dir, [POST]);
    const file = join(dir, "hooks", "register.tsx");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const old = new Date(Date.now() - 60_000);
    await utimes(file, old, old);
    writeMemberPlugin(dir, [POST]);
    expect((await stat(file)).mtimeMs).toBe(old.getTime());
    writeMemberPlugin(dir, [POST, SPAWN]); // its tools changed: rewritten
    expect((await stat(file)).mtimeMs).toBeGreaterThan(old.getTime());
    expect(await readFile(file, "utf8")).toContain('"member_spawn"');
  });
});

describe("a member's environment", () => {
  it("drops session markers and tokens of whatever started the daemon, and keeps the user's own", () => {
    for (const name of ["ELECTRON_RUN_AS_NODE", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_AGENT_SDK_VERSION", "DAEMON_TOKEN", "DAEMON_MEMBER_TOKEN", "TAURI_ENV_TARGET_TRIPLE", "npm_config_user_agent", "INIT_CWD"]) {
      expect(isInheritedSessionVar(name), name).toBe(true);
    }
    for (const name of ["HOME", "PATH", "ANTHROPIC_API_KEY", "DISPLAY", "LANG", "SSH_AUTH_SOCK", "CLAUDE_CONFIG_DIR"]) {
      expect(isInheritedSessionVar(name), name).toBe(false);
    }
    expect(memberBaseEnv({ HOME: "/h", CLAUDECODE: "1", npm_lifecycle_event: "test", EMPTY: undefined })).toEqual({ HOME: "/h" });
  });
});

describe("the tool briefing", () => {
  it("lists each board tool with its arguments from the schema, optional ones marked", () => {
    const text = claudeBriefing([POST, SPAWN], { codeMode: true, checked: false, shell: CLAUDE_SHELL_TOOLS });
    // Code Mode: the model reads no description and no schema, so the whole of both is here.
    expect(text).toContain("- board_post {thread, body, wake, kind?}: Post in a thread. It wakes exactly the handles in wake.");
    expect(text).toContain("- member_spawn {brief, model?}: Start a worker and brief it. Returns its handle.\n    model: one of haiku");
    expect(text).toMatch(/Code Mode: call every tool, the board tools included, from inside a REPL script/);
    expect(text).toMatch(/run without asking anyone/);
    expect(text).toContain('Each tool takes one object of named arguments, never positional ones: await board_post({thread: "general", body: "...", wake: ["lead"]}).');
    const direct = claudeBriefing([POST], { codeMode: false, checked: true, shell: CLAUDE_SHELL_TOOLS });
    expect(direct).toContain("Call them directly");
    expect(direct).toContain("- board_post {thread, body, wake, kind?}: Post in a thread. It wakes exactly the handles in wake.");
    expect(direct).not.toContain("member_spawn {");
    expect(direct).toMatch(/one simple command per call/);
    expect(direct).not.toMatch(/Desktop tools/);
    expect(claudeBriefing([POST, { name: "desktop_click", description: "Click.", parameters: { type: "object", properties: { x: {}, y: {}, button: {} }, required: ["x", "y"] } }], { codeMode: true, checked: false, shell: CLAUDE_SHELL_TOOLS })).toContain(
      "Desktop tools: desktop_click {x, y, button?}.",
    );
  });
});
