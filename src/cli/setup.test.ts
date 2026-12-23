/**
 * Part 9a, E: `daemon setup claude` against a stub `claude` that records its calls and refuses any
 * it does not expect. The built CLI runs with HOME in a scratch folder and a PATH that holds only
 * the stub, so neither the real `claude` nor the real `~/.claude` can be reached.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { statePaths } from "../paths.js";
import { SESSION_PLUGIN } from "../daemon/session-plugin.js";

const CLI = join(fileURLToPath(new URL("../../", import.meta.url)), "dist", "cli", "main.js");

let root: string;
let home: string;
let bin: string;
let state: string;

/** A `claude` that keeps the marketplace and the plugin as two flags, using only shell builtins. */
function writeStub(): void {
  const stub = `#!/bin/sh
state='${state}'
echo "$*" >> "$state/calls"
flag() { v=0; [ -e "$state/$1" ] && read -r v < "$state/$1"; [ "$v" = 1 ]; }
case "$*" in
  "--version") echo '2.1.340 (Claude Code)' ;;
  "plugin list --json") if flag plugin; then echo '[{"id":"daemon@daemon-local","version":"1.0.0","scope":"user","enabled":true}]'; else echo '[]'; fi ;;
  "plugin marketplace list --json") if flag market; then printf 'one note first\\n[{"name":"daemon-local","source":"directory"}]\\n'; else echo '[]'; fi ;;
  "plugin marketplace add ${join(home, ".local", "state", "daemon-harness", "plugins", "claude")}") echo 1 > "$state/market" ;;
  "plugin marketplace update daemon-local") ;;
  "plugin marketplace remove daemon-local") echo 0 > "$state/market" ;;
  "plugin install daemon@daemon-local --scope user") echo 1 > "$state/plugin" ;;
  "plugin update daemon@daemon-local --scope user") ;;
  "plugin uninstall daemon@daemon-local --scope user") echo 0 > "$state/plugin" ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;
  writeFileSync(join(bin, "claude"), stub);
  chmodSync(join(bin, "claude"), 0o755);
}

function daemon(args: string[], path = bin): { code: number; out: string[]; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { HOME: home, PATH: path }, timeout: 30_000 });
  return { code: r.status ?? -1, out: r.stdout.split("\n").filter((l) => l !== ""), err: r.stderr };
}

/** The stub's calls since the last time this was asked. */
let seen = 0;
function calls(): string[] {
  const all = existsSync(join(state, "calls")) ? readFileSync(join(state, "calls"), "utf8").split("\n").filter((l) => l !== "") : [];
  const fresh = all.slice(seen);
  seen = all.length;
  return fresh;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "daemon-setup-"));
  home = join(root, "home");
  bin = join(root, "bin");
  state = join(root, "stub");
  for (const d of [home, bin, state]) mkdirSync(d, { recursive: true });
  seen = 0;
  writeStub();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("E: daemon setup claude", () => {
  it("installs the plugin for this user from a marketplace in the state folder, and a second run changes nothing", () => {
    const paths = statePaths(home);
    const dir = join(paths.stateDir, "plugins", "claude");
    expect(daemon(["setup"]).out).toEqual(["claude   not installed  (daemon setup claude)", "service  not installed  (daemon setup service)"]);
    calls();

    const first = daemon(["setup", "claude"]);
    expect(first.code).toBe(0);
    expect(first.out).toEqual([
      `wrote 4 plugin file(s) to ${dir}`,
      "added the marketplace daemon-local",
      "installed the plugin daemon@daemon-local for this user",
      "start a new Claude Code session, or run /reload-plugins in one, to load the plugin",
    ]);
    expect(calls()).toEqual(["--version", "plugin marketplace list --json", `plugin marketplace add ${dir}`, "plugin list --json", "plugin install daemon@daemon-local --scope user"]);
    // The module talks to this home's daemon, and to nothing of the user's.
    const module = readFileSync(join(dir, "plugins", SESSION_PLUGIN, "hooks", "register.tsx"), "utf8");
    expect(module).toContain(`const SOCKET: string = ${JSON.stringify(paths.memberSocket)};`);
    expect(module).toContain(`const TOKEN_FILE: string = ${JSON.stringify(join(paths.stateDir, "token"))};`);
    expect(JSON.parse(readFileSync(join(dir, ".claude-plugin", "marketplace.json"), "utf8"))).toMatchObject({ name: "daemon-local", plugins: [{ name: "daemon", source: "./plugins/daemon" }] });
    expect(daemon(["setup"]).out).toEqual(["claude   installed  (daemon setup claude)", "service  not installed  (daemon setup service)"]);
    calls();

    const second = daemon(["setup", "claude"]);
    expect(second.code).toBe(0);
    expect(second.out).toEqual([`the plugin's files in ${dir} are current`, "the plugin is installed for this user as daemon@daemon-local; nothing to change"]);
    expect(calls()).toEqual(["--version", "plugin marketplace list --json", "plugin list --json"]);
    // Setup writes nothing of Claude Code's own: no settings, no project.
    expect(existsSync(join(home, ".claude"))).toBe(false);
  });

  it("updates the marketplace and the plugin when the plugin's files changed", () => {
    expect(daemon(["setup", "claude"]).code).toBe(0);
    const dir = join(statePaths(home).stateDir, "plugins", "claude");
    writeFileSync(join(dir, "plugins", SESSION_PLUGIN, "hooks", "register.tsx"), "// an older build\n");
    calls();
    const again = daemon(["setup", "claude"]);
    expect(again.out).toEqual([
      `wrote 1 plugin file(s) to ${dir}`,
      "updated the marketplace daemon-local",
      "updated the plugin daemon@daemon-local",
      "start a new Claude Code session, or run /reload-plugins in one, to load the plugin",
    ]);
    expect(calls()).toEqual(["--version", "plugin marketplace list --json", "plugin marketplace update daemon-local", "plugin list --json", "plugin update daemon@daemon-local --scope user"]);
  });

  it("--remove undoes it, and a second remove has nothing to do", () => {
    expect(daemon(["setup", "claude"]).code).toBe(0);
    const dir = join(statePaths(home).stateDir, "plugins", "claude");
    calls();
    const removed = daemon(["setup", "claude", "--remove"]);
    expect(removed.code).toBe(0);
    expect(removed.out).toEqual(["uninstalled the plugin daemon@daemon-local", "removed the marketplace daemon-local", `removed ${dir}`]);
    expect(calls()).toEqual(["plugin list --json", "plugin uninstall daemon@daemon-local --scope user", "plugin marketplace list --json", "plugin marketplace remove daemon-local"]);
    expect(existsSync(dir)).toBe(false);
    expect(daemon(["setup"]).out).toEqual(["claude   not installed  (daemon setup claude)", "service  not installed  (daemon setup service)"]);
    expect(daemon(["setup", "claude", "--remove"]).out).toEqual(["the plugin is not set up for claude; nothing to remove"]);
  });

  it("with no claude to run, writes nothing and says why", () => {
    const empty = join(root, "empty");
    mkdirSync(empty);
    const r = daemon(["setup", "claude"], empty);
    expect(r.code).toBe(1);
    expect(r.err.trim()).toBe("daemon setup claude: claude is not on PATH: install Claude Code, then run this again");
    expect(existsSync(join(statePaths(home).stateDir, "plugins"))).toBe(false);
    expect(daemon(["setup"], empty).out).toEqual(["claude   claude is not on PATH: install Claude Code, then run this again  (daemon setup claude)", "service  not installed  (daemon setup service)"]);
    expect(daemon(["setup", "codex"]).code).toBe(2);
    expect(daemon(["setup", "--remove"]).code).toBe(2);
  });
});
