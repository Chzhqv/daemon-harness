/**
 * One thread inside the daemon: its log, its current run and the ephemeral streaming state.
 *
 * A run belongs to the daemon. It holds no reference to any client or connection, so closing a client
 * can never stop a run. Status, usage and whether a run is open are all computed from the log.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { runLoop, type RunResult } from "../agent/loop.js";
import type { ResolvedModel } from "../config.js";
import { Jobs, looseBook, type JobBook } from "../jobs/jobs.js";
import type { StatePaths } from "../paths.js";
import { isBusy, type Delta, type Snapshot, type ThreadInfo, type ThreadStatus } from "../proto/events.js";
import type { EventLog } from "../store/event-log.js";
import type { ThreadMeta } from "../store/thread-dir.js";
import { StateTracker, type DerivedState } from "./derive.js";

export interface DeltaEvent {
  after_seq: number;
  delta: Delta;
}

export interface ThreadRuntimeOptions {
  meta: ThreadMeta;
  log: EventLog;
  paths: StatePaths;
  logMessage: (message: string) => void;
  /** The job engine the thread's commands run on. Default: one of its own on `paths`. */
  jobs?: Jobs;
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The owner of a thread's jobs: a thread has one agent and no members. */
export const THREAD_OWNER = "thread";

/** A thread's job scope, which is also the folder of its job logs. */
export function threadScope(id: number): string {
  return `t${id}`;
}

/** One past the highest job number that still has a log in `dir`, so a kept log is never overwritten. */
function nextJobNumber(dir: string): number {
  let last = 0;
  try {
    for (const name of readdirSync(dir)) {
      const m = /^j(\d+)\.log$/.exec(name);
      if (m !== null) last = Math.max(last, Number(m[1]));
    }
  } catch {
    // no folder yet: no job has run
  }
  return last + 1;
}

export class ThreadRuntime {
  readonly id: number;
  readonly log: EventLog;

  readonly #meta: ThreadMeta;
  readonly #paths: StatePaths;
  readonly #logMessage: (message: string) => void;
  readonly #jobs: Jobs;
  /** A thread's log has no job events: its jobs are numbered here and their facts are not kept. */
  readonly #jobBook: JobBook;
  readonly #tracker = new StateTracker();
  readonly #listeners = new Set<(event: DeltaEvent) => void>();
  #partialText = "";
  #partialThinking = "";
  /** The run being driven by this process, if any. */
  #current: { controller: AbortController; settled: Promise<void> } | null = null;

  constructor(options: ThreadRuntimeOptions) {
    this.#meta = options.meta;
    this.log = options.log;
    this.id = options.meta.id;
    this.#paths = options.paths;
    this.#logMessage = options.logMessage;
    this.#jobs = options.jobs ?? new Jobs({ logsDir: options.paths.jobsDir, recordsDir: options.paths.processGroupsDir, log: options.logMessage });
    this.#jobBook = looseBook(nextJobNumber(join(options.paths.jobsDir, threadScope(this.id))));
    for (const envelope of this.log.envelopes()) this.#tracker.push(envelope);
    this.log.onAppend((envelope) => {
      this.#tracker.push(envelope);
      if (envelope.event.type === "assistant_message") this.#clearPartials();
    });
  }

  #derived(): DerivedState {
    return this.#tracker.state();
  }

  #clearPartials(): void {
    this.#partialText = "";
    this.#partialThinking = "";
  }

  get status(): ThreadStatus {
    return this.#derived().status;
  }

  get busy(): boolean {
    return isBusy(this.status);
  }

  get info(): ThreadInfo {
    const state = this.#derived();
    return {
      id: this.id,
      parent: null,
      cwd: this.#meta.cwd,
      project_root: this.#meta.project_root,
      title: null,
      model: this.#meta.model,
      effort: null,
      status: state.status,
      head_seq: this.log.head,
      archived: false,
      created_ms: this.#meta.created_ms,
      updated_ms: state.updatedMs ?? this.#meta.created_ms,
      usage: state.usage,
      context: state.context,
      fresh: state.fresh,
    };
  }

  snapshot(): Snapshot {
    return {
      head_seq: this.log.head,
      status: this.status,
      steer: [],
      follow_up: [],
      partial_text: this.#partialText,
      partial_thinking: this.#partialThinking,
      partial_code: "",
      running_cell: null,
      jobs: [],
      workflows: [],
      git: null,
    };
  }

  onDelta(listener: (event: DeltaEvent) => void): () => void {
    const entry = (event: DeltaEvent): void => listener(event);
    this.#listeners.add(entry);
    return () => {
      this.#listeners.delete(entry);
    };
  }

  /**
   * Records the start of a run and starts it in the background; the caller's reply does not wait for it.
   * Appends status, user_message and run_started (Rust's order) before returning.
   */
  start(text: string, model: ResolvedModel): void {
    if (this.#current !== null || this.busy) throw new Error(`thread ${this.id} is busy`);
    const run = this.#derived().nextRun;
    this.log.append({ type: "status", status: { state: "running", run, since: Date.now() } });
    this.log.append({
      type: "user_message",
      from: { kind: "user" },
      delivery: "auto",
      hops: 0,
      content: [{ type: "text", text }],
    });
    this.log.append({ type: "run_started", run, cause: { kind: "user" } });

    const controller = new AbortController();
    const current = { controller, settled: Promise.resolve() };
    this.#current = current;
    current.settled = this.#drive(run, model, controller);
  }

  /** Stops a running run and resolves once it has settled; resolves at once when none is going. */
  async interrupt(): Promise<void> {
    const current = this.#current;
    if (current === null) return;
    current.controller.abort();
    await current.settled;
  }

  /** Runs the loop and records how it settled. Never rejects. */
  async #drive(run: number, model: ResolvedModel, controller: AbortController): Promise<void> {
    let result: RunResult;
    try {
      result = await runLoop({
        run,
        log: this.log,
        model,
        cwd: this.#meta.cwd,
        home: this.#paths.home,
        jobs: { engine: this.#jobs, scope: threadScope(this.id), book: this.#jobBook, owner: THREAD_OWNER },
        signal: controller.signal,
        onDelta: (delta) => this.#onDelta(delta),
      });
    } catch (err) {
      result = { reason: "error", error: describe(err) };
    }

    // Cleared in the same synchronous step as the settle events, so a listener told "idle" can start again.
    this.#current = null;
    this.#clearPartials();
    try {
      this.log.append(
        result.error !== undefined
          ? { type: "run_settled", run, reason: result.reason, error: result.error }
          : { type: "run_settled", run, reason: result.reason },
      );
      this.log.append({
        type: "status",
        status: { state: result.reason === "interrupted" ? "interrupted" : "idle" },
      });
    } catch (err) {
      try {
        this.#logMessage(`thread ${this.id}: could not record how run ${run} settled: ${describe(err)}`);
      } catch {
        // nothing more can be done; recovery fixes the log at the next start
      }
    }
  }

  #onDelta(delta: Delta): void {
    if (delta.kind === "text") this.#partialText += delta.delta;
    else if (delta.kind === "thinking") this.#partialThinking += delta.delta;
    const event: DeltaEvent = { after_seq: this.log.head, delta };
    for (const listener of Array.from(this.#listeners)) {
      try {
        listener(event);
      } catch {
        // a subscriber's failure is not the run's
      }
    }
  }
}
