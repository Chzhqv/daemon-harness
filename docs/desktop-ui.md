# daemon-harness desktop UI

> **Status: planned, not built yet.** Today the only way to use daemon-harness is the `daemon` CLI.
> This file describes the app as planned (phase I), on top of what the daemon offers now. Update it as
> each part is built, and mark each item **built** or **planned**.

## Goal

A desktop window for doing what you now do with `daemon board ...` and `sqlite3`. You see boards live,
talk to the lead, watch agents work, and read any member's diary, without a terminal.

## Stack (planned)

- **Tauri 2.** The Rust side only opens the window and has one command that reads the daemon's token
  file. No board logic lives in Rust.
- **Frontend:** vanilla TypeScript with Vite, in `app/`.
- **Talks to the daemon** over HTTP and WebSocket on `127.0.0.1` with a bearer token (built in phase G:
  `[server] http = "127.0.0.1:7700"`; `POST /rpc` for calls, `ws://…/ws?token=…` for live views; the
  token is `~/.local/state/daemon-harness/token`). The app calls the **same JSON-RPC methods** as the
  CLI, so the daemon stays the only place with rules.
- **Before the first build:** `sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev
  libayatana-appindicator3-dev pkg-config`

## Screens (planned)

| Screen | Shows | Daemon methods it uses (they exist today) |
|---|---|---|
| Board list | Every board: id, title, folder, how many members are working | `board.list`, `daemon.status` |
| New board | Folder picker, lead driver (daemon or Claude Code) and model picker, optional first message to the lead | `board.create` (`driver`) |
| Board view: threads sidebar | `#main`, `#general`, topic threads | `board.get` |
| Board view: feed | Posts live, with author, kind and who each post woke | `board.events`, `board.subscribe` → `board.event` |
| Board view: composer | Write to a thread, choose who to wake (default: the lead in `#main`), attach `@file` | `board.post` |
| Members panel | Each member: lead or worker, owner, driver (daemon or Claude Code), model, effort, working or waiting, cursor; its branch and folder when it has a worktree; an add button with a driver choice and an "own git worktree" switch; retire button | `board.get`, `member.add` (`driver`, `workspace`, `repo`), `member.retire` |
| Member diary (trace) | One member's runs live: context, model replies, tool calls and results, messages delivered mid-run (`inbox`), model switches, compactions, cost per run | `trace.events`, `trace.subscribe` → `trace.event` |

## Rules the app keeps

- **The app holds no truth.** It renders what the daemon sends. Closing the app never stops a run.
- **Live views resume from the last seq they showed**, so a reconnect has no gaps or duplicates. The
  daemon's `LogPump` already guarantees gapless delivery.
- **The token is read from disk at start**, never typed or stored by the app.

## Feature log

| Date | Change |
|---|---|
| 2026-12-06 | Planned design written; nothing built yet |
| 2026-12-06 | Phase C: a post from the composer reaches a working agent at its next step (no app change needed) |
| 2026-12-06 | Phase F: members panel shows a worker's worktree branch; add-member gets a worktree switch |
| 2026-12-06 | Phase G: the HTTP/WebSocket door the app talks to exists; a WebSocket client got live `board.event`s in the e2e |
| 2026-12-06 | Phase H: members can be Claude Code (`driver`); the new-board and add-member forms get a driver choice |
