/**
 * Every board of the daemon. Boards are loaded and recovered at startup, before any client connects;
 * after recovery each board schedules, so members whose runs were cut short are woken again.
 */
import { existsSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, loadConfig, modelTier, resolveModel, type ClaudeDriverConfig, type ResolvedModel } from "../config.js";
import type { StatePaths } from "../paths.js";
import { HUMAN, MAIN_THREAD, formatBoardId, type BoardId, type BoardInfo } from "../proto/board.js";
import { BoardError, BoardRuntime, type Driver, type MemberAccess, type MemberSocket } from "./board.js";
import { writeBoardCommand } from "./drivers/claude.js";
import { Desktop } from "../desktop/desktop.js";
import type { BoardStore } from "./store.js";

export interface BoardHubOptions {
  store: BoardStore;
  paths: StatePaths;
  logMessage: (message: string) => void;
  /** For tests: resolve models without reading the config file. */
  resolveModel?: (id?: string) => ResolvedModel;
  /** For tests: model tiers without reading the config file. */
  modelTier?: (id: string) => number | null;
  /** For tests: how long a retire waits for a working run. */
  retireGraceMs?: number;
  /** For tests: the Claude Code driver settings, instead of `[drivers.claude]` in the config. */
  claude?: ClaudeDriverConfig;
  /** For tests: the default driver, instead of `default_driver` in the config. */
  defaultDriver?: Driver;
  /** For tests: a desktop already configured (with a fake runner), instead of `[desktop]`. */
  desktop?: Desktop;
  /** For tests, which run from the sources: the built CLI that `daemon-board` and `daemon-mcp` start. */
  cli?: string;
}

/** The CLI next to this module (dist/cli/main.js), which `daemon-board` runs; null when not built. */
function builtCli(): string | null {
  const cli = fileURLToPath(new URL("../cli/main.js", import.meta.url));
  return existsSync(cli) ? cli : null;
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class BoardHub {
  readonly #store: BoardStore;
  readonly #paths: StatePaths;
  readonly #logMessage: (message: string) => void;
  readonly #resolve: (id?: string) => ResolvedModel;
  readonly #tier: (id: string) => number | null;
  readonly #retireGraceMs: number | undefined;
  readonly #boards = new Map<BoardId, BoardRuntime>();
  readonly #resolveOption: boolean;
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
    this.#retireGraceMs = options.retireGraceMs;
    this.#claude = options.claude;
    this.#cli = options.cli;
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
  readonly #cli: string | undefined;
  #boardBin: string | null | undefined;

  #claudeConfig(): ClaudeDriverConfig {
    if (this.#claude !== undefined) return this.#claude;
    try {
      return loadConfig(this.#paths).claude ?? {};
    } catch {
      return {};
    }
  }

  /** Writes `<stateDir>/bin/daemon-board` once, pointing at this daemon's CLI. */
  #boardBinDir(): string | null {
    if (this.#boardBin !== undefined) return this.#boardBin;
    const cli = this.#cli ?? builtCli();
    try {
      this.#boardBin = cli === null ? null : dirname(writeBoardCommand(join(this.#paths.stateDir, "bin"), process.execPath, cli));
    } catch (err) {
      this.#logMessage(`could not write the daemon-board command: ${describe(err)}`);
      this.#boardBin = null;
    }
    return this.#boardBin;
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
      logMessage: this.#logMessage,
      resolveModel: this.#resolve,
      modelTier: this.#tier,
      memberAccess: () => this.memberAccess,
      memberSocket: () => this.memberSocket,
      claude: () => this.#claudeConfig(),
      boardBin: () => this.#boardBinDir(),
      defaultDriver: () => this.#defaultDriver(),
      desktop: () => this.#desktop(),
      defaultWorkerModel: () => this.#fromConfig((c) => c.defaultWorkerModel),
      providerIds: () => this.#fromConfig((c) => [...c.providers.keys()]) ?? [],
      ...(this.#retireGraceMs !== undefined ? { retireGraceMs: this.#retireGraceMs } : {}),
    });
  }

  /** Loads and recovers every board. Synchronous; call before serving. Then call `startAll`. */
  loadAll(): { boards: number; interrupted: number } {
    let interrupted = 0;
    for (const row of this.#store.boards()) {
      try {
        const runtime = this.#runtime(row.id);
        const r = runtime.recover();
        interrupted += r.interrupted.length;
        for (const h of r.interrupted) this.#logMessage(`recovery: ${formatBoardId(row.id)} @${h}: closed an interrupted run`);
        this.#boards.set(row.id, runtime);
      } catch (err) {
        this.#logMessage(`recovery: ${formatBoardId(row.id)} failed and is not loaded: ${describe(err)}`);
      }
    }
    return { boards: this.#boards.size, interrupted };
  }

  /** Wakes whoever has something pending on every board. */
  startAll(): void {
    for (const b of this.#boards.values()) b.schedule();
    void this.tidyWorktrees();
  }

  /** Removes the merged, clean worktrees of members retired while the daemon was down or busy. */
  async tidyWorktrees(): Promise<void> {
    for (const b of this.#boards.values()) {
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

  async interruptAll(): Promise<void> {
    await Promise.all([...this.#boards.values()].map((b) => b.interruptAll()));
  }

  closeAll(): void {
    for (const b of this.#boards.values()) b.close();
    this.#boards.clear();
  }
}
