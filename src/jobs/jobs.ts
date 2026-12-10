/**
 * The job engine. Every command the daemon runs for a member is a job: there is one way to start
 * one (`Jobs.start`), one way to wait for one (`Job.wait`) and one way to stop one (`Job.stop`),
 * whether somebody waits for it or not.
 *
 * - **Start.** The command runs under `bash -o pipefail -c` (so `cmd | tail` fails when `cmd`
 *   does), in the folder asked for, in a process group of its own. Its process is created behind a
 *   gate: it waits for one byte before it runs the command. The daemon writes the process-group
 *   record and the `job_spawned` event first and opens the gate last, so the command cannot start a
 *   child that no record knows of, and a daemon that dies in between leaves a process that exits
 *   without having run anything.
 * - **Tree.** While the command runs, the engine looks below it and adds every process it sees to
 *   the record. Everything the command starts also carries a tag in its environment, so a child
 *   that left the tree before anyone looked is still found.
 * - **End.** When the command exits, what it left running is stopped. Its record goes only when
 *   the whole tree is gone. Then `job_ended` is written, and then the waiters are told.
 * - **Wait.** A waiter gets the end, or is cut off after a while. When the caller that started the
 *   job is cut off or goes away, the job moves to the background and loses the default time limit;
 *   a limit the caller asked for still holds.
 * - **Stop.** One sequence (`stopTree`): who stops it and why is recorded before the first signal,
 *   then SIGTERM, a grace, SIGKILL, and a wait until the tree is gone.
 * - **Join.** The same command in the same folder joins a job that runs in the background, unless
 *   `fresh`. A job its starter still waits for is never joined: it is that caller's own, and is
 *   stopped with its run.
 *
 * What must outlive the daemon is written through a `JobBook` (a board writes board events) and to
 * the record file. The engine itself keeps only handles: the child, its timers, its waiters.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Writable } from "node:stream";
import {
  DEFAULT_SOURCE,
  groupExists,
  pidMark,
  processStartTime,
  recordText,
  RUN_TAG_VAR,
  stopTree,
  taggedProcesses,
  treeBelow,
  type PidMark,
  type StopResult,
  type TableSource,
  type TreeMember,
} from "../agent/tools/processes.js";
import { SYSTEM, type BoardEvent, type JobEnd, type JobMove } from "../proto/board.js";
import { JobLog, lastLines, LOG_LIMIT_BYTES, LOG_TAIL_BYTES, readExcerpt, type LogExcerpt } from "./log.js";

/**
 * How long the caller that started a job waits for it before the job moves to the background. It
 * is under 30 s on purpose: that is the longest a Claude Code hook may wait for an answer.
 */
export const FOREGROUND_WAIT_MS = 25_000;
/** The time limit of a waited job whose caller asked for none. A move to the background lifts it. */
export const DEFAULT_TIMEOUT_MS = 120_000;
/** Between SIGTERM and SIGKILL. */
export const STOP_GRACE_MS = 2000;
/** The most of a job's output a result carries: with its first lines, a result stays under 40,000 bytes. */
export const OUTPUT_BYTES = 38_000;
/** The first look below a new command, and the longest pause between two looks. */
const TREE_LOOK_FIRST_MS = 15;
const TREE_LOOK_MS = 200;
/** How long the end of a job waits for its output pipe to close once its tree is gone. */
const DRAIN_WAIT_MS = 200;
/** A command is cut at this many characters in an event; the trace holds all of it. */
const COMMAND_KEEP = 1000;
/** Past this many remembered processes, the ones that have ended are forgotten. */
const KNOWN_PRUNE = 64;
/**
 * A job that ran for less than this has its tag looked for only among the pids given out since it
 * began; a longer one among every pid. The short search rests on the kernel's count of processes
 * created, which a whole round of the pid counter can escape (`givenOutSince`): in a second that
 * cannot happen, in an hour it can. And only a command that ends at once needs its end to be cheap.
 * The run time is the monotonic clock's (`#onExit`), so a change of the wall clock cannot make a
 * long job's end take it for one that ended at once.
 */
export const FRESH_PIDS_MS = 1000;

/**
 * The gate. The process waits for a line on descriptor 3 and only then becomes the command; if the
 * daemon goes away first, the read fails and nothing was run. Output goes to one pipe, stderr too,
 * so the log is in the order the command wrote it.
 */
const GATE = 'read -r _ <&3 || exit 125; exec 3<&- 2>&1; exec "$@"';

export type JobEvent = Extract<BoardEvent, { type: "job_spawned" | "job_moved" | "job_joined" | "job_stop" | "job_ended" }>;

/** Where a job's facts are written so that they outlive the daemon. A board writes them to its log. */
export interface JobBook {
  /** The number of the next job. */
  next(): number;
  /** Commits one fact. A throw from `job_spawned` means the job must not start. */
  write(event: JobEvent): void;
}

/** A book for a caller with no log of its own (a milestone-1 thread, a test): it numbers jobs and keeps nothing. */
export function looseBook(first = 1, sink?: (event: JobEvent) => void): JobBook {
  let last = first - 1;
  return {
    next: () => (last += 1),
    write: (event) => sink?.(event),
  };
}

/** What a caller needs to run commands as one member: the engine, whose jobs they are, and where their facts go. */
export interface JobScope {
  engine: Jobs;
  /** A board (`b3`) or a thread (`t5`): the folder of its logs, and the space joining stays inside. */
  scope: string;
  book: JobBook;
  /** The member the commands are run for. */
  owner: string;
}

export class JobError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "JobError";
  }
}

export interface JobsOptions {
  /** `<stateDir>/jobs`: a job's log is `<logsDir>/<scope>/j<n>.log`. */
  logsDir: string;
  /** `<stateDir>/process-groups`. */
  recordsDir: string;
  log?: (message: string) => void;
  /**
   * Called when a fact of a running job could not be written to its log (`job_joined`,
   * `job_moved`, `job_stop`, `job_ended`): the log no longer says what became of the job. The
   * daemon passes its shutdown, so that its next start records the job's end, as after a crash.
   */
  fatal?: (reason: string) => void;
  /** For tests. */
  foregroundWaitMs?: number;
  defaultTimeoutMs?: number;
  graceMs?: number;
  freshPidsMs?: number;
  logLimitBytes?: number;
  logTailBytes?: number;
  source?: TableSource;
}

export interface StartSpec {
  /** Whose jobs these are, as a folder name: a board (`b3`). Joining and numbering stay inside it. */
  scope: string;
  book: JobBook;
  /** The member that runs it. */
  owner: string;
  command: string;
  /** An absolute path. */
  cwd: string;
  /** Added to the daemon's environment. */
  env?: Readonly<Record<string, string>>;
  /** The whole environment `env` is added to, in place of the daemon's own. */
  baseEnv?: Readonly<Record<string, string>>;
  /** A time limit the caller asks for. It holds in the background too. */
  timeoutMs?: number;
  /** Start a new job even when the same command is running in this folder. */
  fresh?: boolean;
  /** True when the caller is going to wait for it. */
  foreground: boolean;
}

export interface JobEnded {
  ended: JobEnd;
  exitCode: number | null;
  signal: string | null;
  stoppedBy: string | null;
  reason: string | null;
  ms: number;
  /** At most OUTPUT_BYTES of the output, read when the job ended. */
  output: LogExcerpt;
  /** The log file; null when it was removed because a waiter was given all of it. */
  log: string | null;
  /** The members whose wait this result answered. */
  deliveredTo: string[];
  /** The members still to be told of this end: see `owed` of the `job_ended` event. */
  owed: string[];
  /** Processes the job started that could not be stopped. */
  remained: number[];
}

export type WaitResult =
  /** The job has ended, and its tree is gone. */
  | { state: "ended"; end: JobEnded }
  /** The wait is over and the job is not. `moved`: this wait is why the job went to the background. */
  | { state: "running"; moved: JobMove | null; ms: number };

export interface WaitOptions {
  /** Who waits: named in `delivered_to` when the wait gets the end. */
  member: string;
  /** True for the call that started the job: only that wait moves it or, on `stop`, stops it. */
  starter?: boolean;
  /** How long to wait. Default: the engine's foreground wait. */
  capMs?: number;
  /** Fires when the caller has gone away (a closed connection): the job goes on without it. */
  gone?: AbortSignal;
  /** Fires when the caller's run is stopped: a job it started and still waits for is stopped with it. */
  stop?: AbortSignal;
  /** The reason recorded for that stop. Default: "its run was stopped". */
  stopReason?: string;
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function findShell(): string[] {
  for (const path of ["/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash", "/opt/homebrew/bin/bash"]) {
    if (existsSync(path)) return [path, "-o", "pipefail", "-c"];
  }
  return ["/bin/sh", "-c"]; // no bash: a pipeline's exit is its last command's
}

/** The shell a job's command runs under, as a member is told: `bash`, or `/bin/sh` on a machine without it. */
export function shellName(): string {
  return findShell()[0] === "/bin/sh" ? "/bin/sh" : "bash";
}

function cutCommand(command: string): string {
  return command.length > COMMAND_KEEP ? `${command.slice(0, COMMAND_KEEP)}…` : command;
}

function removeFile(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // already gone
  }
}

interface Settings {
  logsDir: string;
  recordsDir: string;
  log: (message: string) => void;
  fatal: (reason: string) => void;
  foregroundWaitMs: number;
  defaultTimeoutMs: number;
  graceMs: number;
  freshPidsMs: number;
  logLimitBytes: number;
  logTailBytes: number;
  source: TableSource;
}

interface Spawned {
  spec: StartSpec;
  id: number;
  cwd: string;
  pid: number;
  start: string;
  tag: string;
  /** The kernel's pid counter just before the process was created. */
  mark: PidMark | null;
  child: ChildProcess;
  logPath: string;
  /** Called once the job has ended and its facts are written. */
  gone: (job: Job) => void;
}

export class Job {
  readonly id: number;
  readonly scope: string;
  readonly owner: string;
  readonly command: string;
  readonly cwd: string;
  /** The leader: its pid is the process group's id too. */
  readonly pid: number;
  readonly start: string;
  readonly logPath: string;
  /** Its start on the wall clock: a time to compare only with stored times. */
  readonly spawnedMs = Date.now();
  /** The same moment on the monotonic clock (`performance.now()`), read only by `ranMs()`. */
  readonly #spawnedAt = performance.now();
  /** The limit the caller asked for, if any. */
  readonly timeoutMs: number | null;

  readonly #s: Settings;
  readonly #book: JobBook;
  readonly #tag: string;
  readonly #mark: PidMark | null;
  readonly #child: ChildProcess;
  readonly #log: JobLog;
  readonly #recordPath: string;
  readonly #gone: (job: Job) => void;
  /** Every process seen below the leader, by pid. */
  readonly #known = new Map<number, TreeMember>();
  readonly #joined = new Set<string>();
  /** The members waiting right now, one entry per wait. */
  readonly #waiters = new Map<symbol, string>();
  readonly #onEnd = new Set<(end: JobEnded) => void>();
  #foreground: boolean;
  #limit: { timer: NodeJS.Timeout; isDefault: boolean } | null = null;
  #lookTimer: NodeJS.Timeout | undefined;
  /** Who is stopping it, set before the first signal. */
  #stopping: { by: string; reason: string; timeout: boolean } | null = null;
  #stopSeq: Promise<StopResult> | null = null;
  /** Set when the leader was seen to exit, with who was stopping it at that moment. */
  #exited: { code: number | null; signal: NodeJS.Signals | null; ms: number; stopping: { by: string; reason: string; timeout: boolean } | null } | null = null;
  #end: JobEnded | null = null;
  /** True once the leader's group was seen with no member: it is never signalled again. */
  #groupEmpty = false;
  #pipeClosed: Promise<void>;

  /** Writes the record and the `job_spawned` event, in that order. Throws when either fails. */
  constructor(settings: Settings, s: Spawned) {
    this.#s = settings;
    this.#book = s.spec.book;
    this.#tag = s.tag;
    this.#mark = s.mark;
    this.#child = s.child;
    this.#gone = s.gone;
    this.id = s.id;
    this.scope = s.spec.scope;
    this.owner = s.spec.owner;
    this.command = s.spec.command;
    this.cwd = s.cwd;
    this.pid = s.pid;
    this.start = s.start;
    this.logPath = s.logPath;
    this.timeoutMs = s.spec.timeoutMs ?? null;
    this.#foreground = s.spec.foreground;
    this.#recordPath = join(settings.recordsDir, `${s.pid}-${s.start}`);

    this.#log = new JobLog(s.logPath, settings.logLimitBytes, settings.logTailBytes);
    try {
      mkdirSync(settings.recordsDir, { recursive: true, mode: 0o700 });
      this.#writeRecord();
      this.#book.write({
        type: "job_spawned",
        job: this.id,
        owner: this.owner,
        command: cutCommand(this.command),
        cwd: this.cwd,
        pid: this.pid,
        start: this.start,
        log: this.logPath,
        foreground: this.#foreground,
        timeout_ms: this.timeoutMs,
      });
    } catch (err) {
      this.#log.close();
      removeFile(s.logPath);
      removeFile(this.#recordPath);
      throw err;
    }

    s.child.stdout?.on("data", (chunk: Buffer) => this.#log.write(chunk));
    this.#pipeClosed = new Promise((resolve) => s.child.once("close", () => resolve()));
    s.child.once("exit", (code, signal) => this.#onExit(code, signal));
    if (this.timeoutMs !== null) this.#armLimit(this.timeoutMs, false);
    else if (this.#foreground) this.#armLimit(settings.defaultTimeoutMs, true);
    this.#lookLater(TREE_LOOK_FIRST_MS);
  }

  /** Opens the gate: from here the command runs. */
  open(): void {
    const gate = this.#child.stdio[3] as Writable | null | undefined;
    if (gate === null || gate === undefined) return;
    gate.on("error", () => {}); // the process is gone already
    gate.end("\n");
  }

  /** True while the caller that started it still waits for it. */
  get foreground(): boolean {
    return this.#foreground;
  }

  /** True until the job has ended and its tree is gone. */
  get running(): boolean {
    return this.#end === null;
  }

  /** True once someone has begun to stop it: who and why are on record, and the first signal was sent. */
  get stopping(): boolean {
    return this.#stopping !== null;
  }

  /** True once the command itself has exited: what it left running is being stopped, and its end follows. */
  get exited(): boolean {
    return this.#exited !== null;
  }

  /**
   * How long it has run so far, in whole ms as the log stores it: on the monotonic clock, from its
   * start, so a change of the wall clock while it runs neither makes it wrong nor puts it below zero.
   */
  ranMs(): number {
    return Math.round(performance.now() - this.#spawnedAt);
  }

  /** How it ended, once it has. */
  get end(): JobEnded | null {
    return this.#end;
  }

  /**
   * True while the same command may join it: it runs in the background, and nobody is stopping it.
   * A job its starter still waits for is that call's own: it is stopped when the starter's run
   * stops, which would take the command away from a member that had joined it.
   */
  get joinable(): boolean {
    return !this.#foreground && this.#exited === null && this.#stopping === null;
  }

  /** The members that joined it. */
  get joined(): string[] {
    return [...this.#joined];
  }

  /** The processes seen below the leader so far. */
  get known(): TreeMember[] {
    return [...this.#known.values()];
  }

  /** At most `budget` bytes of the output so far. */
  excerpt(budget: number = OUTPUT_BYTES): LogExcerpt {
    return readExcerpt(this.logPath, budget);
  }

  /** Records that `member` ran the same command and waits for this job too. */
  join(member: string): void {
    if (member === this.owner || this.#joined.has(member)) return;
    this.#joined.add(member);
    this.#write({ type: "job_joined", job: this.id, member });
  }

  #write(event: JobEvent): void {
    try {
      this.#book.write(event);
    } catch (err) {
      // The log no longer says what became of this job: the daemon's fatal path. Its next start
      // records the end of every job the log still shows as running.
      const why = `job ${this.scope}/j${this.id}: could not record ${event.type}: ${describe(err)}`;
      this.#s.log(why);
      this.#s.fatal(why);
    }
  }

  #writeRecord(): void {
    writeFileSync(this.#recordPath, recordText(this.pid, this.#known.values(), this.#tag, { scope: this.scope, id: this.id }), { mode: 0o600 });
  }

  #armLimit(ms: number, isDefault: boolean): void {
    const timer = setTimeout(() => {
      void this.stop(SYSTEM, `it ran past ${isDefault ? "the default" : "its"} time limit of ${ms} ms`, true);
    }, ms);
    this.#limit = { timer, isDefault };
  }

  // ------------------------------------------------------------ the tree

  #lookLater(delay: number): void {
    this.#lookTimer = setTimeout(() => {
      this.#look();
      if (this.#exited === null) this.#lookLater(Math.min(delay * 2, TREE_LOOK_MS));
    }, delay);
  }

  /**
   * Adds what runs below the leader now to the record. Only while the leader lives: once it has
   * exited its children are someone else's, and the record is what still names them.
   */
  #look(): void {
    if (this.#exited !== null) return;
    const below = treeBelow(this.pid, this.#s.source);
    let changed = false;
    for (const m of below) {
      if (this.#known.get(m.pid)?.start === m.start) continue;
      this.#known.set(m.pid, m);
      changed = true;
    }
    if (this.#known.size > KNOWN_PRUNE) {
      const now = new Set(below.map((m) => m.pid));
      for (const [pid, m] of this.#known) {
        if (now.has(pid) || processStartTime(pid, this.#s.source) === m.start) continue;
        this.#known.delete(pid);
        changed = true;
      }
    }
    if (!changed) return;
    try {
      this.#writeRecord();
    } catch (err) {
      this.#s.log(`job ${this.scope}/j${this.id}: could not update its record: ${describe(err)}`);
    }
  }

  /** What is still running of this job, or null when nothing is. The leader has exited. */
  #leftovers(): { root: number | undefined; known: TreeMember[] } | null {
    if (!this.#groupEmpty && !groupExists(this.pid)) this.#groupEmpty = true;
    const known = [...this.#known.values()].filter((m) => processStartTime(m.pid, this.#s.source) === m.start);
    // A job that ended at once: only among the pids given out since it began, since every process
    // of it is one of those. One that ran for longer: among every pid. Its run time is on the
    // monotonic clock.
    const since = this.#exited !== null && this.#exited.ms < this.#s.freshPidsMs ? this.#mark : null;
    for (const t of taggedProcesses(this.#tag, this.#s.source, undefined, since)) if (!known.some((k) => k.pid === t.pid)) known.push(t);
    if (this.#groupEmpty && known.length === 0) return null;
    return { root: this.#groupEmpty ? undefined : this.pid, known };
  }

  // ------------------------------------------------------------ the end

  #onExit(code: number | null, signal: NodeJS.Signals | null): void {
    // Who was stopping it is read now, the moment the leader is reaped: a command that had already
    // exited when someone stopped its tree ended by itself, and that stop was for what it left.
    // Its run time is on the monotonic clock, in whole ms as `job_ended` stores it: a change of the
    // wall clock while it ran neither chooses its end's search (`#leftovers`) nor makes the time
    // it records wrong, or below zero.
    this.#exited = { code, signal, ms: this.ranMs(), stopping: this.#stopping };
    if (this.#limit !== null) clearTimeout(this.#limit.timer);
    clearTimeout(this.#lookTimer);
    void this.#finish();
  }

  async #finish(): Promise<void> {
    const exited = this.#exited;
    if (exited === null) return;
    let remained: number[] = [];
    try {
      if (this.#stopSeq !== null) await this.#stopSeq;
      // Nothing a command started outlives it: its group, what was seen below it, what carries its tag.
      const left = this.#leftovers();
      if (left !== null) remained = (await stopTree(left.root, left.known, this.#s.graceMs, this.#s.source, this.#tag)).remained;
    } catch (err) {
      this.#s.log(`job ${this.scope}/j${this.id}: could not stop what it left running: ${describe(err)}`);
    }

    // With its tree gone the pipe closes. Something unknown that still holds it does not hold the end up.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.#pipeClosed, new Promise<void>((resolve) => (timer = setTimeout(resolve, DRAIN_WAIT_MS)))]);
    clearTimeout(timer);
    this.#child.stdout?.destroy();
    this.#log.close();

    const stopping = exited.stopping;
    const ended: JobEnd = stopping !== null ? (stopping.timeout ? "timed_out" : "stopped") : exited.code !== null ? "exited" : "signalled";
    const output = readExcerpt(this.logPath, OUTPUT_BYTES);
    const tail = lastLines(this.logPath);
    const deliveredTo = [...new Set(this.#waiters.values())];
    // The file is of no more use only when every member the job concerns (the one that started
    // it, and each that joined) was waiting and was given all of the output. Anyone else is told
    // of the end later and reads the file then. A file that is gone already (its board was
    // archived while the job could not be stopped) is not named either.
    const whole = !this.#log.cut && output.leftOut === 0;
    const everyone = [this.owner, ...this.#joined];
    const allGiven = everyone.every((m) => deliveredTo.includes(m));
    const log = (allGiven && whole) || !existsSync(this.logPath) ? null : this.logPath;
    if (log === null) removeFile(this.logPath);
    // An end in the background is owed to everyone the job concerns who was not given it just now.
    // A job that never left the foreground is its starter's own call: that call has the end, or
    // was stopped with it, and nobody else could join.
    const owed = this.#foreground ? [] : everyone.filter((m) => !deliveredTo.includes(m));
    const end: JobEnded = {
      ended,
      exitCode: exited.code,
      signal: exited.signal,
      stoppedBy: stopping?.by ?? null,
      reason: stopping?.reason ?? null,
      ms: exited.ms,
      output,
      log,
      deliveredTo,
      owed,
      remained,
    };
    this.#write({
      type: "job_ended",
      job: this.id,
      owner: this.owner,
      command: cutCommand(this.command),
      cwd: this.cwd,
      ended,
      exit_code: end.exitCode,
      signal: end.signal,
      stopped_by: end.stoppedBy,
      reason: end.reason,
      ms: end.ms,
      tail,
      log,
      delivered_to: deliveredTo,
      owed,
      remained: end.remained,
    });
    // The record stays while anything of the tree is left: the next start-up tries again.
    if (remained.length === 0) removeFile(this.#recordPath);
    else this.#s.log(`job ${this.scope}/j${this.id}: could not stop pid ${remained.join(", ")}; its record is kept`);
    this.#end = end;
    this.#gone(this);
    for (const tell of [...this.#onEnd]) tell(end);
  }

  // ------------------------------------------------------------ wait

  /**
   * Moves a waited job to the background: its starter's call no longer has it, so its end is owed
   * like any background job's. A job that is already ending (it is being stopped, or the command
   * has exited and what it left is being stopped) moves too: the call leaves without the end all
   * the same, and a job left in the foreground would then end with nobody told. False when it
   * was in the background already.
   */
  #move(why: JobMove): boolean {
    if (!this.#foreground || this.#end !== null) return false;
    this.#foreground = false;
    if (this.#limit?.isDefault === true) {
      clearTimeout(this.#limit.timer);
      this.#limit = null;
    }
    this.#write({ type: "job_moved", job: this.id, why, after_ms: this.ranMs() });
    return true;
  }

  /** The one way to wait for a job. Resolves with its end, or when the wait is cut. Never rejects. */
  wait(o: WaitOptions): Promise<WaitResult> {
    if (this.#end !== null) return Promise.resolve({ state: "ended", end: this.#end });
    const starter = o.starter === true;
    const key = Symbol(o.member);
    this.#waiters.set(key, o.member);
    return new Promise<WaitResult>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const done = (r: WaitResult): void => {
        clearTimeout(timer);
        this.#waiters.delete(key);
        this.#onEnd.delete(onEnd);
        o.gone?.removeEventListener("abort", onGone);
        o.stop?.removeEventListener("abort", onStop);
        resolve(r);
      };
      const onEnd = (end: JobEnded): void => done({ state: "ended", end });
      const leave = (why: JobMove): void => {
        const moved = starter && this.#move(why);
        done({ state: "running", moved: moved ? why : null, ms: this.ranMs() });
      };
      const onGone = (): void => leave("caller_gone");
      const onStop = (): void => {
        // Its run was stopped: nobody reads this answer, so it is not a delivery.
        this.#waiters.delete(key);
        if (starter && this.#foreground) {
          // A command its run still waited for goes with the run; this wait returns at its end.
          // Its caller goes away next, as the run's own process is stopped: that moves nothing,
          // or the end of a command that was stopped with its run would be sent to the member.
          clearTimeout(timer);
          o.gone?.removeEventListener("abort", onGone);
          void this.stop(o.member, o.stopReason ?? "its run was stopped");
          return;
        }
        done({ state: "running", moved: null, ms: this.ranMs() });
      };
      this.#onEnd.add(onEnd);
      timer = setTimeout(() => leave("wait_cut"), o.capMs ?? this.#s.foregroundWaitMs);
      if (o.stop?.aborted === true) onStop();
      else if (o.gone?.aborted === true) onGone();
      else {
        o.stop?.addEventListener("abort", onStop, { once: true });
        o.gone?.addEventListener("abort", onGone, { once: true });
      }
    });
  }

  /** Resolves with the end, once the job has ended and its tree is gone. */
  ended(): Promise<JobEnded> {
    if (this.#end !== null) return Promise.resolve(this.#end);
    return new Promise((resolve) => {
      const tell = (end: JobEnded): void => {
        this.#onEnd.delete(tell);
        resolve(end);
      };
      this.#onEnd.add(tell);
    });
  }

  // ------------------------------------------------------------ stop

  /**
   * The one way to stop a job. Who and why are recorded before the first signal; then the one stop
   * sequence runs on the whole tree. Resolves when the job has ended (`ended`), or when the leader
   * could not be stopped (`ended: false`, with what remained). A second caller gets the same stop.
   */
  async stop(by: string, reason: string, timeout = false): Promise<{ ended: boolean; remained: number[] }> {
    if (this.#end !== null) return { ended: true, remained: this.#end.remained };
    if (this.#exited === null && this.#stopSeq === null) {
      this.#stopping = { by, reason, timeout };
      this.#write({ type: "job_stop", job: this.id, by, reason, timeout });
      // One more look while the leader lives: after the signal its children are no longer below it.
      this.#look();
      if (!groupExists(this.pid)) this.#groupEmpty = true;
      this.#stopSeq = stopTree(this.#groupEmpty ? undefined : this.pid, [...this.#known.values()], this.#s.graceMs, this.#s.source, this.#tag);
    }
    if (this.#stopSeq !== null) {
      const r = await this.#stopSeq;
      // The leader outlasted SIGKILL: nothing more can be done, and the job stays as it is.
      if (this.#exited === null && r.remained.includes(this.pid)) return { ended: false, remained: r.remained };
    }
    const end = await this.ended();
    return { ended: true, remained: end.remained };
  }
}

export class Jobs {
  readonly #s: Settings;
  readonly #shell = findShell();
  /** The jobs that have not ended, by `<scope>/<id>`. */
  readonly #running = new Map<string, Job>();
  /** The same, oldest first, by what a second caller would have to match to join. */
  readonly #byCommand = new Map<string, Job[]>();
  #closed = false;

  constructor(options: JobsOptions) {
    this.#s = {
      logsDir: options.logsDir,
      recordsDir: options.recordsDir,
      log: options.log ?? (() => {}),
      fatal: options.fatal ?? (() => {}),
      foregroundWaitMs: options.foregroundWaitMs ?? FOREGROUND_WAIT_MS,
      defaultTimeoutMs: options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
      graceMs: options.graceMs ?? STOP_GRACE_MS,
      freshPidsMs: options.freshPidsMs ?? FRESH_PIDS_MS,
      logLimitBytes: options.logLimitBytes ?? LOG_LIMIT_BYTES,
      logTailBytes: options.logTailBytes ?? LOG_TAIL_BYTES,
      source: options.source ?? DEFAULT_SOURCE,
    };
  }

  /** How long a caller waits for the job it started before the job moves to the background. */
  get foregroundWaitMs(): number {
    return this.#s.foregroundWaitMs;
  }

  /** The time limit of a waited job whose caller asked for none. */
  get defaultTimeoutMs(): number {
    return this.#s.defaultTimeoutMs;
  }

  logPath(scope: string, id: number): string {
    return join(this.#s.logsDir, scope, `j${id}.log`);
  }

  /**
   * Removes every log file of a scope (a board that was archived). A job of it that is still
   * running keeps writing to a file nobody can open, and its end then names no file.
   */
  removeLogs(scope: string): void {
    try {
      rmSync(join(this.#s.logsDir, scope), { recursive: true, force: true });
    } catch (err) {
      this.#s.log(`jobs: could not remove the logs of ${scope}: ${describe(err)}`);
    }
  }

  /** The jobs that have not ended, of one scope or of all. */
  running(scope?: string): Job[] {
    return [...this.#running.values()].filter((j) => scope === undefined || j.scope === scope);
  }

  get(scope: string, id: number): Job | undefined {
    return this.#running.get(`${scope}/${id}`);
  }

  /**
   * The one way to start a command. It is synchronous on purpose: the job is listed before this
   * returns, so a stop that comes right after (the run ending, the daemon closing) finds it.
   * An identical command in the same folder joins a job that runs in the background, unless
   * `fresh`; one whose starter still waits for it is never joined, so the command starts again.
   */
  start(spec: StartSpec): { job: Job; joined: boolean } {
    if (this.#closed) throw new JobError("ECLOSED", "the daemon is stopping, so no command is started");
    let cwd: string;
    try {
      cwd = realpathSync(spec.cwd);
    } catch (err) {
      throw new JobError("ESPAWN", `cannot start the command in ${spec.cwd}: ${describe(err)}`);
    }
    const key = `${spec.scope}\0${cwd}\0${spec.command}`;
    if (spec.fresh !== true) {
      const same = this.#byCommand.get(key)?.find((j) => j.joinable);
      if (same !== undefined) {
        same.join(spec.owner);
        return { job: same, joined: true };
      }
    }

    const tag = randomBytes(8).toString("hex");
    // Before the process exists, so that it and everything it starts get a pid after this mark.
    const mark = pidMark();
    let child: ChildProcess;
    try {
      child = spawn("/bin/sh", ["-c", GATE, "job", ...this.#shell, spec.command], {
        cwd,
        detached: true, // a session and a process group of its own
        stdio: ["ignore", "pipe", "ignore", "pipe"],
        env: { ...(spec.baseEnv ?? process.env), ...spec.env, [RUN_TAG_VAR]: tag },
      });
    } catch (err) {
      throw new JobError("ESPAWN", `cannot start the command: ${describe(err)}`);
    }
    child.on("error", () => {}); // Node reports a failed spawn, and a failed kill, as an event too
    const pid = child.pid;
    if (pid === undefined) throw new JobError("ESPAWN", "cannot start the command: its process could not be created");

    // Behind the gate nothing has run yet: abandoning it leaves nothing behind.
    const abandon = (): void => {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // gone
      }
      child.stdout?.destroy();
      (child.stdio[3] as Writable | null | undefined)?.destroy();
    };
    const start = processStartTime(pid, this.#s.source);
    if (start === null) {
      abandon();
      throw new JobError("ESPAWN", "cannot start the command: its process ended before it ran");
    }
    let job: Job;
    try {
      const id = spec.book.next();
      job = new Job(this.#s, {
        spec,
        id,
        cwd,
        pid,
        start,
        tag,
        mark,
        child,
        logPath: this.logPath(spec.scope, id),
        gone: (j) => {
          this.#running.delete(`${j.scope}/${j.id}`);
          const left = (this.#byCommand.get(key) ?? []).filter((x) => x !== j);
          if (left.length > 0) this.#byCommand.set(key, left);
          else this.#byCommand.delete(key);
        },
      });
    } catch (err) {
      abandon();
      throw new JobError("ERECORD", `cannot record the command, so it was not started: ${describe(err)}`);
    }
    this.#running.set(`${spec.scope}/${job.id}`, job);
    this.#byCommand.set(key, [...(this.#byCommand.get(key) ?? []), job]);
    job.open();
    return { job, joined: false };
  }

  /** Stops every running job that `which` picks, and resolves when each has ended or cannot be stopped. */
  async stopWhere(which: (job: Job) => boolean, by: string, reason: string): Promise<void> {
    await Promise.all(
      [...this.#running.values()].filter(which).map((j) =>
        j.stop(by, reason).catch((err: unknown) => {
          this.#s.log(`job ${j.scope}/j${j.id}: stop failed: ${describe(err)}`);
        }),
      ),
    );
  }

  /** Stops every job and refuses new ones: the daemon is going down. */
  async close(by: string = SYSTEM, reason = "the daemon is stopping"): Promise<void> {
    this.#closed = true;
    await this.stopWhere(() => true, by, reason);
  }
}
