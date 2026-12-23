/**
 * `daemon setup`: puts the human's own Claude Code sessions on boards, through the session plugin
 * (`src/daemon/session-plugin.ts`).
 *
 * - `daemon setup claude` writes the plugin as a local marketplace in the daemon's state folder and
 *   installs it for the user through the `claude` CLI: the marketplace is added (or updated when
 *   its files changed), then the plugin is installed at user scope (or updated). A second run
 *   changes nothing.
 * - `daemon setup claude --remove` uninstalls the plugin, removes the marketplace and its folder.
 * - `daemon setup` says whether the plugin is installed. The other target, `service`, is in `service.ts`.
 *
 * Nothing else of Claude Code's is touched: no settings file, no project scope.
 */
import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { OWNER_TOKEN_FILE } from "../daemon/tokens.js";
import { SESSION_MARKETPLACE, SESSION_PLUGIN_ID, writeSessionPlugin } from "../daemon/session-plugin.js";
import type { StatePaths } from "../paths.js";

/** The target that installs the Claude Code plugin. */
export const SETUP_TARGET = "claude";

export interface ClaudeSetup {
  /** The marketplace's folder. */
  dir: string;
  /** The `claude` program. */
  bin: string;
  /** Written into the module: the daemon's member socket and the owner token's file. */
  socket: string;
  tokenFile: string;
}

/** The setup for the daemon whose state is in `paths`. */
export function claudeSetup(paths: StatePaths, bin = "claude"): ClaudeSetup {
  return {
    dir: join(paths.stateDir, "plugins", "claude"),
    bin,
    socket: paths.memberSocket,
    tokenFile: join(paths.stateDir, OWNER_TOKEN_FILE),
  };
}

/** Why a step of setup failed; the message is the whole report. */
export class SetupError extends Error {}

/** Runs `claude` with `args`; returns its stdout. */
function run(s: ClaudeSetup, args: readonly string[]): string {
  const out = spawnSync(s.bin, args, { encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] });
  if (out.error !== undefined) {
    if ((out.error as NodeJS.ErrnoException).code === "ENOENT") throw new SetupError("claude is not on PATH: install Claude Code, then run this again");
    throw new SetupError(`cannot run claude: ${out.error.message}`);
  }
  if (out.status === 0) return out.stdout;
  const why = [out.stderr.trim(), out.stdout.trim()].find((t) => t !== "") ?? "no reason given";
  throw new SetupError(`claude ${args.join(" ")} failed: ${why}`);
}

/** `claude` with `--json`: the JSON it prints, which may come after a note on earlier lines. */
function json(s: ClaudeSetup, args: readonly string[]): unknown {
  const text = run(s, args).trim();
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const rest = lines.slice(i).join("\n");
    if (!rest.startsWith("[") && !rest.startsWith("{")) continue;
    try {
      return JSON.parse(rest);
    } catch {
      // A line that only looks like JSON: try the next.
    }
  }
  throw new SetupError(`claude ${args.join(" ")} printed no JSON`);
}

/** Whether `id` is one of a listing's rows: a plugin's `id` (`name@marketplace`), else a marketplace's `name`. */
function listed(listing: unknown, id: string): boolean {
  if (!Array.isArray(listing)) return false;
  return listing.some((row: unknown) => {
    if (typeof row !== "object" || row === null) return false;
    const r = row as { id?: unknown; name?: unknown };
    return (r.id ?? r.name) === id;
  });
}

const pluginListed = (s: ClaudeSetup): boolean => listed(json(s, ["plugin", "list", "--json"]), SESSION_PLUGIN_ID);
const marketplaceListed = (s: ClaudeSetup): boolean => listed(json(s, ["plugin", "marketplace", "list", "--json"]), SESSION_MARKETPLACE);

/** Whether the plugin is installed in Claude Code now. */
export function claudeInstalled(s: ClaudeSetup): boolean {
  return pluginListed(s);
}

/** Installs the plugin, or updates it; a run with nothing new changes nothing. Each line is a report. */
export function installClaude(s: ClaudeSetup): string[] {
  run(s, ["--version"]); // claude is there before any file is written
  const written = writeSessionPlugin(s.dir, { socket: s.socket, tokenFile: s.tokenFile });
  const report = [written.length === 0 ? `the plugin's files in ${s.dir} are current` : `wrote ${written.length} plugin file(s) to ${s.dir}`];
  const changed = written.length > 0;
  let actions = 0;
  if (!marketplaceListed(s)) {
    run(s, ["plugin", "marketplace", "add", s.dir]);
    report.push(`added the marketplace ${SESSION_MARKETPLACE}`);
    actions += 1;
  } else if (changed) {
    run(s, ["plugin", "marketplace", "update", SESSION_MARKETPLACE]);
    report.push(`updated the marketplace ${SESSION_MARKETPLACE}`);
    actions += 1;
  }
  if (!pluginListed(s)) {
    run(s, ["plugin", "install", SESSION_PLUGIN_ID, "--scope", "user"]);
    report.push(`installed the plugin ${SESSION_PLUGIN_ID} for this user`);
    actions += 1;
  } else if (changed) {
    run(s, ["plugin", "update", SESSION_PLUGIN_ID, "--scope", "user"]);
    report.push(`updated the plugin ${SESSION_PLUGIN_ID}`);
    actions += 1;
  }
  report.push(
    actions === 0
      ? `the plugin is installed for this user as ${SESSION_PLUGIN_ID}; nothing to change`
      : "start a new Claude Code session, or run /reload-plugins in one, to load the plugin",
  );
  return report;
}

/** Uninstalls the plugin and removes the marketplace and its folder. Each line is a report. */
export function removeClaude(s: ClaudeSetup): string[] {
  const report: string[] = [];
  if (pluginListed(s)) {
    run(s, ["plugin", "uninstall", SESSION_PLUGIN_ID, "--scope", "user"]);
    report.push(`uninstalled the plugin ${SESSION_PLUGIN_ID}`);
  }
  if (marketplaceListed(s)) {
    run(s, ["plugin", "marketplace", "remove", SESSION_MARKETPLACE]);
    report.push(`removed the marketplace ${SESSION_MARKETPLACE}`);
  }
  if (existsSync(s.dir)) {
    rmSync(s.dir, { recursive: true, force: true });
    report.push(`removed ${s.dir}`);
  }
  if (report.length === 0) report.push("the plugin is not set up for claude; nothing to remove");
  return report;
}

/** `daemon setup`'s line for claude: whether the plugin is installed, or why that is not known. */
export function claudeStatusLine(s: ClaudeSetup): string {
  let state: string;
  try {
    state = claudeInstalled(s) ? "installed" : "not installed";
  } catch (err) {
    state = err instanceof Error ? err.message : String(err);
  }
  return `${SETUP_TARGET.padEnd(8)} ${state}  (daemon setup ${SETUP_TARGET})`;
}
