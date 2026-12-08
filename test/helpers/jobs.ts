import { join } from "node:path";
import { Jobs, looseBook, type JobEvent, type JobScope, type JobsOptions } from "../../src/jobs/jobs.js";

export interface ScratchJobs {
  engine: Jobs;
  /** One member's scope on the engine: what a tool context carries. */
  scope: JobScope;
  /** Every job fact the engine wrote, in order. */
  events: JobEvent[];
  logsDir: string;
  recordsDir: string;
}

/**
 * A job engine on a scratch folder, for a test that runs a tool or the run loop by hand, with no
 * board behind it. Close the engine when the test is over: `await jobs.engine.close()`.
 */
export function scratchJobs(root: string, options: Partial<JobsOptions> = {}, owner = "tester"): ScratchJobs {
  const events: JobEvent[] = [];
  const logsDir = join(root, "jobs");
  const recordsDir = join(root, "process-groups");
  const engine = new Jobs({ logsDir, recordsDir, ...options });
  return { engine, events, logsDir, recordsDir, scope: { engine, scope: "t1", book: looseBook(1, (e) => events.push(e)), owner } };
}
