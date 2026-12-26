import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudeAllowedTools, ConfigError, loadConfig, resolveModel, type Config, claudeDeniedTools, claudeRoleSwitch } from "./config.js";
import { statePaths, type StatePaths } from "./paths.js";

let dirs: string[] = [];
let paths: StatePaths;

beforeEach(async () => {
  const home = await mkdtemp(join(tmpdir(), "daemon-config-"));
  dirs.push(home);
  paths = statePaths(home);
});

afterEach(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  dirs = [];
});

async function writeConfig(text: string): Promise<void> {
  await mkdir(join(paths.home, ".daemon"), { recursive: true });
  await writeFile(paths.configFile, text, "utf8");
}

describe("loadConfig", () => {
  it("returns an empty config when the file is missing, without error", () => {
    const config = loadConfig(paths);
    expect(config.defaultModel).toBeUndefined();
    expect(config.providers.size).toBe(0);
    expect("defaultModel" in config).toBe(false);
  });

  it("reads default_model and providers with url and api_key", async () => {
    await writeConfig(`
default_model = "fake/scripted"

[providers.fake]
url = "http://127.0.0.1:4321/v1/chat/completions"
api_key = "sk-test"

[providers.gw]
url = "https://gw.example/v1/chat/completions"
`);
    const config = loadConfig(paths);
    expect(config.defaultModel).toBe("fake/scripted");
    expect(config.providers.get("fake")).toEqual({
      id: "fake",
      url: "http://127.0.0.1:4321/v1/chat/completions",
      apiKey: "sk-test",
    });
    const gw = config.providers.get("gw");
    expect(gw).toEqual({ id: "gw", url: "https://gw.example/v1/chat/completions" });
    expect(gw && "apiKey" in gw).toBe(false);
  });

  it("reads a provider's prompt_cache, and leaves it unset when absent", async () => {
    await writeConfig(`
[providers.on]
url = "http://x/v1"
prompt_cache = true
[providers.off]
url = "http://x/v1"
prompt_cache = false
[providers.unset]
url = "http://x/v1"
`);
    const config = loadConfig(paths);
    expect(config.providers.get("on")?.promptCache).toBe(true);
    expect(config.providers.get("off")?.promptCache).toBe(false);
    expect(config.providers.get("unset")).toEqual({ id: "unset", url: "http://x/v1" });
  });

  it("reads [limits], [notify] and [projects], and leaves them unset when absent", async () => {
    await writeConfig(`
[limits]
max_runs = 4
board_budget_usd = 12.5
[notify]
desktop = false
command = '  curl -s --data-raw "$DAEMON_NOTICE_SUMMARY" https://example.test/topic '
[projects."~/work/app"]
worktree_setup = "ln -s x y"
`);
    const config = loadConfig(paths);
    expect(config.limits).toEqual({ maxRuns: 4, boardBudgetMicros: 12_500_000 });
    expect(config.notifyDesktop).toBe(false);
    expect(config.notifyCommand).toBe('curl -s --data-raw "$DAEMON_NOTICE_SUMMARY" https://example.test/topic');
    expect(config.projects?.get("~/work/app")).toEqual({ worktreeSetup: "ln -s x y" });
    await writeConfig("");
    const empty = loadConfig(paths);
    expect([empty.limits, empty.notifyDesktop, empty.notifyCommand, empty.projects]).toEqual([undefined, undefined, undefined, undefined]);
    await writeConfig('[notify]\ncommand = "  "\n');
    expect(() => loadConfig(paths)).toThrow();
  });

  it("reads [power] keep_awake, leaves it unset when absent, and refuses one that is not true or false", async () => {
    await writeConfig("[power]\nkeep_awake = true\n");
    expect(loadConfig(paths).keepAwake).toBe(true);
    await writeConfig("[power]\nkeep_awake = false\n");
    expect(loadConfig(paths).keepAwake).toBe(false);
    await writeConfig("[power]\n");
    expect(loadConfig(paths).keepAwake).toBeUndefined();
    await writeConfig(`[power]\nkeep_awake = "yes"\n`);
    expect(() => loadConfig(paths)).toThrow(/power\.keep_awake is not valid/);
  });

  it.each(["max_runs = 0", "max_runs = 1.5", "board_budget_usd = 0", 'board_budget_usd = "10"'])("refuses the limit %s", async (line) => {
    await writeConfig(`[limits]\n${line}\n`);
    expect(() => loadConfig(paths)).toThrow(/limits\..* is not valid/);
  });

  it("reads [server] http, and leaves it unset when absent", async () => {
    await writeConfig(`
[server]
http = "127.0.0.1:7700"
`);
    expect(loadConfig(paths).serverHttp).toBe("127.0.0.1:7700");
    await writeConfig(`default_model = "x/y"`);
    expect(loadConfig(paths).serverHttp).toBeUndefined();
  });

  it("reads [drivers.claude], and refuses an unknown permission mode", async () => {
    await writeConfig(`
[drivers.claude]
command = "/opt/claude"
permission_mode = "bypassPermissions"
allowed_tools = ["Bash"]
`);
    expect(loadConfig(paths).claude).toEqual({ command: "/opt/claude", permissionMode: "bypassPermissions", allowedTools: ["Bash"] });
    // A configured list is added to, never cut: the board tools and curl always stay.
    expect(claudeAllowedTools({ allowedTools: ["Bash", "Bash(curl:*)"] })).toEqual(["Bash", "Bash(curl:*)"]);
    expect(claudeAllowedTools({})).toEqual(expect.arrayContaining(["Read", "Bash(curl:*)"]));
    await writeConfig(`
[drivers.claude]
permission_mode = "yolo"
`);
    expect(() => loadConfig(paths)).toThrow(/drivers.claude.permission_mode is not valid/);
  });

  it("reads the worker models: [drivers.claude] worker_model and default_worker_model", async () => {
    await writeConfig(`
default_worker_model = "x/small"

[drivers.claude]
worker_model = "haiku"
`);
    expect(loadConfig(paths).claude).toEqual({ workerModel: "haiku" });
    expect(loadConfig(paths).defaultWorkerModel).toBe("x/small");
    await writeConfig(`default_model = "x/y"`);
    expect(loadConfig(paths).defaultWorkerModel).toBeUndefined();
  });

  it("denies a Claude Code member the daemon's own files, by path and by a command that names them", () => {
    const rules = claudeDeniedTools({ home: "/home/u", stateDir: "/home/u/.local/state/daemon-harness" });
    expect(rules).toContain("Read(//home/u/.daemon/**)");
    expect(rules).toContain("Edit(//home/u/.daemon/**)");
    expect(rules).toContain("Read(//home/u/.local/state/daemon-harness/token)");
    expect(rules).toContain("Edit(//home/u/.local/state/daemon-harness/daemon.db*)");
    expect(rules).toContain("Bash(*/home/u/.daemon/*)");
    expect(rules).toContain("Bash(*/home/u/.local/state/daemon-harness/token*)");
    // A backup is a whole copy of the database.
    expect(rules).toContain("Read(//home/u/.local/state/daemon-harness/backups/**)");
    expect(rules).toContain("Edit(//home/u/.local/state/daemon-harness/backups/**)");
    expect(rules).toContain("Bash(*/home/u/.local/state/daemon-harness/backups*)");
    // Worktrees and the board command live in the state folder too: nothing denies the folder itself.
    expect(rules.some((r) => /daemon-harness\/(\*\*|worktrees|bin)/.test(r))).toBe(false);
  });

  it("refuses a command on the daemon's real config folder, and allows one on a .daemon folder elsewhere", () => {
    const rules = claudeDeniedTools({ home: "/home/u", stateDir: "/home/u/.local/state/daemon-harness" });
    // Claude Code matches a Bash rule against the command's text, `*` standing for any characters
    // (checked against the installed Claude Code with these same commands).
    const denied = (command: string): boolean =>
      rules
        .filter((r) => r.startsWith("Bash("))
        .some((r) => new RegExp(`^${r.slice(5, -1).split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[\\s\\S]*")}$`).test(command));
    for (const refused of [
      "cat /home/u/.daemon/config.toml",
      "ls /home/u/.daemon",
      "ls -la /home/u/.daemon | head",
      "cat ~/.daemon/config.toml",
      'grep key "$HOME/.daemon/config.toml"',
      "sqlite3 /home/u/.local/state/daemon-harness/daemon.db .dump",
      "cat /home/u/.local/state/daemon-harness/token",
      "sqlite3 /home/u/.local/state/daemon-harness/backups/daemon-20261225-101500.db .dump",
      "ls /home/u/.local/state/daemon-harness/backups",
    ]) {
      expect(denied(refused), refused).toBe(true);
    }
    for (const allowed of [
      "cat /tmp/scratch/home/.daemon/config.toml", // a scratch daemon's home, as the baseline and the tests use
      "ls /tmp/x/.daemon",
      "cat /home/u/.daemonrc",
      "cat /srv/other/daemon-harness/token", // another folder that only shares the state folder's name
      "git -C /home/u/.local/state/daemon-harness/worktrees/b1/w1 status",
      "daemon-board board_read",
    ]) {
      expect(denied(allowed), allowed).toBe(false);
    }
  });

  it("reads lead_model, effort, worker_effort and the per-role deny switch, and refuses an unknown effort", async () => {
    await writeConfig(`
[drivers.claude]
lead_model = "opus"
effort = "high"
worker_effort = "low"

[drivers.claude.deny_daemon_files]
lead = false
`);
    expect(loadConfig(paths).claude).toEqual({ leadModel: "opus", effort: "high", workerEffort: "low", denyDaemonFiles: { lead: false } });
    await writeConfig(`
[drivers.claude]
effort = "minimal"
`);
    expect(() => loadConfig(paths)).toThrow(/drivers.claude.effort is not valid/);
  });

  it("reads resume_after_limit, unset when the file does not name it", async () => {
    await writeConfig("[drivers.claude]\nresume_after_limit = false\n");
    expect(loadConfig(paths).claude).toEqual({ resumeAfterLimit: false });
    await writeConfig("[drivers.claude]\n");
    expect(loadConfig(paths).claude).toEqual({});
  });

  it("reads cache_ttl as 5m or 1h and refuses anything else", async () => {
    // One value is for a lead and a worker alike.
    await writeConfig('[drivers.claude]\ncache_ttl = "5m"\n');
    expect(loadConfig(paths).claude).toEqual({ cacheTtl: { lead: "5m", worker: "5m" } });
    await writeConfig('[drivers.claude]\ncache_ttl = "10m"\n');
    expect(() => loadConfig(paths)).toThrow(/cache_ttl/);
    // A table sets each role; a role it leaves out stays Claude Code's own choice.
    await writeConfig('[drivers.claude.cache_ttl]\nlead = "1h"\nworker = "5m"\n');
    expect(loadConfig(paths).claude).toEqual({ cacheTtl: { lead: "1h", worker: "5m" } });
    await writeConfig('[drivers.claude.cache_ttl]\nworker = "5m"\n');
    expect(loadConfig(paths).claude).toEqual({ cacheTtl: { worker: "5m" } });
    await writeConfig('[drivers.claude.cache_ttl]\nworker = "2h"\n');
    expect(() => loadConfig(paths)).toThrow(/cache_ttl/);
    await writeConfig('[drivers.claude.cache_ttl]\nworkers = "5m"\n');
    expect(() => loadConfig(paths)).toThrow(/cache_ttl/);
  });

  it("reads the per-role session switches and code_mode; both roles are strict and lean unless set", async () => {
    await writeConfig(`
[drivers.claude]
code_mode = false

[drivers.claude.strict_tools]
lead = true

[drivers.claude.lean_session]
worker = false
`);
    const c = loadConfig(paths).claude!;
    expect(c).toEqual({ codeMode: false, strictTools: { lead: true }, leanSession: { worker: false } });
    expect([claudeRoleSwitch(c.strictTools, "lead"), claudeRoleSwitch(c.strictTools, "worker")]).toEqual([true, true]);
    expect([claudeRoleSwitch(c.leanSession, "lead"), claudeRoleSwitch(c.leanSession, "worker")]).toEqual([true, false]);
    expect([claudeRoleSwitch(undefined, "lead"), claudeRoleSwitch(undefined, "worker")]).toEqual([true, true]);
  });

  it("loads an old config that still names the MCP tools, or a key that is gone", async () => {
    await writeConfig(`
[drivers.claude]
mcp_server = "daemon-mcp"
allowed_tools = ["Read", "mcp__daemon", "Bash(daemon-board:*)"]
`);
    const c = loadConfig(paths).claude!;
    expect(c).toEqual({ allowedTools: ["Read", "mcp__daemon", "Bash(daemon-board:*)"] }); // the unknown key is dropped
    expect(claudeAllowedTools(c)).toEqual(["Read", "mcp__daemon", "Bash(daemon-board:*)", "Bash(curl:*)"]); // old names allow nothing that exists
  });

  it("reads default_driver, and refuses an unknown one", async () => {
    await writeConfig(`default_driver = "claude"`);
    expect(loadConfig(paths).defaultDriver).toBe("claude");
    await writeConfig(`default_model = "x/y"`);
    expect(loadConfig(paths).defaultDriver).toBeUndefined();
    await writeConfig(`default_driver = "gpt"`);
    expect(() => loadConfig(paths)).toThrow(/default_driver is not valid/);
  });

  it("reads [desktop], off unless enabled", async () => {
    await writeConfig(`default_model = "x/y"`);
    expect(loadConfig(paths).desktop).toBeUndefined();
    await writeConfig(`[desktop]\ndisplay = ":1"`);
    expect(loadConfig(paths).desktop).toEqual({ enabled: false, display: ":1" });
    await writeConfig(`[desktop]\nenabled = true`);
    expect(loadConfig(paths).desktop).toEqual({ enabled: true });
    await writeConfig(`[desktop]\nenabled = "yes"`);
    expect(() => loadConfig(paths)).toThrow(/desktop.enabled is not valid/);
  });

  it("returns an empty config for an empty file", async () => {
    await writeConfig("");
    const config = loadConfig(paths);
    expect(config.defaultModel).toBeUndefined();
    expect(config.providers.size).toBe(0);
  });

  it("ignores unknown keys at every level", async () => {
    await writeConfig(`
default_model = "p/m"
mystery = 1

[providers.p]
url = "http://x/v1"
timeout = 30

[other]
anything = true
`);
    const config = loadConfig(paths);
    expect(config.defaultModel).toBe("p/m");
    expect(config.providers.get("p")).toEqual({ id: "p", url: "http://x/v1" });
  });

  it("throws ConfigError naming the file for a file that does not parse", async () => {
    await writeConfig(`default_model = "unterminated\n`);
    let caught: unknown;
    try {
      loadConfig(paths);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as Error).message).toContain(paths.configFile);
  });

  it("throws ConfigError naming the file for a provider without a url", async () => {
    await writeConfig(`[providers.fake]\napi_key = "sk-x"\n`);
    expect(() => loadConfig(paths)).toThrow(ConfigError);
    expect(() => loadConfig(paths)).toThrow(paths.configFile);
  });

  it("throws ConfigError for an empty url", async () => {
    await writeConfig(`[providers.fake]\nurl = ""\n`);
    expect(() => loadConfig(paths)).toThrow(ConfigError);
  });

  it("throws ConfigError for a wrongly typed value", async () => {
    await writeConfig(`default_model = 3\n`);
    expect(() => loadConfig(paths)).toThrow(ConfigError);
    expect(() => loadConfig(paths)).toThrow(paths.configFile);
  });

  it("never puts an api_key value into a ConfigError for a missing url", async () => {
    const secret = "sk-SECRET-MISSING-URL-7731";
    await writeConfig(`[providers.fake]\napi_key = "${secret}"\n`);
    let message = "";
    try {
      loadConfig(paths);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain(paths.configFile);
    expect(message).not.toContain(secret);
  });

  it("never puts an api_key value into a ConfigError for a file that does not parse", async () => {
    const secret = "sk-SECRET-PARSE-4412";
    // The api_key line is the broken one, so the parser's source excerpt would contain the key.
    await writeConfig(`[providers.fake]\nurl = "http://x/v1"\napi_key = "${secret}" oops\n`);
    let message = "";
    try {
      loadConfig(paths);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain(paths.configFile);
    expect(message).not.toContain(secret);
  });

  it("never puts an api_key value into a ConfigError for a wrongly typed url", async () => {
    const secret = "sk-SECRET-TYPE-9090";
    await writeConfig(`[providers.fake]\nurl = 42\napi_key = "${secret}"\n`);
    let message = "";
    try {
      loadConfig(paths);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).not.toContain(secret);
  });
});

describe("resolveModel", () => {
  const provider = { id: "gw", url: "http://gw/v1" };
  const config: Config = {
    defaultModel: "gw/default-up",
    providers: new Map([["gw", provider]]),
  };

  it("uses the explicit id", () => {
    expect(resolveModel(config, "gw/other")).toEqual({
      id: "gw/other",
      provider,
      upstream: "other",
    });
  });

  it("falls back to config.defaultModel when no id is given", () => {
    expect(resolveModel(config)).toEqual({
      id: "gw/default-up",
      provider,
      upstream: "default-up",
    });
  });

  it("returns null when there is neither an id nor a defaultModel", () => {
    expect(resolveModel({ providers: new Map([["gw", provider]]) })).toBeNull();
  });

  it("splits at the first slash, keeping later slashes in the upstream", () => {
    expect(resolveModel(config, "gw/org/model")).toEqual({
      id: "gw/org/model",
      provider,
      upstream: "org/model",
    });
  });

  it("returns null for an unknown provider", () => {
    expect(resolveModel(config, "nope/model")).toBeNull();
  });

  it("returns null for an id without a slash", () => {
    expect(resolveModel(config, "gw")).toBeNull();
  });

  it("returns null for an empty provider", () => {
    expect(resolveModel(config, "/model")).toBeNull();
  });

  it("returns null for an empty upstream", () => {
    expect(resolveModel(config, "gw/")).toBeNull();
  });

  it("returns null when the default model is invalid", () => {
    const bad: Config = { defaultModel: "gw", providers: new Map([["gw", provider]]) };
    expect(resolveModel(bad)).toBeNull();
  });

  it("resolves through a config loaded from disk", async () => {
    await writeConfig(`default_model = "fake/scripted"\n[providers.fake]\nurl = "http://f/v1"\n`);
    const loaded = loadConfig(paths);
    expect(resolveModel(loaded)?.upstream).toBe("scripted");
    expect(resolveModel(loaded, "fake/a/b")?.upstream).toBe("a/b");
  });
});
