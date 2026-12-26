import { readFileSync } from "node:fs";
import { parse, TomlError } from "smol-toml";
import { z } from "zod";
import type { StatePaths } from "./paths.js";

export interface ProviderConfig {
  id: string;
  url: string;
  apiKey?: string;
  /** One of this provider's own models, used for the rest of a run when a call fails for good. */
  fallbackModel?: string;
  /** Caps the context window of every model of this provider, in tokens. */
  context?: number;
  /** Caps the output of every model of this provider, in tokens (sent as max_tokens). */
  maxOutput?: number;
  /**
   * Whether a request asks the provider to cache its prompt (`cache_control`). Unset: only where it
   * is known to be needed and taken, which is an Anthropic model through OpenRouter.
   */
  promptCache?: boolean;
}

export interface Config {
  defaultModel?: string;
  /** Any provider's model (`<provider>/<model>`), used when the model's provider names no fallback. */
  fallbackModel?: string;
  /** The effort a model starts at, by full model id. */
  modelEffort?: Map<string, string>;
  /** Extra tier patterns; they extend and override BUILTIN_TIERS. */
  tiers?: Map<string, number>;
  providers: Map<string, ProviderConfig>;
  /** `[server] http`: "host:port" for the HTTP/WebSocket door; unset: the socket only. */
  serverHttp?: string;
  /** `[drivers.claude]`: how Claude Code members are run. */
  claude?: ClaudeDriverConfig;
  /** `default_driver`: what runs a member when none is named ("daemon" when unset). */
  defaultDriver?: "daemon" | "claude";
  /** `default_worker_model`: a daemon-driver worker's model when none is named; unset: `default_model`. */
  defaultWorkerModel?: string;
  /** `[desktop]`: whether members given the desktop may use this computer's screen. */
  desktop?: DesktopConfig;
  /** `[limits]`: what new runs are held back by. */
  limits?: LimitsConfig;
  /** `[notify] desktop`: whether the daemon tells the human on the desktop. Default on. */
  notifyDesktop?: boolean;
  /** `[notify] command`: a shell command the daemon runs with each notice. Unset: none. */
  notifyCommand?: string;
  /** `[power] keep_awake`: whether the daemon keeps the computer from sleeping while members work. Default off. */
  keepAwake?: boolean;
  /** `[projects."<folder>"]`, by the repository's folder as written, `~/` included. */
  projects?: Map<string, ProjectConfig>;
}

export interface LimitsConfig {
  /** `max_runs`: the most members in a run at once, over every board. Unset: no cap. */
  maxRuns?: number;
  /** `board_budget_usd`, in micro-dollars: the budget of a board that was given none of its own. Unset: none. */
  boardBudgetMicros?: number;
}

export interface ProjectConfig {
  /** `worktree_setup`: a shell command run in each new worktree of this repository, before its member starts. */
  worktreeSetup?: string;
}

export interface DesktopConfig {
  /** Off unless set: a member with the desktop can see the screen and use the mouse and keyboard. */
  enabled: boolean;
  /** The X display, e.g. ":0"; default the daemon's own DISPLAY. */
  display?: string;
}

export interface ClaudeDriverConfig {
  /** The program; default "claude". */
  command?: string;
  /** Passed as --permission-mode; default CLAUDE_DEFAULT_PERMISSION_MODE. */
  permissionMode?: string;
  /** Passed as --allowedTools (with CLAUDE_ALWAYS_ALLOWED_TOOLS added); default CLAUDE_DEFAULT_ALLOWED_TOOLS. */
  allowedTools?: string[];
  /** `worker_model`: a Claude Code worker's model when none is named; default CLAUDE_DEFAULT_WORKER_MODEL. */
  workerModel?: string;
  /** `lead_model`: a Claude Code lead's model when none is named; unset: Claude Code's own default. */
  leadModel?: string;
  /** `effort`: a Claude Code lead's effort when none is named (--effort); unset: Claude Code's own. */
  effort?: ClaudeEffort;
  /** `worker_effort`: the same for a Claude Code worker. */
  workerEffort?: ClaudeEffort;
  /** `[drivers.claude.strict_tools]`: whether a lead, and a worker, keep only the short tool list. Unset: yes for both (`claudeRoleSwitch`). */
  strictTools?: { lead?: boolean; worker?: boolean };
  /** `[drivers.claude.lean_session]`: whether a lead, and a worker, run without the user's own settings, plugins, skills and hooks (`--setting-sources project`). Unset: yes for both (`claudeRoleSwitch`). */
  leanSession?: { lead?: boolean; worker?: boolean };
  /** `code_mode`: whether members run with Claude Code's Code Mode (tools called from scripts). Default on. */
  codeMode?: boolean;
  /**
   * `cache_ttl`: how long Claude Code asks the prompt cache to keep a member's conversation, "5m"
   * or "1h", for a lead and for a worker. One value in the file (`cache_ttl = "5m"`) is for both;
   * `[drivers.claude.cache_ttl]` sets each. A role left unset: Claude Code's own choice.
   */
  cacheTtl?: { lead?: "5m" | "1h"; worker?: "5m" | "1h" };
  /** `[drivers.claude.deny_daemon_files]`: whether a lead, and a worker, get the deny rules for the daemon's own files. Both on unless set. */
  denyDaemonFiles?: { lead?: boolean; worker?: boolean };
  /** `resume_after_limit`: a member held at a usage limit runs again by itself once the limit resets. Default on. */
  resumeAfterLimit?: boolean;
  /** How long after the limit's reset such a member runs; `LIMIT_RESUME_MARGIN_MS` when unset. Not in the file: tests set it. */
  resumeMarginMs?: number;
  /** How long Claude Code may stay up after its result; the driver's default when unset. Not in the file: tests set it. */
  resultGraceMs?: number;
  /** How long a result that leaves a frame written to the session unread waits for the turn that reads it; the driver's default (5 s) when unset. Not in the file: tests set it. */
  frameHoldMs?: number;
}

/**
 * How a Claude Code member is asked for permission, by default: never. Nobody is there to approve a
 * prompt, so it runs any command, like a daemon member's `shell`. With
 * `permission_mode = "acceptEdits"` Claude Code runs unasked only what `allowed_tools` allows: a
 * hint, not a boundary, since curl is always allowed and reaches the member API's shell route.
 */
export const CLAUDE_DEFAULT_PERMISSION_MODE = "bypassPermissions";

/**
 * What a Claude Code member may do without asking in a mode that checks: read and edit files, and curl. Claude Code refuses any other shell command unless the config allows it; curl to the member API's shell route still runs any command.
 */
export const CLAUDE_DEFAULT_ALLOWED_TOOLS: readonly string[] = ["Read", "Edit", "Write", "Glob", "Grep", "Bash(curl:*)"];

/**
 * Allowed whatever the config lists: curl. The member's own board tools are added by name for each
 * run (`BoardRuntime.#driveClaude`), so the desktop tools are allowed only for a member given the desktop.
 */
export const CLAUDE_ALWAYS_ALLOWED_TOOLS: readonly string[] = ["Bash(curl:*)"];

/** The tools a Claude Code member may use without asking: the configured list (or the defaults), plus the always-allowed ones. */
export function claudeAllowedTools(cfg: Pick<ClaudeDriverConfig, "allowedTools">): string[] {
  return [...new Set([...(cfg.allowedTools ?? CLAUDE_DEFAULT_ALLOWED_TOOLS), ...CLAUDE_ALWAYS_ALLOWED_TOOLS])];
}
/** The model of a Claude Code worker spawned without one. A lead added without one keeps Claude Code's own default. */
export const CLAUDE_DEFAULT_WORKER_MODEL = "sonnet";

/** The Claude Code model names a member may pick for a worker it spawns, cheapest first. */
export const CLAUDE_MODEL_ALIASES: readonly string[] = ["haiku", "sonnet", "opus", "fable"];

/**
 * Deny rules for a Claude Code member, passed as --disallowedTools: the daemon's own files are not a
 * member's to read or change. Claude Code keeps deny rules in every permission mode,
 * `bypassPermissions` included. They cover its file tools on those paths, and a shell command that
 * spells such a path out. They do not cover a shell command that reaches the file another way (a
 * glob, a variable, a script): this narrows what a member does by accident, it is not a sandbox.
 */
export function claudeDeniedTools(paths: Pick<StatePaths, "home" | "stateDir">): string[] {
  const config = `${paths.home}/.daemon`;
  // `backups/`: where `daemon backup` writes without `--out`. Each file there is a whole copy of the database.
  const files = [`/${config}/**`, `/${paths.stateDir}/token`, `/${paths.stateDir}/daemon.db*`, `/${paths.stateDir}/backups/**`];
  // A command is matched as text, so the folder is named as this daemon's own resolved path, and as
  // the two ways a shell writes the same home. A `.daemon` folder anywhere else is not caught.
  const folders = [config, "~/.daemon", "$HOME/.daemon"];
  return [
    ...files.flatMap((f) => [`Read(${f})`, `Edit(${f})`]),
    // The folder itself (at the end of the command, or before a space) and anything inside it.
    ...folders.flatMap((d) => [`Bash(*${d}/*)`, `Bash(*${d} *)`, `Bash(*${d})`]),
    ...["token", "daemon.db", "backups"].map((f) => `Bash(*${paths.stateDir}/${f}*)`),
  ];
}

/** The effort levels Claude Code's --effort takes. */
export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ClaudeEffort = (typeof CLAUDE_EFFORTS)[number];

export const CLAUDE_PERMISSION_MODES = ["default", "acceptEdits", "plan", "bypassPermissions"] as const;

export interface ResolvedModel {
  id: string;
  provider: ProviderConfig;
  upstream: string;
  /** Reasoning effort sent with every call ("low", "medium", "high", ...); unset: the model's default. */
  effort?: string;
  /** Where a run moves when this model fails for good; never itself has a fallback. */
  fallback?: ResolvedModel;
}

/** How strong a model is, by a pattern in its id. A worker may spawn only lower tiers. */
export const BUILTIN_TIERS: ReadonlyMap<string, number> = new Map([
  ["haiku", 1],
  ["flash", 1],
  ["sonnet", 2],
  ["opus", 3],
  ["fable", 3],
  ["-pro", 3],
]);

export const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

export class ConfigError extends Error {}

// Unknown keys are stripped by default (never rejected).
const Tokens = z.number().int().positive();
const Effort = z.enum(EFFORTS);

const ProviderSchema = z.object({
  url: z.string().min(1),
  api_key: z.string().optional(),
  fallback_model: z.string().min(1).optional(),
  context: Tokens.optional(),
  max_output: Tokens.optional(),
  prompt_cache: z.boolean().optional(),
});

const FileSchema = z.object({
  default_model: z.string().optional(),
  fallback_model: z.string().min(1).optional(),
  model_effort: z.record(z.string(), Effort).optional(),
  tiers: z.record(z.string().min(1), z.number().int().min(0)).optional(),
  providers: z.record(z.string(), ProviderSchema).optional(),
  server: z.object({ http: z.string().min(1).optional() }).optional(),
  default_driver: z.enum(["daemon", "claude"]).optional(),
  default_worker_model: z.string().min(1).optional(),
  desktop: z.object({ enabled: z.boolean().default(false), display: z.string().min(1).optional() }).optional(),
  limits: z.object({ max_runs: z.number().int().positive().optional(), board_budget_usd: z.number().positive().optional() }).optional(),
  notify: z.object({ desktop: z.boolean().optional(), command: z.string().trim().min(1).optional() }).optional(),
  power: z.object({ keep_awake: z.boolean().optional() }).optional(),
  projects: z.record(z.string().min(1), z.object({ worktree_setup: z.string().min(1).optional() })).optional(),
  drivers: z
    .object({
      claude: z
        .object({
          command: z.string().min(1).optional(),
          permission_mode: z.enum(CLAUDE_PERMISSION_MODES).optional(),
          allowed_tools: z.array(z.string().min(1)).optional(),
          worker_model: z.string().min(1).optional(),
          lead_model: z.string().min(1).optional(),
          effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
          worker_effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
          deny_daemon_files: z.object({ lead: z.boolean().optional(), worker: z.boolean().optional() }).optional(),
          strict_tools: z.object({ lead: z.boolean().optional(), worker: z.boolean().optional() }).optional(),
          lean_session: z.object({ lead: z.boolean().optional(), worker: z.boolean().optional() }).optional(),
          code_mode: z.boolean().optional(),
          cache_ttl: z
            .union([z.enum(["5m", "1h"]), z.strictObject({ lead: z.enum(["5m", "1h"]).optional(), worker: z.enum(["5m", "1h"]).optional() })])
            .optional(),
          resume_after_limit: z.boolean().optional(),
        })
        .optional(),
    })
    .optional(),
});

function perRole(t: { lead?: boolean | undefined; worker?: boolean | undefined }): { lead?: boolean; worker?: boolean } {
  return { ...(t.lead !== undefined ? { lead: t.lead } : {}), ...(t.worker !== undefined ? { worker: t.worker } : {}) };
}

/** A per-role switch of `[drivers.claude]` (`strict_tools`, `lean_session`): what is set, else on. */
export function claudeRoleSwitch(t: { lead?: boolean; worker?: boolean } | undefined, role: "lead" | "worker"): boolean {
  return t?.[role] ?? true;
}

function emptyConfig(): Config {
  return { providers: new Map(), modelEffort: new Map(), tiers: new Map() };
}

export function loadConfig(paths: StatePaths): Config {
  const file = paths.configFile;

  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if (isNodeError(err, "ENOENT") || isNodeError(err, "ENOTDIR")) return emptyConfig();
    throw new ConfigError(`cannot read config file ${file}: ${errorCode(err)}`);
  }

  // Never include TomlError.message: it embeds the offending source line, which may hold an api_key.
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (err) {
    if (err instanceof TomlError) {
      throw new ConfigError(
        `invalid TOML in config file ${file} at line ${err.line}, column ${err.column}`,
      );
    }
    throw new ConfigError(`invalid TOML in config file ${file}`);
  }

  const result = FileSchema.safeParse(raw);
  if (!result.success) {
    const first = result.error.issues[0];
    const where = first ? first.path.map(String).join(".") : "";
    throw new ConfigError(
      `invalid config file ${file}: ${where === "" ? "root" : where} is not valid`,
    );
  }

  const config = emptyConfig();
  if (result.data.default_model !== undefined) config.defaultModel = result.data.default_model;
  if (result.data.fallback_model !== undefined) config.fallbackModel = result.data.fallback_model;
  if (result.data.server?.http !== undefined) config.serverHttp = result.data.server.http;
  if (result.data.default_driver !== undefined) config.defaultDriver = result.data.default_driver;
  if (result.data.default_worker_model !== undefined) config.defaultWorkerModel = result.data.default_worker_model;
  const desktop = result.data.desktop;
  if (desktop !== undefined) config.desktop = { enabled: desktop.enabled, ...(desktop.display !== undefined ? { display: desktop.display } : {}) };
  const { limits, notify, power, projects } = result.data;
  if (limits !== undefined) {
    config.limits = {
      ...(limits.max_runs !== undefined ? { maxRuns: limits.max_runs } : {}),
      ...(limits.board_budget_usd !== undefined ? { boardBudgetMicros: Math.round(limits.board_budget_usd * 1_000_000) } : {}),
    };
  }
  if (notify?.desktop !== undefined) config.notifyDesktop = notify.desktop;
  if (notify?.command !== undefined) config.notifyCommand = notify.command;
  if (power?.keep_awake !== undefined) config.keepAwake = power.keep_awake;
  if (projects !== undefined) {
    config.projects = new Map(Object.entries(projects).map(([dir, p]) => [dir, p.worktree_setup !== undefined ? { worktreeSetup: p.worktree_setup } : {}]));
  }
  const claude = result.data.drivers?.claude;
  if (claude !== undefined) {
    config.claude = {
      ...(claude.command !== undefined ? { command: claude.command } : {}),
      ...(claude.permission_mode !== undefined ? { permissionMode: claude.permission_mode } : {}),
      ...(claude.allowed_tools !== undefined ? { allowedTools: claude.allowed_tools } : {}),
      ...(claude.worker_model !== undefined ? { workerModel: claude.worker_model } : {}),
      ...(claude.lead_model !== undefined ? { leadModel: claude.lead_model } : {}),
      ...(claude.effort !== undefined ? { effort: claude.effort } : {}),
      ...(claude.worker_effort !== undefined ? { workerEffort: claude.worker_effort } : {}),
      ...(claude.deny_daemon_files !== undefined ? { denyDaemonFiles: perRole(claude.deny_daemon_files) } : {}),
      ...(claude.strict_tools !== undefined ? { strictTools: perRole(claude.strict_tools) } : {}),
      ...(claude.lean_session !== undefined ? { leanSession: perRole(claude.lean_session) } : {}),
      ...(claude.code_mode !== undefined ? { codeMode: claude.code_mode } : {}),
      ...(claude.cache_ttl !== undefined
        ? {
            cacheTtl:
              typeof claude.cache_ttl === "string"
                ? { lead: claude.cache_ttl, worker: claude.cache_ttl }
                : {
                    ...(claude.cache_ttl.lead !== undefined ? { lead: claude.cache_ttl.lead } : {}),
                    ...(claude.cache_ttl.worker !== undefined ? { worker: claude.cache_ttl.worker } : {}),
                  },
          }
        : {}),
      ...(claude.resume_after_limit !== undefined ? { resumeAfterLimit: claude.resume_after_limit } : {}),
    };
  }
  for (const [id, effort] of Object.entries(result.data.model_effort ?? {})) config.modelEffort?.set(id, effort);
  for (const [pattern, tier] of Object.entries(result.data.tiers ?? {})) config.tiers?.set(pattern.toLowerCase(), tier);
  for (const [id, provider] of Object.entries(result.data.providers ?? {})) {
    const entry: ProviderConfig = { id, url: provider.url };
    if (provider.api_key !== undefined) entry.apiKey = provider.api_key;
    if (provider.fallback_model !== undefined) entry.fallbackModel = provider.fallback_model;
    if (provider.context !== undefined) entry.context = provider.context;
    if (provider.max_output !== undefined) entry.maxOutput = provider.max_output;
    if (provider.prompt_cache !== undefined) entry.promptCache = provider.prompt_cache;
    config.providers.set(id, entry);
  }
  return config;
}

/** `<provider>/<model>` split at the FIRST "/", with its provider; null when that does not resolve. */
function lookup(config: Config, model: string): ResolvedModel | null {
  const slash = model.indexOf("/");
  if (slash < 0) return null;
  const providerId = model.slice(0, slash);
  const upstream = model.slice(slash + 1);
  if (providerId === "" || upstream === "") return null;

  const provider = config.providers.get(providerId);
  if (provider === undefined) return null;
  const out: ResolvedModel = { id: model, provider, upstream };
  const effort = config.modelEffort?.get(model);
  if (effort !== undefined) out.effort = effort;
  return out;
}

/**
 * Resolves `id` (or the default model), with its configured effort and its fallback: the provider's
 * own `fallback_model`, else the top-level one. A fallback equal to the model, or one that does not
 * resolve, is no fallback. Returns null when there is no model, no "/", an empty part, or an unknown
 * provider.
 */
export function resolveModel(config: Config, id?: string): ResolvedModel | null {
  const model = id !== undefined ? id : config.defaultModel;
  if (model === undefined) return null;
  const out = lookup(config, model);
  if (out === null) return null;

  const own = out.provider.fallbackModel;
  const fallbackId = own !== undefined ? `${out.provider.id}/${own}` : config.fallbackModel;
  if (fallbackId !== undefined && fallbackId !== model) {
    const fallback = lookup(config, fallbackId);
    if (fallback !== null) out.fallback = fallback;
  }
  return out;
}

/**
 * The tier of a model id: the longest pattern (config `tiers`, then BUILTIN_TIERS) found in its
 * lowercased id. null when no pattern matches.
 */
export function modelTier(config: Pick<Config, "tiers">, id: string): number | null {
  const lower = id.toLowerCase();
  const merged = new Map(BUILTIN_TIERS);
  for (const [p, t] of config.tiers ?? []) merged.set(p, t);
  let bestLen = -1;
  let tier: number | null = null;
  for (const [pattern, t] of merged) {
    if (lower.includes(pattern) && pattern.length > bestLen) {
      bestLen = pattern.length;
      tier = t;
    }
  }
  return tier;
}

function isNodeError(err: unknown, code: string): boolean {
  return errorCode(err) === code;
}

function errorCode(err: unknown): string {
  if (typeof err === "object" && err !== null && "code" in err && typeof err.code === "string") {
    return err.code;
  }
  return "unknown error";
}
