/**
 * A member's every model call starts with the whole call before it, byte for byte: the same tools,
 * the same system message, the same earlier messages. A provider's prompt cache matches a request
 * by its start, so one changed byte there makes the provider read everything after it again.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import { Jobs } from "../jobs/jobs.js";
import { statePaths } from "../paths.js";
import type { BoardRuntime } from "./board.js";
import { BoardHub } from "./hub.js";
import { BoardStore } from "./store.js";

let root: string;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;
let b: BoardRuntime;

async function until(cond: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 15_000;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const quiet = (): boolean => b.info().working === 0 && b.info().due === 0;
const post = (to: string, body: string): { toolCalls: { id: string; name: string; arguments: unknown }[] } => ({
  toolCalls: [{ id: `c${body.length}${to}`, name: "board_post", arguments: { thread: "general", body, wake: [to] } }],
});
/** The bodies of the calls one member made, in order. */
const callsOf = (who: string): { tools: unknown; messages: { content: unknown }[] }[] =>
  fake.requests.map((r) => r.body).filter((body) => String(body.messages[0].content).includes(`You are @${who}`));

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "daemon-prefix-"));
  const paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  fake = await startFakeModel();
  store = BoardStore.open(paths.db);
  hub = new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    jobs: new Jobs({ logsDir: paths.jobsDir, recordsDir: paths.processGroupsDir, foregroundWaitMs: 200, graceMs: 300 }),
    logMessage: () => {},
    resolveModel: () => ({ id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" }),
  });
  b = hub.create({ cwd: root, title: "Shop", lead: false });
  b.addMember({ handle: "w1", permission: "orchestrator" });
  b.addMember({ handle: "w2", permission: "worker" });
});
afterEach(async () => {
  await hub.interruptAll();
  hub.closeAll();
  store.close();
  await fake.close();
  await rm(root, { recursive: true, force: true });
});

it("starts every model call of a member with the whole call before it, in a run and across runs", async () => {
  fake.enqueueFor("You are @w1", post("w2", "your turn"), { text: "done" });
  fake.enqueueFor("You are @w2", post("w1", "all good"), { text: "done" });
  fake.enqueueFor("You are @w1", { text: "noted" });
  b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
  await until(() => fake.requests.length === 5 && quiet(), "the first round");

  // A later wake of the lead, after other members joined its threads and posted.
  fake.enqueueFor("You are @w1", post("human", "anything else?"), { text: "done" });
  b.post({ author: "human", thread: "general", body: "one more thing", wake: ["w1"] });
  await until(() => fake.requests.length === 7 && quiet(), "the second round");

  expect(callsOf("w1")).toHaveLength(5);
  expect(callsOf("w2")).toHaveLength(2);
  for (const who of ["w1", "w2"]) {
    const calls = callsOf(who);
    for (let i = 1; i < calls.length; i++) {
      const before = calls[i - 1]!;
      const now = calls[i]!;
      expect(JSON.stringify(now.tools), `${who}, call ${i + 1}: the tools`).toBe(JSON.stringify(before.tools));
      expect(now.messages.length, `${who}, call ${i + 1}: something new`).toBeGreaterThan(before.messages.length);
      expect(JSON.stringify(now.messages.slice(0, before.messages.length)), `${who}, call ${i + 1}: the start`).toBe(JSON.stringify(before.messages));
    }
  }
});
