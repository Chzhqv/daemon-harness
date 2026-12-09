/**
 * Part 9a, E: `scripts/install.sh` in a scratch home, on a scratch clone of a scratch origin, with
 * stubs for `npm` and `daemon` that record their calls: no network, no real build, no real daemon,
 * and HOME is a scratch folder, so nothing reads or writes the real ~/.claude. It pulls and builds;
 * it restarts a running daemon without --force; it reports no restart when that is refused; it sets
 * the plugin up again only when it is installed; it refuses a checkout that is not clean or not on main.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("../../scripts/install.sh", import.meta.url));

let root: string;
let home: string;
let origin: string;
let clone: string;
let stubs: string;

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "init.defaultBranch=main", ...args], {
    cwd,
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

const VERSION_FILE = (v: string): string => `{\n  "name": "daemon-harness",\n  "version": "${v}",\n  "private": true\n}\n`;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "daemon-install-"));
  home = join(root, "home");
  origin = join(root, "origin");
  clone = join(root, "clone");
  stubs = join(root, "bin");
  for (const d of [home, origin, stubs]) mkdirSync(d);

  // The origin: this script and a package.json at 0.1.0; the clone; then 0.1.1 lands on the origin.
  git(origin, "init", "-q");
  mkdirSync(join(origin, "scripts"));
  copyFileSync(SCRIPT, join(origin, "scripts", "install.sh"));
  chmodSync(join(origin, "scripts", "install.sh"), 0o755);
  writeFileSync(join(origin, "package.json"), VERSION_FILE("0.1.0"));
  git(origin, "add", ".");
  git(origin, "commit", "-q", "-m", "first");
  git(root, "clone", "-q", origin, clone);
  writeFileSync(join(origin, "package.json"), VERSION_FILE("0.1.1"));
  git(origin, "commit", "-q", "-am", "second");

  // The stubs record each call. A file beside them says how `daemon` answers.
  writeFileSync(join(stubs, "npm"), `#!/bin/sh\necho "npm $* (in $(pwd))" >> "$STUBS/calls"\n`);
  writeFileSync(
    join(stubs, "daemon"),
    `#!/bin/sh
echo "daemon $*" >> "$STUBS/calls"
case "$*" in
  "daemon status") [ -e "$STUBS/running" ] && exit 0; echo "no daemon running; start one with: daemon daemon run" >&2; exit 1 ;;
  "daemon restart")
    if [ -e "$STUBS/refuse" ]; then echo "1 run(s) active; a restart interrupts them. Use --force to restart anyway (daemon daemon restart --force), or wait for them" >&2; exit 1; fi
    echo "daemon restarted (pid 4242)" ;;
  "setup") if [ -e "$STUBS/plugin" ]; then echo "claude   installed  (daemon setup claude)"; else echo "claude   not installed  (daemon setup claude)"; fi ;;
  "setup claude") echo "the plugin is installed for this user as daemon@daemon-local; nothing to change" ;;
  *) echo "the stub does not know: $*" >&2; exit 9 ;;
esac
`,
  );
  chmodSync(join(stubs, "npm"), 0o755);
  chmodSync(join(stubs, "daemon"), 0o755);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function install(o: { script?: string; src?: string; running?: boolean; refuse?: boolean; plugin?: boolean } = {}) {
  for (const [name, on] of [["running", o.running], ["refuse", o.refuse], ["plugin", o.plugin]] as const) if (on === true) writeFileSync(join(stubs, name), "");
  const r = spawnSync("sh", [o.script ?? join(clone, "scripts", "install.sh")], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: `${stubs}:/usr/bin:/bin`, HOME: home, GIT_CONFIG_NOSYSTEM: "1", STUBS: stubs, ...(o.src !== undefined ? { DAEMON_SRC: o.src } : {}) },
  });
  const calls = existsSync(join(stubs, "calls")) ? readFileSync(join(stubs, "calls"), "utf8").trim().split("\n") : [];
  return { code: r.status, out: r.stdout, err: r.stderr, calls };
}

describe("E: scripts/install.sh", () => {
  it("pulls and builds the checkout it lives in, restarts a running daemon without --force, and sets an installed plugin up again", () => {
    const r = install({ running: true, plugin: true });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const head = git(origin, "rev-parse", "--short", "HEAD");
    expect(git(clone, "rev-parse", "--short", "HEAD")).toBe(head);
    expect(r.calls).toEqual([`npm ci (in ${clone})`, `npm run build (in ${clone})`, "daemon daemon status", "daemon daemon restart", "daemon setup", "daemon setup claude"]);
    expect(r.out.trim().split("\n")).toEqual([
      `building daemon-harness at ${head}`,
      "daemon restarted (pid 4242)",
      "daemon restarted",
      "the plugin is installed for this user as daemon@daemon-local; nothing to change",
      "Claude Code plugin set up again",
      `installed: daemon-harness 0.1.1 (commit ${head}) in ${clone}`,
    ]);
  });

  it("reports no restart when the restart is refused, says how to try again, and leaves a plugin that is not installed alone; DAEMON_SRC names the checkout", () => {
    const r = install({ script: SCRIPT, src: clone, running: true, refuse: true });
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([`npm ci (in ${clone})`, `npm run build (in ${clone})`, "daemon daemon status", "daemon daemon restart", "daemon setup"]);
    expect(r.calls.some((c) => c.includes("--force"))).toBe(false);
    expect(r.out).not.toContain("daemon restarted");
    expect(r.err.trim().split("\n")).toEqual([
      "1 run(s) active; a restart interrupts them. Use --force to restart anyway (daemon daemon restart --force), or wait for them",
      "daemon not restarted; it is still running the old build.",
      "If a thread's run is active, wait for it and run: daemon daemon restart",
      "or interrupt it with: daemon daemon restart --force",
    ]);
    expect(r.out.trim().split("\n").at(-1)).toBe(`installed: daemon-harness 0.1.1 (commit ${git(clone, "rev-parse", "--short", "HEAD")}) in ${clone}`);
  });

  it("restarts nothing when no daemon is running", () => {
    const r = install({ plugin: true });
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([`npm ci (in ${clone})`, `npm run build (in ${clone})`, "daemon daemon status", "daemon setup", "daemon setup claude"]);
    expect(r.out).not.toContain("daemon restarted");
  });

  it("refuses a checkout with uncommitted changes, or one not on main, and runs nothing", () => {
    writeFileSync(join(clone, "package.json"), VERSION_FILE("9.9.9"));
    const dirty = install({ running: true, plugin: true });
    expect(dirty).toMatchObject({ code: 1, out: "", err: `install.sh: ${clone} has uncommitted changes; commit or stash them first\n`, calls: [] });
    git(clone, "checkout", "-q", "--", "package.json");
    git(clone, "checkout", "-q", "-b", "work");
    const branch = install({ running: true, plugin: true });
    expect(branch).toMatchObject({ code: 1, out: "", err: `install.sh: ${clone} is on 'work', not main; switch it to main first\n`, calls: [] });
    expect(git(clone, "rev-parse", "--short", "main")).not.toBe(git(origin, "rev-parse", "--short", "HEAD"));
  });
});
