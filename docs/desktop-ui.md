# daemon-harness desktop UI

> **Status: built (phase I),** in `app/`. Each screen below is marked **built** or **planned**. Update
> this file when the app changes.

## Run it

1. The daemon needs its network door: `[server] http = "127.0.0.1:7700"` in `~/.daemon/config.toml`,
   then `daemon daemon run`.
2. Build once: `cd app && npm install && npm run tauri build -- --debug --no-bundle`.
3. Start: `app/src-tauri/target/debug/daemon-app`. (`npm run tauri dev` runs it with live reload;
   `npm run tauri build` makes `.deb` and AppImage packages.)

The app reads the door's address from the config and the token from
`~/.local/state/daemon-harness/token` at start. If the door is off or the daemon is down, it says so
and how to fix it.

## Goal

A desktop window for doing what you now do with `daemon board ...` and `sqlite3`. You see boards live,
talk to the lead, watch agents work, read any member's diary, see what a board cost, list, read and
stop its jobs, and find a post on any board, without a terminal.
talk to the lead, watch agents work, read any member's diary, and see and change what is pinned for
every member, without a terminal.

## Stack

- **Tauri 2.** The Rust side only opens the window and has one command that reads the daemon's token
  file. No board logic lives in Rust. The window's capability (`src-tauri/capabilities/default.json`)
  lets the page set the window's title (`core:window:allow-set-title`), for the count of what waits.
- **Frontend:** vanilla TypeScript with Vite, in `app/`.
- **Talks to the daemon** over HTTP and WebSocket on `127.0.0.1` with a bearer token (built in phase G:
  `[server] http = "127.0.0.1:7700"`; `POST /rpc` for calls, `ws://…/ws?token=…` for live views; the
  token is `~/.local/state/daemon-harness/token`). The app calls the **same JSON-RPC methods** as the
  CLI, so the daemon stays the only place with rules.
- **Before the first build:** `sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev
  libayatana-appindicator3-dev pkg-config`

## Screens

| Screen | Shows | Daemon methods it uses |
|---|---|---|
| Board list (**built**) | Every board: id, title, how many members are working, and a count on its row when something of it waits for the human (its hover text says so); the open board's folder in the top bar. Archived boards fold under "Archived (n)"; the top bar has Archive (with an are-you-sure step) or, for an archived board, Restore, and its composer is locked. Ctrl+click selects several boards (the open one too), Shift+click a range, Esc clears; a bar above the list then offers "Archive n" (with an are-you-sure step) and "Restore n" | `board.list` (every 2 s), `board.archive`, `board.restore`, `board.attention` (the counts) |
| Waiting for you (**built**) | Above the board list, only while something waits: what `daemon attention` lists, over every board that is not archived, oldest first. Its head shows the count. Each item: the board (its title, or its id when it has none), `@from in #thread` or, for a member on hold at a usage limit, that it is on hold and when it goes on by itself (when that is known), how long ago, and the start of the text on two lines at most. A click on a post opens its board and thread and brings the post into view, marked for two seconds; the member that asked is chosen in "Wakes" beside the thread's default, and the text field takes the focus, so the answer can be typed at once. A click on a hold opens its board and the member's diary. A post has a **Seen** button; a hold has none. **Seen all** in the head marks each board through its last listed post, behind an are-you-sure step when more than one post is listed. The window's title is `(n) daemon` while n things wait, so a taskbar shows it | `board.attention` (every 2 s, with the board list), `board.seen` |
| New board (**built**) | Folder (typed, or **Browse…**), title (filled from the folder name), lead driver (Default driver, daemon, Claude Code or no lead; "Default driver" follows `default_driver` in the config), model, way of working ("One attempt (default)" or "Candidates, chosen by a test", which sets the board's recipe; its hover text says what that does and that it costs about as many times more), first message to the lead | `board.create` (`driver`, `recipe`) |
| Folder picker (**built**) | Walk your folders inside the app: click a folder to go in, **↑ Up**, **⌂ Home** or a breadcrumb to go back, type to filter (Enter opens the only match), show hidden folders on request. Git projects carry a **git** mark. **Choose this folder** fills in the path | the app's own `list_dirs` (Rust), not the daemon |
| Board view: threads sidebar (**built**) | `#main`, `#general`, topic threads with their titles; an archived topic thread is shown faded, its hover note "Archived. A post here opens it again." Threads are made, renamed and archived by members (`thread`) and with `daemon board thread`; the app has no control for them, and shows a change at its next refresh (2 s) | `board.get` |
| Board view: the dossier (**built**) | **Pinned (n)** is the first entry of the threads sidebar while something is pinned. It shows the dossier in the feed: the posts pinned now on the whole board, oldest first and all of them (a member is given the oldest whole, up to 4 KiB, and is pointed to the rest; the view's note says so), each with its thread's name (a click shows the post in its thread). The composer is not shown there, since a post needs a thread. It follows the board live | `board.get` (`dossier: true`), `board.event` |
| Board view: feed (**built**) | Posts live, with author, kind (when not chat) and who each post woke. A post's marks: a `pinned` badge; `reply to #n`, `supersedes #n` and `superseded by #n`, each a link that brings post n into view and marks it for two seconds (in its thread, or among the pinned posts when it is older than the posts loaded; a toast when it is not loaded); a superseded post is faded. **Pin** or **Unpin** in a post's head, shown when the pointer is on the post or the keyboard reaches the button; a superseded post has neither, and no post of an archived board has (the daemon refuses both there). The marks change with the board's events, without a new read | `board.get`, then `board.subscribe` → `board.event` from its head; `board.pin` |
| Board view: composer (**built**) | Write to a thread (Ctrl+Enter sends), choose who to wake with chips (default: the lead in `#main`). `@path` in the text is attached by the daemon; a file picker is **planned** | `board.post` |
| Right column: tabs (**built**) | `Members`, `Cost`, `Jobs` and `Branches` at the top of the right column. The Jobs tab's label carries the number of running jobs when there are any (`Jobs 2`). A member's diary takes the whole column; closing it returns to the tab that was open. The open tab is per window and kept nowhere, and a newly opened board starts on `Members` | `job.list` (the running jobs, every 2 s, for the count) |
| Cost tab (**built**) | Where the board's tokens, money and time went. A total: cost, runs, model calls and time in runs; how many runs failed, were interrupted, are held or have a cost Claude Code never reported (stopped before its result: the total leaves their cost out), when any; for a board with a budget, how much of it is spent as a bar and as text, and that no new run starts when it is spent. One card a member that has run: handle, model, runs, model calls, tokens read (input, cache read and cache write together; the three apart in the hover text), tokens written, cost, time, and its share of the board's cost as a thin bar. Then the runs, newest first, at most 50 with "n earlier runs" under them: member, run number, how it ended (`done`, `aborted`, `error`, `interrupted`, `held`, `running`; an error's text in the hover text), when it started, cost and time. A board with no run says "No run yet." It is read when the tab opens, by **Refresh**, and every 10 s while the tab is open and a run is going; not every 2 s | `board.cost`; the budget from `board.get` |
| Jobs tab (**built**) | The board's jobs: the running ones first, then the ended ones, newest first, at most 50 with "n earlier jobs" under them. Each has its number, its member, the command on one line (cut with an ellipsis; whole in the hover text) and its state: running and for how long, or how it ended (its exit code, stopped and by whom with the reason in the hover text, its time limit, a signal, or "ended while the daemon was not running") and how long it took. A running job has **Stop**, in two clicks ("Stop", then "Sure?"); a job that had ended before is said in a toast. A click on a job opens the end of its log under it (200 lines) in a scrolling block of fixed-width text, with **Refresh** while the job runs; it is read once more when the job has ended. A log the daemon removed at the job's end (every member the job concerns was given the whole output) reads "The log is gone."; when the app had read it while the job ran, that text stays, under "The log is gone. This is what it held when it was last read." An ended job's log that reads empty, an archived board's among them (archiving removes the files), says "No output, or the log file is gone." A board with no job says "No job yet." The list is read when the tab opens, every 2 s while it is open, and when a `job_*` board event arrives | `job.list` (`all`), `job.read` (`lines: 200`), `job.stop` |
| Branches tab (**built**) | The worktrees and branches of the board's members that are still there, retired members' included: those with commits to merge or files to commit first, in the warning colour. A line above them: how many there are, how many hold such work, and what the worktrees take on disk. Each card: the member (and "retired"), the worktree's size or "worktree gone", the branch and its repository, "3 commits not in main" or "nothing to merge into main", "2 files not committed", under that for a branch with commits what merging it would do ("merges cleanly" in green; "would conflict in 3 files" in the warning colour, with the files in the hover text, at most 20; "merge not checked" muted, with the reason in the hover text; nothing with a daemon that does not say), the worktree's folder (cut at its start; the hover has it whole), and the merge command with **Copy**, which puts it on the clipboard for the human to run. A retired member's branch that is merged and clean says that the daemon removes it when that member's retire is done, or at its next start (a retire of another member leaves it). A card with commits to merge or files to commit has **Changes**, which opens a list inside the card and closes it again; one card is open at a time. The list: how many commits and files, and how many of the files are not committed; a warning line when the member switched its worktree to another branch (the list is then the worktree's); the commits (subject, short sha); then the files, each with its state (A, M, D, R; in words in the hover text), its path (cut at its start), `+3 −1` (or "binary", or "not counted" for an untracked file that is over 1 MB or could not be read) a ✕ when merging the branch would conflict in it (its own hover text says so; only for the at most 20 files the daemon names, not when the worktree is on another branch, and not when git names the conflict by a path the branch does not have: the name the main checkout gave the file, or the one git gives a file whose path a folder took; the card's hover text has every name git gave) and a ● when it has changes not committed; "and 12 more files" when the daemon cut the list. A read that fails shows its error in the card. A click on a file opens its diff under the row, and a second click closes it; one file is open at a time. The diff: each hunk's header, then its lines with their signs, the added ones on green and the removed ones on red, in a box at most 320px high that scrolls both ways; or one line: "binary file", "the diff is longer than is shown", "no lines to show" (an empty file, or only a new name or mode) or the error. **Ask @w1** under it (not for a retired member) puts "About `<path>` on your branch: " at the end of what the composer holds, adds that member to those the post wakes, and moves the focus there; it sends nothing. With a daemon that does not know `board.changes`, the button goes away after the first such answer, until the app connects again; with one that does not know `board.diff`, the files are plain rows in the same way. Above the cards, when a worktree is left: a field for a test command and **Check** (Enter does the same), which runs the command in every member's worktree; while it runs the bar shows the command in place of the field, and the tab reads again every 3 seconds and at the check's events until it has ended. Each card then says "check passed · 1.2 s" in green or "check failed (exit 1) · 1.2 s" in red (also "timed out", "not run"), with the command and the end of its output in the hover text; "with 2 files not committed, which a merge would not have" in the warning colour for a pass in such a worktree; and, in no colour, "the branch has changed since" once the branch moved after the check. The bar is not there with a daemon that knows no check. A card whose branch would merge cleanly has **Merge** beside **Copy**: the first click turns it into "Merge into main?" in the danger colour for 4 seconds, the second has the daemon run the merge (`board.merge`); it says "Merging…" meanwhile and every Merge button is off. The answer or git's error is a toast, and the branches are read again. There is no Merge for a branch that would conflict or whose merge was not checked, nor with a daemon that does not know `board.merge` (the button goes away after the first such answer). The app removes nothing | `board.branches`, `board.changes`, `board.diff`, `board.check`, `board.merge` |
| Members panel (**built**) | The `Members` tab. Each member: lead or worker, owner, driver (daemon or Claude Code), model, effort, working or waiting, cursor; its branch and folder when it has a worktree; its own scrolling list, which keeps its place when the list refreshes every 2 s; a folded "+ Add a worker" section with a driver choice, an "own git worktree" switch and a "may use the desktop" switch; a "desktop" badge on members that have it; a "Now" box with the member's latest words and, while it works, the tool call it is making (click shows it all; read every 2 s); retire button | `board.get`, `member.add` (`driver`, `workspace`, `repo`, `desktop`), `member.retire`, `trace.events` (only the new events since the last read) |
| Search (**built**) | A field in the top bar (`/` when not typing elsewhere, or Ctrl+K, goes to it): the posts of every board whose text has what was typed, letter case ignored, the newest 30, with how many there are in all. Each result: the board, `#thread`, `@author`, the time, and one line of the post around the match with every match marked; a superseded post carries a badge. The arrow keys move over the results, Enter or a click opens one: its board and thread, the post in view and marked for two seconds (a post older than the 500 the feed loads is shown in a dialog). "in every board" / "in this board" in the results switches the scope. Esc closes the results and keeps the text, a second Esc leaves the field; back in the field, the text is asked again | `board.search` |
| Usage dialog (**built**) | **Usage** in the top bar, also with no board open: what `daemon board usage` prints, over every board. A row of ranges: Today, 7 days, 14 days (chosen when it opens), 30 days, All; each starts at the local midnight that `--days` starts at. Then: since when the numbers are; cost, boards, runs, model calls, tokens in (input, cache read and cache write together) and out, and the share read from the cache. **By day**, a bar a day against the costliest day, with an empty slot for a day with nothing; the costliest bar is the strongest in colour, and the first, the costliest and the last day are named under the axis, the costliest with its cost. The bars are tokens when no day has a cost, and the heading says so. All shows only the days with a run, the last 60 at most, and a note says when there are more. **By model**, **By board** and **By driver**, side by side, or one under the other in a window up to 860px wide: name, cost, calls, tokens, and the share of the cost as a thin bar and in whole percents that sum to 100 (`-` when nothing had a cost); 8 rows, then "3 more" with the sum of the rest. A row's hover text has its runs, its input by kind and its share from the cache. A click on a board's row closes the dialog and opens the board; a board that the list does not show (an archived one while they are folded) has a plain row. Last, the runs by what started them, and the model calls by the time since the member's call before, in the CLI's columns (calls, tokens read, tokens written to the cache, share from cache; a dash for "written" from a daemon that does not say it yet). A range with no model reply says so in one line. **Refresh** reads again; meanwhile, and after a read that failed (one line says why), the old numbers stay. Escape or **Close** closes it | `board.usage` |
| Later dialog (**built**) | **Later…**, beside Send, sets what the composer holds as a later post: the open thread, the chosen wakes (both shown in one line) and the text. "In" takes a duration (`90m`, `2h`, `1d`), "At" a local date and time, "Repeat every" (optional) a duration of at least one minute. A field that is wrong is said under it and nothing is sent. Once set, the composer is emptied and a toast says what was set, as the CLI does. The button is off while the composer is empty and on an archived board | `board.later` |
| Later strip (**built**) | Above the composer while the open board has open later posts: "2 posts set for later". A click opens and closes the list, soonest first: when each is due (today's as the time only), its interval, its thread, whom it wakes and the first line of its text, with Cancel (two clicks, like Retire). The list scrolls inside itself. An archived board shows it too: there a cancel keeps a post from being made at the restore | `board.laters`, `board.later_cancel` |
| Members panel (**built**) | Each member: lead or worker, owner, driver (daemon or Claude Code), model, effort, working or waiting, cursor; its branch and folder when it has a worktree; its own scrolling list, which keeps its place when the list refreshes every 2 s; a folded "+ Add a worker" section with a driver choice, an "own git worktree" switch and a "may use the desktop" switch; a "desktop" badge on members that have it; a "Now" box with the member's latest words and, while it works, the tool call it is making (click shows it all; read every 2 s); retire button | `board.get`, `member.add` (`driver`, `workspace`, `repo`, `desktop`), `member.retire`, `trace.events` (only the new events since the last read) |
| Member diary (**built**) | One member's runs live, in plain lines: runs started and finished, what it read (the board's threads and who is on it among the rest), what each start and mid-run delivery gave ("Given at the start: N bytes; …", click for each section's size), model replies, tool calls and results (click for the whole text), mid-run posts, the end of a job it started or joined ("Told that a job ended", or "A job ended mid-run"), model switches, summaries, a worker passing with retire ("it retires when this run ends, unless new work for it arrives first"), Claude Code compacting its session ("its next run is given everything again"), a run stopped at a usage limit ("on hold until about 02:11, or until someone wakes it", without the time when it is not known), and its totals: cost so far and tokens read and written, updated at every step (a Claude Code member's cost for a running run arrives when the run ends, shown as "+ this run") | `trace.subscribe` → `trace.event` from seq 0 |

## Rules the app keeps

- **The app holds no truth.** It renders what the daemon sends. Closing the app never stops a run.
- **Live views resume from the last seq they showed**, so a reconnect has no gaps or duplicates (the
  self-test drops the socket and checks this). Members' working/waiting state is not an event, so the
  open board is re-read every 2 s. The same tick reads the board list and what waits for the human,
  from the app's start on and whether or not a board is open or can be read: a board made
  elsewhere, or a question on another board, shows with no board open too.
- **The "Waiting for you" list is read, never kept.** Each refresh shows what `board.attention`
  returned, and the counts on the board rows and in the window's title come from the same read. The
  app takes nothing out itself: "Seen" calls `board.seen` and reads the list again. When a read
  fails, the last one stays shown and the board list is not affected; with a daemon that has no
  `board.attention`, the section never appears.
- **"Seen" marks a board through that post.** That is what `board.seen` records, so an earlier post
  of the same board that waits leaves the list with it (the button's hover text says so). A seen
  mark cannot be taken back. A member on hold cannot be marked seen: it stays until its hold ends.
- **A post opened from the list must be loaded.** The app loads a board's newest 500 posts. A click
  on an older post that waits opens its board and thread and says that the post is not loaded.
- **Job events are not shown in the feed.** A member's commands arrive on the board's live view as
  `job_*` events (start, move to the background, stop, end). The feed shows posts only, and a job
  event does not make the app re-read the board. While the Jobs tab is open, it makes the app
  re-read the board's jobs.
- **Waits are not shown.** A member's `board_pass` with `await` arrives as `wait_armed`, and its end
  as `wait_ended`. The feed shows no line for them; like other board events but posts and jobs,
  they make the app re-read the board. The members panel says working or waiting as before, not
  whom a member waits for.
- **The marks of a post are the daemon's, kept by the fold's rules.** The app holds no truth about
  pins: a post's marks are its fields as `board.get` gives them, and a `posted` or `pin_changed`
  event changes them in the loaded posts by the rules of the daemon's fold (`app/src/pins.ts`: a
  post that supersedes another unpins it and marks it, the first supersede stands, a superseded
  post is neither pinned nor unpinned). A test holds the two to one history of events. A pin or an
  unpin is asked of the daemon (`board.pin`, as the human), and its refusal is the toast.
- **The dossier is whole, the threads are the newest 500 posts.** The app asks `board.get` for the
  pinned posts too (`dossier: true`), so a pin older than the 500 loaded posts is in **Pinned (n)**.
  Such a post is not put into its thread's feed, alone above a gap: its thread name there says that
  it is not loaded. When an old post is pinned while the board is open, the dossier is read again,
  and once more if a pin changed during that read. A daemon older than `dossier: true` gives no
  dossier: the app then shows the pins among the loaded posts.
- **A member's diary** shows the dossier it was given as "Read dossier: …", the diary's line for a
  context it has no label of its own for.
- **Later posts are shown in the strip, not in the feed.** The app reads the open board's later
  posts (`board.laters`) when the board is opened, at each `later_set`, `later_fired` and
  `later_cancelled`, and when the live connection is back. These events also make the app re-read
  the board, like other board events but posts and jobs, with no line in the feed. The post made of
  a later post is an ordinary post of the human, and the `[later]` notice of one that was cancelled
  is a system post in `#general`. With a daemon older than later posts ("method not found"), the
  strip and the "Later…" button are not there.
- **Retiring takes two clicks** ("Retire", then "Sure?"), so a slip does not stop an agent.
- **A client is shown as a worker.** The human's own Claude Code session on a board is a member
  with `permission: "client"` and no driver. The members panel has no label for it: it shows a
  "worker" badge, "default model" and "waiting", and its diary has no runs. Its posts are in the
  feed under its handle (`@claude`).
- **Jobs are listed, read and stopped in the Jobs tab,** with the same `job.*` RPC methods as
  `daemon job`. Stopping takes two clicks ("Stop", then "Sure?") and is done as the human, with no
  reason given; `daemon job stop --reason` gives one. With the tab closed, only the running jobs
  are read, every 2 s, to count them in the tab's label.
- **The Cost, Jobs and Branches tabs keep nothing between reads.** Each shows the daemon's last answer, and
  a tab or a board that opens starts from nothing.
- **The ledger is not read every 2 s.** The daemon reads every member's whole trace for
  `board.cost`. The Cost tab reads it when it opens, on **Refresh**, and every 10 s while it is
  open and a run is going: a member works or was seen working since the last read, or the ledger
  shown has a run still `running`, so that the run's end is shown too. A timed read that failed is
  made again 10 s later.
- **The usage report is read only when it is asked for, and not kept.** The daemon reads every
  member's trace for `board.usage`. The Usage dialog reads it when it opens, when another range is
  picked and on **Refresh**: never on a timer, and never while it is closed. It makes one read at a
  time; a range picked during a read is read after it, and the answer for the range before is
  dropped. Closing the dialog drops what was read, and it opens again with 14 days; a read that was
  under way when it closed is not cut, and a dialog opened again meanwhile waits for it before its own. With a daemon
  that does not know `board.usage`, the dialog says that the daemon is older, and the **Usage**
  button goes away until the live connection opens again.
- **The Branches tab does not follow a member's commits.** The daemon runs git and `du` for each
  worktree for `board.branches`, so the tab reads it when it opens, on **Refresh**, and when a
  member is added or retired while it is open, one read at a time. What a member commits meanwhile
  shows at the next of these. A retire's event comes before the daemon has stopped the member's
  runs and jobs and removed its clean worktree, and no event follows the removal: after a retire,
  and after the tab is opened (the retire may have been made in the Members tab just before),
  the tab reads again every 3 s, five times at most, while a retired member's merged and clean
  branch is still listed. One that goes later than that shows at **Refresh**. An open list of
  changes is read when it is opened and again with each of these reads, and closes when its branch
  has nothing left to merge or commit. A file's open diff is read when it is opened and again with
  each read of the list, and closes when the file is not in the list any more, or with the list.
  The tab only shows and copies, and starts a question in the composer: merging is the lead's or the
  human's, in a shell.
- **A refresh changes only what differs.** The tab bar and the Cost, Jobs and Branches tabs are updated in
  place, so a hover text, a log's scroll position and a **Stop** button that asks "Sure?" survive
  the 2 s refresh. The member cards are still built again at every refresh.
- **Jobs cannot be listed or stopped in the app.** The human does that with `daemon job` (or the
  `job.*` RPC methods).
- **The search asks the daemon, and keeps nothing.** The field in the top bar sends what was typed,
  without the blanks around it, to `board.search` 250 ms after the last key (Enter asks at once),
  and shows the answer: an answer to an earlier text than the one in the field is dropped. The app
  holds no index and searches nothing itself; it only marks the matches in each snippet, by the
  daemon's rule (literal text, letter case ignored). Archived boards are searched while the board
  list shows them; "in this board" searches the open board, archived or not. An answer is for the
  moment it was asked at: when the field gets the focus back with a text in it, the text is asked
  again, since the open board, the boards listed and the posts may have changed.
- **Ctrl+K is known by the key's place too**, so it works under a keyboard layout whose K key
  types another letter. `/` is the character, wherever the layout has it.
- **A found post must be loaded to be shown in the feed.** The app loads a board's newest 500
  posts. A click on a found post that is older opens its board and thread and shows the post by
  itself in a dialog, with its whole text from the search's answer.
- **The token is read from disk at start**, never typed or stored by the app.

## Feature log

| Date | Change |
|---|---|
| 2026-12-06 | Planned design written; nothing built yet |
| 2026-12-06 | Phase C: a post from the composer reaches a working agent at its next step (no app change needed) |
| 2026-12-06 | Phase F: members panel shows a worker's worktree branch; add-member gets a worktree switch |
| 2026-12-06 | Phase G: the HTTP/WebSocket door the app talks to exists; a WebSocket client got live `board.event`s in the e2e |
| 2026-12-06 | Phase H: members can be Claude Code (`driver`); the new-board and add-member forms get a driver choice |
| 2026-12-06 | Phase I: the app is built (Tauri 2, `app/`): every screen above except the file picker; its self-test e2e passes 8 of 8 against the real daemon |
| 2026-12-06 | Folder picker in New board (**Browse…**), walked by the self-test (9 of 9 pass); `npm start` / `daemon-app` opens the app and starts the daemon if needed |
| 2026-12-06 | Driver menus (New board, Add a worker) gain "Default driver", which follows `default_driver` |
| 2026-12-06 | Members panel: "may use the desktop" switch and a "desktop" badge |
| 2026-12-06 | Archive / Restore in the top bar; archived boards fold away in the list; self-test step 11 |
| 2026-12-06 | Board list: Ctrl/Shift+click multi-select, archive or restore several at once; self-test step 12 |
| 2026-12-06 | Panels scroll on their own (the window never does); the feed and diary follow new lines, or show a ↓ pill while you read higher up; self-test step 10 |
| 2026-12-06 | Diary totals: live tokens read and written, cost so far, "+ this run" while a Claude Code run is open |
| 2026-12-07 | Member cards: a "Now" box with the latest words and current tool call; self-test step 8 checks it |
| 2026-12-07 | Diary: a run stopped at a usage limit reads "on hold until someone wakes it"; Claude Code run costs are now per run |
| 2026-12-07 | Diary totals for Claude Code members are now right: a model call with several tool calls is counted once, and output tokens are the exact ones (no app change; runs recorded earlier still show the old rows) |
| 2026-12-07 | Members list scrolls on its own and keeps its place and the Add form's text through refreshes; "+ Add a worker" folds away; self-test step 11 |
| 2026-12-07 | The board's live view now carries job events (`job_*`); the app ignores them: no feed line and no re-read of the board |
| 2026-12-07 | The member diary names the end of a job the member is told of: "Told that a job ended" at a run's start, "A job ended mid-run" inside one |
| 2026-12-08 | The board's live view carries a member's wait (`wait_armed`, `wait_ended`); the app shows no line for it and re-reads the board (no app change) |
| 2026-12-08 | Diary: "Read the board's threads" and "Read who is on the board" when they are sent, and a "Given at the start" or "Given mid-run" line with the bytes and how many posts came whole, as one-liners or only counted |
| 2026-12-08 | A Claude Code member's diary has mid-run lines too ("New posts arrived mid-run", "A job ended mid-run", "Given mid-run"), written when its session read them; a post by an agent alone no longer reaches a member mid-run (it starts the member's next run), so it is no longer a mid-run line of a daemon-driver member's diary |
| 2026-12-08 | The board's dossier (pinned posts, supersedes, `pin_changed`) is not shown in the app: a `pin_changed` re-reads the board, and a member's diary shows the dossier it was given as "Read dossier: …" (no app change) |
| 2026-12-09 | The human's own Claude Code session can be on a board as a client member; the members panel shows it as a worker with no runs. Job control (`job.list`, `job.read`, `job.stop`) is in the CLI and RPC only (no app change) |
| 2026-12-09 | Members and the human make, rename and archive topic threads (`thread`, `board.thread`); the sidebar shows them, with their titles, at its next refresh, and an archived thread's hover note is now "Archived. A post here opens it again.", since the `thread` tool archives too. No thread control in the app |
| 2026-12-22 | Diary: a run stopped at a usage limit names the time the member goes on by itself, when it is known |
| 2026-12-22 | Board list: a board that has spent its budget has a "budget spent" badge |
| 2026-12-25 | "Waiting for you" above the board list: what `board.attention` lists, with "Seen" on a post and "Seen all" (`board.seen`); a click opens the post or, for a hold, the member's diary; a count on each board's row and in the window's title. The self-test has no step for it |
| 2026-12-25 | The board list and "Waiting for you" are read every 2 s from the app's start, also with no board open and when the open board cannot be read; before, the tick started with the first board that opened and stopped at a failed read of it |
| 2026-12-25 | The right column has tabs: `Members`, `Cost` (the board's ledger from `board.cost`: the total with the budget, a card a member, the newest 50 runs) and `Jobs` (`job.list`, the end of a job's log from `job.read`, **Stop** in two clicks with `job.stop`); the Jobs tab's label counts the running jobs. No daemon change. The self-test does not walk the two new tabs |
| 2026-12-25 | A search field in the top bar: what `daemon search` finds (`board.search`), with the matches marked; a result opens its board and thread with the post in view. No daemon change. The self-test has no step for it |
| 2026-12-25 | The dossier is shown: **Pinned (n)** above the threads lists the pinned posts of the whole board; a post carries a `pinned` badge and links to the post it answers, replaces or was replaced by; **Pin** and **Unpin** on a post (`board.pin`). `board.get` gives the dossier when asked (`dossier: true`). The self-test has no step for it |
| 2026-12-25 | Later posts (`daemon post --in`, `--at`, `--every`; `later_set`, `later_fired`, `later_cancelled`) are not shown in the app: no view of the open ones and no control; the events make it re-read the board. No app change |
| 2026-12-25 | Later posts in the app: "Later…" beside Send sets one with what the composer holds, and a strip above the composer lists the open ones and cancels them |
| 2026-12-25 | The right column has a `Branches` tab (`board.branches`): each member's worktree and branch that is still there, what is not merged or not committed, its size, and the merge command with **Copy**. Read when it opens, on **Refresh**, and when a member is added or retired. The self-test does not walk it |
| 2026-12-25 | Branches tab: **Changes** on a card with work opens the commits and files of that branch inside the card (`board.changes`), one card at a time. The self-test does not walk it |
| 2026-12-25 | Branches tab: a click on a file of the **Changes** list opens its diff under the row (`board.diff`), one file at a time; **Ask @member** under it starts a question about the file in the composer. A row built again by a refresh keeps the keyboard's focus. The self-test does not walk it |
| 2026-12-25 | Branches tab: a card with commits to merge says "merges cleanly", "would conflict in 3 files" or "merge not checked" (`merge_check` of `board.branches`), and the files that would conflict have a ✕ in the open **Changes** list. The self-test does not walk it |
| 2026-12-25 | **Usage** in the top bar opens a dialog with the usage report over every board (`board.usage`): the totals, a bar a day, by model, by board, by driver, by what started the run, and the cache figures, for a range to pick. No daemon change. The self-test does not walk it |
| 2026-12-26 | The self-test's two members that run are on the daemon's default driver, not pinned to the daemon driver: it needs no provider of its own, and with `default_driver = "claude"` they are two small Claude Code runs. `DAEMON_APP_E2E_AT="x,y"` moves the test window there (xdotool), and a step that fails closes a dialog it left open |
| 2026-12-26 | The self-test has one more step, 20 in all: it makes a board with "Candidates" in a real repository, adds a worker in a worktree, runs **Check** with a command that commits there, and merges the branch with **Merge** (two clicks). No model is called for it |
| 2026-12-26 | Branches tab: **Merge** on a card whose branch would merge cleanly, with a second click to confirm (`board.merge`) |
| 2026-12-26 | New board has "Way of working" (the `candidates` recipe). The Branches tab has a command field with **Check** (`board.check`) and says on each card whether its branch passed the last check, failed it, or has changed since |
| 2026-12-25 | The self-test walks what was added on this day: "Waiting for you" with **Seen**, **Pin** and the Pinned view, the search, **Later…** with its strip, the Cost, Jobs and Branches tabs, and the Usage dialog: 19 steps, two small model calls. It does not open a Branches card (its board has no git worktree) |
