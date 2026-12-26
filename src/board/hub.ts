/**
 * Every board of the daemon. Boards are loaded and recovered at startup, before any client connects;
 * after recovery each board schedules, so members whose runs were cut short are woken again.
 */
import { readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { ConfigError, loadConfig, modelTier, resolveModel, type ClaudeDriverConfig, type LimitsConfig, type ResolvedModel } from "../config.js";
import type { StatePaths } from "../paths.js";
import { GENERAL_THREAD, HUMAN, MAIN_THREAD, SYSTEM, formatBoardId, type AttentionItem, type BoardId, type BoardInfo, type Handle, type Recap, type Recipe, type SearchResult, type UsageReport } from "../proto/board.js";
import { AGENT_WAKE_DELAY_MAX_MS, AGENT_WAKE_DELAY_MS, BoardError, BoardRuntime, HEALTH_STALL_MS, type Driver, type MemberAccess, type MemberSocket, type Notice, type RestartCut } from "./board.js";
import { recapBoards } from "./recap.js";
import { IDLE_RETIRE_MS } from "./retire.js";
import { Desktop } from "../desktop/desktop.js";
import type { SweptJob } from "../daemon/orphans.js";
import { Jobs } from "../jobs/jobs.js";
import { snippet } from "./search.js";
import { RunSlots } from "./slots.js";
import type { BoardStore } from "./store.js";
import { usageReport, type UsageMember } from "./usage.js";

export interface BoardHubOptions {
  store: BoardStore;
  paths: StatePaths;
  logMessage: (message: string) => void;
  /** For tests: resolve models without reading the config file. */
  resolveModel?: (id?: string) => ResolvedModel;
  /** For tests: model tiers without reading the config file. */
  modelTier?: (id: string) => number | null;
  /** For tests: the job engine, instead of one on `paths.jobsDir` with the usual waits and limits. */
  jobs?: Jobs;
  /** For tests: the Claude Code driver settings, instead of `[drivers.claude]` in the config. */
  claude?: ClaudeDriverConfig;
  /** For tests: the default driver, instead of `default_driver` in the config. */
  defaultDriver?: Driver;
  /** For tests: a desktop already configured (with a fake runner), instead of `[desktop]`. */
  desktop?: Desktop;
  /** For tests: how long a wake caused by agent posts alone waits after the last of them, instead of 2 s. */
  agentWakeDelayMs?: number;
  /** For tests: and at most after the first, instead of 8 s. */
  agentWakeDelayMaxMs?: number;
  /** For tests: how long a worker is idle before the system retires it, instead of 15 minutes. */
  idleRetireMs?: number;
  /** For tests: how long a member in a run is silent before its owner is told, instead of 10 minutes. */
  healthStallMs?: number;
  /** For tests: how often every board is checked, instead of `IDLE_CHECK_MS` (or the shorter window). */
  checkMs?: number;
  /** Told of each notice of any board. Unset: nobody is. */
  notify?: (notice: Notice) => void;
  /** For tests: the worktree setup of a repository, instead of `[projects]` in the config. */
  worktreeSetup?: (repo: string) => string | undefined;
  /** For tests: the limits, read at each use, instead of `[limits]` in the config. */
  limits?: LimitsConfig;
  /** The folder the `js` tool loads QuickJS from: the daemon's copy pinned for its build. Unset: where it is installed. */
  quickjs?: string;
}

/**
 * How often every board is checked for silent members and idle workers (at most; a shorter idle or
 * silence window checks as often).
 */
export const IDLE_CHECK_MS = 30_000;

/**
 * How long an upgrade that is not forced waits, in the daemon, for the members in a run to settle
 * before it cuts their runs. A restart does not wait.
 */
export const RESTART_DRAIN_MS = 5 * 60_000;
/** How often the drain looks whether a member is still in a run. */
export const DRAIN_LOOK_MS = 500;
/** The note a restart or an upgrade leaves the next daemon, in the state folder: what it cut. */
export const RESTART_NOTE_FILE = "restart.json";

const RestartNoteSchema = z.object({
  /** The build of the daemon that wrote it. */
  from: z.string(),
  members: z.array(
    z.object({
      board: z.number().int().positive(),
      handle: z.string().min(1),
      run: z.number().int().positive().nullable(),
      jobs: z.array(z.number().int().positive()),
    }),
  ),
});

/** What a restart cut: each member whose run it cut or whose jobs it stopped. */
export interface RestartNote {
  from: string;
  members: RestartCut[];
}

/** Writes the restart's note for the next daemon, atomically: a temporary file, renamed. Throws when it cannot. */
export function writeRestartNote(stateDir: string, note: RestartNote): void {
  const file = join(stateDir, RESTART_NOTE_FILE);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(note, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

/**
 * Reads the note the last restart left, if there is one, and deletes it, so it is applied once. A note
 * that cannot be read is logged and ignored. Null when there is none to apply.
 */
export function takeRestartNote(stateDir: string, log: (message: string) => void): RestartNote | null {
  const file = join(stateDir, RESTART_NOTE_FILE);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    log(`ignoring the restart note ${file}: ${describe(err)}`);
    text = "";
  }
  try {
    rmSync(file, { force: true });
  } catch (err) {
    log(`could not delete the restart note ${file}: ${describe(err)}`);
  }
  if (text === "") return null;
  try {
    return RestartNoteSchema.parse(JSON.parse(text));
  } catch (err) {
    log(`ignoring the unreadable restart note ${file}: ${describe(err)}`);
    return null;
  }
}

/** The `[restart]` post that tells a member what a restart cut. */
export function restartText(cut: RestartCut): string {
  const one = cut.jobs.length === 1;
  const ids = cut.jobs.map((j) => `j${j}`).join(", ");
  if (cut.run !== null) {
    const jobs = cut.jobs.length === 0 ? "" : `, and your ${one ? "job" : "jobs"} ${ids} ${one ? "was" : "were"} stopped`;
    return `[restart] @${cut.handle}: the daemon restarted while your run ${cut.run} was open: the run was cut${jobs}.`;
  }
  return `[restart] @${cut.handle}: the daemon restarted while your ${one ? "job" : "jobs"} ${ids} ran: ${one ? "it was" : "they were"} stopped.`;
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class BoardHub {
  readonly #store: BoardStore;
  readonly #paths: StatePaths;
  readonly #logMessage: (message: string) => void;
  readonly #resolve: (id?: string) => ResolvedModel;
  readonly #tier: (id: string) => number | null;
  /** How long a wake by agent posts alone waits after the last of them, and at most after the first. */
  readonly agentWakeDelay: { ms: number; maxMs: number };
  /** How long a worker is idle before the system retires it. */
  readonly idleRetireMs: number;
  /** How long a member in a run is silent before its owner is told. */
  readonly healthStallMs: number;
  /** How often every board is checked for silent members and idle workers. */
  readonly checkMs: number;
  /** The folder the `js` tool loads QuickJS from; undefined: where it is installed. */
  readonly quickjs: string | undefined;
  /** The check for silent members and idle workers, every `checkMs` once `startAll` has run; the boards whose idle retire is under way. */
  #idleTimer: NodeJS.Timeout | undefined;
  readonly #idleChecking = new Set<BoardId>();
  readonly #boards = new Map<BoardId, BoardRuntime>();
  /** Set by the drain before a restart or an upgrade: from then on no board starts a run or retires an idle worker. */
  #draining = false;
  readonly #resolveOption: boolean;
  /** The job engine of every board: each command a member runs is one of its jobs. */
  readonly jobs: Jobs;
  /** Set by the daemon once its HTTP door is open; runs started after that get member tokens. */
  memberAccess: MemberAccess | null = null;
  /** The member API's socket, set by the daemon once it is open; Claude Code members need it. */
  memberSocket: MemberSocket | null = null;

  constructor(options: BoardHubOptions) {
    this.#store = options.store;
    this.#paths = options.paths;
    this.#logMessage = options.logMessage;
    this.#resolveOption = options.resolveModel !== undefined;
    this.#resolve = options.resolveModel ?? ((id) => this.#resolveFromConfig(id));
    this.#tier = options.modelTier ?? ((id) => this.#tierFromConfig(id));
    this.agentWakeDelay = { ms: options.agentWakeDelayMs ?? AGENT_WAKE_DELAY_MS, maxMs: options.agentWakeDelayMaxMs ?? AGENT_WAKE_DELAY_MAX_MS };
    this.idleRetireMs = options.idleRetireMs ?? IDLE_RETIRE_MS;
    this.healthStallMs = options.healthStallMs ?? HEALTH_STALL_MS;
    this.checkMs = options.checkMs ?? Math.min(IDLE_CHECK_MS, this.idleRetireMs, this.healthStallMs);
    this.quickjs = options.quickjs;
    this.jobs = options.jobs ?? new Jobs({ logsDir: this.#paths.jobsDir, recordsDir: this.#paths.processGroupsDir, log: this.#logMessage });
    this.#claude = options.claude;
    this.#limitsOption = options.limits;
    this.#notify = options.notify;
    this.#worktreeSetup = options.worktreeSetup ?? ((repo) => this.#setupFromConfig(repo));
    this.#defaultDriverOption = options.defaultDriver;
    this.#desktopOption = options.desktop;
    this.#desk = options.desktop ?? new Desktop({ screensDir: join(this.#paths.stateDir, "screens") });
  }

  readonly #desktopOption: Desktop | undefined;
  /** The machine's one desktop: its lock is shared by every board. */
  readonly #desk: Desktop;

  /** The desktop, configured from `[desktop]` each time, so turning it on needs no restart. */
  #desktop(): Desktop {
    if (this.#desktopOption === undefined) {
      let cfg: { enabled: boolean; display?: string } = { enabled: false };
      try {
        cfg = loadConfig(this.#paths).desktop ?? cfg;
      } catch {
        // a broken config leaves it off
      }
      this.#desk.configure(cfg);
    }
    return this.#desk;
  }

  /** Who holds the desktop now, e.g. "@w1 on b3", or null. */
  get desktopHolder(): string | null {
    return this.#desk.holder;
  }

  readonly #notify: ((notice: Notice) => void) | undefined;
  readonly #worktreeSetup: (repo: string) => string | undefined;

  /** `worktree_setup` of the `[projects]` entry whose folder is `repo`, compared as real paths. */
  #setupFromConfig(repo: string): string | undefined {
    const real = (dir: string): string => {
      try {
        return realpathSync(dir);
      } catch {
        return dir;
      }
    };
    for (const [dir, project] of this.#fromConfig((c) => c.projects) ?? []) {
      if (real(dir === "~" || dir.startsWith("~/") ? join(this.#paths.home, dir.slice(1)) : dir) === real(repo)) return project.worktreeSetup;
    }
    return undefined;
  }

  readonly #limitsOption: LimitsConfig | undefined;
  /** The limits last read from the config: they stay while it cannot be read, so a typo there lifts no limit. */
  #lastLimits: LimitsConfig = {};

  /** `[limits]` from the config, read each time, so a change needs no restart. */
  #limits(): LimitsConfig {
    if (this.#limitsOption !== undefined) return this.#limitsOption;
    return (this.#lastLimits = this.#fromConfig((c) => c.limits ?? {}) ?? this.#lastLimits);
  }

  /** The cap on runs at once over every board, and who waits for a slot. */
  readonly slots = new RunSlots({
    max: () => this.#limits().maxRuns,
    running: () => this.working,
    schedule: (board) => this.#boards.get(board)?.schedule(),
  });

  readonly #defaultDriverOption: Driver | undefined;

  /** `default_driver` from the config, read each time, so a change needs no restart. */
  #defaultDriver(): Driver {
    if (this.#defaultDriverOption !== undefined) return this.#defaultDriverOption;
    try {
      return loadConfig(this.#paths).defaultDriver ?? "daemon";
    } catch {
      return "daemon";
    }
  }

  readonly #claude: ClaudeDriverConfig | undefined;

  #claudeConfig(): ClaudeDriverConfig {
    if (this.#claude !== undefined) return this.#claude;
    try {
      return loadConfig(this.#paths).claude ?? {};
    } catch {
      return {};
    }
  }

  /** One value of the config, read now; undefined when the config cannot be read. */
  #fromConfig<T>(pick: (config: ReturnType<typeof loadConfig>) => T): T | undefined {
    if (this.#resolveOption) return undefined; // tests that resolve models themselves have no config file
    try {
      return pick(loadConfig(this.#paths));
    } catch {
      return undefined;
    }
  }

  #tierFromConfig(id: string): number | null {
    try {
      return modelTier(loadConfig(this.#paths), id);
    } catch {
      return modelTier({}, id); // a broken config still has the built-in tiers
    }
  }

  #resolveFromConfig(requested?: string): ResolvedModel {
    // What this says can reach a member (a refused spawn), so it never names the config file.
    let model: ResolvedModel | null;
    let providers: string[] = [];
    try {
      const config = loadConfig(this.#paths);
      providers = [...config.providers.keys()];
      model = resolveModel(config, requested);
    } catch (err) {
      if (err instanceof ConfigError) throw new Error(`cannot resolve a model: ${err.message}`);
      throw err;
    }
    if (model === null) {
      throw new Error(
        requested === undefined
          ? "no model given, and the daemon's config names no usable default_model"
          : `unknown model "${requested}": the daemon driver takes <provider>/<model>${providers.length > 0 ? `, with one of these providers: ${providers.join(", ")}` : ", and no provider is configured"}`,
      );
    }
    return model;
  }

  #runtime(id: BoardId): BoardRuntime {
    return new BoardRuntime(id, {
      store: this.#store,
      paths: this.#paths,
      jobs: this.jobs,
      logMessage: this.#logMessage,
      resolveModel: this.#resolve,
      modelTier: this.#tier,
      memberAccess: () => this.memberAccess,
      memberSocket: () => this.memberSocket,
      claude: () => this.#claudeConfig(),
      defaultDriver: () => this.#defaultDriver(),
      desktop: () => this.#desktop(),
      defaultWorkerModel: () => this.#fromConfig((c) => c.defaultWorkerModel),
      providerIds: () => this.#fromConfig((c) => [...c.providers.keys()]) ?? [],
      agentWakeDelayMs: this.agentWakeDelay.ms,
      agentWakeDelayMaxMs: this.agentWakeDelay.maxMs,
      idleRetireMs: this.idleRetireMs,
      healthStallMs: this.healthStallMs,
      worktreeSetup: this.#worktreeSetup,
      slots: this.slots,
      ...(this.#notify !== undefined ? { notify: this.#notify } : {}),
      defaultBudget: () => this.#limits().boardBudgetMicros,
      draining: () => this.#draining,
      ...(this.quickjs !== undefined ? { quickjs: this.quickjs } : {}),
    });
  }

  /** Loads and recovers every board. Synchronous; call before serving. Then call `startAll`. */
  loadAll(swept: readonly SweptJob[] = []): { boards: number; interrupted: number; jobs: number } {
    let interrupted = 0;
    let jobs = 0;
    for (const row of this.#store.boards()) {
      try {
        const runtime = this.#runtime(row.id);
        const r = runtime.recover(swept);
        interrupted += r.interrupted.length;
        jobs += r.jobs.length;
        for (const j of r.jobs) this.#logMessage(`recovery: ${formatBoardId(row.id)} job j${j}: recorded its end`);
        for (const h of r.interrupted) this.#logMessage(`recovery: ${formatBoardId(row.id)} @${h}: closed an interrupted run`);
        this.#boards.set(row.id, runtime);
      } catch (err) {
        this.#logMessage(`recovery: ${formatBoardId(row.id)} failed and is not loaded: ${describe(err)}`);
      }
    }
    return { boards: this.#boards.size, interrupted, jobs };
  }

  /** Wakes whoever has something pending on every board, and starts the check for silent members and idle workers. */
  startAll(): void {
    for (const b of this.#boards.values()) b.schedule();
    void this.tidyWorktrees();
    if (this.#idleTimer === undefined) {
      this.#idleTimer = setInterval(() => this.#check(), this.checkMs);
      this.#idleTimer.unref();
    }
  }

  /**
   * On every board: reports the members that have been silent in a run too long, then retires the
   * idle workers; a board still busy with its last retire is left for the next.
   */
  #check(): void {
    this.slots.freed(); // the cap may have been raised in the config
    for (const b of this.#boards.values()) {
      try {
        const silent = b.reportSilent();
        if (silent.length > 0) this.#logMessage(`${formatBoardId(b.id)}: reported ${silent.map((h) => `@${h}`).join(", ")} to their owners: silent for ${b.healthWindowMs / 1000} s`);
      } catch (err) {
        this.#logMessage(`${formatBoardId(b.id)}: the check for silent members failed: ${describe(err)}`);
      }
      if (this.#idleChecking.has(b.id)) continue;
      this.#idleChecking.add(b.id);
      b.retireIdle()
        .then((gone) => {
          if (gone.length > 0) this.#logMessage(`${formatBoardId(b.id)}: retired ${gone.map((h) => `@${h}`).join(", ")}: idle for ${b.idleWindowMs / 1000} s`);
        })
        .catch((err: unknown) => this.#logMessage(`${formatBoardId(b.id)}: the check for idle workers failed: ${describe(err)}`))
        .finally(() => this.#idleChecking.delete(b.id));
    }
  }

  #stopIdleCheck(): void {
    clearInterval(this.#idleTimer);
    this.#idleTimer = undefined;
  }

  /**
   * Removes the merged, clean worktrees of members retired while the daemon was down or busy, and the
   * temp and plugin folders of retired members and of archived boards.
   */
  async tidyWorktrees(): Promise<void> {
    for (const b of this.#boards.values()) {
      await b.tidyFolders();
      try {
        const kept = await b.tidyWorktrees();
        for (const k of kept) this.#logMessage(`board ${b.id}: kept the worktree of @${k.handle}: ${k.reason}`);
      } catch (err) {
        this.#logMessage(`board ${b.id}: could not tidy worktrees: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  create(params: { cwd: string; title?: string | null; leadModel?: string; leadDriver?: Driver; lead?: boolean; text?: string; recipe?: Recipe }): BoardRuntime {
    const { cwd } = params;
    if (!isAbsolute(cwd)) throw new BoardError("EINVALID", `cwd must be an absolute path: ${cwd}`);
    let isDir = false;
    try {
      isDir = statSync(cwd).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) throw new BoardError("EINVALID", `cwd is not an existing directory: ${cwd}`);
    const withLead = params.lead ?? true;
    if (withLead && (params.leadDriver ?? this.#defaultDriver()) !== "claude") {
      // Refuse before anything is written, so a bad model leaves no half-made board behind.
      try {
        this.#resolve(params.leadModel);
      } catch (err) {
        throw new BoardError("EINVALID", describe(err));
      }
    }

    const env = this.#store.createBoard({ cwd, project_root: cwd, title: params.title ?? null });
    const runtime = this.#runtime(env.board);
    this.#boards.set(env.board, runtime);
    // Before the lead and the first message: the recipe's steps are in the dossier of the lead's first run.
    if (params.recipe !== undefined) runtime.setRecipe(HUMAN, params.recipe);
    if (withLead) {
      runtime.addMember({
        handle: "lead",
        permission: "orchestrator",
        ...(params.leadModel !== undefined ? { model: params.leadModel } : {}),
        ...(params.leadDriver !== undefined ? { driver: params.leadDriver } : {}),
      });
      if (params.text !== undefined && params.text.trim() !== "") {
        runtime.post({ author: HUMAN, thread: MAIN_THREAD, body: params.text, wake: ["lead"] });
      }
    }
    return runtime;
  }

  get(id: BoardId): BoardRuntime {
    const b = this.#boards.get(id);
    if (b === undefined) throw new BoardError("ENOTFOUND", `board ${formatBoardId(id)} not found`);
    return b;
  }

  list(): BoardInfo[] {
    return [...this.#boards.values()].map((b) => b.info());
  }

  /**
   * Usage over every board, archived ones too: tokens, cost and how much the prompt cache gave, read
   * from the members' traces. Other work gets its turn between two boards, since a long history
   * takes a while to read.
   */
  async usage(sinceMs: number | null = null): Promise<UsageReport> {
    const members: UsageMember[] = [];
    for (const b of this.#boards.values()) {
      const clients = new Set([...b.fold.members.values()].filter((m) => m.permission === "client").map((m) => m.handle));
      for (const m of b.fold.members.values()) {
        members.push({ board: b.id, title: b.fold.title, handle: m.handle, driver: m.driver, trace: this.#store.replyEnvelopes(b.id, m.handle), clients });
      }
      await new Promise<void>((next) => setImmediate(next));
    }
    return usageReport(members, { since_ms: sinceMs });
  }

  /** What waits for the human, over every board that is not archived, oldest first. */
  attention(now = Date.now()): AttentionItem[] {
    return [...this.#boards.values()]
      .filter((b) => !b.fold.archived)
      .flatMap((b) => b.attention(now))
      .sort((a, b) => a.at_ms - b.at_ms || a.board - b.board || a.seq - b.seq);
  }

  /**
   * `board.search`: the posts whose body contains `text`, newest first, over one board (`board`,
   * archived or not) or over every board that is not archived (`all`: those too). A query over the
   * `posts` table and nothing kept: which boards are archived and which posts are superseded come
   * from the folds.
   */
  search(params: { text: string; board?: BoardId; author?: Handle; sinceMs?: number; limit: number; all?: boolean }): { results: SearchResult[]; total: number } {
    const boards = params.board !== undefined ? [this.get(params.board)] : [...this.#boards.values()].filter((b) => params.all === true || !b.fold.archived);
    const { posts, total } = this.#store.searchPosts({
      text: params.text,
      boards: boards.map((b) => b.id),
      limit: params.limit,
      ...(params.author !== undefined ? { author: params.author } : {}),
      ...(params.sinceMs !== undefined ? { sinceMs: params.sinceMs } : {}),
    });
    const results = posts.map((p): SearchResult => {
      const fold = this.get(p.board_id).fold;
      return {
        board: p.board_id,
        board_title: fold.title,
        seq: p.seq,
        thread: p.thread_id,
        thread_slug: fold.threads.get(p.thread_id)?.slug ?? `t${p.thread_id}`,
        author: p.author,
        at_ms: p.at_ms,
        superseded_by: fold.superseded.get(p.seq) ?? null,
        snippet: snippet(p.body, params.text),
        body: p.body,
      };
    });
    return { results, total };
  }

  /**
   * What happened from `since` on, on every loaded board or on `board` alone: the boards with an
   * event in that window, the last active first, and their sums.
   */
  recap(since: number, board?: BoardId): Recap {
    const now = Date.now();
    const boards = board !== undefined ? [this.get(board)] : [...this.#boards.values()];
    return recapBoards(boards.map((b) => b.recap(since, now)), since, now);
  }

  /** Members in a run, over every board. */
  get working(): number {
    let n = 0;
    for (const b of this.#boards.values()) n += b.working;
    return n;
  }

  /** Whether work is under way: a member of any board is in a run, or a job of any board is running. */
  get busy(): boolean {
    if (this.working > 0) return true;
    // The engine also runs the commands of threads, under scopes of their own.
    const mine = new Set([...this.#boards.keys()].map(formatBoardId));
    return this.jobs.running().some((job) => mine.has(job.scope));
  }

  /**
   * Whether a member of any board, on hold until its usage limit resets, runs again by itself
   * within `ms` from now.
   */
  resumesWithin(ms: number): boolean {
    const by = Date.now() + ms;
    for (const b of this.#boards.values()) {
      const at = b.resumesAt;
      if (at !== null && at <= by) return true;
    }
    return false;
  }

  /** Whether the daemon drains for a restart or an upgrade. */
  get draining(): boolean {
    return this.#draining;
  }

  /**
   * The drain before a restart or an upgrade stops the daemon. From now on no board starts a run
   * (what would wake a member stays in the log) or retires an idle worker; members in a run go on,
   * and are still given what comes for them. It waits until no member of any board is in a run, at
   * most `maxMs` (0 for a restart or a forced upgrade): it looks every `DRAIN_LOOK_MS`, and first
   * before any wait, so an idle hub returns at once. Returns what the stop then cuts: each member
   * still in a run, with the run, and each with a job it started still running, with those jobs.
   * The window is on the monotonic clock, so a change of the wall clock neither ends it early nor
   * makes it longer.
   */
  async drain(maxMs: number): Promise<RestartCut[]> {
    this.#draining = true;
    const deadline = performance.now() + maxMs;
    while (performance.now() < deadline && this.working > 0) await sleep(DRAIN_LOOK_MS);
    return [...this.#boards.values()].flatMap((b) => b.restartCuts());
  }

  /**
   * After a restart, before `startAll`: tells each member the note names what was cut, if it is on a
   * loaded board that is not archived and it is not retired. One system post in #general that wakes
   * only that member, so its first run is given it with the ends of its jobs and the posts of its cut
   * run. Returns the members told, as `b<n> @<handle>`.
   */
  tellRestart(note: RestartNote): string[] {
    const told: string[] = [];
    for (const cut of note.members) {
      const b = this.#boards.get(cut.board);
      const m = b?.fold.members.get(cut.handle);
      if (b === undefined || b.fold.archived || m === undefined || m.retired !== null || (cut.run === null && cut.jobs.length === 0)) continue;
      try {
        b.post({ author: SYSTEM, thread: GENERAL_THREAD, body: restartText(cut), wake: [cut.handle] });
        told.push(`${formatBoardId(cut.board)} @${cut.handle}`);
      } catch (err) {
        this.#logMessage(`${formatBoardId(cut.board)}: the restart post for @${cut.handle} failed: ${describe(err)}`);
      }
    }
    return told;
  }

  get loaded(): number {
    return this.#boards.size;
  }

  /**
   * Stops every run and every job of a board, side by side. A run's stop ends the command it
   * waits for, and that end names the member; the jobs in the background are ended here, by the
   * system. The runs are told first and the jobs in the same turn, without waiting for the runs:
   * a job that ignores SIGTERM takes the whole grace before it is killed, and one stop after
   * the other would add the two graces up, past what a stopping daemon waits. No run starts
   * afterwards, so no job does either.
   */
  async interruptAll(): Promise<void> {
    this.#stopIdleCheck();
    const mine = new Set([...this.#boards.keys()].map(formatBoardId));
    const stopJobs = (): Promise<void> => this.jobs.stopWhere((job) => mine.has(job.scope), SYSTEM, "the daemon is stopping");
    // Each board's `interruptAll` aborts its runs before it first waits, so every waited job is
    // already being stopped by its member when `stopJobs` looks, and that stop is joined.
    const runs = Promise.all([...this.#boards.values()].map((b) => b.interruptAll()));
    await Promise.all([runs, stopJobs()]);
    // Whatever a run started while it was being stopped.
    await stopJobs();
  }

  closeAll(): void {
    this.#stopIdleCheck();
    for (const b of this.#boards.values()) b.close();
    this.#boards.clear();
  }
}
