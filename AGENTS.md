# AGENTS.md: daemon-harness

Instructions for any coding agent working in this repository (Claude Code, Codex, and
daemon-harness's own agents, which read this file into their context).

## What this is

A TypeScript agent harness. A long-lived daemon runs AI agents on boards, and every fact is kept in an
append-only SQLite log, so nothing is lost on a crash. Read `docs/architecture.md` first. It
describes how everything works today.

## Commands

Always put the pinned Node first: `export PATH=$PWD/.tools/node/bin:$PATH` (Node 26).

| Command | Does |
|---|---|
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | Unit and integration tests (vitest), against a fake model server |
| `npm run test:acceptance` | Builds, then checks that a real daemon survives `kill -9`, that one killed while a job runs stops the job's tree at its next start and records its end, that one whose write of a job's end fails stops, exits 1 and records that end at its next start, and that one killed mid-retire leaves no process of the worker and completes the retire |
| `DAEMON_REAL_CLAUDE=1 npx vitest run --config vitest.real.config.ts` | The Claude Code driver against the real `claude` CLI (costs a few cents); run it after changing `src/board/drivers/claude.ts`, `src/board/drivers/claude-plugin.ts`, `src/agent/tools/processes.ts`, or what answers a Claude Code member's Bash (`src/agent/tools/shell.ts`, the shell route of `src/daemon/member-api.ts`), and after changing the session plugin (`src/daemon/session-plugin.ts`), which it loads into a real `claude -p` with `--plugin-dir`. It runs `claude -p` under the user's own `~/.claude` and leaves its session folder and the plugin-store binding there |
| `npm run build` | Builds `dist/`, then writes the build's id into `dist/build.json` (`scripts/stamp-build.mjs`; nothing when the compile fails); the `daemon` command runs `dist/cli/main.js`, which reads that id before it loads the rest, and `daemon daemon upgrade` compares it. A compile by hand (`tsc -p tsconfig.build.json`) writes no id, so `upgrade` skips it unless `--always` |
| `node scripts/baseline.mjs trivial\|real\|accuracy\|accuracy-easy` | Runs one fixed board on a scratch daemon and prints its ledger (failed tool calls by kind, how the shell was used), the share of shell commands that start with `cd`, the board's job counts (started, moved to the background, `job_joined` events, calls that joined, ends sent as a message) and, per member, its runs, failed tool calls and test-suite runs (a few cents); run `trivial` and `real` three times before and after a change that should save tokens and compare medians and the fixed counts. `accuracy` has three workers in worktrees, a brief the code contradicts and a fault only the merged result shows, with an objective check and the cause of each failure; it is an optional benchmark, run only when the user asks, and no change is kept or dropped by its pass rate. `accuracy-easy` is the earlier three-bug task, which every model passes. `trivial`, `real` and `accuracy-easy` are smoke checks that the harness did not break a real board (rule 8) |
| `npm run test:escape` | The stray oracle's test and the escape probes; a known hole is an `it.fails` |
| `npm run release-check` | Typecheck, `npm test`, acceptance and the escape tests, one line per stage and a final PASS or FAIL; `-- --real` adds the real-Claude suite, `-- --baselines` the three smoke boards (`trivial`, `real`, `accuracy-easy`), `-- --baselines --accuracy` the `accuracy` benchmark as well (measured, not a gate; it fails only when it printed no `task check:` line: the baseline crashed or ran no board); a stage that is off is printed as NOT RUN |
| `cd app && npx tsc --noEmit` | Typechecks the desktop app (its tests run with `npm test`) |
| `cd app/src-tauri && cargo test` | Tests the app's Rust side |
| `cd app && npm run e2e` | The app's window tests itself against a running daemon (two model calls) |
| `scripts/install.sh` | The user's own update: pulls `main`, builds, upgrades a running daemon in place (`daemon daemon upgrade`, which waits in the CLI up to 30 minutes for the members' runs to end, is refused while a thread's run is active, and leaves the old daemon running when stopped with Ctrl-C; `--now` cuts the runs) and sets an installed Claude Code plugin up again (`daemon setup claude`). The user runs it. A test runs it, `daemon setup claude`, `daemon daemon upgrade` and `daemon daemon restart` only in a scratch home, never against the user's checkout, `~/.claude` or daemon |

After a change, run `npm run release-check` (typecheck, `npm test`, acceptance, escape tests). All must
pass. A test file that leaves a process running fails (`test/setup/leak-guard.ts`), and so does a run
that leaves an orphan (`test/setup/stray-check.ts`): stop what a test starts. Restart the daemon to use
new code.

## Rules

1. **Keep the docs true.** When you build or change a feature, update in the same change:
   - `docs/architecture.md`: the sections it affects, plus a line in its feature log
   - `docs/desktop-ui.md` when it touches the app or anything the app shows
   - `README.md` when commands or config change
2. **The log is the only memory.**
   - New behaviour is new event types, added to the Zod unions in `src/proto/board.ts`.
   - Events are written through `BoardStore`, in a transaction.
   - Never update or delete log rows. Never keep run state only in memory.
3. **Crash safety must hold.** An interrupted run never moves `board_cursor`. A feature that touches
   runs gets a test that crashes mid-run and checks recovery.
4. **Test with the fake model** (`test/helpers/fake-model.ts`, `enqueueFor`), never a real provider.
5. **Secrets.** `~/.daemon/config.toml` holds API keys: never print it, copy it or commit it.
6. **Git.**
   - Commit only when the user asks.
   - Author commits as `chzhqv <nikitachzhkv@gmail.com>`. A coding agent that wrote the change may add
     itself as co-author with a `Co-Authored-By:` trailer.
7. **Dependencies.** Add one only when it removes real work, and pin its exact version.
8. **The harness does not try to improve model output.** Its job is to deliver every message,
   result, job end and file change to the model correctly and completely, and to start, wait for
   and stop things reliably. Model quality is the model's.
   - Prove a mechanism with deterministic tests (the fake model, the fake Claude, loaded runs),
     never with a real model's pass rate.
   - `trivial`, `real` and `accuracy-easy` are smoke checks. A failed one is a bug only if its
     cause is in the harness: a lost or wrong delivery, a broken tool call, the set-up. A model's
     mistake is recorded and ignored.
   - No task is tuned: no wording change, no new variant, no pass-rate target.
9. **The harness never decides what a model remembers.** It may decide when a member's history is
   compacted (the model writes its own summary), and it must then give the member again everything
   it gave before: after any compaction, Claude Code's own included, and in every new session.
   - Memory is the `MEMORY.md` files that people and members write (`~/.daemon/memory`,
     `<project>/.agents/memory`), and the daemon only delivers them. It keeps no memory store of
     its own and makes no model call of its own to take notes or to judge what matters.
   - There is no sandbox inside the harness. Members act with the user's OS rights; deny rules
     and permission modes are hints, not a boundary.
   - Nothing is added without a measured need. Claude Code compacts its own sessions; the daemon
     gets a compaction pass of its own only once a member's prompt passes 200,000 tokens in real
     use. The logs get no retention, rotation or replay tooling until one is measured to be needed.

## Layout

`src/cli` (the `daemon` command), `src/daemon` (start-up, RPC handler, recovery), `src/board`
(store, fold, runtime, members, hub), `src/agent` (run loop, provider, context, tools), `src/jobs`
(the job engine: every command a member runs, its record and its log), `src/proto`
(schemas), `src/rpc` (JSON-RPC), `test/` (fake model, fake claude, acceptance), `app/` (the Tauri
desktop app: `src/` TypeScript, `src-tauri/` Rust), `docs/`, `research/`.
