/**
 * Phase B: project context (environment, instructions, skills, memory, @refs) and compaction, both
 * as pure functions and on a running board.
 */
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { COMPACT_REQUEST, COMPACTED_PREFIX } from "../agent/context.js";
import {
  findRefs,
  findSkills,
  instructionsText,
  loadSkill,
  memoryText,
  readCapped,
  standingContext,
  FILE_CAP_BYTES,
  type ProjectPlace,
} from "../agent/project.js";
import type { ResolvedModel } from "../config.js";
import { statePaths, type StatePaths } from "../paths.js";
import type { BoardRuntime } from "./board.js";
import { BoardHub } from "./hub.js";
import { BoardStore } from "./store.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";

let root: string;
let home: string;
let project: string;
let paths: StatePaths;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;
/** The provider's context cap for the next resolve; small values force a compaction. */
let contextCap: number | undefined;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "daemon-context-"));
  home = join(root, "home");
  project = join(root, "proj");
  await mkdir(join(project, "pkg", "sub"), { recursive: true });
  paths = statePaths(home);
  await mkdir(paths.stateDir, { recursive: true });
  fake = await startFakeModel();
  contextCap = undefined;
  store = BoardStore.open(join(paths.stateDir, "daemon.db"));
  hub = new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: () => {},
    resolveModel: (): ResolvedModel => ({
      id: "fake/fake-model",
      provider: { id: "fake", url: fake.url, ...(contextCap !== undefined ? { context: contextCap } : {}) },
      upstream: "fake-model",
    }),
  });
});

afterEach(async () => {
  await hub.interruptAll();
  hub.closeAll();
  store.close();
  await fake.close();
  await rm(root, { recursive: true, force: true });
});

function place(cwd = project): ProjectPlace {
  return { cwd, projectRoot: project, home };
}

describe("project instructions for a Claude Code member", () => {
  const forClaude = (cwd?: string): string | null => instructionsText(place(cwd), "claude");

  it("are the AGENTS.md files alone, capped like any other, when the project has only those", async () => {
    await writeFile(join(project, "AGENTS.md"), "root rules");
    await writeFile(join(project, "pkg", "AGENTS.md"), "x".repeat(FILE_CAP_BYTES + 10));
    const text = forClaude(join(project, "pkg"))!;
    expect(text).toContain(`--- ${join(project, "AGENTS.md")} ---\nroot rules`);
    expect(text).toMatch(/\[\.\.\. cut: 10 more bytes; read the file to see the rest\]/);
  });

  it("leave CLAUDE.md to Claude Code when the project has both", async () => {
    await writeFile(join(project, "AGENTS.md"), "agents rules");
    await writeFile(join(project, "CLAUDE.md"), "claude rules, and a mention of `@AGENTS.md` in code:\n```\n@AGENTS.md\n```\nmail me@AGENTS.md");
    const text = forClaude()!;
    expect(text).toContain("agents rules");
    expect(text).not.toContain("claude rules");
    expect(instructionsText(place())).toContain("claude rules"); // the daemon driver reads both itself
  });

  it("send nothing that a CLAUDE.md imports, is a link to, or imports through another file", async () => {
    await writeFile(join(project, "AGENTS.md"), "agents rules");
    await writeFile(join(project, "CLAUDE.md"), "See @AGENTS.md for the rules.");
    expect(forClaude()).toBeNull();
    await writeFile(join(project, "CLAUDE.md"), "@docs.md");
    await writeFile(join(project, "docs.md"), "more\n@./AGENTS.md");
    expect(forClaude()).toBeNull();
    await rm(join(project, "CLAUDE.md"));
    await symlink(join(project, "AGENTS.md"), join(project, "CLAUDE.md"));
    expect(forClaude()).toBeNull();
    // A deeper AGENTS.md that nothing imports is still sent.
    await writeFile(join(project, "pkg", "AGENTS.md"), "pkg rules");
    expect(forClaude(join(project, "pkg"))).toContain("pkg rules");
    expect(forClaude(join(project, "pkg"))).not.toContain("agents rules");
  });
});

describe("project context: reading files", () => {
  it("finds instructions from the root down to cwd, outermost first", async () => {
    await writeFile(join(project, "AGENTS.md"), "root rules");
    await writeFile(join(project, "pkg", "CLAUDE.md"), "pkg rules");
    await writeFile(join(project, "pkg", "sub", "AGENTS.md"), "   "); // blank: left out
    const text = instructionsText(place(join(project, "pkg", "sub")))!;
    expect(text.indexOf("root rules")).toBeGreaterThan(0);
    expect(text.indexOf("pkg rules")).toBeGreaterThan(text.indexOf("root rules"));
    expect(text).not.toContain(join(project, "pkg", "sub", "AGENTS.md"));
    expect(instructionsText(place(join(root)))).toBeNull(); // outside the root: only cwd itself, which has none
  });

  it("cuts a large file", async () => {
    const file = join(project, "big.md");
    await writeFile(file, "x".repeat(FILE_CAP_BYTES + 500));
    const text = readCapped(file)!;
    expect(text).toContain("[... cut: 500 more bytes");
    expect(readCapped(join(project, "missing.md"))).toBeNull();
  });

  it("lists skills from the project and home, the project's winning a name clash", async () => {
    await mkdir(join(project, ".agents", "skills", "deploy"), { recursive: true });
    await writeFile(join(project, ".agents", "skills", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: Ship it safely\n---\n# Deploy\nsteps");
    await mkdir(join(home, ".daemon", "skills", "deploy"), { recursive: true });
    await writeFile(join(home, ".daemon", "skills", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: the home one\n---\n");
    await mkdir(join(home, ".daemon", "skills", "notes"), { recursive: true });
    await writeFile(join(home, ".daemon", "skills", "notes", "SKILL.md"), "# Notes\nKeep short notes.");
    const skills = findSkills(place());
    expect(skills.map((s) => [s.name, s.description])).toEqual([
      ["deploy", "Ship it safely"],
      ["notes", "Keep short notes."],
    ]);
    expect(loadSkill(place(), "deploy")).toEqual({ text: expect.stringContaining("# Deploy\nsteps"), found: true });
    expect(loadSkill(place(), "nope")).toEqual({ text: 'ENOTFOUND: no skill "nope"; available: deploy, notes', found: false });
  });

  it("reads the user's and the project's memory", async () => {
    expect(memoryText(place())).toBeNull();
    await mkdir(join(home, ".daemon", "memory"), { recursive: true });
    await writeFile(join(home, ".daemon", "memory", "MEMORY.md"), "- user prefers tabs");
    expect(memoryText(place())).toContain("user prefers tabs");
  });

  it("always has an environment, and the other kinds only when there is something", async () => {
    expect(standingContext(place()).map((c) => c.kind)).toEqual(["environment"]);
    await writeFile(join(project, "AGENTS.md"), "rules");
    const env = standingContext(place(), new Date("2026-12-06T12:00:00Z"));
    expect(env.map((c) => c.kind)).toEqual(["environment", "instructions"]);
    expect(env[0]!.text).toContain("today: 2026-12-06");
    expect(env[0]!.text).toContain(`working directory: ${project}`);
  });

  it("finds @path references to existing files, never handles", async () => {
    await writeFile(join(project, "notes.txt"), "n");
    await writeFile(join(project, "pkg", "a.ts"), "a");
    const body = "@lead please check @notes.txt and @pkg/a.ts, not @missing.md or me@mail.com.";
    expect(findRefs(body, place())).toEqual([join(project, "notes.txt"), join(project, "pkg", "a.ts")]);
  });
});

describe("project context on a board", () => {
  const traceOf = (b: BoardRuntime, h = "lead") => store.traceEnvelopes(b.id, h).map((t) => t.event);

  it("records standing context once and again only when it changes", async () => {
    await writeFile(join(project, "AGENTS.md"), "use tabs");
    fake.enqueueFor("You are @lead", { text: "one" }, { text: "two" }, { text: "three" });
    const b = hub.create({ cwd: project, text: "first" });
    await until(() => fake.requests.length === 1 && b.working === 0, "run 1");
    b.post({ author: "human", thread: "main", body: "second", wake: ["lead"] });
    await until(() => fake.requests.length === 2 && b.working === 0, "run 2");
    await writeFile(join(project, "AGENTS.md"), "use spaces");
    b.post({ author: "human", thread: "main", body: "third", wake: ["lead"] });
    await until(() => fake.requests.length === 3 && b.working === 0, "run 3");

    const contexts = traceOf(b).filter((e) => e.type === "context").map((e) => (e.type === "context" ? e.kind : ""));
    // The board's threads and members are standing context too: sent once, and unchanged since.
    expect(contexts).toEqual(["environment", "instructions", "threads", "roster", "wake", "wake", "instructions", "wake"]);
    // the model reads the instructions as they are now
    expect(JSON.stringify(fake.requests[2]!.body.messages)).toContain("use spaces");
  });

  it("brings a human's @file into the wake, and gives the skill tool", async () => {
    await writeFile(join(project, "spec.md"), "SPEC-CONTENT-42");
    await mkdir(join(project, ".agents", "skills", "review"), { recursive: true });
    await writeFile(join(project, ".agents", "skills", "review", "SKILL.md"), "---\nname: review\ndescription: How to review\n---\nREVIEW-STEPS");
    fake.enqueueFor(
      "You are @lead",
      { toolCalls: [{ id: "s1", name: "skill", arguments: { name: "review" } }] },
      { text: "done" },
    );
    const b = hub.create({ cwd: project, text: "implement @spec.md" });
    await until(() => fake.requests.length === 2 && b.working === 0, "the run");
    const wake = traceOf(b).find((e) => e.type === "context" && e.kind === "wake");
    expect(wake?.type === "context" ? wake.text : "").toContain("SPEC-CONTENT-42");
    const first = JSON.stringify(fake.requests[0]!.body.messages);
    expect(first).toContain("review: How to review");
    expect(fake.requests[0]!.body.tools.map((t: { function: { name: string } }) => t.function.name)).toContain("skill");
    const result = traceOf(b).find((e) => e.type === "tool_result");
    expect(result?.type === "tool_result" ? result.content[0] : null).toMatchObject({ text: expect.stringContaining("REVIEW-STEPS") });
  });
});

describe("compaction on a board", () => {
  it("summarises a history past 70% of the window and continues from the summary", async () => {
    contextCap = 1500; // tokens; the 8000-char post below is about 2000
    fake.enqueueFor("You are @lead", { text: "SUMMARY-XYZ: the human sent a long text; nothing done yet." }, { text: "done" });
    const big = "lorem ipsum ".repeat(700);
    const b = hub.create({ cwd: project, text: big });
    await until(() => fake.requests.length === 2 && b.working === 0, "the run");

    const asked = fake.requests[0]!.body.messages;
    expect(asked.at(-1)).toEqual({ role: "user", content: COMPACT_REQUEST });
    const after = JSON.stringify(fake.requests[1]!.body.messages);
    expect(after).toContain(COMPACTED_PREFIX);
    expect(after).toContain("SUMMARY-XYZ");
    expect(after).toContain("Environment:"); // standing context survives
    expect(after).toContain("The threads of b"); // and so do the board's threads and members
    expect(after).toContain("The members of b");
    expect(after).not.toContain("lorem ipsum lorem ipsum");

    const types = store.traceEnvelopes(b.id, "lead").map((t) => t.event.type);
    expect(types).toEqual(["run_started", "context", "context", "context", "context", "wake_sections", "compacted", "assistant_message", "run_settled"]);
    const c = store.traceEnvelopes(b.id, "lead")[6]!.event;
    expect(c).toMatchObject({ type: "compacted", run: 1, model: "fake/fake-model" });
    expect(c.type === "compacted" ? c.tokens_before : 0).toBeGreaterThan(1500 * 0.7);
  });

  it("goes on uncompacted when no summary comes back", async () => {
    contextCap = 1500;
    fake.enqueueFor("You are @lead", { text: "" }, { text: "done" });
    const b = hub.create({ cwd: project, text: "lorem ipsum ".repeat(700) });
    await until(() => fake.requests.length === 2 && b.working === 0, "the run");
    const types = store.traceEnvelopes(b.id, "lead").map((t) => t.event.type);
    expect(types).not.toContain("compacted");
    expect(types.at(-1)).toBe("run_settled");
    expect(JSON.stringify(fake.requests[1]!.body.messages)).toContain("lorem ipsum lorem ipsum");
  });

  it("never compacts with the default window", async () => {
    fake.enqueueFor("You are @lead", { text: "done" });
    const b = hub.create({ cwd: project, text: "short" });
    await until(() => fake.requests.length === 1 && b.working === 0, "the run");
    expect(store.traceEnvelopes(b.id, "lead").map((t) => t.event.type)).not.toContain("compacted");
  });
});
