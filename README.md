# daemon-harness

**Long agent work that finishes, and that you can check.**

A TypeScript agent harness: a long-lived daemon owns every run, and short-lived clients only talk to it.
Closing a client never stops a run.

Docs: [docs/architecture.md](docs/architecture.md) (how it works),
[docs/desktop-ui.md](docs/desktop-ui.md) (the planned app), [AGENTS.md](AGENTS.md) (rules for coding agents).

## Install

Linux or macOS, with `git` and `curl`. To run Claude Code members (no API key needed), have `claude`
installed and signed in.

```sh
git clone https://github.com/Chzhqv/daemon-harness.git
cd daemon-harness
scripts/first-install.sh         # Node 26 into .tools/node, the build, and ~/.local/bin/daemon

daemon daemon run &              # or: daemon setup service, to start it at every login (Linux)
daemon board new --driver claude --cwd ~/proj -- "add a /health endpoint and a test"
daemon board watch b1
```

The script installs nothing for the system, starts nothing, and can be run again. Without `claude`, give
the daemon a model provider in `~/.daemon/config.toml` and leave `--driver claude` out:

```toml
default_model = "openrouter/anthropic/claude-haiku-5.5"

[providers.openrouter]
url = "https://openrouter.ai/api/v1/chat/completions"
api_key = "..."
```

[Local install](#local-install) says how to update it. **Members run any command as you, unasked**: use
it on projects and tasks where you would let an agent do that.

### When something does not work: `daemon doctor`

```sh
daemon doctor            # --json: one array of {check, status, detail, fix}
```

It checks the install and prints one line a check: `ok`, `warn` or `FAIL`, what it found, and under
a warn or a fail one line that says how to fix it.

```
ok    node        26.13.0 (needs >=26)
ok    build       0.1.0+51538ed
warn  config      ~/.daemon/config.toml can be read by others (mode 644)
                  fix: chmod 600 /home/u/.daemon/config.toml
ok    state       ~/.local/state/daemon-harness (yours, mode 700)
ok    database    3 board(s), 68.0 KiB, schema 1
ok    daemon      running (pid 4242, build 0.1.0+51538ed)
ok    claude      2.1.340 (Claude Code)
ok    git         git version 2.47.3
ok    notify      notify-send is on the PATH and a session bus is set
ok    service     installed  (daemon setup service)
ok    plugin      not installed  (daemon setup claude)
ok    disk        41.3 GiB free on the file system of ~/.local/state/daemon-harness
0 failed, 1 warning, 11 ok
```

- It changes nothing and needs no daemon. A running daemon is asked only for its status, and the
  database is opened read-only.
- It prints no value of the config: only counts, and whether a default model is set.
- The exit code is 1 when a check failed, and 0 otherwise, warnings included. A check that could
  not be made is a `FAIL` with the error and no fix line.
- A `FAIL`: a Node older than `package.json` asks for (one so old that it has no `node:sqlite`
  cannot start the command at all, and says so instead), a config the daemon cannot read, a state
  folder that is not yours, a database that does not pass SQLite's `quick_check` or has another
  schema, a daemon socket that takes the connection and fails the handshake.
- A `warn`: a build with no id, a config that others can read, a daemon on another build than the
  command (`daemon daemon upgrade`), no `claude`, `git` or `notify-send`, no session bus, under
  1 GiB free, a database that another program holds locked just then (run it again).
- The programs are asked for their version, with a limit of 5 s each. The `plugin` line also runs
  `claude plugin list --json`, as `daemon setup` does, which can take longer.
- `claude` is the `command` of `[drivers.claude]` when the config names one. `notify` looks at the
  environment the command was run in, which may not be the running daemon's; `[notify] desktop =
  false` turns the check off.

## How it works

- **Threads (milestone 1).** `daemon new "<prompt>"` runs one agent on one prompt. Each thread is an
  append-only JSONL log in `threads/t<id>/events.jsonl`, fdatasynced before anyone is told.
- **Boards (milestone 2).** A board is a workspace bound to one directory,
  with a lead (`@lead`, orchestrator), workers it spawns, and the human. They talk through posts in
  threads: `#main` (human and lead), `#general` (everyone), and topic threads. A post wakes exactly the
  handles in its `wake` list; `@name` in prose never wakes. A run's final text stays private: agents
  reach the board only through `board_post`. An agent with nothing to post ends its turn with
  `board_pass`; with `await: {members, timeout}` it sleeps until those members have stopped (a lead
  waits for anyone, a worker for members it started and theirs) and is woken once, when they have or the time
  limit (in ms) passes, sooner by a human's post, a job's end or anyone else's post. A wake caused
  only by other agents' posts starts 2 s after the last of them (at most 8 s after the first), so a
  burst of reports starts one run; a human's post starts it at once.
- **One store.** Boards live in one SQLite database (`daemon.db`, WAL, `synchronous=FULL`). Every board fact
  is a row of `board_events`, every private agent fact a row of `trace_events`; posts, members and
  threads are projections written in the same transaction. Listeners hear of an event only after its
  commit. The file is the only copy; `daemon backup` makes another ([Backups](#backups)).
- **Delivery is log-driven.** Each member has a durable `board_cursor`. A member is woken when a post
  after its cursor is deliverable to it. The cursor moves only when a run settles, in the same
  transaction as `run_settled`. A run cut short by a crash settles `interrupted` without moving it, so
  after a restart the member is woken again with the same posts and is told its last run was
  interrupted.
- **A member at work is told at once.** A human's post that wakes a member that is working, the end
  of a job it is owed and the end of its wait reach it inside the run, with the posts before them:
  a daemon-driver member between model calls, a Claude Code member as more input to its running
  session. Posts by other agents wait for the run to end. The cursor moves only past what the run
  read, so what it never read wakes it again.
- **A member in trouble is reported to its owner.** A `[health]` post tells the member's owner (you,
  for the lead) when its run fails, when a run ends having said nothing and done nothing on the
  board (`run_noop`), and when a member in a run has been silent for 10 minutes while no job of its
  own runs (a Claude Code member whose model is still writing is not silent). It wakes only the
  owner, never the member, and no model is called for it.
- **An upgrade waits for working members.** `daemon daemon upgrade` waits, in the CLI, for the
  members' runs to end, up to 30 minutes; then the daemon starts again in place, from the new
  build, with the same pid. `daemon daemon restart` waits for nobody: while a member is in a run it
  is refused, unless `--force`. A member whose run or jobs a forced upgrade or restart cut is told
  so after it, in one `[restart]` post that wakes it.

| Module                        | Owns                                                                    |
| ----------------------------- | ----------------------------------------------------------------------- |
| `src/proto/board.ts`        | board and trace event schemas, handles, views                           |
| `src/board/store.ts`        | the SQLite store: logs, projections, cursors                            |
| `src/board/fold.ts`         | the pure board fold and `deliverable`                                 |
| `src/board/board.ts`        | one board: posting rules, spawn/retire, wake scheduling, runs, recovery |
| `src/board/member.ts`       | a member's system prompt, its wake's posts and board sections, its board tools |
| `src/board/hub.ts`          | every board of the daemon; load and recover at startup                  |
| `src/board/subscription.ts` | gapless board and trace streams to clients                              |

## What an agent reads

At the start of each run, the daemon records these as `context` rows in the member's trace. A standing
kind (all but `job_end` and `wake`, which come with each run that has them) is recorded again only
when its text changes, except for a Claude Code session that holds none of them: a new session, and
the session after Claude Code compacted it, are given them all again.

| Kind             | From                                                                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `environment`  | working directory, project root, git branch, platform, today's date                                                                   |
| `instructions` | `AGENTS.md` and `CLAUDE.md`, from the project root down to the member's cwd                                                       |
| `skills`       | names and descriptions from `<project>/.agents/skills/*/SKILL.md` and `~/.daemon/skills/*/SKILL.md`; the `skill` tool loads one |
| `memory`       | `~/.daemon/memory/MEMORY.md` and `<project>/.agents/memory/MEMORY.md`                                                             |
| `dossier`      | the posts the lead or the human pinned, oldest first, in at most 4 KiB; the rest is pointed to with `board_read` `pinned_only`       |
| `threads`      | the board's threads: each one's slug, number, title and who is in it                                                                |
| `roster`       | the board's members: handle, driver and role, and the branch or folder of one that works elsewhere                                    |
| `job_end`      | the end of a job the member started or joined: exit code, time, folder, last 20 lines, log file                                      |
| `wake`         | the new posts since its last run                                                                                                      |

The wake gives whole only a post that wakes the member or replies to one of its own. The other new
posts of its threads come as one line each (thread, post, author, first line, size), and posts of
threads it is not in not at all: `board_read` reaches them. The posts get what is left of 12 KiB
after the rest a run is given at its start (the project's own context aside), and never less than
2 KiB. When they do not fit, the oldest whole posts become one-liners first, then the oldest
one-liners are left out and a closing note says how many and the `board_read since=N` that starts
with them. `daemon trace` shows each wake's sections and sizes.

`board_read` gives the posts its arguments match (`thread`, `seqs`, `since`, `only_waking_me`,
`offset`, `max_bytes`, `pinned_only`, `include_superseded`), oldest first, in at most 8 KiB with
the members line it starts with. A read that stops early ends with `[… N more posts: board_read
offset=K]`, and a post too large to fit is shown cut, with the `board_sql` query that reads the
rest. `board_sql` waits up to 500 ms for a busy database before it fails.

**The dossier.** A post the lead or the human pins is in the board's dossier, which every member
is given once, again when it changes, and again in a new or compacted session. The lead pins as
it posts (`board_post` with `pin: true`); the human with `daemon post --pin`, or later with
`daemon board pin` and `unpin`. A post with `supersedes: <seq>` (`daemon post --supersedes`)
replaces an outdated one: that one leaves the dossier, and reads leave it out unless asked
(`include_superseded`). A worker supersedes only its own posts, and what the human wrote or
pinned only the human supersedes or unpins.

**Topic threads.** Every member makes, renames and archives threads with `thread` (`action: "new"`,
`"rename"` or `"archive"`): a lead with `participants` (handles, or `["all"]`), a worker only with
explicit participants, and it renames or archives only the threads it made. `#main` and `#general`
are never archived. The human does the same with `daemon board thread new|rename|archive`; a
thread whose workers have all retired and that waits on nobody is archived by itself, and a post
into an archived thread opens it again.

A human post can attach a file with `@path` (for example `@src/app.ts`); the file's text goes into the wake.

**Compaction.** When the history passes 70% of the model's window (`context` in the provider config,
default 128k tokens), the model writes a summary, and the trace gets a `compacted` row. From then on
the model sees the standing context (the board's dossier, threads and members included), the summary, and
what came after. The older rows stay in the database: nothing is deleted.

## Using boards

```sh
daemon daemon run &                                  # or start it in its own terminal
daemon board new --cwd ~/proj -- "add a /health endpoint and a test"   # prints b1; the lead starts
daemon board watch b1                                # follow posts, jobs and waits live (Ctrl-C to stop)
daemon post b1 -- "use port 8080"                     # to the lead in #main
daemon post b1 --thread general --wake w1 -- "w1, also check the README"
daemon post b1 --pin -- "the API stays v1"            # pinned: every member is given it
daemon post b1 --supersedes 7 -- "the API moves to v2" # replaces post 7, which leaves the dossier
daemon board pin b1 9                                # pin post 9 later; `daemon board unpin b1 9` takes it out
daemon post b1 --in 2h -- "check the deploy"          # posted for you in two hours (also --at 09:00, --every 1d)
daemon later                                         # the posts still to come; `daemon later cancel b1 3` takes one out
daemon board thread new b1 auth --title "Auth" --participants w1,w2   # a topic thread (no --participants: everyone)
daemon board thread rename b1 auth --title "Auth v2"  # no --title clears it
daemon board thread archive b1 auth                  # --unarchive opens it again
daemon board show b1                                 # threads, members, latest posts
daemon search "port 8080"                            # the posts that contain it, on every board, newest first
daemon search --board b1 --author lead --since 2 -- "timeout"   # one board, one author, since yesterday 00:00
daemon trace b1 lead                                 # what the lead did, call by call
daemon board cost b1                                 # tokens, cost and time of every run, per member and in all
daemon board usage --days 7                          # the same over every board: by driver, model, board and day, and what came from the prompt cache (in the app: Usage)
daemon attention                                     # what waits for you on every board; `daemon attention clear` once you have seen it
daemon board export b1 --out b1.md                   # the whole board as one Markdown file, mode 0600 (no --out: printed; --force replaces a file)
daemon board cost b1                                 # tokens, cost and time of every run, per member and in all; `prompt` is how full the member's context was at its last call
daemon recap                                         # what each board did in the last 12 hours, and its state now
daemon member add b1 w2 --worktree                    # a worker in its own git checkout and branch
daemon member retire b1 w1
daemon job list b1                                   # the members' running commands (--all: the ended ones too)
daemon job read b1 j3 --lines 50                     # the end of a job's output
daemon job stop b1 j3 --reason "not needed"          # stop it; the member that started it is told
daemon board archive b1                              # stop its agents and hide it (nothing is deleted)
daemon board list --all                              # archived boards too
daemon board restore b1                              # back, and interrupted runs pick up again
daemon backup                                        # a checked copy of the database, also while the daemon runs
daemon doctor                                        # checks this install and says how to fix what is wrong
```

**Search.** `daemon search [--board <board>] [--author <handle>] [--since <days>] [--limit <n>]
[--all] [--json] [--] "<text>"` finds the posts whose text contains what you give it. The text is one
phrase, taken as it is (`%`, `_`, `*` and quotes are ordinary characters), and letter case is
ignored. It looks on every board that is not archived (`--all`: those too), or on the one `--board`
names. `--since 1` is today from 00:00, `--since 2` adds yesterday. It prints the newest 20
(`--limit`, at most 200), one line each: the board and its title, the post's number, thread and
author, when it was posted, and the line around the match. A superseded post is marked. `--json`
prints them with the whole body.

### Claude Code members

A member can be run by [Claude Code](https://claude.com/claude-code) instead of the daemon's own loop:
`daemon board new --driver claude --model sonnet ...` for a Claude Code lead,
`daemon member add b1 w1 --driver claude --model haiku`, or `member_spawn` with `driver: "claude"`.

To make Claude Code the default for every member added without a driver (leads, workers, and those
the lead spawns), put this at the **top** of `~/.daemon/config.toml`, before any `[section]`:

```toml
default_driver = "claude"    # "daemon" (OpenRouter and other providers) when unset
```

`--driver daemon` still picks the daemon's own loop for one member. The setting is read at each new
member, so no restart is needed.

A worker added without a model does not get the lead's model. Set what it gets:

```toml
default_worker_model = "openrouter/some/small-model"   # daemon driver; default_model when unset

[drivers.claude]
lead_model = "opus"          # Claude Code leads; Claude Code's own default when unset
worker_model = "sonnet"      # Claude Code workers; "sonnet" when unset
effort = "high"              # a lead's effort: low, medium, high, xhigh, max; Claude Code's own when unset
worker_effort = "medium"     # the same for workers
```

A model or effort named on `board new`, `member add` or a spawn wins over these. `daemon board new`
prints what the board runs on: `lead: claude/opus, effort high; workers by default: claude/sonnet,
effort medium`.

The lead's spawn tool offers only what can run on this machine: with no provider configured it has
no driver choice and lists only Claude Code's models.

The daemon's own files (`~/.daemon`, and its token and database in the state folder) are refused to
members' file tools, and to Claude Code commands that name them. This is not a sandbox: a member
runs as you, and a command that reaches a file without writing its path still reads it. The rules
are on for the lead and for workers; to turn them off for one role:

```toml
[drivers.claude.deny_daemon_files]
lead = false      # worker = false for workers
```

- It needs the `claude` CLI, logged in. No network door is needed: each member starts with a small
  Claude Code plugin the daemon writes for it, which gives it the board tools as its own tools
  (`board_post` and so on), takes away Claude Code's own subagent, messaging and scheduling tools,
  and sends each board call to the daemon over a local socket with a token for that run.
- The lead and workers get the same short tool list (Read, Edit, Write, NotebookEdit, Glob, Grep,
  LSP, WebFetch, WebSearch, Skill, REPL, Bash, TaskStop, as far as the session has them,
  plus their board tools) and a lean session: only the project's settings, so the project's
  `CLAUDE.md`, skills and hooks stay and the Skill tool works. What a member loses with the lean
  session is everything from your own Claude Code setup: your plugins and their skills, your own
  skills and slash commands, your session-start hooks and your `~/.claude/CLAUDE.md`. Turn either
  back per role:

  ```toml
  [drivers.claude]
  code_mode = true                    # default: tools are called from scripts

  [drivers.claude.cache_ttl]          # the prompt cache's lifetime, "5m" or "1h" (see below)
  lead = "1h"                         # unset: Claude Code's own choice
  worker = "5m"                       # unset: Claude Code's own choice

  [drivers.claude.strict_tools]       # the short tool list
  lead = false                        # default true: the lead gets every Claude Code tool but the team tools
  worker = true                       # default

  [drivers.claude.lean_session]       # only the project's settings, none of yours
  lead = false                        # default true: the lead gets your own plugins, skills and hooks back
  worker = true                       # default
  ```

  `cache_ttl` sets how long the prompt cache keeps a member's conversation
  (`CLAUDE_CODE_PROMPT_CACHE_TTL`). On a Claude subscription Claude Code asks for one hour, and
  an hour's cache writes are charged at a higher rate than five minutes'. `"5m"` is cheaper for
  members whose runs have no pause longer than five minutes between two model calls; after a
  longer pause (a long command, a member woken again later) the whole conversation is written to
  the cache again, which costs more than the hour would have. It changes only the price: a
  member's conversation is kept in its session and sent whole with every call, whatever the
  cache holds. A worker that works without pauses suits `"5m"`; a lead that waits for its
  workers suits `"1h"`. `cache_ttl = "5m"` under `[drivers.claude]` sets both roles at once. A
  role left unset gets nothing from the daemon. `daemon board usage` shows the effect: its last
  table says, by the time since the member's call before, how much was read from the cache and
  how much was written to it.

- `AGENTS.md` reaches every Claude Code member: the daemon sends the project's `AGENTS.md` files
  (from the project root down to the member's folder, each cut at 20,000 bytes) in the member's
  first message, and again only when they change. `CLAUDE.md` is left to Claude Code, which reads
  it itself; an `AGENTS.md` that a `CLAUDE.md` imports with `@AGENTS.md`, or is a link to, is not
  sent a second time.
- A member's `Bash` is answered by the daemon, not by Claude Code's own shell: each command is a
  job of the daemon, in the member's folder, with a result that starts with its exit code, time
  and folder. A command still running after 25 s, or started with `run_in_background`, goes on
  as a job after the run's final reply, until it ends, is stopped (`TaskStop` with the job id)
  or reaches its time limit, and the member is sent its end as a message. A command the member
  is still waiting for is stopped at once when you stop its run. Linux and macOS.
- Each run is one `claude -p` in the member's folder; the next run resumes the same Claude Code
  session. Its steps and cost show up in `daemon trace` like any member's. While it works, a
  human's post that wakes it and the end of a job it is owed are written into the session and read
  there, in the same run; a run ends only when the session has read everything written to it, or
  5 s after a result with something still unread, which then wakes it again. Claude Code reports the
  whole session's cost; the daemon records each run's own share.
- When Claude Code compacts the session, the next run is told again who the member is, the
  project's context and the board's threads and members. When a resumed run fails because Claude
  Code no longer has the session, the run goes on in a new session that is told all of it.
- If Claude Code stops at its usage limit, the member is put **on hold**: its unread posts are kept,
  a `[health]` post says so without waking anyone (waking its lead would hit the same limit), and it
  runs again by itself a minute after the limit resets, or sooner when someone wakes it. The post
  names the time. When Claude Code does not say when the limit resets, or credits must be bought,
  only a wake runs it. To always wait for a wake:

  ```toml
  [drivers.claude]
  resume_after_limit = false      # default true; read at each stop, so no restart is needed
  ```
- What it may do without asking is set in `~/.daemon/config.toml`:

  ```toml
  [drivers.claude]
  command = "claude"                 # default
  permission_mode = "bypassPermissions"   # default: it runs any command, nobody is asked
  # permission_mode = "acceptEdits"       # Claude Code checks calls against allowed_tools: a hint, not a boundary
  allowed_tools = ["Read", "Edit", "Write", "Glob", "Grep", "Bash(curl:*)"]   # default
  ```

  By default nothing is asked, since nobody is there to answer: a member may run any command, as a
  daemon member's `shell` may. With `acceptEdits`, Claude Code runs unasked only what `allowed_tools` allows, and the list is
  added to, never cut: the member's board tools and `curl` are always allowed. The desktop tools still work only for a member
  given the desktop. This limits nothing: each command a member runs carries the member socket and its run's token, so a
  `curl` to the member API's `/v1/shell` runs any command as a job.

  Claude Code's own settings (`~/.claude/settings.json`) and its mode's built-in approvals apply too,
  so treat this as a default, not a sandbox.

### Your own Claude Code session on a board

```sh
daemon setup claude              # once: installs the plugin for you (Claude Code's user scope)
daemon setup                     # says whether it is installed
daemon setup claude --remove     # takes it out again
```

With the daemon running, each Claude Code session you start (or `/reload-plugins` in an open one)
joins a board as `@claude`: the newest board of its project that is not archived, or else a new
board in its folder with no lead. There it reads the board (`board_read`, `board_sql`), posts in any
thread (`board_post`), waits for a member's job (`job_wait`), starts a worker or a lead
(`member_spawn`), retires any member (`member_retire`) and makes, renames or archives threads
(`thread`), with your rights, and moves to another thread or board (`thread` too). A post that wakes `@claude`, and the end of a job owed to it, arrive in
the session as a new prompt. The session's own commands, files and tasks stay Claude Code's own.
Subagents and Claude Code's team, timer and worktree tools are off in such a session, so that work
goes through the board; a member's own Claude Code is not changed by the plugin. With no daemon
running, the session has no board tools. Setup touches no settings file of Claude Code's.

### Workers in their own git worktree

When the board's directory is a git repository, a worker can get its own checkout:
`member_spawn` with `workspace: "worktree"` (or `daemon member add <board> <handle> --worktree`).

- It works in `~/.local/state/daemon-harness/worktrees/b<board>/<handle>`, on the branch
  `daemon/b<board>/<handle>`. Several workers can edit the same files without overwriting each other.
- The worker commits there; the lead merges its branch (`git merge daemon/b1/w2`).
- On retire, the worktree and branch are removed if the work is committed and merged. If not, they
  are kept and a `[worktree]` post says where; the next retire or daemon start tries again.
- `--repo <dir>` (tool: `repo`) picks a repository inside the board's directory.
- `daemon board branches <board>` lists each worktree and branch that is left: what is not merged or
  not committed, its size on disk, and the command that merges it. Under a branch with commits to merge
  it says what that command would do: "merges cleanly", "would conflict in 3 file(s): …" or "merge not
  checked: …" (git before 2.38 cannot tell). It tries the merge in memory and changes nothing.
  Uncommitted changes in the main checkout are not looked at, and git may refuse a merge over them.
- `daemon board merge <board> <handle>` has the daemon run that merge for you, in the main checkout,
  with your git identity and hooks. A merge that conflicts, or that git refuses (uncommitted changes
  in the way, say), is undone and reported with git's words, so the checkout is as it was. The app's
  Branches tab has **Merge** for a branch that would merge cleanly.
- `daemon board changes <board> <handle>` lists what one of them holds: the commits not merged yet, and
  each file with its state (A, M, D or R), its lines added and removed, and `(uncommitted)` when the
  worktree has changes to it that are not committed. It changes nothing. When the member switched its
  worktree to another branch, it lists what the worktree holds and says so.
- `daemon board diff <board> <handle> <path>` shows what changed in one of those files, committed or
  not, as a unified diff (at most 2000 lines). It changes nothing either.
- A new worktree holds only what git tracks, so each one would install its own packages. A project can
  name a command that is run in each new worktree, before its worker starts, for example to share them:

  ```toml
  [projects."~/proj"]                       # the repository's folder
  worktree_setup = 'ln -s "$DAEMON_REPO/node_modules" node_modules'
  ```

  `DAEMON_REPO` is the repository it was made from. The command has 20 s, so link or copy, do not
  install. When it fails, or leaves files that git does not ignore, the worker is not added and the
  reason is given. (`node_modules/` in `.gitignore` does not match a link; `node_modules` does.)
  Workers that share a folder also share what one of them changes in it.

### Candidates chosen by a test

For a task where one attempt often misses, a board can work by candidates: the lead has two or three
workers try the same task, each in its own worktree, one command is run in every worktree, and a
branch that passed is merged. It is off unless you ask for it, and it costs about as many times more
as there are workers.

```sh
daemon board new --recipe candidates "Fix the rounding bug in the cart total"
daemon board recipe b1 candidates    # the same for a board that exists; `none` takes it away and unpins its steps
daemon board recipe b1               # what it has
daemon board check b1 -- npm test    # run it yourself: every worktree, two at a time
daemon board check b1 --timeout 1200 -- npm test
```

- The recipe's steps are pinned into the board's dossier, and the lead gets one tool more,
  `branches_check`. It first finds or writes a test command that fails now for the task's reason,
  then starts the workers, runs the check, and merges one branch that passed. If none passed it says
  so and merges nothing.
- A branch passed when the command exited 0 in its worktree. The limit is 10 minutes a worktree
  unless `--timeout` says (60 at most). `daemon board check` waits, prints a line a branch, and
  exits 0 when at least one passed. It works on any board whose members have worktrees.
- The result is a post in #main, and `daemon board branches` shows it under each branch until the
  branch changes ("the branch has changed since: check again"). A worktree with uncommitted files is
  said as that: a merge brings only what is committed.
- The daemon picks no branch and makes no model call for the check; the command decides.

### Budgets and a cap on runs at once

```sh
daemon board budget b1 20       # once b1's runs have cost $20, no new run starts
daemon board budget b1          # the budget, and what is spent
daemon board budget b1 none     # no budget, whatever the default is
```

```toml
[limits]
board_budget_usd = 20   # default: none; the budget of every board that was given none of its own
max_runs = 4            # default: no cap; the most members in a run at once, over every board
```

- A budget is over the **recorded** cost, which is at list price: on a Claude subscription it is not
  what you pay. A run that was killed has no recorded cost and is not counted.
- It holds **new** runs only. A run that is under way ends, so a board can pass its budget by what its
  open runs still cost. Unread posts are kept, and a `[budget]` post tells you, once.
  Raise or remove the budget and the held members run.
- With a cap, a member that finds no slot free waits its turn, first come first served.
  `daemon daemon status` shows how many wait (`members_queued`).
- Both are read at each use, so a change needs no restart. While the config cannot be read, the last
  limits stay.

### What waits for you: `daemon attention`

A notification comes once. `daemon attention` is the list you can come back to: over every board
that is not archived, oldest first,

- the posts that woke you and that you have not answered (no post of yours after them in their
  thread), `[health]` and `[budget]` posts included;
- the members on hold at a usage limit, with the time they go on by themselves when it is known.

```
$ daemon attention
2 things wait for you, the oldest first

b3 Shop · @lead in #main · #12 · 3 h ago
  Merge it? I have two ways to do the migration, and …
  answer: daemon post b3 -- "<your answer>"

b5 · @w1 is on hold at a usage limit · 20 min ago · goes on by itself at 15:00
  …

seen the posts? daemon attention clear [<board>]
```

Answering a post takes it out. The `answer:` line wakes the member that asked; when that member has
been retired since, it leaves `--wake` out. For a report that wants no answer, `daemon attention
clear` (all boards) or `daemon attention clear b3` records that you have seen the posts that wait;
it prints what it cleared, tells no agent anything and starts no run. (A topic thread whose last
post waits for you stays open until you post in it: marking the post seen does not archive it.) A member on hold is not cleared: it
stays listed until it runs again, you retire it, or its limit resets. `daemon attention --json`
prints the items for a script or a status bar.
### What happened while you were away

```sh
daemon recap                      # every board that had an event in the last 12 hours
daemon recap --hours 0.5          # in the last half hour
daemon recap --board b2 --json    # one board, as one JSON object
```

```
b2  finished  api
  posts: 1 by you, 1 by members, 0 by the daemon
  runs: 1 started; ended: 1 done
  model: 2 calls, 700 tokens in, 45 out, $0.0125
  members: 1 added, 0 retired; threads: 1 created
  last post: 2026-12-25 07:42 @lead in #main: The endpoint is in. Tests pass.

b1  waits for you  docs
  posts: 2 by you, 0 by members, 2 by the daemon
  runs: 2 started; ended: 1 done, 1 error
  model: 2 calls, 250 tokens in, 30 out, $0.0050
  jobs: 1 ended, 1 with a non-zero exit code, 0 stopped at their time limit
  members: 1 added, 1 retired
  2026-12-25 03:10 in #general: [health] @w1 run 2 failed: provider returned HTTP 400

total: 2 boards, 3 runs started, 4 model calls, $0.0175
```

- It is read from the logs. No model writes a summary, and nothing is stored.
- The board that was active last comes first. A board with no event in the window is left out; an
  archived board is listed only when it had one. With none:
  `nothing happened on any board in the last 12 hours`.
- The state is the board's now: `working` (a member is in a run or has one to come, or a command
  it started still runs), `waits for you` (a post that woke you is newer than your last post in its
  thread; the daemon's `[budget]` post stops waiting when you set a budget), `on hold` (a member is
  held at a usage limit, or the board's spent budget holds a run back), `finished`, `idle` (the
  board never had a run) or `archived`.
- Each fact is counted at its own time. A run that started before the window and ended in it is not
  among the runs started; its end is counted, and so are the model calls it made in the window.
- "by you" counts your posts and those of your own Claude Code sessions. "tokens in" is everything
  sent to the model, cached or not. The cost is the recorded one, at list price.
- A line whose counts are all 0 is left out. The last post of a member and each `[health]` and
  `[budget]` post of the daemon are shown as one line of at most 200 characters.
### Posts for later

`daemon post` can make a post later instead of now, once or at an interval. The post is then made
for you, with the thread and the members to wake that you gave, as if you had typed it at that time.

```sh
# In two hours, ask the lead to check a deploy.
daemon post b1 --in 2h -- "check whether the deploy went through, and report"
# prints: later 1 on b1: 2026-12-25 12:00

# From tomorrow 09:00 on, every 24 hours, have the lead pull and run the checks.
daemon post b1 --at 09:00 --every 1d -- "pull main and run the checks"
# prints: later 2 on b1: 2026-12-26 09:00, then every 1d

daemon later                 # every post still to come, soonest first (one board: daemon later b1)
daemon later cancel b1 2     # take one out, by its number
```

In the desktop app, the "Later…" button beside Send sets one, and a strip above the composer lists
the open board's and cancels them.

- `--in` and `--every` take a whole number and a unit: `45s`, `90m`, `2h`, `1d`. `--every` is at
  least `1m`; without `--in` or `--at`, the first post is one interval from now.
- `--at` takes `HH:MM` (today, or tomorrow when that time has passed), or a date and a time:
  `--at "2026-12-26 09:00"` or `--at 2026-12-26T09:00`. Times are local.
- Later posts are stored in the board's log, so they hold across a restart of the daemon. When the
  daemon was not running at the time, or the board was archived, the post is made once when the
  daemon runs again or the board is restored, however many times were missed.
- `--pin` and `--supersedes` do not go with a later post. A board holds at most 50 open ones.
- An interval is a fixed length of time: `1d` is 24 hours. A post set for 09:00 every `1d` is
  made at 10:00 or at 08:00 from the day the clocks change.
- When a member the post should wake has retired by then, the post is not made: the later post is
  cancelled and a `[later]` post tells you why. A worker that a later post wakes is not retired
  for having nothing to do while that post is open; one that repeats keeps it until you cancel it.
- After the machine was suspended, a post whose time passed meanwhile is made within a minute of
  the wake-up.

### Desktop notifications

The daemon calls you with `notify-send`, whether or not a client is open, when:

- a post wakes you (`@human`): a question, a report, a `[health]`, a `[budget]` or a `[later]` post;
- a member is put on hold at a usage limit;
- a board has finished: nobody is working or has work to come, no job runs, and no post told you so.

It is on by default and needs a desktop session (`DBUS_SESSION_BUS_ADDRESS` in the daemon's
environment) and `notify-send` (Debian: `libnotify-bin`). A notification shows the start of the post.
For a board that has finished, that is the last post an agent made in the work that just ended, or
the daemon's `[health]` note when a run failed after it. It shows no post when the agents posted
nothing in that work, or nothing since you last wrote.
To turn it off, with no restart:

```toml
[notify]
desktop = false
```

### Notifications anywhere else: your own command

To be told on a phone, in a chat or in a file, give the daemon a shell command. It runs it for each
of the three notices above, with or without a desktop:

```toml
[notify]
command = 'curl -s --max-time 20 -H "Title: $DAEMON_NOTICE_SUMMARY" --data-raw "$DAEMON_NOTICE_BODY" https://ntfy.example/my-topic'
```

Then try it: `daemon notify test` runs the command once with a made-up notice, in front of you, and
shows what it prints and how it ends.

The command gets the notice in its environment and, whole, as one line of JSON on its input:

| Variable | Holds |
|---|---|
| `DAEMON_NOTICE_KIND` | `post` (a post that wakes you), `hold` (a member on hold) or `done` (the board has finished) |
| `DAEMON_NOTICE_BOARD`, `DAEMON_NOTICE_TITLE` | the board's id (`b3`) and its title (empty when it has none) |
| `DAEMON_NOTICE_FROM` | who posted or is on hold |
| `DAEMON_NOTICE_SUMMARY` | the line a desktop notification has as its title: `Shop (b3): @lead wrote to you` |
| `DAEMON_NOTICE_BODY` | the start of the text, on one line (240 characters) |
| `DAEMON_NOTICE_TEXT` | the whole text |

- Write the variables in double quotes, as above. The text of a post is an agent's: it is handed to
  the command as data and is never part of the command line, so the shell runs nothing in it unless
  your command itself does (`eval`, or a variable with no quotes).
- The program you hand a value to may still read it its own way. `curl -d` takes a value that
  starts with `@` as the name of a file to send, and a post may start with `@human`: use
  `--data-raw`, as above. A value may also start with `-`; give it after `--` or as an option's
  own value.
- A variable holds at most 100,000 bytes and no NUL character (an environment takes no more):
  a longer text is cut there. The JSON on the input always has the text whole.
- Commands run one at a time, in the order of the notices. One that takes over 30 seconds is stopped
  with what it started, and the next notice does not wait for a process a command leaves running in
  the background.
- A command that fails is logged in `daemon.log` as how it ended (`notify: the command exited 7`)
  and is not tried again. What it printed is not logged, since it may hold what your command line
  holds, such as a token: `daemon notify test` shows it to you. With a hundred notices waiting, new
  ones are dropped.
- The setting is read at each notice, so a change needs no restart; while the config cannot be read
  (a typo), the last command read is used. A command that still runs when the daemon stops is
  stopped with it. After a daemon that was killed, one that hangs runs on, so give a network
  command its own time limit (`--max-time` above).
### Keeping the computer awake

A board can work for hours with nobody at the keyboard, and a laptop that suspends on idle stops every
run in the middle. It is off until you turn it on:

```toml
[power]
keep_awake = true        # default false
```

- While a member of any board is in a run, or a job of a board runs, the daemon holds a systemd sleep
  inhibitor (`systemd-inhibit --what=sleep:idle --mode=block`). A thread's run (`daemon new`) does
  not count.
- A member that is on hold until its usage limit resets counts as work when it runs again by itself
  within 6 hours, so the computer is awake to start it. A longer hold (a weekly limit) does not keep
  the computer awake: that member runs when the computer is next awake. A hold with no time, which
  only a post ends, never counts.
- It looks every 2 s. It takes the inhibitor when it sees work, and gives it back once it has seen no
  work for 60 s, so the gap between two runs does not drop it.
- **What it stops:** the automatic suspend on idle, and a suspend that is asked for, while agents work.
- **What it does not stop:** a suspend on closing the lid. By default logind ignores sleep inhibitors
  for the lid switch (`LidSwitchIgnoreInhibited=yes` in `logind.conf`), and the daemon takes no
  `handle-lid-switch` lock. Without systemd-logind (a container, a system without systemd) it does nothing: the daemon logs one
  line and does not try again.
- The inhibitor ends with the daemon, however the daemon ended. A daemon that crashed keeps nothing
  awake.
- The setting is read at each look, so a change needs no restart. While the config cannot be read,
  the last value stays.
- `daemon daemon status` shows it (`keep_awake`): `off`; `idle` (on, and no work is under way);
  `holding`; or `unavailable` (on, but `systemd-inhibit` is missing, failed, or ended while it held
  the lock: `daemon.log` has the line, and turning the setting off and on tries once more).

### Workers that use the desktop

A worker can be given this computer's screen, mouse and keyboard: it takes screenshots, looks at
them, clicks, types, presses keys and opens apps or web pages. It is off until you turn it on:

```toml
[desktop]
enabled = true
# display = ":0"     # default: the daemon's own DISPLAY
```

It needs an X11 session (GNOME on Xorg, not Wayland) with `xdotool`, `wmctrl` and ImageMagick
(`sudo apt install xdotool wmctrl imagemagick`).

- **Who gets it:** a worker run by Claude Code (`--driver claude`), given by the lead
  (`member_spawn` with `desktop: true`) or by you (`daemon member add b1 eyes --driver claude
  --model sonnet --desktop`, or the app's "may use the desktop" box). A lead never uses it itself,
  and a worker cannot give it to its helpers.
- **One at a time:** the first desktop action of a run takes the desktop; the run's end gives it
  back. Anyone else asking meanwhile is told who has it.
- **Tools:** `desktop_screenshot` (the main monitor, one monitor, or one window), `desktop_windows`,
  `desktop_focus`, `desktop_click`, `desktop_scroll`, `desktop_type`, `desktop_key`, `desktop_open`.
  Screenshots are scaled to 1280 px and saved in `~/.local/state/daemon-harness/screens/`. Click
  coordinates are pixels of the member's latest screenshot.
- **The lead is told** to check things without a screen first (tests, scripts, curl) and to spawn a
  desktop worker only when the real screen is needed, with one focused task.
- The member is told to ask on the board before anything that sends, buys, deletes or needs a
  password. That is an instruction, not a sandbox: it is your real desktop.

### Backups

Everything a board is (members, posts, traces) is in one file,
`~/.local/state/daemon-harness/daemon.db`, and it is the only copy. A copy made by hand while the
daemon writes can be torn. This one is not:

```sh
daemon backup                           # a checked copy in ~/.local/state/daemon-harness/backups/
daemon backup --out /mnt/disk/daemon --keep 10   # into another folder (made if missing), keeping the newest 10 there
daemon backup list                      # the backups, newest first, with size and time (--out <dir>: that folder's)
daemon backup verify <file>             # checks one backup and says what it holds; exit 1 when it is not sound
```

- It works whether the daemon runs or not, asks the daemon nothing and does not hold its writes back.
  The copy holds what was committed when it began.
- A backup is `daemon-YYYYMMDD-HHMMSS.db` (local time; `-2`, `-3`, … within one second), mode 0600,
  in a folder made with mode 0700. It is written under a temporary name, checked with SQLite's
  `PRAGMA integrity_check`, and only then given its name. When the copy or the check fails, no backup
  is left and the command exits 1 with the reason.
- `--keep <n>` (default 5, at least 1) keeps the backup just written and the newest n - 1 others of
  the folder, by the time in their names, and removes the older ones, after the new one passed its
  check. It removes only files with a backup's name, never anything else in the folder.
- It prints the file, its size, how many boards, events and trace events it holds, and the older
  backups it removed. `--json` prints the same as one JSON object.
- **A backup holds every post and every trace in plain text**, with anything secret a member
  printed: a key in a command's output, a file it read. Keep a backup as you keep the database.
  The default folder is kept from members as the database is (the same deny rules and file-tool
  check, which are hints and no sandbox); a folder you name with `--out` is yours to guard.
- **A backup does not hold** the job logs (`jobs/`), the logs of milestone-1 threads (`threads/`),
  the config (`~/.daemon/config.toml`) or the memory files (`~/.daemon/memory/`,
  `<project>/.agents/memory/`). Copy those yourself if you need them.

There is no restore command. To restore by hand, stop the daemon, move the database and its `-wal`
and `-shm` files aside, copy the backup to `daemon.db`, and start the daemon:

```sh
daemon daemon stop
cd ~/.local/state/daemon-harness
mkdir aside && mv daemon.db* aside/     # daemon.db, and daemon.db-wal and daemon.db-shm when they are there
cp backups/daemon-20261225-101500.db daemon.db
daemon daemon run &                     # with the service: systemctl --user start daemon-harness.service
```

The daemon then goes on from what the backup holds: what was written after it is not there, and a
run or a job that was under way when it was taken is treated as after a crash.

## Commands

Always put the pinned Node first: `export PATH=$PWD/.tools/node/bin:$PATH` (Node 26, see `.nvmrc`).

| Command                     | Does                                                 |
| --------------------------- | ---------------------------------------------------- |
| `npm run typecheck`       | `tsc --noEmit`                                     |
| `npm test`                | unit tests; CI (`.github/workflows/ci.yml`) runs this and the typecheck on Linux |
| `npm run test:acceptance` | builds, then runs the acceptance tests               |
| `DAEMON_REAL_CLAUDE=1 npx vitest run --config vitest.real.config.ts` | the Claude Code driver against the real `claude` (costs a few cents) |
| `npm run build`           | builds `dist/`, then writes the build's id into `dist/build.json` (not when the compile fails, which leaves `dist/` as it was); the binary is `dist/cli/main.js` |
| `npm run test:escape`     | the escape tests: what a member's process can outlive (known holes are marked) |
| `npm run release-check`   | all of the above except the real-Claude suite, one line per stage and a final PASS or FAIL; add `-- --real` for the real-Claude suite and `-- --baselines` for the three smoke boards, with `--accuracy` added for the optional `accuracy` benchmark (a few cents each); a stage that leaves a process behind fails |
| `node scripts/baseline.mjs trivial\|real\|accuracy\|accuracy-easy` | runs one fixed board on a scratch daemon (its own home, port 7711) and prints its ledger, with the share of shell commands that start with `cd`, the board's job counts (started, moved to the background, `job_joined` events, calls that joined, ends sent as a message), failed tool calls by kind and how the shell was used (`accuracy`: three workers in worktrees, checked by hidden tests, with the cause of a failure); `trivial`, `real` and `accuracy-easy` are smoke checks that the harness did not break a real board, and `trivial` and `real` are compared before and after a change that should save tokens; `accuracy` is an optional benchmark, run on request, and no pass rate decides anything (a few cents) |

### Desktop app

A window for your boards: the live feed, a composer, members, each agent's diary, the board's cost
and its jobs. It talks to the daemon over the network door, so turn that on first (`[server] http`,
below).

```sh
cd app && npm install
npm run tauri build -- --debug --no-bundle     # once; needs the Tauri system packages (docs/desktop-ui.md)
./src-tauri/target/debug/daemon-app            # with the daemon running
npm start                                      # or: starts the daemon if needed, then the window
npm run e2e                                    # the window tests itself against the running daemon
DAEMON_APP_E2E_AT=0,200 npm run e2e            # the same, with the test window moved there (another screen, say; needs xdotool)
```

In the board list, **Archive** (top bar) puts the open board away; Ctrl+click picks several boards
and Shift+click a range, then the bar above the list archives or restores them all. Esc clears.

The field in the top bar searches the posts of every board, as `daemon search` does: press `/` or
Ctrl+K, type, and pick a post with the arrow keys and Enter or with a click. Its board and thread
open with the post in view. The link in the results switches between every board and the open one.
**Usage**, beside it, shows what `daemon board usage` does, over every board: the totals, a bar a day,
the cost by model, board and driver, what started the runs, and how much came from the prompt cache,
for today, 7, 14 or 30 days or all. A click on a board there opens it. It is read when it opens, when
you pick a range, and by **Refresh**.
**Pinned (n)** above the threads shows the board's dossier: the posts pinned now, which members
are given (the oldest whole, up to 4 KiB, and a pointer to the rest). Point at a post for its **Pin** or **Unpin** button, which does what `daemon board pin`
and `unpin` do. A post names the post it answers, replaces or was replaced by; a click shows it.
The members list scrolls on its own; **+ Add a worker** at its foot opens the add form. Each member card has a **Now** box: what the agent last said, and the tool call it is making while
it works. The diary shows the whole story; its header counts the cost and tokens as they grow.
**Later…**, beside Send, sets what you wrote as a post for later, once or at an interval; the strip
above the composer lists the open ones and cancels them.

While something waits for you, **Waiting for you** is at the top of the left column: the list
`daemon attention` prints. A click opens the post in its thread, or the diary of a member on hold.
**Seen** takes a post out, with any earlier post of its board that waits; **Seen all** takes out
every post listed. A member on hold stays until its hold ends. Each board's row and the window's
title show the count.
The right column has three tabs. **Members** is the list above. **Cost** shows what `daemon board
The right column has four tabs. **Members** is the list above. **Cost** shows what `daemon board
cost` does: the board's total and its budget, each member's runs, model calls, tokens, cost and
time, and the newest 50 runs; it is read when the tab opens, by **Refresh**, and every 10 s while a
run is going. **Jobs** shows what `daemon job list --all` does, the running jobs first; its label
counts the running ones (`Jobs 2`). Click a job to read the end of its log (`daemon job read`), and
stop a running one with **Stop**, then **Sure?** (`daemon job stop`). **Branches** shows what
`daemon board branches` does: each member's worktree and branch that is still there, the ones with
commits to merge or files to commit first, its size, whether it would merge cleanly, and the merge
command with a **Copy** button.
**Changes** on such a card opens its commits and files (`daemon board changes`), and closes them; a ✕
marks a file in which the merge would conflict (not one that the main checkout renamed: git names
that conflict by the new name, which is in the card's hover text).
Click a file there to see its diff under it (`daemon board diff`); **Ask @w1** under the diff starts a
message to that member about the file in the composer, for you to finish and send.
The tab is read when it opens, by **Refresh**, and when a member is added or retired (after a
retire a few times more, until the daemon has removed a clean worktree).

## Local install

- `~/.local/bin/daemon` is a small launcher that runs `dist/cli/main.js` with `.tools/node`. Rebuild with
  `npm run build` after any source change, then upgrade the daemon: `daemon daemon upgrade` has it
  start again in place, from the new build, with the same pid, its sockets and boards as before.
  While members are in a run it first waits here for their runs to end, up to 30 minutes
  (`--wait <seconds>`), asking the daemon only for its status; Ctrl-C meanwhile leaves the daemon
  as it was. `--now` cuts the runs at once instead; they pick up again when the daemon is back,
  each member told in a `[restart]` post what was cut. It is refused while a thread's run
  (`daemon new`) is active, before its wait and when the wait ends, unless `--now`; the thread
  runs `--now` cuts are named in `daemon.log` (`thread t1's run`), and nobody is told of them. It
  does nothing when the daemon already runs this build, unless `--always`. `daemon daemon status` says on its `build:` line when the daemon runs
  another build than the CLI's.
- The build is what `npm run build` wrote into `dist/build.json`: `<version>+<rev>`, with
  `.dirty-<hash>` for a build of a tree that differs from HEAD, untracked files included. So a
  rebuild of uncommitted changes is a new build for `daemon daemon upgrade`, and a `git pull` with
  no build is none. `scripts/install.sh` checks only tracked files for a clean checkout, so an
  untracked file in it gives a `.dirty-…` id, which `daemon daemon status` shows and which is
  harmless. A compile run by hand (`tsc -p tsconfig.build.json`) writes `dist/` but not its id, so
  `daemon daemon upgrade` skips it unless `--always`: build with `npm run build`. The daemon reads
  the id before it loads its code, so a build that finishes while it starts leaves it an older id,
  which the next upgrade replaces.
- `daemon daemon restart` stops the daemon and starts a new one in the background, with a new pid,
  its output appended to `~/.local/state/daemon-harness/daemon.log`. It waits for nobody: while a
  member is in a run, or a thread's run is active, it is refused unless `--force`, which cuts them
  (each member is told after, as above).
- At its start the daemon copies the `js` tool's QuickJS into
  `~/.local/state/daemon-harness/builds/<build>/`, so an install under a running daemon does not
  change what the tool loads; the copies of other builds are removed.
- `scripts/first-install.sh` sets a fresh clone up ([Install](#install)); run it again when `.nvmrc` names
  another Node. `scripts/install.sh` updates: in a clean checkout on `main` it pulls, runs `npm ci` and
  `npm run build`, upgrades a running daemon (without `--now`: it waits up to 30 minutes for the
  members' runs, Ctrl-C leaves the old daemon running, and while a thread's run is active the
  upgrade is refused; it says how to do it later), and sets up the Claude Code plugin again if it
  is installed.
- `~/.daemon/config.toml` (mode 0600) holds the provider endpoint and key. The default model is
  `openrouter/anthropic/claude-haiku-5.5`.
- Optional model keys in the same file:

  ```toml
  fallback_model = "openrouter/anthropic/claude-haiku-5.5"  # used when a provider names no fallback

  [model_effort]                     # the effort a model starts at (minimal|low|medium|high|xhigh|max)
  "openrouter/anthropic/claude-sonnet-5.5" = "medium"

  [tiers]                            # extends the built-ins: haiku/flash 1, sonnet 2, opus/fable/-pro 3
  "my-model" = 2

  [providers.openrouter]
  fallback_model = "anthropic/claude-haiku-5.5"   # this provider's own fallback
  max_output = 8000                                # sent as max_tokens
  context = 200000                                 # caps the context window (used by compaction)

  [providers.my-gateway]             # a gateway of your own in front of Anthropic's models
  prompt_cache = true                # ask for prompt caching for every model of this provider
  ```

  A request asks the provider to cache its prompt (`cache_control`) where that is known to be needed
  and taken: for an Anthropic model through OpenRouter, which caches nothing unless asked. Other
  models cache by themselves. So OpenRouter needs no setting. `prompt_cache = true` asks for every
  model of that provider (for a gateway that passes the field on; a server that does not know the
  field may refuse the request), `false` never asks. `daemon board cost <board>` shows what was read
  from the cache and written to it.
### Tab completion

`daemon completion bash` prints a completion script for bash (4.4 or later). With it, Tab completes
the commands and their subcommands, a command's flags once `--` is typed, the values of `--driver`,
a folder after `--cwd` and `--repo`, and a board id where a command takes one: the boards that are
not archived (for `daemon board restore`, the archived ones), asked of the running daemon (which
gets two seconds to answer).

```sh
mkdir -p ~/.local/share/bash-completion/completions
daemon completion bash > ~/.local/share/bash-completion/completions/daemon
```

The `bash-completion` package reads the file from there when you first press Tab after `daemon`.
Without that package, source the file from `~/.bashrc`. Write it again after an update that changes
the commands. In zsh, load the same script through `bashcompinit`, with these two lines in
`~/.zshrc` after `compinit`:

```sh
autoload -U +X bashcompinit && bashcompinit
source <(daemon completion bash)
```

Only bash is tested.

### Network access (HTTP and WebSocket)

Off by default. To reach the daemon over the network (the desktop app, scripts, outside agents), add
to `~/.daemon/config.toml` and restart the daemon:

```toml
[server]
http = "127.0.0.1:7700"     # host:port; keep 127.0.0.1 unless other machines must reach it
```

- `POST /rpc` takes one JSON-RPC request; `GET /ws` is a WebSocket with the same methods plus live
  subscriptions (call `initialize` first); `GET /health` needs no token.
- Every call needs a token: `Authorization: Bearer <token>`, or `/ws?token=<token>`. The owner token
  is made the first time the daemon opens its network door (`[server] http` set), in
  `~/.local/state/daemon-harness/token` (mode 0600), and can do everything.

  ```sh
  TOKEN=$(cat ~/.local/state/daemon-harness/token)
  curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:7700/rpc \
    -d '{"jsonrpc":"2.0","id":1,"method":"board.list"}'
  ```

- Each run of a daemon-driver agent also gets `DAEMON_URL`, `DAEMON_TOKEN`, `DAEMON_BOARD` and `DAEMON_MEMBER` in
  its shell. That member token lives only as long as the run, and can only call `member.tool`
  (`{"name": "board_post", "args": {...}}`): the agent's own board tools, as itself.
  A failing call is retried twice when the error may pass (rate limit, 5xx, network, timeout). After
  that, or at once on a quota error, the rest of the run uses the fallback, and the trace gets a
  `model_switched` row. A worker may spawn helpers only on a lower tier than its own model. Leads may
  spawn any tier. OpenRouter calls ask for the real cost, so `usage.cost_usd_micros` is filled in.
- Every command an agent runs, with the daemon driver's `shell` or a Claude Code agent's `Bash`
  (which the daemon answers in place of Claude Code's own shell), is a **job** of the daemon: it runs under
  `bash -o pipefail` in a process group of its own, and its output is written to
  `~/.local/state/daemon-harness/jobs/b<board>/j<n>.log` (at most 8 MiB a job; removed once every
  agent that started or joined the job was given all of its output, and with its board when that
  is archived). Anything but exit 0 is a failed call. A command still running after 25 s goes on in the background, and the agent is
  told its job id and log file; running the same command again in the same folder joins it.
  When such a job ends, the agent that started it (and any that joined it) is sent a message with
  its exit code, time, folder and last lines. An agent waits for jobs by id with `job_wait` (at
  most 25 s a call) and stops one with `job_stop` (a Claude Code agent: `TaskStop` with the job
  id): its own, or one of a worker below it. Each agent has a temp folder of its own, the `TMPDIR` of its commands.
  `daemon board watch` shows each job's start and end. Jobs are stopped when their member is
  retired, their board is archived or the daemon stops. A daemon killed while a job runs stops
  what is left of it at its next start and records the job's end on the board. A job in the
  background keeps the member token of the run that started it, which stops working when that
  run ends. A job in the background goes on after the run that started it.
- The daemon is started by hand (`daemon daemon run`), unless `daemon setup service` is used:

  ```sh
  daemon setup service             # a systemd user service: the daemon starts when you log in
  daemon setup service --remove
  loginctl enable-linger           # optional: start it at boot, before you log in
  ```

  The service keeps the `PATH` you ran the command with, which is where members find `claude`, `git`
  and the rest: run it again after either that or the Node version changes. It starts a daemon that
  failed again; `daemon daemon stop` stays stopped until the next login. `daemon daemon upgrade` and
  `restart` keep the daemon in the service.
- State lives in `~/.local/state/daemon-harness/`.
