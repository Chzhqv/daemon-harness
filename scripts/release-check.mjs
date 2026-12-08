#!/usr/bin/env node
/**
 * The release check: every suite in one command, one line per stage and a final PASS or FAIL.
 *
 *   node scripts/release-check.mjs [--real] [--baselines [--accuracy]] [--verbose]      (npm run release-check -- ...)
 *
 * Always: the typecheck, `npm test`, the acceptance test and the escape tests.
 * `--real` adds the suite against the real `claude` CLI, and `--baselines` the fixed boards on a
 * scratch daemon on port 7711 (trivial, real and accuracy-easy must pass); both cost a few cents.
 * `--accuracy`, with `--baselines`, adds the accuracy board, an optional benchmark: it is printed
 * as MEASURED and does not gate the check. A measured stage whose output has no
 * `task check:` line has measured nothing (the baseline crashed, or exited before it ran a board):
 * it is printed as FAIL and fails the check. A stage that is switched off is printed as NOT RUN,
 * never as passed.
 *
 * A stage fails when its command fails or when it leaves a process behind: an orphaned process of
 * this cgroup born after the check started (test/helpers/oracle.ts). The check moves itself into a
 * cgroup of its own with `systemd-run --user --scope` where that works, so nothing else is in it. A stage's output is shown only
 * when it fails, or with `--verbose`.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = new Set(process.argv.slice(2));
for (const a of args) {
  if (!["--real", "--baselines", "--accuracy", "--verbose"].includes(a)) {
    process.stderr.write(`release-check: unknown option ${a}\n`);
    process.exit(2);
  }
}
if (args.has("--accuracy") && !args.has("--baselines")) {
  process.stderr.write("release-check: --accuracy needs --baselines\n");
  process.exit(2);
}
if (Number(process.versions.node.split(".")[0]) < 26) {
  process.stderr.write("release-check: needs Node 26: put .tools/node/bin first on PATH\n");
  process.exit(2);
}
// A cgroup of its own, where systemd gives one: then every process in it was started by this check,
// and a program of yours that happens to share the terminal's cgroup is never blamed.
if (process.env["DAEMON_RELEASE_CHECK_SCOPE"] === undefined && process.platform === "linux") {
  const env = { ...process.env, DAEMON_RELEASE_CHECK_SCOPE: "own" };
  const can = spawnSync("systemd-run", ["--user", "--scope", "--quiet", "--collect", "true"], { stdio: "ignore" }).status === 0;
  if (can) {
    const r = spawnSync("systemd-run", ["--user", "--scope", "--quiet", "--collect", process.execPath, fileURLToPath(import.meta.url), ...process.argv.slice(2)], { cwd: REPO, env, stdio: "inherit" });
    process.exit(r.status ?? 1);
  }
  process.env["DAEMON_RELEASE_CHECK_SCOPE"] = "shared";
}
const { cgroupOf, proc, strays } = await import("../test/helpers/oracle.ts");
const self = proc(process.pid);
const canSeeStrays = self !== null && cgroupOf("self") !== null;
const blamed = new Set();

/** Orphans this check has not reported yet, after a moment for a process that is just ending. */
async function newStrays() {
  if (!canSeeStrays) return [];
  const fresh = () => strays(self.start).filter((p) => !blamed.has(p.pid));
  const end = Date.now() + 3000;
  let left = fresh();
  while (left.length > 0 && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 100));
    left = fresh();
  }
  for (const p of left) blamed.add(p.pid);
  return left;
}

const line = (name, verdict, note) => process.stdout.write(`${name.padEnd(22)} ${verdict.padEnd(8)}${note === undefined ? "" : ` ${note}`}\n`);
let failed = 0;
let notRun = 0;

/**
 * `gate: false`: the stage is a measurement. What it measured is printed, and a task check that
 * failed does not fail the release check. A measurement with no result does: the baseline prints a
 * `task check:` line once its board has run, so output without one means it crashed or never ran a board.
 */
async function stage(name, command, argv, env = {}, gate = true) {
  const at = Date.now();
  const r = spawnSync(command, argv, { cwd: REPO, env: { ...process.env, ...env }, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const left = await newStrays();
  const seconds = `${((Date.now() - at) / 1000).toFixed(0)} s`;
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const exit = `exit ${r.status ?? r.signal ?? "none"}`;
  const check = gate ? undefined : /^task check: (.*)$/m.exec(output)?.[1];
  const ran = gate ? r.status === 0 : check !== undefined;
  const ok = ran && left.length === 0;
  if (!ok) failed += 1;
  if (!gate && ok) line(name, "MEASURED", `${seconds}, ${check.slice(0, 160)} (measured, not a gate)`);
  else line(name, ok ? "PASS" : "FAIL", !ran ? `${seconds}, ${exit}${gate ? "" : ', no "task check:" line: the baseline crashed or never ran a board'}` : left.length > 0 ? `${seconds}, left ${left.length} process(es) running` : seconds);
  if (!ok || args.has("--verbose")) process.stdout.write(`${output.trimEnd()}\n`);
  for (const p of left) process.stdout.write(`  left running: ${p.pid}: ${p.cmd}\n`);
  return ok;
}

function off(name, how) {
  notRun += 1;
  line(name, "NOT RUN", how);
}

if (!canSeeStrays) process.stdout.write("release-check: cannot see leftover processes here (needs Linux with cgroup v2)\n");
else if (process.env["DAEMON_RELEASE_CHECK_SCOPE"] !== "own") process.stdout.write("release-check: no cgroup of its own (systemd-run --user --scope is not available): a program of yours in the same cgroup that goes to the background meanwhile may be reported as left running\n");
await stage("typecheck", "npm", ["run", "-s", "typecheck"]);
await stage("unit tests", "npm", ["test"]);
await stage("acceptance", "npm", ["run", "test:acceptance"]);
await stage("escape tests", "npm", ["run", "test:escape"]);
if (args.has("--real")) await stage("real Claude", "npx", ["vitest", "run", "--config", "vitest.real.config.ts"], { DAEMON_REAL_CLAUDE: "1" });
else off("real Claude", "switched off: these tests did not run and are not counted as passed (add --real)");
if (args.has("--baselines")) {
  // The three smoke boards are gates. `accuracy` is an optional benchmark: it runs only with
  // `--accuracy`, and is then measured, never a gate.
  for (const task of ["trivial", "real", "accuracy-easy", ...(args.has("--accuracy") ? ["accuracy"] : [])]) {
    const home = mkdtempSync(join(tmpdir(), "daemon-release-"));
    await stage(`baseline ${task}`, process.execPath, ["scripts/baseline.mjs", task, "--home", home, "--out", join(home, "ledger.json")], {}, task !== "accuracy");
    rmSync(home, { recursive: true, force: true });
  }
  if (!args.has("--accuracy")) off("baseline accuracy", "switched off: an optional benchmark (add --accuracy)");
} else off("baselines", "switched off: no board ran (add --baselines)");

process.stdout.write(failed > 0 ? `release check: FAIL (${failed} stage${failed === 1 ? "" : "s"} failed)\n` : notRun > 0 ? `release check: PASS (${notRun} stage${notRun === 1 ? "" : "s"} not run)\n` : "release check: PASS\n");
process.exit(failed > 0 ? 1 : 0);
