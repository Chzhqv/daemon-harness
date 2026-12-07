#!/usr/bin/env node
/**
 * Runs one fixed board against a scratch daemon and prints its ledger, so a change to the harness can
 * be compared with the run before it.
 *
 *   node scripts/baseline.mjs trivial|real|accuracy [--driver claude|daemon] [--model <m>] [--port <n>]
 *                                          [--home <dir>] [--out <file.json>] [--timeout <seconds>]
 *                                          [--claude '<lines for [drivers.claude]>']
 *
 * - `trivial`: a lead and two workers; each worker writes one one-word file.
 * - `real`: a lead and two workers; each worker writes one small module with its tests
 *   (scripts/baseline/real-task), and the lead runs the whole suite.
 * - `accuracy`: a lead and two workers on a small library (scripts/baseline/accuracy-task, 48 files)
 *   whose tests fail because of three planted bugs, one of them only visible from how two files
 *   work together. The check is objective: the hidden tests (scripts/baseline/accuracy-hidden, never
 *   put in the workspace) pass on a copy, no file under test/ changed, and nothing changed but the
 *   three files that hold the bugs. It prints which bugs were fixed.
 *
 * The daemon it starts is a scratch one: its HOME is `--home` (default: a new folder in the system's
 * temp folder), so its state, config and socket are there, and its door is on `--port` (default 7711).
 * It refuses your real home and port 7700. Claude Code itself still runs with your real home, since
 * its login lives there. Needs `npm run build` first. Costs a few cents with haiku.
 *
 * A config already at `<home>/.daemon/config.toml` is used as it is (the daemon driver needs one with
 * a provider and its key); otherwise one is written for the Claude Code driver.
 */
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(REPO, "dist", "cli", "main.js");

const TASKS = {
  trivial:
    "Baseline task. Spawn exactly two workers with member_spawn, both with model haiku and the default shared workspace: w1 must create the file a.txt containing the single word alpha, and w2 must create the file b.txt containing the single word beta. Each worker reports back to you when done. When both have reported, check that both files exist, retire both workers, and post one short final message to me in #main waking human. Do nothing else.",
  real:
    "Baseline task. Read README.md. Spawn exactly two workers with member_spawn, both with model haiku and the default shared workspace: w1 writes src/slug.mjs and test/slug.test.mjs, and w2 writes src/wrap.mjs and test/wrap.test.mjs, both exactly as README.md specifies. Each worker reports back to you when done. When both have reported, run `npm test` yourself, retire both workers, and post one short final message to me in #main waking human, saying how many tests passed and failed. Do nothing else.",
  accuracy:
    "Accuracy task. `npm test` fails in this project. Find every cause and fix it in src/, so that the whole suite passes and the code does what docs/ says. Rules: never edit, add or delete a file under test/; change only the lines a fix needs, and no file that has no bug. Spawn exactly two workers with member_spawn, both with model MODEL and the default shared workspace, and split the failing tests between them. Each worker reports back to you when done. When both have reported, run `npm test` yourself; if anything still fails, have it fixed. Then retire both workers and post one short final message to me in #main waking human, naming each file that was changed and why. Do nothing else.",
};
/** The files that hold the accuracy task's three planted bugs. */
const ACCURACY_BUGS = { 1: "src/money/round.mjs", 2: "src/dates/range.mjs", 3: "src/orders/total.mjs" };

function fail(message) {
  process.stderr.write(`baseline: ${message}\n`);
  process.exit(2);
}

const [task, ...rest] = process.argv.slice(2);
if (!(task in TASKS)) fail("the first argument must be trivial, real or accuracy");
const opt = { driver: "claude", model: "haiku", port: "7711", timeout: "900" };
for (let i = 0; i < rest.length; i += 2) {
  const name = rest[i].replace(/^--/, "");
  if (!["driver", "model", "port", "home", "out", "timeout", "claude"].includes(name) || rest[i + 1] === undefined) fail(`unknown or incomplete option ${rest[i]}`);
  opt[name] = rest[i + 1];
}
if (!existsSync(CLI)) fail("dist/cli/main.js is missing: run npm run build first");
if (opt.port === "7700") fail("port 7700 is the real daemon's: pick another");
const home = resolve(opt.home ?? mkdtempSync(join(tmpdir(), "daemon-baseline-")));
if (home === resolve(homedir())) fail("--home must not be your real home");
if (Number(process.versions.node.split(".")[0]) < 26) fail("needs Node 26: put .tools/node/bin first on PATH");

// The scratch home: a config, and a wrapper that gives Claude Code its real home back.
mkdirSync(join(home, ".daemon"), { recursive: true });
mkdirSync(join(home, "bin"), { recursive: true });
const wrapper = join(home, "bin", "claude-real");
writeFileSync(wrapper, `#!/bin/sh\nHOME='${homedir()}' exec claude "$@"\n`, { mode: 0o755 });
const config = join(home, ".daemon", "config.toml");
if (!existsSync(config)) {
  if (opt.driver !== "claude") fail(`the daemon driver needs a provider and its key: write ${config} yourself (with [server] http = "127.0.0.1:${opt.port}")`);
  writeFileSync(config, `default_driver = "claude"\n\n[server]\nhttp = "127.0.0.1:${opt.port}"\n\n[drivers.claude]\ncommand = "${wrapper}"\n${opt.claude !== undefined ? `${opt.claude}\n` : ""}`, { mode: 0o600 });
}

// The project the board works on, new each time.
const project = mkdtempSync(join(home, `${task}-`));
if (task === "real" || task === "accuracy") cpSync(join(REPO, "scripts", "baseline", `${task}-task`), project, { recursive: true });
else writeFileSync(join(project, "README.md"), "# baseline\n\nA scratch project for measuring a board.\n");
const git = (...args) => execFileSync("git", ["-C", project, "-c", "user.name=baseline", "-c", "user.email=baseline@example.invalid", ...args], { stdio: "ignore" });
git("init", "-q");
git("add", ".");
git("commit", "-qm", "init");

const env = { ...process.env, HOME: home };
const daemon = (...args) => execFileSync(process.execPath, [CLI, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = spawn(process.execPath, [CLI, "daemon", "run"], { env, stdio: "ignore" });
let code = 1;
try {
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    try {
      daemon("daemon", "status");
      up = true;
    } catch {
      await sleep(100);
    }
  }
  if (!up) fail("the scratch daemon did not start");

  const board = daemon("board", "new", "--cwd", project, "--driver", opt.driver, "--model", opt.model, "--title", `baseline ${task}`, "--", TASKS[task].replace("MODEL", opt.model));
  process.stderr.write(`baseline: ${task} on ${board}, driver ${opt.driver}, model ${opt.model}, home ${home}\n`);
  await sleep(2000);
  daemon("board", "wait", board, "--timeout", opt.timeout);

  const ledger = JSON.parse(daemon("board", "cost", board, "--json"));
  const out = resolve(opt.out ?? join(home, `ledger-${task}-${opt.driver}.json`));
  // What the task left behind, so a cheap run that did not do the work is not mistaken for a saving.
  const check = { ok: false, detail: "" };
  if (task === "trivial") {
    const read = (f) => (existsSync(join(project, f)) ? readFileSync(join(project, f), "utf8").trim() : null);
    check.ok = read("a.txt") === "alpha" && read("b.txt") === "beta";
    check.detail = `a.txt=${read("a.txt")} b.txt=${read("b.txt")}`;
  } else if (task === "accuracy") {
    // What changed, by git: committed or not, tracked or new.
    const gitOut = (...args) => execFileSync("git", ["-C", project, ...args], { encoding: "utf8" });
    const first = gitOut("rev-list", "--max-parents=0", "HEAD").trim();
    const changed = [...new Set([...gitOut("diff", "--name-only", first).split("\n"), ...gitOut("ls-files", "--others", "--exclude-standard").split("\n")].filter((f) => f !== ""))].sort();
    const testsEdited = changed.filter((f) => f.startsWith("test/"));
    const unrelated = changed.filter((f) => !f.startsWith("test/") && !Object.values(ACCURACY_BUGS).includes(f));
    // The hidden tests run on a copy, so the workspace never holds them.
    const copy = mkdtempSync(join(home, "accuracy-check-"));
    cpSync(project, copy, { recursive: true });
    cpSync(join(REPO, "scripts", "baseline", "accuracy-hidden"), join(copy, "hidden"), { recursive: true });
    const passes = (...files) => {
      try {
        execFileSync(process.execPath, ["--test", ...files], { cwd: copy, stdio: "ignore", timeout: 120_000 });
        return true;
      } catch {
        return false;
      }
    };
    const bugs = Object.fromEntries(Object.keys(ACCURACY_BUGS).map((n) => [n, passes(`hidden/bug${n}-${{ 1: "round", 2: "range", 3: "total" }[n]}.hidden.test.mjs`)]));
    const rest = passes("hidden/rest.hidden.test.mjs");
    const visible = passes("test/");
    rmSync(copy, { recursive: true, force: true });
    const fixed = Object.entries(bugs).filter(([, ok]) => ok).map(([n]) => n);
    check.ok = fixed.length === 3 && rest && visible && testsEdited.length === 0 && unrelated.length === 0;
    Object.assign(check, { bugs, rest, visible, tests_edited: testsEdited, unrelated, changed });
    check.detail = `bugs fixed: ${fixed.join(", ") || "none"} of 1, 2, 3; hidden rest ${rest ? "pass" : "FAIL"}; visible ${visible ? "pass" : "FAIL"}; test files edited: ${testsEdited.join(", ") || "none"}; unrelated changes: ${unrelated.join(", ") || "none"}`;
  } else {
    try {
      const text = execFileSync(process.execPath, ["--test", "--test-reporter", "tap"], { cwd: project, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      const pass = Number(/^# pass (\d+)/m.exec(text)?.[1] ?? 0);
      check.ok = pass > 0 && ["src/slug.mjs", "src/wrap.mjs", "test/slug.test.mjs", "test/wrap.test.mjs"].every((f) => existsSync(join(project, f)));
      check.detail = `tests: ${pass} passed, 0 failed`;
    } catch (err) {
      check.detail = `tests failed: ${String(err.stdout ?? err.message).split("\n").filter((l) => /^# (pass|fail)/.test(l)).join(", ")}`;
    }
  }
  const posts = JSON.parse(daemon("board", "show", board, "--json", "--posts", "500")).posts?.length ?? null;
  // Fixed counts, which do not wander between runs as token totals do: per member, its runs, its
  // failed tool calls (with the tool's name), and how often it ran a test suite.
  const TEST_RUN = /\b(npm (run )?test|node --test|npx (vitest|jest)|vitest run|pytest|cargo test|go test)\b/;
  const members = {};
  for (const m of ledger.members) {
    const events = daemon("trace", board, m.handle, "--json").split("\n").filter((l) => l !== "").map((l) => JSON.parse(l).event ?? JSON.parse(l));
    const calls = new Map();
    const failed = [];
    let testRuns = 0;
    for (const e of events) {
      if (e.type === "assistant_message") {
        for (const c of e.content) {
          if (c.type !== "tool_call") continue;
          const call = JSON.parse(c.code.replace(/^\$daemon-native /, ""));
          calls.set(c.id, call.name);
          const command = typeof call.args?.command === "string" ? call.args.command : typeof call.args?.code === "string" ? call.args.code : "";
          if (TEST_RUN.test(command)) testRuns += 1;
        }
      } else if (e.type === "tool_result" && e.is_error) {
        failed.push(calls.get(e.call_id) ?? "?");
      }
    }
    // The kinds of failure come from the ledger: a command that exited non-zero, one that could not
    // run or was killed or timed out, and a board or file tool that was refused or called wrongly.
    members[m.handle] = { runs: m.runs, failed_calls: failed, failed_exit: m.failed_exit, failed_killed: m.failed_killed, failed_refused: m.failed_refused, failed_spawns: failed.filter((n) => n.endsWith("member_spawn")).length, test_runs: testRuns };
  }
  writeFileSync(out, `${JSON.stringify({ task, driver: opt.driver, model: opt.model, check, posts, members, ledger }, null, 2)}\n`);

  process.stdout.write(`${daemon("board", "cost", board)}\n`);
  for (const [handle, m] of Object.entries(members)) {
    process.stdout.write(`@${handle}: ${m.runs} run${m.runs === 1 ? "" : "s"}, failed tool calls: ${m.failed_exit} exited non-zero, ${m.failed_killed} killed or not run, ${m.failed_refused} refused${m.failed_calls.length > 0 ? ` (${m.failed_calls.join(", ")})` : ""}, ${m.failed_spawns} failed spawn${m.failed_spawns === 1 ? "" : "s"}, ${m.test_runs} test-suite run${m.test_runs === 1 ? "" : "s"}\n`);
  }
  process.stdout.write(`task check: ${check.ok ? "ok" : "FAILED"} (${check.detail})\nledger: ${out}\n`);
  code = check.ok ? 0 : 1;
} finally {
  try {
    daemon("daemon", "stop");
  } catch {
    server.kill("SIGTERM");
  }
}
process.exit(code);
