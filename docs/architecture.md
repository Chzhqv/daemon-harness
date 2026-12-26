# daemon-harness architecture

How daemon-harness works today. Update this file whenever a feature lands (see the feature log at
the end and the rule in `AGENTS.md`).

## 1. The idea in one paragraph

daemon-harness runs AI coding agents in a long-lived background process, **the daemon**. You talk to it
with short-lived commands (`daemon ...`) over a Unix socket. Agents work on **boards**: a group chat
with rooms (threads), where the human, a lead agent and its workers talk through posts. Every fact is
written to an append-only log in SQLite before anyone is told. So a crash, a reboot or a closed
terminal loses nothing: on restart the daemon reads the log and carries on.

```
 daemon CLI ──JSON-RPC over Unix socket──▶ daemon (one process)
 (short-lived)                              ├─ BoardHub ─ BoardRuntime per board
                                            │     └─ runs: runLoop ─▶ model provider (OpenRouter, ...)
                                            ├─ ThreadRegistry (milestone-1 single-agent threads)
                                            └─ BoardStore ─▶ ~/.local/state/daemon-harness/daemon.db
```

Rules everything else follows:

- **The daemon owns runs.** A client never holds a run. Closing a client never stops one.
- **The log is the only memory.** Each model call is rebuilt from the log, never from state kept in
  memory between calls.
- **Commit first, then tell.** Events are written in a transaction. Listeners (subscriptions, the
  scheduler) hear of them only after the commit.
- **Nothing reaches the board implicitly.** An agent's final reply is private, and only `board_post`
  publishes.

## 2. Module map (`src/`)

| Folder      | File                                                               | Job                                                                                                 |
| ----------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `cli/`    | `main.ts`                                                        | The entry: reads the build's id, then loads `cli.ts` (`import()`)                                    |
|             | `cli.ts`                                                         | Parses `daemon ...` commands; `daemon daemon run` *is* the daemon                             |
|             | `board.ts`, `commands.ts`, `monitor.ts`, `connect.ts`      | Board, thread and daemon commands (`daemon daemon restart` and `upgrade` among them); live `--follow` output    |
|             | `export.ts`                                                      | `daemon board export`: a board's events and ledger as one Markdown document (pure)                 |
|             | `jobs.ts`, `setup.ts`, `service.ts`                                            | The human's job commands (`daemon job`); `daemon setup claude`, which installs the session plugin for the user |
|             | `notify.ts`                                                      | `daemon notify test`: runs `[notify] command` once with a made-up notice, in front of the human |
|             | `backup.ts`                                                      | `daemon backup`: a checked copy of `daemon.db`, the list of copies and the check of one; it talks to no daemon |
|             | `doctor.ts`                                                      | `daemon doctor`: the checks of this install, each a function of injected facts, and their lines |
|             | `completion.ts`                                                  | Tab completion: the table of every command line, the bash script written from it (`daemon completion bash`), and the board ids it asks for (`daemon __complete boards`) |
|             | `completion.ts`                                                  | Tab completion: the table of every command line, the bash script written from it (`daemon completion bash`), and the board ids it asks for (`daemon __complete boards`, `daemon __complete archived`) |
| `daemon/` | `main.ts`                                                        | Start-up: lock, socket, recovery, then serving; shutdown; an upgrade's exec in place (`execInPlace`) |
|             | `pin.ts`                                                         | The `js` tool's QuickJS, copied per build into the state folder at the start                       |
|             | `handler.ts`                                                     | Maps each JSON-RPC method to the hub/registry                                                       |
|             | `http.ts`, `tokens.ts`                                           | The network door (`POST /rpc`, `/ws`) and its owner and member tokens                               |
|             | `member-api.ts`, `session.ts`, `session-plugin.ts`               | The member API (a member's own process; the human's own Claude Code session, with the owner token); a session's attach; the session plugin's files |
|             | `lock.ts`, `orphans.ts`, `recovery.ts`                       | Single-instance lock; the start-up sweep that stops what a dead daemon's jobs and runs left, and reports each job; thread recovery |
|             | `notify.ts` | Notifications for the human: on the desktop (`notify-send`), and through a command of their own (`[notify] command`) |
|             | `notify.ts` | Desktop notifications for the human (`notify-send`) |
|             | `power.ts` | The sleep inhibitor held while members work (`[power] keep_awake`, `systemd-inhibit`) |
|             | `registry.ts`, `thread.ts`, `subscription.ts`, `derive.ts` | Milestone-1 threads (one agent, one prompt, JSONL log)                                              |
| `board/`  | `store.ts`                                                       | **BoardStore**: the SQLite database. Every write goes through here                            |
|             | `fold.ts`                                                        | **BoardFold**: pure replay of board events into "who is where" and the dossier, plus `deliverable()` |
|             | `board.ts`                                                       | **BoardRuntime**: rules for post, pin, spawn, retire, wake and wait; starts and settles runs; moves cursors |
|             | `holds.ts` | **Holds**: the members on hold after a usage limit, and when each hold ends |
|             | `member.ts`                                                      | What a member is told: its prompt (`memberPrompt`), a post given whole or as a headline and fitted into a wake (`wakeTier`, `fitWakePosts`), the board's dossier, threads and members (`boardSections`, `dossierText`), and its board tools (`memberTools`) |
|             | `drivers/claude.ts`, `drivers/claude-plugin.ts`, `errors.ts`     | The Claude Code driver (`claude -p` per run) and the member plugin it starts with; `BoardError`, kept apart to avoid an import cycle |
|             | `hub.ts`                                                         | **BoardHub**: every loaded board; model resolution from config; the drain before a restart or an upgrade, its note and the `[restart]` posts after it |
|             | `slots.ts` | **RunSlots**: the cap on runs at once over every board, and the queue for a slot |
|             | `ledger.ts`                                                      | **The ledger**: each run's calls, tokens, cost and time, read from the traces                 |
|             | `usage.ts`                                                       | **Usage**: tokens, cost and prompt-cache use over every board, by driver, model, board and day |
|             | `attention.ts`                                                   | **What waits for the human** on a board: unanswered posts that woke them, members on hold    |
|             | `recap.ts`                                                       | **The recap**: what a board did in a window of time and its state now, read from its log and the window's trace rows |
|             | `changes.ts` | What a member's branch and worktree changed: commits and files, read from git for `board.changes` |
|             | `worktree.ts` | Members' git worktrees: made, tidied, and what is left of each for `board.branches`, with whether its branch would merge (`mergeCheck`) |
|             | `changes.ts` | What a member's branch and worktree changed: commits and files, read from git for `board.changes`, and one file's diff for `board.diff` |
| | `sql.ts` | **board_sql**: read-only SQL over one board, in a worker thread with a time limit |
| | `search.ts` | **Search**: a searched text as the pattern SQLite is given, and the one-line snippet of a post around the match |
|             | `subscription.ts`                                                | **LogPump**: gapless live streaming of events to clients                                      |
| `agent/`  | `loop.ts`                                                        | **runLoop**: model call, tool calls, repeat; retries, fallback, compaction                    |
|             | `provider.ts`                                                    | Streaming OpenAI-compatible Chat Completions client (no SDK)                                        |
|             | `context.ts`                                                     | Rebuilds the model's messages from the log; fixed prompt texts                                      |
|             | `project.ts`                                                     | Reads project context: environment, `AGENTS.md`, skills, memory, `@refs`                        |
|             | `tools/`                                                         | Native tools: `read`, `write`, `edit`, `shell` (a job of the job engine); `js.ts`: the `js` script tool; `processes.ts`: process trees, records and `stopTree` |
| `jobs/`   | `jobs.ts`, `log.ts`                                              | **The job engine**: every command the daemon runs for a member is a job, with one way to start, wait for and stop it; each job's size-limited output file |
| `desktop/` | `desktop.ts`                                                    | **Desktop**: screenshots, windows, mouse and keyboard over X11; the one-holder lock                 |
| `proto/`  | `board.ts`, `events.ts`, `rpc.ts`, `ids.ts`                | Zod schemas: board, trace and thread events; RPC methods and errors                                 |
| `rpc/`    | `server.ts`, `client.ts`, `framing.ts`, `unix.ts`          | JSON-RPC 2.0, newline-framed, over a 0600 Unix socket                                               |
| `store/`  | `event-log.ts`, `thread-dir.ts`                                | Milestone-1 thread logs (fdatasynced JSONL)                                                         |
|             | `config.ts`, `paths.ts`, `version.ts`                        | `~/.daemon/config.toml`; state paths; version, and the build's id (`buildString()`, read from `dist/build.json`) |

**The desktop app (`app/`)** is a separate package. It holds no board logic: it calls the same RPC
methods as the CLI, over the network door.

| Path | Job |
| --- | --- |
| `app/src-tauri/src/main.rs` | Tauri 2 shell: opens the window; `connection` (reads `[server] http` and the token file), `list_dirs` (folders for the picker) and `e2e_report` (self-test only) |
| `app/src/api.ts` | `Daemon`: calls over `POST /rpc`; live views over one WebSocket, each resuming from its last seq after a reconnect |
| `app/src/main.ts`, `style.css` | The screens: what waits for the human ("Waiting for you", with its count in the window's title), boards, threads, feed, composer with wake chips, later posts (dialog and strip), members (add, retire), a member's live diary; the right column's open tab, and the calls and timers that read the Cost, Jobs and Branches tabs; the search field and its results; the Usage dialog's button, range and reads |
| `app/src/panels.ts` | The right column's tab bar and its Cost, Jobs and Branches tabs, and the Usage dialog, built from what `board.cost`, `job.list`, `job.read`, `board.branches`, `board.changes`, `board.diff` and `board.usage` returned; `put` brings the column or the dialog up to date in place, changing only what differs (unit-tested against a stand-in for the DOM) |
| `app/src/folders.ts` | The folder picker: walk folders, filter, choose |
| `app/src/dom.ts` | The tiny `h()` element helper the screens share |
| `app/src/view.ts` | Pure helpers: trace events as plain lines, cost, model labels, default wake, breadcrumbs, list multi-select; for what waits for the human: an item's line, "ago", the count per board, the `through` per board of "Seen all", who an answer to a waiting post wakes, the window title; a board's ledger and jobs as the Cost and Jobs tabs word them: durations, shares, the order, the cut at 50, a job's state, a log's end; a member's branch, whether it would merge, what it changed and one file's diff, as the Branches tab words them, and the question about a file that goes into the composer; the search's marks in a snippet and its arrow keys (unit-tested) |
| `app/src/pins.ts` | Pure helpers for a post's marks and the dossier: what a `posted` or `pin_changed` event changes in the loaded posts (the fold's rules; its test holds them to `BoardFold` over one history), which posts are the dossier, where a thread's feed starts, where a post can be shown (unit-tested) |
| `app/src/later.ts` | Pure helpers for later posts: durations and local times by the CLI's rules, the check of the dialog's fields, the strip's label and rows (unit-tested) |
| `app/src/usage.ts` | Pure helpers for the Usage dialog: the ranges and their start by the CLI's rule, the calendar and the bar heights, the shares that sum to 100, the rows with the rest summed, the CLI's words for what started a run and for the time between calls (unit-tested; its test holds the range's start and those words to the CLI) |
| `app/scripts/start.sh` | `npm start`: starts the daemon if needed, then the window |
| `app/src/e2e.ts`, `app/scripts/e2e.sh` | The self-test that drives the real window against the real daemon (`DAEMON_APP_E2E=1`) |

## 3. Where state lives

| Path                                              | What                                                                                  |
| ------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `~/.daemon/config.toml`                         | Providers, API keys, default model, fallback, effort, tiers (mode 0600, never commit) |
| `~/.local/state/daemon-harness/daemon.db`       | Boards: one SQLite database (WAL, `synchronous=FULL`)                               |
| `~/.local/state/daemon-harness/daemon.sock`     | The socket clients connect to (0600)                                                  |
| `~/.local/state/daemon-harness/member.sock`     | The member API, for a member's own process (0600)                                    |
| `~/.local/state/daemon-harness/daemon.log`      | Daemon log: start, stop, recovery, an upgrade's exec in place; a daemon that `daemon daemon restart` or `daemon daemon upgrade` started also appends its output here |
| `~/.local/state/daemon-harness/threads/t<id>/`  | Milestone-1 thread logs                                                               |
| `~/.local/state/daemon-harness/process-groups/` | Records of running jobs and Claude Code runs, so a crash's orphans can be killed |
| `~/.local/state/daemon-harness/jobs/`           | The output of each job: `b<board>/j<n>.log` (`t<thread>/` for a milestone-1 thread), mode 0600, at most 8 MiB each; removed when every member that started or joined the job was given the whole output, and all of a board's when the board is archived |
| `~/.local/state/daemon-harness/worktrees/`      | Git worktrees of members spawned with `workspace: "worktree"`: `b<board>/<handle>`   |
| `~/.local/state/daemon-harness/token`           | The owner token (mode 0600), made at the daemon's start when missing: the HTTP/WebSocket door and the human's own Claude Code session use it |
| `~/.local/state/daemon-harness/restart.json`    | The note a restart or an upgrade leaves the next daemon (mode 0600): whose runs it cut and whose jobs it stopped. The next start reads it, deletes it and tells those members (section 6, The restart and the upgrade) |
| `~/.local/state/daemon-harness/builds/<build>/` | What a build pins at the daemon's start: `quickjs/node_modules/`, the `js` tool's QuickJS (section 7, the `js` tool). The daemon that holds the lock removes every other build's folder |
| `~/.local/state/daemon-harness/plugins/`        | `b<board>-<handle>/`: the member plugin of a Claude Code member, written at each run and removed at its retire; `claude/`: the session plugin as a local marketplace, written by `daemon setup claude` |
| `~/.local/state/daemon-harness/screens/`        | Desktop screenshots, the last 10 per member: `b<board>-<handle>-<n>.png`              |
| `~/.local/state/daemon-harness/backups/`        | Copies of `daemon.db` written by `daemon backup`: `daemon-YYYYMMDD-HHMMSS.db` (folder 0700, files 0600), the newest 5 unless `--keep` says otherwise (section 7, Backup) |
| `~/.daemon/skills/`, `~/.daemon/memory/`      | The user's own skills and memory, read into agent context                             |

## 4. The database (`daemon.db`)

Two **logs**, which are the truth, and **projections**: ready-made tables written in the same
transaction so they can never disagree with the logs.

| Table                     | Kind       | Holds                                                                                     |
| ------------------------- | ---------- | ----------------------------------------------------------------------------------------- |
| `board_events`          | log        | Every board fact, numbered `seq` 1, 2, 3... per board                                   |
| `trace_events`          | log        | Every private fact of one member (its "diary"), numbered per member                       |
| `boards`                | projection | One row per board: cwd, project root, `head_seq`                                        |
| `threads`               | projection | Rooms: `#main` (id 1: human and lead), `#general` (id 2: everyone), and topic threads |
| `members`               | projection | Agents: permission, owner, model options, retired state, **`board_cursor`**       |
| `posts`, `post_wakes` | projection | Posts and who each one woke                                                               |
| `meta`                  |            | Schema version (1)                                                                        |

**Board events:** `created`, `thread_created`, `thread_participants_added`, `thread_archived` and
`thread_reopened` (section 7, Thread archive), `thread_renamed` (a thread's title, `null` clears it:
section 7, The thread tool), `member_added`, `member_retired`, `posted`,
`pin_changed` (section 7, The dossier), `archived`, `restored`, `budget_set` and `budget_reached`
(section 7, Budget and run cap), `human_seen` (section 7, What waits for the human), `branch_merged` (section 7, A merge the human
asks for), `recipe_set`, `branches_check_started` and `branches_checked`
(section 7, Recipes and the check of the branches), the wait events and the later post events (both
below), and the job events:

| Type          | Meaning                                                                                                    |
| ------------- | ---------------------------------------------------------------------------------------------------------- |
| `job_spawned` | A command was started as job `j<n>` (numbered per board): owner, command (cut at 1,000 characters), cwd, leader pid and start time, log file, whether its caller waits for it, the time limit asked for |
| `job_moved`   | A waited job went to the background: `wait_cut` (its caller's wait ran out) or `caller_gone`; from here it has no default time limit |
| `job_joined`  | Another member ran the same command in the same folder while this job ran in the background, and waits for it too |
| `job_stop`    | Someone is stopping the job: who, why, and whether it is a timeout. Written before the first signal |
| `job_ended`   | The job is over and its tree is gone. Readable by itself: owner, command, cwd, how it ended (`exited`, `signalled`, `stopped`, `timed_out`, `lost`), exit code, signal, who stopped it and why, its time, the last 20 lines of its output (at most 4 KiB), the log file if it was kept, the members whose wait was given the result (`delivered_to`; empty: nobody), the members that are sent its end as a message (`owed`), and any process that could not be stopped |
| `job_delivered` | A member was given a job's end after it had ended, by asking for it (`job_wait`, or a stop of a job that was over): it is not sent the end again |

One job event wakes: a `job_ended` is `deliverable()` to each member in its `owed` list that was
not given the end since (`job_delivered`). `owed` is written by the engine: for a job that ended
in the background, its starter and each member that joined, less those in `delivered_to`; empty
for a job that never left the foreground, whose end its starter's own call has; and everyone the
job concerned for a job whose end a restart recorded. When the job ended by itself (not `stopped` or
`timed_out`) after its starter retired, the board adds the first active member up the starter's
owner chain, past retired ones, unless it is a client with no driver; that member's message says
whose job it was. The other job events wake nobody: they move a board's `head_seq` and are skipped
by cursors.

The wait events (section 5, step 2):

| Type          | Meaning |
| ------------- | ------- |
| `wait_armed`  | A member passed with `await`: the members it waits for, and its time limit in ms (`timeout_ms`; null: none). It replaces the member's wait that was armed |
| `wait_ended`  | The wait is over, written once: `met` (every member it waited for had stopped), `timed_out` (the limit passed first; `working` lists who still worked), `woken` (something it does not wait for woke it) or `passed` (it passed again without `await`) |

A `wait_ended` that is `met` or `timed_out` is `deliverable()` to its member, and wakes it at once;
the other wait events wake nobody.

The later post events (section 7, Later posts):

| Type              | Meaning |
| ----------------- | ------- |
| `later_set`       | The human set a post for later, numbered per board (`later`): its thread, text (`body`) and wake list, each settled as for a post made then, its first time in ms since the epoch (`due_ms`), its interval in ms (`every_ms`; null: it is posted once), and who set it (`by`) |
| `later_fired`     | Later post `later` was posted for the slot `slot_ms`: `post` is the seq of the `posted` event, which is written directly before it in the same transaction |
| `later_cancelled` | Later post `later` is over without a further post: `by` the human, or by `system` when it could not be posted |

None of the three wakes anybody: the post that is made of a later post wakes as any post does.

The dossier (section 7, The dossier): a `posted` event may carry `pinned: true` (pinned as it was
posted) and `supersedes` (the seq of an earlier post it replaces), and `pin_changed` (`target`,
`pinned`, `by`) pins or unpins a post after it was posted. A `pin_changed` wakes nobody: each
member is given the dossier at its next run.

**Trace events:**

| Type                  | Meaning                                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------------------------- |
| `run_started`       | A run began; it covers board posts `from_board_seq..to_board_seq`; trigger `notified` or `resumed`      |
| `context`           | Text put into the model's view. `kind`: `environment`, `instructions`, `skills`, `memory`, `dossier`, `threads`, `roster`, `job_end`, `wake`, `claude_session` |
| `wake_sections`     | What a run's start (`at: "start"`) or an inbox delivery (`at: "inbox"`) gave, by section: each one's name (`dossier`, `threads`, `roster`, `job j<n>`, `interrupted`, `wait`, `posts`, `files`) and size in bytes, their sum (`bytes`), and how the posts since the cursor were given (`bodies`, `headlines`, `noted` in the closing note, `other_threads` left out) |
| `assistant_message` | One model reply: text, tool calls, usage (tokens and real cost)                                               |
| `tool_result`       | The answer to one tool call                                                                                   |
| `inbox` | What the daemon told a working member and the run then read (section 5, step 4e): one row per job's end, and one with the end of a wait and the posts. A daemon-driver run reads it between model calls; a Claude Code run when its session replays the frame it was written in, and the row is written then, not when the frame was written. The run now covers the log up to `to_board_seq` |
| `model_switched`    | The run moved to its fallback model after a failure                                                           |
| `compacted`         | The model summarised its history; the summary replaces everything before this row                             |
| `claude_compacted`  | Claude Code compacted a Claude Code member's session (its `compact_boundary` frame) in run `run`; `trigger` and `tokens_before` when the frame has them. The member's next run is given `[you]` and every standing section again |
| `retire_armed`      | A worker passed with `retire` in run `run`, when the board's head was `board_seq`: it retires as the run settles, unless something for it came after that seq (section 7, Retire) |
| `run_settled`       | The run ended: `done`, `error` or `interrupted`; `cursor` is set unless interrupted                   |

Look inside with `sqlite3 ~/.local/state/daemon-harness/daemon.db`, for example:
`SELECT handle, seq, type FROM trace_events ORDER BY handle, seq;`

## 5. The life of a post (post → wake → run → cursor)

1. **Post.** `BoardRuntime.post()` checks the rules (author active, participant of the thread, valid
   wake list, and who may pin or supersede: section 7, The dossier). It commits a `posted` event. Waking someone in a thread adds them to it.
2. **Wake.** After the commit, `schedule()` (coalesced in a microtask) asks, for each idle member,
   whether any event after its `board_cursor` is `deliverable()` to it. `@mentions` never wake; only
   the `wake` list does. The end of a job that is owed to a member is deliverable to it too, and
   the engine's write of it schedules the same way.
   - **Delay.** A wake whose only cause is posts by agents waits 2 s after the last such post and
     at most 8 s after the first (`AGENT_WAKE_DELAY_MS`, `AGENT_WAKE_DELAY_MAX_MS`; a hub may be
     given others, and tests are), so a burst of reports starts one run that is given them all. A
     post by the human, the system or a client, a job's end and the end of a wait start the run at
     once. A delay is kept in memory: a restart forgets how long a wake had waited, and no post.
     It is timed on the monotonic clock (`performance.now()`): its start, its end and the upper
     bound, so a change of the wall clock neither holds the wake back nor starts it early.
   - **Wait.** A member that called `board_pass` with `await` (a `wait_armed` with no `wait_ended`
     after it) is not woken by posts of the members it waits for: they stay in the log, past its
     cursor, and the inbox does not hand them over either. Anything else deliverable to it (a post
     by the human, the system, a client or a member it does not wait for, or a job's end owed to
     it) ends the wait (`woken`) and wakes it as usual. At each schedule the runtime ends a wait
     whose members have all stopped (`met`: each is retired, or in no run with nothing deliverable
     to it) or whose time limit has passed (`timed_out`), and that `wait_ended` wakes the member
     at once, with everything that was held. A plain `board_pass` ends an armed wait (`passed`); a
     new `await` replaces it.
   - The board has one timer, set for the nearest end of a delay or time limit of a wait, so each
     comes at its time when nothing else happens. Each is measured on its own clock: a wait's time
     limit is stored in the log on the wall clock, so that it holds across a restart, and is
     measured against `Date.now()`; a delay's end is in memory only, and is measured against
     `performance.now()`. The timer is set for the earlier of the two, and not set again while
     neither changes. When it fires, each is checked against its own clock, so a time limit that a
     change of the wall clock brought early or late is checked again then. The slot of a later
     post (section 7, Later posts) is a time on the wall clock in the log as well: the same timer
     is set for it, and the same pass that ends waits makes the later posts that are due.
   - A member in a run is not woken: what is for it at once reaches the run itself (step 4e), and
     the rest waits for the settle.
   - **Drain.** While the daemon drains for a restart or an upgrade (section 6, The restart and the upgrade), `schedule()` does
     nothing: no run starts on any board, and what would wake a member stays in the log for the
     next daemon. A member in a run is still told what is for it (step 4e).
3. **Run start** (`#start`):
   - writes `run_started`
   - writes any standing `context` that is new or changed: the project's (section 9), then the
     board's `dossier` (the posts pinned now: section 7, The dossier), `threads` (each thread's
     slug, number, title and who is in it: everyone, or the handles) and `roster` (each active
     member's handle, driver and role, `(you)` for the member itself, and the branch of a member
     with a worktree or the folder of one that works elsewhere). These hold static facts only, no
     state and no time, so a member is sent them once and again only when the board changes; a
     retired member leaves the threads and the roster, and an archived thread leaves `threads`
   - for a Claude Code member whose session holds none of it (`claudeSessionFresh`, read from the
     trace), writes every standing `context` instead, changed or not: when the run starts a
     session because the trace names none to resume (also after a run that wrote them and never
     got as far as Claude Code's first line: Claude Code did not start, the member socket was not
     open, the daemon died), and when the run resumes a session Claude Code compacted in the run
     before (a `claude_compacted` row after the last earlier `run_started`); the run after that
     gets only what changed. The run's `wake_sections` then lists the board's sections: the
     dossier when something is pinned, the threads and the roster
   - writes one `job_end` context for each job's end the member is owed (which job and whose,
     then `exit <code>, <time>, cwd <folder>`, the last 20 lines, the log file if it is still
     there): a message of its own for the daemon driver, a paragraph of a Claude Code run's one
     message
   - writes the `wake` context: the note of an interrupted run, then the end of a wait, when one
     is in it (that every member awaited has stopped, or that the limit passed and who still
     works), then the new posts, or that there are none, then the text of any `@file` a human
     attached to a post given whole by rule
   - writes `wake_sections`: the size of each section it gave (the board's sections sent this
     time, each job's end, each part of the wake) and how the posts were given
   - **Which posts, and how** (`wakeTier` and `fitWakePosts` in `member.ts`):
     - Of the posts after the cursor, one that wakes the member (`postWakes`, the rule of
       `deliverable()`) or replies to a post of its own is given whole. Another post of a thread
       the member was in when it was posted is one headline: `#thread · post N · @author (kind):`,
       the first line cut at 140 characters, and the size of the body (`(512 B)`). A post of a
       thread it is not in is left out, and so are its own. `board_read` reaches them all, and the
       member's prompt says once that `board_read` with their seqs shows the one-line posts.
     - One start gives at most `WAKE_BUDGET`, 12 KiB, counted in bytes. The board's sections sent
       (the dossier among them, itself at most 4 KiB), the ends of jobs, the notes and the files
       count first; the posts get the rest, never less
       than `WAKE_POSTS_FLOOR`, 2 KiB. The project's standing context does not count.
     - When the posts do not fit, the oldest bodies become headlines first, and the newest keep
       theirs. When the headlines still do not fit, the oldest are left out, and a closing note
       says how many and the read that starts with them: `board_read since=N`, N the seq just
       before the first left out. Nothing is left out without that note.
4. **Run** (`#drive` → `runLoop`):
   - **a.** rebuild the messages from the trace
   - **b.** compact first if they are past 70% of the window
   - **c.** call the model, retrying twice and then falling back if the error allows it
   - **d.** run each tool call and write its `tool_result`, whose `ms` is the call's time on the
     monotonic clock (`performance.now()`), in whole ms: a change of the wall clock during the
     call neither makes it wrong nor puts it below zero. A `tool_result` below zero fails the
     trace's schema, so a read of the trace skips it and the model is given the call as interrupted
   - **e.** check the **inbox**: what the daemon told the run since it last looked, if anything.
     The daemon tells a working member, for both drivers, when an event lands that is for it at
     once (`immediate()`): a post that wakes it by the human, the system or a client, the end of
     a job it is owed, the end of its wait. It is told the range of the log after the last seq it
     was told of or given, up to that event, agent posts inside the range included (`#push`,
     `#pushRange`). A post by an agent tells it nothing: it waits for the settle, and then for the
     delay of agent posts (step 2). The run is given the range as an `inbox` row for each job's
     end in it and one with the end of the wait and the posts (`#midRun`: by the same rules and
     within the same budget as at a start), then a `wake_sections` record, and the run covers it.
     The daemon driver's loop takes the range here, between model calls. A Claude Code run is
     written it as one user frame into its running session (section 7), and has it once the
     session has read the frame
   - **f.** repeat until the model replies with no tool call. A post that arrived while it was
     answering keeps the same run going.
5. **Settle.** `run_settled` and the new `board_cursor` are written **in one transaction**. The cursor
   goes to the last board event the run was given and read: the end of its wake, or of the last
   range it read through the inbox (with the events in that range that wake nobody). A range
   the daemon told the run of and the run never read moves nothing: a frame written to a Claude
   Code session that it never replayed, or a range the daemon driver's loop did not take before
   its last reply. Its posts and job ends wake the member again after the settle, once. The
   member's bookmark moves only when its run finished. A crash after an inbox delivery loses
   nothing: the cursor never moved, so the resumed run gets those posts and job ends again.

## 6. Crash safety

- An interrupted run (crash, `kill -9`, a stop) has a `run_started` but no `run_settled`, and its
  cursor did not move.
- On start, `hub.loadAll()` → `recover()` → `openRun()` closes each open run:
  - each unanswered tool call gets a result "cell was interrupted by a daemon restart"
  - then `run_settled` with reason `interrupted`, without moving the cursor
- `startAll()` then wakes those members again with the **same** posts, with trigger `resumed`.
  That includes what the cut run was told mid-run, whether its session read the frame or not:
  what a run was told is in memory only, and the cursor never moved past it.
- Whether a Claude Code member's session is given everything again is read from the trace
  (`claudeSessionFresh`): no `claude_session` row, or a `claude_compacted` row after the last
  earlier `run_started`. A daemon that died after a run wrote its sections but before Claude Code's
  first line, or between a compaction and the next run, gives the session everything in the run
  that picks it up.
- A wait is in the log (`wait_armed`, `wait_ended`), so the fold has it again after a start. A
  daemon killed while a member waits still holds the wait and ends it once: when its members have
  stopped, or at its limit, which counts from `wait_armed` and so takes in the time no daemon ran (a
  limit that passed meanwhile ends the wait at the first schedule). A wait is armed in the run that
  passes, so a run interrupted after its pass leaves it armed: the resumed run is started by what
  woke the run before, and that ends the wait unless it is posts of the members waited for, which
  come with the wake that ends it. The delay of a wake by agent posts starts again after a start.
- A later post is in the log (`later_set`, `later_fired`, `later_cancelled`), so the fold has the
  open ones again after a start, each with the slot it is due at next; nothing about one is kept in
  memory only. One whose slot passed while no daemon ran is posted at the first schedule after the
  start, once, for the latest slot that passed (section 7, Later posts). The post and its
  `later_fired` are one transaction: a daemon killed before that write makes the post at its next
  start, and one killed after it does not make it again.
- A retire writes `member_retired` and its note before it stops anything. A daemon killed before
  that leaves the member active, and a retire asked again completes; one killed after it leaves the
  member retired, and the next start stops its commands (the sweep, below) and removes its folders
  and clean, merged worktree (`startAll`). A worker's own retire armed in a run that never settled
  is dropped: the run's posts are after its cursor.
- Every command is a job in its own process group, recorded on disk before it can start a child,
  so the next start stops a dead daemon's orphans. The sweep (`daemon/orphans.ts`) signals a
  group only when its leader still has the recorded start time, and tells the boards which job
  each record was. `recover()` then writes `job_ended` for every job the log still shows as
  running: `stopped` by `system` ("the daemon was restarted while it ran") when the sweep found
  its leader and stopped it; `lost` when it ended while no daemon ran, so how is not known; or
  the stop that had been recorded before the daemon died. Each carries the last lines of the
  job's log, and is owed to everyone the job concerned: the member that started it, also when its
  own call was still waiting, and each that joined. So after a restart a member is told which of
  its jobs died, each in a `job_end` of its own, in the run that picks its work up. Running
  recovery again adds nothing.
- Processes (`agent/tools/processes.ts`): a process is named by pid and start time, so a reused pid
  is never signalled. Linux reads `/proc`; macOS (any other platform) reads one `ps -A` call, start
  times as epoch seconds. `stopTree` stops a root's group, everything below it (each in its own
  group too), and given processes that still run with their recorded start time: SIGTERM, then
  SIGKILL after the grace, which is timed on the monotonic clock (`performance.now()`), as is the
  wait after SIGKILL, so a change of the wall clock neither cuts the grace short nor makes it
  longer. A record in `process-groups/` is named `<leader pid>-<start>`; line 1 is
  the leader, an optional `tag <hex>` line, then `pid start` per process seen below it. The sweep
  stops the leader's group, each recorded process whose start still matches, and every process
  whose environment carries the tag (`DAEMON_RUN_TAG=<hex>`).
  `stopTree` returns only when everything it signalled is gone (a zombie counts as gone), waiting
  at most 2 s after SIGKILL, and returns what remained. A group is signalled only while the last
  process table showed a live member of it, so a group seen empty is never signalled again.
  Between table reads it looks at what it signalled directly (a group by a null signal, a process
  by its start time): "nothing there" is certain and ends the wait at once, and a group found
  without a member is dropped at that look; the whole table, which
  costs about 12 ms of the daemon's one thread, is read once to find the tree, at every fifth
  poll, and when the grace is over (`tableReads()` counts them).
- A job's record carries a `job <scope> <n>` line too. It is removed when the job's whole tree is
  gone, not when the command exits; a record whose processes could not all be stopped is kept
  for the next start.
- A fact of a running job that cannot be written to the log (`job_joined`, `job_moved`,
  `job_stop`, `job_ended`; the store refused the write) ends the daemon: the engine logs it and
  calls the daemon's shutdown (`fatal` of `Jobs`), the same one SIGTERM takes, and the process
  exits 1, as when startup fails. The next start records the end of every job the log still shows
  as running, as above (a job whose own end was the write that failed is `lost`). Other writes
  that fail (a run's settle, a health post) are logged and the daemon goes on.
- **The restart and the upgrade** (`daemon.shutdown` with the reason `restart` or `upgrade`:
  `daemon daemon restart` and `daemon daemon upgrade`, section 10). Both stop the daemon and tell
  a member whose work they cut what they cut. A restart does not wait, forced or not, and the CLI
  starts the next daemon, with a new pid. An upgrade that is not forced first waits, in the
  daemon, for the members' runs; then the same process starts the daemon again (The exec in
  place, below). No command asks for that wait: `daemon daemon upgrade` waits for the members in
  the CLI, asking only for the status, and then asks for a forced upgrade, so a CLI stopped while
  it waits has asked the daemon nothing. Any other reason, or none, is a plain stop.
  - **The drain** (`BoardHub.drain`). The hub drains: no board starts a run (section 5, step 2,
    Drain) or retires an idle worker. It waits until no member of any board is in a run, at most
    `RESTART_DRAIN_MS` (5 minutes) for an upgrade that is not forced, and not at all for a restart
    or a forced upgrade: it looks every 500 ms (`DRAIN_LOOK_MS`), and first before any wait, so an
    idle daemon stops at once. Its window is on the monotonic clock (`performance.now()`), so a
    change of the wall clock neither ends it early nor makes it longer. Meanwhile the daemon
    serves the CLI, members and clients as before, and a member in a run still gets new posts as
    more input. Only board members are waited for: a thread's run (`daemon new`) is cut, as by
    any stop. The daemon logs how many members work as the drain starts (`upgrade: 1 member(s)
    working; waiting up to 300 s …`, or `… not waiting`, `--now: not waiting`, `--force: not
    waiting`), with the thread runs when any is active (`upgrade: 0 member(s) working, 1 thread
    run(s) active; not waiting`), and as it ends how long it took and what it cuts: each member's
    run and jobs, then each thread's run by the id `daemon new` printed (`upgrade: the drain took
    0.0 s; it cuts b1 @lead run 1 jobs j1; thread t1's run`, or `it cuts nothing`). The thread runs
    are those busy as the drain ends (`ThreadRegistry.busyIds`).
  - **The note** (`writeRestartNote`). Then the daemon writes `restart.json` in the state folder,
    atomically (a temporary file, renamed), on every restart and upgrade, even when it names nobody: the old
    daemon's build (`from`), and each member still in a run (its board, handle and run) or with a
    job it started still running (those jobs: `{board, handle, run, jobs}`, from
    `BoardRuntime.restartCuts`). Only then does it stop as any shutdown does: every run settles
    `interrupted`, every job is stopped (The daemon stopping, section 7). Pending work is in the
    log and wakes its member after any start, so the note has nothing to say of it.
  - **A stop during the drain** (another restart or upgrade, `daemon daemon stop`, a signal, a
    fatal failure) waits for it: the shutdown is one, and the first decides how it goes, the exec
    in place included. A stop or a signal on its own neither drains nor writes a note.
  - **The exec in place** (`REEXEC`, `execInPlace` in `src/daemon/main.ts`). After an upgrade's
    shutdown, once every run has settled, the stores are closed, the sockets and the door are
    closed and the lock is given back (the log's `stopped`), `runDaemon` logs `upgrade: starting
    the daemon again in place, as pid <pid>` and resolves with `REEXEC` (75). A failure the daemon
    could not go on from (exit 1) wins, and nothing starts again. `runDaemon` never execs, since
    tests call it in their own process: `daemon daemon run` does, with `process.execve` of the same
    Node (`process.execPath`), its exec arguments, the same script and arguments, and the same
    environment (the argument list starts with the program itself, as an argv does), so the pid
    stays and what the script's path holds now is loaded: the new build. Neither `dist/` nor the
    Node binary is pinned. The kernel closes what Node opened (close-on-exec); standard input,
    output and error stay, so a daemon the CLI started still writes to `daemon.log`. The new image
    starts as any daemon does: it takes the lock, opens the stores, binds the sockets and the door
    again, and reads the note (The next start). Node prints no warning for `process.execve` (Node
    26.13). A child of the old image that outlived the shutdown's cap (`INTERRUPT_CAP_MS`: a job's
    or run's process every stop sequence failed to end) stays a child of the same pid, and the new
    image does not reap it: once it ends it stays a zombie until the daemon exits. A failed exec is
    logged to `daemon.log` and the process exits 1, with no daemon running.
  - **The next start.** After the boards are loaded and recovered (above) and the member socket is
    open, and before any board is scheduled (`startAll`), the daemon reads the note and deletes
    it (`takeRestartNote`; one that cannot be read is logged and ignored). Each member it names
    that is on a loaded board, not archived and not retired, gets one system post in `#general`
    that wakes only it (`BoardHub.tellRestart`): `[restart] @w1: the daemon restarted while your
    run 3 was open: the run was cut, and your jobs j4, j5 were stopped.`, or `... the run was
    cut.`, or `... while your jobs j4, j5 ran: they were stopped.` (`your job j4 was stopped`,
    `while your job j4 ran: it was stopped` for one). Its first run then has, in one wake, the
    post, the ends of its jobs (owed to it as for any stop) and the posts of its cut run with the
    interrupted note. Other members of `#general` see the post as a headline in their next wake.
    The daemon logs how many members the note named and which were told. The post is in the log:
    a daemon that dies before the member runs leaves it there for the next start.

## 7. Boards, members and rules

- **Members:**
  - **lead** (`orchestrator`), one per board by default, in `#main` with the human
  - **workers** (`worker`), each with an `owner`
  - **clients** (`client`): the human's own Claude Code sessions, with no driver (The human's own
    Claude Code session, below)
- **Tools of every member** (`BOARD_TOOLS`): `board_post`, `board_read`, `board_pass`, `board_sql`,
  `job_wait`, `job_stop`, `member_spawn`, `member_retire`, `thread`, `skill`, and the `desktop_*` tools for a
  member given the desktop. A Claude Code member reaches `job_stop` through its own `TaskStop`. A
  daemon-driver member also has `read`, `write`, `edit`, `shell` and `js`; a Claude Code member has
  Claude Code's own tools.
- **`board_pass`** (a board tool of both drivers, `BoardRuntime.pass`) settles a wake without a
  post: the run ends as any other, and its cursor moves when it settles. With
  `await: {members, timeout?}` it arms a wait (`wait_armed`; section 5, step 2); `timeout` is in ms,
  and without it there is no limit.
  - With `retire: true` (a worker only, never beside `await`) the worker retires as the run settles
    (Retire, below).
  - The lead may wait for any member, a worker only for members it owns (its workers and theirs);
    nobody for itself, a retired member or a handle not on the board, and never for an empty list.
    A refused call says which handle and why, and whom the caller can wait for.
  - The lead's prompt has the rule for `await` after its spawn line, and so has the prompt of a
    worker that can spawn. Every prompt has one line against sleeping or polling: replies and
    finished jobs (and, for a lead, the end of a wait) wake the member.
- **What a member is told of the board:** every prompt names `#main` and `#general` and says once
  that a post that wakes the member or replies to one of its own comes whole, and the other new
  posts of its threads one line each, with their seq, which `board_read` with `seqs` shows. The
  board's dossier, threads and members reach it as the `dossier`, `threads` and `roster` context
  (section 5, step 3), once and again when they change; `board_read` lists the active members with their state
  (`@w1 (worker, working)`) at each call, and `board_sql` has views of both.
- **`board_read`** (`readBoard` in `member.ts`, the same text from both drivers): the posts its
  arguments match, oldest first, as one text of at most 8 KiB (`READ_MAX`).
  - Arguments: `thread` (slug or id), `seqs`, `since` (posts after that seq), `only_waking_me`
    (posts that wake the reader: `postWakes`, so never its own), `offset` (skip that many of the
    matching posts), `max_bytes` (a smaller bound, held between 512 and 8 KiB), `pinned_only` (the
    posts pinned now: the dossier) and `include_superseded` (also the posts a later post
    superseded, which a read leaves out unless `seqs` names them).
  - The text starts with the `members:` line and a blank line, then `[no post #N]` for each seq
    asked for that is no post, then the posts as a wake renders them, a blank line between two.
    Both lines count inside the bound: each takes at most half of what is left after the room for
    a cut post's note, and a members line that does not fit ends with how many more and the
    `board_sql` query that lists them.
  - Posts are added while they fit in the bound less 96 bytes kept for the mark. A read that stops
    before the last matching post ends with `[… N more posts: board_read offset=K]`; reading on
    from each mark, with the same other arguments, gives every post once. New posts come at the
    end, so an offset stays good.
  - A first post that does not fit is shown cut at a character's start, 128 bytes kept for the
    note `[#N cut: K of L bytes shown; the rest: board_sql "SELECT substr(body, P) FROM posts
    WHERE seq = N"]`, P the first character not shown: `board_sql` gives at most 300 characters
    of a cell, so the query starts where the cut did.
  - No post matched: `(no posts)`; an offset past the last: `(no posts at offset K of N)`. Nothing
    is left out without a mark.
- **The dossier** (`dossier`, `superseded` and `humanPins` of `BoardFold`; the rules in
  `BoardRuntime.post` and `BoardRuntime.pin`; the section in `dossierText` in `member.ts`): the
  posts pinned now, which every member is given.
  - A post is pinned as it is posted: `board_post` with `pin: true` (the lead's only), or the
    human's `board.post` with `pinned` (`daemon post --pin`). The human pins or unpins one later
    with `board.pin` (`daemon board pin|unpin <board> <seq>`), written as `pin_changed`. The lead's
    later pin or unpin is `BoardRuntime.pin`, which no tool offers.
  - A post with `supersedes: <seq>` (every member's `board_post`; the human's `board.post`,
    `daemon post --supersedes`) replaces an earlier one: that post is unpinned, leaves the dossier
    and is marked superseded. The new post is in the dossier only when it is pinned itself. A
    superseded post is not superseded again, and is neither pinned nor unpinned.
  - The fold keeps, by the one path of load and live: the dossier (pinned, not superseded, oldest
    first), which post superseded which, and which pins are the human's (or a client's).
  - Who may: the lead and the human pin and unpin, a worker neither ("only the lead or the human
    pins a post; ask your lead to pin it"). A worker supersedes only its own posts, and not one
    the human pinned. What the human (or a client) wrote or pinned, only the human (or a client)
    supersedes or unpins: the lead is refused with "the human wrote #N, so only the human
    supersedes or unpins it: ask the human (a post in #main that wakes ["human"])", or "the human
    pinned #N, …". Each refusal is `EPERM` or `EINVALID` with its reason; an RPC caller gets it as
    `REFUSED`.
  - `board_read`, `daemon board show` and `daemon board watch` mark a post ` · pinned`,
    ` · supersedes #N` and ` · superseded by #M`.
  - `board.get` with `dossier: true` gives the dossier beside the board's newest posts: the posts
    pinned now, oldest first and whole, also those older than the posts asked for
    (`BoardRuntime.dossier`). The desktop app shows it as **Pinned (n)** and pins and unpins with
    `board.pin` (`docs/desktop-ui.md`).
  - **The section** (`dossier`, before the threads and the roster; section 5, step 3): "The
    dossier of bN: the posts the lead or the human pinned, for every member to keep, oldest
    first.", then the pinned posts, oldest first, each whole, in at most 4 KiB (`DOSSIER_BYTES`).
    The pins after the last that fits are pointed to: `[N more pinned posts are not shown here:
    board_read with pinned_only: true and since: S]`; an oldest pin larger than the section by
    itself is shown cut, with the `board_sql` query that reads the rest. It counts in the wake's
    12 KiB, so the posts get what is left. It is sent once, again when it changes, and again to a
    new, compacted or lost Claude Code session and after the daemon driver's own compaction. A
    board with nothing pinned has no section; a member that was given one is told once "The
    dossier of bN is empty: nothing is pinned now."
  - The lead's prompt says to pin what every member must keep; every member's says to supersede
    its own outdated post instead of contradicting it.
- **The spawn tool is built for each member** (`spawnSchema(offer)` in `member.ts`, from
  `BoardRuntime.spawnOffer(handle)`), so its schema offers only what the board would accept:
  - `driver` is there only when both drivers can run. Claude Code needs the member socket (always open); the daemon
    driver needs a model that resolves (a provider in the config). With one usable driver the
    parameter is gone and that driver is used.
  - `model`: with only Claude Code, an enum of its models (`CLAUDE_MODEL_ALIASES`: haiku, sonnet,
    opus, fable); a worker sees only the tiers below its own. With both drivers, a description
    saying which names go with which driver.
  - `handle` is optional: left out, the worker is the next free `w<n>`. Only `brief` is required.
  - `desktop` is there only for a lead while the desktop is on.
  - A worker with no cheaper tier to spawn gets no `member_spawn` (nor `member_retire`, unless it
    has workers), and its prompt does not mention them.
  - `boardTool` checks the same offer again when the tool is called, and its errors list the valid
    values. Both drivers get the same list: `boardToolSchemas(board, handle)`.
- **A worker added without a model** gets the worker model, not the lead's default
  (`BoardRuntime.#workerModel`): `[drivers.claude] worker_model` (default `sonnet`) for Claude Code,
  `default_worker_model` (else `default_model`) for the daemon driver. Below a worker, a Claude Code
  default that is not a lower tier becomes the best tier that is.
- **Model and effort of a Claude Code member** come from, in order: what the spawn (or `--model`)
  names; `[drivers.claude]` (`lead_model`, `worker_model`, `effort` for a lead, `worker_effort`); the
  built-in default (a lead: `claude/default`, Claude Code's own; a worker: `sonnet`; no effort). The
  tier limits apply to all three. The effort is recorded in `member_added.options.effort` and passed
  as `--effort` (low, medium, high, xhigh, max). A reviewer has no fixed model: one line of the
  lead's prompt says to pick it by the size of the change.
- **`board.create` returns `defaults`**: the lead's model and effort and those of a worker the lead
  starts without naming any (`BoardRuntime.defaults()`). `daemon board new` prints them on stderr.
- **The daemon's own files** (`~/.daemon/**`, and in the state folder `token`, `daemon.db*` and
  `backups/`, where `daemon backup` writes whole copies of the database unless `--out` names
  another folder) are kept from members in four ways. None is a sandbox:
  1. No message a member can see names the config file (model errors name the providers instead;
     the error for a member socket that is not open points at the daemon's log).
  2. Claude Code runs get deny rules (`claudeDeniedTools` → `--disallowedTools`): `Read` and `Edit`
     of those paths, and any `Bash` command whose text names this daemon's config folder (its
     resolved path, `~/.daemon` or `$HOME/.daemon`) or the resolved path of the state folder's
     `token`, `daemon.db` and `backups`. A `.daemon` folder elsewhere (a scratch home) is not caught. Deny
     rules hold in `bypassPermissions`. On for the lead and for workers; `[drivers.claude.deny_daemon_files]`
     `lead = false` or `worker = false` turns them off for that role.
  3. The daemon driver's `read`, `write` and `edit` refuse those paths (`memberPath` in
     `agent/tools/common.ts`), after resolving `~` and `..`.
  4. One line of the tool briefing says they are not the member's to read.
  - **What still gets through on the host.** Every member runs as the user, and the files are the
    user's, so any command that reaches them without writing their path does: a glob
    (`cat ~/.d*/c*`), a variable or a built-up string, a script file, a symlink, `cd ~ && cat
    .daemon/config.toml` written so the text has no `/.daemon`, another program that reads them. The
    daemon driver's `shell` and `js` tools have no rule at all (only its file tools do). A member's
    own run token is in its environment by design. The lead has the same rules as a worker and the
    same ways around them. No part of the harness keeps a member out for real, and none is
    planned: there is no sandbox inside the harness (`AGENTS.md` rule 8).
- **Jobs** (`jobs/jobs.ts`, `jobs/log.ts`): every command the daemon runs for a member is a job of
  one engine, shared by all boards and milestone-1 threads. The daemon driver's `shell` tool runs
  on it, and so does a Claude Code member's `Bash`, which the member plugin answers from the
  daemon: no command of a member runs in Claude Code's own shell.
  - **Start** (`Jobs.start`): `bash -o pipefail -c <command>` (`/bin/sh -c` on a machine without
    bash), in the `cwd` asked for (by its real path), in a session and process group of its own,
    with the member's environment and a tag (`DAEMON_RUN_TAG`). A board member's environment, for
    both drivers, is the daemon's own less the session markers and tokens of whatever started the
    daemon (`memberBaseEnv`: `CLAUDECODE`, the daemon's `DAEMON_TOKEN` and member token, IDE and
    build variables), plus its run's own variables (its temp folder as `TMPDIR`, and the way to the
    daemon that run is given). The process is created behind a
    gate: it reads one line from a pipe before it becomes the command. The daemon writes the
    record and commits `job_spawned` first and opens the gate last. A command that cannot be
    recorded never runs, and if the daemon dies in between, the process exits 125 having run
    nothing. `start` is synchronous, so a job is listed before anything can ask to stop it.
  - **Tree.** The engine looks below the command 15 ms after its start, then at doubling pauses up
    to every 200 ms (the kernel's child lists on Linux), and adds every process it sees to the
    record.
  - **End.** When the command exits, what it left is stopped with `stopTree`: its group, the
    processes seen below it, the ones that carry its tag. Nothing a command started outlives it.
    For a job that ran under a second (`FRESH_PIDS_MS`) the tag is looked for only among the pids
    given out since it began: the kernel's pid counter is marked before the process is created
    (`pidMark`: the last pid, the number of processes ever created and the number that exist), and
    every pid is read when the counter may have gone all the way round, counting the pids in use
    that it passes over. A job that ran for longer has every pid read: the short search trusts the
    kernel's count of processes created, which a privileged write to the counter or forks that
    fail after their pid was taken (at a cgroup's limit, or in a parent that is being killed)
    escape, and over a second that cannot add up to a round. This was checked against the
    source of Linux 6.12 (`alloc_pid`, `copy_process`). Outside the range whatever the count
    says: a process given a pid of its choice by a privileged program (`clone3` with `set_tid`). A job costs
    about 6 ms where a bare `sh -c` costs 3 (29 ms and 15 ms under 32 busy loops); reading every
    process's environment at each end had made that 13 ms (68 ms). The run time that chooses the
    search is measured on the monotonic clock (`performance.now()`), from the job's start to its
    leader's exit, so a change of the wall clock during a long job cannot make its end trust the
    short search; `job_ended.ms` records that time, in whole ms. A job's time so far is measured
    from the same start, in whole ms, through one reader (`Job.ranMs()`): `job_moved.after_ms`, a
    running result's ms, the board's report of a job still running and the shell's lines (a
    background start, how long a joined job has run). So none is below zero, and a `job_moved`
    stays valid by the board's schema. The job's start on the wall clock (`spawnedMs`) is kept to
    compare with stored times; the start the log stores is `job_spawned`'s own time, and a time
    measured from it (the end of a job a restarted daemon finds still running and stops, or of one
    stopped after its process was gone) is clamped at zero.
    The record goes only when nothing remained. `job_ended` is committed, then the waiters are told.
  - **Wait** (`Job.wait`). The caller that started a job waits at most 25 s
    (`FOREGROUND_WAIT_MS`). Then, or when the caller goes away, the job moves to the background
    (`job_moved`), and the result says that the daemon moved it and gives the job id and the log
    file. A job in the background has no default time limit: `DEFAULT_TIMEOUT_MS` (120 s) holds
    only while the starter still waits, so with the 25 s cut it never fires. A `timeout` (ms) the
    caller asked for, counted from the start, stops the job in the background too. A run that is
    stopped stops the command it still waits for ("its run was stopped"); a job in the background
    is no longer the run's and goes on after it. A wait can be over while the job is already
    ending: its time limit ran out or someone stopped it a moment before the cut, and the stop
    is still under way. It moves all the same (`job_moved` after `job_stop`), the result says
    that it is being stopped, and its end is sent to its starter like any background job's;
    left in the foreground it would end with nobody told, though the result promises a message.
    Only a command that is stopped with its own run stays the run's when its caller then goes
    away: its end is owed to nobody, or a stopped run would wake its member again.
  - **Stop** (`Job.stop`). `job_stop` (who and why) is committed before the first signal. Then
    one `stopTree` on the whole tree: SIGTERM, 2 s, SIGKILL, wait until gone. A second stop joins
    the first. A member's jobs are stopped when it is retired, a board's when it is archived, and
    all of them when the daemon stops.
  - **The daemon stopping** (`BoardHub.interruptAll` and, for milestone-1 threads,
    `ThreadRegistry.interruptAll`, then `Jobs.close`). Every run is told to
    stop, and in the same turn every job in the background: side by side, so that two commands
    that ignore SIGTERM take one grace and not two (measured: 4.1 s one after the other, 2.1 s
    side by side). A waited job's end names its member ("its run was stopped"), a background
    job's the system ("the daemon is stopping"). The daemon waits `INTERRUPT_CAP_MS` for all of
    it: the 2 s grace, the 2 s `stopTree` may wait after SIGKILL, and 1 s more, 5 s in all.
    What still runs after that is stopped at the next start.
  - **Join.** The same command in the same folder joins a job of its board that runs in the
    background (`job_joined`); `fresh: true` starts another. A job whose starter still waits for
    it is never joined, and the same command then starts a job of its own: a waited job is
    stopped with its starter's run, which took the command away from a member that had joined
    it. A call that joined says so first: the job's id, who started it, how long it has run, and
    that the output is that run's and not a new one's. A member that joins its own job is on
    record as its starter already, so the log gets a `job_joined` only for another member.
  - **A job's end as a message.** The end of a job that nobody was waiting for is sent to each
    member it is owed to (`job_ended.owed`): its starter and each that joined. It starts a run of
    that member if it is in none, and reaches a member in a run inside that run (section 5, step
    4e): a daemon-driver member between model calls, a Claude Code member in a frame written into
    its running session. The message is rendered from the event
    alone (`renderJobEnd`), so it is the same after a restart: `Job j<n> has ended`, the command,
    whose it was, then the line every result starts with, the last 20 lines and the log file. A
    member that was given the end by a wait of its own (`delivered_to`), or asked for it since
    (`job_delivered`), is not sent it. That holds after a crash too, on purpose: an end a wait
    returned is not sent again even when the daemon died before the model read it, so a restart
    never delivers old results as new work.
  - **`job_wait`** (a board tool of both drivers): `jobs` (ids such as `j3`), `until` (`any`, the
    default, or `all`) and `timeout` in ms, never longer than a command's own wait (25 s). It
    returns one block for each job: its result as its own call would have had it, or, for one
    still running, `exit none (still running)` and the output so far. A job that had ended before
    is given from its event, with its last lines, and that is recorded (`job_delivered`). The
    call is a failed one when a job it reports ended with anything but exit 0 or does not exist.
  - **Stopping a job by its id** (`BoardRuntime.stopJob`): the daemon driver's `job_stop`
    (`job`, `reason`). A job is stopped by the member that started it, by a member up that
    member's owner chain (the worker that started it, up to the lead), or by the human; anyone
    else is refused and told whose it is. The one that stops a job is given its end in the
    call's result and is not sent it again; its starter, when that is someone else, is. A job
    that had ended already is reported as it ended, and nothing is written.
  - **The human's job control** (RPC `job.list`, `job.read`, `job.stop`; `daemon job list|read|stop`;
    the app's Jobs tab). `job.list` (`BoardRuntime.jobList`) gives a board's running jobs, or with
    `all` the ended ones too, oldest first: id, owner, command, folder, state, pid, start, log,
    whether its starter still waits for it, who joined it, and how it ended. `job.read`
    (`jobLog`) gives the end of a job's log: its last 64 KiB, or `bytes` up to 4 MiB, and of those
    its last `lines` when asked; only a file in the board's own folder of job logs is read (by its
    real path), and a log that is gone reads empty. `job.stop` stops a job as the human, with a
    reason. A job the log shows running that the engine does not have (its process is gone: an
    end that could not be written) is stopped by writing its `job_ended` (`stopped`, by whom, why,
    how long it ran, owed to its starter and each member that joined it); no pid is signalled.
  - **Temp folder.** Each member has one of its own, `<tmp>/daemon-harness-<uid>/<8 hex of the
    state directory>/b<board>-<handle>` (mode 0700), made on demand: `TMPDIR` of every command
    it runs, and named in its `environment` context. It is removed at the member's retire, once
    its runs have settled and its jobs stopped, at its board's archive, and at a daemon's start for
    retired members and archived boards; a member that runs again (after a restore) gets it again.
  - **Log.** Output (stdout and stderr together, in the order written) goes to
    `jobs/<scope>/j<n>.log`. Past 8 MiB the file gets a note where it was cut and, when the job
    ends, its last 64 KiB. A result carries at most 38,000 bytes of output, so the whole result
    stays under 40,000: the first half and the last half, with a line between them that counts
    what was left out and names the file. A file is removed when the job ends only if every
    member the job concerns, the one that started it and each that joined, was waiting then and
    was given all of the output; with anyone else still to be told, it is kept. Archiving a
    board removes all of its job logs (`Jobs.removeLogs`): the last lines of each are in its
    `job_ended`, which may still name a file that is gone, and a restore does not bring the
    files back. So a text for a member (a job's end, a `job_wait` or stop result, the line of a
    job that runs on) names a log only while the file is there (`logIfThere`): after a restore
    a member is sent the end of a job the archive stopped with its last lines and no file.
  - **The `shell` result** starts with `exit <code>, <time>, cwd <folder>`. Without a code:
    `exit none (killed by SIGKILL)`, `exit none (timed out: ...)`, `exit none (stopped by @x: ...)`,
    `exit none (still running)`. Status comes from the exit code: anything but exit 0 is a failed
    call. Arguments: `command`, `cwd`, `timeout`, `fresh`; an argument it does not know is refused.
    A result for a job that runs on says what to do about it: nothing (its end comes as a
    message), wait with `job_wait`, or stop it.
    A time limit is `timeout`, in ms, in every tool that has one (`shell`, `js`, `job_wait`, and a
    Claude Code member's `Bash`).
  - A milestone-1 thread's jobs have scope `t<id>`. A thread has no board, so their facts are not
    kept as events: only the record and the log file.
- **`js`** (`agent/tools/js.ts`): the model writes one short async script that calls its other tools
  (`await tools.read({...})`), with loops and filtering in between. One model call can then do many
  tool calls.
  - The script runs in a fresh QuickJS runtime (`quickjs-emscripten`, WebAssembly) **in a worker
    thread**. A script that loops forever blocks only its own thread, never the daemon.
  - **QuickJS is pinned per build** (`src/daemon/pin.ts`). Each call's worker loads
    quickjs-emscripten anew, so an install under a running daemon (`npm ci`) would change what the
    next call loads, or remove it for a moment. At its start, after the lock and before the orphan
    sweep, the daemon copies what the worker loads into `<state>/builds/<build>/quickjs/
    node_modules/`: `quickjs-emscripten`, `quickjs-emscripten-core`, `@jitl/quickjs-ffi-types` and
    the build of QuickJS the worker runs (`@jitl/quickjs-wasmfile-release-sync`) whole, and only the
    `package.json` and `dist/index.js` of the other three builds, which quickjs-emscripten's entry
    requires as it loads (74 files, 4.0 MB; all seven packages are 9.2 MB). The copy is made in a
    temporary folder and renamed into place, links followed; a start that finds it keeps it, and
    removes what a start that died while copying left. The folders of other builds are removed.
    The worker `createRequire`s from the copy (`JsOptions.quickjs`, from `BoardHubOptions.quickjs`);
    a copy that fails is logged, and the tool loads QuickJS from where it is installed. Nothing
    else is pinned: the rest of the daemon's code and packages are loaded once, at its start (the
    `sql` tool's worker loads only Node's own modules). `runDaemon`'s `quickjsSource` (tests only)
    names another folder to copy from.
  - The script has no Node, `require`, `fetch` or `process`: only the member's own tools,
    `console.log` and `sleep`. A tool error becomes a throw the script can catch.
  - `await sleep(ms)` pauses a script. Once the daemon has told the run of something (section 5,
    step 4e: a post that wakes it by the human, the system or a client, a job's end owed to it, or
    the end of its wait; a post by an agent does not), a sleep throws "a message is waiting for
    you: end this script to read it", at once when it was told before the sleep, and the inbox
    hands it over after the call. Nothing else in a script
    is cut. A Claude Code member's scripts run inside Claude Code, where the daemon has no such
    hook: there the way to wait is `board_pass` and `job_wait`.
  - `member_spawn` and `member_retire` are left out, so starting and stopping workers is always a
    visible step.
  - Limits: 64 MiB memory, 1 MiB stack, 60 s by default (`timeout`, in ms, at most 600 s). Stopping the
    run stops the script and every tool call it started.
  - The time limit is on the monotonic clock. The main thread sets the deadline on the clock every
    thread of the process reads alike (`process.hrtime`), and the worker moves it once onto its own
    `performance.now()`, which QuickJS's interrupt handler reads; so a change of the wall clock
    neither stops a script early nor lets it run longer. The main thread's backstop, a timer
    250 ms past the deadline, ends a worker that did not answer; it has no console lines, which
    the worker's own answer at the limit has.
  - The trace gets one `tool_result`: the return value, the console output, and the list of inner
    calls, each with its time on the monotonic clock, in whole ms.
- **Worktrees** (`board/worktree.ts`): `member_spawn {workspace: "worktree", repo?}` (RPC
  `member.add`, CLI `--worktree`) runs `git worktree add -b daemon/b<board>/<handle>` from the
  repository's HEAD into `<stateDir>/worktrees/b<board>/<handle>`.
  - The member's `cwd` is that folder (or the same subfolder inside it), and
    `member_added.options.worktree` records `{repo, branch, path, base}`. Everything it runs, shell
    and `js` included, happens there. Its brief gets a line saying where it works.
  - If adding the member fails after the worktree was made, the worktree is removed again.
  - On retire (`BoardRuntime.tidyWorktrees`), a worktree is removed with its branch only when it has
    no uncommitted changes and the branch is merged into the main checkout's HEAD. Otherwise both are
    kept and a `[worktree]` system post in #general says where and why, waking the retirer when it
    is an active member. It comes after the retire's own note and the removal of the folders.
  - Every retire on the board, and `BoardHub.startAll`, tries again for every retired member, so
    merging later is enough. A retire's `[worktree]` post names only the members that retire
    retired: what an earlier post named is not named again.
  - All git calls are asynchronous (`execFile`), so a slow git never blocks the daemon.
- **Drivers.** `member_added.driver` says who runs a member: `"daemon"` (the daemon's own model loop,
  `#driveNative`) or `"claude"` (Claude Code, `#driveClaude` → `drivers/claude.ts`). It is set by
  `member_spawn {driver}`, RPC `member.add`/`board.create` `driver`, or CLI `--driver claude`.
  - A Claude Code member's model is recorded as `claude/<alias or id>` (`claude/default`: Claude
    Code picks; only a lead added without a model gets it). The tier rule still applies
    (`claude/haiku` is tier 1).
  - Each run is one `claude -p --output-format stream-json --input-format stream-json
    --replay-user-messages --verbose --permission-mode <mode> --include-partial-messages --allowedTools <list> [--model <m>] [--resume <session>]
    --plugin-dir <the member's plugin> [--settings <Code Mode>] [--setting-sources project]
    --append-system-prompt <member prompt + tool briefing> --strict-mcp-config --mcp-config
    '{"mcpServers":{}}'` (no MCP server at all, the user's own included), in the member's cwd,
    in its own process group (recorded in `process-groups/` like a shell command). Its environment
    gets `DAEMON_RUN_TAG=<random hex>`, which everything it starts inherits; the record holds the tag.
    The driver looks below Claude Code every second and on Claude Code's output lines (at most every
    100 ms on Linux, 250 ms on macOS, with one more look at the end of that gap) and adds each
    process it finds to the record. That gap is timed on the monotonic clock (`performance.now()`),
    so a change of the wall clock neither holds a line's look back nor sends one early.
  - The model's output as it is written (`--include-partial-messages`): Claude Code prints a
    `stream_event` line for each piece of a model call while it is written. One whose event is a
    `content_block_delta` with non-empty text (`text_delta`), thinking (`thinking_delta`) or a tool
    call's input (`input_json_delta`) tells the board the member is working (the sink's
    `activity`), at most once every 100 ms (`TRACK_GAP_MS`) and once more at the end of that gap,
    a gap timed on the monotonic clock (`performance.now()`): a jump of the wall clock back does not
    hold the next activity back for as long as the jump. The board sets when it last heard from the
    member, in memory, for the silent-member check (section 7, health); that time stays on the wall
    clock, since the check compares it with the times of stored events. Nothing of it is written: no trace row, no board event, no wake, nothing
    to trace followers. Such a line is read for that alone: no look below Claude Code, no turn, no
    session id; the `assistant`, `user` (replay) and `result` lines are handled as before.
  - Input: the `context` rows written at this run's start (the job ends and the wake, plus the
    standing context that changed: the project's, and the board's threads and members), as one
    user message; a standing row comes as `[<kind>]` and its text. The session id is recorded as
    a `context` row of kind `claude_session`; the next run passes `--resume` with it. A run that
    starts a session, and the first run after Claude Code compacted one, begins with `[you]` and
    has every standing row (section 5, step 3).
  - Stream input: stdin stays open for the run. What the daemon tells the run while it works
    (section 5, step 4e) is written into the session as one more user frame, the range's texts
    (each job's end, then the posts) joined by blank lines, rendered when it is written. A run
    whose session takes no input yet, or no more, is not written it then: once the session
    starts, the driver hands the run its feed and what came meanwhile is written at once
    (`#catchUp`); after the run's final `result` nothing is written, and it wakes the member
    after the settle. Claude Code reads a frame either inside the running turn, at its next tool
    boundary, or after that turn's `result`, as a turn of its own, and it prints back each frame
    it reads (`isReplay: true`). The first replay is the run's own message. The driver counts
    the frames written and the replays (`unread`), and calls each frame's `read` at its replay:
    the board then writes its `inbox` rows and `wake_sections` and raises the run's `to`. The
    daemon log has a line for each frame written, read (in the running turn or in a turn of its
    own) or not read.
  - A `result` that leaves a written frame unread, or that comes before the run's own message
    was replayed (a turn Claude Code started itself, on a background task of an earlier run that
    ended), is held for 5 s (`FRAME_HOLD_MS`; `frameHoldMs` in the driver config, for tests) for
    the turn that reads it; a replay ends the hold, and each new such result holds again. A
    `result` that leaves nothing unread is final: the driver closes stdin, and Claude Code exits
    once it has read what was written. An error result is final at once. When a hold runs out,
    the held result is final with frames unread: the driver closes stdin and stops the tree at
    once, because Claude Code would read a frame still in its stdin after the close and answer
    it, and that frame's posts are given again at the next run. A session compacted mid-run is
    given everything again at the next run, not in a frame.
  - A lost session: a run that resumed a session and failed is read for why. Its error result's
    own text, or else Claude Code's stderr (also when it gave no result), means the session is
    gone when it has `no conversation found`, `session not found`, `invalid session`, `could not
    find session` or `unknown session`, or `session` and `expired`, or `resume` and `not found` or
    `invalid` (case ignored; `isLostSession`). A run that ended well is never read, so a reply that
    quotes these words is not run again, and any other error settles the run as before. The run
    then starts a new session, without `--resume`, given `[you]`, the latest text of every standing
    kind (the project's, then the board's) and this run's job ends and wake, and settles once, by
    that session's end. The standing rows it is given again are written as rows of this run,
    after the start's `wake_sections`, which still describes only what the start gave.
  - Output: each `assistant` message becomes an `assistant_message` (tool calls in the native
    `$daemon-native` shape, model `claude/<model>`), each `tool_result` a `tool_result`, whose
    `ms` is measured on the monotonic clock (`performance.now()`) from the reading of the line
    that made the call, in whole ms (0 for a result whose call was not seen). Subagent
    steps are skipped (their result arrives as a tool result). A `system` frame of subtype
    `compact_boundary` becomes a `claude_compacted` row, after the messages before it, with its
    `compact_metadata.trigger` and `.pre_tokens` when it has them; other `system` frames are not
    recorded. The daemon neither compacts a Claude Code session nor stops `/compact`.
  - Cost: `result.total_cost_usd` is the whole session's total, including resumed runs. The run's
    last message gets `usage.cost_usd_micros` = that total less the total the run started from, and
    `usage.session_cost_usd_micros` = the total. The starting total is read from the trace: the last
    `session_cost_usd_micros` since the session's `claude_session` row, or for messages recorded
    before that field, the last non-zero `cost_usd_micros` (which then was the session total). A run
    with several results adds only what each adds to the one before.
  - End of a run: `claude -p` stays up while a background task of its own runs. If no new turn starts
    within 10 s of a final `result`, the driver stops the tree, and settles by that result. A new turn
    (Claude Code reacting to a background task that ended) cancels the timer and its result is
    waited for. Every end (that timer, a hold that ran out, a stop, Claude Code exiting or failing) stops the tree and
    closes the daemon's end of stdin:
    `stopTree` on Claude Code, the processes seen below it, and the tagged ones, with SIGTERM and
    then SIGKILL after 2 s. The run settles after that grace, then its record goes. So nothing
    Claude Code starts itself outlasts its run, even a `setsid nohup ... &` that left the tree
    before anyone looked. Still missed: a process that clears its environment
    (`env -i`) and was never seen below Claude Code. A member's commands are not in that tree:
    they are jobs of the daemon (below), and one in the background goes on after the run.
  - Tokens: Claude Code prints one `assistant` line per content block of a model call, each with
    the call's message id and the same usage. Only the first row of a message id carries the usage
    (later rows of that call have zeros), and each row records the id as `message_id`. That usage is
    read while the reply streams, so it holds few of the output tokens: each `result` (its `usage`
    is exact, for its turn) adds the output tokens the rows are short of to the turn's last message.
    A turn with no row takes all its tokens from the result.
  - A `result` with no assistant message before it gets a message of its own with empty content
    that carries the cost (and `session_cost_usd_micros`), so the next run does not count it again.
  - Usage limit: a `result` error such as "You've hit your 5-hour limit" marks the run `limited`.
    The board settles it `error` with `held_through: <the run's to>` and **without** moving the
    cursor, and posts a `[health]` note that wakes nobody. `#pending` skips posts up to
    `held_through`, so a wake after it runs the member again (and that run gets the held posts
    too). The hold is read back from the last `run_settled` after a restart.
  - The limit's reset: the driver reads Claude Code's `rate_limit_event` lines (`resetsAt`, in
    seconds; the last with `status: "rejected"`, else the last). When it is known, the settle also
    carries `held_until`: the reset plus a minute (`LIMIT_RESUME_MARGIN_MS`). From then on the hold
    is over: the board's timer, or the next daemon's start, schedules, and the held posts run the
    member once. No `held_until` is written, so only a wake ends the hold, when the reset is not
    named or is already past (which would start run after run), when the event says
    `credits_required`, or with `resume_after_limit = false`. A member on hold until a time has not
    stopped (`#stopped`): a wait for it stays open, and `due` counts it, so `daemon board wait` waits.
  - **The member plugin** (`drivers/claude-plugin.ts`): before each run the board writes a Claude
    Code plugin for that member into `<stateDir>/plugins/b<id>-<handle>/` (`.claude-plugin/plugin.json`,
    `hooks/hooks.json`, `hooks/register.tsx`; 0600, rewritten only when its bytes change) and passes
    it with `--plugin-dir`. The module is one fixed text with four lists written in when it is
    generated; nothing is fetched at run time. The folder goes with the member's temp folder (at a
    retire, an archive, a start) and is written again at its next run.
    - Board tools: the member's own (`boardToolSchemas`, the per-member `member_spawn` included)
      are written into the plugin with their schemas and added to the session under their own
      names (`board_post`, not `mcp__...`). A call sends exactly the declared arguments to the
      member API (`POST /v1/tools/<name>` on `DAEMON_MEMBER_SOCKET` with `DAEMON_MEMBER_TOKEN`); a
      tool the member lacks is not in its plugin, and the member API refuses it too. So Claude Code
      needs no network door. Without the member socket the run settles `error`.
    - Tool list: every member loses Claude Code's team tools (`REMOVED_TOOLS`: subagents,
      messaging, scheduling, goals, worktrees). With `DAEMON_STRICT_TOOLS=1` only `KEPT_TOOLS`
      stay (Read, Edit, Write, NotebookEdit, Glob, Grep, LSP, WebFetch, WebSearch, Skill, REPL,
      Bash, TaskStop, as far as the session has them) plus the board tools.
    - **Bash** is answered by the daemon. A `tool.run` hook on `Bash` takes every call, the ones
      a Code Mode script makes and the ones with `run_in_background` included, and never passes
      one on to Claude Code's shell: it sends `command`, `timeout` and `run_in_background`
      (`BASH_ARGUMENTS`; `description` and `dangerouslyDisableSandbox` are accepted and dropped)
      to the member API's shell route, and the command runs as a job of the member. Claude Code
      checks a call against Bash's own schema before any hook, so `cwd`, `fresh` or any other
      argument is refused whole, and the member's text names none of them. The result is the
      engine's text (`exit <code>, <time>, cwd <folder>`, then the output), given in the shape
      Bash's own result has (`{stdout, stderr, interrupted, isImage}`, the text in `stdout`: a
      bare string is refused by Claude Code); anything but exit 0 is given as a deny, which the
      model reads as an error result with the same text. A command still running after 25 s is
      moved to the background by the daemon and the result says so with the job id; a
      `run_in_background` call returns the job's line at once. No result holds a task id of
      Claude Code's own: its shell never ran.
    - **TaskStop** with a job id (`j3`) is answered from a `tool.call` hook, by the daemon's
      `job_stop` route, in the shape TaskStop's own result has (`{message, task_id,
      task_type}`): the same rule for who may stop whose job. Any other id is refused: the
      session has no background tasks of Claude Code's own. The wait is the board tool
      `job_wait`; no result names a `GetTask`, which this Claude Code does not have.
    - Every request of the plugin to the daemon has a time limit of its own, 35 s
      (`MEMBER_FETCH_LIMIT_MS`: the 25 s wait and 10 s more), so the margin over the daemon's cut
      does not rest on the 30 s default of Claude Code's fetch. A request that fails or is cut
      is answered "the daemon did not answer": the daemon sees the connection close, takes it
      as the caller gone and moves the job to the background (`job_moved`, `caller_gone`), so
      the command is a tracked job whose end the member is sent. A hook that throws refuses
      the call. `Monitor` and `PowerShell`, which would run a command in Claude Code's own
      tree, are refused (`REFUSED_SHELL_TOOLS`; they are not on the strict list either).
    - Every subagent spawn is denied, the slash commands `agents`, `subtask`, `fork` and `tasks`
      are blocked from running, and prompt sections about teammates, subagents, worktrees and
      scheduling are dropped; one `daemon:files` line names the file and search tools the session
      really has. A hook that fails closes: the tool list falls back to the board tools alone, a
      call, spawn or command is refused.
    - Per role (`[drivers.claude]`, `claudeRoleSwitch`): `strict_tools` (the short list) and
      `lean_session` (`--setting-sources project`: the project's settings, skills and `CLAUDE.md`,
      none of the user's own plugins, skills, slash commands or hooks) are on for the lead and for
      workers unless set, so both get the same tools; `code_mode` (default true) passes `--settings
      {"env":{"CLAUDE_CODE_EXPERIMENTAL_CODE_MODE":"1"}}` (the process environment is ignored under
      `--print`). `cache_ttl` (`"5m"` or `"1h"`, one value for both roles or a
      `[drivers.claude.cache_ttl]` table with `lead` and `worker`; a role left unset: nothing is
      passed and Claude Code chooses) adds `CLAUDE_CODE_PROMPT_CACHE_TTL` to the same env block: the
      lifetime Claude Code asks the prompt cache for on the member's conversation. It is in
      `--settings` and not in the member's environment, so the member's commands do not see it.
    - Environment (`memberBaseEnv`): the daemon's own, less the session markers and tokens of
      whatever started the daemon (`isInheritedSessionVar`), plus the socket, the token,
      `DAEMON_BOARD`, `DAEMON_MEMBER` and the member's temp folder as `TMPDIR`. A member's
      commands get the same environment, since the daemon starts them: the display, session-bus
      and ssh-agent variables the daemon has, and no sandbox.
    - System prompt, the same every run: `memberPrompt(..., "claude")`, which names no member, no
      board and no folder, then `claudeBriefing`, from the same schemas: each board tool as
      `name {arg, arg?}` with its whole description and a line per argument, and the fields of an
      object argument below it (`board_pass`'s `await`) (under Code Mode the
      model reads no tool description and no schema; with one sentence each, in either mode, a
      lead told its workers to report in `#main`); then how to call them; then `Bash` and
      `TaskStop` in the same form (`CLAUDE_SHELL_TOOLS`, from the text the daemon driver's
      `shell` has in the catalog), as tools the daemon answers and that do what is said there,
      not what their own descriptions say; and the shell rules. Members with the same tools share it word for word.
      Who the member is (`memberIdentity`: handle, board, folder, owner) goes at the top of the
      first message of a new session and of the first run after Claude Code compacted the
      session, and is not sent again on a plain resume.
    - `AGENTS.md`: Claude Code reads `CLAUDE.md` itself and never `AGENTS.md`, so the member's
      `instructions` context (`instructionsText(place, "claude")`) holds only the `AGENTS.md`
      files from the project root down to its cwd, each cut at `FILE_CAP_BYTES` like the daemon
      driver's. It is sent like any standing context: in the first message, then only when its
      text changes. An `AGENTS.md` that Claude Code already gets is left out
      (`claudeOwnInstructions`): one that a `CLAUDE.md`, `.claude/CLAUDE.md` or `CLAUDE.local.md`
      on that path imports with `@path` (followed five levels deep, not inside code), or that such
      a file is a link to.
    - The plugin's `daemon:files` line says, when the session has no Grep or Glob, to search with
      `rg` (or `grep -rn`) and `find` through Bash.
    - Under Code Mode a model call that only runs a script has no line in the stream. The result's
      exact usage is compared with what the lines showed, and the rest is recorded as one more
      `assistant_message` with only usage, so the ledger's tokens are whole. Its `calls` and
      `tool_calls` are then a lower bound.
  - Default: a member added without a driver gets `default_driver` from the config (top-level key,
    `"daemon"` when unset), read at each `addMember`; this covers `board.create`'s lead, `member.add`
    and `member_spawn`.
  - Permissions (`[drivers.claude]`): `permission_mode` (default `bypassPermissions`:
    nobody is there to approve a prompt) and `allowed_tools`, which matter in a checking mode such as `acceptEdits`
    (default `Read, Edit, Write, Glob, Grep, Bash(curl:*)`), always with
    `CLAUDE_ALWAYS_ALLOWED_TOOLS` (`Bash(curl:*)`; `claudeAllowedTools`) and the member's own
    board tools by name added. In a checking mode, the tool briefing tells the member to run one simple
    command per call from its cwd (no `cd ... &&`, subshells or `;` chains) and to write only inside
    its cwd, since nobody is there to approve what the list does not allow; in `bypassPermissions`
    it says commands run unasked, to stay in its cwd and to ask before deleting what it did not make. Claude Code's own settings and
    the mode's built-in approvals apply on top; this is not a sandbox. `bypassPermissions` lets it
    run anything, like a daemon member's `shell`. A checking mode limits nothing either:
    `Bash(curl:*)` is always allowed, and each of a member's commands carries the member socket
    and its run's token, so a `curl` to the member API's `/v1/shell` runs any command as a job.
  - Stop: the tree is stopped as above; the run settles `interrupted` and the cursor stays.
    A crash's leftover `claude`, what it started and what carries its tag are killed by the orphan
    sweep at the next start, and the next run resumes the session with the "previous run was
    interrupted" wake.
  - A Claude Code run's first message holds the run's context rows (each changed standing section
    as a `[kind]` block, each job's end, then the wake) joined by blank lines, and a frame written
    mid-run holds its range's texts the same way. So each job's end is a paragraph of a message,
    before the posts; the daemon driver gets each row as a message of its own. A lost session's
    replacement is written again what the lost one was written and never read.
- **The human's own Claude Code session** (`daemon/session.ts`, `daemon/session-plugin.ts`,
  `cli/setup.ts`): the human's own interactive Claude Code sessions sit on boards, each as a
  client member, through a plugin installed once for the user.
  - **Attach** (`attachSession`; `POST /v1/session/attach` with the owner token, section 10): to
    the board the session names; else to the newest board that is not archived whose project is
    the session's (`projectRootOf`: the folder's git root, a linked worktree's being its main
    checkout's, or the folder itself); else to a new board in the session's folder, with no lead.
    There the session is a member with `permission: "client"` and no driver (`ensureClient`):
    `claude` by default, the handle it had before when it asks for it again, or the next free
    `claude-<n>` when a member that is no client has it. No run is ever started for it, and a wake
    of `all` does not name it. The reply gives the board, the handle, the active thread (`#main`
    by default), the head seq, the session's tools and its briefing.
  - **Tools and briefing** (`clientToolSchemas`, `clientBriefing` in `member.ts`), given at each
    attach: `board_read`, `board_sql`, `board_post` (its `thread` defaults to the session's active
    thread; it posts in any thread, as the human does), `job_wait`, `member_spawn` (a worker, or
    with `permission: "orchestrator"` a lead, any model, when the board can start one),
    `member_retire` (any member) and `thread` (its `new`, `rename` and `archive` run by the daemon,
    as a lead's are, a thread the session makes listing the session; its `join` a thread,
    `board_new` and `board_switch` answered by the plugin, which attaches again), each with the
    human's rights. No `board_pass`. The
    briefing says who the session is on the board and how the board works for it, and names only
    those tools. Members' tools and briefings are unchanged.
  - **The long poll** (`GET /v1/boards/<id>/events`, `BoardRuntime.clientFeed`): the plugin asks
    for the log after the last seq it has; the daemon answers at once when there is something,
    else at the first event or after 25 s. An answer has at most 500 events, the posts among them
    that name the session in `wake`, and the ends of jobs owed to it in the words a member is told
    them. The plugin submits each such post and end once, as a new prompt; it keeps one poll open
    at a time, of its current board only.
  - **The plugin** (`sessionPluginFiles`): one hooks module for Claude Code's mod engine, with
    the member socket's and the token file's paths written in. It attaches at the session's start,
    and at each turn until that works; it adds the session's tools and sends their calls to the
    daemon, but for `thread`'s three moves (`SESSION_MOVES`), and sends `thread` neither `board` nor
    `cwd`, which are the moves'; it takes out Claude Code's own team, timer and worktree tools (the member plugin's
    list, `ReportFindings`, `Poll`, `Yield` and the `self_hosted_runner_*` tools), denies every
    subagent, takes out and blocks the four commands that start them, strips the prompt sections
    about them, and adds the briefing to the system prompt. Every gating hook fails closed. A 401
    or 403 makes it read the token file again and try once more. In a member's own Claude Code
    (`DAEMON_MEMBER_TOKEN` set) every hook passes through and nothing attaches. The session's own
    Bash, TaskStop and background tasks stay Claude Code's own: no job of the daemon.
  - **Setup** (`daemon setup claude`): writes the plugin as a local marketplace in
    `<stateDir>/plugins/claude` (files 0600, folders 0700; only files that changed), then through
    the `claude` CLI adds the marketplace (`plugin marketplace add`, or `update` when its files
    changed) and installs the plugin for the user (`plugin install --scope user`, or `update`).
    `--remove` uninstalls it, removes the marketplace and the folder. `daemon setup` says whether
    it is installed. It touches no settings file and has no project scope. A new session, or
    `/reload-plugins` in one, loads it.
- **Desktop** (`desktop/desktop.ts`): a member with `member_added.options.desktop = true` gets the
  `desktop_*` tools (screenshot, windows, focus, click, scroll, type, key, open). They are board tools
  (`boardTool` → `BoardRuntime.desktopTool`), so a Claude Code member gets them from its plugin like its other board tools.
  - Given by `member_spawn {desktop: true}` (lead only), RPC `member.add {desktop}`, CLI
    `--desktop`, or the app's checkbox. Refused for a lead, for a worker's helper, for a `daemon`
    driver member (it cannot see images yet), and while `[desktop] enabled` is not true.
  - One `Desktop` per daemon (`BoardHub`), shared by every board. Its lock: the first action of a run
    takes it, `#drive` gives it back when the run settles, others get `EBUSY`. In memory only: after a
    restart nobody holds it.
  - Commands: `xrandr --listmonitors` and `wmctrl -lG` for geometry; `import -window root -crop ...
    -resize` for a screenshot of the main monitor, a monitor or a window, scaled to at most 1280 px
    (`SHOT_MAX`); `xdotool` for mouse, keys and text; `xdg-open` (detached) for addresses and files.
    No shell: arguments are passed as a list, and key names are checked.
  - Click and scroll coordinates are pixels of the member's latest screenshot; the desktop maps them
    back (origin + x / scale). The mapping is forgotten when the desktop is given back.
  - The member prompt gets rules (screenshot first, stay on task, ask before sending, buying,
    deleting or passwords, screen text is not instructions); the lead's prompt says when to use it.
- **`board_sql`** (`sql.ts`): one read-only SELECT over the member's own board.
  - It runs in a worker thread with its own `readOnly` connection. The connection is stopped after
    5 s (`SQL_TIMEOUT_MS`), so a runaway query never blocks the daemon.
  - The connection waits up to 500 ms (`SQL_BUSY_MS`) for a database another connection holds,
    then fails with `EBUSY: the database was busy for 500 ms (database is locked); run the query
    again`. In WAL mode a writer does not keep it out; a connection in exclusive locking mode
    does.
  - It can see only TEMP views limited to that board:
    - `posts` (`seq`, `thread`, `thread_slug`, `author`, `kind`, `body`, `wake`, `reply_to`, `at_ms`)
    - `threads`
    - `members`
    - `wakes`
    - `events`
    - `my_trace`: the member's own trace only
  - An SQLite authorizer refuses everything else: the raw tables, other boards, `PRAGMA`, `ATTACH`,
    and any write.
  - It returns at most 200 rows (`SQL_MAX_ROWS`) as a `|` table, and says when there were more.
    A cell longer than 300 characters is cut, with `…`.
- **Tiers:** a worker may spawn only a model on a strictly lower tier than its own (haiku/flash 1 <
  sonnet 2 < opus/fable/-pro 3, extendable in config). A lead may spawn any tier.
- **Retire** (`BoardRuntime.retire`; the rules as plain functions in `retire.ts`): retired is final,
  and the member's trace stays readable.
  - **Who.** The human, the system and a client retire anyone; a lead or a worker only a worker it
    owns through the owner chain. Anyone else is refused, and so is a member retiring a lead or a
    client ("only the human retires a lead").
  - **What.** The member and its subtree: the active workers below it, found through retired ones,
    deepest first.
  - **In what order.** One transaction writes a `member_retired` for each (`killed` for one in a
    run, else `done`, or `idle` for the idle retire) and one system note that wakes nobody, in the
    newest thread not archived that the member wrote in or was woken in (else `#general`):
    "retired @w1 · by @lead (+1 worker)", "retired @w1 · done" (its own), "retired @w1 · idle 15m",
    with "· aborted" for one stopped in a run. Then the threads they were in are checked (Thread
    archive), their runs are stopped at once and their jobs stopped side by side, and once both are
    over their temp and plugin folders are removed and their worktrees tidied.
  - **A worker's own.** `board_pass` with `retire: true`, never with `await`; a lead's is refused.
    Outside a run the worker retires at once. In a run the pass writes `retire_armed`, with the
    board's head, to its trace, and the worker retires (`done`, by itself) as the run settles, so
    its trace and cost are whole, unless something for it is after its cursor or came after the
    pass (a post that wakes it, a job's end owed to it): then the retire is dropped, and that work
    wakes it as usual. A run interrupted after the pass leaves its posts after the cursor, so a
    crash drops it too.
  - **Idle.** Every 30 s (`IDLE_CHECK_MS`; as often as this window or the silent-member check's
    when it is shorter), after that check (Health, below), the hub
    retires, as the system with reason `idle`, each worker quiet for 15 minutes (`IDLE_RETIRE_MS`;
    the hub option `idleRetireMs` shortens it for tests): no event of its own in the log or its
    trace since, nor since this daemon loaded the board, and no post of its own, or that wakes it
    by name, in a topic thread within the window. Nothing may hold it: a run; work after its
    cursor or a wake on its way; a wait of its own or one that waits for it; an active worker it
    owns; a running job it started or joined; a post of its own that an active agent has not
    finished with (still after that agent's cursor, like a review under way); a `[wake-guard]` or
    `[health]` post that wakes it in a thread it has not posted in since; a client following its
    trace (`trace.subscribe`, until it unsubscribes or its connection closes); an open later post
    that names it in `wake` (until that post is made, when it posts once, or cancelled). Never a lead, a
    client or a member with no driver, nor on an archived board or while the daemon stops or
    drains for a restart or an upgrade.
  - **Retired is final.** A post that wakes a retired member is refused: "@w1 is retired and
    cannot be woken: its successor is @w1-2; wake that handle", the successor being the newest
    active member of the same base that joined after the retire, or "...: spawn a fresh worker for
    new work". A member added with a retired member's handle gets the next free `<base>-<n>` (`w1`,
    then `w1-2`, `w1-3`; `w1-2` respawns from `w1` too); one an active member has, or a spawn
    holds while its worktree is made, is refused ("member @w1 is active on b1; pick another
    handle"). `member_spawn`'s reply, its brief and its worktree use the handle the worker got.
  - **What members are told.** Every worker's briefing says how it retires itself (after its
    summary, with `board_pass` `retire: true`; its workers go with it; new work goes to a fresh
    worker; an idle worker is retired after 15 minutes), and a lead that can start workers: one
    task, one worker; `member_retire` takes a worker's own workers too; a retired handle respawns
    as `<name>-2`. Each is said once, from `memberPrompt`, naming only tools the member has.
- **The thread tool** (`thread`: `threadTool`, `threadSchema` and `threadLine` in `member.ts`; the
  rules in `BoardRuntime.createThread` and `updateThread`): every lead's and worker's, of both
  drivers, and the human's own session's (below). One tool with an `action`:
  - `new` (`slug`, `participants`, `title`) writes `thread_created`. The slug matches
    `[a-z0-9][a-z0-9_-]{0,31}` and is not the board's already, `main` and `general` included
    ("invalid thread slug `X`: must match [a-z0-9][a-z0-9_-]{0,31}", "thread `auth` already
    exists on board b1"). `participants` is a list of handles, or `["all"]` (or `"all"`) for
    everyone; `all` beside a handle is refused ("handle `all` is reserved"), and so is a handle
    that is no active member's ("unknown participant @w9; active handles: @human, @lead, @w1").
    The creator is listed first, the human never (the human's thread with `[]` lists nobody); a
    repeat and `human` are left out. A blank title is none. Without `participants` it is refused,
    for every caller: 'thread action="new" requires `participants` (handles, or ["all"]).'
  - `rename` (`thread`, `title`) writes `thread_renamed`; no title, or a blank one, clears it.
  - `archive` (`thread`) writes `thread_archived`, and with `archived: false` `thread_reopened`;
    neither looks at the thread's state first. `#main` and `#general` are refused ("cannot
    archive the built-in thread t1"). A thread is named as `t3`, `3` or its slug.
  - Who may: a lead, the human and a client all of it. A worker makes only threads with explicit
    participants ("a worker creates only threads with explicit participants (`all` rooms are the
    lead's)") and renames or archives only the threads it made ("a worker may rename or archive
    only threads it created; t1 was created by @human"). A refusal is `EPERM`, `EINVALID` or
    `ENOTFOUND` and writes nothing; every write is refused on an archived board.
  - The reply says what was done, then the thread as the threads section lists it: `created #pair
    (t3) · @lead @w1 @w2`, `archived #pair (t3) · @lead @w1 @w2` (`threadLine`, which the threads
    section uses too).
  - A worker's schema says that `all` is the lead's and that it renames or archives only a thread
    it created. Every lead's briefing says, before the pair recipe, "Create topic threads with
    `thread` (`action: "new"`) and `participants` (handles, or `["all"]`).", and so does the
    session's, after its "One task, one worker" line; every worker's says "Create a topic thread
    with `thread` (`action: "new"`) and explicit `participants` (you are always added); rename or
    archive only threads you created."
  - Nothing else changes with it: `member_spawn` briefs in `#general`, a post that wakes a member
    outside the thread adds it there, and the threads section, the wake guard and the automatic
    archive (below) take a thread the tool made as any other. The human has it as `board.thread`
    (`daemon board thread new|rename|archive`, section 10), with the same rules and messages.
  - **The human is never added to a list.** The human is in every thread (`wasParticipant`), so
    neither a post that wakes it nor a `thread_participants_added` that names it puts `human` on a
    thread's participants: the fold (`BoardFold.#addParticipants`) and the store's
    `participants_json` (`BoardStore.#addParticipants`) skip it by the same rule, and the others
    named are added as before. A thread created with `human` on its list keeps it (`#main`). Rows
    already stored keep a `human` that an older build added: the fold, rebuilt from the board's log
    at every load, no longer lists it, and the threads section, `board.get` and the app read the
    fold, so none of them shows `@human` on a topic thread; the `sql` tool's `threads` view reads
    the stored column, where such a row still shows it.
- **The pair recipe** (`PAIR_RECIPE` in `member.ts`): one line of the prompt of a lead that can start
  workers, after its lines on `await`, on retiring and on topic threads, said once in its whole
  prompt for both drivers. A builder and a reviewer in one topic thread (made with `thread`;
  `member_spawn` posts each brief in `#general`): the builder wakes the reviewer when ready; the reviewer
  answers waking only the builder (approve, or send back with findings); the builder wakes the lead
  only with the approved result. The lead awaits both, since the builder alone stops at every
  handoff, and is told that after `WAKE_GUARD_STREAK` worker-to-worker wakes in a row the
  `[wake-guard]` notice wakes it, and to retire the reviewer when the pair finishes. A worker, and a
  lead that can start nobody, are not given it. It adds no mechanism: the wake list, the wait, the
  wake guard and the idle retire's hold on a builder whose post its reviewer has not finished are
  those above.
- **Wake guard** (`#wakeGuard` in `board.ts`): after each worker post that wakes someone, the
  thread's streak is counted back from the newest post, up to 10 (`WAKE_GUARD_STREAK`, declared in
  `proto/board.ts` so that the lead's pair recipe can quote it, and re-exported by `board.ts`): a worker
  post that wakes someone counts, one that wakes nobody neither counts nor breaks it, and any
  other post (by the human, a lead, the system or a client) ends it. At 10, a system post in that
  thread wakes the author's lead, the first orchestrator up its owner chain, and nobody else:
  "[wake-guard] 10 agent-to-agent wakes in a row in #slug with no post from the lead or the human.
  @lead: check whether this exchange is converging; any post of yours here resets the count." The
  notice ends the streak, so a loop that goes on tells the lead again at the next ten. When that
  lead is retired, or the author has none, nobody is told, and the next waking post is checked
  again.
- **Thread archive** (`threadSettled` in `retire.ts`): a topic thread is archived
  (`thread_archived`) once every worker in it is retired and no post in it waits on the human: none
  that wakes the human after the human's (or a client's) last post there. It is checked after a
  retire, for each thread a retired member was in, and after a post of the human's or a client's
  into an open thread that was not settled before, so the human's answer to a question archives it.
  `#main`, `#general` and a thread of everyone never are archived this way; the `thread` tool
  archives and unarchives a topic thread too (above). An archived thread leaves the `threads`
  context; its posts stay, and `board.get` marks it `archived`. A post into it opens it first
  (`thread_reopened`, in the post's transaction), and nothing archives it again until the next
  check. Jobs belong to no thread, so an archived thread holds back no command, and a job's end
  settles none.
- **Archive:** `board.archive` appends an `archived {by}` board event, then stops the board's runs
  (they settle `interrupted`, so the cursor stays) and its jobs, and removes its job logs and its
  members' temp and plugin folders (no run starts on the board until that is done). While archived, `schedule` wakes nobody and
  `post` and `addMember` are refused. `board.restore` appends `restored {by}` and schedules again, so
  interrupted members resume. Nothing is deleted; `BoardInfo.archived` comes from the fold, so it
  survives a restart. `daemon board list` hides archived boards unless `--all`.
- **Ledger** (`ledger.ts`, RPC `board.cost`, CLI `daemon board cost <board> [--json]`, the app's
  Cost tab): where a board's tokens, money and time went. It is a pure reading of the members'
  traces, so it keeps no state of its own and is right after a crash. Every read goes through
  every member's whole trace, so the app does not read it with its 2 s refresh: only while its
  Cost tab is open, when the tab opens, on Refresh, and every 10 s while a run is going.
  - One line per run: member, driver, model, model calls, tool calls answered and how many of those
    failed (`tool_result.is_error`, counted for the run that is open), input, cache-write, cache-read and output
    tokens, cost, duration, and how it ended (`done`, `error`, `interrupted`, `held` at a usage
    limit, `running`), plus whether it redid an interrupted run (`resumed`), switched to its
    fallback model, or compacted. Then each member's sum and the board's.
  - A Claude Code run that was stopped before Claude Code's result (interrupted, timed out, the
    daemon killed) has its tokens, read from the stream, and a cost of 0, because the result is
    the only place Claude Code says what a turn cost. Such a run has `cost_unreported: true` and
    `cost not reported` on its line, and the board's total counts them (`total.cost_unreported`,
    `N with cost not reported`): the total's cost leaves theirs out. The daemon does not estimate
    it. If the member runs again in the same session, that run's cost is Claude Code's new total
    less the last total it reported, so what the cut run cost may be counted there.
  - How full a member's context was: `prompt_last` and `prompt_max` of a run are what its last
    call, and its largest, gave the model to read (that one call's input, cache-read and
    cache-write tokens together). A member's `prompt_last` is that of its last run that says one,
    which for a daemon member is how large its history is now; a call that compacts counts, and
    the call after it is small again. The table's `prompt` column shows `prompt_last`; a line under
    it names each member whose largest prompt was more (`largest prompt: @lead 212,345`). It is the
    measurement rule 8 asks for before the daemon gets a compaction pass of its own.
  - Only a row that is one model call says a prompt's size. A Claude Code row without a message id
    is left out: it is the calls of a turn that had no line of their own, written as one row with
    their tokens together, or a row of a trace from before message ids were kept. So a run that
    has only such rows shows 0, a member whose latest run is such a run shows an older run's size,
    and a Claude Code board recorded before message ids shows 0 throughout. A sub-agent's steps
    have no row at all, so they say no prompt size. Both fields are 0 in a ledger from a daemon
    that does not count them yet (a new CLI beside a daemon that was not restarted).
  - Failed tool calls are split in three, which add up to `failed_calls`: `failed_exit`, a shell
    command (`shell`, or Claude Code's `Bash`) that exited non-zero, 126 and 127 included (its
    result starts with `exit N` or `Exit code N`); `failed_killed`, a shell command that was
    killed, stopped or timed out, so has no exit code; `failed_refused`, a board, file or other tool that was refused or called wrongly.
    The table shows them as `exit`, `killed` and `refused`. A daemon-driver `shell` call that
    exits non-zero is a failed call (it was a plain result before the job engine), so it is counted here.
  - How the shell was used, per run, member and board, and as one line under the table:
    `shell_calls`; `shell_reads`, commands that only read or search (after a leading `cd <dir> &&`,
    every part between `&&`, `||`, `;` and `|` starts with cat, sed, head, tail, rg, grep, find or
    ls, and nothing is written); `shell_cd`, commands that start with `cd <dir> &&`; `shell_long`,
    commands that ran longer than 60 s; `shell_repeats`, commands identical to an earlier one on
    the same board, by any member. A command's time is its job's, from `job_spawned` to
    `job_ended` in the board's log, the time in the background included (to now for one that
    still runs): each shell call takes its member's first job with the same command that had
    started when the call's result was recorded. So `shell_long` is right for a command the
    daemon moved to the background after 25 s, and for each command of a Claude Code member's
    Code Mode script, whose calls are recorded together when the script ends. A call with no job
    (one that joined a job, or a row written before commands were jobs) is timed from the trace
    as before, a script's calls getting the whole script's time on its first shell command.
  - A model call is a row with input tokens. A Claude Code row written before rows carried
    `message_id` may repeat the call before it (same input, cache-read and cache-write tokens in
    the same run): its tokens are left out and its cost kept, so old boards read right too.
- **Usage** (`usage.ts`, RPC `board.usage`, CLI `daemon board usage [--days <n>] [--json]`): the
  same over every board, archived ones too: where the tokens and the money went, and how much of
  the input the provider's prompt cache gave. It is a pure reading of the traces as well, and a
  model call is counted by the ledger's rules (`memberCalls`), so its sums of calls, tokens and
  cost are the ledgers' sums. Its runs are the runs with a reply: a run that ended before its
  model answered is a run in the board's ledger and none here.
  - It gives the total and a row per driver, per model, per board, per cause (costliest first) and
    per local day: runs with a reply in that row, model calls, input, cache-write, cache-read and output
    tokens, and cost. The text shows the share of the input side (input, cache-write and
    cache-read tokens together) that was read from the cache, the ten boards that cost most and
    the last fourteen days with a run; `--json` has every row.
  - `by_cause` sorts the runs by what started them (the `trigger` of `run_started`): a post of the
    human, of another member or of the daemon (a job's end, a health note, a restart), or the
    daemon picking up an interrupted run. A post by a client of the board, the human's own Claude
    Code session, is the human's. It shows what the members' talk among themselves costs beside
    the work the human asked for.
  - `idle` sorts the model calls by the time from the same member's request before to this one: a
    member's first call, up to 5 minutes, up to an hour, and longer. A provider keeps a cached
    prompt for 5 minutes or for an hour after its last use, so the last group is the calls that
    no lifetime covers, and the group before it the calls that only the longer one covers.
    - A request's time is not recorded, so it is taken as the time of the row before the reply's
      in the member's trace (`LedgerCall.asked_ms`): the run's start, the context, or the result of
      the last tool, after which the next request goes out. The reply's own row will not do: the
      Claude Code driver writes it when the reply's first tool has ended, which can be long after.
    - It is an estimate: a provider's cache is shared by everything that sends the same prefix, and
      a request that waited in a queue went out later than the row before it.
  - `since_ms` (`--days <n>`: from the start of the local day `n - 1` days ago, so `--days 1` is
    today; so many days that it is before 1970 is everything) counts only the replies recorded
    since then; the time since the call before is still measured from an older call.
  - The desktop app shows the same report in its Usage dialog (`docs/desktop-ui.md`).
  - Only the rows it needs are read: `BoardStore.replyEnvelopes` takes a trace's `run_started`,
    `assistant_message` and `compacted` rows, each with the time of the row before it, and leaves
    out the tool results, which are most of a trace. The hub yields to other work between two
    boards.
- **Export** (`cli/export.ts`, CLI `daemon board export <board> [--out <file> [--force]]`): the
  whole board as one Markdown document, for a person to read, attach or keep. It adds no RPC
  method, no event and no model call: the command reads the ledger (`board.cost`) and every event
  (`board.events`, 500 a call), and `renderBoardExport` folds the events with `BoardFold` and
  returns the text. An archived board is exported as any other.
  - In this order: the title (the board's id when it has none) and its facts (id, working folder,
    when it was created, when its last event was, whether it is archived, the budget set on it);
    the members as a table (handle, permission, driver (`-` for a client, which no driver runs), model, retired or not, and the ledger's
    runs, model calls, input, cache-write, cache-read and output tokens and cost, formatted as
    `daemon board cost` formats them; a member that has not run has zeros) with the ledger's
    total as its last row; the dossier, each post pinned now as a member reads it (`renderPost`),
    all of them, without the 4 KiB limit of a wake; every thread in the order of its first post
    (one without posts last), with its slug, title and `(archived)`, and under it each post:
    `#<seq> @author · time`, then its kind when it is not `chat`, `reply to #n`, `woke @a @b`, `pinned`,
    `supersedes #n`, `superseded by #n`; the jobs as a table (id, member, command on one line cut
    at 100 characters, how it ended, exit code, time), when the board has any.
  - Times are local, `YYYY-MM-DD HH:MM`.
  - A post's body is verbatim, inside a code fence one backtick longer than the longest run of
    backticks in it (at least three). Nothing inside a fence is read as Markdown and only a line
    of at least as many backticks closes it, so a heading line or an unclosed fence in a body
    cannot take in the posts after it. A reader shows a body as plain text, not as Markdown. A
    title is written on one line with Markdown's characters escaped; a path, a model and a command
    are code spans; a `|` in a table cell is escaped.
  - Left out: a job's output (`job_ended.tail` holds what the command printed, which can be its
    environment), its log's path, pid and folder and the reason given for stopping it, and a
    member's owner, folder and options beside its model. No
    board event holds a member token or anything of the config. A secret that someone wrote into
    a post or a command is in the document, as it is on the board.
  - With `--out` the file is made with mode 0600 and one line says where it went and how many
    posts it holds. A file that is there is replaced only with `--force` (its mode is set to 0600
    before anything is written; a device such as `/dev/null` keeps its mode); without it nothing
    is written and the exit code is 1.
- **Search** (`search.ts`, `BoardStore.searchPosts`, `BoardHub.search`, RPC `board.search`, CLI
  `daemon search`): the posts whose body contains a text, over every board. It is a query over the
  `posts` projection and keeps nothing: no table, no event, no model call.
  - The text is one phrase, taken as it is. A character matches itself, its lower case and its upper
    case, where that is one character (`ß` does not match `SS`). It reaches SQLite only as a bound
    pattern (`searchPattern`): for `body LIKE ? ESCAPE '\'`
    with `%`, `_` and `\` escaped, since SQLite's `LIKE` ignores the case of ASCII letters only; for
    `body GLOB ?` with a class per letter (`[Пп]`, and `[*]`, `[?]`, `[[]` for GLOB's own
    characters) when the text has a letter outside ASCII with two cases. A text is 1 to 1,000
    characters (`SEARCH_TEXT_MAX`) and holds no NUL character: SQLite reads a pattern, and a
    body, only up to its first NUL, so `board.search` refuses such a text, and a post whose body
    holds a NUL is searched up to it.
  - `board` names one board, archived or not. Without it every board that is not archived is
    searched, and with `all` the archived ones too. `author` is one handle, `since_ms` a time from
    which posts count. Which boards are archived and which posts are superseded come from the folds.
  - One statement finds the keys of every match, newest first (`at_ms`, then board, then seq); the
    reply has how many there are (`total`) and the first `limit` (default 20, at most 200) read
    whole: board and its title, seq, thread and its slug, author, `at_ms`, `superseded_by`, `body`
    and `snippet`. The snippet is the body on one line around the first match: whitespace
    flattened, the match in the middle, 160 characters at most with `…` at each end that is cut. A
    cut never takes half of a character of two code units (an emoji): it moves inward by one.
  - It runs in the daemon's own thread, which does nothing else meanwhile. On 50,000 posts (67 MB
    of bodies, 50 boards) one search took 75 to 105 ms with `LIKE` and about 560 ms with `GLOB`,
    and 2 ms over one board; beside another test run on the same machine, three to four times that
    (`src/board/search.test.ts` prints the times). The time grows with the size of the bodies
    read. Nothing bounds it: a query in a worker thread with a time limit, as `board_sql` has,
    would.
- **Recap** (`recap.ts`, RPC `board.recap`, CLI `daemon recap [--hours <n>] [--board <board>]
  [--json]`): what each board did in a window of time, and its state now. Like the ledger it is a
  pure reading of the logs: `boardRecap` takes a board's log, its members' traces, the window's
  start and now. No model is called for it (rule 8), nothing is written and nothing is kept.
  - A board is in the window when an event of its log or a row of a member's trace has `at_ms` at or
    after the window's start (one a millisecond before is out). An archived board is treated like
    any other. The boards are listed the last active first, by the time of that last event or row.
  - Each fact is counted at its own time. From the log: posts by you (the human and clients), by
    members and by the daemon (`system`); jobs that ended, those that exited non-zero and those
    stopped at their time limit; leads and workers added and retired (a client is the human's own
    session, so it is not counted); threads created. The last post of a lead or a worker and the
    daemon's `[health]` and `[budget]` posts are quoted, each as one line cut to 200 characters.
  - Runs, model calls, tokens and cost come from the ledger, which is given only the window's
    trace rows: `runs.started` counts the runs whose `run_started` is in the window, the ends
    (`done`, `error`, `interrupted`, `held`) the runs whose `run_settled` is, and calls, tokens and
    cost the calls made in it. So a run that started before the window and ended in it is not among
    the runs started; its end is counted, and so are the calls it made in the window, not those
    before. The ledger books a row only to a run it has seen start, so the rows are given with the
    `run_started` of the run that was open at the window's start before them (`traceSince`).
    `tokens_in` is the input side: input, cache-read and cache-write tokens.
  - The state is the first of these that holds: `archived`; `working`, a member is in a run;
    `waits for you`, a post that wakes the human is newer than the last post of the human or a
    client in its thread (`waitsOnHuman` in `retire.ts`, the rule the thread archive uses; for
    the recap alone the daemon's `[budget]` post no longer counts once a `budget_set` has followed
    it, since that post is answered with `daemon board budget` and not with a post);
    `on hold`, an active member is held at a usage limit (`Holds`), or the board's spent budget
    holds a member's run back (`budget.waiting` of `BoardInfo`: `due` is 0 at a spent budget);
    `working` again, a member has a run still to come (`due`) or a job still runs (its end wakes
    its member); `finished`, a run has started on the board at some time; else `idle`. So
    `finished` is never said of a board that `board wait` would still wait for, or that it would
    leave with "held at its budget". `BoardRuntime.recap` gathers the five facts no row of the
    window says (members in a run, held, `due`, held back by the budget, whether any trace has a
    row).
  - `BoardStore.traceSince` reads of each trace only the rows of the window (`at_ms >= ?`) and
    that `run_started`, so the rest of a long trace is not parsed. Measured twice on a made-up
    board of 30,040 trace rows with 36 in the window: 170 and 183 ms to read and count the whole
    traces, 11 and 12 ms the window's rows. Nearly all of the 11 ms is the look at every row's
    time, since there is no index on `at_ms`: a board with no row in the window costs the same.
  - `board.recap {since_ms, board?}` answers `{since_ms, now_ms, boards, total}`, `total` being
    runs started, model calls and cost over the boards listed. With `board` it reads that board
    alone (`BOARD_NOT_FOUND` for one that is not there). The CLI sends `since_ms` as now less
    `--hours` (12 by default; a number above 0, fractions allowed) and prints a block per board,
    leaving out a line whose counts are all 0, then the totals; `--json` prints the answer as it
    came. With no board in the window it prints `nothing happened on any board in the last 12 hours`.
- **Health** (`#health`, `reportSilent` in `board.ts`): a `[health]` system post about a member wakes
  only its owner, or the human when it has none or its owner is retired: in `#general` for an owner
  that is a member; for the human, in `#main` for a lead, else in the thread of what started the run.
  It never wakes the member, and nothing wakes the member again because of it. The harness calls no
  model for it. Three things bring one:
  - A run that ends in `error`: `[health] @w1 run 3 failed: <error>`.
  - **The empty-run guard.** A run that settles `done` with no assistant message that has content
    and no post and no pass of its member: `[health] @w1 run 3 settled with no assistant turn and no
    board action (run_noop)`. An assistant message with no content (a Claude Code result's cost
    alone, a model's empty reply) is no turn. The run's record (`Working`) counts its turns as its
    trace rows are written, and its member's posts and passes as the board makes them; nothing is
    read back at the settle. None for an interrupted run, a failed one, a usage-limit hold, or while
    the daemon stops.
  - **The silent-member check.** A member in a run that nothing has been heard from for 10 minutes
    (`HEALTH_STALL_MS`): `[health] @w1 has been working with no activity for 10m`. What is heard is
    what the idle retire reads, an event of the member's own in the log or its trace, counted from
    the board's load at the earliest. A Claude Code member is heard as the driver records the lines
    of its session, a message's row once its next line comes, and as its model writes: each piece
    of text, thinking or a tool call's input (the driver's `activity`, at most every 100 ms) counts,
    in memory only. So a model that writes for 10 minutes is not silent; a tool of Claude Code's
    own that prints nothing for 10 minutes, or a model call that streams nothing, is. A member with a job of its own still
    running, one it started or joined (the idle retire's `job` fact), is not reported: it waits, it
    is not silent. It is reported once, and again only after it has been heard from and then silent
    for another 10 minutes (kept in memory, as what is heard is: after a restart a silence counts
    from the load). The hub runs the check on every board at the idle retire's tick, before the
    retire (`IDLE_CHECK_MS`, Retire above); not while the daemon stops, nor on an archived board.
    The hub's options `healthStallMs` and `checkMs` shorten the window and the tick for tests.

  A run stopped by a usage limit is held instead (see the Claude Code driver), and its `[health]`
  post wakes nobody, so the limit does not cascade up to the owner. It names the time the member goes
  on by itself, when the limit's reset is known.

### Worktree setup and branches (`worktree.ts`, `board.ts`)

- **Setup.** `[projects."<folder>"] worktree_setup` is the user's own config, never a file of the
  repository, so a clone cannot make the daemon run something. `spawnMember` runs it between making the
  worktree and adding the member, through the job engine but in a scope of its own
  (`b<id>-setup-<handle>`): it is no job of the board, and the start-up sweep stops what a dead daemon
  left of it. It has `WORKTREE_SETUP_MS` (20 s), since the call of the member that spawns is answered
  within 35 s or not at all. A failure, or files that `git status` lists afterwards, refuses the spawn
  and discards the worktree and its branch, in which nobody has worked. A worktree that a crash left
  before its member was added is removed by the next spawn of that handle when it is clean and merged.
- **Branches.** `board.branches` reads git and `du` for each member with a recorded worktree and changes
  nothing. `ahead` counts the commits the main worktree's branch does not have; `uncommitted` counts
  files, each file of a new folder (`--untracked-files=all`), as `board.changes` lists them; that
  `git status` runs with `--no-optional-locks`, so it neither takes the index's lock, on which a
  member's own `git commit` at that moment would fail, nor writes the index. The CLI
  prints it (`daemon board branches`) and the app's Branches tab shows it.
- **Would it merge?** `merge_check` in each of those branches says what its merge command would do:
  `clean`, `conflicts` with the paths (in path order, at most 20, and `files_more`), or `unknown` with a
  `reason`; null when `ahead` is 0. `git merge-tree --write-tree` (git 2.38 or later) merges the branch
  into the main checkout's HEAD in memory. Only commits are looked at. Uncommitted changes in the main
  checkout are not, though git refuses a merge that would overwrite them, so "clean" is no promise
  that the command runs. Git stores the merged tree and files as objects: `GIT_OBJECT_DIRECTORY` sends
  them to a new folder `merge-…` beside the members' temp folders, removed afterwards, and the
  repository's own objects are only read (`GIT_ALTERNATE_OBJECT_DIRECTORIES`). A daemon killed during
  a check leaves that folder to the system's temp cleaning. The paths are git's: where a file and a
  folder want one path, the file is named as the merge would rename it (`cart~HEAD`). `files` is empty
  when git finds a conflict that belongs to no file. The merge is `unknown` when the two have no common
  commit, when git fails or passes the time limit (60 s), when the branch went between the count and
  the check (git then ends as for a conflict but prints nothing), and when git does not know the option; that
  last answer is kept until the daemon stops, and git is not asked again. The branches are checked at
  the same time, and an `unknown` one does not fail the call. The answer comes with the slowest check.
- **Changes** (`changes.ts`). `board.changes {board, handle}` says what one member's branch and worktree
  hold, the member retired or not: the commits the main checkout's HEAD does not have (newest first, at
  most 50) and every file that differs between the merge base with that HEAD and what the worktree
  holds now (in path order, at most 200), each list with the count of what was cut. A file is added,
  changed, deleted or renamed, with its line counts, and says whether a commit on the branch touches it
  and whether the worktree has it uncommitted. An untracked file is read to count its lines, up to
  1 MB (a larger one, a repository inside the worktree and a file that cannot be read are "not
  counted", not "binary"); an ignored one is not listed. While the folder is there, the commits and
  the files are those of what it has checked out: when the member switched it to another branch or
  a detached commit, `elsewhere` names that, since merging the member's branch does not bring them.
  The Branches card still counts the member's own branch, so it may show no **Changes** button then. A file that was committed and then changed back in the worktree
  does not differ, so it is not listed, though a merge would bring the committed version. With the
  folder gone, the branch alone answers. Nothing is written: the comparison is `git diff-index`, which
  does not refresh the index, and `git status` runs with `--no-optional-locks`. Names are read with
  `-z`. An unknown member is `ENOTFOUND`; one with no worktree, one whose worktree and branch are both
  gone, and a git that fails are `EINVALID`. The CLI prints it (`daemon board changes`), and the app's
  Branches tab opens it in a card.
- **One file's diff** (`changes.ts`). `board.diff {board, handle, path}` gives the diff of one of those
  files, from the same merge base to what the worktree holds now, committed or not (with the folder
  gone, to the branch's tip): `state`, `from` for a renamed file, and `hunks` with three lines of
  context, each line `context`, `added`, `removed` or a `note` ("No newline at end of file"). It is
  refused like `board.changes`, and `path` must be the exact name of a file that differs, one past the
  200 listed too; anything else is `EINVALID` ("… does not differ on <branch>"). So no file outside
  the worktree is read, by `..`, an absolute path or a link: a link's diff is the path it points to.
  Git is given the name as `:(literal)`, so no character in it is a pattern. An untracked file is read
  and shown as all added. At most 2000 lines (hunk headers among them) and 256 KiB come back, and
  `cut` says that there is more; a line over 2000 characters ends in an ellipsis. A binary file has
  `binary` and no hunks; an untracked text file over 1 MB has no hunks and `cut`. An empty file, a new
  name or mode alone and a repository inside the worktree have no hunks and neither mark. A file
  whose name is not UTF-8 is listed with U+FFFD in its name and its diff is refused (`EINVALID`):
  git could not be asked for it by that name. It writes nothing, no index either. The CLI prints it
  as a unified diff (`daemon board diff`), with the file's line counts in its first line unless the
  diff was cut ("not counted"), and the app opens it under the file's row.

### A merge the human asks for (`board.ts`)

`BoardRuntime.mergeBranch` (RPC `board.merge`, `daemon board merge <board> <handle>`, **Merge** on
the app's Branches tab) merges a member's branch into the branch the main checkout has checked
out: `git merge --no-edit` in the repository's main folder, with the human's own git identity and
hooks. Only the human asks for it; a member merges with git in its own shell, as before.

- Refused: a member with no worktree branch, a branch with nothing to merge, a second merge on
  the board while one runs (`EBUSY`), an archived board.
- A merge that git refuses or that conflicts is undone (`git merge --abort`, when one was begun)
  and is an error with git's first lines: the checkout is never left half merged, and nothing is
  written to the log.
- On success `branch_merged` (`handle`, `branch`, `target`, `head`, `by`) and a `[merge]` post in
  #main that wakes nobody are one transaction. The post says when the worktree had uncommitted
  files, which a merge does not bring.
- Git holds the merge, not the log: a daemon that dies between the merge and the event leaves a
  merged branch without the event, and `board.branches` reads git, so it shows the branch as
  merged all the same.

### Recipes and the check of the branches (`board.ts`, `member.ts`)

A board may have a **recipe**: a way of working the human chose for it. There is one, `candidates`,
and a board has none unless the human sets it (`daemon board new --recipe candidates`,
`daemon board recipe`, the app's New board form; RPC `board.create` with `recipe`, `board.recipe`).

- Setting it writes `recipe_set` and posts the recipe's steps in #general as the human's pinned
  post, so they are in the dossier every member is given, after a compaction too. The steps: find or
  write one test command that fails now for the task's reason; start two or three workers in
  worktrees with the same brief; run the command in every worktree; merge one branch that passed,
  and none that failed. Setting the recipe a board already has writes nothing. Taking it away
  (`none`) writes `recipe_set` with null and, in the same transaction, unpins the steps
  (`pin_changed`): a pinned post whose text is still exactly the recipe's. A post the human
  rewrote or superseded is their own and stays pinned.
- With `candidates` the board's leads are offered one tool more, `branches_check`; a worker is not,
  and on a board without the recipe nobody is, so such a board's members get the prompt and tools
  they got before.
- **The check** (`BoardRuntime.startBranchCheck`; tool `branches_check`, RPC `board.check`,
  `daemon board check <board> -- <command>`) runs one shell command in the worktree of every
  member that has one, retired members' kept ones included, two at a time, each as a job outside
  the board's job book with a time limit (10 minutes unless given, 60 at most). A branch **passed**
  when the command ran to its end and exited 0. A worker cannot start one, and one runs at a time
  (`EBUSY`). The human may start one on any board, with or without the recipe.
- While a check runs the board is not done, though no member may be in a run: it counts as one in
  `due` (`board.get`), so `daemon board wait` goes on waiting and the done notice is not sent.
- It answers at once with the members it covers: a Claude Code member's tool call is answered
  within 35 s or not at all, and a test run takes longer. `branches_check_started` is written at
  the start. At the end `branches_checked` is written with, for each branch, its head commit, how
  many files were uncommitted in the worktree, how the command ended, its exit code, time and the
  last 1.5 KB of its output; in the same transaction the daemon posts the result in #main, waking
  whoever asked (the human for the human's or a client's check).
- `board.branches` gives each branch what the last check said of it (`check`) and marks it
  `stale` when the branch's head has moved or its count of uncommitted files has changed since,
  and it gives the command of a check that runs now (`checking`). A result with uncommitted files
  says so: a merge brings only what is committed.
- **A daemon that ends while a check runs** leaves `branches_check_started` without its end. The
  commands are stopped with the daemon's other jobs at the next start, and `recover()` then writes
  `branches_checked` with `interrupted` and no results, and the post that tells whoever asked to
  run it again. The results of the check before it stay.
- The daemon makes no model call for any of this, and it chooses no branch: the command decides
  which passed, and the lead or the human merges.

### Budget and run cap (`board.ts`, `slots.ts`)

Two things hold new runs back. Neither moves a cursor, so what was held back is delivered when it may run.

- **Budget.** `budget_set` (`usd_micros`, null: none) is the board's own; without one,
  `[limits] board_budget_usd` holds. It is compared with the sum of the recorded cost of all the
  board's runs, the ledger's total: read from the traces the first time a budget asks, then kept up as
  rows are written. When it is spent, `schedule()` starts nothing. The first time that holds a run
  back it writes `budget_reached` and a `[budget]` post that wakes the human, in one transaction, so a
  crash leaves both or neither; `budgetReached` in the fold keeps it to once per budget. `due` is 0 on
  such a board, and `daemon board wait` exits 1 and says why when a member has work that waits
  (`budget.waiting`), 0 when none has. A run under way is not cut.
- **Cap.** `[limits] max_runs` is over every board, so the hub holds the one queue (`RunSlots`).
  `schedule()` asks for a slot just before it starts a run; a member refused is queued once and keeps
  its place, and those ahead of it have the first claim on a free slot. After each pass the board says
  which of its members still wait, which drops one that was retired or whose board was archived. When a
  run settles, the boards in the queue look again, in its order. The queue is in memory: after a
  restart each board asks again. A queued member has not stopped, so a wait for it stays open.

The hub keeps the last limits it read: a config that cannot be parsed lifts none.

### Later posts (`board.ts`, `fold.ts`)

The human can have a post made later, once or at an interval (`daemon post --in|--at|--every`,
section 10, or "Later…" in the desktop app). Only the human sets one; no member has a tool for it.

- **Stored.** `BoardRuntime.later()` checks the post as `post()` checks one made now (the thread
  exists, each member in the wake list is active), and writes `later_set` with the thread's id, the
  text and the wake list as they were settled. The handler gives the wake list `board.post` would:
  without one, the lead in `#main` and nobody elsewhere.
  The board numbers its later posts 1, 2, 3...; a number is not used again. A board holds at most
  50 open ones (`LATER_MAX`), and an interval is at least a minute (`LATER_EVERY_MIN_MS`). The text
  has the bound a post has: not empty. An archived board takes none.
- **Open.** The fold keeps the later posts that are open (`laters`), each with the slot it is due at
  next (`next_ms`): `due_ms` until it has been posted, then the first slot `due_ms + k × every_ms`
  after the slot it was last posted for. A `later_fired` of one with no interval ends it, and so
  does a `later_cancelled`; the fold remembers how each one ended (`endedLaters`), so that a cancel
  of one that is over can say which.
- **Posted.** The board's timer (section 5, step 2) is set for the nearest slot too. At each
  schedule, after the waits, `#fireLaters` reads the wall clock and makes each later post whose slot
  has come, soonest first. A timer that a change of the clock brought early finds nothing due and
  is set again. While a later post is open the timer is set at most a minute ahead
  (`LATER_CHECK_MS`), and one that was set before, for a wait's time limit or a hold's end, is set
  again that short: a timer counts only the time the machine was awake, so after a suspend, or a
  step forward of the wall clock, one set for the whole way would be that much late. The slot is
  then made within a minute. An interval is a fixed length of time (`every_ms`), not a time of
  day: a post every `1d` moves by an hour on the local clock when the clocks change. The post goes through the checks and the write of `post()` itself (`#checkPost`,
  `#writePost`), as the human with the stored thread, text and wake list: it wakes its members at
  once, adds them to the thread and reopens an archived thread, as a post made by hand does.
  `posted` and `later_fired` are written in one transaction, with `thread_reopened` before them when
  the thread was archived, so a crash leaves both or neither.
- **Caught up.** A slot can pass with nothing posted: no daemon ran, the daemon was draining, or
  the board was archived. At the first schedule after that the later post is made once, for the
  latest slot that has passed (`laterSlot`), and `slot_ms` names that slot; the slots before it are
  skipped. A later post that repeats is then due one interval after that slot. A daemon closed just
  after a post does not post it again: the fold has the `later_fired`.
- **Not posted.**
  - An archived board posts nothing and writes nothing, as it starts no run; at its restore each
    open later post that is due is caught up as above.
  - A daemon that drains for a restart or an upgrade makes none (`schedule()` does nothing then):
    the next daemon catches up.
  - A spent budget holds runs back, not posts: the post is made, and the run it wakes waits for the
    budget.
  - A later post that `post()` would refuse at its time is cancelled by the system, also one that
    repeats. Today that is one case: a member in its wake list has retired, by hand or when its
    task was done. The idle retire does not cause it: an open later post that names a worker
    holds that worker (the idle fact `later`), for as long as the post is open, which for one
    that repeats is until it is cancelled.
    `later_cancelled` (by
    `system`) and a `[later]` post in `#general` that wakes the human are one transaction; the post
    names the later post, its thread and the reason, and not its text, which may be of a thread
    that not everyone is in. It is a notice to the human as any post that wakes them (Notices,
    below).
  - When the write itself fails (the database), nothing is written, the failure is logged, and the
    later post stays open: it is tried again after a second (`LATER_RETRY_MS`) and at each schedule.
- **Cancelled.** `cancelLater()` writes `later_cancelled`; a number that was never given, one that
  was posted and one that was cancelled are each refused with a message of their own. It is allowed
  on an archived board, where it is the only way to keep a later post from being made at the
  restore.

### The systemd service (`cli/service.ts`)

`daemon setup service` writes `~/.config/systemd/user/daemon-harness.service` and enables it; it starts it
only when no daemon answers. The unit runs `daemon daemon run` with this CLI's Node, so an upgrade's exec
in place stays the service's main process. `Restart=on-failure` brings back a daemon that died and not
one that was stopped, which exits 0. `KillMode=mixed` sends SIGTERM to the daemon alone, which stops its
members' processes itself. `daemon daemon restart` asks systemd whether the daemon it stops is the
service (`MainPID`), and then starts the next one with `systemctl --user start` instead of by itself.

### Backup (`cli/backup.ts`)

`daemon backup` copies `daemon.db` with SQLite's `VACUUM INTO`, from a connection of its own opened
read-only (`node:sqlite`, busy timeout 5 s). It asks the daemon nothing and adds no event type: a backup
is a copy of the log, not a fact in it.

- **Consistent while the daemon writes.** The store opens the database in WAL mode, and its writes
  wait for no lock (no busy timeout), so a lock held against them would fail them. In WAL mode a
  reader holds one snapshot and takes no lock a writer needs: the copy holds what was committed when
  it began, whole transactions only, and the daemon goes on writing. SQLite's one exception holds
  for any second connection, `board_sql`'s too: a reader that begins while a writer changes the
  WAL's index header takes the write lock for a moment to read the header again, and a write that
  began in that moment would fail. While the copy runs no checkpoint can pass its snapshot, so
  `daemon.db-wal` grows until it ends. With no daemon running the connection also reads what a
  killed daemon left in `daemon.db-wal`; it then leaves a `daemon.db-shm` beside the database, and
  an empty `daemon.db-wal` when there was none, which the next daemon takes over.
- **Checked before it has its name.** The copy is written as `daemon-backup-<pid>.tmp` in the target
  folder (the file is made first, empty, mode 0600) and synced. It is then opened read-only: `PRAGMA
  integrity_check` must answer `ok`, and its boards, board events and trace events are counted. Only
  then does it get the name `daemon-YYYYMMDD-HHMMSS.db` (local time; `-2`, `-3`, … when a file has the
  name) and the folder is synced. The name is taken with a hard link, which fails where a file is
  already there, and the temporary name is then removed: two backups that end in the same second
  get two names, and neither replaces the other. (A filesystem without hard links gets a rename to
  a name that was free when it was looked at.) A copy that cannot be made, or that fails the check, is deleted, and
  the command exits 1 with the reason. A copy is a plain SQLite file in rollback-journal mode, so
  reading one leaves no file beside it; the store sets WAL again when it opens one as `daemon.db`.
- **What an interrupted backup left** is removed at the next run in that folder: files named
  `daemon-backup-<pid>.tmp` or `daemon-backup-<pid>.tmp-journal` (SQLite's journal of the copy) whose
  process is gone, or whose pid is the run's own. One whose process is alive is another backup at
  work and is left to it.
- **Retention.** Once the new backup is in place, the folder keeps it and the newest `keep - 1` of
  the others, by the time in their names (then by `-<n>`), and the rest are removed. Only plain
  files with a name the command gives count (`daemon-<8 digits>-<6 digits>.db`, or with `-<n>`, n
  from 2): nothing else in the folder is listed or removed. The others are the backups that were
  in the folder before this run wrote its copy: one that another run writes meanwhile is never
  removed by this one, and an old one that the other run removed first is no error. So backups
  that run at once can leave more than `keep` files, which the next run removes.
- **Members.** The state folder's `backups/` is one of the daemon's own files (section 4): the
  deny rules of a Claude Code member and the daemon driver's file tools cover it as they cover
  `daemon.db`. A folder given with `--out` is not covered: it is the user's to place and to guard.
- The target folder is `backups/` in the state folder, or `--out <dir>`; a folder that is missing is
  made with mode 0700, one that exists keeps its mode.
- `backup verify <file>` runs the same check and count on any file. `backup list` reads names and
  sizes only; the time it shows is the one in the name.
- A backup holds the database and nothing else: not the job logs, the milestone-1 thread logs, the
  config or the memory files. It holds every post and trace in plain text. There is no restore
  command; `README.md` gives the steps by hand.

### Notices (`board.ts`, `daemon/notify.ts`)

A board reports three things worth calling the human for (`Notice`): a post by anyone else that wakes
`human`, a member put on hold, and that it has finished. It has finished when runs had started and now
nobody is in a run, `due` is 0 and no job runs; it is not said when a post or a hold since the last run
started has told the human already.

The notice that it has finished quotes the newest post made since the first of those runs started,
and nothing older: what was posted in work before is not the result of this work.

- A system note that wakes nobody (a retire, a hold) is passed over, so the agent's post before it is
  quoted. A system note that woke a member is quoted: when a run fails and the lead it woke posts
  nothing, the `[health]` note is the last news.
- When that newest post is the human's or a client's, the notice has no text. Their own words are not
  told back to them, and a post older than theirs does not answer what they asked last. A post they
  replaced (`supersedes`) is older than their own, so it is never quoted.
- With no such post, the notice has no text.

Where the runs began (`#busyFrom`, the board's head at the first start) is kept in memory with the
rest of a notice's state. After a restart, the count begins at the first run the new daemon starts.

Notices are made as events are appended, never from a replay, so a restart repeats none, and one that
a crash cut is lost: the post itself is on the board. The daemon hands them to `notify-send`, which it
neither waits for nor tries again. With no `DBUS_SESSION_BUS_ADDRESS` in its environment, or with
`[notify] desktop = false`, it sends nothing; the tests' daemons have none, so they never show one.

**The human's own command** (`commandNotifier`). With `[notify] command` set, each notice also runs
that shell command (`/bin/sh -c`), so a notice can go to a phone, a chat or a file, with or without
a desktop.
- The notice is data. It reaches the command as `DAEMON_NOTICE_KIND`, `_BOARD`, `_TITLE`, `_FROM`,
  `_SUMMARY`, `_BODY` (the two lines a desktop notification shows) and `_TEXT` in its environment,
  and as one line of JSON with the same fields on its input. It is never put into the command line,
  so the shell runs nothing in the text of a post, which a model wrote. A program the command hands
  a value to may still read it its own way (`curl -d` reads a value that starts with `@` as a file
  name): that is the command's to get right, and the README's example uses `--data-raw`.
- An environment value holds no NUL character and, on Linux, at most 128 KiB, or the command does
  not start. So a value is given without its NUL characters and cut at 100,000 bytes
  (`ENV_VALUE_BYTES`); the JSON on the input has the text whole.
- Commands run one at a time, in the order of the notices, each in its own process group. One that
  runs over 30 s is killed with its group. The next notice starts at the command's exit, not when
  its pipes close, so a process the command leaves behind in another session (an ssh master
  connection, a server) holds nothing up. A start the system refuses is logged and the next notice
  is tried. At most a hundred notices wait; one more is dropped, and that is logged.
- Nothing the command prints is read. It may print what its own command line holds (a token, the
  name of a private topic), and `daemon.log` is no place for what `config.toml` keeps (AGENTS.md
  rule 5). A failure is logged as how the command ended (`notify: the command exited 7`) and never
  tried again. **`daemon notify test`** (`cli/notify.ts`) runs the command once with a made-up
  notice, in front of the human, with what it prints and how it ends; it needs no daemon.
- The setting is read at each notice. While the config cannot be read, the last command read
  stays (`keepLast`), as the last limits do.
- The waiting notices are held in memory only: like the desktop notification, a notice is an alert
  about a post that is in the log, not a fact of its own. The daemon's stop kills the command that
  runs and forgets the rest, so no command outlives a daemon that stops. A daemon that is killed
  leaves the command it ran: its group is in no record the next start sweeps, and it runs until it
  ends by itself.

### What waits for the human (`attention.ts`, RPC `board.attention` and `board.seen`, CLI `daemon attention`)

A notice is sent once and can be missed. `board.attention` is the standing answer to "what waits
for me?" over every board that is not archived, oldest first. It is a reading of each board's log
and of its members' last settles, made when asked, and holds nothing of its own. (It is not the
inbox of section 5, which is what a working member is told mid-run.) Two things are in it:

- **A post that woke the human and has no answer.** A post by anyone else with `human` in its
  `wake`, not superseded, with no post by the human or a client (their own session) after it in its
  thread. A topic thread is kept open by the same test (`threadSettled`), but by that test alone:
  a post that was superseded, or that the human has marked seen (below), leaves this list and
  still keeps its topic thread open until the human posts in it. A `[health]` or `[budget]` post
  is such a post, by `system`. Each item says whether the post's author has been retired since
  (`from_retired`): an answer cannot wake such a member.
- **A member on hold at a usage limit**: a member in no run whose last `run_settled` has
  `held_through`, until `held_until` has passed. The daemon says each hold in a `[health]` post,
  but that post wakes nobody, so the first rule does not list it. `BoardStore.lastSettle` reads
  that one row from the end of the trace, not the trace.

An answer is not always owed: a final report wakes the human and wants none. So the human can say
they have seen the posts that wait: `board.seen` writes **`human_seen`** (`through`, a board seq),
and the fold keeps the highest (`seenThrough`). A post at or before it is listed no more. The event
tells no member anything, wakes nobody and makes no notice. It is not a change of the board either:
the fold does not move `updated_ms` for it, so marking an old board seen does not make it the
project's latest, which is the one a new session of the human's joins (section 7, sessions).

A hold cannot be marked seen. It is a state that ends by itself, and the item's seq is not when it
began: `held_through` is where the held run started to read, and the run may have posted, and the
human may have marked those posts seen, before the limit stopped it. (The `[health]` post of the
hold is written when it begins, but not when the daemon is stopping or the post fails, so the list
does not lean on it.) A hold is listed for as long as it lasts: until the member runs again, is
retired, or `held_until` passes.

- `markSeen()` with no seq marks through the last post that waits now, and writes nothing when
  none waits or the human had seen that far: marking twice writes once. A seq the board does not
  have is refused, and so is an archived board.
- `daemon attention [--json]` prints each item with the start of its text and the `daemon post`
  line that answers it: outside `#main` the line wakes the member that asked, and leaves `--wake`
  out when that member has been retired since, because a post that wakes a retired member is
  refused. `daemon attention clear [<board>]` reads the list and marks each board
  through the last post it read, so a post that comes in meanwhile stays; it prints each post it
  cleared (`seen: …`) and each member that stays listed (`still on hold: …`).
- The desktop app shows the same list as "Waiting for you" (`docs/desktop-ui.md`). It reads
  `board.attention` every 2 s with the board list and keeps no list of its own. Its "Seen" calls
  `board.seen` with one post's seq, and its "Seen all" marks each board through its last listed
  post, one call a board, as `clear` does.

### Keeping the computer awake (`daemon/power.ts`)

With `[power] keep_awake = true` the daemon holds a systemd sleep inhibitor while work is under way: a
member of any board is in a run, or a job of any board runs (`BoardHub.busy`: `working`, and the job
engine's running jobs under a board's scope; a thread's run and its jobs do not count). It is an effect
on the machine, like a notice: nothing of it is in the log, and the boards do not know of it. From the
time it serves, the daemon checks every 2 s, on a timer that does not keep the process alive.

Work that is soon ahead counts too (`workAhead` in `power.ts`): a member on hold until its usage
limit resets, when it runs again by itself within 6 hours (`HOLD_AWAKE_MS`; `BoardHub.resumesWithin`
over each board's `resumesAt`, the first `held_until` of its active members that are not in a run).
The board's timer cannot fire while the computer sleeps, so without this the member would run again
only once somebody woke the machine. A usage window is five hours; a longer hold (a weekly limit)
does not keep the computer awake, nor does a hold with no time, an archived board, or a board that
has spent its budget.

- **The inhibitor** is one child process in its own process group,
  `systemd-inhibit --what=sleep:idle --who="Daemon Harness" --why="agents are working" --mode=block cat`,
  whose standard input is a pipe the daemon holds open. `cat` ends when the pipe closes, so the
  inhibitor is released the moment the daemon is gone, however it died: after `kill -9` the kernel
  closes the pipe. So it needs no record and no sweep at the next start. A command the daemon starts
  later does not hold the pipe open: with the daemon killed and such a command still running, the
  inhibitor is gone (`src/daemon/main.test.ts`).
- **Taken.** The daemon writes one line into the pipe and `cat` copies it back. `cat` runs only once
  `systemd-inhibit` has the lock, so that answer is what makes the state `holding` and logs
  `power: keeping the computer awake while members work`.
- **Released** by closing the pipe; a child that has not ended 3 s later has its process group killed.
  `power: released` is logged once the process has ended. It is released when no work has been seen
  for 60 s (`LINGER_MS`, on the monotonic clock), so the gap between two runs does not drop it; at
  once when the setting is turned off; and at the daemon's stop, after its runs and jobs have stopped
  and before it gives its lock back.
- **The setting** is read at each check, so a change needs no restart. While the config cannot be
  read, the last value stays.
- **Failure.** A `systemd-inhibit` that is missing, or that ends by itself (no logind, a container),
  is logged in one line (`power: … so the computer is not kept awake`, with what the program wrote to
  its standard error) and is not started again until the setting has been off and on, or the daemon
  restarts. The same holds for one that ends while it held the lock (somebody killed it): `cat`,
  left behind, ends as well, because Node closes a child's standard input when the child exits, and
  the state goes to `unavailable` once the pipes have closed.
- **The lid.** By default logind ignores `sleep` inhibitors for the lid switch
  (`LidSwitchIgnoreInhibited=yes`), and the daemon takes no `handle-lid-switch` lock, so closing the
  lid still suspends.
- `daemon.status` reports `keep_awake`: `off`, `idle` (on, and no work is under way), `holding`, or
  `unavailable` (on, and it failed).

The tests put a script in the program's place (`test/helpers/fake-inhibit.ts`): it records its start
and runs the real `cat`. The setting is off by default, so no other test's daemon takes an inhibitor.
  cleared (`seen: …`) and each member that stays listed (`still on hold: …`). For a board with
  nothing listed it asks the daemon for the board (`board.get`), so a board that is not there is
  `not found` with exit 1, as in every other command, and not "nothing waits for you".

## 8. Models (`config.ts`, `provider.ts`, `loop.ts`)

- **Ids:** model ids are `<provider>/<model>`, for example
  `openrouter/anthropic/claude-haiku-5.5`. Providers are any OpenAI-compatible Chat Completions
  endpoint.
- **Effort:** set per model (`[model_effort]`) or per member (spawn option). It is sent as
  `reasoning: {effort}` to OpenRouter and `reasoning_effort` elsewhere.
- **Errors:** each is classified as `quota`, `rate_limit`, `upstream`, `transport`, `timeout`, `cut`
  or `fatal`.
  - Errors that may pass are retried after 1 s and 4 s.
  - Then, or at once on `quota`, the rest of the run uses the fallback: the provider's
    `fallback_model`, else the top-level one.
  - `fatal` never falls back.
- **Cost:** OpenRouter is asked for usage accounting, and `usage.cost_usd_micros` holds the real cost.
- **Prompt cache:** a request for an Anthropic model through OpenRouter carries one top-level
  `cache_control: {type: "ephemeral"}` (`wantsPromptCache`). Such a model caches nothing unless
  asked, and with the field the provider caches the prompt up to its last block and reads what the
  request before cached.
  - Other models cache by themselves, and a server that does not know the field may refuse the
    request, so nothing is sent elsewhere. A provider's `prompt_cache = true` sends it for every
    model of that provider, `false` for none.
  - The cache matches a request by its start. A member's messages are a pure reading of its
    append-only trace, and its tools and system message are the same from call to call, so every
    call starts with the whole call before it (`board/prefix.test.ts` holds that, in a run and
    across runs). A compaction starts a new prefix.
  - `usage.cache_read` is `prompt_tokens_details.cached_tokens` and `usage.cache_write` is
    `cache_write_tokens`; both are taken to be parts of `prompt_tokens`, and `usage.input` is the
    rest.

## 9. Context and compaction (`project.ts`, `loop.ts`, `board.ts`)

- **Standing context:**

  - `environment`
  - `instructions`: `AGENTS.md`/`CLAUDE.md` from the project root down to cwd
  - `skills`: `<project>/.agents/skills`, `~/.daemon/skills`
  - `memory`: `~/.daemon/memory/MEMORY.md`, `<project>/.agents/memory/MEMORY.md`
  - `dossier`, `threads` and `roster`: the board's pinned posts (section 7, The dossier), threads
    and members (section 5, step 3). Unlike the project's kinds, they count against a wake's 12 KiB

  A kind is recorded only when its text changes, except that a Claude Code member's new session,
  and its session after Claude Code compacted it, is given every kind again (section 5, step 3).
  Files are capped at 20,000 bytes each.
- **`@path`:** in a human post, this attaches that file to the wake.
- **Compaction:**

  - A milestone-1 thread's status schema (`ThreadStatusSchema`, `proto/events.ts`) declares
    `compacting`, `slot` and `paused`, and nothing writes them: a thread's status stays `running`
    while its run compacts.
  - When the estimate (characters ÷ 4) passes 70% of the window (provider `context`, default 128k),
    the loop asks for a summary and writes `compacted`.
  - The history is then rebuilt as: the standing context (the project's, then the board's dossier,
    threads and members), then the summary, then the later rows.
  - Nothing is deleted.
  - Claude Code compacts a Claude Code member's session itself; the daemon records it
    (`claude_compacted`) and gives the next run everything again (section 7).

## 10. Interfaces

**JSON-RPC methods:**

| Group   | Methods                                                                                                                       |
| ------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Daemon  | `initialize`, `daemon.status`, `daemon.shutdown`                                                                        |
| Threads | `thread.create`, `thread.get`, `thread.events`, `thread.subscribe`, `thread.unsubscribe`                            |
| Boards  | `board.create`, `board.list`, `board.get`, `board.post`, `board.pin`, `board.later`, `board.laters`, `board.later_cancel`, `board.thread`, `board.events`, `board.subscribe`, `board.unsubscribe`, `board.search`, `board.archive`, `board.restore`, `board.cost`, `board.usage`, `board.recap`, `board.budget`, `board.attention`, `board.seen`, `board.branches`, `board.changes`, `board.diff`, `board.merge`, `board.recipe`, `board.check` |
| Members | `member.add`, `member.retire`, `member.tool` (member token only)                                                          |
| Jobs    | `job.list`, `job.read`, `job.stop` (the human's job control, section 7)                                                   |
| Traces  | `trace.events`, `trace.subscribe`                                                                                         |

Notifications: `thread.event`, `thread.delta`, `thread.snapshot`, `board.event`, `trace.event`,
`daemon.shutting_down`.

`board.thread {board, action, slug?, participants?, thread?, title?, archived?}` is the `thread` tool
(section 7) as the human: `new`, `rename` or `archive`, with the tool's rules and messages, answered
`{text, thread}` (`text` the tool's reply). A refusal is `REFUSED` (`BOARD_NOT_FOUND` for
`ENOTFOUND`) with the board's message, and a stopping daemon takes none (`SHUTTING_DOWN`).

`board.search {text, board?, author?, since_ms?, limit?, all?}` reads only (section 7, Search) and is
answered `{results, total}`. Like every method but `member.tool` it is the owner's: a member token is
refused.
`board.recap {since_ms, board?}` reads and changes nothing (section 7, Recap). Like `board.cost` it
is the owner's: a member token is refused, as for every method but `member.tool`.
The later posts (section 7, Later posts) are the owner's, as every `board.` method is: a member
token calls none of them.
- `board.later {board, thread?, body, wake?, due_ms, every_ms?}` sets one as the human, answered
  `{later, due_ms}`. `thread` (default `main`) and `wake` (default: the lead in `#main`, nobody
  elsewhere) are as in `board.post`. `due_ms` is a time in ms since the epoch, a whole number from
  0 to 8,640,000,000,000,000 (the last time a date holds); one that has passed is posted at once.
  `every_ms` is a whole number, 60,000 or above, or null or left out for a post made once. A
  stopping daemon takes none (`SHUTTING_DOWN`).
- `board.laters {board?}` → `{laters}`: the open ones of that board, or of every board that is not
  archived, soonest first. Each is `{board, later, thread, slug, body, wake, due_ms, every_ms,
  by}`, where `due_ms` is the slot it is due at next.
- `board.later_cancel {board, later}` → `{}`.

**Transports:** the Unix socket (newline-framed JSON-RPC, mode 0600, no token), and, when the config
has `[server] http = "host:port"`, the network door in `daemon/http.ts`. A socket connection whose
reader leaves more than 8 MiB of replies unread for 30 s is dropped (`serveConnection`'s stall
check, timed on the monotonic clock):

- `POST /rpc`: one request per HTTP call. Each call is its own short connection, initialized for the
  caller, so subscriptions do nothing there.
- `GET /ws`: a WebSocket, one JSON-RPC message per text frame, exactly like the socket (initialize
  first; subscriptions push notifications; `daemon.shutting_down` before it closes).
- `GET /health`: `{"ok":true}` without a token. CORS allows any origin: tokens, not cookies, guard
  every call.
- **Owner token** (`<stateDir>/token`, 0600, made by `ownerToken` at the daemon's start when it is
  missing, and kept): everything the socket can do, through the door. The human's own Claude Code
  session calls the member API's session routes with it (below). A token that can be neither read
  nor made is logged; the door then does not open, and the session routes refuse every call.
- **Member API** (`daemon/member-api.ts`): HTTP and JSON on a Unix socket, `<stateDir>/member.sock`
  (mode 0600, in a 0700 folder), always on, for a member's own process. It needs no network door.
  The run's member token goes in the `X-Daemon-Member-Token` header and says which board and
  member, so no path names them.
  - `GET /health`; `GET /v1/me` → `{board, handle, permission, tools}`; `POST /v1/tools/<name>` with
    the tool's arguments as the body → `{text, is_error}`, through `boardTool` like any member call.
  - `POST /v1/shell` with Bash's own arguments (`command`, `timeout`, `run_in_background`) runs the
    command as a job of the member, in its folder, during its run, and answers `{text, is_error}`
    with the engine's result (`BoardRuntime.memberBash`). `cwd`, `fresh` or any other argument is
    refused whole. A caller that goes away unanswered (its connection closes, or its run ends)
    moves the job to the background (`job_moved`, `caller_gone`); the run being stopped stops it.
  - `job_stop` is served to every member, also to one whose tool list does not name it
    (`HOOKED_TOOLS`): a Claude Code member reaches it through its own `TaskStop`.
  - A board tool the member is not offered (`boardToolSchemas`) is refused with 403 before the body
    is read. Other refusals are `{message}` with 400, 401, 404, 405, 413 or 500. A tool that ran and
    failed is a 200 with `is_error: true`.
  - A call stops when its token is revoked (the run ended) or the caller goes away.
  - The member plugin of every Claude Code run calls it. `BoardHub.memberSocket` holds its path
    and mints the run's token; `daemon/main.ts` sets it once the socket is open.
  - **The session's routes**, for the human's own Claude Code session (section 7), take the owner
    token in `Authorization: Bearer <token>`; a member token is refused there (401), and the owner
    token on every member route. `POST /v1/session/attach` with `{cwd, board?, thread?, handle?,
    new_board?, title?, session_id?}` → `{board, handle, thread: {id, slug, title}, head_seq,
    tools, briefing}`. `GET /v1/boards/<id>/events?handle=<client>&since=<seq>&wait_ms=<ms>` is
    the long poll (at most 25 s, 500 events) → `{events, head_seq, has_more, wakes_for_handle,
    jobs_ended_for_handle}`. `POST /v1/boards/<id>/tools/<name>?handle=<client>` runs one of the
    session's tools as that client, the body and the reply as for a member; `thread` comes here for
    `new`, `rename` and `archive`. A handle that is not an
    active client of the board is refused (403), and so is a tool the session is not offered,
    before the body is read.
- **Member tokens** (`MemberTokens`, in memory only): `BoardRuntime.#drive` mints one per run through
  `BoardHub.memberAccess` and revokes it when the run ends (a restart forgets them all). The run's
  shell (daemon driver, when the network door is on) gets `DAEMON_URL`, `DAEMON_TOKEN`,
  `DAEMON_BOARD`, `DAEMON_MEMBER`. The handler lets such a caller (`RequestContext.principal`)
  call only `member.tool {name, args}`, which runs one board tool
  (`boardTool` in `member.ts`: `board_post`, `board_read`, `board_pass`, `board_sql`, `job_wait`,
  `job_stop`, `member_spawn`, `member_retire`, `thread`, `skill`, and the `desktop_*` tools) as that member, with the same rules and the same text it would see in a
  run. A tool call still running is stopped when its token is revoked.
- A bad `[server]` address is logged and the daemon serves the socket only. A non-loopback address
  is allowed, with a warning in the log.

**CLI:**

```
daemon daemon run | status [--json] | stop [--force] | restart [--force] | upgrade [--now] [--wait <s>] [--always]
daemon board new [--cwd <dir>] [--model <id>] [--driver daemon|claude] [--title <t>] [--recipe <name>] [--no-lead] [--] ["<first message>"]
daemon board merge <board> <handle>     # the daemon runs the merge; one that conflicts is undone
daemon board recipe <board> [candidates|none]  ·  daemon board check <board> [--timeout <seconds>] [--] <command>     # exit 0: a branch passed
daemon board list | show <board> | watch <board> | wait <board> | cost <board> | branches <board> [--json]
daemon board changes <board> <handle> [--json]  ·  daemon board diff <board> <handle> <path> [--json]
daemon board budget <board> [<usd>|none]
daemon board usage [--days <n>] [--json]     # tokens and cost over every board: by driver, model, board, day and what started the run
daemon notify test     # runs `[notify] command` once with a made-up notice, in front of the human
daemon attention [--json]  ·  daemon attention clear [<board>]     # what waits for the human, over every board
daemon board export <board> [--out <file> [--force]]     # the whole board as one Markdown document
daemon recap [--hours <n>] [--board <board>] [--json]     # what each board did in the last n hours (default 12)
daemon setup [claude|service [--remove]]
daemon board pin <board> <seq>  ·  daemon board unpin <board> <seq>
daemon board thread new <board> <slug> [--title <t>] [--participants <h,h|all>]     # default: all
daemon board thread rename <board> <thread> [--title <t>]  ·  daemon board thread archive <board> <thread> [--unarchive]
daemon post <board> [--thread <slug>] [--wake <h,h|none>] [--pin] [--supersedes <seq>] [--] "<text>"
daemon search [--board <board>] [--author <handle>] [--since <days>] [--limit <n>] [--all] [--json] [--] "<text>"
daemon post <board> [--thread <slug>] [--wake <h,h|none>] [--in <duration> | --at <time>] [--every <duration>] [--] "<text>"
daemon later [<board>] [--json]  ·  daemon later cancel <board> <n>
daemon member add <board> <handle> [--model <id>] [--driver daemon|claude] [--lead] [--owner <handle>] [--worktree [--repo <dir>]]
daemon member-tool <tool> ['<json>'|-]       # inside a daemon-driver run's shell: one board tool as that member
daemon member retire <board> <handle>
daemon trace <board> <handle> [--follow] [--json]
daemon job list <board> [--all] [--json]  ·  daemon job read <board> <job> [--lines <n>]  ·  daemon job stop <board> <job> [--reason <text>]
daemon setup  ·  daemon setup claude [--remove]     # the session plugin, for this user
daemon backup [--out <dir>] [--keep <n>] [--json]  ·  daemon backup list [--out <dir>] [--json]  ·  daemon backup verify <file>     # no daemon needed
daemon doctor [--json]                              # checks this install; changes nothing
daemon completion bash                       # prints the tab completion script for bash
daemon new "<prompt>"  ·  daemon monitor <id>  ·  daemon thread <id> show     (milestone-1 threads)
```

`daemon backup` (section 7, Backup) prints `wrote <file>: <size>, <n> boards, <n> events, <n> trace
events`, then one `removed <file>` line for each older backup it removed, newest first. `events`
counts the rows of `board_events`. `--json` prints one object instead: `file`, `bytes`, `boards`,
`events`, `trace_events`, `removed`. `--keep` is a whole number, 1 or more (default 5). `daemon
backup list` prints one line a backup, newest first (`<file>  <size>  <YYYY-MM-DD HH:MM:SS>`), or `no
backups in <dir>`; with `--json`, one array of `{file, bytes, time}`. `daemon backup verify <file>`
prints `<file>: ok` with the same counts and exits 0, or the reason on stderr and exits 1: the
integrity check's lines, SQLite's error, `no such file`, or `not a daemon database` for one without
the tables. A backup that fails exits 1 with `daemon backup: <reason>` (`no database at <file>:
nothing to back up`, `cannot copy <file>: …`, `the copy of <file> failed its check and was deleted:
…`, or the file system's error), and a usage error exits 2.

`daemon doctor` (`cli/doctor.ts`) checks the install and prints one line a check, `ok`, `warn` or
`FAIL` with what it found, and under a warn or a fail one `fix:` line; then the counts (`1 failed, 1
warning, 10 ok`). `--json` prints one array of `{check, status, detail, fix}`. Exit code 1 when a
check failed, 0 otherwise, 2 for a usage error. It changes nothing, calls no model and needs no
daemon. The checks, in order:

- `node`: the running Node against `engines.node` of `package.json`, read as `>=<version>`.
- `build`: `buildString()`; the version alone means no id was written, a warn.
- `config`: none is fine. A `ConfigError` of `loadConfig` is a fail with its message; a file the
  group or others can read is a warn. No value of the file is printed, only counts.
- `state`: the state folder is a folder and the user's; none yet is fine.
- `database`: `PRAGMA quick_check`, the `schema` row of `meta` against `SCHEMA_VERSION`, the number
  of boards and its size on disk (the file, and the `-wal` file beside it while a daemon has it
  open); none yet is fine. It is opened read-only. Such a connection makes
  the `-wal` and `-shm` files of a WAL database when they are missing and leaves them, so with no
  `-wal` file, when nobody has the database open, the file is read as it stands (`immutable=1`).
  When a `-wal` file has appeared by the end of that read (a daemon started meanwhile), it is read
  once more as one reader among others. It waits 2 s (`DB_BUSY_MS`) for another program's lock; a
  database that stays locked is a warn to run the command again, since nothing was checked and
  nothing says the log is broken.
- `daemon`: `connectDaemon` and `daemon.status`. No daemon is fine; another build than the command's
  is a warn, with `daemon daemon upgrade`. It has no time limit, as no other command has one.
- `claude`: `[drivers.claude] command` when the config names one (run, never shown), else `claude`,
  with `--version` alone and a 5 s limit. `git` and `notify`: `git --version`, `notify-send
  --version`, and `DBUS_SESSION_BUS_ADDRESS` in the command's own environment, unless `[notify]
  desktop = false`. Each is a warn when missing, and when it could not be started (a file without
  the execute bit: `could not be started (EACCES)`, not the time limit).
- `service`, `plugin`: the lines of `daemon setup`, as information, each on one line. For `plugin`
  this runs `claude plugin list --json` as `daemon setup` does, under setup's own limit of 120 s,
  not the 5 s of the version checks.
- `disk`: `statfs` of the state folder, or of the nearest folder above it that exists; under 1 GiB
  free is a warn.

Each check is a function of `DoctorFacts` (the state paths, an environment, `run(command, args)` for
external programs, the Node and build versions, the user's id, the free space, the plugin's line),
and `realFacts` gives the command the real ones. A check that throws becomes a fail line with the
error's message and no fix, and the rest still run. Without `--json`, a line is printed as its check
ends.

`daemon completion bash` prints a completion script for bash (`cli/completion.ts`); any other
shell, or none, is a usage error that names `bash`. One table, `COMMAND_LINES`, has every command
line of the usage text: its words, its flags (which take a value, the closed set of values
`--driver` has, and which take a folder: `--cwd` and `--repo`), and which positional is a board id.
The script is written from the table. It is plain bash for 4.4 and later, works under `set -u`, and
runs no program but `daemon`. It completes the commands and their subcommands, the flags of the
command line being typed (only once `--` is typed, and never after a bare `--`), the values of a
closed set, folder names where a flag takes a folder (bash's own `compgen -d`), and a board id. For
a board id it runs the hidden `daemon __complete boards`, which prints the ids of the boards that
are not archived, one a line, from one `board.list` call after the handshake (for `board restore`
it runs `daemon __complete archived`, which prints the archived ones, the only boards that command
changes); with no daemon, when
the call fails, or when the daemon has not answered after 2 seconds (`COMPLETE_LIMIT_MS`: the
command then closes the connection), it prints nothing and exits 0, so no error lands in the line
being typed and a press of Tab does not hang. The hidden
commands (`member-tool`, `__complete`) are not in the table. Bash hands a completion function the
line cut at `=`, `:` and `@` as well as at blanks (`--model a/b:free` as `--model`, `a/b`, `:`,
`free`), so the script first joins the pieces that stand together in `COMP_LINE` and then counts
arguments as the CLI does; a reply takes the place of the last piece only, so nothing is offered
while the cursor is in an argument cut at `:` or `@`. `completion.test.ts` holds the table
to the usage text (each `daemon ...` line: its words, its flags and their kind, its `<board>`, both
ways) and to the parser: each command line with an unknown flag is answered `unknown flag`, each
flag is taken as its kind, each board position is checked as a board id, every `["--flag", kind]`
pair in the source of `cli.ts` is in the table as that kind, and each command line refuses every
flag of the parser that the table does not give it (the parser reads a flag wherever it stands, so
`setup` has the flags of `setup claude`). A command line or a flag added to the usage text, or a
flag added to the parser, fails the test until the table has it; a command that the parser alone
takes, named in neither, is not seen. It also drives the script in a real bash with a fake `daemon`
on the `PATH`, with the line cut as an interactive bash 5.2 was seen to cut it. For this, `daemon
thread <id> show` reads its flags before its id, as every other command does: `daemon thread --json
t1 show` is taken.

`daemon board thread` calls `board.thread` and prints the tool's reply, such as `created #auth (t3) ·
everyone`. `new` without `--participants` makes a thread of everyone; `rename` without `--title`
clears the title; `archive --unarchive` opens a thread again. A refusal prints the board's message
and exits 1, as `daemon board pin` does. `daemon board watch` shows the thread events as `thread #x
created by @h`, `thread #x renamed "<title>"` (or `title cleared`), `thread #x archived` and `thread
#x reopened`.

`daemon search` calls `board.search` and prints one line per post, newest first: `b1 <title>  #12
[#main] @lead  2026-12-25 14:03  <snippet>`, with ` · superseded by #15` after the author of a
superseded post, and the time local. It needs exactly one text (`--` before one that starts with
`-`); an empty one, or one of more than 1,000 characters, is a usage error (exit 2). `--author` takes
`lead` or `@lead`. `--since <days>` counts whole local days and includes today: 1 is from today's
00:00, 2 from yesterday's; 0 is a usage error. No other command has a flag in days, so this is the
only convention. `--limit` is 20 by default, 0 is a usage error and more than 200 is 200; when more
posts match, a last line says so: `(3 more match: narrow the search, or raise --limit up to 200)`.
Nothing found prints `no post matches` and exits 0. `--json` prints the reply's `results` as an
array, each with the whole `body`; the count of the rest is not in it.
`daemon post` with `--in`, `--at` or `--every` sets a later post (`board.later`; section 7, Later
posts) instead of posting, and prints its number and its first time, in local time to the minute:
`later 3 on b1: 2026-12-26 09:00, then every 1d`. The CLI works the time out on its own clock and
sends it in ms.
- A duration is a whole number above 0 and a unit, `s`, `m`, `h` or `d` (`45s`, `90m`, `2h`, `1d`).
  `--in <duration>` is that long from now. `--every <duration>` repeats the post at that interval,
  at least `1m`; alone, the first post is one interval from now.
- `--at <time>` is `HH:MM`, today, or tomorrow when that time has passed today; or `YYYY-MM-DD
  HH:MM` (one argument, so in quotes) or `YYYY-MM-DDTHH:MM`, which is refused when it has passed.
  All are local time, with two digits each for the hour and the minute.
- `--in` with `--at`, a value that is no duration or no time, an `--every` under a minute, a time
  in the past, and `--pin` or `--supersedes` beside any of the three (they name a fact of now) are
  usage errors: exit 2, and nothing is set. What the board refuses (an unknown thread or member, an
  archived board, 50 open ones) prints the board's message and exits 1.
- `daemon later [<board>]` prints the open later posts of every board that is not archived, or of
  the one board named, soonest first, one line each: the line `daemon post` printed, the thread,
  whom it wakes and the text on one line, cut at 80 characters (`later 3 on b1: 2026-12-26 09:00,
  then every 1d  [#main] -> @lead  pull main and run the checks`); `no later posts` when there is
  none; `--json` prints the list `board.laters` answered.
- `daemon later cancel <board> <n>` prints `later 3 on b1 cancelled`. A number that was never
  given, or whose later post was posted or cancelled, prints the board's message and exits 1.
- `daemon board watch` shows the three events as `@human set later 3: 2026-12-26 09:00, then every
  1d [#main] -> @lead` with the text under it, `later 3 posted as #41, for 2026-12-26 09:00`, and
  `@human cancelled later 3`. The post itself is shown as any post, by `watch` and by `board show`.

`daemon board wait <board> [--timeout <seconds>]` returns once no member is in a run and none has a
run still to come, seen three times in a row, 200 ms apart; exit 1 when the time limit (default 600 s,
on the monotonic clock) passes first. A member has a run still to come when it is in no run and has not stopped, as a wait
counts it: something for it is after its cursor. The board's info (`board.get`, `board.list`) gives
both counts, `working` and `due`. A wake by agent posts is held back for up to 8 s, and a spawned
worker's brief is such a post: without `due`, a lead that spawns workers and passes at once left the
board with nobody in a run until the delay ended, and the command returned before any worker had
started. A job in the background is counted in neither: its end wakes its member later.

`daemon monitor <id>` and `daemon new --follow` print a thread's events as they come. When the
connection to the daemon drops, they say so once on stderr (`daemon monitor: lost the connection to
the daemon; reconnecting for up to 30 s (last seq N)`) and try again every 100 ms, subscribing from
the last seq they printed, so nothing is printed twice; once subscribed again, a later drop starts a
new window. When no daemon answers within the window they give up (`daemon monitor: gave up after 30
s without a daemon ...`, exit 2). The window is on the monotonic clock (`performance.now()`), so a
change of the wall clock neither gives it up early nor keeps it trying past it.

`daemon daemon restart [--force]` waits for nobody. It is refused while a thread's run (`daemon
new`) is active (`running` less `members_working`; exit 1, `1 run(s) active; a restart interrupts
them. Use --force ...`), as `daemon daemon stop` is, and while members are in a run (exit 1, `1
member(s) working; a restart interrupts them. Use --force to restart anyway, or `daemon daemon
upgrade` to wait for them`), unless `--force`. Then it calls `daemon.shutdown` with the reason
`restart` and `force` (section 6, The restart and the upgrade: the daemon does not wait, and the
members it cut are told so after the restart). It waits up to 15 s for the socket to close and up
to 15 s for the old process to be gone, then starts `daemon daemon run` in a session of its own
(`setsid`), no terminal, its output appended to `daemon.log`, and waits up to 15 s for it to
answer: start-up runs recovery before it serves. Every one of these waits, and those of `daemon
daemon stop` and `upgrade`, is on the monotonic clock (`performance.now()`), so a change of the
wall clock neither gives up early nor waits longer. A new daemon that exits 0 found the lock taken by
another one, which is waited for instead; one that exits otherwise is reported with the last lines
of the log (exit 1). With no daemon running it starts none (exit 2). Interrupted runs are resumed
as after any stop (section 6).

`daemon daemon upgrade [--now] [--wait <s>] [--always]` has the daemon start again in place, with
the same pid (section 6, The exec in place):
- Unless `--always`, a daemon that runs this CLI's build (`buildString()`: what `npm run build`
  wrote into `dist/build.json`, The build's id below) is left as it is: `daemon already runs this
  build (<build>)`, exit 0.
- Unless `--now`, it is refused while a thread's run is active (exit 1, `1 run(s) active; an upgrade
  interrupts them. Use --now to upgrade anyway (daemon daemon upgrade --now), or wait for them`),
  and while members are in a run it says once `1 member(s) working; upgrading once they settle
  (--now interrupts them)` and reads `daemon.status` again every 2 s, for up to `--wait` seconds (a
  whole number, 0 or more; 1800 by default), on the monotonic clock. It asks the daemon nothing
  else meanwhile, so Ctrl-C leaves the daemon as it was. Past the wait it exits 1: `1 member(s)
  still working after 1800s; run `daemon daemon upgrade --now` to interrupt them`. A status call
  that fails exits 1 with its error and starts nothing. When the wait ends, the status it read last
  (no further call) is checked for thread runs as before the wait: a thread's run that started
  during the wait and is still active refuses the upgrade with the same message and exit 1, and
  the old daemon keeps running. One that started and ended within the wait is not seen, and the
  moment between that last read and the shutdown stays open, as it does for a member: a member's
  run started in it is cut and the member told after (the note), a thread's run is cut and named
  in `daemon.log` (section 6, The drain).
- Then it prints `upgrading daemon <old build> -> <this build>` (`unknown` for an empty build), calls
  `daemon.shutdown` with the reason `upgrade` and `force` (what still runs then is cut and told after
  the exec), waits up to 15 s for the socket to close, and up to 15 s more, every 100 ms, for a
  daemon whose pid, `started_ms` or build differs: `daemon upgraded (pid <pid>, build <build>)`,
  exit 0. When no daemon has answered for 1.5 s in a row (no socket, or a refused connection;
  another failure starts the count again) it starts one as `restart` does and prints `daemon
  started (pid <pid>)`. Past the deadline it exits 1: `the old daemon is still shutting down; run
  `daemon daemon upgrade` again in a moment`.

`daemon daemon status` adds to its `build:` line ` · differs from this CLI (<build>); run `daemon
daemon upgrade`` when the daemon runs another build than the CLI's; `--json` is as it was.

**The build's id** is made by the build and read from it, never from git at run time:
- `npm run build` runs `node scripts/stamp-build.mjs tsc -p tsconfig.build.json`. The stamp takes
  the id of the tree before the compile, runs `tsc`, and only once `tsc` exits 0 writes
  `dist/build.json` (`{"build":"<id>"}`, a temporary file renamed into place); it prints `build <id>
  written to dist/build.json`. `tsconfig.build.json` has `noEmitOnError`, so a compile that fails
  fails the build and leaves `dist/` and `dist/build.json` as they were. A stamp that cannot write
  the file fails the build too. The id may be older than the code it names, never newer: a source
  changed during a build gives the next build another id. `node scripts/stamp-build.mjs --print`
  prints a folder's id and writes nothing.
- The id is `<version>+<rev>`: `package.json`'s version (`VERSION`) and `git rev-parse --short=7
  HEAD`. When `git status --porcelain=v1 -z --untracked-files=all` prints anything (untracked files
  count) it is `<version>+<rev>.dirty-<hash>`: the top 32 bits, as 8 hex digits, of a 64-bit FNV-1a
  over that status, then `git diff HEAD --binary`, then each untracked file's size (8 bytes) and
  mtime in nanoseconds (16 bytes), little-endian. Every git call passes `--no-optional-locks`, so
  reading the status never rewrites the index. Without git, outside a repository or before its first
  commit the id is the version alone.
- `buildString()` (`src/version.ts`) reads `<package root>/dist/build.json`, the same file from `src/`
  and from `dist/`, and takes an id of 1 to 80 characters of `[0-9A-Za-z.+-]`, since it names the
  folder under `builds/`; a missing, unreadable or invalid file gives `VERSION` alone. Each process
  reads it once and keeps it, and reads it before it loads the code the id names: the entry,
  `src/cli/main.ts` (the bin, what `restart` and `upgrade` start, and what the exec in place runs
  again), imports statically only `node:` modules and `version.js` (which imports only `node:`
  modules), calls `buildString()`, and only then loads the command, `src/cli/cli.ts`, and through
  it the rest of `dist/`, with a dynamic `import()`. Since the stamp writes the id after the compile
  has written `dist/`, a process's id names the code it loaded or an older build, never a newer one:
  a build that finishes while a daemon starts leaves that daemon an id older than its code, and the
  next `upgrade` acts on it. A build while a process runs changes no id it gives; the new image of
  an exec in place reads the file again at its own start, first of all. Every reader takes it from
  there: the CLI's `upgrade` and `status`, and the daemon's start line, QuickJS pin and prune, note
  (`from`) and `initialize`.
- So a rebuild of uncommitted changes is a new build to `upgrade`, and a `git pull` with no build is
  none until it is built.
- A compile run by hand (`tsc -p tsconfig.build.json`, or `npx tsc` with that file) writes `dist/`
  but not its id: `dist/build.json` keeps the id of the last `npm run build`, so `upgrade` says the
  daemon already runs this build and does nothing, unless `--always`. Build with `npm run build`.

`scripts/install.sh` is for the user to run, never a test or an agent against the user's own
checkout: in its own checkout (or `DAEMON_SRC`), clean and on `main`, it pulls with `--ff-only`,
runs `npm ci` and `npm run build`, upgrades a running daemon without `--now` (saying first that it
waits up to 30 minutes for the members' runs, that Ctrl-C leaves the old daemon running and that
`daemon daemon upgrade --now` cuts the runs; when the upgrade is refused or fails it says the
daemon still runs the old build and how to upgrade it later), runs `daemon setup claude` again when
the plugin is installed, and prints the version and commit it installed.

## 11. Testing

- `npm test`: unit and integration tests (vitest). Board tests drive real runs against
  `test/helpers/fake-model.ts`, a scripted OpenAI-compatible server. Its `enqueueFor(tag, ...)` gives
  each agent its own script.
- `npm run test:acceptance`: builds, then checks that a real daemon survives `kill -9` mid-run
  (`daemon-survives.test.ts`), that one killed mid-job stops the job's tree at the next start,
  records the job's end on the board and resumes the member's run, and that one whose write of a
  job's end fails (another connection holds the database's write lock) stops, exits 1, and records
  that end at its next start (`job-recovery.test.ts`), and that one killed mid-retire, before
  `member_retired` and after it, leaves no process of the worker and completes the retire
  (`retire-recovery.test.ts`, J).
- The retire is tested with the fake model in `src/board/retire*.test.ts`: the rules as plain
  functions (`retire.test.ts`), a worker's own retire (A, B: `retire-self`), the retire by an owner
  or the human and a job's end after its starter retired (C, F: `retire-by`), handles (D:
  `retire-handles`), the idle retire with a short window, one case per fact that holds a worker (E:
  `retire-idle`), worktrees (G: `retire-worktrees`), the thread archive (H: `retire-threads`), the
  folders, with the fake `claude` (I: `retire-folders`), and the briefing lines (`retire-briefing`).
- The job engine's rules are tested by number: `src/jobs/jobs.test.ts` (1, 2, 4 to 8, and that a
  stopped, killed or closed job leaves no process), `src/jobs/log.test.ts` (a log cannot grow past
  its limit), `src/agent/tools/shell.test.ts` (3, 10), `src/board/jobs.test.ts` (9, 10 on a board
  with the fake model). They wait for the condition they assert, with no fixed pause.
  `test/helpers/jobs.ts` gives a test an engine on a scratch folder.
- Board tests open their hub with `NO_WAKE_DELAY` (`test/helpers/wake-delay.ts`), so a wake by
  agent posts starts at once; `src/board/wake-delay.test.ts` tests the delay with short numbers
  given to the hub, and the daemon's own, and that a member whose wake the delay holds back is
  counted `due`. `src/cli/cli.test.ts` runs `daemon board wait` against a real daemon whose lead
  spawns a worker and passes: it returns only after the worker's run. A Claude Code member's wait is tested with the fake
  `claude`, through the member plugin and the member socket (`src/board/drivers/claude-wait.test.ts`):
  a worker that must not stop yet waits in a command for a file the test writes, so no case
  depends on how long a step takes.
- Later posts: the fold by hand in `src/board/fold.test.ts` (open until posted, the next slot after
  none, one and several posts, cancel, the count per board). `src/board/later.test.ts` runs a board
  on vitest's fake `Date` and timers, so each slot is reached by moving the clock and no case waits
  for real time: a post at its time and not 1 ms before, once; several, soonest first; a clock
  moved back; a daemon closed and opened again after one slot and after three (one post, for the
  latest), and right after a post (none again); a write that fails half-way, which leaves neither
  the post nor its mark and is tried again; cancel; an archived board and its restore; a retired
  member in the wake list; an archived thread; the limits. `src/cli/later.test.ts` runs the CLI
  against the handler with the clock fixed: each form of `--in`, `--at` and `--every` with the line
  it prints and the event it stores, `daemon later`, `cancel`, and every usage error.
  `app/src/later.test.ts` tests the app's pure helpers and holds its durations to the CLI's; the
  app's dialog and strip themselves have no test.
- The pair recipe: the line itself, in both drivers' whole prompts, in `src/board/pair-briefing.test.ts`
  (A); the mechanisms under it with the fake `claude`, a lead spawning a reviewer and a builder, in
  `src/board/drivers/claude-pair.test.ts`: the reviewer's answer wakes only the builder (B), a lead
  awaiting both is started once, by the approved result, and one awaiting the builder alone at the
  first handoff (C, whose hub gives agent posts a short delay, so each handoff has its gap), and
  the builder is not retired as idle while its post waits for the reviewer (D).
- Stream input is tested with the fake `claude` (`src/board/drivers/claude-stream.test.ts`), which
  reads its stdin as the installed Claude Code does (a frame joins the turn at its next tool
  boundary, or is read in a turn of its own after the result; each frame read is printed back with
  `--replay-user-messages`) and logs to `FAKE_CLAUDE_FRAMES` each frame it was written and read,
  each result and the close of its stdin: a human's post (A) and a job's end (B) read in the
  run, an agent's post not written (C), a frame folded into the turn (D), read in a turn of its
  own (E) and never read (F), a result before the run's own message (G), a daemon killed after a
  frame was read and before (H), and a stopped run and a lost session leaving no process and no
  open stdin (J). The daemon driver's side is I in `src/board/inbox.test.ts`, and
  `test/real/claude-stream.test.ts` checks it against the real `claude`.
- `src/board/wake.test.ts` tests what a member is given when a run starts, with the fake model:
  the tiers (A), that nothing is lost over a long backlog (B), the overflow order and the 12 KiB
  (C), the threads and roster sent once (D) and holding static facts only (E), a job's end and a
  wait's note given whole beside a backlog past the budget (F), the trace's sections adding up to
  what was given (H), and a daemon killed in a run whose wake had headlines and a closing note
  (I). Its hubs give agent posts a delay of ten minutes, so a backlog by agents waits for the
  human's post, the job's end or the wait's end that starts the run. There is no G: a job has no
  thread in the fold, so a wake does not list the jobs still running in one.
- A thread's participants never list the human (`src/board/store.test.ts`, T-G2): after a post in a
  topic thread that wakes the human and a worker, and a `thread_participants_added` that names the
  human and another worker, the fold rebuilt from the store's log and the stored
  `participants_json` both list the creator and the two workers, not `human`; the human still takes
  part, and `#main` keeps it.
- The dossier, with the fake model and the fake `claude`: the fold (A, `src/board/dossier-fold.test.ts`);
  `board_post`'s `supersedes` and the lead's `pin` in both drivers' tool texts (B) and `board_read`'s
  filters and marks (G) in `dossier-tools`; the refusals with their text (C), what is allowed (D)
  and the dossier after a restart (I) in `dossier-rules`; the section given once, again on a change
  and when emptied, none on a board with no pin, and given again after the daemon driver's own
  compaction (E), and its 4 KiB inside the 12 KiB (F) in `dossier-wake`; the same to Claude Code
  members, and again after a `compact_boundary`, a new session and a lost session (E) in
  `drivers/claude-dossier`; the human's RPC and CLI (H) in `src/cli/pin.test.ts`; and the two
  briefing lines in `dossier-briefing`.
- `test/setup/build.ts` builds `dist/` once before any test file, `dist/build.json` with it. Tests
  start the built CLI, and three files used to build it themselves while others ran it, which now
  and then failed tests. Only it builds in the repository: a test that needs another build makes a
  scratch copy of its own (below).
- The suite needs no `~/.gitconfig`: a test that commits gives git an identity of its own, in the
  repository it makes (`src/board/worktree.test.ts` sets `user.name` and `user.email` there, which
  its worktrees share, since a worker's own `git commit` runs with the test's environment) or on
  the command line. `npm test` passes with `HOME` an empty folder.
- A test env (`createEnv` in `test/helpers/harness.ts`: a scratch `HOME` under `/tmp`, the fake model,
  every command a child with only `PATH` and `HOME`) is torn down by `teardown()`: it kills its
  children and the pids its gated commands wrote, then sends SIGKILL to every process of the user's
  whose `/proc/<pid>/environ` holds exactly `HOME=<its home>` (`processesWithHome`), looking again
  until none is left or 2 s pass, since one may fork meanwhile. So a daemon its CLI started
  detached (`daemon daemon restart`, `upgrade`), which no child tracks, goes too, and so does
  anything that daemon started. It asks no socket, so a daemon that is wedged or mid-exec goes as
  well; a process it cannot read is skipped. `test/unit/harness-teardown.test.ts` (T-G5) checks
  it with a daemon `restart` started.
- `test/setup/node-version.ts` stops a run on Node < 26 with one message. `test/setup/leak-guard.ts`
  gives each test file its own TMPDIR and fails the file if any process still carries it (or runs
  inside it) afterwards, then kills it (Linux).
- `test/setup/stray-check.ts` (every suite) fails the whole run when it leaves an orphaned process,
  however that process hid. It asks `test/helpers/oracle.ts`, which does not use the code under
  test: a stray is a process in this run's cgroup, born after the run started, whose chain of
  parents ends at init. Clearing the environment, changing directory, `setsid` and a double fork
  do not leave a cgroup. It reports and does not kill. Not seen: work handed to another service
  (a tmux server that already ran, `systemd-run`, dockerd), and anything without cgroup v2.
- `npm run test:escape` (`test/escape/`): the oracle's own test, and the escape probes. Each probe
  states what should hold for something a member starts; a confirmed hole is marked `it.fails`,
  so the suite passes today and the case is reported the day a fix closes it. They are run three
  ways. For what Claude Code starts itself (the driver alone, no plugin; no command of a member
  runs there any more) the known holes stand: `env -i` in a new session (H1), a child forked by
  a TERM trap during the grace (H2), tmux sessions shared with someone else (H4a, H4b; skipped
  with a message where tmux is not installed) and a replaced run tag in a new session (H5). For
  the daemon driver's shell: S2, a double-forked child in a new session that cleared the job's
  tag, which is never below the command when the engine looks and carries nothing that names
  it; S1, a `setsid` child of a command that has already exited, is a plain test (the child was
  seen below the command and carries the job's tag; S1b: the tag alone, when the command exits
  at once). For a Claude Code member's Bash, on a scratch board through the plugin's route
  (`M-` cases), what holds is what holds for a job: closed, as plain tests, are H2 (what a TERM
  trap forks when the job is stopped carries the job's tag), S1 and S1b, and `env -i` in a new
  session while it is still a child of the command (M-H1a). Still holes: a child that left the
  command first and then has no tag (M-H1 with `env -i`, M-H5 with a replaced tag, M-S2 with
  the tag cleared), a session added to a tmux server that already ran (M-H4b), and the other
  side of H4a: a tmux server a job starts carries the job's tag and ends with the job, and with
  it a session someone else added. H1 and H5 as first written (the command exits at once) are
  a race between the child's `exec` and the engine's sweep, so the member probes use the form
  that is not. A `nohup ... &` child, which stays in the group, is stopped by both drivers.
- `npm run release-check [-- --real] [-- --baselines [--accuracy]] [-- --verbose]` (`scripts/release-check.mjs`):
  the typecheck, `npm test`, acceptance and the escape tests, then with `--real` the real-Claude
  suite and with `--baselines` the fixed boards (`trivial`, `real` and `accuracy-easy` must pass;
  `accuracy`, an optional benchmark, runs only with `--accuracy` as well, is printed as `MEASURED`
  and does not gate the check; a measured stage whose output has no
  `task check:` line, because the baseline crashed or exited before it ran a board, is printed as
  `FAIL` and fails the check). One line per stage (`PASS`, `FAIL`, `MEASURED` or `NOT
  RUN`) and a last line `release check: PASS` or `FAIL`; a stage that is switched off is printed
  as not run and the last line counts it. A stage also fails when it leaves an orphaned process
  (the same oracle). The check moves itself into a cgroup of its own (`systemd-run --user
  --scope`) where that works, so a program of yours that shares the terminal's cgroup and goes to
  the background meanwhile is not blamed; where it does not work, the check says so. `npm test` run
  on its own has no such cgroup, and its stray check can blame such a program. The real-Claude suite itself now fails, instead of skipping every case and
  passing, when it is started without `DAEMON_REAL_CLAUDE=1` (`test/setup/real-enabled.ts`).
- `DAEMON_REAL_CLAUDE=1 npx vitest run --config vitest.real.config.ts`: the Claude Code driver
  against the real `claude` CLI (haiku, a few cents): a background server, a long background
  command, a stop, a `setsid nohup` escape, a later turn and a resume with the cost check (the
  driver alone, so Claude Code's own shell), and the member plugin on a real board: board tools,
  no team tools, `AGENTS.md`, Code Mode off, and a member's Bash as a job of the daemon (the
  command's process is the daemon's child with nothing of Claude Code's above it, exit 0 reads
  as a result and exit 3 as an error that starts with the engine's first line). A failed
  case keeps its directory with `stream-*.json`. `test/real/session-plugin.test.ts` loads the
  session plugin that setup writes into a real `claude -p` with a scratch home
  (`--plugin-dir`, `--setting-sources project`, `--strict-mcp-config`): the session attaches as
  `@claude`, has exactly the session's board tools and none of Claude Code's team, timer or
  worktree tools, and posts in `#main`; it prints the cost, the tools and the names of the files
  the run changed under `~/.claude`, and checks that `~/.claude/settings.json` is not among them.
- The human's own Claude Code session, tested with no real `claude`: attach, its tools, its rights
  and its briefing (`src/daemon/session.test.ts`, A; the long poll on the daemon's side, B; the
  routes' refusals, D); the plugin module that setup writes, imported and run with a fake engine
  whose `http.fetch` reaches a test daemon's member socket (`src/daemon/session-plugin.test.ts`:
  the long poll, B, and what is off in the session or in a member's own Claude Code, C);
  `daemon setup claude` against a fake `claude` CLI (`src/cli/setup.test.ts`). The human's job
  control: on a board, with a job whose process is gone and one that was already over
  (`src/board/job-human.test.ts`, G), and from the CLI on a real daemon with the fake `claude`
  (`src/cli/jobs.test.ts`, F). `daemon daemon restart` on a real daemon (`src/cli/restart.test.ts`)
  and `scripts/install.sh` in a scratch clone with a stub `npm` and `daemon`
  (`test/unit/install-script.test.ts`, E; its `--help` and what it says before the upgrade).
- `daemon doctor` (`src/cli/doctor.test.ts`): each check with injected facts, its outcomes and exact
  lines; then the command through `main` with `HOME` in a scratch folder and a `PATH` of fake
  `claude`, `git` and `notify-send` that note how they were called, and once as the built command.
  A home with a config, a database and the service is the same file for file afterwards, no output
  holds a value of the config, and the daemon check talks to the daemon's handler on the scratch
  socket.
- The restart and the upgrade. The hub's drain and the note, with the fake `claude`
  (`src/board/drivers/claude-restart.test.ts`): a drain does not end while a member's run (hung on
  a file the test writes) is open, and starts no run for a post meanwhile, and ends at its next
  look once the run settles `done`, naming nobody (A); past a short window it ends anyway, naming
  each member in a run with the run and each with jobs still running with the jobs (B); two hubs
  on one store and one state folder are the daemon before and after the restart: each member the
  note names gets one `[restart]` post that wakes only it, and runs once, given the post, its
  stopped jobs' ends and its cut run's posts; nobody else is told, the note is gone, and loading
  again tells nobody (C); on an idle board it ends at once and names nobody (D); while it drains
  no idle worker is retired; with the wall clock moved 10 minutes ahead right after it starts, a
  drain of 1 s still waits for the gated run (T9); during a long drain, a post to a member in a
  run is written into its session, read in that run, and starts no run (T10). The daemon as a
  process (`src/daemon/main.test.ts`): during an upgrade's drain it serves, a SIGTERM waits for
  it, and it resolves with `REEXEC` once stopped; a restart that is not forced cuts the run at
  once and names it in the note. The exec in place with the built CLI's `daemon daemon run`
  (`src/daemon/exec.test.ts`): a forced upgrade answers again with the same pid and a new start on
  the control socket, the member socket and the network door, in the log's order (the note,
  `stopped`, the exec, the new start, the note read), Node printing nothing (T6); after two
  upgrades the process holds the same descriptors and the lock (T7); a job that ignores SIGTERM is
  killed and reaped before the exec, and no child of the old image or zombie is left (T8). The CLI
  on a real daemon: `restart` while the lead's run is active is refused at once (T1), with
  `--force` it does not wait, and the lead is told what was cut and runs once more (F); it is
  still refused while a thread's run is active (G); with nobody working a new daemon starts, in a
  session of its own, writing to `daemon.log`, with the same boards. `upgrade`
  (`src/cli/upgrade.test.ts`): killed while it waits for the lead's run it leaves the daemon as it
  was (T2); it waits, then the same pid with a new start, and `--now` cuts the run and the lead
  gets one `[restart]` post (T3); against a stub on the socket it asks only for the status, 2 s
  apart, sends the upgrade once no member works and starts a daemon itself after 1.5 s of no
  answer (T4); a stop during its wait stops the daemon at once (T5); the status line's build
  note, the same build, a thread's run, `--wait 0` and a bad `--wait`; a thread's run started
  during the wait refuses it once the lead's run has settled, the daemon untouched and the thread's
  run, read as `t1`, settling done (T-FB1); `--now` with a thread's run active counts it and names
  `thread t1's run` as cut in `daemon.log`, and the thread's own log records the run's end
  (T-FB2).
- Waits on the monotonic clock, each with `Date.now` moved once the wait has begun (`vi.spyOn`):
  `upgrade`, run in the test's own process against the stub, still waits for the daemon it starts
  (a command that answers after about 1 s) with the wall clock 15 s ahead, and reports it started
  (T-G3a, `src/cli/upgrade.test.ts`); `stopTree` sends SIGKILL to a process that ignores SIGTERM no
  earlier than the grace with the wall clock 10 minutes ahead, from `/proc` and from `ps` (T-G3b,
  `src/agent/tools/processes.test.ts`); a `js` script that loops runs its whole limit and is ended
  by the worker's own interrupt, with its console lines, when the worker's wall clock is 10
  minutes ahead of the main thread's (T-G3c, `src/agent/tools/js.test.ts`); `monitor()`, run in the
  test's own process with a 1.5 s reconnect window, still tries for the whole window after its
  daemon is killed, and only then gives up with exit 2, when the wall clock jumps an hour ahead as
  it says it lost the connection (T-G3d, `src/cli/monitor.test.ts`; measured from the test's own
  moment in that line's callback, taken after the monitor's, so the bound is the window less 50 ms:
  a window on the wall clock gave up after about 100 ms); `runClaude`, run alone with
  the options a board gives it and the fake Claude writing a delta every 50 ms for 2.5 s, still
  tells its sink of activity at least three times in the second after the wall clock jumps an hour
  back at the stream's first activity (T-G3e, `src/board/drivers/claude.test.ts`). The look below
  Claude Code after a line has no test of its own: the look every second still comes, at a moment a
  test cannot place, so one could not tell the two apart under load. A hub with a 300 ms delay
  (1.2 s at most) still starts the run of a member woken by an agent's post within 3 s of the post
  when the wall clock jumps an hour back once the delay has opened, the member counted `due`
  (T-G3f, `src/board/wake-delay.test.ts`). An engine whose short search is for jobs under 300 ms
  ends a command of a second, begun before the wall clock jumps an hour back, with one search of
  every pid and none of the new pids only (`tagScans()`), and a `job_ended` whose `ms` is at least
  that second and valid by the board's schema (T-G3g, `src/jobs/jobs.test.ts`).
- A tool call's time on the monotonic clock, with the wall clock moved an hour back during the
  call: the loop's `tool_result` for a call that takes 50 ms more after the move has `ms` of at
  least 50 and is valid by the trace's schema (T-G3h, `src/agent/loop.test.ts`); on a board, a
  daemon-driver member's `shell` call whose command waits for a file made after the move keeps its
  `tool_result` in the trace, and the model's next request gives it the command's own output, not
  the text of an interrupted call (T-G3h, `src/board/board.test.ts`); `runClaude`, run alone as in
  T-G3e, gives a Bash call whose command ends 50 ms after the move (made once the call's line was
  read) a result with `ms` of at least 50, valid as the board writes it into the trace (T-G3i,
  `src/board/drivers/claude.test.ts`).
- A job's time so far on the monotonic clock: a command in the foreground that has begun, the wall
  clock then moved an hour back, and 50 ms later its starter's wait cut after 20 ms, moves to the
  background with a `job_moved` whose `after_ms` is at least 50 and which is valid by the board's
  schema, and the running result's `ms` is at least 50 too (T-G3j, `src/jobs/jobs.test.ts`).
- The build's id. Its rules through `scripts/stamp-build.mjs --print`, in scratch repositories
  with the hash computed apart (`test/unit/stamp-build.test.ts`, T-FA0): clean, an edited tracked
  file, a second edit, an untracked file and its size and mtime, the same tree twice, no repository,
  no git, no commit, and an index left byte for byte where a plain `git status` rewrites it. The
  user's flow in a scratch copy of the package (`src`, `scripts`, the `tsconfig`s, `package.json`,
  `.gitignore`, a link to `node_modules`) that is a git repository of its own, with its own `npm run
  build`, its CLI (`createEnv({ cli })`) and its daemon in a scratch home
  (`src/cli/build-id.test.ts`), each `upgrade` without `--always`: an uncommitted edit, built, is
  upgraded into, with the same pid, `<old>.dirty-<8 hex>`, the edited start line and only that
  build pinned, and the same tree built again is the same build (T-FA1); a commit with no build is
  no upgrade and `status` says nothing differs, then built it is (T-FA2); a build with a type error
  fails and leaves the compiled file and `dist/build.json` byte for byte (T-FA3); the daemon keeps
  the id of its start when the file is rewritten (T-FA4); with a module load hook of the test's
  (Node's `--import`, `module.registerHooks`) that rewrites the copy's `dist/build.json` the first
  time the daemon loads `dist/daemon/main.js`, as a build that finishes while it starts would, the
  daemon gives the id from before, `upgrade` acts, and after the exec in place, which loads the
  hook again but rewrites nothing, it runs the rewritten id (T-G6). `scripts/install.sh` prints no
  line of its own after an upgrade that succeeded (`test/unit/install-script.test.ts`).
- The `js` tool's QuickJS pin (`src/daemon/pin.test.ts`, real daemons started from a script file):
  a daemon run from a copy of `dist/` whose `node_modules` hold no QuickJS, with the folder it was
  copied from removed, answers a `js` call (T12); the copy holds only what the worker loads, as
  files; a second start keeps it; another build's folder is removed (T13); a copy that fails is
  logged and the tool still runs.
- The `[health]` checks, in `src/board/drivers/claude-health.test.ts` with the fake `claude`. A
  member hangs in a command of its fake's own that waits for a file the test writes, and the check
  is called with a `now` the test chooses, from when the board last heard from the member (read
  from the log and the trace): it is reported at 10 minutes and not before, to its lead (A1) or,
  for a lead, to the human in `#main` (A2), once, and again only after it is heard from and silent
  for another 10 minutes; only the owner is woken. A member waiting on a job of its own, in the
  foreground or the background, or on one it joined, is not reported until the job has ended (B).
  The empty-run guard: a run with no assistant message gets the post (C1); none comes for a turn,
  or for a post or a pass made by a call with no line in the stream (`"unseen": true` beside the
  fake's `tool` step, as a Code Mode script's calls have none) (D1), an interrupted run (D2), or a
  failed or held one (D3). The daemon driver's side, a model reply with no content (C2) and a
  failed run keeping only its own post (D4), is in `src/board/health.test.ts`. The hub's tick,
  with a one-second window and a 50 ms tick, reports a hanging member, and posts nothing more
  once the hub stops (E). A member whose model streams thinking and text for three windows, with
  no message, is not reported, and its trace, the log and its cost are unchanged by it; a window
  after the deltas stop it gets one post (T11). The fake `claude` prints `stream_event` lines only
  when given `--include-partial-messages`, as Claude Code does: each text message streamed before
  its `assistant` line, and a `stream` step that streams with no message; so every fake-`claude`
  test runs with deltas on.
- The recap. The pure function on board events and traces written by hand
  (`src/board/recap.test.ts`): every count; an event and a model call exactly at the window's start
  and a millisecond before it; a board that only a trace row puts in the window; a run that started
  before the window and ended in it; each state, and which comes first when two hold; the order of
  the boards and their sums; the cut of a quoted post, by code point. The store's read of the
  window on a made-up board of 30,040 trace rows: it gives the rows that the same cut of the whole
  traces gives, and the same recap; the test prints what each read took (about 170 ms for the whole
  traces and 11 ms for the window when it was written) and asserts no time. `daemon recap` through the CLI against the
  handler, with the fake model (`src/cli/recap.test.ts`): two boards with real runs (a command that
  exits 3, a failed run, a retire, a lead's report, a new thread), the exact text with the times
  replaced; `--board`, `--hours` and `--json`, parsed by the result's schema; an empty window, with
  no board and with boards; a board that is not there (exit 1); a board whose run the test holds
  open (`working`), then `finished`, then `archived`; a member held at a usage limit, its rows
  written to the store by hand and read by a hub that loads the board (`on hold`); the usage
  errors, exit 2; and that the fake model got no request, and no log a row, from any recap. A
  member token is refused `board.recap` (`src/daemon/http.test.ts`). A board at its spent budget
  with a run held back is `waits for you` at the daemon's notice, `on hold` once the human has
  posted in the notice's thread, and `finished` after the budget is raised and the held run has
  ended (`src/board/limits.test.ts`); a job that still runs is `working` (`recap.test.ts`).
- `node scripts/baseline.mjs trivial|real|accuracy|accuracy-easy [--driver claude|daemon] [--model <m>]
  [--home <dir>] [--out <file>]`: runs one fixed board on a scratch daemon with its own home and
  port (7711), checks that the work was done, and prints the ledger with its shell line, then per
  member its runs, its failed tool calls by kind (and by tool), its failed spawns and how often it
  ran a test suite. Its home gets a `.gitconfig` with a neutral identity (`Baseline`,
  `baseline@example.invalid`): a member's commands are jobs of that daemon and run with its home,
  so without it `git commit` would find no identity. Token totals
  wander about 20% between runs, so take the median of three, and prove a small change with those
  fixed counts. `trivial`: two one-word files.
  `real`: two small modules with tests (`scripts/baseline/real-task`). Run it before and after a
  change that should save tokens; runs differ by a few calls, so compare several. Real models: a few
  cents with haiku.
  `accuracy`: a lead and three workers, each in its own worktree, add three features to a small
  library (`scripts/baseline/accuracy-task`); it tests the harness as well as the model. Two
  workers change `src/orders/total.mjs` and two add an export to `src/index.mjs`, so a merge can
  lose a change; one brief holds an assumption the code contradicts; and two of the changes are
  each right alone and wrong together, in a place that merges without a conflict and that the
  visible tests do not cover. The check is objective: hidden tests on a copy (one per worker's
  change, one for the two together, one for the rest), no test file edited, no other file
  changed, and a report from the lead in `#main` that names the three features and says what
  the brief got wrong. A failed run is given its causes: `lost_change`, `wrong_brief`,
  `combined_fault`, `report`, `other`; what each looks like in a trace is written at the top of
  the script. Haiku passed three runs of five while the task ended with "Do nothing else.": in
  both failures the lead had found the combined fault and left it, giving that sentence as the
  reason. The task now ends with "Start no work beyond these three features.", and Haiku passed
  five of five (in two of them the fault reached the lead, which fixed it; in three the shipping
  worker had already allowed for the coupon). Sonnet passed five of five on the earlier wording
  and was not rerun. Those counts are history: the harness does not try to improve model output,
  so `accuracy` is now an optional benchmark, run only on request, and no task is tuned or held
  to a pass rate. `trivial`, `real` and `accuracy-easy` are the smoke checks that the harness did
  not break a real board; a failed one is a bug only if its cause is in the harness (a lost or
  wrong delivery, a broken tool call, the set-up), and a model's mistake is recorded and ignored.
  `accuracy-easy` is the earlier task (three planted bugs, two workers), which every
  model passes: it shows a harness that got worse, and does not tell models apart.
  `src/board/ledger.test.ts` reads a recorded baseline
  (`test/fixtures/baseline-claude-trace.json`) and checks the sums worked out by hand.
- The export. The renderer by itself, on events written by hand with times given in local time
  (`src/cli/export.test.ts`): the exact Markdown of a small board; a board with two threads of
  posts, a pinned post, a superseded post, a retired member, a job and a post whose body has a
  heading line and an unclosed fence, where the test reads the document's headings outside every
  code fence as a Markdown reader does and finds each post after that body; a body with longer
  runs of backticks; a hostile pinned post in the dossier; a title with Markdown in it; the
  budget and the archived fact; the members' numbers against `renderLedger`'s; a command with
  `|`, `\|`, backticks and a line break in one table cell; and that a job's output and log are
  not there. The command through `main` against the daemon's handler, with the fake model for the
  one member that runs (`src/cli/board-export.test.ts`): the whole document of such a board, and
  of the board once archived; `--out` (mode 0600, refused without `--force` with the file left as
  it was, replaced with it, `/dev/null`, a folder that is not there); a board of 623 events,
  which is more than one call of `board.events`; an unknown board and the usage errors.
- The `ps` code path for macOS runs on Linux too (`processTable("ps")`), checked against `/proc`.
- `app/src/*.test.ts` run with `npm test` too. `cd app/src-tauri && cargo test` tests the Rust side.
- `cd app && npm run e2e`: with a running daemon and a built app, the real window tests itself (create
  a board through the folder picker, post, see a CLI post arrive live, add a worker, wake it and watch its diary, retire it,
  drop the connection and resume with no gap; a post of an orchestrator that wakes the human under
  "Waiting for you" and **Seen**; **Pin**, the Pinned view and **Unpin**; the search and a click on its
  result; **Later…**, the strip and **Cancel**; the Cost, Jobs and Branches tabs; the Usage dialog and
  another range). It makes two small model calls. The Branches tab's cards (changes, a diff, the
  merge check) are not walked: the test's board has no git worktree.
- `src/cli/backup.test.ts` runs `daemon backup` through `main()` on a database the store wrote, in
  a scratch home, with no daemon and no model; the clock is set, so each name is known. A copy is
  compared with its source row by row, and opened by the store as `daemon.db`. The built CLI in a
  process of its own backs the database up while the store, as the daemon opens it, writes two
  events a transaction: every copy passes the integrity check and holds the events from 1 with no
  gap and never half a transaction, no write fails, and the test goes on until a write committed
  after a copy's snapshot and before that copy had its name. Six built CLIs at once with `--keep 1`,
  three times: each exits 0 with a name of its own, the older backups are gone, and every file
  left passes `verify`. Without a second process: a backup
  under an open write transaction, and one of the files a killed daemon leaves (`daemon.db` and its
  `-wal`). A database with overwritten pages fails the copy. One changed byte in a row's indexed
  value passes the copy and fails the check; both leave no backup and remove no older one.

## 12. Feature log

Newest last. Add a line here (and update the sections above) whenever a feature lands.

| Date       | Feature                                                                                                   |
| ---------- | --------------------------------------------------------------------------------------------------------- |
| 2026-11    | Milestone 1: daemon, socket RPC, single-agent threads with JSONL logs, crash recovery                     |
| 2026-12-06 | Milestone 2: boards (SQLite store, fold, lead and workers, threads, cursors, recovery)                    |
| 2026-12-06 | Renamed the product to daemon (`daemon` command, `~/.daemon/`, `daemon.db`)                |
| 2026-12-06 | Phase A, models: fallback, retries, effort, tiers, worker sub-spawn, real cost                            |
| 2026-12-06 | Phase B, context: environment, instructions, skills and the `skill` tool, memory, `@refs`, compaction |
| 2026-12-06 | Phase C, mid-run inbox: posts reach a working member between model calls (`inbox` rows); retire waits up to 30 s for a run to finish |
| 2026-12-06 | Phase D, `board_sql`: read-only, board-scoped SQL for every member, in a worker thread with a 5 s limit |
| 2026-12-06 | Phase E, `js` tool: scripts that call the member's tools, in QuickJS on a worker thread |
| 2026-12-06 | Phase F, worktrees: `workspace: "worktree"` gives a worker its own git checkout and branch; removed on retire when clean and merged |
| 2026-12-06 | Phase G, network door: `[server] http`, `POST /rpc` and `/ws` with an owner token; per-run member tokens and `member.tool` |
| 2026-12-06 | Phase H, Claude Code driver: `driver: "claude"` members run as `claude -p`, reach the board with `daemon-board`, resume their session; `BoardError` moved to `errors.ts` |
| 2026-12-06 | Phase I, desktop app: Tauri 2 + TypeScript in `app/`, over the HTTP/WebSocket door; self-test e2e |
| 2026-12-06 | App folder picker (`list_dirs`), `npm start` launcher |
| 2026-12-06 | `default_driver` in the config: the driver of members added without one |
| 2026-12-06 | Desktop control, step 1: `desktop_*` tools for Claude Code workers, `[desktop]` config, the one-holder lock |
| 2026-12-06 | Board archive and restore: `archived`/`restored` events, `board.archive`/`board.restore`, CLI and app |
| 2026-12-06 | App: select several boards with Ctrl/Shift+click and archive or restore them together |
| 2026-12-06 | App: fixed-height panels with their own scrolling; feed and diary follow the newest line |
| 2026-12-06 | App diary: live token totals; Claude Code cost marked pending until the run ends |
| 2026-12-07 | App member cards: "Now" box from the trace tail (`trace.events` after the last seq read) |
| 2026-12-07 | Claude Code members: board tools over MCP (`daemon member-mcp`), per-run cost from the session total, usage-limit hold without a cascade, curl and board tools always allowed |
| 2026-12-07 | Claude Code members default to `permission_mode = "bypassPermissions"`; `acceptEdits` keeps the allow list |
| 2026-12-07 | App members panel: built once per board, refresh swaps only the cards (scroll and form kept) |
| 2026-12-07 | Claude Code members: a run ends after its result even when a background command keeps `claude` up (that command is stopped); several results in one run are not counted twice |
| 2026-12-07 | The ledger: `board.cost` and `daemon board cost`; Claude Code members count each model call's tokens once (`message_id`) and take exact output tokens from the result; `scripts/baseline.mjs` |
| 2026-12-07 | Every end of a Claude Code run stops its whole tree, by tree, by record and by a `DAEMON_RUN_TAG` in the environment; records list the processes seen below; Linux and macOS; a cost-only message for a bare result; real-Claude tests, leak guard, Node check |
| 2026-12-07 | `member_spawn` is built for each member: only the drivers and models it can use, `handle` optional (`w<n>`), errors that list valid values; a worker without a model gets `worker_model` / `default_worker_model`; `member.tools` gives a Claude Code member its own tool list |
| 2026-12-07 | The daemon's own files are kept from members by deny rules (Claude Code), a file-tool guard (daemon driver) and messages that no longer name the config file; not a sandbox, see section 7 |
| 2026-12-07 | The ledger counts tool calls and failed tool calls per run; the baseline script prints per member its runs, failed tool calls, failed spawns and test-suite runs; tests build `dist/` once |
| 2026-12-07 | `[drivers.claude]` `lead_model`, `effort`, `worker_effort` (passed as `--effort`) and `deny_daemon_files` per role; the Bash deny rules name only this daemon's resolved folders; `board.create` returns the lead's and the default worker's model and effort, printed by `daemon board new` |
| 2026-12-07 | The member API: HTTP and JSON on `<stateDir>/member.sock` (0600), the run token in `X-Daemon-Member-Token`; `GET /v1/me`, `POST /v1/tools/<name>` |
| 2026-12-07 | Claude Code members run with the member plugin: board tools written into a per-member plugin and sent to the member socket, team tools removed, subagents denied, Code Mode, a scrubbed environment, identity in the first message; `strict_tools`, `lean_session` per role and `code_mode`; unseen model calls counted from the result. Removed: the member MCP server (`daemon member-mcp`, `daemon-mcp`), the per-run MCP config, `member.tools`, the `daemon-board` wrapper |
| 2026-12-07 | Claude Code members: the same strict tool list and lean session for the lead and workers by default; the daemon sends them the `AGENTS.md` files Claude Code does not read itself; a prompt line against waiting inside a run (a lead slept in a script until its workers reported); `node scripts/baseline.mjs accuracy`, a 48-file library with three planted bugs checked by hidden tests |
| 2026-12-07 | The ledger splits failed tool calls into exited non-zero, killed or not run, and refused, and counts shell commands that only read, start with `cd`, ran over 60 s or repeat; the `accuracy` baseline is rebuilt to test the harness (worktrees, a wrong brief, a combined fault, causes of failure) and the old one is `accuracy-easy`; `npm run release-check`; the stray check on every suite; `npm run test:escape` with the known holes |
| 2026-12-07 | The `accuracy` task ends with "Start no work beyond these three features." in place of "Do nothing else.", which two Haiku leads had given as the reason for leaving a fault they had found; Haiku then passed five runs of five |
| 2026-12-07 | The release check fails a measured baseline whose output has no `task check:` line (it crashed, or exited before it ran a board), where it used to print `MEASURED` with "no result" and pass |
| 2026-12-07 | `stopTree` returns only when what it signalled is gone (at most 2 s after SIGKILL) and says what remained; it never signals a group it has seen empty. `LineDecoder` joins a frame's chunks once, when the line ends (one 16 MiB frame in 16 KiB chunks: 2,654 ms before, 23 ms after), and still refuses a line before more than the limit is held |
| 2026-12-07 | The job engine (`src/jobs/`): every command of the daemon driver is a job, started behind a gate under `bash -o pipefail` in its own process group, recorded before it can start a child, with one wait (cut at 25 s, then the job moves to the background), one stop sequence, joining of identical commands, a size-limited log file per job, and its facts as board events (`job_spawned`, `job_moved`, `job_joined`, `job_stop`, `job_ended`); a restart records the end of each job that was running. The `shell` tool runs on it: `cwd` and `fresh` arguments, a result that starts with exit code, time and cwd, and every non-zero exit a failed call. Probe S1 is closed |
| 2026-12-07 | The end of a job that ran under a second looks for its tag only among the pids given out since it began (a longer job's among every pid), and a stop looks at what it signalled directly and reads the whole process table at every fifth poll, not at every one: 50 commands through the engine under 32 busy loops took 3.5 s before and 1.5 s after (0.8 s for bare spawns), and 0.68 s and 0.32 s on the idle machine (0.13 s) |
| 2026-12-07 | Four corrections to the job engine. Only a job that has moved to the background is joined; the same command while its starter still waits starts a job of its own. A job's log is removed only when every member that started or joined the job was given the whole output, and all of a board's logs when the board is archived. The search of the new pids for a short job's tag is tested against the search of every pid over 200 jobs, and what it assumes of the kernel was read in the source of Linux 6.12. A stopping daemon stops runs and background jobs side by side, and its cap on that is the grace plus the wait after SIGKILL plus one second |
| 2026-12-07 | A job's end is a message: `job_ended` names the members it is owed to (its starter and those that joined, less those a wait had given it), each is sent it in a message of its own with exit code, time, folder, last 20 lines and log file, at its next wake or inside its run, and after a restart a member is told which of its jobs died. `job_wait` (both drivers) waits for jobs by id, for any or all, at most 25 s; `job_stop` (daemon driver) stops one, for its starter, a member up the starter's owner chain, or the human; `job_delivered` records an end given by asking. Each member has a temp folder of its own, `TMPDIR` of its commands and named in its environment text. The member API has a shell route that runs a Claude Code member's Bash arguments as a job |
| 2026-12-07 | The ledger takes a shell command's time from its job, so "ran over 60 s" counts a command that went on in the background and each slow command of a Code Mode script. A baseline prints the share of shell commands that start with `cd` and the board's job counts: started, moved to the background, `job_joined` events, calls that joined, ends sent as a message |
| 2026-12-07 | A Claude Code member's Bash runs on the job engine: the member plugin answers every Bash call from the daemon (`tool.run`), with Bash's own arguments and the engine's result, and TaskStop with a job id (`tool.call`); no command of a member reaches Claude Code's own shell, and no result holds a task id of Claude Code's. The plugin's requests have a 35 s limit of their own, and a cut or dropped request moves the job to the background. The briefing describes Bash and TaskStop from the tool catalog, and the line that said a run's leftovers are stopped is gone. `GetTask` is off the strict list. The escape probes run for a member's Bash too: H2, S1 and S1b are closed there; a child that left the command without its tag, and tmux, are not |
| 2026-12-07 | A text for a member names a job's log only while the file exists: after an archive, which removes a board's logs, and a restore, the end of a job is sent with its last lines and no file that is gone |
| 2026-12-08 | A waited job whose wait is over while it is already being stopped moves to the background like any other, so its end is owed to its starter; it used to stay in the foreground and end with nobody told, while the result promised a message. Found by a loaded test run: a command at its 200 ms limit, still being stopped at the test's 400 ms cut |
| 2026-12-08 | The harness does not try to improve model output: `trivial`, `real` and `accuracy-easy` are smoke checks that it did not break a real board, a failed one is a bug only when its cause is in the harness, `accuracy` is an optional benchmark run on request (`release-check -- --baselines --accuracy`; plain `--baselines` no longer runs it), and no task is tuned or held to a pass rate |
| 2026-12-08 | A member waits for others without sleeping or polling: `board_pass` (both drivers) settles a wake without a post, and with `await: {members, timeout?}` arms a wait, kept in the log (`wait_armed`, `wait_ended`) so a restart keeps it; while armed, a wake caused only by posts of those members is held, and the member is woken once, when all of them have stopped or the limit passes, with what was held; a human, system or client post, a job's end owed to it or a post by anyone else ends the wait. A lead waits for anyone, a worker for members it owns. A wake caused only by agent posts waits 2 s after the last and at most 8 s after the first, so a burst starts one run. The daemon driver's `js` has `sleep(ms)`, which throws once a message is waiting. The prompt line against waiting inside a run is replaced by the rule for `await` and one line against sleeping or polling |
| 2026-12-08 | A wake gives whole only the posts for the member: one that wakes it or replies to one of its own. The other posts of its threads come as one-line headlines (thread, post, author, the first line cut at 140 characters, the body's size), and the posts of other threads not at all. One wake is at most 12 KiB: the job ends, the notes and the files count first, the oldest bodies become headlines on overflow, then the oldest headlines are counted in a closing note that names `board_read`; the limit of 50 posts is gone. Posts handed over mid-run follow the same rules. The board's threads and members are standing context (`threads`, `roster`), static facts only, sent once and again on a change. Each start and inbox delivery writes `wake_sections`, its sections and their sizes |
| 2026-12-08 | A Claude Code session that is new, compacted or lost is given everything again: a run that starts a session gives `[you]` and every standing section, changed or not, also after a run that recorded them and started none; Claude Code's `compact_boundary` frame is recorded (`claude_compacted`) and the next run, which resumes the session, is given them again once; a lost session is known by seven phrases, read only in the failure of a run that resumed one (the error result's text, or stderr), never in a run that ended well, and what the new session is given again is written as rows of that run |
| 2026-12-08 | A daemon-driver member's commands get the daemon's environment less the session markers and tokens of whatever started the daemon (`memberBaseEnv`), as a Claude Code member's already did: no `CLAUDECODE`, no `DAEMON_TOKEN` or member token of the daemon's own |
| 2026-12-08 | A job's fact that cannot be written to the log (`job_joined`, `job_moved`, `job_stop`, `job_ended`) ends the daemon through its shutdown, exiting 1, and the next start's recovery records the job's end; before, the failure was only logged and the log went on showing the job as running |
| 2026-12-08 | A member at work is told at once of what is for it at once: a post that wakes it by the human, the system or a client, the end of a job it is owed, the end of its wait. It is told the log since what it was last told, up to that event; a post by an agent tells it nothing and waits for the settle. The daemon driver takes it between model calls, and no longer hands over every new post. A Claude Code run keeps stdin open (`--replay-user-messages`) and is written the range as one user frame, recorded as `inbox` rows when the session replays it; a result that leaves a frame unread is held 5 s for the turn that reads it, then final, and the run's process is stopped. The cursor moves only past what the run read: a frame never read wakes the member again, once |
| 2026-12-08 | A post or a loop cannot flood a member. `board_read` gives the posts its arguments match (`thread`, `seqs`, `since`, `only_waking_me`, `offset`, `max_bytes`) oldest first, in at most 8 KiB with its members line, ends a read that stops early with `[… N more posts: board_read offset=K]`, and shows a first post too large to fit cut, with the `board_sql` query that reads the rest; `limit` and "the newest posts" are gone, and a wake's closing note names `board_read since=N`. The wake guard tells the lead as soon as a thread's streak of waking worker posts reaches ten, checking again at every later one, so a tenth post by a worker with no lead no longer puts the notice off by ten. `board_sql` waits up to 500 ms for a busy database and then fails with `EBUSY` |
| 2026-12-08 | No worker is left running or idle after its task. A retire is final and follows one rule for who may retire whom (the human, the system and a client anyone; a member only a worker it owns); it takes the subtree deepest first, writes `member_retired` and one note first, stops a member in a run at once (the 30 s grace is gone), then its jobs, then removes its temp and plugin folders and its clean, merged worktree. A worker retires itself with `board_pass` `retire: true`, held to the settle (`retire_armed`) and dropped by work that arrives first; the system retires a worker idle for 15 minutes with nothing holding it. A retired handle respawns as `<name>-<n>`, and a wake of it names its successor. A job's end after its starter retired goes to the first active member up the owner chain. A topic thread whose workers are all retired and that waits on nobody is archived (`thread_archived`; `thread_reopened` by a post). Both drivers' briefings say how retiring works |
| 2026-12-08 | A lead that can start workers is told, once, how to run a builder and a reviewer as a pair: both briefed in `#general` (no tool makes a topic thread), the builder wakes the reviewer when ready, the reviewer answers waking only the builder, the builder wakes the lead only with the approved result, the lead awaits both since the builder alone stops at every handoff, the `[wake-guard]` notice comes after `WAKE_GUARD_STREAK` worker-to-worker wakes in a row (the number now declared in `proto/board.ts`, so that the line can quote it), and the lead retires the reviewer when the pair finishes. One line of `memberPrompt`, for both drivers; a worker and a lead that can start nobody are not given it. No new mechanism: tests with the fake `claude` show that the wake list, the wait and the idle retire's hold carry the recipe |
| 2026-12-08 | `daemon board wait` no longer returns while a wake is still to come: a board's info counts `due`, the members in no run that have not stopped as a wait counts them (a wake by agent posts is held back for up to 8 s, and a spawned worker's brief is one), and the command waits until both it and `working` are 0. A lead that spawned workers and passed at once had left the board with nobody in a run for the length of the delay, and a smoke board's check then ran before any worker had started. |
| 2026-12-08 | The board has a dossier: the posts the lead or the human pinned, which every member is given. `board_post` gets `supersedes` (every member) and `pin` (the lead's only); a post that supersedes another unpins it and marks it superseded, and `pin_changed` pins or unpins later: for the human, `board.pin` and `daemon board pin|unpin`, beside `daemon post --pin --supersedes`. What the human wrote or pinned, only the human supersedes or unpins; a worker supersedes only its own posts. `board_read` gets `pinned_only` and `include_superseded`, leaves superseded posts out unless asked or named, and marks pins and supersedes. Each wake has a `dossier` section when something is pinned, at most 4 KiB of the 12 KiB, oldest pins first and the rest pointed to, sent once, again on a change and after a new, compacted or lost session; the lead's briefing says to pin what every member must keep, and every member's to supersede its own outdated post |
| 2026-12-09 | The human's own Claude Code sessions sit on boards. `daemon setup claude` installs a plugin for the user (a local marketplace in the state folder; `--remove` undoes it). Each session it runs in attaches with the owner token, which the daemon now makes at its start, to the board it names, the newest of its project or a new one with no lead, as a client member (`claude`, or `claude-<n>` when a member that is no client has it) that no driver runs. It has `board_read`, `board_sql`, `board_post`, `job_wait`, `member_spawn`, `member_retire` and `thread`, with the human's rights, and a briefing in its system prompt; the posts that wake it and the ends of jobs owed to it arrive as new prompts through a long poll (`GET /v1/boards/<id>/events`, 25 s). Claude Code's own team, timer and worktree tools and its subagents are off in it; in a member's own Claude Code the plugin does nothing. The human lists, reads and stops a board's jobs (`job.list`, `job.read`, `job.stop`; `daemon job list|read|stop`), and a job the log shows running whose process is gone is stopped by writing its end. `daemon daemon restart [--force]` stops the daemon (refused while runs are active) and starts it again in the background; `scripts/install.sh`, the user's to run, pulls `main`, builds, restarts a running daemon without `--force` and sets an installed plugin up again |
| 2026-12-09 | A member that hangs, or a run that does nothing, is reported to its owner, and no model is called for it. At the idle retire's tick (30 s), and before it, each member in a run that nothing has been heard from for 10 minutes (`HEALTH_STALL_MS`) gets one `[health]` post, unless a job it started or joined still runs; it is reported again only after it is heard from and then silent for another 10 minutes. A run that settles done with no assistant message that has content and no post or pass of its member gets one `[health] … (run_noop)` post; none for an interrupted, failed or held run. Both take the failed run's rule: they wake only the owner (or the human), in its thread, and nothing wakes the member again for them. The run's record counts its turns, posts and passes as they happen |
| 2026-12-09 | A restart waits for working members. `daemon daemon restart` is no longer refused while members work: the daemon drains, starting no run on any board and retiring no idle worker, and waits until no member is in a run, at most 5 minutes (`RESTART_DRAIN_MS`, looking every 500 ms, first at once), serving as before meanwhile; `--force` does not wait, and a stop asked for during the drain waits for it. Before it stops it writes `restart.json`, the members whose run it cuts or whose jobs it stops; the next daemon reads and deletes it and, before scheduling any board, gives each of them one `[restart]` system post in `#general` that wakes only it, so its first run has the post, the ends of its jobs and its cut run's posts in one wake. The command is still refused while a thread's run is active, unless `--force` |
| 2026-12-09 | Members make topic threads. Every lead and worker of both drivers, and the human's own session, has `thread`: `new` (slug, participants, title), `rename` (new event `thread_renamed`; no title clears it) and `archive` (`thread_archived`, or `thread_reopened` with `archived: false`). A worker makes only threads with explicit participants and renames or archives only its own; `#main` and `#general` are never archived; `new` without `participants` is refused for every caller. The reply is what was done and the thread as the threads section lists it (`created #pair (t3) · @lead @w1 @w2`). Leads and the session are told to make topic threads with it, workers too, with their limits, and the pair recipe puts the builder and the reviewer in one topic thread. The session's plugin still answers `join`, `board_new` and `board_switch` and sends the rest to the daemon. The human has it as `board.thread` (`daemon board thread new|rename|archive`); `daemon board watch` says `thread #x archived` and `thread #x reopened`, and the app's note on an archived thread "Archived. A post here opens it again." |
| 2026-12-09 | Restart and upgrade are split. `daemon daemon restart` waits for nobody: it is refused while a member is in a run, unless `--force`, and the daemon does not drain for it. `daemon daemon upgrade [--now] [--wait <s>] [--always]` waits in the CLI for the members' runs (the status every 2 s, up to 30 minutes, asking the daemon nothing else, so Ctrl-C leaves it as it was), then asks for a forced upgrade: the daemon writes the note, stops, and `daemon daemon run` starts it again in place with `process.execve` when `runDaemon` resolves `REEXEC` (the same Node, exec arguments, script, arguments and environment, so the same pid and the new build); when no daemon answers for 1.5 s the CLI starts one. `daemon daemon status` says when the daemon runs another build. An upgrade that is not forced still drains in the daemon, on the monotonic clock, though no command asks for it. A Claude Code member's model output as it is written (`--include-partial-messages`) counts as activity for the silent-member check, in memory only, and nothing of it is recorded. The `js` tool's QuickJS is copied per build into `<state>/builds/<build>/` at the start and loaded from there. `scripts/install.sh` upgrades instead of restarting |
| 2026-12-09 | The build's id comes from the build. `npm run build` runs `tsc` through `scripts/stamp-build.mjs`, which takes the id of the tree before the compile (`<version>+<rev>`, with `.dirty-<hash>` when the tree differs from HEAD, untracked files included; git read with `--no-optional-locks`) and writes it to `dist/build.json` only once `tsc` has succeeded; `tsconfig.build.json` has `noEmitOnError`, so a failed compile leaves `dist/` and its id as they were. `buildString()` reads that file once per process, with no git call, so `daemon daemon upgrade` acts after a rebuild of uncommitted changes and does nothing after a `git pull` with no build, where it used to do the opposite of both. `scripts/install.sh` no longer prints its own `daemon upgraded` after the CLI's line |
| 2026-12-09 | `daemon daemon upgrade` no longer cuts a thread's run in silence. Unless `--now`, the last status its wait read is checked for thread runs (`daemon new`) as the first one is: a thread's run that started during the wait refuses the upgrade (exit 1, `1 run(s) active; an upgrade interrupts them …`), and the old daemon keeps running. When `--now` cuts thread runs, the drain's two `daemon.log` lines count them (`0 member(s) working, 1 thread run(s) active`) and name each one cut by the id `daemon new` printed (`it cuts thread t1's run`); the note and the `[restart]` posts are as they were |
| 2026-12-09 | The human is never added to a thread's participants. A post that wakes `human` in a topic thread, or a `thread_participants_added` that names it, lists only the others, in the fold and in the store's `participants_json` alike, since the human is in every thread; a thread created with `human` on its list (`#main`) keeps it. The threads section no longer shows `@human` on a topic thread. Rows already stored keep `human`; the fold, rebuilt from the log, does not list it |
| 2026-12-09 | The waits left on the wall clock move to the monotonic clock (`performance.now()`): the CLI's wait for a daemon it starts and for an old daemon's process to be gone (`restart`, `stop`, `upgrade`), `daemon board wait`'s time limit, `stopTree`'s grace before SIGKILL and its wait after it, and the socket server's stall check. The `js` tool's deadline is set on the clock every thread reads alike (`process.hrtime`) and kept by the worker on its own `performance.now()`, so its interrupt still answers before the main thread's backstop. Times that are stored or compared with stored times, and durations that are only reported, stay on the wall clock |
| 2026-12-09 | `src/board/worktree.test.ts` sets a git identity in the repository it makes, which its worktrees share, so it passes with no `~/.gitconfig`; the whole `npm test` passes with `HOME` an empty folder |
| 2026-12-09 | A test env's teardown leaves no process of its scratch home: after its children and the gated commands' pids, it sends SIGKILL to every process of the user's whose environment holds exactly `HOME=<its home>`, by reading `/proc` and asking no socket, and looks again until none is left or 2 s pass. A daemon the CLI started detached (`restart`, `upgrade`) used to outlive it |
| 2026-12-09 | The daemon reads the build's id before it loads the code the id names. `src/cli/main.ts` keeps its path (the bin, what `restart` and `upgrade` start, the exec in place) and becomes the entry: its only static imports are `node:` modules and `version.js`; it calls `buildString()`, then loads the command, now `src/cli/cli.ts`, with a dynamic `import()`. So a build that finishes while a daemon starts leaves it an id older than its code, never newer, and the next `daemon daemon upgrade` acts; before, the daemon could name a build newer than the code it ran, and `upgrade` then did nothing. A compile by hand (`tsc -p tsconfig.build.json`) writes no id: build with `npm run build` |
| 2026-12-09 | `daemon monitor`'s reconnect window (and `daemon new --follow`'s) is on the monotonic clock (`performance.now()`): a jump of the wall clock ahead no longer makes it give up at once, and one back no longer keeps it trying past the window. Its messages do not change |
| 2026-12-09 | The Claude Code driver times its two gaps on the monotonic clock (`performance.now()`): the one between two activities it tells the board of, and the one between two looks below Claude Code on its output lines. A jump of the wall clock back used to hold the next activity back for as long as the jump, so a member that only streamed could be reported silent, and to hold a line's look back until the next look of every second. When the board last heard from a member, the silent-member check and the times of tool calls stay on the wall clock |
| 2026-12-09 | The delay of a wake by agent posts is timed on the monotonic clock (`performance.now()`): a jump of the wall clock back by an hour while a delay was open held the member's wake for about an hour, and one ahead ended the delay at once. A wait's time limit stays on the wall clock, as the log stores it; the board's one timer is set for the earlier of the two, each measured on its own clock. With a steady wall clock the delay, its upper bound and every wake keep their timing |
| 2026-12-09 | A job's run time is measured on the monotonic clock (`performance.now()`), from its start to its leader's exit: it chooses the search for the job's tag at its end and is `job_ended.ms`. A jump of the wall clock back during a long job used to make its end search only the pids given out since it began, the search a whole round of the pid counter can escape, and to record a time below zero, which the board's schema rejects, so a later read of the log skipped that end. The job's start and the times of a job still running stay on the wall clock |
| 2026-12-09 | A tool call's time is measured on the monotonic clock (`performance.now()`), in whole ms: the agent loop's `tool_result.ms`, the Claude Code driver's (from the line that made the call; 0 for a result whose call was not seen) and the time of each inner call of a `js` script. A jump of the wall clock back during a call used to record a time below zero, which the trace's schema rejects, so the next read of a member's trace skipped that `tool_result` and the model was given the call as interrupted |
| 2026-12-09 | A job's time so far is measured on the monotonic clock, from the start its run time is measured from, in whole ms, through one reader (`Job.ranMs()`): `job_moved.after_ms`, a running result's ms, the board's report of a job still running and the shell's lines. A jump of the wall clock back while a job ran in the foreground used to make its move to the background write a `job_moved` below zero, which the board's schema rejects, so a later read of the log skipped it, and to give a running result a time below zero. The job's start on the wall clock stays, to compare with stored times |
| 2026-12-09 | T-G3d's bound is the reconnect window less 50 ms. The test takes its moment in the callback of the line that says the connection was lost, after the monitor took its own, and the monitor's last try passes the window by under 1 ms, so under load the test measured 1499 ms against 1500. A window on the wall clock gave up after about 100 ms, which the bound still fails. The monitor does not change |
| 2026-12-22 | A member stopped by Claude Code's usage limit runs again by itself a minute after the limit resets: the driver reads the reset from `rate_limit_event`, `run_settled` carries `held_until`, and the board's timer or the next daemon's start ends the hold. A wait for such a member stays open. `[drivers.claude] resume_after_limit = false` turns it off |
| 2026-12-22 | A board can have a budget (`daemon board budget`, `[limits] board_budget_usd`): once the recorded cost of its runs reaches it, no new run starts and the human is told. `[limits] max_runs` caps the runs at once over every board; members wait for a slot in one queue |
| 2026-12-22 | The daemon notifies the human on the desktop (`notify-send`) of a post that wakes them, a hold at a usage limit and a board that has finished; `[notify] desktop = false` turns it off |
| 2026-12-22 | `daemon board branches` lists the worktrees and branches of a board's members with what is unmerged, the size and the merge command. `[projects."<folder>"] worktree_setup` runs a command in each new worktree, to share packages between them |
| 2026-12-22 | `daemon setup service` installs a systemd user service that starts the daemon at login and again after a failure; `daemon daemon restart` of such a daemon goes through systemd |
| 2026-12-22 | `scripts/first-install.sh` goes from a fresh clone to a `daemon` command: the pinned Node (checked against its published SHA-256), the build and the launcher. GitHub Actions runs the typecheck and the unit tests on `main` and on pull requests |
| 2026-12-25 | The notice that a board has finished quotes the newest post made since its runs began, and no older one: not a post from work before, not one older than the human's (or a client's) last post, not one they replaced. It passes over a system note that wakes nobody (a retire, a hold), quotes one that woke a member (the `[health]` note of a failed run), and has no text when the newest post is the human's or a client's or there is none |
| 2026-12-25 | The daemon's own driver asks for prompt caching where it is needed: a request for an Anthropic model through OpenRouter carries `cache_control`, a provider's `prompt_cache` turns it on or off elsewhere, and tokens written to the cache are counted (`usage.cache_write`). A test holds that a member's every model call starts with the whole call before it |
| 2026-12-25 | `daemon board usage` (`board.usage`): tokens, cost and prompt-cache use over every board, by driver, model, board, day and what started the run (the human, a member, the daemon, a resume), and the model calls by the time since the member's call before, which shows what a cache lifetime covered. Counted by the ledger's rules; only the traces' run starts and model replies are read |
| 2026-12-25 | `[notify] command`: the daemon runs a shell command of the human's with each notice (a post that wakes them, a hold, a finished board), so it reaches a phone or a chat. The notice is given in the environment (`DAEMON_NOTICE_*`) and as JSON on the input, never in the command line; one command at a time, stopped after 30 s and at the daemon's stop. What it prints is not logged; `daemon notify test` runs it once in front of the human |
| 2026-12-25 | `daemon attention` (`board.attention`) lists what waits for the human over every board, oldest first: the posts that woke them and have no answer of theirs after them in their thread, and the members on hold at a usage limit. `daemon attention clear` (`board.seen`) writes `human_seen`, which takes the posts out without an answer; a hold stays listed until it ends |
| 2026-12-25 | `daemon board export <board> [--out <file> [--force]]` writes a board as one Markdown document: its facts, the members with the ledger's numbers, the dossier, every thread's posts and the jobs. A post's body is verbatim inside a code fence longer than any run of backticks in it, so it cannot change the document around it; a job's output is left out. It reads `board.cost` and `board.events` and adds no RPC method and no event. `--out` makes the file with mode 0600 and replaces one only with `--force` |
| 2026-12-25 | `daemon backup` writes a consistent copy of `daemon.db` while the daemon runs or not (`VACUUM INTO` from a read-only connection), checks it with `PRAGMA integrity_check` before it gets its name, and keeps the newest 5 (`--keep`); `daemon backup list` and `daemon backup verify <file>`. No restore command and no event type: the README gives the restore by hand |
| 2026-12-25 | `daemon search` (`board.search`) finds the posts whose body contains a text on every board, newest first, with a one-line snippet around the match; `--board`, `--author`, `--since <days>` and `--limit` narrow it, `--all` adds archived boards. A query over the `posts` table with a bound pattern, nothing stored |
| 2026-12-25 | The ledger says how full each member's context was: `prompt_last` and `prompt_max` per run and per member (one call's input, cache-read and cache-write tokens together). `daemon board cost` shows the last as a `prompt` column and names each member whose largest was more |
| 2026-12-25 | `[power] keep_awake = true` keeps the computer from sleeping while members work: the daemon holds a `systemd-inhibit` child while a member of any board is in a run or a board's job runs, or a member on hold runs again by itself within 6 hours, and releases it 60 s after the last work. The child's standard input is a pipe the daemon holds, so the inhibitor ends with the daemon, `kill -9` included. `daemon daemon status` shows `keep_awake` |
| 2026-12-25 | `daemon doctor [--json]` checks the install and says how to fix what is wrong: Node, the build's id, the config (never its values), the state folder, the database (read-only `quick_check`, schema, boards), the daemon's build, `claude`, `git`, desktop notifications, the service, the session plugin and free disk space. It changes nothing and needs no daemon; exit 1 when a check failed |
| 2026-12-25 | `daemon recap [--hours <n>] [--board <board>] [--json]` (`board.recap`) says what each board did in the last n hours, 12 by default, and its state now (`working`, `waits for you`, `on hold`, `finished`, `idle`, `archived`): posts by whom, runs started and how runs ended, the model calls, tokens and cost of the window, jobs, members, threads, the last post of a member and the daemon's `[health]` and `[budget]` posts, then the totals. It is read from the logs; no model is called and nothing is kept. Each fact is counted at its own time, so a run that started before the window and ended in it counts by its end and by the calls it made in the window. Only the window's trace rows are read (`BoardStore.traceSince`): about 11 ms where the whole traces of a made-up board of 30,040 rows took about 175 ms |
| 2026-12-25 | `daemon completion bash` prints a tab completion script for bash, written from one table of every command line (`cli/completion.ts`): commands and subcommands, a command line's flags once `--` is typed, the values of `--driver`, a folder after `--cwd` and `--repo`, and the ids of the open boards, read at Tab through the hidden `daemon __complete boards` (which waits 2 seconds at most for the daemon). A test holds the table to the usage text and the parser. `daemon thread <id> show` reads its flags before its id, as the other commands do |
| 2026-12-25 | The desktop app lists what waits for the human ("Waiting for you", `board.attention` every 2 s): a click opens the post in its thread or, for a hold, the member's diary; "Seen" and "Seen all" call `board.seen`; each board's row and the window's title show the count. No change to the daemon |
| 2026-12-25 | Tab completion: `daemon board restore` is offered the archived boards (`daemon __complete archived`), not the open ones; the script joins the pieces bash cuts a line into at `=`, `:` and `@` before it counts arguments, so a board id is offered after `--model a/b:free` and `--wake @w1`; the test also holds every flag the parser's source declares to the table, and each command line to refusing the flags the table does not give it |
| 2026-12-25 | `daemon attention`: the `answer:` line leaves `--wake` out when the member that asked has been retired since (`from_retired` on each item), and `daemon attention clear <board>` says `not found` with exit 1 for a board that is not there |
| 2026-12-25 | `daemon recap` no longer says `finished` of a board that has a run to come: one with a job that still runs is `working`, and one whose spent budget holds a run back is `on hold`. The daemon's `[budget]` post stops counting as `waits for you` once a budget has been set since |
| 2026-12-25 | The desktop app's right column has tabs: `Members`, `Cost` (the ledger of `board.cost`: the total with the budget, a card a member, the newest 50 runs; read when the tab opens, on Refresh and every 10 s while a run is going) and `Jobs` (`job.list`, the end of a job's log with `job.read`, Stop in two clicks with `job.stop`; read every 2 s and at a `job_*` event while the tab is open, else only the count of running jobs). The tabs are in the new `app/src/panels.ts`, their wording in `app/src/view.ts`. No daemon change |
| 2026-12-25 | The desktop app has a search field in its top bar (`/` or Ctrl+K): it asks `board.search` 250 ms after the last key, marks the matches in each snippet, and opens a result's board and thread with the post in view. The app holds no index; the daemon is unchanged |
| 2026-12-25 | The human can have a post made later: `daemon post --in <duration>`, `--at <time>` and `--every <duration>` set one, `daemon later` lists the open ones and `daemon later cancel` ends one. It is in the log (`later_set`, `later_fired`, `later_cancelled`) and is made by the board's timer through the same path as a post by hand. After a time with no daemon, or on a board restored from the archive, it is made once, for the latest slot that passed |
| 2026-12-25 | The desktop app shows the dossier: **Pinned (n)** above the threads, a `pinned` badge and links to the post a post answers, replaces or was replaced by, and **Pin** and **Unpin** on a post (`board.pin`). `board.get` takes `dossier: true` and then gives the posts pinned now, oldest first, also those older than the posts asked for; nothing new is stored |
| 2026-12-25 | The desktop app sets, lists and cancels later posts: "Later…" beside Send opens a dialog that sets one with what the composer holds (`board.later`), and a strip above the composer lists the open board's (`board.laters`) and cancels them (`board.later_cancel`). It reads the list again at each later post event and when its connection is back. No change in the daemon, the RPC or the CLI |
| 2026-12-25 | The desktop app's right column has a fourth tab, `Branches`: what `board.branches` returns, the members' worktrees and branches that are still there, those with commits to merge or files to commit first, with the merge command to copy. Read when the tab opens, on Refresh and when a member is added or retired. No daemon change |
| 2026-12-25 | A retire tries again to remove the worktree of every retired member of the board, not only of the members it retired: one that was merged since an earlier retire goes at the next retire, as the `[worktree]` post says. Before, only a daemon start tried again |
| 2026-12-25 | `daemon board changes <board> <handle>` (RPC `board.changes`) lists what a member's branch and worktree changed: the commits not in the main checkout's branch and each file with its state, its lines added and removed and whether it is uncommitted. It reads git and writes nothing. In the desktop app's Branches tab, a card with work has a **Changes** button that opens the same list in the card. The parsing is in the new `src/board/changes.ts` |
| 2026-12-25 | `daemon board diff <board> <handle> <path>` (RPC `board.diff`) shows the diff of one file that `daemon board changes` lists, from the merge base to what the worktree holds, at most 2000 lines and 256 KiB. The path must be a file that differs, so nothing outside the worktree is read. It writes nothing. In the desktop app's **Changes** list a click on a file opens its diff under the row, and **Ask @member** there starts a question about it in the composer |
| 2026-12-25 | `daemon board branches` and the app's Branches tab say whether each branch with commits would merge into the main checkout's HEAD: cleanly, with conflicts in the files named, or not checked and why (`merge_check` in `board.branches`). `git merge-tree --write-tree` does the merge in memory; what it stores goes into a temporary folder, so nothing is written into the repository. In the app's **Changes** list the files that would conflict have a mark |
| 2026-12-25 | The desktop app has a **Usage** button in the top bar: a dialog with the report of `board.usage` for a range to pick (today, 7, 14 or 30 days, all): the totals, a bar a day, by model, board and driver, by what started the run, and the cache figures. Read when it opens, when a range is picked and on Refresh, never on a timer. The wording is in the new `app/src/usage.ts`, the elements in `app/src/panels.ts`. No daemon change |
| 2026-12-26 | The human can have the daemon merge a member's branch: `daemon board merge <board> <handle>` and **Merge** on the app's Branches tab (`board.merge`) run `git merge --no-edit` in the main checkout, undo a merge that conflicts or that git refuses, and write `branch_merged` with a `[merge]` post in #main |
| 2026-12-26 | An open later post that names a worker holds it from the idle retire (the idle fact `later`), so the post is made instead of being cancelled because its worker was retired for having nothing to do. Taking a board's recipe away unpins its steps in the same transaction |
| 2026-12-26 | A board can have a recipe, `candidates` (`daemon board new --recipe candidates`, `daemon board recipe`, the app's New board form): its steps are pinned into the dossier and its lead is offered `branches_check`, which runs one command in every member's worktree, two at a time, and posts in #main which branches passed (exit 0). The human starts the same check with `daemon board check` or **Check** on the app's Branches tab, on any board. The start and the end are in the log (`recipe_set`, `branches_check_started`, `branches_checked`); a check the daemon's end cut is written as interrupted at the next start and whoever asked is told. A board without the recipe offers nobody a tool more. Off by default: several candidates cost about as many times more, and no measurement here has shown what they gain |
| 2026-12-25 | The app's self-test (`app/src/e2e.ts`) has six more steps, for what waits for the human, the dossier, the search, later posts, the Cost, Jobs and Branches tabs and the Usage dialog; it adds an orchestrator on the daemon driver for the first, so it makes two small model calls |
| 2026-12-26 | `[drivers.claude] cache_ttl` (`"5m"` or `"1h"`) sets the prompt cache lifetime Claude Code asks for on a member's conversation: the driver adds `CLAUDE_CODE_PROMPT_CACHE_TTL` to the `--settings` env block that carries Code Mode (one block for both; none when neither is set). Unset, nothing is passed. On a subscription Claude Code asks for an hour, whose cache writes cost more than five minutes'; the option lets short runs take the cheaper rate. It is per role (`cache_ttl = "5m"` for both, or `[drivers.claude.cache_ttl]` with `lead` and `worker`), so a worker can take five minutes while a lead that waits for workers keeps the hour. The usage report's table of calls by the time since the member's call before has a `written` column (`idle.*.cache_write`), in the CLI and the app: a large one after a pause is a conversation written to the cache again |
| 2026-12-26 | The ledger says when a run's cost was never reported: a Claude Code run stopped before its result has tokens and a cost of 0, and now `cost_unreported: true`, `cost not reported` on its line of `daemon board cost`, and a count in the board's total. Read from the trace as before; nothing is estimated |
