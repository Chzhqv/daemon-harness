/**
 * Part 8b, A. The pair recipe is one line of a lead's briefing: how a builder and a reviewer work so
 * that the reviewer answers the builder and the lead is woken once, with the approved result. It is
 * said once in the whole prompt of a lead that can start workers, with the wake guard's number, for
 * both drivers; a worker and a lead that can start nobody have none of it; and it names only tools
 * and arguments that lead has.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import type { ResolvedModel } from "../config.js";
import { statePaths } from "../paths.js";
import { WAKE_GUARD_STREAK, type BoardRuntime } from "./board.js";
import { claudeBriefing } from "./drivers/claude-plugin.js";
import { BoardHub } from "./hub.js";
import { BOARD_TOOLS, boardToolSchemas, CLAUDE_SHELL_TOOLS, memberPrompt } from "./member.js";
import { BoardStore } from "./store.js";

let root: string;
let store: BoardStore;
let hub: BoardHub;
let offer = true;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "pair-briefing-")));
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

const RECIPE = `- Pair recipe for work that needs review: spawn a builder and a reviewer in one topic thread. The builder wakes the reviewer when ready; the reviewer answers waking only the builder (approve, or send back with findings); the builder wakes you only with the approved result. Await both (\`[builder, reviewer]\`): the builder alone stops at every handoff. After ${WAKE_GUARD_STREAK} worker-to-worker wakes in a row in one thread, the daemon wakes you with a \`[wake-guard]\` notice: step in or let them continue. When the pair finishes, retire the reviewer.`;
/** Parts of the recipe that no other line says. */
const PARTS = ["Pair recipe", "in one topic thread", "waking only the builder", "the approved result", "the builder alone stops at every handoff", "worker-to-worker", "[wake-guard]", "retire the reviewer"];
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

/** A lead, a worker that can start helpers, and a helper on the cheapest tier, which can start nobody. */
function board(): BoardRuntime {
  const b = hub.create({ cwd: root, lead: false });
  b.addMember({ handle: "lead", permission: "orchestrator", model: "fake/fake-model" });
  b.addMember({ handle: "w1", permission: "worker", owner: "lead", model: "fake/fake-model" });
  b.addMember({ handle: "h1", permission: "worker", owner: "w1", model: "fake/small" });
  return b;
}

describe("A. the pair recipe in a lead's briefing", () => {
  it("a lead that can start workers has it once, with the wake guard's number, after the lines on waiting and retiring", () => {
    const b = board();
    for (const driver of ["daemon", "claude"] as const) {
      const lead = prompts(b, "lead")[driver];
      expect(count(lead, RECIPE), `${driver} lead`).toBe(1);
      for (const part of PARTS) expect(count(lead, part), `${driver} lead: ${part}`).toBe(1);
      expect(count(lead, `After ${WAKE_GUARD_STREAK} worker-to-worker wakes in a row`), `${driver} lead`).toBe(1);
      // It comes after the lines it builds on: `await` with its tool, and member_retire.
      const at = lead.indexOf(RECIPE);
      expect(lead.indexOf("call board_pass with `await: { members: [...] }`"), `${driver} lead`).toBeGreaterThanOrEqual(0);
      expect(lead.indexOf("call board_pass with `await: { members: [...] }`"), `${driver} lead`).toBeLessThan(at);
      expect(lead.indexOf("retire one yourself with member_retire"), `${driver} lead`).toBeGreaterThanOrEqual(0);
      expect(lead.indexOf("retire one yourself with member_retire"), `${driver} lead`).toBeLessThan(at);
    }
  });

  it("a worker has none of it, whether or not it can start helpers", () => {
    const b = board();
    for (const driver of ["daemon", "claude"] as const) {
      for (const h of ["w1", "h1"]) {
        const worker = prompts(b, h)[driver];
        for (const part of PARTS) expect(count(worker, part), `${driver} ${h}: ${part}`).toBe(0);
        expect(count(worker, "builder"), `${driver} ${h}`).toBe(0);
      }
    }
  });

  it("a lead that can start nobody has none of it", () => {
    offer = false;
    const b = hub.create({ cwd: root, lead: false });
    b.addMember({ handle: "lead", permission: "orchestrator", model: "fake/fake-model" });
    expect(boardToolSchemas(b, "lead").map((t) => t.name)).not.toContain("member_spawn");
    for (const driver of ["daemon", "claude"] as const) {
      const lead = prompts(b, "lead")[driver];
      for (const part of PARTS) expect(count(lead, part), `${driver} lead: ${part}`).toBe(0);
      expect(count(lead, "builder"), driver).toBe(0);
    }
  });

  it("names only tools and arguments that lead has", () => {
    const b = board();
    const tools = boardToolSchemas(b, "lead");
    const names = tools.map((t) => t.name);
    const props = (name: string): Record<string, { properties?: Record<string, unknown> }> =>
      (tools.find((t) => t.name === name)?.parameters["properties"] ?? {}) as Record<string, { properties?: Record<string, unknown> }>;
    for (const driver of ["daemon", "claude"] as const) {
      const line = prompts(b, "lead")[driver].split("\n").find((l) => l.startsWith("- Pair recipe"));
      expect(line, driver).toBe(RECIPE);
      // Any board tool it names by name is one of the lead's; the topic thread it asks for is made with the lead's `thread`.
      for (const tool of BOARD_TOOLS) if (new RegExp(`\\b${tool}\\b`).test(line!)) expect(names, `${driver}: ${tool}`).toContain(tool);
      expect(line, driver).toContain("in one topic thread");
    }
    expect(names).toContain("thread");
    // What it asks the lead to do, each with the lead's own tool: spawn, a post's `wake`, `await`
    // with `members`, and the retire.
    expect(names).toEqual(expect.arrayContaining(["member_spawn", "board_post", "board_pass", "member_retire"]));
    expect(props("board_post")).toHaveProperty("wake");
    expect(props("board_pass")["await"]?.properties).toHaveProperty("members");
    // The Claude Code lead is shown those same tools in its briefing.
    const claude = prompts(b, "lead").claude;
    for (const t of ["member_spawn {", "member_retire {handle}", "board_pass {await?}", "board_post {thread, body, wake, kind?, supersedes?, pin?}"]) expect(claude, t).toContain(`- ${t}`);
  });
});
