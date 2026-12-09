/**
 * Part 8c, B and G. The tools come from the one catalog both drivers are given: every member's
 * board_post has `supersedes`, and only the lead's has `pin`. board_read has `pinned_only` and
 * `include_superseded`; it leaves a superseded post out unless asked for, and a post's head says
 * "pinned", what it supersedes and what superseded it.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import type { ResolvedModel } from "../config.js";
import { statePaths } from "../paths.js";
import type { BoardRuntime } from "./board.js";
import { claudeBriefing, memberPluginFiles } from "./drivers/claude-plugin.js";
import { BoardError } from "./errors.js";
import { BoardHub } from "./hub.js";
import { boardTool, boardToolSchemas, CLAUDE_SHELL_TOOLS, memberTools } from "./member.js";
import { BoardStore } from "./store.js";

let root: string;
let store: BoardStore;
let hub: BoardHub;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "dossier-tools-")));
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
    modelTier: (id) => (id.includes("haiku") ? 1 : 2),
    claude: { command: "/bin/false" },
  });
});

afterEach(() => {
  hub.closeAll();
  store.close();
  rmSync(root, { recursive: true, force: true });
});

/** A lead and a worker of each driver. Nobody is woken here, so nothing runs. */
function board(): BoardRuntime {
  const b = hub.create({ cwd: root, lead: false });
  b.addMember({ handle: "lead", permission: "orchestrator", model: "fake/fake-model" });
  b.addMember({ handle: "w1", permission: "worker", owner: "lead", model: "fake/fake-model" });
  b.addMember({ handle: "cc", permission: "orchestrator", driver: "claude", model: "sonnet" });
  b.addMember({ handle: "cw", permission: "worker", owner: "lead", driver: "claude", model: "haiku" });
  return b;
}

type Tool = { name: string; description: string; parameters: Record<string, unknown> };
const args = (tools: readonly Tool[], name: string): string[] => Object.keys((tools.find((t) => t.name === name)?.parameters["properties"] ?? {}) as Record<string, unknown>);

/** The board tools a Claude Code member's plugin holds, as written into the plugin's module. */
function baked(b: BoardRuntime, h: string): Tool[] {
  const module = memberPluginFiles(boardToolSchemas(b, h)).find(([path]) => path === "hooks/register.tsx")![1];
  const json = /const BOARD_TOOLS: ToolInfo\[\] = (.*);\n/.exec(module)![1]!;
  return (JSON.parse(json) as { name: string; description: string; inputSchema: Record<string, unknown> }[]).map((t) => ({ name: t.name, description: t.description, parameters: t.inputSchema }));
}

describe("B. board_post: supersedes for every member, pin for the lead only, in both drivers", () => {
  it("the daemon driver's run tools and the Claude Code member's plugin and briefing", () => {
    const b = board();
    const want = { lead: true, w1: false, cc: true, cw: false } as const;
    for (const [h, pins] of Object.entries(want)) {
      const claude = b.fold.members.get(h)!.driver === "claude";
      const tools = claude ? baked(b, h) : memberTools(b, h).schemas;
      const post = args(tools, "board_post");
      expect(post, h).toContain("supersedes");
      expect(post.includes("pin"), h).toBe(pins);
      if (claude) {
        // Under Code Mode the model reads no schema: the briefing names each argument.
        const text = claudeBriefing(boardToolSchemas(b, h), { codeMode: true, checked: true, shell: CLAUDE_SHELL_TOOLS });
        expect(text, h).toContain(`- board_post {thread, body, wake, kind?, supersedes?${pins ? ", pin?" : ""}}`);
        expect(text.includes("\n    pin: "), h).toBe(pins);
        expect(text, h).toContain("\n    supersedes: ");
      }
    }
    // A worker is told it replaces only its own posts; the lead, that it may not replace the human's.
    const said = (h: string): string => JSON.stringify(boardToolSchemas(b, h).find((t) => t.name === "board_post")!.parameters);
    expect(said("w1")).toContain("an earlier post of yours");
    expect(said("lead")).toContain("not one the human wrote or pinned");
    // board_read's two filters are everyone's.
    for (const h of Object.keys(want)) expect(args(boardToolSchemas(b, h), "board_read"), h).toEqual(expect.arrayContaining(["pinned_only", "include_superseded"]));
  });

  it("the tool pins for the lead and supersedes for anyone; a worker's pin is refused by the board, whatever its schema offered", async () => {
    const b = board();
    const call = (h: string, a: Record<string, unknown>) => boardTool(b, h, "board_post", { thread: "general", body: `by ${h}`, wake: [], ...a }, new AbortController().signal);
    const pinned = await call("lead", { pin: true });
    expect(pinned?.text).toMatch(/^posted #(\d+) in #general \(t2\), pinned; woke nobody$/);
    const seq = b.fold.dossier[0]!.seq;
    const own = (await call("w1", {}))!.text;
    const old = Number(/#(\d+)/.exec(own)![1]);
    expect((await call("w1", { supersedes: old }))?.text).toMatch(new RegExp(`^posted #\\d+ in #general \\(t2\\); #${old} is superseded; woke nobody$`));
    await expect(call("w1", { pin: true })).rejects.toThrow(new BoardError("EPERM", "only the lead or the human pins a post; ask your lead to pin it"));
    expect(b.fold.dossier.map((p) => p.seq)).toEqual([seq]);
  });
});

describe("G. board_read: pinned_only, include_superseded, and the heads of pinned and superseded posts", () => {
  it("leaves a superseded post out unless asked for, and marks what is pinned and what replaced what", async () => {
    const b = board();
    const read = async (a: Record<string, unknown> = {}): Promise<string> => (await boardTool(b, "w1", "board_read", a, new AbortController().signal))!.text;
    const decision = b.post({ author: "lead", thread: "general", body: "Decision: use SQLite.", wake: [], kind: "decision", pinned: true }).seq;
    const old = b.post({ author: "w1", thread: "general", body: "The tests pass.", wake: [] }).seq;
    const fixed = b.post({ author: "w1", thread: "general", body: "Two tests fail.", wake: [], supersedes: old }).seq;
    const rule = b.post({ author: "human", thread: "main", body: "Never push.", wake: [], pinned: true }).seq;

    const all = await read();
    expect(all).toContain(`#general · post ${decision} · @lead (decision) · pinned\nDecision: use SQLite.`);
    expect(all).toContain(`#general · post ${fixed} · @w1 · supersedes #${old}\nTwo tests fail.`);
    expect(all).toContain(`#main · post ${rule} · @human · pinned\nNever push.`);
    expect(all).not.toContain("The tests pass.");

    const pinned = await read({ pinned_only: true });
    expect([...pinned.matchAll(/ · post (\d+) · /g)].map((m) => Number(m[1]))).toEqual([decision, rule]);

    const every = await read({ include_superseded: true });
    expect(every).toContain(`#general · post ${old} · @w1 · superseded by #${fixed}\nThe tests pass.`);
    expect([...every.matchAll(/ · post (\d+) · /g)].map((m) => Number(m[1]))).toEqual([decision, old, fixed, rule]);

    // A post asked for by its seq is shown, superseded or not.
    expect(await read({ seqs: [old] })).toContain(`· post ${old} · @w1 · superseded by #${fixed}`);
    // An unpinned post leaves the pinned ones, and its head no longer says pinned.
    b.pin("human", decision, false);
    expect([...(await read({ pinned_only: true })).matchAll(/ · post (\d+) · /g)].map((m) => Number(m[1]))).toEqual([rule]);
    expect(await read({ seqs: [decision] })).toContain(`#general · post ${decision} · @lead (decision)\nDecision`);
  });
});
