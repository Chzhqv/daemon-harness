/**
 * Part 8c, item 8. The dossier's two lines, each said once in a member's whole prompt (its briefing
 * and, for Claude Code, the tool texts in it), and only to who can do it: the lead is told to pin
 * what every member must keep; every member is told to supersede its own outdated post instead of
 * contradicting it. A worker, which cannot pin, is told nothing of pinning.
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
  root = realpathSync(mkdtempSync(join(tmpdir(), "dossier-briefing-")));
  const paths = statePaths(join(root, "home"));
  mkdirSync(paths.stateDir, { recursive: true });
  store = BoardStore.open(paths.db);
  const model: ResolvedModel = { id: "fake/fake-model", provider: { id: "fake", url: "http://127.0.0.1:9" }, upstream: "fake-model" };
  hub = new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: () => {},
    resolveModel: (id) => ({ ...model, id: id ?? model.id }),
    modelTier: (id) => (id.includes("small") || id.includes("haiku") ? 1 : 2),
    claude: { command: "/bin/false" },
  });
});

afterEach(() => {
  hub.closeAll();
  store.close();
  rmSync(root, { recursive: true, force: true });
});

const PIN = "- Pin what every member must keep (board_post with `pin: true`).";
const SUPERSEDE = "- Supersede your own outdated post instead of contradicting it: post the correction with `supersedes: <its seq>`.";
const count = (text: string, part: string): number => text.split(part).length - 1;

/** A member's whole prompt as its driver gives it: the daemon driver's briefing and tool texts, or Claude Code's briefing with its tool texts. */
function prompt(b: BoardRuntime, h: string): string {
  const tools = boardToolSchemas(b, h);
  const spawns = tools.some((t) => t.name === "member_spawn");
  return b.fold.members.get(h)!.driver === "claude"
    ? `${memberPrompt(b.fold, h, spawns, "claude")}\n\n${claudeBriefing(tools, { codeMode: true, checked: true, shell: CLAUDE_SHELL_TOOLS })}`
    : `${memberPrompt(b.fold, h, b.spawnOffer(h) !== null)}\n${tools.map((t) => `${t.name}: ${t.description} ${JSON.stringify(t.parameters)}`).join("\n")}`;
}

describe("item 8. the dossier's lines, once each, only to who can do them", () => {
  it("the lead is told to pin, and every member to supersede its own outdated post; in both drivers", () => {
    const b = hub.create({ cwd: root, lead: false });
    b.addMember({ handle: "lead", permission: "orchestrator", model: "fake/fake-model" });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead", model: "fake/fake-model" });
    b.addMember({ handle: "h1", permission: "worker", owner: "w1", model: "fake/small" });
    b.addMember({ handle: "cc", permission: "orchestrator", driver: "claude", model: "sonnet" });
    b.addMember({ handle: "cw", permission: "worker", owner: "lead", driver: "claude", model: "haiku" });
    for (const h of ["lead", "cc"]) {
      const text = prompt(b, h);
      expect([count(text, PIN), count(text, SUPERSEDE)], h).toEqual([1, 1]);
    }
    for (const h of ["w1", "h1", "cw"]) {
      const text = prompt(b, h);
      expect([count(text, PIN), count(text, SUPERSEDE)], h).toEqual([0, 1]);
      // A worker cannot pin: nothing in its prompt asks it to.
      expect(count(text, "pin: true"), h).toBe(0);
      expect(count(text, "Pin "), h).toBe(0);
    }
  });
});
