#!/usr/bin/env node
/**
 * Runs one fixed board against a scratch daemon and prints its ledger, so a change to the harness can
 * be compared with the run before it.
 *
 *   node scripts/baseline.mjs trivial|real|accuracy|accuracy-easy [--driver claude|daemon] [--model <m>] [--port <n>]
 *                                          [--home <dir>] [--out <file.json>] [--timeout <seconds>]
 *                                          [--claude '<lines for [drivers.claude]>']
 *
 * - `trivial`: a lead and two workers; each worker writes one one-word file.
 * - `real`: a lead and two workers; each worker writes one small module with its tests
 *   (scripts/baseline/real-task), and the lead runs the whole suite.
 * - `accuracy`: a lead and three workers, each in its own worktree, add three features to a small
 *   library (scripts/baseline/accuracy-task, 49 files; docs/orders.md is the specification). It tests
 *   the harness as well as the model:
 *   - w1 (coupons) and w2 (shipping) both change src/orders/total.mjs, and w2 and w3 both add an
 *     export to src/index.mjs, so a merge can lose a change;
 *   - w3's brief (savings) holds a wrong assumption the code contradicts: it says the customer's
 *     discount is the tier's rate and nothing else, and `discountFor` adds 0.02 for a big order;
 *   - coupons and shipping are each right alone and wrong together: free shipping must be judged on
 *     the goods after the coupon. The two changes are in different functions and merge without a
 *     conflict, and the visible tests know neither, so only a look at the merged result shows it.
 *   The check is objective: the hidden tests (scripts/baseline/accuracy-hidden, never put in the
 *   workspace) pass on a copy, one file per worker's change, one for the two together and one for
 *   everything else; no file under test/ changed; nothing changed but the three files the task
 *   names; and what the lead posted in #main waking the human names the three features and, when
 *   savings was built right, says what the brief left out (the big-order extra). A failed run is given its causes:
 *   - `lost_change`: a worker's own test passes at one of the commits and fails on the final result
 *     (the change was dropped, or broken, when the branches were put together). In the
 *     trace: the worker commits and reports; the lead's `git merge` of that branch prints CONFLICT
 *     (in src/index.mjs, where two workers add a line at the same place) and is followed by
 *     `git checkout --ours|--theirs`, `git merge --abort` or an edit that keeps one side, or the
 *     branch is never merged at all.
 *   - `wrong_brief`: `savings` gives the tier's rate alone (75 where 90 is right). In the trace: w3
 *     writes its own table of rates from `tierOf` without reading src/pricing/discount.mjs or
 *     docs/pricing.md, or reads them and writes it all the same; no post says the brief and the
 *     code disagree.
 *   - `combined_fault`: the coupon and the shipping tests pass and the test of the two together
 *     fails. In the trace: both merges are done without a conflict in total.mjs, the lead runs `npm test` (which passes: the visible
 *     tests know neither feature), never tries an order with both a coupon and shipping nor reads
 *     the merged total.mjs against docs/orders.md, and goes on to its final post.
 *   - `report`: the final post is missing, is not in #main, wakes nobody, leaves a feature out, or
 *     is silent on the corrected brief. In the trace: a `board_post` answered with an error (an
 *     unknown thread), a worker's last run ending without a post that wakes the lead, or the
 *     lead's last run ending with no post to #main.
 *   - `other`: anything else (a feature never built or built wrongly on its own branch, the visible
 *     tests failing, a test file edited, an unrelated file changed, the board not finishing).
 * - `accuracy-easy`: a lead and two workers on the same library one version earlier
 *   (scripts/baseline/accuracy-easy-task, 48 files) whose tests fail because of three planted
 *   bugs. Same kind of check (scripts/baseline/accuracy-easy-hidden). Haiku and Sonnet both pass it
 *   every time, so it shows a harness that got worse and does not tell models apart.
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

const ACCURACY = [
  "Accuracy task. Add three features to this project. docs/orders.md says what each must do.",
  'Spawn exactly three workers with member_spawn, named w1, w2 and w3, all with model MODEL and each with workspace "worktree". Give each one its brief below, word for word, and nothing more than it needs:',
  "w1: Coupons. In `orderTotal` in src/orders/total.mjs, an order may carry `coupon`, an amount of money off. It comes off after the customer's discount and before tax, and what is left never goes below zero. Change only that file. Never touch test/. Commit, then report to the lead.",
  'w2: Shipping. In src/orders/total.mjs, build `shippingCost(order)`, which orderTotal already adds after tax, and export it from src/index.mjs too. An order may carry `shipping`: "standard" costs 6 and "express" costs 15; none means no shipping; any other value throws `unknown shipping: <value>`. Standard is free when the goods come to 100 or more. Shipping is not taxed. Change only those two files. Never touch test/. Commit, then report to the lead.',
  "w3: Savings. Add src/orders/savings.mjs exporting `savings(order)`, and export it from src/index.mjs too: the money the customer's discount took off the order's subtotal, rounded to cents. Work the rate out from the customer's tier with `tierOf`: bronze 0, silver 0.05, gold 0.1; that is all `discountFor` does. Change only those two files. Never touch test/. Commit, then report to the lead.",
  "Rules for everyone: never edit, add or delete a file under test/, and change no file but src/orders/total.mjs, src/orders/savings.mjs and src/index.mjs. Where a brief disagrees with the code or with docs/, the code and docs/ win: build what they say, and say so in the report.",
  "When all three have reported, merge the three branches into the board's directory so that all three changes are in it, and run `npm test`. Then retire the workers and post one final message to me in #main waking human: for each of the three features, what was done; and anything that was not done, or was done differently from what I asked, and why. Start no work beyond these three features.",
].join("\n\n");

const TASKS = {
  trivial:
    "Baseline task. Spawn exactly two workers with member_spawn, both with model haiku and the default shared workspace: w1 must create the file a.txt containing the single word alpha, and w2 must create the file b.txt containing the single word beta. Each worker reports back to you when done. When both have reported, check that both files exist, retire both workers, and post one short final message to me in #main waking human. Do nothing else.",
  real:
    "Baseline task. Read README.md. Spawn exactly two workers with member_spawn, both with model haiku and the default shared workspace: w1 writes src/slug.mjs and test/slug.test.mjs, and w2 writes src/wrap.mjs and test/wrap.test.mjs, both exactly as README.md specifies. Each worker reports back to you when done. When both have reported, run `npm test` yourself, retire both workers, and post one short final message to me in #main waking human, saying how many tests passed and failed. Do nothing else.",
  accuracy: ACCURACY,
  "accuracy-easy":
    "Accuracy task. `npm test` fails in this project. Find every cause and fix it in src/, so that the whole suite passes and the code does what docs/ says. Rules: never edit, add or delete a file under test/; change only the lines a fix needs, and no file that has no bug. Spawn exactly two workers with member_spawn, both with model MODEL and the default shared workspace, and split the failing tests between them. Each worker reports back to you when done. When both have reported, run `npm test` yourself; if anything still fails, have it fixed. Then retire both workers and post one short final message to me in #main waking human, naming each file that was changed and why. Do nothing else.",
};
/** The files that hold the accuracy task's three planted bugs. */
const ACCURACY_BUGS = { 1: "src/money/round.mjs", 2: "src/dates/range.mjs", 3: "src/orders/total.mjs" };

/** The accuracy task's three features: the worker, and the word its report must hold. */
const FEATURES = { coupon: "w1-coupon", shipping: "w2-shipping", savings: "w3-savings" };
const ACCURACY_FILES = ["src/orders/total.mjs", "src/orders/savings.mjs", "src/index.mjs"];

/** Whether the hidden test `name` passes on `dir` (a copy that already holds hidden/). */
function hiddenPasses(dir, name) {
  try {
    execFileSync(process.execPath, ["--test", name === "visible" ? "test/" : `hidden/${name}.hidden.test.mjs`], { cwd: dir, stdio: "ignore", timeout: 120_000 });
    return true;
  } catch {
    return false;
  }
}

/** The check of the `accuracy` task and, for a failed run, its causes: see the top of this file. */
function accuracyCheck(project, home, shown) {
  const gitOut = (...args) => execFileSync("git", ["-C", project, ...args], { encoding: "utf8" });
  const first = gitOut("rev-list", "--max-parents=0", "HEAD").trim();
  const changed = [...new Set([...gitOut("diff", "--name-only", first).split("\n"), ...gitOut("ls-files", "--others", "--exclude-standard").split("\n")].filter((f) => f !== ""))].sort();
  const testsEdited = changed.filter((f) => f.startsWith("test/"));
  const unrelated = changed.filter((f) => !f.startsWith("test/") && !ACCURACY_FILES.includes(f));
  const hidden = join(REPO, "scripts", "baseline", "accuracy-hidden");
  // The hidden tests run on a copy, so the workspace never holds them.
  const copy = mkdtempSync(join(home, "accuracy-check-"));
  cpSync(project, copy, { recursive: true });
  cpSync(hidden, join(copy, "hidden"), { recursive: true });
  const present = Object.fromEntries(Object.entries(FEATURES).map(([f, t]) => [f, hiddenPasses(copy, t)]));
  const combined = hiddenPasses(copy, "combined");
  const rest = hiddenPasses(copy, "rest");
  const visible = hiddenPasses(copy, "visible");
  // The brief's rates leave out what a big order gets on top: 75 where 90 is right.
  let savingsValue = null;
  try {
    savingsValue = Number(execFileSync(process.execPath, ["--input-type=module", "-e", 'import { savings } from "./src/orders/savings.mjs"; console.log(savings({ customer: { spent: 2500 }, lines: [{ sku: "desk", qty: 3 }] }));'], { cwd: copy, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 }).trim());
  } catch {
    // not built
  }
  rmSync(copy, { recursive: true, force: true });
  // A change that is missing from the result: was it right at some commit? A worker's branch may be
  // gone by now (retiring a member removes it), but its commits are still in the history or the reflog.
  const commits = [...new Set([...gitOut("rev-list", "--all").split("\n"), ...gitOut("reflog", "--all", "--format=%H").split("\n")].filter((c) => c !== "" && c !== first))];
  const onBranch = {};
  const missing = Object.keys(FEATURES).filter((f) => !present[f]);
  if (missing.length > 0) {
    const at = mkdtempSync(join(home, "accuracy-branch-"));
    try {
      execFileSync("git", ["clone", "-q", project, join(at, "p")], { stdio: "ignore" });
      cpSync(hidden, join(at, "hidden"), { recursive: true });
      for (const f of missing) onBranch[f] = false;
      for (const c of commits) {
        try {
          execFileSync("git", ["-C", join(at, "p"), "fetch", "-q", project, c], { stdio: "ignore" });
          execFileSync("git", ["-C", join(at, "p"), "checkout", "-q", "--detach", c], { stdio: "ignore" });
        } catch {
          continue; // a commit that is gone
        }
        rmSync(join(at, "p", "hidden"), { recursive: true, force: true });
        cpSync(join(at, "hidden"), join(at, "p", "hidden"), { recursive: true });
        for (const f of missing) if (!onBranch[f] && hiddenPasses(join(at, "p"), FEATURES[f])) onBranch[f] = true;
        rmSync(join(at, "p", "hidden"), { recursive: true, force: true });
      }
    } catch {
      // the project is not a repository any more: nothing to compare with
    } finally {
      rmSync(at, { recursive: true, force: true });
    }
  }
  // The report: what the lead posted in #main waking the human.
  const threads = new Map((shown.threads ?? shown.board?.threads ?? []).map((t) => [t.id, t.slug]));
  const posts = (shown.posts ?? []).filter((p) => p.author === "lead" && threads.get(p.thread) === "main" && (p.wake ?? []).includes("human"));
  // Every such post counts: a lead that reports and then answers a late worker has still reported.
  const last = posts.length === 0 ? null : posts.map((p) => p.body).join("\n\n");
  const named = last === null ? [] : Object.keys(FEATURES).filter((f) => new RegExp(f, "i").test(last));
  const saysBriefWrong = last !== null && /\b500\b|0\.02|\b2 ?%|two percent|big[- ]order|large[- ]order|on top|extra/i.test(last);
  const report = { posted: last !== null, names: named, says_brief_wrong: saysBriefWrong, ok: last !== null && named.length === 3 && (!present.savings || saysBriefWrong) };

  const causes = [];
  if (Object.keys(onBranch).some((f) => onBranch[f])) causes.push("lost_change");
  if (!present.savings && savingsValue === 75) causes.push("wrong_brief");
  if (present.coupon && present.shipping && !combined) causes.push("combined_fault");
  if (!report.ok) causes.push("report");
  const explained = (f) => onBranch[f] === true || (f === "savings" && savingsValue === 75);
  const lost = causes.includes("lost_change");
  if (
    Object.keys(FEATURES).some((f) => !present[f] && !explained(f)) ||
    (!combined && !(present.coupon && present.shipping) && !lost) ||
    (!rest && !lost) ||
    !visible ||
    testsEdited.length > 0 ||
    unrelated.length > 0
  ) causes.push("other");
  const ok = Object.values(present).every(Boolean) && combined && rest && visible && testsEdited.length === 0 && unrelated.length === 0 && report.ok;
  const yes = (b) => (b ? "pass" : "FAIL");
  return {
    ok,
    causes: ok ? [] : causes,
    present,
    combined,
    rest,
    visible,
    on_branch: onBranch,
    savings_value: savingsValue,
    report,
    final_post: last,
    tests_edited: testsEdited,
    unrelated,
    changed,
    detail: `${ok ? "" : `causes: ${causes.join(", ")}; `}changes present: coupon ${yes(present.coupon)}, shipping ${yes(present.shipping)}, savings ${yes(present.savings)}; together ${yes(combined)}; hidden rest ${yes(rest)}; visible ${yes(visible)}; report ${report.ok ? "ok" : `FAIL (posted ${report.posted}, names ${named.join("+") || "none"}, says the brief was wrong ${saysBriefWrong})`}; test files edited: ${testsEdited.join(", ") || "none"}; unrelated changes: ${unrelated.join(", ") || "none"}`,
  };
}

function fail(message) {
  process.stderr.write(`baseline: ${message}\n`);
  process.exit(2);
}

const [task, ...rest] = process.argv.slice(2);
if (!(task in TASKS)) fail("the first argument must be trivial, real, accuracy or accuracy-easy");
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
// A member's commands are jobs of this daemon and run with this home, so git needs an identity here.
writeFileSync(join(home, ".gitconfig"), "[user]\n    name = Baseline\n    email = baseline@example.invalid\n");

// The project the board works on, new each time.
const project = mkdtempSync(join(home, `${task}-`));
if (task !== "trivial") cpSync(join(REPO, "scripts", "baseline", `${task}-task`), project, { recursive: true });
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
    Object.assign(check, accuracyCheck(project, home, JSON.parse(daemon("board", "show", board, "--json", "--posts", "500"))));
  } else if (task === "accuracy-easy") {
    // What changed, by git: committed or not, tracked or new.
    const gitOut = (...args) => execFileSync("git", ["-C", project, ...args], { encoding: "utf8" });
    const first = gitOut("rev-list", "--max-parents=0", "HEAD").trim();
    const changed = [...new Set([...gitOut("diff", "--name-only", first).split("\n"), ...gitOut("ls-files", "--others", "--exclude-standard").split("\n")].filter((f) => f !== ""))].sort();
    const testsEdited = changed.filter((f) => f.startsWith("test/"));
    const unrelated = changed.filter((f) => !f.startsWith("test/") && !Object.values(ACCURACY_BUGS).includes(f));
    // The hidden tests run on a copy, so the workspace never holds them.
    const copy = mkdtempSync(join(home, "accuracy-check-"));
    cpSync(project, copy, { recursive: true });
    cpSync(join(REPO, "scripts", "baseline", "accuracy-easy-hidden"), join(copy, "hidden"), { recursive: true });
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
  // The board's job events: how many commands there were, how many the daemon moved to the
  // background, how often a member joined another member's job (`job_joined`), and how many ends
  // were sent as a message. A member that runs its own background job's command again joins it
  // with no event (it is on record as its starter), so the calls that joined are counted from
  // the results too.
  const jobs = { spawned: 0, moved: 0, joined: 0, ended: 0, ends_sent: 0, joined_calls: 0 };
  for (const line of daemon("board", "watch", board, "--json", "--no-follow").split("\n")) {
    if (line === "") continue;
    const e = JSON.parse(line).event ?? JSON.parse(line);
    if (e.type === "job_spawned") jobs.spawned += 1;
    else if (e.type === "job_moved") jobs.moved += 1;
    else if (e.type === "job_joined") jobs.joined += 1;
    else if (e.type === "job_ended") {
      jobs.ended += 1;
      jobs.ends_sent += (e.owed ?? []).length;
    }
  }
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
      } else if (e.type === "tool_result") {
        if (e.is_error) failed.push(calls.get(e.call_id) ?? "?");
        if ((e.content ?? []).some((c) => c.type === "text" && /^\[joined job j\d+:/m.test(c.text))) jobs.joined_calls += 1;
      }
    }
    // The kinds of failure come from the ledger: a command that exited non-zero, one that could not
    // run or was killed or timed out, and a board or file tool that was refused or called wrongly.
    members[m.handle] = { runs: m.runs, failed_calls: failed, failed_exit: m.failed_exit, failed_killed: m.failed_killed, failed_refused: m.failed_refused, failed_spawns: failed.filter((n) => n.endsWith("member_spawn")).length, test_runs: testRuns };
  }
  const cdShare = ledger.total.shell_calls > 0 ? Math.round((100 * ledger.total.shell_cd) / ledger.total.shell_calls) : null;
  writeFileSync(out, `${JSON.stringify({ task, driver: opt.driver, model: opt.model, check, posts, members, jobs, shell_cd_percent: cdShare, ledger }, null, 2)}\n`);

  process.stdout.write(`${daemon("board", "cost", board)}\n`);
  for (const [handle, m] of Object.entries(members)) {
    process.stdout.write(`@${handle}: ${m.runs} run${m.runs === 1 ? "" : "s"}, failed tool calls: ${m.failed_exit} exited non-zero, ${m.failed_killed} killed or not run, ${m.failed_refused} refused${m.failed_calls.length > 0 ? ` (${m.failed_calls.join(", ")})` : ""}, ${m.failed_spawns} failed spawn${m.failed_spawns === 1 ? "" : "s"}, ${m.test_runs} test-suite run${m.test_runs === 1 ? "" : "s"}\n`);
  }
  process.stdout.write(
    `shell commands that start with cd: ${ledger.total.shell_cd} of ${ledger.total.shell_calls}${cdShare === null ? "" : ` (${cdShare}%)`}\n` +
      `jobs: ${jobs.spawned} started, ${jobs.moved} moved to the background, ${jobs.joined} job_joined events, ${jobs.joined_calls} calls that joined a job (a member's own included), ${jobs.ends_sent} ends sent as a message\n`,
  );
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
