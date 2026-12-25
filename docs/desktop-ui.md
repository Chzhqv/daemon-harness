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
talk to the lead, watch agents work, read any member's diary, and see and change what is pinned for
every member, without a terminal.

## Stack

- **Tauri 2.** The Rust side only opens the window and has one command that reads the daemon's token
  file. No board logic lives in Rust.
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
| Board list (**built**) | Every board: id, title, how many members are working; the open board's folder in the top bar. Archived boards fold under "Archived (n)"; the top bar has Archive (with an are-you-sure step) or, for an archived board, Restore, and its composer is locked. Ctrl+click selects several boards (the open one too), Shift+click a range, Esc clears; a bar above the list then offers "Archive n" (with an are-you-sure step) and "Restore n" | `board.list` (every 2 s), `board.archive`, `board.restore` |
| New board (**built**) | Folder (typed, or **Browse…**), title (filled from the folder name), lead driver (Default driver, daemon, Claude Code or no lead; "Default driver" follows `default_driver` in the config), model, first message to the lead | `board.create` (`driver`) |
| Folder picker (**built**) | Walk your folders inside the app: click a folder to go in, **↑ Up**, **⌂ Home** or a breadcrumb to go back, type to filter (Enter opens the only match), show hidden folders on request. Git projects carry a **git** mark. **Choose this folder** fills in the path | the app's own `list_dirs` (Rust), not the daemon |
| Board view: threads sidebar (**built**) | `#main`, `#general`, topic threads with their titles; an archived topic thread is shown faded, its hover note "Archived. A post here opens it again." Threads are made, renamed and archived by members (`thread`) and with `daemon board thread`; the app has no control for them, and shows a change at its next refresh (2 s) | `board.get` |
| Board view: the dossier (**built**) | **Pinned (n)** is the first entry of the threads sidebar while something is pinned. It shows the dossier in the feed: the posts pinned now on the whole board, oldest first and all of them (a member is given the oldest whole, up to 4 KiB, and is pointed to the rest; the view's note says so), each with its thread's name (a click shows the post in its thread). The composer is not shown there, since a post needs a thread. It follows the board live | `board.get` (`dossier: true`), `board.event` |
| Board view: feed (**built**) | Posts live, with author, kind (when not chat) and who each post woke. A post's marks: a `pinned` badge; `reply to #n`, `supersedes #n` and `superseded by #n`, each a link that brings post n into view and marks it for two seconds (in its thread, or among the pinned posts when it is older than the posts loaded; a toast when it is not loaded); a superseded post is faded. **Pin** or **Unpin** in a post's head, shown when the pointer is on the post or the keyboard reaches the button; a superseded post has neither, and no post of an archived board has (the daemon refuses both there). The marks change with the board's events, without a new read | `board.get`, then `board.subscribe` → `board.event` from its head; `board.pin` |
| Board view: composer (**built**) | Write to a thread (Ctrl+Enter sends), choose who to wake with chips (default: the lead in `#main`). `@path` in the text is attached by the daemon; a file picker is **planned** | `board.post` |
| Members panel (**built**) | Each member: lead or worker, owner, driver (daemon or Claude Code), model, effort, working or waiting, cursor; its branch and folder when it has a worktree; its own scrolling list, which keeps its place when the list refreshes every 2 s; a folded "+ Add a worker" section with a driver choice, an "own git worktree" switch and a "may use the desktop" switch; a "desktop" badge on members that have it; a "Now" box with the member's latest words and, while it works, the tool call it is making (click shows it all; read every 2 s); retire button | `board.get`, `member.add` (`driver`, `workspace`, `repo`, `desktop`), `member.retire`, `trace.events` (only the new events since the last read) |
| Member diary (**built**) | One member's runs live, in plain lines: runs started and finished, what it read (the board's threads and who is on it among the rest), what each start and mid-run delivery gave ("Given at the start: N bytes; …", click for each section's size), model replies, tool calls and results (click for the whole text), mid-run posts, the end of a job it started or joined ("Told that a job ended", or "A job ended mid-run"), model switches, summaries, a worker passing with retire ("it retires when this run ends, unless new work for it arrives first"), Claude Code compacting its session ("its next run is given everything again"), a run stopped at a usage limit ("on hold until about 02:11, or until someone wakes it", without the time when it is not known), and its totals: cost so far and tokens read and written, updated at every step (a Claude Code member's cost for a running run arrives when the run ends, shown as "+ this run") | `trace.subscribe` → `trace.event` from seq 0 |

## Rules the app keeps

- **The app holds no truth.** It renders what the daemon sends. Closing the app never stops a run.
- **Live views resume from the last seq they showed**, so a reconnect has no gaps or duplicates (the
  self-test drops the socket and checks this). Members' working/waiting state is not an event, so the
  open board is re-read every 2 s.
- **Job events are not shown.** A member's commands arrive on the board's live view as `job_*`
  events (start, move to the background, stop, end). The feed shows posts only, and a job event
  does not make the app re-read the board.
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
- **Retiring takes two clicks** ("Retire", then "Sure?"), so a slip does not stop an agent.
- **A client is shown as a worker.** The human's own Claude Code session on a board is a member
  with `permission: "client"` and no driver. The members panel has no label for it: it shows a
  "worker" badge, "default model" and "waiting", and its diary has no runs. Its posts are in the
  feed under its handle (`@claude`).
- **Jobs cannot be listed or stopped in the app.** The human does that with `daemon job` (or the
  `job.*` RPC methods).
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
| 2026-12-25 | The dossier is shown: **Pinned (n)** above the threads lists the pinned posts of the whole board; a post carries a `pinned` badge and links to the post it answers, replaces or was replaced by; **Pin** and **Unpin** on a post (`board.pin`). `board.get` gives the dossier when asked (`dossier: true`). The self-test has no step for it |
