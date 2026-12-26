/**
 * The `daemon` command-line client (SPEC section 11). Arguments are parsed by hand. The client talks to
 * the daemon over its Unix socket and never starts one, except that `daemon daemon run` is the daemon
 * and that `daemon backup` talks to none: it reads the database file.
 * Its entry is `main.ts`, which reads the build's id before it loads this module (`runCli`).
 */
import { resolve } from "node:path";
import { REEXEC, execInPlace, runDaemon } from "../daemon/main.js";
import { statePaths } from "../paths.js";
import { parseThreadId, type ThreadId } from "../proto/ids.js";
import { CLI_MAIN, createThread, daemonRestart, daemonStatus, daemonStop, daemonUpgrade, describeError, threadShow, UPGRADE_WAIT_S, type Output } from "./commands.js";
import { monitor } from "./monitor.js";
import { parseBoardId, RECIPES, type BoardId, type Recipe } from "../proto/board.js";
import { SEARCH_LIMIT_MAX, SEARCH_TEXT_MAX } from "../proto/rpc.js";
import { boardArchive, boardBranches, boardBudget, boardCheck, boardMerge, boardRecipe, boardChanges, boardCost, boardDiff, boardExport, boardList, boardNew, boardPin, boardPost, boardSearch, boardShow, boardsRecap, boardThread, boardUsage, boardWait, followLog, laterCancel, laterList, memberAdd, memberRetire, memberTool, parseDuration, parseLocalTime, postLater, type ThreadCommand } from "./board.js";
import { claudeSetup, claudeStatusLine, installClaude, removeClaude, SETUP_TARGET, SetupError } from "./setup.js";
import { installService, removeService, serviceStatusLine } from "./service.js";
import { connectDaemon } from "./connect.js";
import { jobList, jobRead, jobStop } from "./jobs.js";
import { notifyTest } from "./notify.js";
import { attentionClear, attentionList } from "./attention.js";
import { BACKUP_KEEP, backup, backupList, backupVerify } from "./backup.js";
import { doctor, realFacts } from "./doctor.js";
import { COMPLETE_LIMIT_MS, bashCompletion, completeBoards } from "./completion.js";

const USAGE = `usage:
  daemon daemon run
  daemon daemon status [--json]
  daemon daemon stop [--force]
  daemon daemon restart [--force]     (stops the daemon and starts a new one; refused while a member or a thread's run is active, unless --force)
  daemon daemon upgrade [--now] [--wait <s>] [--always]     (starts the daemon again in place, same pid; waits here up to --wait seconds, default 1800, for members' runs to end; --now cuts them; --always: even on this CLI's build)
  daemon new [--cwd <dir>] [--model <id>] [--follow [--json]] [--] "<prompt>"
  daemon monitor <id> [--after <seq>] [--json]
  daemon thread <id> show [--json]

boards (a lead and workers that talk through posts):
  daemon board new [--cwd <dir>] [--model <id>] [--driver daemon|claude] [--title <t>] [--recipe <name>] [--no-lead] [--] ["<first message>"]
  daemon board list [--all] [--json]
  daemon board archive <board>     (stops its agents and hides it; nothing is deleted)
  daemon board restore <board>
  daemon board show <board> [--posts <n>] [--json]
  daemon board watch <board> [--after <seq>] [--json] [--no-follow]
  daemon board wait <board> [--timeout <seconds>]
  daemon board cost <board> [--json]     (tokens, cost and time of every run)
  daemon board usage [--days <n>] [--json]     (tokens, cost and prompt-cache use over every board, by driver, model, board and day; --days 1: today only)
  daemon board export <board> [--out <file> [--force]]     (the whole board as one Markdown document; --out writes it to a file, mode 0600, and replaces one only with --force)
  daemon board branches <board> [--json]     (its members' worktrees and branches: merged or not, size, and the merge command)
  daemon board changes <board> <handle> [--json]     (the commits and files of that member's branch and worktree that are not merged)
  daemon board diff <board> <handle> <path> [--json]     (what changed in one of those files, as a unified diff)
  daemon board budget <board> [<usd>|none]     (shows it, or sets it: once the board's runs have cost that much, no new run starts)
  daemon board merge <board> <handle>     (merges that member's branch into the branch the main checkout is on, as git merge does; a merge that conflicts is undone and reported)
  daemon board recipe <board> [candidates|none]     (shows it, or sets it; candidates: several workers try the task, one command checks every branch, a branch that passes is merged)
  daemon board check <board> [--timeout <seconds>] [--] <command>     (runs the command in every member's worktree, two at a time, waits, and says which branches passed: exit 0)
  daemon board pin <board> <seq>     (into the board's dossier, which every member is given)
  daemon board unpin <board> <seq>
  daemon board thread new <board> <slug> [--title <t>] [--participants <h,h|all>]     (default: all)
  daemon board thread rename <board> <thread> [--title <t>]     (no --title: clears it)
  daemon board thread archive <board> <thread> [--unarchive]
  daemon attention [--json]     (what waits for you on every board: posts that woke you and have no answer of yours, members on hold)
  daemon attention clear [<board>]     (you have seen them: they are listed no more)
  daemon post <board> [--thread <slug>] [--wake <h,h|none>] [--pin] [--supersedes <seq>] [--in <duration> | --at <time>] [--every <duration>] [--] "<text>"     (posted for you later: --in 90m, --at 09:00 or --at "2026-12-26 09:00" (local time), and with --every 1d again at every interval; --every alone: first one interval from now; a later post takes neither --pin nor --supersedes)
  daemon search [--board <board>] [--author <handle>] [--since <days>] [--limit <n>] [--all] [--json] [--] "<text>"     (the posts that contain the text, on every board, newest first; --since 1: today's; --limit: default 20, at most 200; --all: archived boards too)
  daemon later [<board>] [--json]     (the open later posts, soonest first)
  daemon later cancel <board> <n>
  daemon member add <board> <handle> [--model <id>] [--driver daemon|claude] [--lead] [--owner <handle>] [--worktree [--repo <dir>]] [--desktop]
  daemon member-tool <tool> ['<json>'|-]     (inside a member's run: one board tool, as that member)
  daemon member retire <board> <handle>
  daemon trace <board> <handle> [--after <seq>] [--json] [--follow]
  daemon recap [--hours <n>] [--board <board>] [--json]     (what each board did in the last n hours, default 12, and its state now; read from the logs)

jobs (every command a member runs is a job of its board):
  daemon job list <board> [--all] [--json]     (the running ones; --all: the ended ones too)
  daemon job read <board> <job> [--lines <n>]     (the end of its log)
  daemon job stop <board> <job> [--reason <text>]

backups (a copy of the state database, with every post and trace in plain text; it talks to no daemon):
  daemon backup [--out <dir>] [--keep <n>] [--json]     (a consistent copy, also while the daemon runs; default folder: backups in the state folder; keeps the newest n, default ${BACKUP_KEEP})
  daemon backup list [--out <dir>] [--json]     (newest first)
  daemon backup verify <file>     (its integrity check and what it holds; exit 1 when it is not sound)

set up for this user:
  daemon setup     (says what is installed)
  daemon setup claude [--remove]     (the plugin that puts your own Claude Code sessions on boards)
  daemon setup service [--remove]     (a systemd user service: the daemon starts when you log in)
  daemon notify test     (runs \`[notify] command\` once with a made-up notice, and shows what it prints and how it ends)
  daemon doctor [--json]     (checks this install, one line a check, and says how to fix what is wrong; changes nothing)
  daemon completion bash     (prints the tab completion script for bash; the README says where to put it)`;

/** Set by the commands that stay attached: when their reader goes away (`| head`) they stop quietly. */
let exitOnClosedStdout = false;

/** A command line the parser rejects. Exit code 2. */
class UsageError extends Error {}

type Parsed =
  | { kind: "daemon-run" }
  | { kind: "daemon-status"; json: boolean }
  | { kind: "daemon-stop"; force: boolean }
  | { kind: "daemon-restart"; force: boolean }
  | { kind: "daemon-upgrade"; now: boolean; waitS: number; always: boolean }
  | { kind: "new"; cwd: string; model: string | undefined; follow: boolean; json: boolean; prompt: string }
  | { kind: "monitor"; id: ThreadId; after: number; json: boolean }
  | { kind: "thread-show"; id: ThreadId; json: boolean }
  | { kind: "board-new"; cwd: string; model?: string; title?: string; lead: boolean; text?: string; driver?: "daemon" | "claude"; recipe?: Recipe }
  | { kind: "board-merge"; board: BoardId; handle: string }
  | { kind: "board-recipe"; board: BoardId; recipe?: Recipe | null }
  | { kind: "board-check"; board: BoardId; command: string; timeoutS?: number }
  | { kind: "member-tool"; name: string; args: string }
  | { kind: "board-list"; json: boolean; all: boolean }
  | { kind: "board-archive"; board: BoardId; restore: boolean }
  | { kind: "board-cost"; board: BoardId; json: boolean }
  | { kind: "board-usage"; days?: number; json: boolean }
  | { kind: "board-export"; board: BoardId; out?: string; force: boolean }
  | { kind: "board-branches"; board: BoardId; json: boolean }
  | { kind: "board-changes"; board: BoardId; handle: string; json: boolean }
  | { kind: "board-diff"; board: BoardId; handle: string; path: string; json: boolean }
  | { kind: "board-budget"; board: BoardId; usdMicros?: number | null }
  | { kind: "board-show"; board: BoardId; posts: number; json: boolean }
  | { kind: "board-watch"; board: BoardId; after: number; json: boolean; follow: boolean }
  | { kind: "board-wait"; board: BoardId; timeoutMs: number }
  | { kind: "board-pin"; board: BoardId; seq: number; pinned: boolean }
  | ({ kind: "board-thread"; board: BoardId } & ThreadCommand)
  | { kind: "post"; board: BoardId; thread: string; wake?: string[]; text: string; pinned?: boolean; supersedes?: number }
  | { kind: "search"; text: string; board?: BoardId; author?: string; sinceDays?: number; limit: number; all: boolean; json: boolean }
  | { kind: "post-later"; board: BoardId; thread: string; wake?: string[]; text: string; dueMs: number; everyMs: number | null }
  | { kind: "later-list"; board?: BoardId; json: boolean }
  | { kind: "later-cancel"; board: BoardId; later: number }
  | { kind: "member-add"; board: BoardId; handle: string; lead: boolean; model?: string; owner?: string; worktree: boolean; repo?: string; driver?: "daemon" | "claude"; desktop?: boolean }
  | { kind: "member-retire"; board: BoardId; handle: string }
  | { kind: "trace"; board: BoardId; handle: string; after: number; json: boolean; follow: boolean }
  | { kind: "recap"; hours: number; board?: BoardId; json: boolean }
  | { kind: "setup"; target: typeof SETUP_TARGET | "service" | null; remove: boolean }
  | { kind: "notify-test" }
  | { kind: "attention"; json: boolean }
  | { kind: "attention-clear"; board?: BoardId }
  | { kind: "doctor"; json: boolean }
  | { kind: "job-list"; board: BoardId; all: boolean; json: boolean }
  | { kind: "job-read"; board: BoardId; job: number; lines?: number }
  | { kind: "job-stop"; board: BoardId; job: number; reason?: string }
  | { kind: "backup"; dir?: string; keep: number; json: boolean }
  | { kind: "backup-list"; dir?: string; json: boolean }
  | { kind: "backup-verify"; file: string }
  | { kind: "completion" }
  | { kind: "complete"; what: string };

type FlagKind = "bool" | "value";

/**
 * Splits `args` into flags (per `kinds`) and positionals. `--` ends the flags, so what follows is
 * positional even when it starts with "-". A value flag takes the next argument, or the part after
 * `=`; a missing value is a usage error.
 */
function scanArgs(
  args: readonly string[],
  kinds: ReadonlyMap<string, FlagKind>,
): { flags: Map<string, string | true>; positionals: string[] } {
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];
  let flagsOver = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (flagsOver || !arg.startsWith("-") || arg === "-") {
      positionals.push(arg);
      continue;
    }
    if (arg === "--") {
      flagsOver = true;
      continue;
    }
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    const kind = kinds.get(name);
    if (kind === undefined) throw new UsageError(`unknown flag ${name}`);
    if (kind === "bool") {
      if (eq > 0) throw new UsageError(`${name} takes no value`);
      flags.set(name, true);
      continue;
    }
    let value: string;
    if (eq > 0) {
      value = arg.slice(eq + 1);
    } else {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("-")) throw new UsageError(`${name} needs a value`);
      value = next;
      i++;
    }
    if (value === "") throw new UsageError(`${name} needs a value`);
    flags.set(name, value);
  }
  return { flags, positionals };
}

function stringFlag(flags: ReadonlyMap<string, string | true>, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
}

function expectNoArgs(positionals: readonly string[]): void {
  const extra = positionals[0];
  if (extra !== undefined) throw new UsageError(`unexpected argument ${extra}`);
}

function parseDaemon(rest: readonly string[]): Parsed {
  const [sub, ...tail] = rest;
  switch (sub) {
    case "run": {
      expectNoArgs(scanArgs(tail, new Map()).positionals);
      return { kind: "daemon-run" };
    }
    case "status": {
      const { flags, positionals } = scanArgs(tail, new Map([["--json", "bool"]]));
      expectNoArgs(positionals);
      return { kind: "daemon-status", json: flags.has("--json") };
    }
    case "stop": {
      const { flags, positionals } = scanArgs(tail, new Map([["--force", "bool"]]));
      expectNoArgs(positionals);
      return { kind: "daemon-stop", force: flags.has("--force") };
    }
    case "restart": {
      const { flags, positionals } = scanArgs(tail, new Map([["--force", "bool"]]));
      expectNoArgs(positionals);
      return { kind: "daemon-restart", force: flags.has("--force") };
    }
    case "upgrade": {
      const { flags, positionals } = scanArgs(
        tail,
        new Map<string, FlagKind>([
          ["--now", "bool"],
          ["--wait", "value"],
          ["--always", "bool"],
        ]),
      );
      expectNoArgs(positionals);
      return { kind: "daemon-upgrade", now: flags.has("--now"), waitS: countFlag(flags, "--wait", UPGRADE_WAIT_S), always: flags.has("--always") };
    }
    case undefined:
      throw new UsageError("daemon needs a command: run, status, stop, restart or upgrade");
    default:
      throw new UsageError(`unknown daemon command ${sub}`);
  }
}

function parseNew(rest: readonly string[]): Parsed {
  const { flags, positionals } = scanArgs(
    rest,
    new Map<string, FlagKind>([
      ["--cwd", "value"],
      ["--model", "value"],
      ["--follow", "bool"],
      ["--json", "bool"],
    ]),
  );
  const prompt = positionals[0];
  if (positionals.length !== 1 || prompt === undefined) {
    throw new UsageError("new needs exactly one prompt (put it after -- if it starts with -)");
  }
  if (prompt.trim() === "") throw new UsageError("the prompt is empty");
  if (flags.has("--json") && !flags.has("--follow")) throw new UsageError("new takes --json only with --follow");
  return {
    kind: "new",
    cwd: resolve(stringFlag(flags, "--cwd") ?? process.cwd()),
    model: stringFlag(flags, "--model"),
    follow: flags.has("--follow"),
    json: flags.has("--json"),
    prompt,
  };
}

function parseMonitor(rest: readonly string[]): Parsed {
  const { flags, positionals } = scanArgs(
    rest,
    new Map<string, FlagKind>([
      ["--after", "value"],
      ["--json", "bool"],
    ]),
  );
  const idText = positionals[0];
  if (idText === undefined) throw new UsageError("monitor needs a thread id");
  if (positionals.length > 1) throw new UsageError(`unexpected argument ${positionals[1] ?? ""}`);
  const id = parseThreadId(idText);
  if (id === null) throw new UsageError(`not a thread id: ${idText}`);
  const afterText = stringFlag(flags, "--after");
  let after = 0;
  if (afterText !== undefined) {
    after = /^\d+$/.test(afterText) ? Number(afterText) : Number.NaN;
    if (!Number.isSafeInteger(after)) throw new UsageError(`--after must be a non-negative integer, not ${afterText}`);
  }
  return { kind: "monitor", id, after, json: flags.has("--json") };
}

function parseThread(rest: readonly string[]): Parsed {
  // The flags are read first, as every other command reads them. Completion offers --json from
  // `daemon thread` on, so `daemon thread --json t1 show` must be taken.
  const { flags, positionals } = scanArgs(rest, new Map([["--json", "bool"]]));
  const [idText, verb, ...more] = positionals;
  if (idText === undefined) throw new UsageError("thread needs an id, then show");
  const id = parseThreadId(idText);
  if (id === null) throw new UsageError(`not a thread id: ${idText}`);
  if (verb !== "show") throw new UsageError(`thread ${idText} needs the command show`);
  expectNoArgs(more);
  return { kind: "thread-show", id, json: flags.has("--json") };
}

function boardArg(text: string | undefined, what: string): BoardId {
  if (text === undefined) throw new UsageError(`${what} needs a board id, such as b1`);
  const id = parseBoardId(text);
  if (id === null) throw new UsageError(`not a board id: ${text}`);
  return id;
}

/** A post's seq: a whole number above 0. */
function seqArg(text: string | undefined, what: string): number {
  if (text === undefined) throw new UsageError(`${what} needs a post's seq, such as 7`);
  const n = /^#?\d+$/.test(text) ? Number(text.replace(/^#/, "")) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 1) throw new UsageError(`not a post's seq: ${text}`);
  return n;
}

function countFlag(flags: ReadonlyMap<string, string | true>, name: string, fallback: number): number {
  const text = stringFlag(flags, name);
  if (text === undefined) return fallback;
  const n = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isSafeInteger(n)) throw new UsageError(`${name} must be a non-negative integer, not ${text}`);
  return n;
}

/** A recipe's name; null for "none"; undefined when none was given. */
function recipeArg(text: string | undefined): Recipe | null | undefined {
  if (text === undefined) return undefined;
  if (text === "none") return null;
  if ((RECIPES as readonly string[]).includes(text)) return text as Recipe;
  throw new UsageError(`not a recipe: ${text}; there is ${RECIPES.join(", ")}, and none`);
}

function parseBoard(rest: readonly string[]): Parsed {
  const [sub, ...tail] = rest;
  switch (sub) {
    case "new": {
      const { flags, positionals } = scanArgs(
        tail,
        new Map<string, FlagKind>([
          ["--cwd", "value"],
          ["--model", "value"],
          ["--title", "value"],
          ["--no-lead", "bool"],
          ["--driver", "value"],
          ["--recipe", "value"],
        ]),
      );
      const named = stringFlag(flags, "--recipe");
      if (named !== undefined && !(RECIPES as readonly string[]).includes(named)) throw new UsageError(`--recipe is ${RECIPES.join(" or ")}, not ${named}`);
      const recipe = named as Recipe | undefined;
      if (positionals.length > 1) throw new UsageError("board new takes at most one first message");
      const text = positionals[0];
      const lead = !flags.has("--no-lead");
      if (!lead && text !== undefined) throw new UsageError("a first message needs a lead; drop --no-lead");
      const model = stringFlag(flags, "--model");
      const title = stringFlag(flags, "--title");
      const driver = driverFlag(stringFlag(flags, "--driver"));
      return {
        kind: "board-new",
        cwd: resolve(stringFlag(flags, "--cwd") ?? process.cwd()),
        lead,
        ...(driver !== undefined ? { driver } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(text !== undefined ? { text } : {}),
        ...(recipe !== undefined ? { recipe } : {}),
      };
    }
    case "merge": {
      const { positionals } = scanArgs(tail, new Map());
      const board = boardArg(positionals[0], "board merge");
      const handle = positionals[1];
      if (handle === undefined) throw new UsageError("board merge needs a member's handle: daemon board merge <board> <handle>");
      expectNoArgs(positionals.slice(2));
      return { kind: "board-merge", board, handle: handle.replace(/^@/, "") };
    }
    case "recipe": {
      const { positionals } = scanArgs(tail, new Map());
      const board = boardArg(positionals[0], "board recipe");
      expectNoArgs(positionals.slice(2));
      const recipe = recipeArg(positionals[1]);
      return { kind: "board-recipe", board, ...(recipe !== undefined ? { recipe } : {}) };
    }
    case "check": {
      // The words after the board are the command. After `--` its own flags are words too:
      // `board check b1 -- npm test -- --run`.
      const { flags, positionals } = scanArgs(tail, new Map<string, FlagKind>([["--timeout", "value"]]));
      const board = boardArg(positionals[0], "board check");
      const command = positionals.slice(1).join(" ");
      if (command.trim() === "") throw new UsageError('board check needs a command, such as: daemon board check b1 -- npm test');
      const timeoutS = flags.has("--timeout") ? countFlag(flags, "--timeout", 0) : undefined;
      if (timeoutS !== undefined && timeoutS < 1) throw new UsageError("--timeout must be at least 1 second");
      return { kind: "board-check", board, command, ...(timeoutS !== undefined ? { timeoutS } : {}) };
    }
    case "list": {
      const { flags, positionals } = scanArgs(
        tail,
        new Map<string, FlagKind>([
          ["--json", "bool"],
          ["--all", "bool"],
        ]),
      );
      expectNoArgs(positionals);
      return { kind: "board-list", json: flags.has("--json"), all: flags.has("--all") };
    }
    case "archive":
    case "restore": {
      const { positionals } = scanArgs(tail, new Map());
      const board = boardArg(positionals[0], `board ${sub}`);
      expectNoArgs(positionals.slice(1));
      return { kind: "board-archive", board, restore: sub === "restore" };
    }
    case "show": {
      const { flags, positionals } = scanArgs(
        tail,
        new Map<string, FlagKind>([
          ["--json", "bool"],
          ["--posts", "value"],
        ]),
      );
      const board = boardArg(positionals[0], "board show");
      expectNoArgs(positionals.slice(1));
      return { kind: "board-show", board, posts: Math.min(countFlag(flags, "--posts", 20), 500), json: flags.has("--json") };
    }
    case "watch": {
      const { flags, positionals } = scanArgs(
        tail,
        new Map<string, FlagKind>([
          ["--after", "value"],
          ["--json", "bool"],
          ["--no-follow", "bool"],
        ]),
      );
      const board = boardArg(positionals[0], "board watch");
      expectNoArgs(positionals.slice(1));
      return {
        kind: "board-watch",
        board,
        after: countFlag(flags, "--after", 0),
        json: flags.has("--json"),
        follow: !flags.has("--no-follow"),
      };
    }
    case "wait": {
      const { flags, positionals } = scanArgs(tail, new Map<string, FlagKind>([["--timeout", "value"]]));
      const board = boardArg(positionals[0], "board wait");
      expectNoArgs(positionals.slice(1));
      return { kind: "board-wait", board, timeoutMs: countFlag(flags, "--timeout", 600) * 1000 };
    }
    case "cost": {
      const { flags, positionals } = scanArgs(tail, new Map<string, FlagKind>([["--json", "bool"]]));
      const board = boardArg(positionals[0], "board cost");
      expectNoArgs(positionals.slice(1));
      return { kind: "board-cost", board, json: flags.has("--json") };
    }
    case "usage": {
      const { flags, positionals } = scanArgs(
        tail,
        new Map<string, FlagKind>([
          ["--json", "bool"],
          ["--days", "value"],
        ]),
      );
      expectNoArgs(positionals);
      const days = flags.has("--days") ? countFlag(flags, "--days", 0) : undefined;
      if (days === 0) throw new UsageError("--days must be 1 or more");
      return { kind: "board-usage", json: flags.has("--json"), ...(days !== undefined ? { days } : {}) };
    }
    case "export": {
      const { flags, positionals } = scanArgs(
        tail,
        new Map<string, FlagKind>([
          ["--out", "value"],
          ["--force", "bool"],
        ]),
      );
      const board = boardArg(positionals[0], "board export");
      expectNoArgs(positionals.slice(1));
      const out = stringFlag(flags, "--out");
      if (flags.has("--force") && out === undefined) throw new UsageError("--force goes with --out");
      return { kind: "board-export", board, force: flags.has("--force"), ...(out !== undefined ? { out: resolve(out) } : {}) };
    }
    case "branches": {
      const { flags, positionals } = scanArgs(tail, new Map<string, FlagKind>([["--json", "bool"]]));
      const board = boardArg(positionals[0], "board branches");
      expectNoArgs(positionals.slice(1));
      return { kind: "board-branches", board, json: flags.has("--json") };
    }
    case "changes": {
      const { flags, positionals } = scanArgs(tail, new Map<string, FlagKind>([["--json", "bool"]]));
      const board = boardArg(positionals[0], "board changes");
      const handle = positionals[1];
      if (handle === undefined) throw new UsageError("board changes needs a handle");
      expectNoArgs(positionals.slice(2));
      return { kind: "board-changes", board, handle, json: flags.has("--json") };
    }
    case "diff": {
      const { flags, positionals } = scanArgs(tail, new Map<string, FlagKind>([["--json", "bool"]]));
      const board = boardArg(positionals[0], "board diff");
      const [, handle, path] = positionals;
      if (handle === undefined) throw new UsageError("board diff needs a handle");
      if (path === undefined) throw new UsageError("board diff needs a file's path, as board changes lists it");
      expectNoArgs(positionals.slice(3));
      return { kind: "board-diff", board, handle, path, json: flags.has("--json") };
    }
    case "budget": {
      const { positionals } = scanArgs(tail, new Map());
      const board = boardArg(positionals[0], "board budget");
      expectNoArgs(positionals.slice(2));
      const text = positionals[1];
      if (text === undefined) return { kind: "board-budget", board };
      if (text === "none") return { kind: "board-budget", board, usdMicros: null };
      const usdMicros = /^\$?\d+(\.\d+)?$/.test(text) ? Math.round(Number(text.replace("$", "")) * 1_000_000) : Number.NaN;
      if (!Number.isSafeInteger(usdMicros) || usdMicros < 1) throw new UsageError(`not a budget: ${text}; give an amount in dollars above 0, such as 20, or none`);
      return { kind: "board-budget", board, usdMicros };
    }
    case "pin":
    case "unpin": {
      const { positionals } = scanArgs(tail, new Map());
      const board = boardArg(positionals[0], `board ${sub}`);
      const seq = seqArg(positionals[1], `board ${sub}`);
      expectNoArgs(positionals.slice(2));
      return { kind: "board-pin", board, seq, pinned: sub === "pin" };
    }
    case "thread":
      return parseBoardThread(tail);
    case undefined:
      throw new UsageError("board needs a command: new, list, show, watch, wait, cost, export, branches, changes, diff, budget, merge, recipe, check, pin, unpin or thread");
    default:
      throw new UsageError(`unknown board command ${sub}`);
  }
}

/** `board thread new|rename|archive`: what the human asks of the `thread` tool. */
function parseBoardThread(rest: readonly string[]): Parsed {
  const [action, ...tail] = rest;
  switch (action) {
    case "new": {
      const { flags, positionals } = scanArgs(
        tail,
        new Map<string, FlagKind>([
          ["--title", "value"],
          ["--participants", "value"],
        ]),
      );
      const board = boardArg(positionals[0], "board thread new");
      const slug = positionals[1];
      if (slug === undefined) throw new UsageError("board thread new needs the thread's slug, such as auth");
      expectNoArgs(positionals.slice(2));
      const given = stringFlag(flags, "--participants");
      // Left out: everyone, as the board's own threads.
      const participants =
        given === undefined || given === "all"
          ? ("all" as const)
          : given
              .split(",")
              .map((h) => h.trim())
              .filter((h) => h !== "");
      const title = stringFlag(flags, "--title");
      return { kind: "board-thread", board, action: "new", slug, participants, ...(title !== undefined ? { title } : {}) };
    }
    case "rename": {
      const { flags, positionals } = scanArgs(tail, new Map<string, FlagKind>([["--title", "value"]]));
      const board = boardArg(positionals[0], "board thread rename");
      const thread = positionals[1];
      if (thread === undefined) throw new UsageError("board thread rename needs the thread, such as auth or t3");
      expectNoArgs(positionals.slice(2));
      const title = stringFlag(flags, "--title");
      return { kind: "board-thread", board, action: "rename", thread, ...(title !== undefined ? { title } : {}) };
    }
    case "archive": {
      const { flags, positionals } = scanArgs(tail, new Map<string, FlagKind>([["--unarchive", "bool"]]));
      const board = boardArg(positionals[0], "board thread archive");
      const thread = positionals[1];
      if (thread === undefined) throw new UsageError("board thread archive needs the thread, such as auth or t3");
      expectNoArgs(positionals.slice(2));
      return { kind: "board-thread", board, action: "archive", thread, archived: !flags.has("--unarchive") };
    }
    case undefined:
      throw new UsageError("board thread needs an action: new, rename or archive");
    default:
      throw new UsageError(`unknown board thread action ${action}`);
  }
}

function parsePost(rest: readonly string[]): Parsed {
  const { flags, positionals } = scanArgs(
    rest,
    new Map<string, FlagKind>([
      ["--thread", "value"],
      ["--wake", "value"],
      ["--pin", "bool"],
      ["--supersedes", "value"],
      ["--in", "value"],
      ["--at", "value"],
      ["--every", "value"],
    ]),
  );
  const board = boardArg(positionals[0], "post");
  const text = positionals[1];
  if (positionals.length !== 2 || text === undefined || text.trim() === "") {
    throw new UsageError("post needs a board and exactly one message (put it after -- if it starts with -)");
  }
  const wakeText = stringFlag(flags, "--wake");
  const wake =
    wakeText === undefined
      ? undefined
      : wakeText === "none"
        ? []
        : wakeText
            .split(",")
            .map((h) => h.trim())
            .filter((h) => h !== "");
  const later = laterFlags(flags);
  if (later !== null) {
    // A pin and a supersede name facts of now: the dossier and the post replaced, as they are today.
    for (const name of ["--pin", "--supersedes"]) {
      if (flags.has(name)) throw new UsageError(`${name} cannot be combined with --in, --at or --every: it names a fact of now`);
    }
    return { kind: "post-later", board, thread: stringFlag(flags, "--thread") ?? "main", text, ...(wake !== undefined ? { wake } : {}), ...later };
  }
  const supersedes = flags.has("--supersedes") ? seqArg(stringFlag(flags, "--supersedes"), "--supersedes") : undefined;
  return {
    kind: "post",
    board,
    thread: stringFlag(flags, "--thread") ?? "main",
    text,
    ...(wake !== undefined ? { wake } : {}),
    ...(flags.has("--pin") ? { pinned: true } : {}),
    ...(supersedes !== undefined ? { supersedes } : {}),
  };
}

function parseSearch(rest: readonly string[]): Parsed {
  const { flags, positionals } = scanArgs(
    rest,
    new Map<string, FlagKind>([
      ["--board", "value"],
      ["--author", "value"],
      ["--since", "value"],
      ["--limit", "value"],
      ["--all", "bool"],
      ["--json", "bool"],
    ]),
  );
  const text = positionals[0];
  if (positionals.length !== 1 || text === undefined) {
    throw new UsageError("search needs exactly one text to look for (put it after -- if it starts with -)");
  }
  if (text.trim() === "") throw new UsageError("the text to search for is empty");
  if (text.length > SEARCH_TEXT_MAX) throw new UsageError(`the text to search for is longer than ${SEARCH_TEXT_MAX} characters`);
  const board = flags.has("--board") ? boardArg(stringFlag(flags, "--board"), "--board") : undefined;
  const author = stringFlag(flags, "--author")?.replace(/^@/, "");
  if (author === "") throw new UsageError("--author needs a handle, such as lead or human");
  const sinceDays = flags.has("--since") ? countFlag(flags, "--since", 0) : undefined;
  if (sinceDays === 0) throw new UsageError("--since must be 1 or more: 1 is today, 2 is since yesterday");
  const limit = countFlag(flags, "--limit", 20);
  if (limit === 0) throw new UsageError("--limit must be 1 or more");
  return {
    kind: "search",
    text,
    limit: Math.min(limit, SEARCH_LIMIT_MAX),
    all: flags.has("--all"),
    json: flags.has("--json"),
    ...(board !== undefined ? { board } : {}),
    ...(author !== undefined ? { author } : {}),
    ...(sinceDays !== undefined ? { sinceDays } : {}),
  };
}

/** The latest time a date can hold, in ms since the epoch. */
const LAST_MS = 8_640_000_000_000_000;

/**
 * `--in`, `--at` and `--every` of `daemon post`: when the post is first made (ms since the epoch,
 * counted from this command's own clock) and its interval. `--every` alone: first one interval from
 * now. Null when none of the three is given.
 */
function laterFlags(flags: ReadonlyMap<string, string | true>): { dueMs: number; everyMs: number | null } | null {
  const inText = stringFlag(flags, "--in");
  const atText = stringFlag(flags, "--at");
  const everyText = stringFlag(flags, "--every");
  if (inText === undefined && atText === undefined && everyText === undefined) return null;
  if (inText !== undefined && atText !== undefined) throw new UsageError("--in and --at do not go together: give one time for the first post");
  const duration = (name: string, value: string): number => {
    const ms = parseDuration(value);
    if (ms === null) throw new UsageError(`${name} is not a duration: ${value}; give a whole number above 0 with a unit, s, m, h or d, such as 90m`);
    return ms;
  };
  const everyMs = everyText === undefined ? null : duration("--every", everyText);
  if (everyMs !== null && everyMs < 60_000) throw new UsageError(`--every must be at least 1m, not ${everyText ?? ""}`);
  const now = Date.now();
  if (atText !== undefined) {
    const dueMs = parseLocalTime(atText, now);
    if (dueMs === null) throw new UsageError(`--at is not a time: ${atText}; give HH:MM, or YYYY-MM-DD HH:MM (local time)`);
    if (dueMs < now) throw new UsageError(`--at ${atText} is in the past`);
    return { dueMs, everyMs };
  }
  const first = inText !== undefined ? { name: "--in", value: inText, ms: duration("--in", inText) } : { name: "--every", value: everyText ?? "", ms: everyMs ?? 0 };
  if (now + first.ms > LAST_MS) throw new UsageError(`${first.name} ${first.value} is too far ahead`);
  return { dueMs: now + first.ms, everyMs };
}

/** `later [<board>] [--json]` and `later cancel <board> <n>`. */
function parseLater(rest: readonly string[]): Parsed {
  if (rest[0] === "cancel") {
    const { positionals } = scanArgs(rest.slice(1), new Map());
    const board = boardArg(positionals[0], "later cancel");
    const text = positionals[1];
    if (text === undefined) throw new UsageError("later cancel needs a later post's number, such as 3");
    const later = /^\d+$/.test(text) ? Number(text) : Number.NaN;
    if (!Number.isSafeInteger(later) || later < 1) throw new UsageError(`not a later post's number: ${text}`);
    expectNoArgs(positionals.slice(2));
    return { kind: "later-cancel", board, later };
  }
  const { flags, positionals } = scanArgs(rest, new Map<string, FlagKind>([["--json", "bool"]]));
  const board = positionals[0] === undefined ? undefined : boardArg(positionals[0], "later");
  expectNoArgs(positionals.slice(1));
  return { kind: "later-list", json: flags.has("--json"), ...(board !== undefined ? { board } : {}) };
}

function driverFlag(value: string | undefined): "daemon" | "claude" | undefined {
  if (value === undefined) return undefined;
  if (value !== "daemon" && value !== "claude") throw new UsageError(`--driver is daemon or claude, not ${value}`);
  return value;
}

function parseMember(rest: readonly string[]): Parsed {
  const [sub, ...tail] = rest;
  if (sub === "add") {
    const { flags, positionals } = scanArgs(
      tail,
      new Map<string, FlagKind>([
        ["--model", "value"],
        ["--lead", "bool"],
        ["--owner", "value"],
        ["--worktree", "bool"],
        ["--repo", "value"],
        ["--driver", "value"],
        ["--desktop", "bool"],
      ]),
    );
    const board = boardArg(positionals[0], "member add");
    const handle = positionals[1];
    if (handle === undefined) throw new UsageError("member add needs a handle");
    expectNoArgs(positionals.slice(2));
    const model = stringFlag(flags, "--model");
    const owner = stringFlag(flags, "--owner");
    const repo = stringFlag(flags, "--repo");
    if (repo !== undefined && !flags.has("--worktree")) throw new UsageError("--repo goes with --worktree");
    const driver = driverFlag(stringFlag(flags, "--driver"));
    return {
      kind: "member-add",
      ...(driver !== undefined ? { driver } : {}),
      board,
      handle,
      lead: flags.has("--lead"),
      worktree: flags.has("--worktree"),
      ...(flags.has("--desktop") ? { desktop: true } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(owner !== undefined ? { owner } : {}),
      ...(repo !== undefined ? { repo } : {}),
    };
  }
  if (sub === "retire") {
    const { positionals } = scanArgs(tail, new Map());
    const board = boardArg(positionals[0], "member retire");
    const handle = positionals[1];
    if (handle === undefined) throw new UsageError("member retire needs a handle");
    expectNoArgs(positionals.slice(2));
    return { kind: "member-retire", board, handle };
  }
  throw new UsageError(sub === undefined ? "member needs a command: add or retire" : `unknown member command ${sub}`);
}

function parseTrace(rest: readonly string[]): Parsed {
  const { flags, positionals } = scanArgs(
    rest,
    new Map<string, FlagKind>([
      ["--after", "value"],
      ["--json", "bool"],
      ["--follow", "bool"],
    ]),
  );
  const board = boardArg(positionals[0], "trace");
  const handle = positionals[1];
  if (handle === undefined) throw new UsageError("trace needs a board and a member handle");
  expectNoArgs(positionals.slice(2));
  return {
    kind: "trace",
    board,
    handle: handle.replace(/^@/, ""),
    after: countFlag(flags, "--after", 0),
    json: flags.has("--json"),
    follow: flags.has("--follow"),
  };
}

/** `daemon recap` looks this many hours back when `--hours` does not say. */
const RECAP_HOURS = 12;

function parseRecap(rest: readonly string[]): Parsed {
  const { flags, positionals } = scanArgs(
    rest,
    new Map<string, FlagKind>([
      ["--hours", "value"],
      ["--board", "value"],
      ["--json", "bool"],
    ]),
  );
  expectNoArgs(positionals);
  const text = stringFlag(flags, "--hours");
  const hours = text === undefined ? RECAP_HOURS : /^\d+(\.\d+)?$/.test(text) ? Number(text) : Number.NaN;
  // The window is a whole number of milliseconds, at least one.
  const ms = Math.round(hours * 3_600_000);
  if (!Number.isSafeInteger(ms) || ms < 1) throw new UsageError(`--hours must be a number of hours above 0, such as 12 or 0.5, not ${text}`);
  const board = stringFlag(flags, "--board");
  return { kind: "recap", hours, json: flags.has("--json"), ...(board !== undefined ? { board: boardArg(board, "--board") } : {}) };
}

/** A job id: j3 or 3. */
function jobArg(text: string | undefined, what: string): number {
  if (text === undefined) throw new UsageError(`${what} needs a job id, such as j3`);
  const n = /^j?\d+$/.test(text) ? Number(text.replace(/^j/, "")) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 1) throw new UsageError(`not a job id: ${text}`);
  return n;
}

function parseJob(rest: readonly string[]): Parsed {
  const [sub, ...tail] = rest;
  switch (sub) {
    case "list": {
      const { flags, positionals } = scanArgs(tail, new Map<string, FlagKind>([["--all", "bool"], ["--json", "bool"]]));
      const board = boardArg(positionals[0], "job list");
      expectNoArgs(positionals.slice(1));
      return { kind: "job-list", board, all: flags.has("--all"), json: flags.has("--json") };
    }
    case "read": {
      const { flags, positionals } = scanArgs(tail, new Map<string, FlagKind>([["--lines", "value"]]));
      const board = boardArg(positionals[0], "job read");
      const job = jobArg(positionals[1], "job read");
      expectNoArgs(positionals.slice(2));
      const lines = stringFlag(flags, "--lines") === undefined ? undefined : countFlag(flags, "--lines", 0);
      if (lines === 0) throw new UsageError("--lines must be 1 or more");
      return { kind: "job-read", board, job, ...(lines !== undefined ? { lines } : {}) };
    }
    case "stop": {
      const { flags, positionals } = scanArgs(tail, new Map<string, FlagKind>([["--reason", "value"]]));
      const board = boardArg(positionals[0], "job stop");
      const job = jobArg(positionals[1], "job stop");
      expectNoArgs(positionals.slice(2));
      const reason = stringFlag(flags, "--reason");
      return { kind: "job-stop", board, job, ...(reason !== undefined ? { reason } : {}) };
    }
    case undefined:
      throw new UsageError("job needs a command: list, read or stop");
    default:
      throw new UsageError(`unknown job command ${sub}`);
  }
}

function parseAttention(rest: readonly string[]): Parsed {
  if (rest[0] === "clear") {
    const { positionals } = scanArgs(rest.slice(1), new Map<string, FlagKind>());
    expectNoArgs(positionals.slice(1));
    return positionals[0] === undefined ? { kind: "attention-clear" } : { kind: "attention-clear", board: boardArg(positionals[0], "attention clear") };
  }
  const { flags, positionals } = scanArgs(rest, new Map<string, FlagKind>([["--json", "bool"]]));
  if (positionals[0] !== undefined) throw new UsageError(`unknown attention command ${positionals[0]}`);
  return { kind: "attention", json: flags.has("--json") };
}

/** `backup`, `backup list` and `backup verify <file>`. A folder or a file is taken from where the command runs. */
function parseBackup(rest: readonly string[]): Parsed {
  const [sub, ...tail] = rest;
  if (sub === "list") {
    const { flags, positionals } = scanArgs(tail, new Map<string, FlagKind>([["--out", "value"], ["--json", "bool"]]));
    expectNoArgs(positionals);
    const out = stringFlag(flags, "--out");
    return { kind: "backup-list", json: flags.has("--json"), ...(out !== undefined ? { dir: resolve(out) } : {}) };
  }
  if (sub === "verify") {
    const { positionals } = scanArgs(tail, new Map());
    const file = positionals[0];
    if (file === undefined) throw new UsageError("backup verify needs a backup's file");
    expectNoArgs(positionals.slice(1));
    return { kind: "backup-verify", file: resolve(file) };
  }
  if (sub !== undefined && !sub.startsWith("-")) throw new UsageError(`unknown backup command ${sub}`);
  const { flags, positionals } = scanArgs(rest, new Map<string, FlagKind>([["--out", "value"], ["--keep", "value"], ["--json", "bool"]]));
  expectNoArgs(positionals);
  const keepText = stringFlag(flags, "--keep");
  const keep = keepText === undefined ? BACKUP_KEEP : /^\d+$/.test(keepText) ? Number(keepText) : Number.NaN;
  if (!Number.isSafeInteger(keep) || keep < 1) throw new UsageError(`--keep must be a whole number, 1 or more, not ${keepText ?? ""}`);
  const out = stringFlag(flags, "--out");
  return { kind: "backup", keep, json: flags.has("--json"), ...(out !== undefined ? { dir: resolve(out) } : {}) };
}

function parseSetup(rest: readonly string[]): Parsed {
  const { flags, positionals } = scanArgs(rest, new Map([["--remove", "bool"]]));
  const [target, ...more] = positionals;
  expectNoArgs(more);
  if (target !== undefined && target !== SETUP_TARGET && target !== "service") throw new UsageError(`unknown setup target ${target}: the targets are ${SETUP_TARGET} and service`);
  if (target === undefined && flags.has("--remove")) throw new UsageError(`--remove needs a target: daemon setup ${SETUP_TARGET} --remove`);
  return { kind: "setup", target: target ?? null, remove: flags.has("--remove") };
}

function parseNotify(rest: readonly string[]): Parsed {
  const { positionals } = scanArgs(rest, new Map<string, FlagKind>());
  const [sub, ...more] = positionals;
  if (sub === undefined) throw new UsageError("notify needs a command: test");
  if (sub !== "test") throw new UsageError(`unknown notify command ${sub}`);
  expectNoArgs(more);
  return { kind: "notify-test" };
}

function parseCompletion(rest: readonly string[]): Parsed {
  const { positionals } = scanArgs(rest, new Map());
  const [shell, ...more] = positionals;
  if (shell === undefined) throw new UsageError("completion needs a shell: bash");
  if (shell !== "bash") throw new UsageError(`unknown completion shell ${shell}: the only one is bash`);
  expectNoArgs(more);
  return { kind: "completion" };
}

function parse(argv: readonly string[]): Parsed {
  const [command, ...rest] = argv;
  switch (command) {
    case "daemon":
      return parseDaemon(rest);
    case "new":
      return parseNew(rest);
    case "monitor":
      return parseMonitor(rest);
    case "thread":
      return parseThread(rest);
    case "board":
      return parseBoard(rest);
    case "post":
      return parsePost(rest);
    case "search":
      return parseSearch(rest);
    case "later":
      return parseLater(rest);
    case "member":
      return parseMember(rest);
    case "trace":
      return parseTrace(rest);
    case "recap":
      return parseRecap(rest);
    case "setup":
      return parseSetup(rest);
    case "notify":
      return parseNotify(rest);
    case "doctor": {
      const { flags, positionals } = scanArgs(rest, new Map([["--json", "bool"]]));
      expectNoArgs(positionals);
      return { kind: "doctor", json: flags.has("--json") };
    }
    case "job":
      return parseJob(rest);
    case "attention":
      return parseAttention(rest);
    case "backup":
      return parseBackup(rest);
    case "completion":
      return parseCompletion(rest);
    // Hidden: the completion script calls it at Tab. No command line of it is a usage error,
    // since an error would be printed into the line the user is typing.
    case "__complete":
      return { kind: "complete", what: rest[0] ?? "" };
    case "member-tool": {
      const [name, args, ...more] = rest;
      if (name === undefined || name.startsWith("-")) throw new UsageError("member-tool needs a tool name, e.g. member-tool board_read '{}'");
      expectNoArgs(more);
      return { kind: "member-tool", name, args: args ?? "{}" };
    }
    case undefined:
      throw new UsageError("no command given");
    default:
      throw new UsageError(`unknown command ${command}`);
  }
}

/** `daemon daemon run`: the daemon itself. The process ends with the daemon's exit code. */
async function daemonRun(output: Output): Promise<never> {
  let code: number;
  try {
    code = await runDaemon();
  } catch (err) {
    output.err(`daemon daemon run: ${describeError(err)}`);
    process.exit(1);
  }
  // An upgrade: the daemon starts again in this process, from what its files hold now.
  if (code === REEXEC) execInPlace();
  process.exit(code);
}

/** Whether a daemon answers on the socket now. */
async function answers(paths: ReturnType<typeof statePaths>): Promise<boolean> {
  try {
    (await connectDaemon(paths)).client.close();
    return true;
  } catch {
    return false;
  }
}

/** Parses `argv` (without the program name) and runs the command. Resolves with the exit code. */
export async function main(argv: string[], output: Output): Promise<number> {
  const dashDash = argv.indexOf("--");
  const beforeDashDash = dashDash < 0 ? argv : argv.slice(0, dashDash);
  if (beforeDashDash.includes("--help")) {
    output.out(USAGE);
    return 0;
  }

  let parsed: Parsed;
  try {
    parsed = parse(argv);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    output.err(`daemon: ${err.message}`);
    output.err(`run "daemon --help" for usage`);
    return 2;
  }

  const paths = statePaths();
  switch (parsed.kind) {
    case "daemon-run":
      return daemonRun(output);
    case "daemon-status":
      return daemonStatus({ paths, json: parsed.json }, output);
    case "daemon-stop":
      return daemonStop({ paths, force: parsed.force }, output);
    case "daemon-restart":
      return daemonRestart({ paths, force: parsed.force }, output);
    case "daemon-upgrade":
      return daemonUpgrade({ paths, now: parsed.now, waitS: parsed.waitS, always: parsed.always }, output);
    case "new": {
      const created = await createThread(
        { paths, cwd: parsed.cwd, model: parsed.model, prompt: parsed.prompt },
        output,
      );
      if (!parsed.follow || created.id === null) return created.code;
      exitOnClosedStdout = true;
      return monitor(paths, { thread: created.id, after: 0, json: parsed.json }, output);
    }
    case "monitor":
      exitOnClosedStdout = true;
      return monitor(paths, { thread: parsed.id, after: parsed.after, json: parsed.json }, output);
    case "thread-show":
      return threadShow({ paths, id: parsed.id, json: parsed.json }, output);
    case "board-new": {
      const { kind: _k, ...opts } = parsed;
      return boardNew(paths, opts, output);
    }
    case "board-list":
      return boardList(paths, { json: parsed.json, all: parsed.all }, output);
    case "board-archive":
      return boardArchive(paths, { board: parsed.board, restore: parsed.restore }, output);
    case "board-cost":
      return boardCost(paths, { board: parsed.board, json: parsed.json }, output);
    case "board-usage":
      return boardUsage(paths, { json: parsed.json, ...(parsed.days !== undefined ? { days: parsed.days } : {}) }, output);
    case "board-export":
      return boardExport(paths, { board: parsed.board, force: parsed.force, ...(parsed.out !== undefined ? { out: parsed.out } : {}) }, output);
    case "board-branches":
      return boardBranches(paths, { board: parsed.board, json: parsed.json }, output);
    case "board-changes":
      return boardChanges(paths, { board: parsed.board, handle: parsed.handle, json: parsed.json }, output);
    case "board-diff":
      return boardDiff(paths, { board: parsed.board, handle: parsed.handle, path: parsed.path, json: parsed.json }, output);
    case "board-merge":
      return boardMerge(paths, { board: parsed.board, handle: parsed.handle }, output);
    case "board-recipe":
      return boardRecipe(paths, { board: parsed.board, ...(parsed.recipe !== undefined ? { recipe: parsed.recipe } : {}) }, output);
    case "board-check":
      return boardCheck(paths, { board: parsed.board, command: parsed.command, ...(parsed.timeoutS !== undefined ? { timeoutS: parsed.timeoutS } : {}) }, output);
    case "board-budget":
      return boardBudget(paths, { board: parsed.board, ...(parsed.usdMicros !== undefined ? { usdMicros: parsed.usdMicros } : {}) }, output);
    case "board-show":
      return boardShow(paths, { board: parsed.board, posts: parsed.posts, json: parsed.json }, output);
    case "board-watch":
      exitOnClosedStdout = true;
      return followLog(paths, { board: parsed.board, after: parsed.after, json: parsed.json, follow: parsed.follow }, output);
    case "board-wait":
      return boardWait(paths, { board: parsed.board, timeoutMs: parsed.timeoutMs }, output);
    case "board-pin":
      return boardPin(paths, { board: parsed.board, seq: parsed.seq, pinned: parsed.pinned }, output);
    case "board-thread": {
      const { kind: _k, ...opts } = parsed;
      return boardThread(paths, opts, output);
    }
    case "post": {
      const { kind: _k, ...opts } = parsed;
      return boardPost(paths, opts, output);
    }
    case "search": {
      const { kind: _k, ...opts } = parsed;
      return boardSearch(paths, opts, output);
    }
    case "post-later": {
      const { kind: _k, ...opts } = parsed;
      return postLater(paths, opts, output);
    }
    case "later-list":
      return laterList(paths, { json: parsed.json, ...(parsed.board !== undefined ? { board: parsed.board } : {}) }, output);
    case "later-cancel":
      return laterCancel(paths, { board: parsed.board, later: parsed.later }, output);
    case "member-add": {
      const { kind: _k, ...opts } = parsed;
      return memberAdd(paths, opts, output);
    }
    case "member-retire":
      return memberRetire(paths, { board: parsed.board, handle: parsed.handle }, output);
    case "member-tool":
      return memberTool({ name: parsed.name, args: parsed.args }, output);
    case "attention":
      return attentionList(paths, { json: parsed.json }, output);
    case "attention-clear":
      return attentionClear(paths, parsed.board !== undefined ? { board: parsed.board } : {}, output);
    case "recap":
      return boardsRecap(paths, { hours: parsed.hours, json: parsed.json, ...(parsed.board !== undefined ? { board: parsed.board } : {}) }, output);
    case "job-list":
      return jobList(paths, { board: parsed.board, all: parsed.all, json: parsed.json }, output);
    case "job-read":
      return jobRead(paths, { board: parsed.board, job: parsed.job, ...(parsed.lines !== undefined ? { lines: parsed.lines } : {}) }, output);
    case "job-stop":
      return jobStop(paths, { board: parsed.board, job: parsed.job, ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}) }, output);
    case "notify-test":
      return notifyTest(paths, output);
    case "backup":
      return backup(paths, { keep: parsed.keep, json: parsed.json, ...(parsed.dir !== undefined ? { dir: parsed.dir } : {}) }, output);
    case "backup-list":
      return backupList(paths, { json: parsed.json, ...(parsed.dir !== undefined ? { dir: parsed.dir } : {}) }, output);
    case "backup-verify":
      return backupVerify({ file: parsed.file }, output);
    case "completion":
      output.out(bashCompletion());
      return 0;
    case "complete":
      return parsed.what === "boards" || parsed.what === "archived" ? completeBoards(paths, output, COMPLETE_LIMIT_MS, parsed.what) : 0;
    case "setup": {
      const setup = claudeSetup(paths);
      if (parsed.target === null) {
        output.out(claudeStatusLine(setup));
        output.out(serviceStatusLine(paths));
        return 0;
      }
      try {
        if (parsed.target === "service") {
          const lines = parsed.remove
            ? removeService(paths)
            : installService(paths, { node: process.execPath, cli: CLI_MAIN, path: process.env["PATH"] ?? "", running: await answers(paths) });
          for (const line of lines) output.out(line);
          return 0;
        }
        for (const line of parsed.remove ? removeClaude(setup) : installClaude(setup)) output.out(line);
        return 0;
      } catch (err) {
        if (!(err instanceof SetupError)) throw err;
        output.err(`daemon setup ${parsed.target}: ${err.message}`);
        return 1;
      }
    }
    case "doctor":
      return doctor(realFacts(paths), { json: parsed.json }, output);
    case "trace":
      exitOnClosedStdout = true;
      return followLog(
        paths,
        { board: parsed.board, handle: parsed.handle, after: parsed.after, json: parsed.json, follow: parsed.follow },
        output,
      );
  }
}

/**
 * Runs this process's command line, with its exit code set when the command is done. The entry
 * (`main.ts`) calls it, once it has read the build's id, when it is the script Node runs.
 */
export function runCli(): void {
  // A reader that goes away (`daemon ... | head`) is not an error worth a message.
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code !== "EPIPE") process.stderr.write(`daemon: stdout: ${err.message}\n`);
    else if (exitOnClosedStdout) process.exit(0);
  });
  const output: Output = {
    out: (line) => {
      process.stdout.write(`${line}\n`);
    },
    err: (line) => {
      process.stderr.write(`${line}\n`);
    },
  };
  main(process.argv.slice(2), output).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      process.stderr.write(`daemon: ${describeError(err)}\n`);
      process.exitCode = 1;
    },
  );
}
