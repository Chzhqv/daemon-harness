/**
 * Every board of the daemon. Boards are loaded and recovered at startup, before any client connects;
 * after recovery each board schedules, so members whose runs were cut short are woken again.
 */
import { statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { ConfigError, loadConfig, modelTier, resolveModel, type ClaudeDriverConfig, type ResolvedModel } from "../config.js";
import type { StatePaths } from "../paths.js";
import { HUMAN, MAIN_THREAD, SYSTEM, formatBoardId, type BoardId, type BoardInfo } from "../proto/board.js";
import { AGENT_WAKE_DELAY_MAX_MS, AGENT_WAKE_DELAY_MS, BoardError, BoardRuntime, HEALTH_STALL_MS, type Driver, type MemberAccess, type MemberSocket } from "./board.js";
import { IDLE_RETIRE_MS } from "./retire.js";
import { Desktop } from "../desktop/desktop.js";
import type { SweptJob } from "../daemon/orphans.js";
import { Jobs } from "../jobs/jobs.js";
import type { BoardStore } from "./store.js";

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
}

/**
 * How often every board is checked for silent members and idle workers (at most; a shorter idle or
 * silence window checks as often).
 */
export const IDLE_CHECK_MS = 30_000;

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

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
  /** The check for silent members and idle workers, every `checkMs` once `startAll` has run; the boards whose idle retire is under way. */
  #idleTimer: NodeJS.Timeout | undefined;
  readonly #idleChecking = new Set<BoardId>();
  readonly #boards = new Map<BoardId, BoardRuntime>();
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
    this.jobs = options.jobs ?? new Jobs({ logsDir: this.#paths.jobsDir, recordsDir: this.#paths.processGroupsDir, log: this.#logMessage });
    this.#claude = options.claude;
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

  create(params: { cwd: string; title?: string | null; leadModel?: string; leadDriver?: Driver; lead?: boolean; text?: string }): BoardRuntime {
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

  /** Members in a run, over every board. */
  get working(): number {
    let n = 0;
    for (const b of this.#boards.values()) n += b.working;
    return n;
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
