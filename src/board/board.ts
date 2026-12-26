/**
 * One loaded board: its fold, its members' runs, and the rules for posting, spawning and retiring.
 *
 * Delivery is log-driven. A member is woken when a post after its durable `board_cursor` is
 * deliverable to it. The cursor moves only when a run settles, in the same transaction as the
 * `run_settled` trace event. A run cut short by a crash or a stop settles `interrupted` without moving
 * it, so the member is woken again with the same posts and nothing is lost.
 *
 * A run holds no reference to any client connection: closing a client never stops a run.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join, resolve as resolvePath, sep } from "node:path";
import {
  CLAUDE_DEFAULT_PERMISSION_MODE,
  CLAUDE_DEFAULT_WORKER_MODEL,
  CLAUDE_EFFORTS,
  CLAUDE_MODEL_ALIASES,
  claudeAllowedTools,
  claudeDeniedTools,
  claudeRoleSwitch,
  EFFORTS,
  type ClaudeDriverConfig,
  type ResolvedModel,
} from "../config.js";
import { CLAUDE_SESSION_KIND, runClaude, type ClaudeFeed, type ClaudeRunResult } from "./drivers/claude.js";
import { runLoop, type RunLog, type RunResult } from "../agent/loop.js";
import { COMPACTED_PREFIX, INTERRUPTED_TEXT } from "../agent/context.js";
import { refsText, standingContext, STANDING_KINDS, type ProjectPlace } from "../agent/project.js";
import type { StatePaths } from "../paths.js";
import type { Event } from "../proto/events.js";
import {
  ALL,
  GENERAL_THREAD,
  HUMAN,
  MAIN_THREAD,
  SYSTEM,
  WAKE_GUARD_STREAK,
  BRANCH_CHECK_MS,
  BRANCH_CHECK_MOST_MS,
  formatBoardId,
  isMemberHandle,
  isThreadSlug,
  parseMentions,
  type BoardEnvelope,
  type BoardEvent,
  type BoardId,
  type BoardInfo,
  type BoardLedger,
  type BoardRecap,
  type BoardSeq,
  type BranchCheckResult,
  type Recipe,
  type Handle,
  type AttentionItem,
  type JobEndedEvent,
  type JobSpawnedEvent,
  type LaterView,
  type MemberInfo,
  type MemberState,
  type Participants,
  type Permission,
  type PostKind,
  type PostView,
  type RetireReason,
  type ThreadInfo,
  type TraceEnvelope,
  type TraceEvent,
  type WaitEnd,
  type WakeReason,
} from "../proto/board.js";
import { BoardError } from "./errors.js";
import { Holds, LIMIT_RESUME_MARGIN_MS } from "./holds.js";
import { BoardFold, deliverable, heldBy, immediate, laterSlot, postWakes, type Deliverable, type FoldJob, type FoldLater, type FoldMember, type FoldThread, type FoldWait } from "./fold.js";
import { IDLE_RETIRE_MS, isIdle, nextFreeHandle, retireNote, successor, threadSettled, windowText, type IdleFacts } from "./retire.js";
import { boardLedger, rowCost, type LedgerJob } from "./ledger.js";
import { boardAttention, openAsks } from "./attention.js";
import { boardRecap } from "./recap.js";
import type { RunSlots } from "./slots.js";
import { BOARD_KINDS, boardSections, boardToolSchemas, CLAUDE_SHELL_TOOLS, DOSSIER_KIND, fitWakePosts, JOB_END_KIND, memberIdentity, memberPrompt, memberTools, renderJobEnd, WAKE_BUDGET, WAKE_POSTS_FLOOR, wakeTier, type SpawnOffer, type WakeTier } from "./member.js";
import { claudeBriefing, ENV_MEMBER_SOCKET, ENV_MEMBER_TOKEN, ENV_STRICT_TOOLS, memberBaseEnv, writeMemberPlugin } from "./drivers/claude-plugin.js";
import { boardSql, type SqlOutcome } from "./sql.js";
import { branchChanges, branchDiff, type BranchChanges, type FileDiff } from "./changes.js";
import { branchState, cleanupWorktree, createWorktree, discardWorktree, git, untidy, worktreeOf, WorktreeError, type BranchState, type WorktreeInfo } from "./worktree.js";
import type { BoardStore } from "./store.js";
import type { SweptJob } from "../daemon/orphans.js";
import { looseBook, type Job, type JobBook, type Jobs, type JobScope } from "../jobs/jobs.js";
import { lastLines } from "../jobs/log.js";
import { ToolError } from "../agent/tools/common.js";
import { bashTool, type ShellContext } from "../agent/tools/shell.js";
import type { JsUnread } from "../agent/tools/js.js";
import { DesktopError, type Desktop, type DesktopToolName } from "../desktop/desktop.js";
import type { ToolOutcome } from "../agent/tools/registry.js";

export { BoardError, type BoardErrorCode } from "./errors.js";

export interface BoardDeps {
  store: BoardStore;
  paths: StatePaths;
  /** The job engine: every command a member runs is one of its jobs. */
  jobs: Jobs;
  logMessage: (message: string) => void;
  /** Resolves a model id (undefined: the default). Throws when it cannot. */
  resolveModel: (id?: string) => ResolvedModel;
  /** The tier of a model id (higher is stronger); null when no tier pattern matches. */
  modelTier: (id: string) => number | null;
  /** The daemon's network door, when it has one: each run gets a member token for it. */
  memberAccess?: () => MemberAccess | null;
  /** The member API's socket, when it is open: each Claude Code run gets a member token for it. */
  memberSocket?: () => MemberSocket | null;
  /** How Claude Code members run (`[drivers.claude]`); read at each run. */
  claude?: () => ClaudeDriverConfig;
  /** The driver of a member added without one (`default_driver`); "daemon" when unset. */
  defaultDriver?: () => Driver;
  /** The machine's desktop, shared by every board, configured from `[desktop]`. */
  desktop?: () => Desktop;
  /** The model of a daemon-driver worker added without one (`default_worker_model`); unset: the default model. */
  defaultWorkerModel?: () => string | undefined;
  /** The configured provider names, for the spawn tool's description. */
  providerIds?: () => string[];
  /** For tests: how long a wake caused by agent posts alone waits after the last of them. Default AGENT_WAKE_DELAY_MS. */
  agentWakeDelayMs?: number;
  /** For tests: and at most after the first. Default AGENT_WAKE_DELAY_MAX_MS. */
  agentWakeDelayMaxMs?: number;
  /** For tests: how long a worker is idle before the system retires it. Default IDLE_RETIRE_MS. */
  idleRetireMs?: number;
  /** For tests: how long a member in a run is silent before its owner is told. Default HEALTH_STALL_MS. */
  healthStallMs?: number;
  /** The setup command of the project whose repository is `repo` (`[projects]`); undefined: none. */
  worktreeSetup?: (repo: string) => string | undefined;
  /** Told of each `Notice` as it happens, never again after a restart. Must not throw. */
  notify?: (notice: Notice) => void;
  /** The cap on runs at once, shared by every board; unset: none. */
  slots?: RunSlots;
  /** The budget of a board that was given none of its own, in micro-dollars; undefined: none. */
  defaultBudget?: () => number | undefined;
  /** Whether the daemon drains for a restart: then no run starts and no idle worker is retired. */
  draining?: () => boolean;
  /** The folder the `js` tool loads QuickJS from: the daemon's copy pinned for its build. Unset: where it is installed. */
  quickjs?: string;
}

/**
 * A member that a restart cut, as the note the daemon leaves for the next one names it: the run it was
 * in (null: none) and the jobs it started that still ran, which the restart stops.
 */
export interface RestartCut {
  board: BoardId;
  handle: Handle;
  run: number | null;
  jobs: number[];
}

/**
 * Something the human may want to be called for: a post that wakes them, a member put on hold at a
 * usage limit, or a board that has gone quiet without such a post in its last runs.
 */
export interface Notice {
  board: BoardId;
  title: string | null;
  kind: "post" | "hold" | "done";
  /** Who posted, or who is on hold; for `done`, the system. */
  from: Handle;
  /** The post, or why the member is on hold; for `done`, the newest post of the runs that ended, or nothing. */
  text: string;
}

export type Driver = "daemon" | "claude";
export const DRIVERS: readonly Driver[] = ["daemon", "claude"];

/** The model id recorded for a Claude Code member: `claude/<alias or id>`, or `claude/default`. */
export function claudeModelId(model: string | undefined): string {
  const m = (model ?? "").replace(/^claude\//, "").trim();
  return `claude/${m === "" ? "default" : m}`;
}

/**
 * What a run needs to reach the daemon from outside it (its shell commands, or an outside agent):
 * the URL, and a token that is good for this run only.
 */
export interface MemberSocket {
  socket: string;
  mint(board: BoardId, handle: Handle): { token: string; revoke: () => void };
}

export interface MemberAccess {
  url: string;
  mint(board: BoardId, handle: Handle): { token: string; revoke: () => void };
}

/** The wake guard's streak: declared in the protocol, where the lead's briefing takes it too. */
export { WAKE_GUARD_STREAK };

/**
 * How many posts in a row, newest first, in `thread` are waking posts by workers. A worker post that
 * wakes nobody neither counts nor breaks the run; any other author (the human, a lead, the system)
 * ends it. Counting stops at `WAKE_GUARD_STREAK`, all the guard needs.
 */
function guardStreak(fold: BoardFold, thread: number): number {
  let streak = 0;
  for (let i = fold.posts.length - 1; i >= 0 && streak < WAKE_GUARD_STREAK; i--) {
    const p = fold.posts[i]!;
    if (p.thread !== thread) continue;
    if (fold.members.get(p.author)?.permission !== "worker") break;
    if (p.wake.length > 0) streak += 1;
  }
  return streak;
}

/**
 * A wake whose only cause is posts by agents waits this long after the last of them, so that a
 * burst of reports starts one run and not one each. A post by the human or the system, a job's end
 * and the end of a wait start the run at once.
 */
export const AGENT_WAKE_DELAY_MS = 2_000;
/** And never longer than this after the first of them, however many keep coming. */
export const AGENT_WAKE_DELAY_MAX_MS = 8_000;
/**
 * How long a project's worktree setup may take: the member that spawns waits for it, and its call is
 * answered within 35 s or not at all (`MEMBER_FETCH_LIMIT_MS`).
 */
export const WORKTREE_SETUP_MS = 20_000;

/** A check of the branches: how many worktrees at once, and how much of each output is kept. */
const BRANCH_CHECK_AT_ONCE = 2;
const BRANCH_CHECK_TAIL_BYTES = 1_500;

/** A branch passed its check when the command ran to its end and exited 0. */
export function checkPassed(r: Pick<BranchCheckResult, "ended" | "exit_code">): boolean {
  return r.ended === "exited" && r.exit_code === 0;
}

/** One branch of a check, as the daemon's post says it. */
function checkLine(r: BranchCheckResult): string {
  const how = checkPassed(r) ? "passed" : r.ended === "exited" ? `failed (exit ${String(r.exit_code)})` : r.ended === "not_run" ? `not run (${r.tail})` : `failed (${r.ended.replaceAll("_", " ")})`;
  const loose = r.uncommitted > 0 ? `, with ${r.uncommitted} uncommitted file${r.uncommitted === 1 ? "" : "s"} that a merge would not have` : "";
  return `- @${r.handle} (${r.branch}): ${how}, ${(r.ms / 1000).toFixed(1)} s${loose}`;
}

/** The last `most` bytes of `text`, from the start of a line where one is in reach. */
function lastBytes(text: string, most: number): string {
  if (Buffer.byteLength(text) <= most) return text;
  const cut = Buffer.from(text).subarray(-most).toString("utf8").replace(/^\uFFFD+/, "");
  const line = cut.indexOf("\n");
  return line >= 0 && line < cut.length - 1 ? cut.slice(line + 1) : cut;
}

/** What a board's recipe asks of its members, pinned into the dossier when the recipe is set. */
const RECIPE_TEXT: Record<Recipe, string> = {
  candidates: `[recipe: candidates] This board works by candidates that a test chooses between.
1. Before any fix, find or write one test command that fails now for the reason the task gives and will pass once the task is done. Post the command.
2. Start two or three workers with member_spawn, each with workspace "worktree" and the same brief, the command included. Each commits its work on its own branch.
3. When they have reported, call branches_check with the command (add the project's own quick tests to it). It runs in every worker's worktree; the result comes as a post in #main.
4. Merge one branch that passed, then retire the workers. If none passed, say so and do not merge a branch that failed. A result with uncommitted files, or of a branch that has moved since, is not a result for what a merge would bring.`,
};

/** What a board's last check said of one branch (`BoardRuntime.branches`). */
export interface BranchCheckView {
  command: string;
  at_ms: number;
  passed: boolean;
  ended: string;
  exit_code: number | null;
  ms: number;
  tail: string;
  /** Uncommitted files in the worktree when the command ran. */
  uncommitted: number;
  /** The branch has moved, or its uncommitted files have changed in number, since: the result is not of what is there now. */
  stale: boolean;
}

/** A time as a post says it: local, "2026-12-11 02:11". */
function localTime(ms: number): string {
  const d = new Date(ms);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** The most later posts a board holds open at once. */
export const LATER_MAX = 50;
/** The shortest interval of a later post that repeats. */
export const LATER_EVERY_MIN_MS = 60_000;
/**
 * A later post that is still due after a pass (its write failed, or the clock reached its time
 * between the look and the setting of the timer) is looked at again after this long, not at once.
 */
export const LATER_RETRY_MS = 1_000;
/**
 * While a later post is open, the board's timer is set no further ahead than this, and reads the
 * clock again when it fires. A timer counts the time the machine was awake: after a suspend, or a
 * step forward of the wall clock, one set for the whole way to the slot would fire that much late.
 */
export const LATER_CHECK_MS = 60_000;

/** What the board's timer is set for when it is set for nothing (`#timerAt`). */
const NO_TIMER: Readonly<{ wall: number; mono: number; short: boolean }> = { wall: Infinity, mono: Infinity, short: false };
/** A member in a run that nothing has been heard from for this long is reported to its owner, once. */
export const HEALTH_STALL_MS = 10 * 60_000;
/** The context kinds a new or compacted session is given again: the project's, then the board's. */
const SESSION_KINDS: readonly string[] = [...STANDING_KINDS, ...BOARD_KINDS];

/** One named section of what a run is given, and its size in bytes. */
type WakeSection = { name: string; bytes: number };
/** One named part of the wake prompt, and its text. */
type WakePart = { name: string; text: string };
/** How the posts since the cursor were given: with their body, as a headline, counted in the closing note, or left out for their thread. */
type WakePostCounts = { bodies: number; headlines: number; noted: number; other_threads: number };
/** The wake prompt's text, its sections (their sizes add up to the text's), and how its posts were given. */
type WakeText = { text: string; sections: WakeSection[]; posts: WakePostCounts };

const byteSize = (text: string): number => Buffer.byteLength(text);
/** Between two parts of a wake prompt. */
const PART_GAP = "\n\n";

/** The parts as one text, a blank line between two, and the size of each, its gap before it counted with it. */
function joinParts(parts: readonly WakePart[]): { text: string; sections: WakeSection[] } {
  return {
    text: parts.map((p) => p.text).join(PART_GAP),
    sections: parts.map((p, i) => ({ name: p.name, bytes: (i > 0 ? byteSize(PART_GAP) : 0) + byteSize(p.text) })),
  };
}

/** The trace's record of what a wake (or an inbox delivery) held, section by section. */
function wakeSections(run: number, at: "start" | "inbox", sections: readonly WakeSection[], posts: WakePostCounts): TraceEvent {
  return { type: "wake_sections", run, at, bytes: sections.reduce((n, s) => n + s.bytes, 0), sections: [...sections], posts };
}

/**
 * Whether a Claude Code member's run `run` is given `[you]` and every standing section, whatever its
 * trace recorded before, read from the trace up to that run's start, so a restarted daemon knows it
 * too. "new": the run starts a session, because the trace names none to resume (also after a run
 * that recorded its sections but never got as far as Claude Code's first line). "compacted": Claude
 * Code compacted the session in the run before, so the session holds only a summary of what it was
 * told; this run resumes it and tells it again, once. Null: it resumes a session that holds them.
 */
export function claudeSessionFresh(trace: readonly TraceEnvelope[], run: number): "new" | "compacted" | null {
  let fresh: "new" | "compacted" | null = "new";
  for (const t of trace) {
    const e = t.event;
    if (e.type === "run_started") {
      if (e.run >= run) break;
      // A run started after the compaction: that run told the session again.
      if (fresh === "compacted") fresh = null;
    } else if (e.type === "context" && e.kind === CLAUDE_SESSION_KIND) {
      if (fresh === "new") fresh = null;
    } else if (e.type === "claude_compacted") {
      fresh = "compacted";
    }
  }
  return fresh;
}

interface Working {
  run: number;
  since: number;
  /** What started the run: a `[health]` post about it to the human goes in its thread. */
  first: Deliverable;
  /** The run's assistant messages with content, counted as they are written (the empty-run guard). */
  turns: number;
  /** The run's posts and passes of its member (the empty-run guard). */
  actions: number;
  controller: AbortController;
  settled: Promise<void>;
  /** The last board seq this run has been given and has read: its settle moves the cursor here. */
  to: BoardSeq;
  /**
   * The last board seq the daemon told this run of while it worked (`#pushRange`); `to` until then.
   * What is in (to, sent] was told and not yet read: the daemon driver's loop takes it at its next
   * step, and a Claude Code session has it in a frame it has not replayed yet.
   */
  sent: BoardSeq;
  /** A Claude Code run: what its commands get in their environment, as Claude Code's own shell had it. */
  env?: Readonly<Record<string, string>>;
  /** A Claude Code run: writes a frame into its session while the session can still read one. */
  feed?: ClaudeFeed | undefined;
  /** A Claude Code run: the frames written to its session and not read yet, by number. */
  frames?: Map<number, { from: BoardSeq; to: BoardSeq }>;
  /** A Claude Code run: how many frames were written to its sessions. */
  written?: number;
  /** The board's head when the member passed with `retire` in this run (its `retire_armed`); it retires as the run settles. */
  retire?: BoardSeq;
}

/** What a run is told while it works: the texts it is given, and their sections and posts for `wake_sections`. */
type MidRun = { texts: string[]; sections: WakeSection[]; posts: WakeText["posts"] };

/** How long a stop's own call waits for the job's end: the grace, the wait after SIGKILL, and the drain, with room. */
const STOP_ANSWER_MS = 10_000;

/** How much of a job's log `jobLog` reads by default, and at most. */
export const JOB_READ_BYTES = 64 * 1024;
export const JOB_READ_MOST_BYTES = 4 * 1024 * 1024;

/** A job of the board as the human lists it (`jobList`). */
export interface JobView {
  id: number;
  owner: Handle;
  command: string;
  cwd: string;
  state: "running" | "ended";
  pid: number;
  /** When it started, in ms since the epoch. */
  started_ms: number;
  /** Its output's file; null once it was removed. */
  log: string | null;
  /** While it runs: its starter's call still waits for it. */
  foreground: boolean;
  /** The members that joined it by running the same command. */
  joined: Handle[];
  /** How it ended; null while it runs. */
  end: Pick<JobEndedEvent, "ended" | "exit_code" | "signal" | "stopped_by" | "reason" | "ms"> | null;
}

/** The tail of a job's log (`jobLog`). `cut`: something before it was left out. */
export interface JobLogRead {
  job: number;
  text: string;
  cut: boolean;
  log: string | null;
}

/** One job, as a `job_wait` or a stop reports it. */
export type JobReport =
  /** It has ended. `output`: what the call that waited for it was given; null when only the event's last lines are known. */
  | { id: number; state: "ended"; event: JobEndedEvent; output: string | null }
  | { id: number; state: "running"; job: Job; ms: number }
  | { id: number; state: "unknown" };

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface PostParams {
  author: Handle;
  /** A thread id, or a slug such as "main". */
  thread: number | string;
  body: string;
  wake?: readonly string[];
  kind?: PostKind;
  replyTo?: BoardSeq | null;
  /** Pin it into the board's dossier: the lead, the human or a client only. */
  pinned?: boolean;
  /** An earlier post this one replaces (`BoardRuntime.post` says whose posts each may replace). */
  supersedes?: BoardSeq | null;
}

/** A post that passed the rules (`#checkPost`), its thread and its wake list settled: what `#writePost` writes. */
interface CheckedPost {
  author: Handle;
  authorMember: FoldMember | null;
  thread: FoldThread;
  body: string;
  wake: Handle[];
  kind: PostKind;
  replyTo: BoardSeq | null;
  pinned: boolean;
  supersedes: BoardSeq | null;
}

/**
 * Why a post is the human's to supersede or unpin, as a refusal says it: the human wrote it or
 * pinned it (rule B). `ask` is whom the refused member asks.
 */
function humanOnly(seq: BoardSeq, why: "wrote" | "pinned", ask: string): string {
  return `the human ${why} #${seq}, so only the human supersedes or unpins it: ${ask}`;
}
/** Whom a lead asks when rule B refuses it. */
const ASK_HUMAN = 'ask the human (a post in #main that wakes ["human"])';

/** A thread of the fold as `board.get` gives it. */
function threadInfo(t: FoldThread): ThreadInfo {
  return {
    id: t.id,
    slug: t.slug,
    title: t.title,
    created_by: t.created_by,
    participants: t.participants === ALL ? ALL : [...t.participants],
    archived: t.archived,
  };
}

/** A post that wakes a client, as its session is given it. */
export interface ClientWake {
  seq: BoardSeq;
  thread: number;
  slug: string;
  author: Handle;
  kind: string;
  body: string;
}

/** What a client's session is given of the log after a seq (`BoardRuntime.clientFeed`). */
export interface ClientFeed {
  events: BoardEnvelope[];
  /** There are events after the last one given. */
  more: boolean;
  /** The seq to ask from next time. */
  head: BoardSeq;
  wakes: ClientWake[];
  /** The ends of jobs owed to the client, each as the text a member is given. */
  jobEnds: { seq: BoardSeq; job: number; text: string }[];
}

export interface PostReply {
  seq: BoardSeq;
  thread: number;
  woke: Handle[];
  added: Handle[];
}

export class BoardRuntime {
  readonly id: BoardId;
  readonly fold: BoardFold;
  readonly #deps: BoardDeps;
  readonly #log: BoardEnvelope[] = [];
  /** Members on hold after a usage limit. */
  readonly #holds: Holds;
  readonly #working = new Map<Handle, Working>();
  /** The recorded cost of all the board's runs, in micro-dollars: read from the traces the first time a budget asks, then kept up. */
  #spent: number | null = null;
  /**
   * For the `done` notice: a run has started since the board was last quiet, the board's head when
   * the first of those runs started, and the human was told something since the last start.
   */
  #busy = false;
  #busyFrom: BoardSeq = 0;
  #told = false;
  readonly #offAppend: () => void;
  readonly #offTrace: () => void;
  /** Set while members' folders are removed (a board's archive, the start-up tidy): no run starts until it is done. */
  #removing: Promise<void> | null = null;
  /** The handles of spawns under way, while their worktrees are made. */
  readonly #spawning = new Set<Handle>();
  /** When this daemon loaded the board: a member's quiet time counts from here at the earliest. */
  readonly #loadedAt = Date.now();
  /**
   * When each member was last heard from: an event of its own in the board's log or its trace, or,
   * for a Claude Code member, a piece of its model's output as it is written.
   */
  readonly #heard = new Map<Handle, number>();
  /**
   * Each member reported as silent, and since when it was silent then: it is reported again only
   * once it has been heard from since and is silent for another window. In memory, as `#heard` is:
   * after a restart a member's silence counts from the load.
   */
  readonly #silentSince = new Map<Handle, number>();
  /** How many clients follow each member's trace (`trace.subscribe`). */
  readonly #followers = new Map<Handle, number>();
  /** Where the job engine writes this board's job facts: board events, numbered from the fold. */
  readonly #jobBook: JobBook;
  #scheduled = false;
  #stopping = false;
  /** A merge the human asked for is under way (`mergeBranch`): one at a time, in one checkout. */
  #merging = false;
  /** The board's one timer: set for the next time limit of a wait, end of a hold or slot of a later post, or the next end of a delay. */
  #timer: NodeJS.Timeout | undefined;
  /**
   * What the timer is set for, each on its own clock: the next time limit of a wait, end of a hold
   * or slot of a later post on the wall clock (`Date.now()`), as the log stores it, and the next
   * end of a delay on the monotonic clock (`performance.now()`). Infinity: none. `short`: it was
   * set while a later post was open, so no further ahead than `LATER_CHECK_MS`.
   */
  #timerAt = NO_TIMER;
  /**
   * The open delay of each member whose wake is caused by agent posts alone: when the first of them
   * was seen, when its run starts unless another comes, and the last seq seen. In memory only: a
   * restart loses the time already waited, and no post. Its times are on the monotonic clock
   * (`performance.now()`) and compared only with it, so a change of the wall clock neither holds
   * the wake back nor starts it early.
   */
  readonly #delays = new Map<Handle, { first: number; due: number; last: BoardSeq }>();
  /** Told of every event this board's log gets: the sleeps of scripts in runs, which end once a message waits. */
  readonly #listeners = new Set<() => void>();
  /** Told of every event this board's log gets, after the sleeps: the long polls of the human's own sessions. */
  readonly #watchers = new Set<() => void>();

  constructor(id: BoardId, deps: BoardDeps) {
    this.id = id;
    this.#deps = deps;
    this.fold = new BoardFold(id);
    this.#holds = new Holds((h) => deps.store.traceEnvelopes(id, h));
    for (const env of deps.store.boardEnvelopes(id)) this.#apply(env);
    this.#offAppend = deps.store.onBoardAppend((env) => {
      if (env.board !== id) return;
      this.#apply(env);
      // Before the listeners: a script asleep in a run then finds what it was told waiting.
      this.#push(env);
      const e = env.event;
      if (e.type === "posted" && e.author !== HUMAN && e.wake.includes(HUMAN)) this.#notify("post", e.author, e.body);
      for (const listener of [...this.#listeners]) listener();
      for (const watcher of [...this.#watchers]) watcher();
    });
    this.#offTrace = deps.store.onTraceAppend((env) => {
      if (env.board !== id) return;
      this.#heard.set(env.handle, env.at_ms);
      if (this.#spent !== null) this.#spent += rowCost(env.event);
      // A turn of the member's run: an assistant message with content. One with none (a Claude Code
      // result's cost alone, a model's empty reply) is not.
      const e = env.event;
      const working = this.#working.get(env.handle);
      if (working !== undefined && e.type === "assistant_message" && e.run === working.run && e.content.length > 0) working.turns += 1;
    });
    this.#jobBook = {
      next: () => this.fold.lastJob + 1,
      write: (written) => {
        const event = written.type === "job_ended" ? this.#routeJobEnd(written) : written;
        this.#store.appendBoard(this.id, [event]);
        // An end that is owed to someone is a message to them: it starts their run when they are in
        // none. No other job event wakes anybody. The last job's end may leave the board quiet.
        if (event.type === "job_ended") this.schedule();
      },
    };
  }

  /**
   * Calls `watcher` after each event this board's log gets, until the returned function is called.
   * The events of one write are applied one by one: a watcher that reads the board in a later turn
   * finds them all.
   */
  watch(watcher: () => void): () => void {
    this.#watchers.add(watcher);
    return () => this.#watchers.delete(watcher);
  }

  /**
   * What the session of client `handle` is given of the log after `since`: at most `limit` events,
   * and of those the posts that wake it and the ends of jobs owed to it, each end in the words a
   * member is told it in. `head`: the seq to go on from, the last event given when there are more.
   */
  clientFeed(handle: Handle, since: BoardSeq, limit: number): ClientFeed {
    const from = this.#since(since);
    const events = this.#log.slice(from, from + limit);
    const more = from + events.length < this.#log.length;
    const head = more ? events.at(-1)!.seq : Math.max(since, this.fold.head);
    const wakes: ClientWake[] = [];
    for (const env of events) {
      const e = env.event;
      if (e.type !== "posted" || !postWakes(this.fold, handle, { ...e, seq: env.seq })) continue;
      wakes.push({ seq: env.seq, thread: e.thread, slug: this.fold.threads.get(e.thread)?.slug ?? `t${e.thread}`, author: e.author, kind: e.kind, body: e.body });
    }
    const m = this.fold.members.get(handle);
    const jobEnds = m === undefined || events.length === 0 ? [] : this.#jobEnds(m, since, events.at(-1)!.seq).map((j) => ({ ...j, seq: this.fold.endedJobs.get(j.job)?.seq ?? 0 }));
    return { events, more, head, wakes, jobEnds };
  }

  #notify(kind: Notice["kind"], from: Handle, text: string): void {
    this.#told = true;
    this.#deps.notify?.({ board: this.id, title: this.fold.title, kind, from, text });
  }

  /**
   * Tells the human that the board has finished: runs had started, and now nobody is in a run or has
   * one to come and no job runs. Not when a post or a hold since the last run started told them already.
   */
  #lookDone(): void {
    if (!this.#busy || this.#working.size > 0 || this.fold.jobs.size > 0 || this.#due() > 0) return;
    this.#busy = false;
    if (!this.#told) this.#notify("done", SYSTEM, this.#lastWord());
  }

  /**
   * What the `done` notice quotes: the newest post since these runs began, passing over a system
   * note that wakes nobody (a retire, a hold). A system note that wakes a member is quoted: a
   * `[health]` note of a failed run is then the last news. Nothing when there is no such post, or
   * when the human or a client wrote it: their own words are not told back to them, and a post older
   * than theirs is not the result of what they asked. A superseded post is never reached: the post
   * that replaced it is newer, and is the human's or an agent's.
   */
  #lastWord(): string {
    for (let i = this.fold.posts.length - 1; i >= 0; i--) {
      const p = this.fold.posts[i]!;
      if (p.seq <= this.#busyFrom) break;
      if (p.author === SYSTEM && p.wake.length === 0) continue;
      return this.fold.isHumanLike(p.author) ? "" : p.body;
    }
    return "";
  }

  /** What `handle` runs commands with: the engine, this board as the scope, the board's log as the book. */
  jobScope(handle: Handle): JobScope {
    return { engine: this.#deps.jobs, scope: formatBoardId(this.id), book: this.#jobBook, owner: handle };
  }

  #apply(env: BoardEnvelope): void {
    this.#log.push(env);
    this.fold.apply(env);
    const e = env.event;
    const actor =
      e.type === "posted" ? e.author
      : e.type === "member_added" ? e.handle
      : e.type === "job_spawned" || e.type === "job_ended" ? e.owner
      : e.type === "job_joined" || e.type === "job_delivered" || e.type === "wait_armed" ? e.member
      : e.type === "job_stop" ? e.by
      : null;
    if (actor !== null) this.#heard.set(actor, env.at_ms);
  }

  get #store(): BoardStore {
    return this.#deps.store;
  }

  /** The daemon drains for a restart: no run starts, and what would wake a member stays in the log. */
  get #draining(): boolean {
    return this.#deps.draining?.() === true;
  }

  // ------------------------------------------------------------ views

  get working(): number {
    return this.#working.size;
  }

  /**
   * When a member that is on hold runs again by itself (ms): the first such time over the active
   * members that are not in a run. Null when none is on a hold with a time, and for a board that
   * starts no run: an archived one, and one that has spent its budget.
   */
  get resumesAt(): number | null {
    if (this.fold.archived) return null;
    let first: number | null = null;
    for (const m of this.fold.activeMembers()) {
      if (this.#working.has(m.handle)) continue;
      const at = this.#holds.resumesAt(m.handle);
      if (at !== null && (first === null || at < first)) first = at;
    }
    return first !== null && this.#budget()?.held === true ? null : first;
  }

  /** Scripts of this board's runs that are in an awaited `sleep`. */
  get asleep(): number {
    return this.#listeners.size;
  }

  info(): BoardInfo {
    const budget = this.#budget();
    return {
      id: this.id,
      cwd: this.fold.cwd,
      project_root: this.fold.projectRoot,
      title: this.fold.title,
      head_seq: this.fold.head,
      created_ms: this.fold.createdMs,
      updated_ms: this.fold.updatedMs,
      working: this.#working.size,
      due: this.#due(),
      archived: this.fold.archived,
      budget: budget === null ? null : { ...budget, waiting: budget.held ? this.#heldBack().length : 0 },
      recipe: this.fold.recipe,
    };
  }

  /**
   * The board's budget (its own, else the config's default) against the recorded cost of its runs;
   * null when it has none, or is archived. A run that was killed has no recorded cost, so it is not counted.
   */
  #budget(): { limit_usd_micros: number; spent_usd_micros: number; held: boolean } | null {
    if (this.fold.archived) return null; // it runs nothing, and its traces are not worth the read
    const limit = this.fold.budget !== undefined ? this.fold.budget : (this.#deps.defaultBudget?.() ?? null);
    if (limit === null) return null;
    if (this.#spent === null) {
      let spent = 0;
      for (const h of this.fold.members.keys()) for (const t of this.#store.traceEnvelopes(this.id, h)) spent += rowCost(t.event);
      this.#spent = spent;
    }
    return { limit_usd_micros: limit, spent_usd_micros: this.#spent, held: this.#spent >= limit };
  }

  /** The members in no run that have something waiting for them. */
  #heldBack(): Handle[] {
    return this.fold.activeMembers().filter((m) => m.permission !== "client" && !this.#working.has(m.handle) && this.#pending(m.handle).length > 0).map((m) => m.handle);
  }

  /** Sets the board's budget, or takes it away (null). A board held at its budget looks for work again. */
  setBudget(by: Handle, usdMicros: number | null): void {
    this.#notArchived();
    this.#commit([{ type: "budget_set", usd_micros: usdMicros, by }]);
  }

  /** Says once per budget, to the human, that it is spent and that runs are held back for it. */
  #tellBudget({ limit_usd_micros, spent_usd_micros }: { limit_usd_micros: number; spent_usd_micros: number }): void {
    if (this.fold.budgetReached === limit_usd_micros) return;
    const usd = (micros: number): string => `$${(micros / 1_000_000).toFixed(2)}`;
    const id = formatBoardId(this.id);
    this.#commit([
      { type: "budget_reached", limit_usd_micros, spent_usd_micros },
      {
        type: "posted",
        thread: MAIN_THREAD,
        author: SYSTEM,
        kind: "system",
        body: `[budget] This board's runs have cost ${usd(spent_usd_micros)} (list price) of its budget of ${usd(limit_usd_micros)}. No new run starts; unread posts are kept.
To go on, raise it with \`daemon board budget ${id} <usd>\`, or remove it with \`daemon board budget ${id} none\`.`,
        wake: [HUMAN],
        refs: [],
        reply_to: null,
        origin: "system",
      },
    ]);
  }

  /**
   * How many members are in no run but have not stopped, as a wait counts it (`#stopped`): something
   * for them is after their cursor. That is a wake that the delay for agent posts still holds back,
   * or posts their own wait holds until the members it waits for have stopped. A check of the
   * branches that runs counts as one more. An archived board runs nothing, nor does one that has
   * spent its budget.
   */
  #due(): number {
    if (this.fold.archived || this.#budget()?.held === true) return 0;
    // A check of the branches that runs ends with a post that wakes whoever asked: the board is
    // not done while it runs, though no member is in a run (`daemon board wait`, the done notice).
    const check = this.fold.openCheck !== null ? 1 : 0;
    return check + this.fold.activeMembers().filter((m) => !this.#working.has(m.handle) && !this.#stopped(m.handle)).length;
  }

  memberStatus(m: FoldMember): MemberState {
    if (m.retired !== null) return { state: "retired", at_ms: m.retired.at_ms, by: m.retired.by, reason: m.retired.reason };
    const w = this.#working.get(m.handle);
    return w !== undefined ? { state: "working", run: w.run, since: w.since } : { state: "waiting" };
  }

  members(): MemberInfo[] {
    return [...this.fold.members.values()].map((m) => ({
      handle: m.handle,
      permission: m.permission,
      owner: m.owner,
      driver: m.driver,
      cwd: m.cwd,
      options: { ...m.options },
      joined_seq: m.joined_seq,
      joined_ms: m.joined_ms,
      board_cursor: this.#store.cursor(this.id, m.handle),
      status: this.memberStatus(m),
    }));
  }

  threads(): ThreadInfo[] {
    return [...this.fold.threads.values()].map(threadInfo);
  }

  /** The newest `limit` posts, of one thread or of all, oldest first. */
  posts(options: { thread?: number; limit?: number } = {}): PostView[] {
    const all = options.thread === undefined ? this.fold.posts : this.fold.posts.filter((p) => p.thread === options.thread);
    const limit = options.limit ?? 50;
    return all.slice(Math.max(0, all.length - limit)).map((p) => ({ ...p, wake: [...p.wake], refs: [...p.refs] }));
  }

  /** What waits for the human on this board, oldest first: see `attention.ts`. */
  attention(now = Date.now()): AttentionItem[] {
    return boardAttention(
      this.fold,
      (handle) => this.#store.lastSettle(this.id, handle),
      (handle) => this.#working.has(handle),
      now,
    );
  }

  /**
   * Records that the human has seen the posts that waited for them up to `through`: they leave the
   * list (`attention`). Not given, it is the last post that waits now. Nothing is written when no
   * post waits or they had seen that far already, so marking twice writes once. A member on hold
   * stays listed: a hold is a state, and ends by itself. It tells no member anything. Returns how
   * far they have seen.
   */
  markSeen(through?: BoardSeq): BoardSeq {
    this.#notArchived();
    if (through === undefined) {
      through = Math.max(0, ...openAsks(this.fold).map((p) => p.seq));
    } else if (!Number.isInteger(through) || through < 1 || through > this.fold.head) {
      throw new BoardError("EINVALID", `${formatBoardId(this.id)} has no event ${through}: its last is ${this.fold.head}`);
    }
    if (through > this.fold.seenThrough) this.#commit([{ type: "human_seen", through }]);
    return this.fold.seenThrough;
  }

  /** The dossier: the posts pinned now, oldest first, whole. A member is given 4 KiB of it (`dossierText`). */
  dossier(): PostView[] {
    return this.fold.dossier.map((p) => ({ ...p, wake: [...p.wake], refs: [...p.refs] }));
  }

  /** Where the board's tokens, money and time went: every run of every member, read from the traces. */
  ledger(now = Date.now()): BoardLedger {
    // A shell command's time is its job's, read from the board's log.
    const jobs = new Map<number, LedgerJob & { owner: Handle }>();
    for (const env of this.#log) {
      const e = env.event;
      if (e.type === "job_spawned") jobs.set(e.job, { owner: e.owner, command: e.command, spawned_ms: env.at_ms, ended: false, ms: null });
      else if (e.type === "job_ended") {
        const job = jobs.get(e.job);
        if (job !== undefined) Object.assign(job, { ended: true, ms: e.ms });
      }
    }
    const started = [...jobs.values()];
    return boardLedger(
      this.id,
      [...this.fold.members.values()].map((m) => ({
        handle: m.handle,
        driver: m.driver,
        trace: this.#store.traceEnvelopes(this.id, m.handle),
        jobs: started.filter((j) => j.owner === m.handle),
      })),
      now,
    );
  }

  /**
   * What happened on the board from `since` on, and its state now; null when nothing did. Of each
   * member's trace only the window's rows are read.
   */
  recap(since: number, now = Date.now()): BoardRecap | null {
    const members = [...this.fold.members.values()];
    return boardRecap({
      board: this.id,
      events: this.#log,
      members: members.map((m) => ({ handle: m.handle, driver: m.driver, trace: this.#store.traceSince(this.id, m.handle, since) })),
      facts: {
        working: this.#working.size,
        // An archived board runs nothing, and its holds are not worth the read of its traces.
        held: this.fold.archived ? 0 : this.fold.activeMembers().filter((m) => this.#holds.through(m.handle) > 0).length,
        due: this.#due(),
        // As `info().budget.waiting`: null for an archived board, which holds nothing back.
        overBudget: this.#budget()?.held === true ? this.#heldBack().length : 0,
        ran: members.some((m) => this.#store.traceHead(this.id, m.handle) > 0),
      },
      since,
      now,
    });
  }

  /** The thread an id ("3", "t3") or a slug ("main", "#main") names. */
  resolveThread(ref: number | string): FoldThread {
    let thread: FoldThread | undefined;
    if (typeof ref === "number") thread = this.fold.threads.get(ref);
    else {
      const text = ref.trim().replace(/^#/, "");
      const m = /^t?(\d+)$/.exec(text);
      thread = m !== null ? this.fold.threads.get(Number(m[1])) : this.fold.threadBySlug(text);
    }
    if (thread === undefined) {
      const known = [...this.fold.threads.values()].map((t) => `#${t.slug}`).join(", ");
      throw new BoardError("ENOTFOUND", `no thread ${String(ref)} on ${formatBoardId(this.id)}; threads: ${known}`);
    }
    return thread;
  }

  /** True when `handle` is retired, or no member: a run of it is told nothing more. */
  #retired(handle: Handle): boolean {
    return this.fold.members.get(handle)?.retired !== null;
  }

  #activeMember(handle: Handle): FoldMember {
    const m = this.fold.members.get(handle);
    if (m === undefined) throw new BoardError("ENOTFOUND", `no member @${handle} on ${formatBoardId(this.id)}`);
    if (m.retired !== null) {
      throw new BoardError("EINVALID", `@${handle} is retired; spawn a fresh worker instead`);
    }
    return m;
  }

  // ------------------------------------------------------------ commands

  #commit(events: readonly BoardEvent[]): BoardEnvelope[] {
    const envs = this.#store.appendBoard(this.id, events);
    this.schedule();
    return envs;
  }

  addMember(params: {
    handle: Handle;
    permission: Exclude<Permission, "client">;
    model?: string;
    effort?: string;
    owner?: Handle | null;
    /** "daemon": the daemon's own model loop. "claude": Claude Code, via `claude -p`. Unset: the default driver. */
    driver?: Driver;
    /** Where the member works; default the board's cwd. */
    cwd?: string;
    /** The worktree the member works in, recorded in its options. */
    worktree?: WorktreeInfo;
    /** May use this computer's screen, mouse and keyboard (the desktop_* tools). */
    desktop?: boolean;
  }): MemberInfo {
    const { permission } = params;
    this.#notArchived();
    if (!isMemberHandle(params.handle)) {
      throw new BoardError(
        "EINVALID",
        `handle "${params.handle}" is not allowed: use lowercase letters, digits, - and _, start with a letter, at most 32 characters, and not human, system or all`,
      );
    }
    const handle = this.#handleFor(params.handle);
    const owner = params.owner ?? null;
    const ownerMember = owner !== null ? this.#activeMember(owner) : null;
    const driver = params.driver ?? this.#deps.defaultDriver?.() ?? "daemon";
    if (!DRIVERS.includes(driver)) throw new BoardError("EINVALID", `driver "${String(driver)}" is not one of ${DRIVERS.join(", ")}`);
    // A Claude Code member's model is Claude Code's to resolve (an alias like sonnet, or an id).
    // A worker added without a model gets the configured worker model, never the lead's default.
    let model: { id: string };
    try {
      // What is named wins; then the driver's config block; then the built-in default.
      const asked = params.model ?? (permission === "worker" ? this.#workerModel(driver, ownerMember) : driver === "claude" ? this.#deps.claude?.().leadModel : undefined);
      model = driver === "claude" ? { id: claudeModelId(asked) } : this.#deps.resolveModel(asked);
    } catch (err) {
      throw new BoardError("EINVALID", describe(err));
    }
    // The same order for the effort. Claude Code has no built-in one here: unset, it uses its own.
    const efforts: readonly string[] = driver === "claude" ? CLAUDE_EFFORTS : EFFORTS;
    if (params.effort !== undefined && !efforts.includes(params.effort)) {
      throw new BoardError("EINVALID", `effort "${params.effort}" is not one of ${efforts.join(", ")}`);
    }
    const effort = params.effort ?? (driver === "claude" ? this.#claudeEffort(permission) : undefined);
    if (ownerMember !== null && ownerMember.permission === "worker") this.#checkTier(ownerMember, model.id);
    if (params.desktop === true) this.#checkDesktop(permission, ownerMember, driver);
    const events: BoardEvent[] = [
      {
        type: "member_added",
        handle,
        driver,
        permission,
        owner,
        cwd: params.cwd ?? this.fold.cwd,
        options: {
          model: model.id,
          ...(effort !== undefined ? { effort } : {}),
          ...(params.worktree !== undefined ? { worktree: { ...params.worktree } } : {}),
          ...(params.desktop === true ? { desktop: true } : {}),
        },
      },
    ];
    if (permission === "orchestrator") events.push({ type: "thread_participants_added", thread: MAIN_THREAD, handles: [handle] });
    this.#commit(events);
    return this.members().find((m) => m.handle === handle)!;
  }

  /**
   * Adds a member, first giving it its own git worktree when `workspace` is "worktree". `repo` names a
   * repository folder inside the board's directory, for a board whose directory holds several.
   */
  async spawnMember(
    params: Parameters<BoardRuntime["addMember"]>[0] & { workspace?: "shared" | "worktree"; repo?: string },
  ): Promise<MemberInfo> {
    const { workspace, repo, ...rest } = params;
    if (workspace !== "worktree") return this.addMember(rest);
    this.#notArchived();
    if (!isMemberHandle(rest.handle)) return this.addMember(rest); // its own refusal
    // The handle is settled before the worktree is made, which is named after it, and held until
    // the member is added.
    const handle = this.#handleFor(rest.handle);
    this.#spawning.add(handle);
    try {
      const from = repo === undefined ? this.fold.cwd : resolvePath(this.fold.cwd, repo);
      let wt: WorktreeInfo & { cwd: string };
      try {
        wt = await createWorktree({ from, stateDir: this.#deps.paths.stateDir, board: this.id, handle });
      } catch (err) {
        if (err instanceof WorktreeError) throw new BoardError("EINVALID", err.message);
        throw err;
      }
      const { cwd, ...info } = wt;
      const setup = this.#deps.worktreeSetup?.(info.repo);
      if (setup !== undefined) {
        const failed = await this.#setUpWorktree(handle, info, setup);
        if (failed !== null) {
          await discardWorktree(info);
          throw new BoardError("EINVALID", failed);
        }
      }
      try {
        this.#spawning.delete(handle);
        return this.addMember({ ...rest, handle, cwd, worktree: info });
      } catch (err) {
        await discardWorktree(info); // nothing was done in it yet
        throw err;
      }
    } finally {
      this.#spawning.delete(handle);
    }
  }

  /**
   * Runs the project's setup command in a new worktree, before its member is added; null when it
   * went well, else why not. It is a job of its own scope, not of the board, so that a daemon that
   * dies while it runs stops what is left of it at its next start. A command that leaves files git
   * would list is refused: the member would commit them, and the worktree would never be removed.
   */
  async #setUpWorktree(handle: Handle, w: WorktreeInfo, command: string): Promise<string | null> {
    const scope = `${formatBoardId(this.id)}-setup-${handle}`;
    const what = `the project's worktree_setup command (${command})`;
    try {
      const { job } = this.#deps.jobs.start({
        scope,
        book: looseBook(),
        owner: SYSTEM,
        command,
        cwd: w.path,
        env: { DAEMON_REPO: w.repo },
        baseEnv: memberBaseEnv(),
        timeoutMs: WORKTREE_SETUP_MS,
        fresh: true,
        foreground: true,
      });
      const end = await job.ended();
      if (end.ended === "timed_out") return `${what} did not end within ${WORKTREE_SETUP_MS / 1000} s, so it was stopped and no worktree was kept`;
      if (end.ended !== "exited" || end.exitCode !== 0) {
        return `${what} failed (${end.ended === "exited" ? `exit ${String(end.exitCode)}` : end.ended}), so no worktree was kept: ${job.excerpt(2_000).text.trim()}`;
      }
    } catch (err) {
      return `${what} could not be run: ${describe(err)}`;
    } finally {
      this.#deps.jobs.removeLogs(scope);
    }
    const left = await untidy(w);
    if (left.length === 0) return null;
    return `${what} left files that git does not ignore, so no worktree was kept: ${left.slice(0, 5).join(", ")}. Ignore them in the repository's .gitignore (a pattern that ends in "/" does not match a link)`;
  }

  /**
   * The member the human's own Claude Code session is on this board: a client, which no driver
   * runs. `preferred` when nobody has had it or it is such a client already, so every session that
   * asks for the same handle is the same member; otherwise the next `<base>-<n>` that is. Added
   * the first time, by its own `member_added`. Returns the handle.
   */
  ensureClient(preferred: Handle): Handle {
    this.#notArchived();
    if (!isMemberHandle(preferred)) {
      throw new BoardError("EINVALID", `handle "${preferred}" is not allowed: use lowercase letters, digits, - and _, start with a letter, at most 32 characters, and not human, system or all`);
    }
    const usable = (h: Handle): boolean => {
      if (this.#spawning.has(h)) return false;
      const m = this.fold.members.get(h);
      return m === undefined || (m.retired === null && m.permission === "client" && m.driver === null);
    };
    const handle = usable(preferred) ? preferred : nextFreeHandle(preferred, (h) => !usable(h));
    if (handle === null) throw new BoardError("EINVALID", `no free handle for @${preferred}; pick another name`);
    if (!this.fold.members.has(handle)) {
      this.#commit([{ type: "member_added", handle, driver: null, permission: "client", owner: null, cwd: this.fold.cwd, options: {} }]);
    }
    return handle;
  }

  /** True when `handle` is an active client of this board: the member of the human's own session. */
  isClient(handle: Handle): boolean {
    const m = this.fold.members.get(handle);
    return m !== undefined && m.retired === null && m.permission === "client" && m.driver === null;
  }

  /**
   * The handle a new member asked for as `requested` gets: itself when nobody has had it; the next
   * free `<base>-<n>` when a retired member has it, for a retired handle is never reused. One held by
   * an active member, or by a spawn under way, is refused, so a spawn tried again never makes a
   * second worker.
   */
  #handleFor(requested: Handle): Handle {
    const m = this.fold.members.get(requested);
    if (m === undefined && !this.#spawning.has(requested)) return requested;
    if (m === undefined || m.retired === null) {
      throw new BoardError("EINVALID", `member @${requested} is active on ${formatBoardId(this.id)}; pick another handle`);
    }
    const next = nextFreeHandle(requested, (h) => this.fold.members.has(h) || this.#spawning.has(h));
    if (next === null) throw new BoardError("EINVALID", `no free respawn handle for @${requested}; pick another name`);
    return next;
  }

  /**
   * The model of a worker added without one: `[drivers.claude] worker_model` (default sonnet) for
   * Claude Code, `default_worker_model` for the daemon driver (undefined: the default model). Below a
   * worker, a Claude Code default that is not a lower tier gives way to the best tier that is.
   */
  /** `[drivers.claude]` `effort` for a lead, `worker_effort` for a worker; undefined: Claude Code's own. */
  #claudeEffort(permission: "orchestrator" | "worker"): string | undefined {
    const cfg = this.#deps.claude?.();
    return permission === "worker" ? cfg?.workerEffort : cfg?.effort;
  }

  /**
   * What this board runs on, for the human who pays for it: the lead's model and effort, and those
   * of a worker the lead starts without naming any. null where there is none.
   */
  defaults(): { lead: { model: string; effort: string | null } | null; worker: { model: string; effort: string | null } | null } {
    const lead = [...this.fold.members.values()].find((m) => m.permission === "orchestrator" && m.retired === null);
    const of = (m: FoldMember): { model: string; effort: string | null } => ({
      model: typeof m.options["model"] === "string" ? m.options["model"] : "?",
      effort: typeof m.options["effort"] === "string" ? m.options["effort"] : null,
    });
    const offer = lead !== undefined ? this.spawnOffer(lead.handle) : null;
    const driver = offer?.drivers[0];
    const worker =
      offer === null || driver === undefined
        ? null
        : driver === "claude"
          ? { model: claudeModelId(offer.claudeDefault), effort: this.#claudeEffort("worker") ?? null }
          : offer.daemonDefault !== null
            ? { model: offer.daemonDefault, effort: null }
            : null;
    return { lead: lead !== undefined ? of(lead) : null, worker };
  }

  #workerModel(driver: Driver, owner: FoldMember | null): string | undefined {
    if (driver !== "claude") return this.#deps.defaultWorkerModel?.();
    const configured = this.#deps.claude?.().workerModel ?? CLAUDE_DEFAULT_WORKER_MODEL;
    if (owner === null || owner.permission !== "worker") return configured;
    const allowed = this.#lowerClaudeModels(owner);
    const tier = this.#deps.modelTier(claudeModelId(configured));
    const mine = typeof owner.options["model"] === "string" ? this.#deps.modelTier(owner.options["model"]) : null;
    if (tier !== null && mine !== null && tier < mine) return configured;
    return allowed.at(-1) ?? configured; // none allowed: the tier rule refuses it, with its own message
  }

  /** The Claude Code models on a strictly lower tier than `owner`'s own, cheapest first. */
  #lowerClaudeModels(owner: FoldMember): string[] {
    const mine = typeof owner.options["model"] === "string" ? this.#deps.modelTier(owner.options["model"]) : null;
    if (mine === null) return [];
    return CLAUDE_MODEL_ALIASES.filter((a) => {
      const t = this.#deps.modelTier(claudeModelId(a));
      return t !== null && t < mine;
    });
  }

  /**
   * What `handle` may ask of member_spawn, or null when it can start nobody. A driver is offered only
   * when it can run here (Claude Code needs the network door, the daemon driver a model that
   * resolves), and a worker only the models on a lower tier than its own. A client (the human's own
   * session) has the human's rights: any model, and it may start a lead as well.
   */
  spawnOffer(handle: Handle): SpawnOffer | null {
    const m = this.fold.members.get(handle);
    if (m === undefined || m.retired !== null) return null;
    const worker = m.permission === "worker";
    const mine = typeof m.options["model"] === "string" ? this.#deps.modelTier(m.options["model"]) : null;
    if (worker && mine === null) return null; // no known tier: nothing is provably cheaper
    let daemonDefault: string | null = null;
    try {
      daemonDefault = this.#deps.resolveModel(this.#deps.defaultWorkerModel?.()).id;
    } catch {
      daemonDefault = null; // no usable provider: the daemon driver cannot run a worker here
    }
    const claudeModels = worker ? this.#lowerClaudeModels(m) : [...CLAUDE_MODEL_ALIASES];
    const usable = new Set<Driver>();
    if ((this.#deps.memberSocket?.() ?? null) !== null && claudeModels.length > 0) usable.add("claude");
    // Below a worker the daemon driver needs a default that is itself a lower tier, or a named model.
    if (daemonDefault !== null && (!worker || (mine !== null && mine > 1))) usable.add("daemon");
    const first = this.#deps.defaultDriver?.() ?? "daemon";
    const drivers = [...DRIVERS].sort((a, b) => Number(b === first) - Number(a === first)).filter((d) => usable.has(d));
    if (drivers.length === 0) return null;
    const desktop = !worker && usable.has("claude") && this.#deps.desktop?.().unavailable() === null;
    return {
      drivers,
      claudeModels,
      claudeDefault: usable.has("claude") ? (this.#workerModel("claude", m) ?? CLAUDE_DEFAULT_WORKER_MODEL) : CLAUDE_DEFAULT_WORKER_MODEL,
      providers: this.#deps.providerIds?.() ?? [],
      daemonDefault,
      lowerOnly: worker,
      desktop,
    };
  }

  /** The next handle `<prefix><n>` that no member, active or retired, has had. */
  freeHandle(prefix: string): Handle {
    for (let n = 1; ; n++) if (!this.fold.members.has(`${prefix}${n}`)) return `${prefix}${n}`;
  }

  /** The worktree a member works in, or null. */
  worktreeOf(handle: Handle): WorktreeInfo | null {
    return worktreeOf(this.fold.members.get(handle)?.options ?? {});
  }

  /**
   * Removes the worktrees of retired members when nothing would be lost (clean and merged). Called
   * after every retire and at start-up, each time for all of them. Returns what was kept and why.
   */
  async tidyWorktrees(): Promise<{ handle: Handle; worktree: WorktreeInfo; reason: string }[]> {
    const kept: { handle: Handle; worktree: WorktreeInfo; reason: string }[] = [];
    for (const m of this.fold.members.values()) {
      if (m.retired === null) continue;
      const w = worktreeOf(m.options);
      if (w === null) continue;
      const r = await cleanupWorktree(w);
      if (!r.removed) kept.push({ handle: m.handle, worktree: w, reason: r.reason });
    }
    return kept;
  }

  /**
   * What is left of each member's worktree and branch, in the order the members joined, and what
   * the board's last check (`checkBranches`) said of each: `stale` when the branch has moved or has
   * other uncommitted files since, so the result is of something else than what is there now.
   */
  async branches(): Promise<(BranchState & { handle: Handle; retired: boolean; check: BranchCheckView | null })[]> {
    const last = this.fold.lastCheck;
    const all = [...this.fold.members.values()].map(async (m) => {
      const w = worktreeOf(m.options);
      const state = w === null ? null : await branchState(w, this.#tmpRoot());
      if (w === null || state === null) return [];
      const r = last?.results.find((x) => x.handle === m.handle) ?? null;
      let check: BranchCheckView | null = null;
      if (last !== null && r !== null) {
        const head = await git(w.repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${w.branch}`]);
        check = {
          command: last.command,
          at_ms: last.at_ms,
          passed: checkPassed(r),
          ended: r.ended,
          exit_code: r.exit_code,
          ms: r.ms,
          tail: r.tail,
          uncommitted: r.uncommitted,
          stale: r.head === null || !head.ok || head.out !== r.head || state.uncommitted !== r.uncommitted,
        };
      }
      return [{ handle: m.handle, retired: m.retired !== null, ...state, check }];
    });
    return (await Promise.all(all)).flat();
  }

  /**
   * Merges `handle`'s branch into the branch the main checkout has checked out, as `by` (the
   * human): `git merge --no-edit` in the repository's main folder, by the rules of the human's own
   * git (its identity, its hooks). A merge that git refuses or that conflicts is undone
   * (`git merge --abort`) and thrown with git's words, so the checkout is never left half merged.
   * One merge runs at a time on a board. On success `branch_merged` and a post in #main that
   * wakes nobody are written. Git holds the merge: a daemon that dies between the merge and that
   * event leaves a merged branch with no event, which `branches()` shows as merged all the same.
   */
  async mergeBranch(by: Handle, handle: Handle): Promise<{ handle: Handle; branch: string; target: string; head: string }> {
    this.#notArchived();
    if (!this.fold.isHumanLike(by)) throw new BoardError("EPERM", "only the human has the daemon merge a branch; a member merges with git in its shell");
    const m = this.fold.members.get(handle);
    const w = m === undefined ? null : worktreeOf(m.options);
    if (w === null) throw new BoardError("EINVALID", `@${handle} has no worktree branch on ${formatBoardId(this.id)}`);
    if (this.#merging) throw new BoardError("EBUSY", "a merge is under way on this board; wait for it");
    this.#merging = true;
    try {
      const state = await branchState(w, this.#tmpRoot());
      if (state === null) throw new BoardError("EINVALID", `branch ${w.branch} is gone`);
      if (state.ahead === 0) throw new BoardError("EINVALID", `branch ${w.branch} has nothing to merge into ${state.target}`);
      const merged = await git(w.repo, ["merge", "--no-edit", w.branch]);
      if (!merged.ok) {
        // Only when a merge was begun: `--abort` without one is an error of its own.
        const begun = await git(w.repo, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]);
        if (begun.ok) await git(w.repo, ["merge", "--abort"]);
        const said = [merged.out, merged.err].filter((s) => s !== "").join("\n").split("\n").slice(0, 6).join("\n");
        throw new BoardError("EINVALID", `git did not merge ${w.branch} into ${state.target}${merged.late ? " in time" : ""}, and the checkout is as it was:\n${said}`);
      }
      const head = await git(w.repo, ["rev-parse", "HEAD"]);
      const at = head.ok ? head.out : "";
      const body = `[merge] @${by} merged \`${w.branch}\` (@${handle}) into ${state.target}${at !== "" ? `, now at ${at.slice(0, 7)}` : ""}.${state.uncommitted > 0 ? ` Its worktree has ${state.uncommitted} uncommitted file${state.uncommitted === 1 ? "" : "s"}, which the merge did not bring.` : ""}`;
      this.#commit([
        { type: "branch_merged", handle, branch: w.branch, target: state.target, head: at, by },
        { type: "posted", thread: MAIN_THREAD, author: SYSTEM, kind: "system", body, wake: [], refs: parseMentions(body), reply_to: null, origin: "system" },
      ]);
      return { handle, branch: w.branch, target: state.target, head: at };
    } finally {
      this.#merging = false;
    }
  }

  /**
   * Sets the board's recipe, or takes it away (null). Setting one pins its steps into the dossier,
   * as a post of `by`. A change unpins, in the same transaction, the steps of the recipe before:
   * a pinned post whose text is still exactly a recipe's. One that was superseded or rewritten is
   * the human's own and stays.
   */
  setRecipe(by: Handle, recipe: Recipe | null): void {
    this.#notArchived();
    if (!this.fold.isHumanLike(by)) throw new BoardError("EPERM", "only the human sets a board's recipe");
    if (this.fold.recipe === recipe) return;
    const texts: readonly string[] = Object.values(RECIPE_TEXT);
    const old = this.fold.dossier.filter((p) => texts.includes(p.body));
    this.#commit([{ type: "recipe_set", recipe, by }, ...old.map((p): BoardEvent => ({ type: "pin_changed", target: p.seq, pinned: false, by }))]);
    if (recipe !== null) this.post({ author: by, thread: GENERAL_THREAD, body: RECIPE_TEXT[recipe], wake: [], pinned: true });
  }

  /**
   * Starts a check of the branches and returns at once with the members it covers: `command` runs
   * in the worktree of every member that has one, two at a time. A branch passed when the command
   * exited 0. The start and the end are in the log (`branches_check_started`, `branches_checked`),
   * and the end comes with a post of the daemon in #main that says how each branch did and wakes
   * whoever asked, so a caller need not wait and a tool call is not held for a test run. One check
   * at a time. `done` settles when the end is written (for the caller that does wait, and tests).
   *
   * Each run is a job of its own scope, not of the board, as the set-up of a worktree is: a daemon
   * that dies while one runs stops what is left of it at its next start, and `recover` then writes
   * the check's end as interrupted and says so to whoever asked.
   */
  startBranchCheck(by: Handle, command: string, timeoutMs: number = BRANCH_CHECK_MS): { handles: Handle[]; done: Promise<BranchCheckResult[]> } {
    this.#notArchived();
    if (!this.fold.isHumanLike(by) && this.#activeMember(by).permission === "worker") {
      throw new BoardError("EPERM", "only the lead or the human checks the branches; ask your lead");
    }
    if (command.trim() === "") throw new BoardError("EINVALID", "a check needs a command");
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > BRANCH_CHECK_MOST_MS) {
      throw new BoardError("EINVALID", `a check's time limit is between 1 and ${BRANCH_CHECK_MOST_MS / 1000} seconds`);
    }
    if (this.fold.openCheck !== null) throw new BoardError("EBUSY", `a check of ${formatBoardId(this.id)}'s branches is running (${this.fold.openCheck.command}); its end is posted in #main`);
    const targets = [...this.fold.members.values()].flatMap((m) => {
      const w = worktreeOf(m.options);
      return w !== null && existsSync(w.path) ? [{ handle: m.handle, w }] : [];
    });
    if (targets.length === 0) throw new BoardError("EINVALID", `no member of ${formatBoardId(this.id)} has a worktree: start workers with workspace "worktree" first`);
    const handles = targets.map((t) => t.handle);
    this.#commit([{ type: "branches_check_started", by, command, handles }]);
    const run = async (): Promise<BranchCheckResult[]> => {
      const results: BranchCheckResult[] = new Array<BranchCheckResult>(targets.length);
      let next = 0;
      const one = async (): Promise<void> => {
        for (;;) {
          const i = next;
          next += 1;
          const t = targets[i];
          if (t === undefined) return;
          results[i] = await this.#checkBranch(t.handle, t.w, command, timeoutMs);
        }
      };
      await Promise.all(Array.from({ length: Math.min(BRANCH_CHECK_AT_ONCE, targets.length) }, one));
      this.#endBranchCheck(by, command, results, false);
      return results;
    };
    const done = run();
    done.catch((err: unknown) => this.#deps.logMessage(`${formatBoardId(this.id)}: the check of the branches failed: ${describe(err)}`));
    return { handles, done };
  }

  /** Writes a check's end and the post that says it, in one transaction, waking whoever asked. */
  #endBranchCheck(by: Handle, command: string, results: readonly BranchCheckResult[], interrupted: boolean): void {
    this.#commit(this.#branchCheckEnd(by, command, results, interrupted));
  }

  #branchCheckEnd(by: Handle, command: string, results: readonly BranchCheckResult[], interrupted: boolean): BoardEvent[] {
    const asker = this.fold.members.get(by);
    // A member that has retired meanwhile is not woken; the post is still there to read.
    const wake = this.fold.isHumanLike(by) ? [HUMAN] : asker !== undefined && asker.retired === null ? [by] : [];
    const body = interrupted
      ? `[check] The check of the branches (\`${command}\`) was interrupted: the daemon was restarted while it ran, so there are no results. Run it again.`
      : `[check] \`${command}\` in ${results.length} worktree${results.length === 1 ? "" : "s"}: ${results.filter(checkPassed).length} passed.\n${results.map(checkLine).join("\n")}`;
    return [
      { type: "branches_checked", by, command, results: [...results], interrupted },
      { type: "posted", thread: MAIN_THREAD, author: SYSTEM, kind: "system", body, wake, refs: parseMentions(body), reply_to: null, origin: "system" },
    ];
  }

  async #checkBranch(handle: Handle, w: WorktreeInfo, command: string, timeoutMs: number): Promise<BranchCheckResult> {
    const scope = `${formatBoardId(this.id)}-check-${handle}`;
    const [head, status] = await Promise.all([
      git(w.path, ["rev-parse", "--verify", "--quiet", "HEAD"]),
      git(w.path, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=all"]),
    ]);
    const at = { handle, branch: w.branch, head: head.ok ? head.out : null, uncommitted: status.ok && status.out !== "" ? status.out.split("\n").length : 0 };
    const started = Date.now();
    try {
      const { job } = this.#deps.jobs.start({
        scope,
        book: looseBook(),
        owner: SYSTEM,
        command,
        cwd: w.path,
        env: { DAEMON_REPO: w.repo },
        baseEnv: memberBaseEnv(),
        timeoutMs,
        fresh: true,
        foreground: true,
      });
      const end = await job.ended();
      return { ...at, ended: end.ended, exit_code: end.exitCode, ms: Math.max(0, Math.round(end.ms)), tail: lastBytes(job.excerpt(BRANCH_CHECK_TAIL_BYTES * 2).text.trimEnd(), BRANCH_CHECK_TAIL_BYTES) };
    } catch (err) {
      return { ...at, ended: "not_run", exit_code: null, ms: Math.max(0, Date.now() - started), tail: describe(err) };
    } finally {
      this.#deps.jobs.removeLogs(scope);
    }
  }

  /** The commits and files of one member's branch and worktree, the member retired or not. Changes nothing. */
  changes(handle: Handle): Promise<BranchChanges & { handle: Handle }> {
    return this.#ofBranch(handle, branchChanges);
  }

  /** The diff of one of the files that `changes` finds. Changes nothing. */
  diff(handle: Handle, path: string): Promise<FileDiff & { handle: Handle }> {
    return this.#ofBranch(handle, (w) => branchDiff(w, path));
  }

  /** What `read` says of a member's worktree, with its handle; refused for a member that has none. */
  async #ofBranch<T>(handle: Handle, read: (w: WorktreeInfo) => Promise<T>): Promise<T & { handle: Handle }> {
    if (!this.fold.members.has(handle)) throw new BoardError("ENOTFOUND", `no member @${handle} on ${formatBoardId(this.id)}`);
    const w = this.worktreeOf(handle);
    if (w === null) throw new BoardError("EINVALID", `@${handle} has no worktree of its own`);
    try {
      return { handle, ...(await read(w)) };
    } catch (err) {
      if (err instanceof WorktreeError) throw new BoardError("EINVALID", `@${handle}: ${err.message}`);
      throw err;
    }
  }

  /**
   * The temp and plugin folders of `handles`, removed: at a retire once their runs have settled and
   * their jobs stopped, at a board's archive, and at start-up for those a stop left. A member that
   * runs again (on a restored board) gets new ones.
   */
  async #removeFolders(handles: readonly Handle[]): Promise<void> {
    const dirs = handles.flatMap((h) => [this.#tmpPath(h), this.#pluginPath(h)]);
    await Promise.all(
      dirs.map(async (dir) => {
        try {
          await rm(dir, { recursive: true, force: true });
        } catch (err) {
          this.#deps.logMessage(`${formatBoardId(this.id)}: could not remove ${dir}: ${describe(err)}`);
        }
      }),
    );
  }

  /** Removes `handles`' folders while no run starts: one that started meanwhile would lose its temp folder. */
  async #removeFoldersHeld(handles: readonly Handle[]): Promise<void> {
    while (this.#removing !== null) await this.#removing;
    const removing = this.#removeFolders(handles);
    this.#removing = removing;
    try {
      await removing;
    } finally {
      this.#removing = null;
      this.schedule();
    }
  }

  /**
   * At start-up: removes the folders of the retired members, and of every member of an archived
   * board, which a daemon stopped before its tidy left behind.
   */
  async tidyFolders(): Promise<void> {
    const gone = [...this.fold.members.values()].filter((m) => m.retired !== null || this.fold.archived).map((m) => m.handle);
    if (gone.length > 0) await this.#removeFoldersHeld(gone);
  }

  async #tidyAfterRetire(order: readonly Handle[], by: Handle): Promise<void> {
    await this.#removeFolders(order); // retired: they never run again
    let kept: Awaited<ReturnType<BoardRuntime["tidyWorktrees"]>>;
    try {
      // Every retired member's worktree is tried, so one that was merged since an earlier retire
      // goes now; the note names only what this retire left, not what an earlier note has named.
      kept = (await this.tidyWorktrees()).filter((k) => order.includes(k.handle));
    } catch (err) {
      this.#deps.logMessage(`${formatBoardId(this.id)}: could not tidy worktrees: ${describe(err)}`);
      return;
    }
    if (kept.length === 0 || this.#stopping) return;
    const lines = kept.map((k) => `- @${k.handle}: branch \`${k.worktree.branch}\` at ${k.worktree.path} is kept: ${k.reason}`);
    const wake = by !== HUMAN && by !== SYSTEM && this.fold.members.get(by)?.retired === null ? [by] : [];
    try {
      this.post({
        author: SYSTEM,
        thread: GENERAL_THREAD,
        body: ["[worktree] Retired members' work is still on disk:", ...lines, "Merge or discard it; a merged, clean worktree is removed at the next retire or daemon start."].join("\n"),
        wake,
      });
    } catch (err) {
      this.#deps.logMessage(`${formatBoardId(this.id)}: could not post the worktree note: ${describe(err)}`);
    }
  }

  /** One run of the daemon's own model loop. */
  async #driveNative(m: FoldMember, run: number, working: Working): Promise<RunResult> {
    const handle = m.handle;
    const resolved = this.#deps.resolveModel(typeof m.options["model"] === "string" ? m.options["model"] : undefined);
    // A member's own effort wins over the model's configured one; a fallback keeps its own.
    const model: ResolvedModel = typeof m.options["effort"] === "string" ? { ...resolved, effort: m.options["effort"] } : resolved;
    const access = this.#deps.memberAccess?.() ?? null;
    const grant = access === null ? null : access.mint(this.id, handle);
    try {
      // Every command of the member gets its own temp folder; with the door open, the way to the daemon too.
      const env = {
        TMPDIR: this.tmpOf(handle),
        ...(access === null || grant === null ? {} : { DAEMON_URL: access.url, DAEMON_TOKEN: grant.token, DAEMON_BOARD: formatBoardId(this.id), DAEMON_MEMBER: handle }),
      };
      return await runLoop({
        run,
        log: this.#runLog(handle),
        env,
        // The daemon's environment less the session markers and tokens of whatever started it, as a
        // Claude Code member's commands have it.
        baseEnv: memberBaseEnv(),
        tools: memberTools(this, handle),
        systemPrompt: memberPrompt(this.fold, handle, this.spawnOffer(handle) !== null),
        model,
        cwd: m.cwd,
        home: this.#deps.paths.home,
        jobs: this.jobScope(handle),
        signal: working.controller.signal,
        inbox: () => this.#inbox(m, working),
        onDelta: () => {},
      });
    } finally {
      grant?.revoke(); // the token dies with the run
    }
  }

  /**
   * One run of a Claude Code member: one `claude -p`, resuming its session. What the daemon tells
   * the run while it works (`#pushRange`) is written into the session as frames, and the run has
   * it once Claude Code has read it.
   */
  async #driveClaude(m: FoldMember, run: number, working: Working): Promise<RunResult & { hold?: boolean; holdUntil?: number }> {
    const handle = m.handle;
    const signal = working.controller.signal;
    const access = this.#deps.memberSocket?.() ?? null;
    if (access === null) {
      return { reason: "error", error: "a Claude Code member reaches the board through the daemon's member socket, which is not open: see the daemon's log" };
    }
    const cfg = this.#deps.claude?.() ?? {};
    const trace = this.#store.traceEnvelopes(this.id, handle);
    let sessionId: string | undefined;
    // What the session has cost so far: Claude Code reports a session's total, not a run's.
    let sessionCost = 0;
    let inRun = false;
    const thisRun: string[] = [];
    const latest = new Map<string, string>();
    for (const t of trace) {
      const e = t.event;
      if (e.type === "run_started") inRun = e.run === run;
      if (e.type === "assistant_message") {
        const total = e.usage["session_cost_usd_micros"];
        // Before the total was kept, the cost on a run's last message was the session's total.
        if (typeof total === "number") sessionCost = total;
        else if (e.usage.cost_usd_micros > 0) sessionCost = e.usage.cost_usd_micros;
      }
      if (e.type !== "context") continue;
      if (e.kind === CLAUDE_SESSION_KIND) {
        sessionId = e.text;
        sessionCost = 0;
        continue;
      }
      // A wake prompt and a job's end are messages of this run; the rest is standing context.
      const message = e.kind === "wake" || e.kind === JOB_END_KIND;
      if (!message) latest.set(e.kind, e.text);
      if (inRun) thisRun.push(message ? e.text : `[${e.kind}]\n${e.text}`);
    }
    const alias = typeof m.options["model"] === "string" ? m.options["model"].replace(/^claude\//, "") : "default";
    const role = m.permission === "orchestrator" ? "lead" : "worker";
    const grant = access.mint(this.id, handle);
    const tools = boardToolSchemas(this, handle);
    const toolNames = tools.map((t) => t.name);
    // The board tools as Claude Code tools, from a plugin written for this member. A run's files go
    // to a folder of its own outside the home folder.
    const pluginDir = writeMemberPlugin(this.#pluginPath(handle), tools);
    const tmp = this.tmpOf(handle);
    const codeMode = cfg.codeMode ?? true;
    const checked = (cfg.permissionMode ?? CLAUDE_DEFAULT_PERMISSION_MODE) !== "bypassPermissions";
    const env = {
      [ENV_MEMBER_SOCKET]: access.socket,
      [ENV_MEMBER_TOKEN]: grant.token,
      [ENV_STRICT_TOOLS]: claudeRoleSwitch(cfg.strictTools, role) ? "1" : "0",
      DAEMON_BOARD: formatBoardId(this.id),
      DAEMON_MEMBER: handle,
      TMPDIR: tmp,
    };
    // Its Bash runs as a job of the daemon, with what Claude Code's own shell would have had.
    working.env = env;
    // Who it is goes in its first message, not in the briefing: members with the same tools then
    // share one system prompt, word for word. A session Claude Code compacted is told again.
    const identity = `[you]\n${memberIdentity(this.fold, handle)}`;
    const compacted = claudeSessionFresh(trace, run) === "compacted";
    const append = (event: Parameters<BoardStore["appendTrace"]>[2]): void => {
      this.#store.appendTrace(this.id, handle, event);
    };
    /** One Claude Code process; `input` is its first message whole. */
    const once = (resume: string | undefined, input: string): Promise<ClaudeRunResult> =>
      runClaude({
        command: cfg.command ?? "claude",
        permissionMode: cfg.permissionMode ?? CLAUDE_DEFAULT_PERMISSION_MODE,
        allowedTools: [...claudeAllowedTools(cfg), ...toolNames],
        // On for a lead and for a worker unless `[drivers.claude.deny_daemon_files]` turns one off.
        deniedTools: (cfg.denyDaemonFiles?.[role] ?? true) ? claudeDeniedTools(this.#deps.paths) : [],
        cwd: m.cwd,
        baseEnv: memberBaseEnv(),
        env,
        pluginDir,
        codeMode,
        ...(cfg.cacheTtl?.[role] !== undefined ? { cacheTtl: cfg.cacheTtl[role] } : {}),
        leanSession: claudeRoleSwitch(cfg.leanSession, role),
        ...(alias !== "default" ? { model: alias } : {}),
        ...(typeof m.options["effort"] === "string" ? { effort: m.options["effort"] } : {}),
        ...(resume !== undefined ? { sessionId: resume, sessionCostMicros: sessionCost } : {}),
        systemPrompt: `${memberPrompt(this.fold, handle, toolNames.includes("member_spawn"), "claude")}\n\n${claudeBriefing(tools, { codeMode, checked, shell: CLAUDE_SHELL_TOOLS })}`,
        input,
        processGroupsDir: this.#deps.paths.processGroupsDir,
        ...(cfg.resultGraceMs !== undefined ? { resultGraceMs: cfg.resultGraceMs } : {}),
        ...(cfg.frameHoldMs !== undefined ? { frameHoldMs: cfg.frameHoldMs } : {}),
        onFeed: (feed) => {
          working.feed = feed;
          this.#catchUp(handle, working);
        },
        signal,
        sink: {
          session: (id) => append({ type: "context", kind: CLAUDE_SESSION_KIND, text: id }),
          compacted: (c) =>
            append({
              type: "claude_compacted",
              run,
              ...(c.trigger !== undefined ? { trigger: c.trigger } : {}),
              ...(c.tokensBefore !== undefined ? { tokens_before: c.tokensBefore } : {}),
            }),
          assistant: (msg) =>
            append({ type: "assistant_message", run, model: msg.model, content: msg.content, usage: msg.usage, stop: msg.stop, ...(msg.id !== undefined ? { message_id: msg.id } : {}) }),
          toolResult: (r) =>
            append({
              type: "tool_result",
              call_id: r.callId,
              cell: 0,
              content: [{ type: "text", text: r.text.length > 40_000 ? `${r.text.slice(0, 40_000)}\n[... cut]` : r.text }],
              is_error: r.isError,
              ms: r.ms,
            }),
          // Its model is still writing: heard from, in memory only, so the silent-member check
          // counts from now. Nothing is written, and nobody is told.
          activity: () => this.#heard.set(handle, Date.now()),
        },
      });
    try {
      const given = thisRun.join("\n\n");
      let r = await once(sessionId, sessionId === undefined || compacted ? `${identity}\n\n${given}` : given);
      if (r.resumeFailed === true) {
        // Its session is gone: start a new one with the whole standing context, not only the changes.
        // What it is given again goes in the trace as rows of this run, after the start's record.
        // A frame written to the session that is gone was never read: the new one is written it again.
        working.feed = undefined;
        this.#unreadFrames(handle, working, "it is written to the new session");
        working.sent = working.to;
        const wake = thisRun.filter((t) => !t.startsWith("["));
        const standing = SESSION_KINDS.flatMap((kind) => {
          const text = latest.get(kind);
          return text === undefined ? [] : [{ kind, text }];
        });
        for (const c of standing) append({ type: "context", kind: c.kind, text: c.text });
        r = await once(undefined, [identity, ...standing.map((c) => `[${c.kind}]\n${c.text}`), ...wake].join("\n\n"));
      }
      // On hold until a little after the reset. A time already past is not one to wait for: a limit
      // that names it again would start run after run.
      const until = r.limitResetsMs !== undefined && (cfg.resumeAfterLimit ?? true) ? r.limitResetsMs + (cfg.resumeMarginMs ?? LIMIT_RESUME_MARGIN_MS) : 0;
      const hold = r.limited === true ? { hold: true, ...(until > Date.now() ? { holdUntil: until } : {}) } : {};
      return { reason: r.reason, ...(r.error !== undefined ? { error: r.error } : {}), ...hold };
    } finally {
      working.feed = undefined;
      this.#unreadFrames(handle, working, "it wakes the member again");
      grant.revoke();
    }
  }

  /**
   * Who may be given the desktop: a worker, given by the lead or the human (never by another worker),
   * run by Claude Code (which can look at screenshots), and only when `[desktop]` is on.
   */
  #checkDesktop(permission: Permission, owner: FoldMember | null, driver: Driver): void {
    if (permission === "orchestrator") {
      throw new BoardError("EINVALID", "the lead does not use the desktop itself: give it to a worker (member_spawn with desktop: true)");
    }
    if (owner !== null && owner.permission === "worker") {
      throw new BoardError("EPERM", "only the lead or the human can give a worker the desktop; ask your lead");
    }
    if (driver !== "claude") {
      throw new BoardError("EINVALID", 'for now only Claude Code members can use the desktop, since they can look at screenshots: use driver "claude"');
    }
    const desktop = this.#deps.desktop?.();
    const why = desktop === undefined ? "desktop control is not available in this daemon" : desktop.unavailable();
    if (why !== null) throw new BoardError("EINVALID", why);
  }

  /** The key a member holds the desktop by. */
  #desktopKey(handle: Handle): string {
    return `${formatBoardId(this.id)}/${handle}`;
  }

  /** Runs one desktop tool as `handle`, during its run, if it was given the desktop. */
  async desktopTool(handle: Handle, name: DesktopToolName, args: unknown): Promise<ToolOutcome> {
    const m = this.#activeMember(handle);
    if (m.options["desktop"] !== true) {
      throw new BoardError("EPERM", `@${handle} was not given the desktop; the lead gives it with member_spawn desktop: true`);
    }
    if (!this.#working.has(handle)) throw new BoardError("EPERM", "the desktop is used only during a run");
    const desktop = this.#deps.desktop?.();
    if (desktop === undefined) throw new BoardError("EINVALID", "desktop control is not available in this daemon");
    try {
      return { text: await desktop.act(this.#desktopKey(handle), `@${handle} on ${formatBoardId(this.id)}`, name, args), isError: false };
    } catch (err) {
      if (err instanceof DesktopError) throw new BoardError(err.code, err.message);
      throw err;
    }
  }

  /** A worker may start only workers on a strictly lower tier than its own model. */
  #checkTier(owner: FoldMember, childModel: string): void {
    const ownerModel = typeof owner.options["model"] === "string" ? owner.options["model"] : null;
    const mine = ownerModel === null ? null : this.#deps.modelTier(ownerModel);
    const theirs = this.#deps.modelTier(childModel);
    if (mine === null || theirs === null) {
      const unknown = theirs === null ? childModel : (ownerModel ?? "your model");
      throw new BoardError(
        "EPERM",
        `a worker may spawn only a lower-tier model, and ${unknown} has no known tier; ask your lead to spawn it instead`,
      );
    }
    if (theirs >= mine) {
      throw new BoardError(
        "EPERM",
        `a worker may spawn only a lower-tier model: ${childModel} is tier ${theirs} and yours (${ownerModel}) is tier ${mine}; pick a cheaper model or ask your lead`,
      );
    }
  }

  post(params: PostParams): PostReply {
    return this.#writePost(this.#checkPost(params));
  }

  /**
   * Checks a post against the rules and settles its thread and its wake list (trimmed, without
   * repeats and without the author). It throws what `post` refuses and writes nothing.
   */
  #checkPost(params: PostParams): CheckedPost {
    const { author } = params;
    this.#notArchived();
    const authorMember = author === HUMAN || author === SYSTEM ? null : this.#activeMember(author);
    const thread = this.resolveThread(params.thread);
    const body = params.body;
    if (body.trim() === "") throw new BoardError("EINVALID", "the post body is empty");
    // A client (the human's own session) posts where the human does: in any thread.
    if (authorMember !== null && authorMember.permission !== "client" && !this.fold.participates(thread.id, author)) {
      throw new BoardError(
        "EPERM",
        `@${author} is not a participant of #${thread.slug}; post where you participate, or ask a participant to wake you there`,
      );
    }

    const wake: Handle[] = [];
    for (const raw of params.wake ?? []) {
      const h = raw.trim().replace(/^@/, "");
      if (h === "" || wake.includes(h) || h === author) continue;
      if (h === HUMAN) {
        if (authorMember !== null && authorMember.permission === "worker") {
          throw new BoardError("EPERM", "a worker cannot wake human; wake your lead instead");
        }
      } else if (h !== ALL) {
        if (this.#retired(h) && this.fold.members.has(h)) {
          const next = successor(this.fold.members, h);
          throw new BoardError("EINVALID", `@${h} is retired and cannot be woken: ${next !== null ? `its successor is @${next}; wake that handle` : "spawn a fresh worker for new work"}`);
        }
        this.#activeMember(h);
      }
      wake.push(h);
    }
    if (params.replyTo !== undefined && params.replyTo !== null && !this.fold.posts.some((p) => p.seq === params.replyTo)) {
      throw new BoardError("EINVALID", `reply_to #${params.replyTo} is not a post on this board`);
    }
    const pinned = params.pinned === true;
    if (pinned && !(author === HUMAN || authorMember?.permission === "orchestrator" || authorMember?.permission === "client")) {
      throw new BoardError("EPERM", "only the lead or the human pins a post; ask your lead to pin it");
    }
    const supersedes = params.supersedes ?? null;
    if (supersedes !== null) this.#checkSupersede(author, authorMember, supersedes);
    return { author, authorMember, thread, body, wake, kind: params.kind ?? (author === SYSTEM ? "system" : "chat"), replyTo: params.replyTo ?? null, pinned, supersedes };
  }

  /**
   * Writes a checked post, then does what follows a post. `also` gives more events for the same
   * transaction, after the `posted` event and from its seq: the `later_fired` of a later post.
   */
  #writePost(post: CheckedPost, also?: (seq: BoardSeq) => readonly BoardEvent[]): PostReply {
    const { author, authorMember, thread, body, wake, pinned, supersedes } = post;
    const added = wake.filter((h) => h !== ALL && h !== HUMAN && !this.fold.participates(thread.id, h));
    // A post into an archived thread opens it again first. A post of the human's (or a client's)
    // into a thread that is open and not settled may be the answer that settles it: checked after.
    const reopens = thread.archived;
    const recheck = !reopens && (author === HUMAN || authorMember?.permission === "client") && !threadSettled(this.fold, thread.id);
    const events: BoardEvent[] = [
      ...(reopens ? [{ type: "thread_reopened", thread: thread.id } as const] : []),
      {
        type: "posted",
        thread: thread.id,
        author,
        kind: post.kind,
        body,
        wake,
        refs: parseMentions(body),
        reply_to: post.replyTo,
        origin: author === SYSTEM ? "system" : "explicit",
        ...(pinned ? { pinned: true } : {}),
        ...(supersedes !== null ? { supersedes } : {}),
      },
    ];
    const at = events.length - 1;
    // The seq the post gets is counted from the store's head: the fold's is behind it when the
    // log holds an event of a type this build does not know.
    if (also !== undefined) events.push(...also((this.#store.board(this.id)?.head_seq ?? this.fold.head) + events.length));
    const env = this.#commit(events)[at]!;
    this.#acted(author);
    if (recheck) this.#archiveIfSettled(thread.id);
    if (authorMember?.permission === "worker" && wake.length > 0) this.#wakeGuard(thread.id, author);
    return { seq: env.seq, thread: thread.id, woke: wake, added };
  }

  /** A post or a pass of `handle`: counted in its run, if it is in one (the empty-run guard). */
  #acted(handle: Handle): void {
    const working = this.#working.get(handle);
    if (working !== undefined) working.actions += 1;
  }

  /**
   * Refuses a supersede of post `old` by `author` that the rules do not allow. The post must be
   * there and not superseded yet. The human (or a client) supersedes any post. A worker supersedes
   * only its own posts, and not one the human pinned. The lead supersedes any other post: not one
   * the human wrote or pinned (rule B).
   */
  #checkSupersede(author: Handle, member: FoldMember | null, old: BoardSeq): void {
    const target = this.fold.postAt(old);
    if (target === undefined) throw new BoardError("EINVALID", `there is no post #${old} on ${formatBoardId(this.id)} to supersede`);
    if (target.superseded_by !== null) {
      throw new BoardError("EINVALID", `#${old} was already superseded by #${target.superseded_by}, and a superseded post is not superseded again: supersede #${target.superseded_by} instead`);
    }
    if (this.fold.isHumanLike(author)) return;
    if (member?.permission === "worker") {
      if (target.author !== author) throw new BoardError("EPERM", `a worker supersedes only its own posts, and #${old} is @${target.author}'s`);
      if (this.fold.humanPins.has(old)) throw new BoardError("EPERM", humanOnly(old, "pinned", "tell your lead what changed"));
      return;
    }
    this.#ruleB(target);
  }

  /** Rule B: what the human (or a client) wrote or pinned, only the human supersedes or unpins; a lead is told to ask the human. */
  #ruleB(target: PostView): void {
    if (this.fold.isHumanLike(target.author)) throw new BoardError("EPERM", humanOnly(target.seq, "wrote", ASK_HUMAN));
    if (this.fold.humanPins.has(target.seq)) throw new BoardError("EPERM", humanOnly(target.seq, "pinned", ASK_HUMAN));
  }

  /**
   * Pins post `target` into the board's dossier, or unpins it, as `by`: the lead, the human or a
   * client. A pin by the human or a client makes the pin theirs. The lead pins any post, the
   * human's included, and unpins any but one the human wrote or pinned (rule B). A superseded post
   * is neither pinned nor unpinned.
   */
  pin(by: Handle, target: BoardSeq, pinned: boolean): { seq: BoardSeq; target: BoardSeq; pinned: boolean } {
    this.#notArchived();
    const member = by === HUMAN ? null : this.#activeMember(by);
    if (member !== null && member.permission === "worker") throw new BoardError("EPERM", "only the lead or the human pins or unpins a post; ask your lead");
    const post = this.fold.postAt(target);
    if (post === undefined) throw new BoardError("EINVALID", `there is no post #${target} on ${formatBoardId(this.id)}`);
    if (post.superseded_by !== null) {
      const instead = pinned ? `: pin #${post.superseded_by} instead` : "";
      throw new BoardError("EINVALID", `#${target} was superseded by #${post.superseded_by}, and a superseded post is neither pinned nor unpinned${instead}`);
    }
    if (!pinned && !this.fold.isHumanLike(by)) this.#ruleB(post);
    const env = this.#commit([{ type: "pin_changed", target, pinned, by }]).at(-1)!;
    return { seq: env.seq, target, pinned };
  }

  /**
   * Sets a later post, as `by` (the human): `body` is posted in `thread`, waking `wake`, at `dueMs`
   * (ms since the epoch), and with `everyMs` again at every interval after that. The thread and the
   * wake list are checked now, by the rules of a post made now, and stored as settled; the post is
   * checked again when it is made (`#fireLaters`). A board holds at most `LATER_MAX` open ones, and
   * one repeats at most once a minute. Returns its number and its first slot.
   */
  later(params: { by: Handle; thread: number | string; body: string; wake?: readonly string[]; dueMs: number; everyMs?: number | null }): { later: number; due_ms: number } {
    const post = this.#checkPost({ author: params.by, thread: params.thread, body: params.body, wake: params.wake ?? [] });
    const everyMs = params.everyMs ?? null;
    if (!Number.isSafeInteger(params.dueMs) || params.dueMs < 0) {
      throw new BoardError("EINVALID", "`due_ms` is a time in ms since the epoch: a whole number, 0 or above");
    }
    if (everyMs !== null && (!Number.isSafeInteger(everyMs) || everyMs < LATER_EVERY_MIN_MS)) {
      throw new BoardError("EINVALID", `a later post repeats at most once a minute: \`every_ms\` is a whole number, ${LATER_EVERY_MIN_MS} or above`);
    }
    const board = formatBoardId(this.id);
    if (this.fold.laters.size >= LATER_MAX) {
      throw new BoardError("EINVALID", `${board} has ${LATER_MAX} open later posts, the most a board holds; cancel one first (daemon later cancel ${board} <n>)`);
    }
    const later = this.fold.lastLater + 1;
    this.#commit([{ type: "later_set", later, thread: post.thread.id, body: post.body, wake: post.wake, due_ms: params.dueMs, every_ms: everyMs, by: params.by }]);
    return { later, due_ms: params.dueMs };
  }

  /** The open later posts, soonest first: each with the slot it is due at next. */
  laters(): LaterView[] {
    return [...this.fold.laters.values()]
      .sort((a, b) => a.next_ms - b.next_ms || a.id - b.id)
      .map((l) => ({
        board: this.id,
        later: l.id,
        thread: l.thread,
        slug: this.fold.threads.get(l.thread)?.slug ?? `t${l.thread}`,
        body: l.body,
        wake: [...l.wake],
        due_ms: l.next_ms,
        every_ms: l.every_ms,
        by: l.by,
      }));
  }

  /**
   * Cancels open later post `later`, as `by`. On an archived board too: there it is the only way to
   * keep one from being posted at the restore. A number that was never given, or whose later post
   * is over, is refused, and the refusal says which.
   */
  cancelLater(by: Handle, later: number): void {
    if (!this.fold.laters.has(later)) {
      const board = formatBoardId(this.id);
      const ended = this.fold.endedLaters.get(later);
      if (ended === undefined) throw new BoardError("ENOTFOUND", `no later post ${later} on ${board}; daemon later ${board} lists the open ones`);
      throw new BoardError("EINVALID", ended === "posted" ? `later post ${later} on ${board} is finished: it was posted` : `later post ${later} on ${board} was cancelled already`);
    }
    this.#commit([{ type: "later_cancelled", later, by }]);
  }

  /**
   * Makes a topic thread, as `by`: a lead, a worker, a client, or the human, who has a client's
   * rights. A worker makes only a thread with explicit participants (`all` rooms are the lead's).
   * The slug is `[a-z0-9][a-z0-9_-]{0,31}` and new on the board (`main` and `general` are taken). An
   * explicit list puts the creator first, unless it is the human, and leaves out `human` (who is in
   * every thread) and repeats; any other handle must be an active member. A blank title is none.
   */
  createThread(by: Handle, params: { slug: string; title?: string | null; participants: Participants }): ThreadInfo {
    this.#notArchived();
    const member = by === HUMAN ? null : this.#activeMember(by);
    const permission = member?.permission ?? "client";
    if (permission === "worker" && params.participants === ALL) {
      throw new BoardError("EPERM", "a worker creates only threads with explicit participants (`all` rooms are the lead's)");
    }
    const slug = params.slug;
    if (!isThreadSlug(slug)) throw new BoardError("EINVALID", `invalid thread slug \`${slug}\`: must match [a-z0-9][a-z0-9_-]{0,31}`);
    if (this.fold.threadBySlug(slug) !== undefined) throw new BoardError("EINVALID", `thread \`${slug}\` already exists on board ${formatBoardId(this.id)}`);
    let participants: Participants = ALL;
    if (params.participants !== ALL) {
      // `human` is in every thread; any other creator (a client too) is listed, so it stays in the thread it made.
      const handles: Handle[] = by === HUMAN ? [] : [by];
      for (const h of params.participants) {
        if (h === HUMAN || handles.includes(h)) continue;
        const m = this.fold.members.get(h);
        if (m === undefined || m.retired !== null) throw new BoardError("EINVALID", `unknown participant @${h}; ${this.#activeHandlesHint()}`);
        handles.push(h);
      }
      participants = handles;
    }
    const title = params.title?.trim() || null;
    const id = Math.max(0, ...this.fold.threads.keys()) + 1;
    this.#commit([{ type: "thread_created", thread: id, slug, title, created_by: by, participants }]);
    return threadInfo(this.fold.threads.get(id)!);
  }

  /**
   * Renames a thread (`title`: trimmed, and a blank or null one clears it) or archives it
   * (`archived`; false opens it again), as `by`. A lead, a client and the human change any thread; a
   * worker only one it created. `#main` and `#general` cannot be archived. Neither checks whether the
   * thread is already in that state.
   */
  updateThread(by: Handle, ref: number | string, change: { title?: string | null; archived?: boolean }): ThreadInfo {
    this.#notArchived();
    const member = by === HUMAN ? null : this.#activeMember(by);
    const thread = this.resolveThread(ref);
    if (member !== null && member.permission === "worker" && thread.created_by !== by) {
      throw new BoardError("EPERM", `a worker may rename or archive only threads it created; t${thread.id} was created by @${thread.created_by}`);
    }
    if ((thread.id === MAIN_THREAD || thread.id === GENERAL_THREAD) && change.archived === true) {
      throw new BoardError("EINVALID", `cannot archive the built-in thread t${thread.id}`);
    }
    const events: BoardEvent[] = [];
    if (change.title !== undefined) events.push({ type: "thread_renamed", thread: thread.id, title: change.title?.trim() || null });
    if (change.archived !== undefined) events.push({ type: change.archived ? "thread_archived" : "thread_reopened", thread: thread.id });
    this.#commit(events);
    return threadInfo(this.fold.threads.get(thread.id)!);
  }

  /** The active handles, as a refused participant is told them: `@human` first, then the members in order of their handles. */
  #activeHandlesHint(): string {
    const handles = this.fold
      .activeMembers()
      .map((m) => m.handle)
      .filter((h) => h !== HUMAN)
      .sort();
    return `active handles: ${["@human", ...handles.map((h) => `@${h}`)].join(", ")}`;
  }

  /**
   * Two workers waking each other forever. Checked after each worker post that wakes someone: once
   * the thread's streak (`guardStreak`) is `WAKE_GUARD_STREAK`, a system post there wakes the
   * author's lead, and nobody else. The notice ends the streak itself, so a loop that goes on tells
   * the lead again every `WAKE_GUARD_STREAK` posts. An author with no lead brings no notice, and the
   * next waking post is checked again.
   */
  #wakeGuard(thread: number, author: Handle): void {
    if (guardStreak(this.fold, thread) < WAKE_GUARD_STREAK) return;
    const lead = this.#firstLead(author);
    if (lead === null) return;
    const slug = this.fold.threads.get(thread)?.slug ?? `t${thread}`;
    this.post({
      author: SYSTEM,
      thread,
      body: `[wake-guard] ${WAKE_GUARD_STREAK} agent-to-agent wakes in a row in #${slug} with no post from the lead or the human. @${lead}: check whether this exchange is converging; any post of yours here resets the count.`,
      wake: [lead],
    });
  }

  /** The first orchestrator up `handle`'s owner chain, when it is not retired; otherwise null. */
  #firstLead(handle: Handle): Handle | null {
    const first = this.fold.ownerChain(handle).find((h) => this.fold.members.get(h)?.permission === "orchestrator");
    return first !== undefined && this.fold.members.get(first)?.retired === null ? first : null;
  }

  /**
   * Who may retire `target`: the human, the system and a client retire anyone; a lead or a worker
   * only a worker it owns, its own workers and theirs.
   */
  #mayRetire(by: Handle, target: FoldMember): boolean {
    if (by === HUMAN || by === SYSTEM) return true;
    const m = this.fold.members.get(by);
    if (m === undefined) return false;
    if (m.permission === "client") return true;
    return target.permission === "worker" && this.fold.ownerChain(target.handle).includes(by);
  }

  /**
   * Retires `handle` as `by`, with every active member below it (`#retire`). A member in a run is
   * stopped at once, and its retire says "killed". `by` must be the human, a client, or a member up
   * the owner chain of a worker. Returns every handle retired, `handle` last; none when it was retired
   * already.
   */
  async retire(handle: Handle, by: Handle): Promise<Handle[]> {
    const target = this.fold.members.get(handle);
    if (target === undefined) throw new BoardError("ENOTFOUND", `no member @${handle} on ${formatBoardId(this.id)}`);
    if (!this.#mayRetire(by, target)) {
      throw new BoardError(
        "EPERM",
        target.permission === "worker" ? `@${by} does not own @${handle} and cannot retire it` : `@${by} cannot retire @${handle}: only the human retires ${target.permission === "orchestrator" ? "a lead" : "a client"}`,
      );
    }
    if (target.retired !== null) return [];
    return this.#retire(handle, by, this.#working.has(handle) ? "killed" : "done");
  }

  /**
   * Retires `handle` with `reason`, and every active member below it, deepest first, each "killed"
   * when it is in a run and "done" when not. The log first: their `member_retired` and one system
   * note, which wakes nobody, in the thread of the newest post `handle` wrote or was woken by, in one
   * transaction. Then nothing of them is left running: their runs are stopped and their jobs, waited
   * for or not, side by side. Then their worktrees go when clean and merged. Returns every handle
   * retired, `handle` last.
   */
  async #retire(handle: Handle, by: Handle, reason: RetireReason): Promise<Handle[]> {
    const target = this.fold.members.get(handle);
    if (target === undefined || target.retired !== null) return [];
    const children = this.fold.subtree(handle);
    const order = [...children, handle];
    const events: BoardEvent[] = children.map((h) => ({ type: "member_retired", handle: h, by, reason: this.#working.has(h) ? "killed" : "done" }));
    events.push({ type: "member_retired", handle, by, reason });
    const note = retireNote(handle, by, reason, children.length, this.idleWindowMs);
    events.push({ type: "posted", thread: this.#latestThread(handle), author: SYSTEM, kind: "system", body: note, wake: [], refs: parseMentions(note), reply_to: null, origin: "system" });
    this.#commit(events);
    // The topic threads they were in are put away once nothing in them is open.
    const threads = [...this.fold.threads.values()].filter((t) => t.participants !== ALL && order.some((h) => t.participants.includes(h)));
    for (const t of threads) this.#archiveIfSettled(t.id);
    const runs = order.flatMap((h) => {
      const w = this.#working.get(h);
      return w === undefined ? [] : [w];
    });
    for (const w of runs) w.controller.abort();
    // The jobs are stopped while the runs stop: a job that ignores SIGTERM takes its whole grace,
    // and one stop after the other would add the graces up. Then whatever a run started while it
    // was being stopped.
    const scope = formatBoardId(this.id);
    const theirs = (j: Job): boolean => j.scope === scope && order.includes(j.owner);
    await Promise.all([...runs.map((w) => w.settled), this.#deps.jobs.stopWhere(theirs, by, "its member was retired")]);
    await this.#deps.jobs.stopWhere(theirs, by, "its member was retired");
    await this.#tidyAfterRetire(order, by);
    return order;
  }

  /** The thread of the newest post `handle` wrote or that names it in `wake`, of those not archived; #general when there is none. */
  #latestThread(handle: Handle): number {
    for (let i = this.fold.posts.length - 1; i >= 0; i--) {
      const p = this.fold.posts[i]!;
      if (this.fold.threads.get(p.thread)?.archived === true) continue;
      if (p.author === handle || p.wake.includes(handle)) return p.thread;
    }
    return GENERAL_THREAD;
  }

  /**
   * A job's end whose owner is retired, when the job ended by itself or while the daemon was down: it
   * is owed also to the first active member up the owner chain, past retired ones, since its owner
   * will not read it. A job that was stopped (with its member, by someone, at its time limit) is told
   * only to the members it names.
   */
  #routeJobEnd(e: JobEndedEvent): JobEndedEvent {
    if (e.ended === "stopped" || e.ended === "timed_out") return e;
    const owner = this.fold.members.get(e.owner);
    if (owner === undefined || owner.retired === null) return e;
    const boss = this.#activeOwnerOf(e.owner);
    if (boss === null || e.owed.includes(boss)) return e;
    return { ...e, owed: [...e.owed, boss] };
  }

  /** A client follows `handle`'s trace until the returned function is called: it is not retired for being idle meanwhile. */
  follow(handle: Handle): () => void {
    this.#followers.set(handle, (this.#followers.get(handle) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const n = (this.#followers.get(handle) ?? 1) - 1;
      if (n > 0) this.#followers.set(handle, n);
      else this.#followers.delete(handle);
    };
  }

  /** How long a worker is idle before the system retires it. */
  get idleWindowMs(): number {
    return this.#deps.idleRetireMs ?? IDLE_RETIRE_MS;
  }

  /** The folder the `js` tool loads QuickJS from; undefined: where it is installed. */
  get quickjs(): string | undefined {
    return this.#deps.quickjs;
  }

  /** How long a member in a run is silent before its owner is told. */
  get healthWindowMs(): number {
    return this.#deps.healthStallMs ?? HEALTH_STALL_MS;
  }

  /** Whether a job that `handle` started or joined is still running. */
  #runsJob(handle: Handle): boolean {
    return [...this.fold.jobs.values()].some((j) => j.owner === handle || j.joined.includes(handle));
  }

  /** Everything for `handle` after its cursor, a hold or not. */
  #unreadOf(handle: Handle): Deliverable[] {
    const out: Deliverable[] = [];
    for (let i = this.#since(this.#store.cursor(this.id, handle)); i < this.#log.length; i++) {
      const d = deliverable(handle, this.#log[i]!, this.fold);
      if (d !== null) out.push(d);
    }
    return out;
  }

  /** What `m` is judged by for an idle retire at `now`; `unread` holds what is after each member's cursor. */
  #idleFacts(m: FoldMember, now: number, unread: (h: Handle) => Deliverable[]): IdleFacts {
    const h = m.handle;
    const window = this.idleWindowMs;
    let topicMs: number | null = null;
    for (let i = this.fold.posts.length - 1; i >= 0; i--) {
      const p = this.fold.posts[i]!;
      if (now - p.at_ms >= window) break; // only the window matters
      if (p.thread === MAIN_THREAD || p.thread === GENERAL_THREAD) continue;
      if (p.author === h || p.wake.includes(h)) {
        topicMs = now - p.at_ms;
        break;
      }
    }
    const members = [...this.fold.members.values()];
    return {
      eligible: m.retired === null && m.permission === "worker" && m.driver !== null,
      busy: this.#working.has(h),
      quietMs: now - Math.max(this.#loadedAt, this.#heard.get(h) ?? 0),
      topicMs,
      pending: unread(h).length > 0 || this.#delays.has(h),
      wait: this.fold.waits.has(h) || [...this.fold.waits.values()].some((w) => w.members.includes(h)),
      liveChild: members.some((c) => c.owner === h && c.retired === null),
      job: this.#runsJob(h),
      // A cursor passes a post only when a run settles: a post still after a working reviewer's
      // cursor is one it has not finished answering.
      awaitsReply: members.some((x) => x.handle !== h && x.retired === null && x.permission !== "client" && unread(x.handle).some((d) => d.from === h)),
      openAlert: this.#openAlert(h),
      followed: (this.#followers.get(h) ?? 0) > 0,
      later: [...this.fold.laters.values()].some((l) => l.wake.includes(h)),
    };
  }

  /** Whether a `[wake-guard]` or `[health]` post wakes `handle` in a thread it has not posted in since. */
  #openAlert(handle: Handle): boolean {
    const answered = new Set<number>();
    for (let i = this.fold.posts.length - 1; i >= 0; i--) {
      const p = this.fold.posts[i]!;
      if (p.author === handle) answered.add(p.thread);
      else if (p.author === SYSTEM && !answered.has(p.thread) && /^\[(wake-guard|health)\]/.test(p.body) && p.wake.includes(handle)) return true;
    }
    return false;
  }

  /**
   * Retires, as the system and with reason "idle", every worker that has been idle for the window
   * with nothing holding it (`isIdle`). Not while the daemon stops or drains for a restart, nor on an
   * archived board. Returns the handles retired.
   */
  async retireIdle(now = Date.now()): Promise<Handle[]> {
    if (this.#stopping || this.#draining || this.fold.archived) return [];
    const memo = new Map<Handle, Deliverable[]>();
    const unread = (h: Handle): Deliverable[] => {
      let d = memo.get(h);
      if (d === undefined) memo.set(h, (d = this.#unreadOf(h)));
      return d;
    };
    const idle = this.fold.activeMembers().filter((m) => isIdle(this.#idleFacts(m, now, unread), this.idleWindowMs));
    const out: Handle[] = [];
    for (const m of idle) out.push(...(await this.#retire(m.handle, SYSTEM, "idle")));
    return out;
  }

  /**
   * The silent-member check, at `now`: each member in a run that nothing has been heard from for the
   * window (`HEALTH_STALL_MS`; since this daemon loaded the board at the earliest) gets one
   * `[health]` post, which wakes only its owner. A member with a job of its own still running, one it
   * started or joined, is not reported: it is waiting, not silent. A member is reported again only
   * after it has been heard from and then silent for another window. Not while the daemon stops, nor
   * on an archived board. Returns the handles reported.
   */
  reportSilent(now = Date.now()): Handle[] {
    if (this.#stopping || this.fold.archived) return [];
    const window = this.healthWindowMs;
    const out: Handle[] = [];
    for (const [handle, working] of [...this.#working]) {
      const m = this.fold.members.get(handle);
      if (m === undefined || m.retired !== null) continue;
      const since = Math.max(this.#loadedAt, this.#heard.get(handle) ?? 0);
      if (now - since < window || this.#silentSince.get(handle) === since || this.#runsJob(handle)) continue;
      this.#silentSince.set(handle, since);
      this.#health(m, working.first, `@${handle} has been working with no activity for ${windowText(window)}`);
      out.push(handle);
    }
    return out;
  }

  /** Archives topic thread `thread` once `threadSettled` holds: its workers are retired and nothing in it waits on the human. */
  #archiveIfSettled(thread: number): void {
    if (threadSettled(this.fold, thread)) this.#commit([{ type: "thread_archived", thread }]);
  }

  /** The first active member up `handle`'s owner chain, walking through retired ones; null when there is none, or it is a client that cannot be woken. */
  #activeOwnerOf(handle: Handle): Handle | null {
    for (const h of this.fold.ownerChain(handle)) {
      const m = this.fold.members.get(h);
      if (m === undefined) return null;
      if (m.retired === null) return m.permission === "client" && m.driver === null ? null : h;
    }
    return null;
  }

  // ------------------------------------------------------------ recovery

  /**
   * Closes every run a crash left open: unanswered calls get an error result and the run settles
   * `interrupted` without moving the cursor. Safe to run again: it only adds what is missing.
   *
   * It also records the end of every job the log shows as running: with the daemon gone, none of
   * them is. `swept` is what the start-up sweep found of each: a job whose leader was still there
   * was stopped just now; one whose leader was gone ended while nobody watched, so how is not
   * known. Each end is an event of its own, with the last lines of the job's log.
   */
  recover(swept: readonly SweptJob[] = []): { interrupted: Handle[]; jobs: number[] } {
    const scope = formatBoardId(this.id);
    const jobs: number[] = [];
    for (const job of [...this.fold.jobs.values()]) {
      const found = swept.find((s) => s.scope === scope && s.id === job.id);
      const stoppedNow = found?.leaderAlive === true;
      // A stop that was recorded before the daemon went down is still the reason: it had begun.
      const ended = job.stop !== null ? (job.stop.timeout ? "timed_out" : "stopped") : stoppedNow ? "stopped" : "lost";
      const reason =
        job.stop !== null
          ? job.stop.reason
          : stoppedNow
            ? "the daemon was restarted while it ran"
            : "the daemon was not running when it ended, so how it ended is not known";
      this.#store.appendBoard(this.id, [
        this.#routeJobEnd({
          type: "job_ended",
          job: job.id,
          owner: job.owner,
          command: job.command,
          cwd: job.cwd,
          ended,
          exit_code: null,
          signal: null,
          stopped_by: job.stop?.by ?? (stoppedNow ? SYSTEM : null),
          reason,
          // Known only for one that ran until now.
          ms: stoppedNow ? Math.max(0, Date.now() - job.spawned_ms) : null,
          tail: lastLines(job.log),
          log: existsSync(job.log) ? job.log : null,
          delivered_to: [],
          // Nobody was given anything: everyone the job concerned is told that it died, the
          // starter of a job that was still waited for as well (its run is picked up again).
          owed: [...new Set([job.owner, ...job.joined])],
          remained: found?.remained ?? [],
        }),
      ]);
      jobs.push(job.id);
    }
    const interrupted: Handle[] = [];
    for (const m of this.fold.members.values()) {
      const trace = this.#store.traceEnvelopes(this.id, m.handle);
      const open = openRun(trace);
      if (open === null) continue;
      for (const callId of open.unanswered) {
        this.#store.appendTrace(this.id, m.handle, {
          type: "tool_result",
          call_id: callId,
          cell: 0,
          content: [{ type: "text", text: INTERRUPTED_TEXT }],
          is_error: true,
          ms: 0,
        });
      }
      this.#store.appendTrace(this.id, m.handle, { type: "run_settled", run: open.run, reason: "interrupted" });
      interrupted.push(m.handle);
    }
    // A check of the branches that the daemon's end cut: its commands were stopped with the
    // daemon's other jobs, and nobody would be told. Its end is written now, as interrupted.
    const cut = this.fold.openCheck;
    if (cut !== null) this.#store.appendBoard(this.id, this.#branchCheckEnd(cut.by, cut.command, [], true));
    return { interrupted, jobs };
  }

  /**
   * What a restart cuts on this board now, for the note it leaves the next daemon: each member in a
   * run, with the run's number, and each with a job it started still running, with those jobs.
   */
  restartCuts(): RestartCut[] {
    const out: RestartCut[] = [];
    for (const m of this.fold.activeMembers()) {
      const run = this.#working.get(m.handle)?.run ?? null;
      const jobs = [...this.fold.jobs.values()]
        .filter((j) => j.owner === m.handle)
        .map((j) => j.id)
        .sort((a, b) => a - b);
      if (run !== null || jobs.length > 0) out.push({ board: this.id, handle: m.handle, run, jobs });
    }
    return out;
  }

  // ------------------------------------------------------------ scheduling and runs

  /**
   * Wakes every idle member with something pending, then ends the waits that are met or out of
   * time. Coalesced: runs once per tick.
   *
   * A member with an armed wait is not woken by posts of the members it waits for alone: they stay
   * in the log until the wait ends. Anything else that is waiting for it (a human or system post, a
   * job's end, a post by a member it does not wait for) ends the wait and starts its run.
   *
   * While the daemon drains for a restart it does nothing: no run starts, and what would wake a
   * member stays in the log for the next daemon.
   */
  schedule(): void {
    if (this.#scheduled || this.#stopping) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      if (this.#stopping || this.#draining || this.fold.archived || this.#removing !== null) return;
      // A budget that is spent holds every new run back; what would wake a member stays in the log.
      const budget = this.#budget();
      if (budget?.held === true) {
        this.#delays.clear();
        this.#deps.slots?.keep(this.id, []);
        if (this.#heldBack().length > 0) this.#tellBudget(budget);
        this.#checkWaits();
        this.#lookDone();
        return;
      }
      /** Members ready to run that found no slot free. */
      const queued: Handle[] = [];
      for (const h of [...this.#delays.keys()]) if (this.fold.members.get(h)?.retired !== null) this.#delays.delete(h);
      for (const m of this.fold.activeMembers()) {
        if (m.permission === "client" || this.#working.has(m.handle)) {
          this.#delays.delete(m.handle);
          continue;
        }
        const pending = this.#pending(m.handle);
        if (pending.length === 0) {
          this.#delays.delete(m.handle);
          continue;
        }
        const wait = this.fold.waits.get(m.handle);
        // The end of an earlier wait is told at once, and leaves this one armed.
        const told = pending.find((d) => d.wait !== undefined);
        if (wait !== undefined) {
          if (pending.some((d) => d.wait === undefined && !heldBy(wait, d, this.fold))) {
            this.#endWait(m.handle, "woken", wait);
          } else if (told === undefined) {
            this.#delays.delete(m.handle);
            continue;
          }
        }
        // Posts by agents alone wait for the burst to end; anything else starts the run now.
        // One that waits for a slot was ready already.
        if (!pending.some((d) => immediate(d, this.fold)) && this.#deps.slots?.waits(this.id, m.handle) !== true && !this.#delayOver(m.handle, pending.at(-1)!.seq)) continue;
        this.#delays.delete(m.handle);
        if (this.#deps.slots?.take(this.id, m.handle) === false) {
          queued.push(m.handle);
          continue;
        }
        this.#start(m, told ?? pending[0]!);
      }
      this.#deps.slots?.keep(this.id, queued);
      this.#checkWaits();
      this.#lookDone();
    });
  }

  /** What is waiting to be told to `handle`: every deliverable after its cursor (and after its hold, if any). */
  #pending(handle: Handle): Deliverable[] {
    const after = Math.max(this.#store.cursor(this.id, handle), this.#holds.through(handle));
    const out: Deliverable[] = [];
    for (let i = this.#since(after); i < this.#log.length; i++) {
      const d = deliverable(handle, this.#log[i]!, this.fold);
      if (d !== null) out.push(d);
    }
    return out;
  }

  /**
   * True once the delay of `handle`'s wake by agent posts is over. The first call opens it: due a
   * delay after now. A later post moves it to a delay after then, but never past the upper bound
   * counted from the first. Now is the monotonic clock's (`#delays`).
   */
  #delayOver(handle: Handle, last: BoardSeq): boolean {
    const now = performance.now();
    const ms = this.#deps.agentWakeDelayMs ?? AGENT_WAKE_DELAY_MS;
    const max = this.#deps.agentWakeDelayMaxMs ?? AGENT_WAKE_DELAY_MAX_MS;
    const d = this.#delays.get(handle);
    if (d === undefined) {
      this.#delays.set(handle, { first: now, due: now + Math.min(ms, max), last });
      return false;
    }
    if (last > d.last) {
      d.due = Math.min(now + ms, d.first + max);
      d.last = last;
    }
    return now >= d.due;
  }

  /** The index in the log of the first envelope after `seq`. */
  #since(seq: BoardSeq): number {
    let lo = 0;
    let hi = this.#log.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.#log[mid]!.seq <= seq) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /**
   * True when `handle` has stopped, as a wait counts it: it is retired (or no member), or it is in
   * no run and nothing is waiting to start one. A member on hold until a time has not stopped: it
   * goes on by itself.
   */
  #stopped(handle: Handle): boolean {
    const m = this.fold.members.get(handle);
    if (m === undefined || m.retired !== null) return true;
    if (this.#working.has(handle)) return false;
    if (m.permission === "client") return true;
    return this.#holds.resumesAt(handle) === null && this.#pending(handle).length === 0;
  }

  /**
   * Ends each armed wait whose members have all stopped (`met`) or whose time limit has passed
   * (`timed_out`), each once: its end is a board event, which the fold drops the wait for. Then
   * makes the later posts that are due, and sets the timer for the next limit or slot.
   */
  #checkWaits(): void {
    const now = Date.now();
    for (const [handle, wait] of [...this.fold.waits]) {
      const working = wait.members.filter((h) => !this.#stopped(h));
      if (working.length === 0) this.#endWait(handle, "met", wait);
      else if (wait.deadline !== null && now >= wait.deadline) this.#endWait(handle, "timed_out", wait, working);
    }
    this.#fireLaters();
    this.#setTimer();
  }

  #endWait(handle: Handle, why: WaitEnd, wait: FoldWait, working: readonly Handle[] = []): void {
    this.#commit([{ type: "wait_ended", member: handle, why, members: [...wait.members], working: [...working] }]);
  }

  /**
   * Makes each open later post whose slot has come, soonest first: the post a human would make now
   * with the stored thread, text and wake list, by the same checks and the same path
   * (`#checkPost`, `#writePost`), so it wakes and reopens a thread as any post does. The `posted`
   * event and its `later_fired` are one write. It is made once, for the latest slot that has passed
   * (`laterSlot`): the slots missed while no daemon ran or the board was archived are skipped. The
   * wall clock is read here, so a timer that a change of the clock brought early makes nothing.
   *
   * One the rules refuse now (a member it wakes has retired) is cancelled, and the human is told
   * why (`#cancelUnposted`). One whose write fails stays open and is tried again (`LATER_RETRY_MS`).
   */
  #fireLaters(): void {
    const now = Date.now();
    const due = [...this.fold.laters.values()].filter((l) => l.next_ms <= now).sort((a, b) => a.next_ms - b.next_ms || a.id - b.id);
    for (const l of due) {
      const slot = laterSlot(l, now);
      if (slot === null) continue;
      try {
        try {
          this.#writePost(this.#checkPost({ author: l.by, thread: l.thread, body: l.body, wake: l.wake }), (post) => [{ type: "later_fired", later: l.id, slot_ms: slot, post }]);
        } catch (err) {
          if (!(err instanceof BoardError)) throw err;
          this.#cancelUnposted(l, err.message);
        }
      } catch (err) {
        this.#deps.logMessage(`${formatBoardId(this.id)}: could not post later ${l.id}: ${describe(err)}`);
      }
    }
  }

  /**
   * A later post that the rules refuse when its time comes: it is cancelled by the system, and a
   * `[later]` post in #general tells the human which and why, in one transaction. The post does not
   * carry its text, which may be of a thread that not everyone is in; the `later_set` event has it.
   */
  #cancelUnposted(l: FoldLater, why: string): void {
    const slug = this.fold.threads.get(l.thread)?.slug ?? `t${l.thread}`;
    const body = `[later] Later post ${l.id} for #${slug} could not be posted and was cancelled: ${why}\nTo have it again, set a new one with \`daemon post\`.`;
    this.#commit([
      { type: "later_cancelled", later: l.id, by: SYSTEM },
      { type: "posted", thread: GENERAL_THREAD, author: SYSTEM, kind: "system", body, wake: [HUMAN], refs: parseMentions(body), reply_to: null, origin: "system" },
    ]);
  }

  /**
   * Sets the board's timer for the earliest time limit of a wait, end of a timed hold, slot of a
   * later post or end of a delay: each ends at its time even when nothing else happens. Each is
   * measured on its own clock: a wait's time limit, a hold's end and a later post's slot, which the
   * log stores so that they hold across a restart, against the wall clock; a delay's end,
   * in memory only, against the monotonic clock. When the timer fires, `#checkWaits` and
   * `#delayOver` read their own clocks, so a time limit that a change of the wall clock made fire
   * early or late is checked again then, and the timer set again for what is left.
   */
  #setTimer(): void {
    let wall = Infinity;
    for (const w of this.fold.waits.values()) if (w.deadline !== null) wall = Math.min(wall, w.deadline);
    const holds = this.#holds.next(this.fold.activeMembers().map((m) => m.handle).filter((h) => !this.#working.has(h)));
    wall = Math.min(wall, holds.at);
    if (holds.lapsed) this.schedule();
    // A later post that the pass just before this left due is looked at again after a pause.
    const now = Date.now();
    for (const l of this.fold.laters.values()) wall = Math.min(wall, l.next_ms > now ? l.next_ms : now + LATER_RETRY_MS);
    let mono = Infinity;
    for (const d of this.#delays.values()) mono = Math.min(mono, d.due);
    // With a later post open the timer is short (`LATER_CHECK_MS`), so the slot is not missed by
    // the time a suspended machine did not count. A timer set before the later post, for a time
    // limit that is hours away, is not short: it is set again, although its time has not changed.
    const short = this.fold.laters.size > 0;
    if (wall === this.#timerAt.wall && mono === this.#timerAt.mono && short === this.#timerAt.short) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#timerAt = { wall, mono, short };
    if ((wall === Infinity && mono === Infinity) || this.#stopping) return;
    // The earlier of the two, each from its own clock's now. A timer longer than Node's limit would
    // fire at once; one that fires early only sets the next.
    const ms = Math.min(wall - Date.now(), mono - performance.now());
    const most = short ? LATER_CHECK_MS : 2 ** 31 - 1;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#timerAt = NO_TIMER;
      this.schedule();
    }, Math.min(Math.max(0, ms), most));
    this.#timer.unref();
  }

  #stopTimer(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#timerAt = NO_TIMER;
  }

  /**
   * `board_pass` of `handle`, in its run: it settles its wake without a post. With `wait`, it waits
   * for those members: until all of them have stopped, or `timeout` ms have passed, it is not woken by
   * their posts alone. A plain pass ends an armed wait; a new one replaces it. The run's cursor moves
   * when the run settles, as for any run. With `retire` (a worker only, never with `wait`), the
   * member retires as its run settles, so that its trace and cost are whole, unless work for it
   * arrives first (`#retireWanted`); outside a run it retires at once. Returns what the member is told.
   * A pass made is counted in the member's run (the empty-run guard).
   */
  async pass(handle: Handle, wait?: { members: readonly string[]; timeout?: number }, retire = false): Promise<string> {
    const told = await this.#pass(handle, wait, retire);
    this.#acted(handle);
    return told;
  }

  async #pass(handle: Handle, wait: { members: readonly string[]; timeout?: number } | undefined, retire: boolean): Promise<string> {
    this.#notArchived();
    const me = this.#activeMember(handle);
    const armed = this.fold.waits.get(handle);
    const list = (hs: readonly Handle[]): string => hs.map((h) => `@${h}`).join(", ");
    if (retire) {
      if (me.permission !== "worker") throw new BoardError("EPERM", "only a worker retires itself; a lead stays for the board");
      if (wait !== undefined) throw new BoardError("EINVALID", "`retire` and `await` do not go together");
    }
    if (wait === undefined) {
      if (armed !== undefined) this.#endWait(handle, "passed", armed);
      const over = armed !== undefined ? `, and your wait on ${list(armed.members)} is over` : "";
      if (!retire) return `passed: nothing was posted${over}. End your run now with a short reply.`;
      const working = this.#working.get(handle);
      if (working === undefined) {
        const gone = await this.#retire(handle, handle, "done");
        return `passed: nothing was posted${over}. Retired ${list(gone)}.`;
      }
      working.retire = this.fold.head;
      this.#store.appendTrace(this.id, handle, { type: "retire_armed", run: working.run, board_seq: working.retire });
      const below = this.fold.subtree(handle);
      const with_ = below.length > 0 ? `, and ${list(below)} with you` : "";
      return `passed: nothing was posted${over}. You retire when this run ends${with_}, unless work for you arrives first. End your run now with a short reply.`;
    }
    const members = [...new Set(wait.members.map((h) => h.trim().replace(/^@/, "")).filter((h) => h !== ""))];
    if (me.permission === "client") throw new BoardError("EPERM", "only agents may pass with `await`");
    if (members.length === 0) throw new BoardError("EINVALID", "`await` needs at least one member");
    // The lead waits for anyone; a worker only for members it started, and theirs. Nobody waits for
    // itself, or for a member that is retired or not on the board.
    for (const h of members) {
      const m = this.fold.members.get(h);
      const why = h === handle ? "that is you" : m === undefined ? "there is no such member on this board" : m.retired !== null ? "it is retired" : null;
      if (why === null && (me.permission !== "worker" || this.fold.ownerChain(h).includes(handle))) continue;
      const can = me.permission === "worker" ? this.fold.subtree(handle) : this.fold.activeMembers().filter((x) => x.handle !== handle && x.permission !== "client").map((x) => x.handle);
      const hint = can.length > 0 ? `you can wait for ${list(can)}` : "there is nobody you can wait for";
      if (why !== null) throw new BoardError("EINVALID", `cannot await @${h}: ${why}; ${hint}`);
      throw new BoardError("EPERM", `cannot await @${h}: a worker waits only for members it started (its workers and theirs), and @${h} is not one; ${hint}`);
    }
    if (wait.timeout !== undefined && (!Number.isInteger(wait.timeout) || wait.timeout <= 0)) {
      throw new BoardError("EINVALID", "`timeout` is in ms: a whole number above 0");
    }
    this.#commit([{ type: "wait_armed", member: handle, members, timeout_ms: wait.timeout ?? null }]);
    const limit = wait.timeout !== undefined ? ` (at most ${wait.timeout} ms)` : "";
    const replaced = armed !== undefined ? ` It replaces your wait on ${list(armed.members)}.` : "";
    return `waiting for ${list(members)} to stop${limit}.${replaced} End your run now with a short reply: you are woken once, when all of them have stopped or the time limit passes. A human post, a job's end or a post by anyone else wakes you sooner, and ends the wait.`;
  }

  #start(m: FoldMember, first: Deliverable): void {
    const handle = m.handle;
    this.#holds.drop(handle);
    const from = this.#store.cursor(this.id, handle);
    const to = this.fold.head;
    const trace = this.#store.traceEnvelopes(this.id, handle);
    let lastRun = 0;
    let lastReason: string | null = null;
    for (const t of trace) {
      if (t.event.type === "run_started") lastRun = Math.max(lastRun, t.event.run);
      if (t.event.type === "run_settled") lastReason = t.event.reason;
    }
    const run = lastRun + 1;
    const resumed = lastReason === "interrupted";
    const trigger: WakeReason = { kind: resumed ? "resumed" : "notified", seq: first.seq, from: first.from };

    const controller = new AbortController();
    const working: Working = { run, since: Date.now(), first, turns: 0, actions: 0, controller, settled: Promise.resolve(), to, sent: to };
    this.#working.set(handle, working);
    if (!this.#busy) this.#busyFrom = to;
    this.#busy = true;
    this.#told = false;
    try {
      this.#store.appendTrace(this.id, handle, {
        type: "run_started",
        run,
        from_board_seq: from,
        to_board_seq: to,
        trigger,
      });
      // Standing context (environment, instructions, skills, memory, the board's dossier, threads
      // and members) is recorded when it first appears or changes, so the trace holds exactly what
      // the model read. The board's are part of what the wake gives; the project's are not.
      // A Claude Code session that holds none of it yet is given all of it, as rows of this run.
      const all = m.driver === "claude" && claudeSessionFresh(trace, run) !== null;
      const sections: WakeSection[] = [];
      for (const c of this.#changedContext(m, trace, all)) {
        this.#store.appendTrace(this.id, handle, { type: "context", kind: c.kind, text: c.text });
        if ((BOARD_KINDS as readonly string[]).includes(c.kind)) sections.push({ name: c.kind, bytes: byteSize(c.text) });
      }
      // Each job's end it is owed is a message of its own, before the posts.
      for (const end of this.#jobEnds(m, from, to)) {
        this.#store.appendTrace(this.id, handle, { type: "context", kind: JOB_END_KIND, text: end.text });
        sections.push({ name: `job j${end.job}`, bytes: byteSize(end.text) });
      }
      // These count against the wake's budget before its posts do.
      const wake = this.#wakeText(m, from, to, resumed, sections.reduce((n, x) => n + x.bytes, 0));
      this.#store.appendTrace(this.id, handle, { type: "context", kind: "wake", text: wake.text });
      // What the wake held, section by section, so a board's wake bytes add up without a model.
      this.#store.appendTrace(this.id, handle, wakeSections(run, "start", [...sections, ...wake.sections], wake.posts));
    } catch (err) {
      this.#working.delete(handle);
      this.#deps.logMessage(`${formatBoardId(this.id)} @${handle}: could not start run ${run}: ${describe(err)}`);
      return;
    }
    working.settled = this.#drive(m, run, working, first);
  }

  /** Runs a read-only query over this board for `handle` (the `board_sql` tool). */
  sql(handle: Handle, query: string, signal?: AbortSignal): Promise<SqlOutcome> {
    const file = this.#store.file;
    if (file === ":memory:") return Promise.resolve({ text: "EINVALID: board_sql needs an on-disk database", isError: true });
    return boardSql({ file, board: this.id, handle, query, ...(signal ? { signal } : {}) });
  }

  /** Where a member works, for reading its project context. */
  place(m: FoldMember): ProjectPlace {
    return { cwd: m.cwd, projectRoot: this.fold.projectRoot || m.cwd, home: this.#deps.paths.home, tmp: this.tmpOf(m.handle) };
  }

  /**
   * The member's own temp folder: `TMPDIR` of every command it runs, and named in its environment
   * text. It is under the system's temp folder, in a folder of this daemon's state directory, so
   * two members never share one, nor do two daemons with a board of the same number. Made on demand.
   */
  tmpOf(handle: Handle): string {
    const dir = this.#tmpPath(handle);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (err) {
      this.#deps.logMessage(`${formatBoardId(this.id)} @${handle}: could not make its temp folder ${dir}: ${describe(err)}`);
    }
    return dir;
  }

  #tmpPath(handle: Handle): string {
    return join(this.#tmpRoot(), `${formatBoardId(this.id)}-${handle}`);
  }

  /** This daemon's folder under the system's temp folder. */
  #tmpRoot(): string {
    const daemon = createHash("sha256").update(this.#deps.paths.stateDir).digest("hex").slice(0, 8);
    return join(tmpdir(), `daemon-harness-${userInfo().uid}`, daemon);
  }

  /** The folder of the Claude Code plugin written for `handle`'s runs, written again at each. */
  #pluginPath(handle: Handle): string {
    return join(this.#deps.paths.stateDir, "plugins", `${formatBoardId(this.id)}-${handle}`);
  }

  // ------------------------------------------------------------ jobs

  /** Who may stop a job: the member that started it, a member up that member's owner chain, or the human. */
  mayStopJob(by: Handle, owner: Handle): boolean {
    return by === owner || by === HUMAN || by === SYSTEM || this.fold.ownerChain(owner).includes(by);
  }

  /**
   * A Claude Code member's Bash call, run as a job of this board in the member's folder, with the
   * environment its run has. `gone` fires when the caller's connection closes and `revoked` when
   * its run has ended: either way nobody reads the answer, and the command goes on as a job. The
   * run being stopped stops a command that is still waited for. Never rejects for a bad call: that
   * is a failed result.
   */
  async memberBash(handle: Handle, args: unknown, o: { gone: AbortSignal; revoked: AbortSignal }): Promise<ToolOutcome> {
    const m = this.#activeMember(handle);
    const working = this.#working.get(handle);
    if (working === undefined) throw new BoardError("EINVALID", `@${handle} has no run, and a command is run only during one`);
    const ctx: ShellContext = {
      cwd: m.cwd,
      home: this.#deps.paths.home,
      // Its run being stopped stops a command the call still waits for. A caller that is no longer
      // there (its connection closed, or its run ended without the call being answered) does not:
      // the command goes on as a job.
      signal: working.controller.signal,
      gone: AbortSignal.any([o.gone, o.revoked]),
      jobs: this.jobScope(handle),
      env: working.env ?? { TMPDIR: this.tmpOf(handle) },
      baseEnv: memberBaseEnv(),
      dialect: "claude",
      mayStop: (owner) => this.mayStopJob(handle, owner),
    };
    try {
      return await bashTool(ctx, args);
    } catch (err) {
      if (err instanceof ToolError) return { text: `${err.code}: ${err.message}`, isError: true };
      throw err;
    }
  }

  /** Records that `handle` was given the end of a job after it had ended, if that end was still owed to it. */
  #gaveJobEnd(job: number, handle: Handle): void {
    const ended = this.fold.endedJobs.get(job);
    if (ended === undefined || !ended.event.owed.includes(handle) || this.fold.jobEndGiven(job, handle)) return;
    this.#store.appendBoard(this.id, [{ type: "job_delivered", job, member: handle }]);
  }

  /**
   * Waits as `handle` until any (or all) of the jobs has ended, at most `timeoutMs` and never
   * longer than a command's own call is waited for, or until `signal` fires (its run stopped, its
   * caller gone). Reports every job asked for: its end, or that it still runs. A member that is
   * given an end here is not told of it again.
   */
  async waitJobs(handle: Handle, ids: readonly number[], until: "any" | "all", timeoutMs: number | undefined, signal: AbortSignal): Promise<JobReport[]> {
    const scope = formatBoardId(this.id);
    const most = this.#deps.jobs.foregroundWaitMs;
    const capMs = Math.min(timeoutMs ?? most, most);
    const unique = [...new Set(ids)];
    const reports = new Map<number, JobReport>();
    const release = new AbortController();
    const live: { id: number; job: Job }[] = [];
    for (const id of unique) {
      const job = this.#deps.jobs.get(scope, id);
      if (job !== undefined) {
        live.push({ id, job });
        continue;
      }
      const ended = this.fold.endedJobs.get(id);
      if (ended === undefined) reports.set(id, { id, state: "unknown" });
      else {
        reports.set(id, { id, state: "ended", event: ended.event, output: null });
        this.#gaveJobEnd(id, handle);
      }
      // One is answered already (or is no job at all): with "any" there is nothing to wait for.
      if (until === "any") release.abort();
    }
    await Promise.all(
      live.map(async ({ id, job }) => {
        const r = await job.wait({ member: handle, capMs, stop: AbortSignal.any([signal, release.signal]) });
        const ended = r.state === "ended" ? this.fold.endedJobs.get(id) : undefined;
        if (r.state === "ended" && ended !== undefined) {
          reports.set(id, { id, state: "ended", event: ended.event, output: r.end.output.text });
          if (until === "any") release.abort();
        } else {
          reports.set(id, { id, state: "running", job, ms: job.ranMs() });
        }
      }),
    );
    return unique.map((id) => reports.get(id) ?? { id, state: "unknown" });
  }

  /**
   * Stops job `id` as `by`, if `by` may (`mayStopJob`), and reports its end. A job that had ended
   * already is reported as it ended. The one that stops a job is given its end here, so it is not
   * told of it again; its starter, when that is someone else, is.
   */
  async stopJob(by: Handle, id: number, reason?: string): Promise<{ report: JobReport; already: boolean }> {
    const job = this.#deps.jobs.get(formatBoardId(this.id), id);
    if (job === undefined) {
      const ended = this.fold.endedJobs.get(id);
      if (ended !== undefined) {
        this.#gaveJobEnd(id, by);
        return { report: { id, state: "ended", event: ended.event, output: null }, already: true };
      }
      const running = this.fold.jobs.get(id);
      if (running === undefined) throw new BoardError("ENOTFOUND", `no job j${id} on ${formatBoardId(this.id)}`);
      this.#mayStopOrThrow(by, running.owner, id);
      // The log shows it running and the engine does not have it: its process is gone. Its end is
      // written here, so the board does not show it running for ever.
      this.#jobBook.write(this.#goneJobEnd(running, by, reason ?? "no reason given"));
      return { report: { id, state: "ended", event: this.fold.endedJobs.get(id)!.event, output: null }, already: false };
    }
    this.#mayStopOrThrow(by, job.owner, id);
    // Waiting first: the end then counts as given to the one that stops it.
    const over = new AbortController();
    const waiting = job.wait({ member: by, capMs: STOP_ANSWER_MS, stop: over.signal });
    const stopped = await job.stop(by, reason ?? "no reason given");
    if (!stopped.ended) over.abort();
    const r = await waiting;
    const ended = this.fold.endedJobs.get(id);
    if (r.state !== "ended" || ended === undefined) {
      throw new BoardError("EFAILED", `job j${id} could not be stopped: pid ${stopped.remained.join(", ") || job.pid} is still running after SIGKILL`);
    }
    return { report: { id, state: "ended", event: ended.event, output: r.end.output.text }, already: false };
  }

  #mayStopOrThrow(by: Handle, owner: Handle, id: number): void {
    if (this.mayStopJob(by, owner)) return;
    throw new BoardError(
      "EPERM",
      `@${by} may not stop job j${id}: @${owner} started it. A job is stopped by the member that started it, by a member that started that member (up to the lead), or by the human. Ask @${owner}.`,
    );
  }

  /**
   * The end of a job whose process is gone, stopped by `by`: owed to its starter and each member
   * that joined it, less the one that stops it, which is given it in its answer.
   */
  #goneJobEnd(job: FoldJob, by: Handle, reason: string): JobEndedEvent {
    return {
      type: "job_ended",
      job: job.id,
      owner: job.owner,
      command: job.command,
      cwd: job.cwd,
      ended: "stopped",
      exit_code: null,
      signal: null,
      stopped_by: by,
      reason,
      ms: Math.max(0, Date.now() - job.spawned_ms),
      tail: lastLines(job.log),
      log: existsSync(job.log) ? job.log : null,
      delivered_to: [by],
      owed: [...new Set([job.owner, ...job.joined])].filter((h) => h !== by),
      remained: [],
    };
  }

  /** The board's jobs, oldest first: the running ones, and with `all` the ended ones too. */
  jobList(all: boolean): JobView[] {
    const joined = new Map<number, Handle[]>();
    const spawned: { env: BoardEnvelope; event: JobSpawnedEvent }[] = [];
    for (const env of this.#log) {
      const e = env.event;
      if (e.type === "job_spawned") spawned.push({ env, event: e });
      else if (e.type === "job_joined") joined.set(e.job, [...(joined.get(e.job) ?? []), e.member]);
    }
    const out: JobView[] = [];
    for (const { env, event: e } of spawned) {
      const running = this.fold.jobs.get(e.job);
      const ended = this.fold.endedJobs.get(e.job)?.event;
      if (running === undefined && (!all || ended === undefined)) continue;
      out.push({
        id: e.job,
        owner: e.owner,
        command: e.command,
        cwd: e.cwd,
        state: running !== undefined ? "running" : "ended",
        pid: e.pid,
        started_ms: env.at_ms,
        log: ended !== undefined ? ended.log : e.log,
        foreground: running?.foreground ?? false,
        joined: running?.joined ?? joined.get(e.job) ?? [],
        end: ended === undefined ? null : { ended: ended.ended, exit_code: ended.exit_code, signal: ended.signal, stopped_by: ended.stopped_by, reason: ended.reason, ms: ended.ms },
      });
    }
    return out;
  }

  /**
   * The tail of job `id`'s log: its last `bytes` (default 64 KiB, at most 4 MiB), and of those its
   * last `lines` when that is asked. A log that is gone reads empty. Only a file in this board's
   * folder of job logs is read.
   */
  jobLog(id: number, o: { lines?: number; bytes?: number } = {}): JobLogRead {
    const view = this.jobList(true).find((j) => j.id === id);
    if (view === undefined) throw new BoardError("ENOTFOUND", `no job j${id} on ${formatBoardId(this.id)}`);
    const empty: JobLogRead = { job: id, text: "", cut: false, log: view.log };
    if (view.log === null) return empty;
    let file: string;
    let dir: string;
    try {
      file = realpathSync(view.log);
      dir = realpathSync(join(this.#deps.paths.jobsDir, formatBoardId(this.id)));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return empty;
      throw err;
    }
    if (!file.startsWith(dir + sep)) throw new BoardError("EPERM", `job j${id}'s log ${view.log} is not in ${formatBoardId(this.id)}'s folder of job logs`);
    const bytes = Math.min(Math.max(1, o.bytes ?? JOB_READ_BYTES), JOB_READ_MOST_BYTES);
    const fd = openSync(file, "r");
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new BoardError("EPERM", `job j${id}'s log ${view.log} is not a file`);
      const start = Math.max(0, st.size - bytes);
      const buf = Buffer.alloc(st.size - start);
      const got = readSync(fd, buf, 0, buf.length, start);
      // Read from the middle of the file: start at a whole character.
      let at = 0;
      if (start > 0) while (at < got && (buf[at]! & 0xc0) === 0x80) at += 1;
      let text = buf.subarray(at, got).toString("utf8");
      let cut = start > 0;
      if (o.lines !== undefined) {
        const ends = text.endsWith("\n");
        const lines = (ends ? text.slice(0, -1) : text).split("\n");
        if (lines.length > o.lines) {
          cut = true;
          text = lines.slice(-o.lines).join("\n") + (ends ? "\n" : "");
        }
      }
      return { job: id, text, cut, log: view.log };
    } finally {
      closeSync(fd);
    }
  }

  /** The ends of jobs in (from, to] that are owed to `m` and that it was not given: one message each. */
  #jobEnds(m: FoldMember, from: BoardSeq, to: BoardSeq): { job: number; text: string }[] {
    const out: { job: number; text: string }[] = [];
    for (const env of this.#log) {
      if (env.seq <= from) continue;
      if (env.seq > to) break;
      if (env.event.type !== "job_ended" || deliverable(m.handle, env, this.fold) === null) continue;
      const job = env.event.job;
      const joined = this.#log.some((x) => x.event.type === "job_joined" && x.event.job === job && x.event.member === m.handle);
      out.push({ job, text: renderJobEnd(env.event, m.handle, joined) });
    }
    return out;
  }

  /**
   * The standing contexts whose text differs from the last one of their kind in the trace: the
   * project's, then the board's dossier, threads and members. `all`: every one of them, changed or
   * not. A member told of the dossier before is told when nothing is pinned any more.
   */
  #changedContext(m: FoldMember, trace: readonly TraceEnvelope[], all = false): { kind: string; text: string }[] {
    const last = new Map<string, string>();
    for (const t of trace) if (t.event.type === "context") last.set(t.event.kind, t.event.text);
    let project: { kind: string; text: string }[] = [];
    try {
      project = standingContext(this.place(m), undefined, m.driver === "claude" ? "claude" : "daemon");
    } catch (err) {
      this.#deps.logMessage(`${formatBoardId(this.id)} @${m.handle}: could not read project context: ${describe(err)}`);
    }
    const now = [...project, ...boardSections(this.fold, m.handle, last.has(DOSSIER_KIND))];
    return all ? now : now.filter((c) => last.get(c.kind) !== c.text);
  }

  /**
   * The wake prompt of a run over (from, to], in sections: the note of an interrupted run, the end
   * of a wait, the posts, and the files a human attached with `@`. `fixed` is the size of what the
   * run is given besides this text (the ends of its jobs): it counts against the budget.
   */
  #wakeText(m: FoldMember, from: BoardSeq, to: BoardSeq, resumed: boolean, fixed: number): WakeText {
    const notes: WakePart[] = [];
    if (resumed) {
      notes.push({
        name: "interrupted",
        text: "Your previous run was interrupted (the daemon stopped or crashed). Calls it was running lost their results. Check the current state before redoing work. The posts below are delivered again.",
      });
    }
    // The end of a wait comes first: it says why this run started.
    const wait = this.#waitNotes(m, from, to);
    if (wait.length > 0) notes.push({ name: "wait", text: wait.join("\n") });
    // A run started by a job's end alone has no post to read.
    const b = formatBoardId(this.id);
    return this.#givePosts(m, from, to, notes, { some: `New posts on ${b} since you last ran:`, none: `No new posts on ${b} since you last ran.` }, fixed);
  }

  /** What `m` is told of the end of its waits in (from, to]: that all it waited for stopped, or that the time limit passed first. */
  #waitNotes(m: FoldMember, from: BoardSeq, to: BoardSeq): string[] {
    const list = (hs: readonly Handle[]): string => hs.map((h) => `@${h}`).join(", ");
    const out: string[] = [];
    for (let i = this.#since(from); i < this.#log.length; i++) {
      const env = this.#log[i]!;
      if (env.seq > to) break;
      if (env.event.type !== "wait_ended" || deliverable(m.handle, env, this.fold) === null) continue;
      const e = env.event;
      out.push(
        e.why === "met"
          ? `Every member you awaited has stopped: ${list(e.members)}. Read their reports with board_read.`
          : `Your wait on ${list(e.members)} timed out; still working: ${list(e.working)}. Read the board with board_read, then wait again with board_pass (\`await\`) or go on.`,
      );
    }
    return out;
  }

  /**
   * `notes`, then the posts in (from, to] as `m` is given them (`wakeTier`: with their body, as a
   * headline, or not at all) under `headers.some`, then the files a human attached with `@` to the
   * posts given whole. With no post to give, the posts part is `headers.none`, or left out when that
   * is null. The posts get the budget that the rest leaves (`fixed`: the size of the other messages
   * of this delivery, then these notes and files), never less than the floor; when they do not fit,
   * `fitWakePosts` says which become headlines and which are only counted.
   */
  #givePosts(m: FoldMember, from: BoardSeq, to: BoardSeq, notes: readonly WakePart[], headers: { some: string; none: string | null }, fixed: number): WakeText {
    const others = this.fold.posts.filter((p) => p.seq > from && p.seq <= to && p.author !== m.handle);
    const picked: { post: PostView; tier: WakeTier }[] = [];
    for (const post of others) {
      const tier = wakeTier(this.fold, m.handle, post);
      if (tier !== null) picked.push({ post, tier });
    }
    const counts = { bodies: 0, headlines: 0, noted: 0, other_threads: others.length - picked.length };
    const header = picked.length > 0 ? headers.some : headers.none;
    if (header === null) return { ...joinParts(notes), posts: counts };
    // A human's `@path` brings the file's text along, read now and kept in the trace: for the posts
    // given whole by rule, whether or not they become headlines to fit.
    const whole = picked.filter((x) => x.tier === "body" && x.post.author === HUMAN).map((x) => x.post.body);
    const files = whole.length > 0 ? refsText(whole, this.place(m)) : "";
    const after: WakePart[] = files !== "" ? [{ name: "files", text: files }] : [];
    const rest = [...notes, ...after];
    const restBytes = fixed + rest.reduce((n, x) => n + byteSize(x.text), 0) + rest.length * byteSize(PART_GAP);
    const fit = fitWakePosts(this.fold, header, picked, Math.max(WAKE_BUDGET - restBytes, WAKE_POSTS_FLOOR));
    return {
      ...joinParts([...notes, { name: "posts", text: fit.text }, ...after]),
      posts: { ...counts, bodies: fit.bodies, headlines: fit.headlines, noted: fit.noted },
    };
  }

  /**
   * What a run is told of (from, to] while it works: each job's end it is owed as a text of its
   * own, then the end of its wait and the posts as one more. The posts are given as at the start of
   * a run, by the same rules and under the same budget.
   */
  #midRun(m: FoldMember, from: BoardSeq, to: BoardSeq): MidRun {
    const ends = this.#jobEnds(m, from, to);
    const texts = ends.map((e) => e.text);
    const sections: WakeSection[] = ends.map((e) => ({ name: `job j${e.job}`, bytes: byteSize(e.text) }));
    const wait = this.#waitNotes(m, from, to);
    const notes: WakePart[] = wait.length > 0 ? [{ name: "wait", text: wait.join("\n") }] : [];
    const header = `New posts arrived on ${formatBoardId(this.id)} while you were working:`;
    const said = this.#givePosts(m, from, to, notes, { some: header, none: null }, sections.reduce((n, x) => n + x.bytes, 0));
    if (said.text !== "") {
      texts.push(said.text);
      sections.push(...said.sections);
    }
    return { texts, sections, posts: said.posts };
  }

  /** Records what a run was given mid-run, once it has it: an `inbox` row per text, and their sections. */
  #given(handle: Handle, run: number, from: BoardSeq, to: BoardSeq, given: MidRun): void {
    for (const text of given.texts) this.#store.appendTrace(this.id, handle, { type: "inbox", run, from_board_seq: from, to_board_seq: to, text });
    if (given.texts.length > 0) this.#store.appendTrace(this.id, handle, wakeSections(run, "inbox", given.sections, given.posts));
  }

  /**
   * The daemon driver's inbox, taken by its loop between model calls: what the daemon told the run
   * of since it last took it (`#pushRange`), recorded as `inbox` rows. The cursor itself moves only
   * when the run settles, so a crash delivers it again.
   */
  #inbox(m: FoldMember, working: Working): boolean {
    if (this.#stopping || this.#retired(m.handle) || working.sent <= working.to) return false;
    const from = working.to;
    const to = working.sent;
    const given = this.#midRun(m, from, to);
    this.#given(m.handle, working.run, from, to, given);
    working.to = to;
    // The run goes on only for something it was given to read.
    return given.texts.length > 0;
  }

  /**
   * The daemon's rule for a member at work, for both drivers: an event that is for it at once (a
   * post that wakes it by a human, the system or a client, the end of a job it is owed, the end of
   * its wait) tells the run of the log since what it was last told, up to that event. A post by
   * an agent tells it nothing: it waits for the settle, and then for the delay of agent posts.
   */
  #push(env: BoardEnvelope): void {
    if (this.#stopping) return;
    for (const [handle, working] of this.#working) {
      const d = deliverable(handle, env, this.fold);
      if (d !== null && immediate(d, this.fold)) this.#pushRange(handle, working, env.seq);
    }
  }

  /**
   * Tells a working member of (from, upto], `from` being the last seq it was told of or given. The
   * daemon driver's loop takes it at its next step (`#inbox`). A Claude Code session is written the
   * range as one frame, rendered now, and has it once Claude Code replays the frame (its `read` callback). A frame
   * that cannot be written now (no session takes input yet, or its result is final) is not told:
   * it is written when a session takes input (`#catchUp`), or else it wakes the member after the run.
   */
  #pushRange(handle: Handle, working: Working, upto: BoardSeq): void {
    if (this.#stopping || this.#retired(handle)) return;
    const from = Math.max(working.sent, working.to);
    if (upto <= from) return;
    const m = this.fold.members.get(handle);
    if (m === undefined) return;
    if (m.driver !== "claude") {
      working.sent = upto;
      return;
    }
    if (working.feed === undefined) return;
    const given = this.#midRun(m, from, upto);
    if (given.texts.length === 0) return;
    const n = (working.written ?? 0) + 1;
    const where = `${formatBoardId(this.id)} @${handle} run ${working.run}`;
    const wrote = working.feed(given.texts.join("\n\n"), (ownTurn) => {
      // Read: the run has been given the range now, and the trace says so.
      working.frames?.delete(n);
      this.#given(handle, working.run, from, upto, given);
      working.to = Math.max(working.to, upto);
      this.#deps.logMessage(`${where}: frame ${n} (seq ${from + 1} to ${upto}) read ${ownTurn ? "in a turn of its own" : "in the running turn"}`);
    });
    if (!wrote) {
      this.#deps.logMessage(`${where}: seq ${from + 1} to ${upto} not written, the session takes no more input: it wakes the member after the run`);
      return;
    }
    working.written = n;
    (working.frames ??= new Map()).set(n, { from, to: upto });
    working.sent = upto;
    this.#deps.logMessage(`${where}: frame ${n} (seq ${from + 1} to ${upto}) written to its session`);
  }

  /** Tells a Claude Code session that now takes input of what came for its member at once while none did. */
  #catchUp(handle: Handle, working: Working): void {
    let upto = 0;
    for (let i = this.#since(Math.max(working.sent, working.to)); i < this.#log.length; i++) {
      const env = this.#log[i]!;
      const d = deliverable(handle, env, this.fold);
      if (d !== null && immediate(d, this.fold)) upto = env.seq;
    }
    if (upto > 0) this.#pushRange(handle, working, upto);
  }

  /** Logs each frame written to `working`'s session that it never read, and forgets them: the cursor stays before them. */
  #unreadFrames(handle: Handle, working: Working, then: string): void {
    for (const [n, f] of working.frames ?? []) {
      this.#deps.logMessage(`${formatBoardId(this.id)} @${handle} run ${working.run}: frame ${n} (seq ${f.from + 1} to ${f.to}) not read: ${then}`);
    }
    working.frames?.clear();
  }

  /**
   * For the `sleep` of a script in `handle`'s run (the daemon driver's `js`): whether a message is
   * waiting for it that the run has not been given, and a way to hear of each new event.
   */
  unread(handle: Handle): JsUnread {
    return {
      waiting: () => {
        const w = this.#working.get(handle);
        return w !== undefined && !this.#stopping && !this.#retired(handle) && w.sent > w.to;
      },
      onChange: (listener) => {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
      },
    };
  }

  async #drive(m: FoldMember, run: number, working: Working, first: Deliverable): Promise<void> {
    const handle = m.handle;
    let result: RunResult & { hold?: boolean; holdUntil?: number };
    try {
      result = m.driver === "claude" ? await this.#driveClaude(m, run, working) : await this.#driveNative(m, run, working);
    } catch (err) {
      result = { reason: "error", error: describe(err) };
    }

    this.#working.delete(handle);
    this.#deps.desktop?.().release(this.#desktopKey(handle)); // the desktop is held for one run at most
    const to = working.to;
    try {
      if (result.reason === "interrupted") {
        // The cursor stays: the posts of this run are delivered again on the next wake.
        this.#store.appendTrace(this.id, handle, { type: "run_settled", run, reason: "interrupted" });
      } else if (result.hold === true) {
        // A usage limit: the cursor stays, so the posts are not lost, but it waits for a new wake, or
        // for the limit's reset when that is known.
        this.#store.appendTrace(this.id, handle, { type: "run_settled", run, reason: "error", error: result.error ?? "usage limit", held_through: to, ...(result.holdUntil !== undefined ? { held_until: result.holdUntil } : {}) });
        this.#holds.set(handle, { through: to, until: result.holdUntil ?? null });
      } else {
        this.#store.appendTrace(
          this.id,
          handle,
          result.error !== undefined
            ? { type: "run_settled", run, reason: result.reason, error: result.error, cursor: to }
            : { type: "run_settled", run, reason: result.reason, cursor: to },
          { cursor: to },
        );
      }
    } catch (err) {
      this.#deps.logMessage(`${formatBoardId(this.id)} @${handle}: could not record how run ${run} settled: ${describe(err)}`);
    }

    if (result.hold === true && !this.#stopping && this.fold.members.get(handle)?.retired === null) {
      this.#holdNotice(m, run, result.error ?? "usage limit", first, result.holdUntil);
    } else if (result.reason === "error" && !this.#stopping && !this.#retired(handle)) {
      this.#health(m, first, `@${handle} run ${run} failed: ${result.error ?? "unknown error"}`);
    } else if (result.reason === "done" && working.turns === 0 && working.actions === 0 && !this.#stopping && !this.#retired(handle)) {
      // The empty-run guard: a run that settled with nothing said and nothing done on the board. Its
      // owner is told; nothing wakes the member again for it.
      this.#health(m, first, `@${handle} run ${run} settled with no assistant turn and no board action (run_noop)`);
    }
    // A worker that passed with `retire` retires now that its run has settled, unless work for it
    // arrived after the pass: then the retire is dropped, and that work wakes it like any member.
    if (working.retire !== undefined && !this.#stopping && !this.#retired(handle)) {
      if (this.#retireWanted(handle, working.retire)) {
        try {
          await this.#retire(handle, handle, "done");
        } catch (err) {
          this.#deps.logMessage(`${formatBoardId(this.id)} @${handle}: could not retire after run ${run}: ${describe(err)}`);
        }
      } else {
        this.#deps.logMessage(`${formatBoardId(this.id)} @${handle}: run ${run} passed with retire; work for it arrived after seq ${working.retire}, so it stays`);
      }
    }
    // The queue first: a member that waited for the slot goes before this board's next work.
    this.#deps.slots?.freed();
    this.schedule();
  }

  /**
   * Whether `handle`, which passed with `retire` when the board's head was `armed`, still retires as
   * its run settles: nothing for it is after its cursor, and nothing for it came after the pass (the
   * run may have been given it already, and its cursor be past it).
   */
  #retireWanted(handle: Handle, armed: BoardSeq): boolean {
    const cursor = this.#store.cursor(this.id, handle);
    for (let i = this.#since(Math.min(cursor, armed)); i < this.#log.length; i++) {
      const env = this.#log[i]!;
      if ((env.seq > cursor || env.seq > armed) && deliverable(handle, env, this.fold) !== null) return false;
    }
    return true;
  }

  /**
   * A run stopped by a usage limit: a system post that wakes nobody. Waking the owner would only run
   * it into the same limit (and wake its owner in turn).
   */
  #holdNotice(m: FoldMember, run: number, error: string, first: Deliverable, until: number | undefined): void {
    const next =
      until !== undefined
        ? `It picks up where it stopped by itself at about ${localTime(until)}, once the limit has reset, or sooner when someone wakes it.`
        : "Wake it again once the limit resets, and it picks up where it stopped.";
    const thread = m.permission === "orchestrator" ? MAIN_THREAD : first.thread;
    try {
      this.post({
        author: SYSTEM,
        thread,
        body: `[health] @${m.handle} run ${run} stopped at a usage limit: ${error}\n@${m.handle} is on hold and keeps its unread posts. ${next}`,
        wake: [],
      });
      this.#notify("hold", m.handle, `${error} ${next}`);
    } catch (err) {
      this.#deps.logMessage(`${formatBoardId(this.id)}: hold notice for @${m.handle} failed: ${describe(err)}`);
    }
  }

  /**
   * A `[health]` post about `m` (its run failed, or it has been silent too long): one system post
   * that wakes only its owner, or the human when it has none or its owner is retired. For an owner
   * that is a member it goes in #general; for the human, in #main for a lead, else in the thread of
   * what started the run (`first`). It never wakes `m`: no member is woken again by its own alert.
   */
  #health(m: FoldMember, first: Deliverable, detail: string): void {
    const owner = m.owner !== null && this.fold.members.get(m.owner)?.retired === null ? m.owner : HUMAN;
    const thread = owner === HUMAN ? (m.permission === "orchestrator" ? MAIN_THREAD : first.thread) : GENERAL_THREAD;
    try {
      this.post({
        author: SYSTEM,
        thread,
        body: `[health] ${detail}`,
        wake: [owner],
      });
    } catch (err) {
      this.#deps.logMessage(`${formatBoardId(this.id)}: health post for @${m.handle} failed: ${describe(err)}`);
    }
  }

  /** The agent loop's view of a member's trace: the wake prompts read as user messages. */
  #runLog(handle: Handle): RunLog {
    const store = this.#store;
    const board = this.id;
    return {
      append: (event) => store.appendTrace(board, handle, event),
      modelSwitched: (s) => {
        store.appendTrace(board, handle, { type: "model_switched", run: s.run, from: s.from, to: s.to, error: s.error });
      },
      compact: (c) => {
        store.appendTrace(board, handle, { type: "compacted", ...c });
      },
      envelopes: () => {
        const say = (text: string): { event: Event } => ({
          event: { type: "user_message", from: { kind: "daemon" }, delivery: "auto", hops: 0, content: [{ type: "text", text }] },
        });
        const trace = store.traceEnvelopes(board, handle);
        // After a compaction the model sees: the standing context it had (the project's, then the
        // board's dossier, threads and members), the summary, then what came after.
        let cut = -1;
        trace.forEach((t, i) => {
          if (t.event.type === "compacted") cut = i;
        });
        const out: { event: Event }[] = [];
        if (cut >= 0) {
          const standing = new Map<string, string>();
          for (const t of trace.slice(0, cut)) {
            if (t.event.type === "context" && SESSION_KINDS.includes(t.event.kind)) standing.set(t.event.kind, t.event.text);
          }
          for (const kind of SESSION_KINDS) {
            const text = standing.get(kind);
            if (text !== undefined) out.push(say(text));
          }
          const c = trace[cut]!.event;
          if (c.type === "compacted") out.push(say(`${COMPACTED_PREFIX}\n\n${c.summary}`));
        }
        for (const t of trace.slice(cut + 1)) {
          const e = t.event;
          if (e.type === "context" || e.type === "inbox") out.push(say(e.text));
          else if (e.type === "assistant_message" || e.type === "tool_result") out.push({ event: e as Event });
        }
        return out;
      },
    };
  }

  /** Refuses a change to an archived board. */
  #notArchived(): void {
    if (this.fold.archived) throw new BoardError("EINVALID", `${formatBoardId(this.id)} is archived; restore it first`);
  }

  /**
   * Puts the board away: records `archived`, then stops its runs (they settle `interrupted`, so their
   * posts are delivered again after a restore) and their jobs, and removes its members' temp and
   * plugin folders. False when it was archived already.
   */
  async archive(by: Handle): Promise<boolean> {
    if (this.fold.archived) return false;
    this.#store.appendBoard(this.id, [{ type: "archived", by }]);
    this.#deps.slots?.keep(this.id, []);
    const runs = [...this.#working.values()];
    for (const w of runs) w.controller.abort();
    await Promise.all(runs.map((w) => w.settled));
    const scope = formatBoardId(this.id);
    await this.#deps.jobs.stopWhere((j) => j.scope === scope, by, "the board was archived");
    // An archived board's job logs are of no more use: the last lines of each are in its `job_ended`.
    this.#deps.jobs.removeLogs(scope);
    await this.#removeFoldersHeld([...this.fold.members.keys()]);
    return true;
  }

  /** Brings an archived board back; members with pending posts wake again. False when it was not archived. */
  restore(by: Handle): boolean {
    if (!this.fold.archived) return false;
    this.#commit([{ type: "restored", by }]);
    return true;
  }

  /** Stops every run and resolves once they have settled. No new run starts afterwards. */
  async interruptAll(): Promise<void> {
    this.#stopping = true;
    this.#stopTimer();
    const runs = [...this.#working.values()];
    for (const w of runs) w.controller.abort();
    await Promise.all(runs.map((w) => w.settled));
  }

  close(): void {
    this.#stopping = true;
    this.#stopTimer();
    this.#offAppend();
    this.#offTrace();
  }
}

/** The open run of a trace and its unanswered calls, or null when every run has settled. */
export function openRun(trace: readonly TraceEnvelope[]): { run: number; unanswered: string[] } | null {
  let open: number | null = null;
  let calls: string[] = [];
  const answered = new Set<string>();
  for (const { event } of trace) {
    switch (event.type) {
      case "run_started":
        open = event.run;
        calls = [];
        answered.clear();
        break;
      case "run_settled":
        if (open === event.run) open = null;
        break;
      case "assistant_message":
        calls = event.content.filter((c) => c.type === "tool_call").map((c) => (c as { id: string }).id);
        answered.clear();
        break;
      case "tool_result":
        answered.add(event.call_id);
        break;
      default:
        break;
    }
  }
  return open === null ? null : { run: open, unanswered: calls.filter((id) => !answered.has(id)) };
}
