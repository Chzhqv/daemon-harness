/**
 * The daemon's threads in memory. One runtime per thread: two runtimes on one log file would break
 * the seq, so a thread is opened once and handed out from here.
 */
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { ConfigError, loadConfig, resolveModel, type ResolvedModel } from "../config.js";
import { Jobs } from "../jobs/jobs.js";
import { eventsFile, type StatePaths } from "../paths.js";
import { SYSTEM } from "../proto/board.js";
import { EventLog, LogCorruptError } from "../store/event-log.js";
import { createThreadDir, listThreads, readThreadMeta } from "../store/thread-dir.js";
import { recoverThread } from "./recovery.js";
import { ThreadRuntime, threadScope } from "./thread.js";

export class ThreadNotFound extends Error {}
export class UnknownModel extends Error {}
export class InvalidCwd extends Error {}
/** The thread's log is corrupt. */
export class ThreadLoadError extends Error {}

export interface ThreadRegistryOptions {
  paths: StatePaths;
  logMessage: (message: string) => void;
  /** The job engine every thread's commands run on. Default: one of the registry's own on `paths`. */
  jobs?: Jobs;
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class ThreadRegistry {
  readonly #paths: StatePaths;
  readonly #logMessage: (message: string) => void;
  readonly #threads = new Map<number, ThreadRuntime>();
  readonly #jobs: Jobs;

  constructor(options: ThreadRegistryOptions) {
    this.#paths = options.paths;
    this.#logMessage = options.logMessage;
    this.#jobs = options.jobs ?? new Jobs({ logsDir: options.paths.jobsDir, recordsDir: options.paths.processGroupsDir, log: options.logMessage });
  }

  /** Recovers every thread on disk. Synchronous; runs at startup, before any client can connect. */
  recoverAll(): { recovered: number[]; failed: number[] } {
    const recovered: number[] = [];
    const failed: number[] = [];
    const metas = listThreads(this.#paths, (id, why) => {
      this.#logMessage(`recovery: skipping thread directory t${id}: ${why}`);
    });
    for (const meta of metas) {
      let log: EventLog | undefined;
      try {
        log = EventLog.open(eventsFile(this.#paths, meta.id), meta.id);
        const result = recoverThread(log);
        recovered.push(meta.id);
        this.#logMessage(
          result.interrupted !== null
            ? `recovery: thread ${meta.id}: interrupted run ${result.interrupted}, appended ${result.appended} event(s)`
            : result.appended > 0
              ? `recovery: thread ${meta.id}: appended ${result.appended} event(s)`
              : `recovery: thread ${meta.id}: nothing to do`,
        );
      } catch (err) {
        failed.push(meta.id);
        this.#logMessage(
          err instanceof LogCorruptError
            ? `recovery: thread ${meta.id} has a corrupt log and is left as it is: ${err.message}`
            : `recovery: thread ${meta.id} failed: ${describe(err)}`,
        );
      } finally {
        try {
          log?.close();
        } catch {
          // already reported or harmless
        }
      }
    }
    return { recovered, failed };
  }

  create(params: { cwd: string; model?: string; text?: string }): ThreadRuntime {
    const { cwd } = params;
    if (!isAbsolute(cwd)) throw new InvalidCwd(`cwd must be an absolute path: ${cwd}`);
    let isDir = false;
    try {
      isDir = statSync(cwd).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) throw new InvalidCwd(`cwd is not an existing directory: ${cwd}`);

    const model = this.#resolve(params.model);

    const meta = createThreadDir(this.#paths, {
      cwd,
      project_root: cwd,
      model: model.id,
      created_ms: Date.now(),
    });
    const log = EventLog.open(eventsFile(this.#paths, meta.id), meta.id);
    const runtime = new ThreadRuntime({ meta, log, paths: this.#paths, logMessage: this.#logMessage, jobs: this.#jobs });
    this.#threads.set(meta.id, runtime);
    if (params.text !== undefined) runtime.start(params.text, model);
    return runtime;
  }

  #resolve(requested: string | undefined): ResolvedModel {
    const file = this.#paths.configFile;
    let model: ResolvedModel | null;
    try {
      model = resolveModel(loadConfig(this.#paths), requested);
    } catch (err) {
      if (err instanceof ConfigError) throw new UnknownModel(`cannot resolve a model: ${err.message}`);
      throw err;
    }
    if (model === null) {
      throw new UnknownModel(
        requested === undefined
          ? `no model given and no usable default_model in ${file}`
          : `unknown model "${requested}": it must be <provider>/<model> with a provider defined in ${file}`,
      );
    }
    return model;
  }

  get(id: number): ThreadRuntime {
    const loaded = this.#threads.get(id);
    if (loaded !== undefined) return loaded;

    const meta = readThreadMeta(this.#paths, id);
    if (meta === null) throw new ThreadNotFound(`thread ${id} not found`);
    let log: EventLog;
    try {
      log = EventLog.open(eventsFile(this.#paths, id), id);
    } catch (err) {
      if (err instanceof LogCorruptError) throw new ThreadLoadError(`thread ${id} cannot be loaded: ${err.message}`);
      throw err;
    }
    const runtime = new ThreadRuntime({ meta, log, paths: this.#paths, logMessage: this.#logMessage, jobs: this.#jobs });
    this.#threads.set(id, runtime);
    return runtime;
  }

  /** Threads that are busy. */
  get running(): number {
    let n = 0;
    for (const thread of this.#threads.values()) if (thread.busy) n += 1;
    return n;
  }

  /** The ids of the threads that are busy, lowest first: the runs a stop would cut now. */
  get busyIds(): number[] {
    const ids: number[] = [];
    for (const thread of this.#threads.values()) if (thread.busy) ids.push(thread.id);
    return ids.sort((a, b) => a - b);
  }

  /** Threads in memory. */
  get loaded(): number {
    return this.#threads.size;
  }

  /**
   * Stops every run and every job of a thread, side by side, as the board hub does. A run's stop
   * ends the command it waits for; the jobs in the background are ended here. Each thread aborts
   * its run before it first waits, so the jobs are stopped in the same turn, without waiting for
   * the runs: two commands that ignore SIGTERM then take one grace, not two.
   */
  async interruptAll(): Promise<void> {
    const mine = new Set(Array.from(this.#threads.keys(), threadScope));
    const stopJobs = (): Promise<void> => this.#jobs.stopWhere((job) => mine.has(job.scope), SYSTEM, "every run was stopped");
    const runs = Promise.all(Array.from(this.#threads.values(), (thread) => thread.interrupt()));
    await Promise.all([runs, stopJobs()]);
    // Whatever a run started while it was being stopped.
    await stopJobs();
  }

  /** Closes every log. Call after interruptAll. */
  closeAll(): void {
    for (const thread of this.#threads.values()) {
      try {
        thread.log.close();
      } catch (err) {
        this.#logMessage(`thread ${thread.id}: closing the log failed: ${describe(err)}`);
      }
    }
    this.#threads.clear();
  }
}
