/**
 * Part 8a, item 8. The retire's lines and tool texts come from one place, are each said once in a
 * member's whole prompt (its briefing and, for Claude Code, the tool texts in it), and name only
 * tools the member has: every worker is told how it retires itself (board_pass, which all have); a
 * lead that can start workers how it retires them; nobody is told of member_retire without it.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import type { ResolvedModel } from "../config.js";
import { statePaths } from "../paths.js";
import type { BoardRuntime } from "./board.js";
import { claudeBriefing } from "./drivers/claude-plugin.js";
import { BoardHub } from "./hub.js";
import { boardToolSchemas, CLAUDE_SHELL_TOOLS, memberPrompt } from "./member.js";
import { BoardStore } from "./store.js";

let root: string;
let store: BoardStore;
let hub: BoardHub;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "retire-briefing-")));
  const paths = statePaths(join(root, "home"));
  mkdirSync(paths.stateDir, { recursive: true });
  store = BoardStore.open(paths.db);
  const model: ResolvedModel = { id: "fake/fake-model", provider: { id: "fake", url: "http://127.0.0.1:9" }, upstream: "fake-model" };
  hub = new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: () => {},
    // No default worker model: a board whose `offer` is false can start nobody.
    resolveModel: (id) => {
      if (id === undefined && !offer) throw new Error("no default model");
      return { ...model, id: id ?? model.id };
    },
    modelTier: (id) => (id.includes("small") ? 1 : 2),
  });
});

afterEach(() => {
  hub.closeAll();
  store.close();
  rmSync(root, { recursive: true, force: true });
  offer = true;
});

let offer = true;

const WORKER = "- Retire after your summary: call board_pass with `retire: true`; workers you started retire with you. New work goes to a fresh worker. A worker left idle for 15 minutes is retired anyway.";
const LEAD = "- One task, one worker: spawn a fresh worker instead of briefing an idle one again. Workers retire after their summary; retire one yourself with member_retire (it takes its own workers too). Spawning a retired handle gives `<name>-2`; the spawn's reply has the handle it got.";
const count = (text: string, part: string): number => text.split(part).length - 1;

/** A member's whole prompt as each driver gives it: the daemon driver's briefing, or Claude Code's briefing with its tool texts. */
function prompts(b: BoardRuntime, h: string): { daemon: string; claude: string } {
  const tools = boardToolSchemas(b, h);
  const spawns = tools.some((t) => t.name === "member_spawn");
  return {
    daemon: `${memberPrompt(b.fold, h, b.spawnOffer(h) !== null)}\n${tools.map((t) => `${t.name}: ${t.description} ${JSON.stringify(t.parameters)}`).join("\n")}`,
    claude: `${memberPrompt(b.fold, h, spawns, "claude")}\n\n${claudeBriefing(tools, { codeMode: true, checked: true, shell: CLAUDE_SHELL_TOOLS })}`,
  };
}

function board(): BoardRuntime {
  const b = hub.create({ cwd: root, lead: false });
  b.addMember({ handle: "lead", permission: "orchestrator", model: "fake/fake-model" });
  b.addMember({ handle: "w1", permission: "worker", owner: "lead", model: "fake/fake-model" });
  b.addMember({ handle: "h1", permission: "worker", owner: "w1", model: "fake/small" });
  return b;
}

describe("item 8. the retire's lines, once each, naming only tools the member has", () => {
  it("every worker is told how it retires itself, and the lead how it retires its workers, once each", () => {
    const b = board();
    for (const driver of ["daemon", "claude"] as const) {
      const lead = prompts(b, "lead")[driver];
      expect([count(lead, LEAD), count(lead, WORKER)], `${driver} lead`).toEqual([1, 0]);
      expect(count(lead, "retire: true"), `${driver} lead`).toBe(0);
      for (const h of ["w1", "h1"]) {
        const worker = prompts(b, h)[driver];
        expect([count(worker, WORKER), count(worker, LEAD)], `${driver} ${h}`).toEqual([1, 0]);
        expect(count(worker, "15 minutes"), `${driver} ${h}`).toBe(1);
        expect(count(worker, "workers you started retire with you"), `${driver} ${h}`).toBe(1);
        expect(count(worker, "<name>-2"), `${driver} ${h}`).toBe(0);
      }
      // board_pass's own text leaves the rule to the line, and its `retire` is a worker's alone.
      expect(boardToolSchemas(b, "lead").find((t) => t.name === "board_pass")!.parameters["properties"]).not.toHaveProperty("retire");
      expect(boardToolSchemas(b, "w1").find((t) => t.name === "board_pass")!.parameters["properties"]).toHaveProperty("retire");
    }
  });

  it("names member_retire only to a member that has it", () => {
    const b = board();
    // h1 is on the cheapest tier and owns nobody: it has neither member_spawn nor member_retire.
    expect(boardToolSchemas(b, "h1").map((t) => t.name)).not.toContain("member_retire");
    for (const driver of ["daemon", "claude"] as const) expect(count(prompts(b, "h1")[driver], "member_retire"), driver).toBe(0);
    // w1 can start helpers: it has member_retire, and its prompt names it.
    expect(boardToolSchemas(b, "w1").map((t) => t.name)).toContain("member_retire");
    for (const driver of ["daemon", "claude"] as const) expect(count(prompts(b, "w1")[driver], "member_retire"), driver).toBeGreaterThan(0);
  });

  it("a lead that can start nobody is not told how to retire workers", () => {
    offer = false;
    const b = hub.create({ cwd: root, lead: false });
    b.addMember({ handle: "lead", permission: "orchestrator", model: "fake/fake-model" });
    expect(boardToolSchemas(b, "lead").map((t) => t.name)).not.toContain("member_retire");
    for (const driver of ["daemon", "claude"] as const) {
      const lead = prompts(b, "lead")[driver];
      expect(count(lead, LEAD), driver).toBe(0);
      expect(count(lead, "member_retire"), driver).toBe(0);
    }
  });
});
