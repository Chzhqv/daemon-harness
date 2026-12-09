/**
 * Part 9d. The `thread` tool, as the reference has it: every lead and worker, of both drivers, makes
 * a topic thread (`new`), renames it (`rename`) and archives or unarchives it (`archive`), each
 * within the reference's rules and with its messages.
 *
 * A: who makes, renames and archives what (port of the reference's rooms test, its thread part).
 * B: the rest of its rules and messages: the slug, a duplicate, the participants, the title, the
 * missing arguments, the built-in threads, the unarchive. C: a client's thread lists the client,
 * the human's lists nobody (port of its client-thread test). D: the rename event, the fold, the
 * store's view and a board loaded again from the log (port of its fold and event tests). E: the
 * schemas each member is offered (port of its tools test). I: the wake guard in a thread a worker
 * made (port of its ping-pong test).
 *
 * The daemon driver against the fake model. Posts by agents never start a run on this hub (their
 * delay is ten minutes), so members stay idle however often they are woken; a system post, such as
 * the wake guard's notice, starts its member's run at once.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import type { ResolvedModel } from "../config.js";
import { statePaths, type StatePaths } from "../paths.js";
import { BoardEventSchema, WAKE_GUARD_STREAK, type BoardEvent, type ThreadInfo } from "../proto/board.js";
import type { BoardRuntime } from "./board.js";
import { memberPluginFiles } from "./drivers/claude-plugin.js";
import { BoardError } from "./errors.js";
import { BoardFold } from "./fold.js";
import { BoardHub } from "./hub.js";
import { boardTool, boardToolSchemas, memberTools } from "./member.js";
import { boardSql } from "./sql.js";
import { BoardStore } from "./store.js";

let root: string;
let paths: StatePaths;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;

const openHub = (s: BoardStore): BoardHub => {
  const model: ResolvedModel = { id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" };
  return new BoardHub({
    store: s,
    paths,
    logMessage: () => {},
    resolveModel: (id) => ({ ...model, id: id ?? model.id }),
    modelTier: (id) => (id.includes("small") ? 1 : 2),
    agentWakeDelayMs: 600_000,
    agentWakeDelayMaxMs: 600_000,
  });
};

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "threads-")));
  paths = statePaths(join(root, "home"));
  mkdirSync(paths.stateDir, { recursive: true });
  fake = await startFakeModel();
  store = BoardStore.open(paths.db);
  hub = openHub(store);
});

afterEach(async () => {
  await hub.interruptAll();
  hub.closeAll();
  store.close();
  await fake.close();
  rmSync(root, { recursive: true, force: true });
});

/** A board with a lead and its workers w1 and w2. */
function board(): BoardRuntime {
  const b = hub.create({ cwd: root, lead: false });
  b.addMember({ handle: "lead", permission: "orchestrator" });
  b.addMember({ handle: "w1", permission: "worker", owner: "lead" });
  b.addMember({ handle: "w2", permission: "worker", owner: "lead" });
  return b;
}

const signal = new AbortController().signal;

/**
 * `by`'s `thread` call with `args`, through the board tool every member calls: its reply, or its
 * refusal as the member reads it (`EPERM: ...`). A refusal writes nothing.
 */
async function thread(b: BoardRuntime, by: string, args: Record<string, unknown>): Promise<string> {
  const head = b.fold.head;
  try {
    const out = await boardTool(b, by, "thread", args, signal);
    if (out === null) return "(thread is not a board tool)";
    return out.text;
  } catch (err) {
    if (!(err instanceof BoardError)) throw err;
    expect(b.fold.head, "a refusal writes nothing").toBe(head);
    return `${err.code}: ${err.message}`;
  }
}

/** A post's refusal, as its author reads it. */
function postRefused(b: BoardRuntime, author: string, threadRef: string): string {
  try {
    b.post({ author, thread: threadRef, body: "hi", wake: [] });
  } catch (err) {
    if (err instanceof BoardError) return `${err.code}: ${err.message}`;
    throw err;
  }
  throw new Error("the post was not refused");
}

const info = (b: BoardRuntime, slug: string): ThreadInfo => {
  const t = b.threads().find((x) => x.slug === slug);
  if (t === undefined) throw new Error(`no thread #${slug}`);
  return t;
};
const types = (b: BoardRuntime): string[] => store.boardEnvelopes(b.id).map((e) => e.event.type);

/** The rename event, typed loosely so that this file reads the same on a build without it. */
const renamed = (threadId: number, title: string | null): BoardEvent => ({ type: "thread_renamed", thread: threadId, title }) as unknown as BoardEvent;

describe("A. the reference's rules: a worker makes only explicit threads and changes only its own", () => {
  it("refuses a worker's all, lists the creator, refuses another's archive and #main's, and a wake adds a worker to a thread", async () => {
    const b = board();
    // #main is the human's and the lead's; #general is everyone's.
    expect(info(b, "main").participants).toEqual(["human", "lead"]);
    expect(info(b, "general").participants).toBe("all");

    expect(await thread(b, "w1", { action: "new", slug: "impl", participants: ["all"] })).toBe(
      "EPERM: a worker creates only threads with explicit participants (`all` rooms are the lead's)",
    );
    expect(await thread(b, "w1", { action: "new", slug: "pair", participants: ["w2"] })).toBe("created #pair (t3) · @w1 @w2");
    expect(info(b, "pair")).toMatchObject({ id: 3, created_by: "w1", participants: ["w1", "w2"], title: null, archived: false });

    expect(await thread(b, "w2", { action: "archive", thread: "pair" })).toBe("EPERM: a worker may rename or archive only threads it created; t3 was created by @w1");
    // #main was made by the human: a worker is refused as for any thread it did not make.
    expect(await thread(b, "w1", { action: "archive", thread: "main" })).toBe("EPERM: a worker may rename or archive only threads it created; t1 was created by @human");
    expect(await thread(b, "w1", { action: "archive", thread: "pair" })).toBe("archived #pair (t3) · @w1 @w2");
    expect(info(b, "pair").archived).toBe(true);

    expect(await thread(b, "lead", { action: "new", slug: "impl", participants: ["w1"] })).toBe("created #impl (t4) · @lead @w1");
    expect(info(b, "impl").participants).toEqual(["lead", "w1"]);

    // A worker outside the thread cannot post there; the lead's post that wakes it adds it, and it then posts there.
    expect(postRefused(b, "w2", "impl")).toMatch(/^EPERM: @w2 is not a participant of #impl;/);
    const r = b.post({ author: "lead", thread: "impl", body: "@w1 join us", wake: ["w2"] });
    expect([r.thread, r.woke, r.added]).toEqual([4, ["w2"], ["w2"]]);
    expect(b.post({ author: "w2", thread: "impl", body: "here", wake: [] }).thread).toBe(4);
    expect(info(b, "impl").participants).toEqual(["lead", "w1", "w2"]);
  });
});

describe("B. the rest of the reference's rules and messages", () => {
  it("refuses a slug the board has, main and general among them, and one that is not [a-z0-9][a-z0-9_-]{0,31}", async () => {
    const b = board();
    expect(await thread(b, "lead", { action: "new", slug: "auth-v2", participants: ["w1"] })).toBe("created #auth-v2 (t3) · @lead @w1");
    // `main` is a good slug (the reference's slug test): it is refused as taken, not as malformed.
    for (const slug of ["auth-v2", "main", "general"]) {
      expect(await thread(b, "lead", { action: "new", slug, participants: ["w1"] }), slug).toBe(`EINVALID: thread \`${slug}\` already exists on board b${b.id}`);
    }
    for (const slug of ["", "-bad", "Bad", "a".repeat(33)]) {
      expect(await thread(b, "lead", { action: "new", slug, participants: ["w1"] }), slug).toBe(`EINVALID: invalid thread slug \`${slug}\`: must match [a-z0-9][a-z0-9_-]{0,31}`);
    }
    // A slug may start with a digit, and may be 32 long.
    expect(await thread(b, "lead", { action: "new", slug: "9lives", participants: ["w1"] })).toBe("created #9lives (t4) · @lead @w1");
    expect(await thread(b, "lead", { action: "new", slug: "a".repeat(32), participants: ["w1"] })).toBe(`created #${"a".repeat(32)} (t5) · @lead @w1`);
  });

  it("refuses an unknown or a retired participant with the active handles, and leaves out human and a repeat", async () => {
    const b = board();
    expect(await thread(b, "lead", { action: "new", slug: "x", participants: ["w9"] })).toBe("EINVALID: unknown participant @w9; active handles: @human, @lead, @w1, @w2");
    await b.retire("w2", "lead");
    expect(await thread(b, "lead", { action: "new", slug: "x", participants: ["w1", "w2"] })).toBe("EINVALID: unknown participant @w2; active handles: @human, @lead, @w1");
    expect(await thread(b, "lead", { action: "new", slug: "x", participants: ["human", "w1", "w1", "lead"] })).toBe("created #x (t3) · @lead @w1");
    expect(info(b, "x")).toMatchObject({ created_by: "lead", participants: ["lead", "w1"] });
    // A handle that is not one by its syntax, as the reference's participants refuse it.
    expect(await thread(b, "lead", { action: "new", slug: "y", participants: ["W1"] })).toBe("EINVALID: invalid handle `W1`: must match [a-z0-9][a-z0-9_-]{0,31}");
  });

  it("a blank title is none; a rename sets the title, and one without a title clears it", async () => {
    const b = board();
    expect(await thread(b, "lead", { action: "new", slug: "x", participants: ["w1"], title: "   " })).toBe("created #x (t3) · @lead @w1");
    expect(info(b, "x").title).toBeNull();
    expect(await thread(b, "lead", { action: "new", slug: "y", participants: ["w1"], title: " Docs " })).toBe("created #y (t4) — Docs · @lead @w1");
    expect(await thread(b, "lead", { action: "rename", thread: "x", title: "  Auth work  " })).toBe("renamed #x (t3) — Auth work · @lead @w1");
    expect(info(b, "x").title).toBe("Auth work");
    expect(await thread(b, "lead", { action: "rename", thread: "t3" })).toBe("renamed #x (t3) · @lead @w1");
    expect(info(b, "x").title).toBeNull();
    expect(await thread(b, "lead", { action: "rename", thread: 3, title: "" })).toBe("renamed #x (t3) · @lead @w1");
    expect(types(b).slice(-3)).toEqual(["thread_renamed", "thread_renamed", "thread_renamed"]);
    // A worker renames a thread it made, and only that.
    expect(await thread(b, "w1", { action: "new", slug: "mine", participants: [] })).toBe("created #mine (t5) · @w1");
    expect(await thread(b, "w1", { action: "rename", thread: "mine", title: "Notes" })).toBe("renamed #mine (t5) — Notes · @w1");
    expect(await thread(b, "w1", { action: "rename", thread: "x", title: "Mine now" })).toBe("EPERM: a worker may rename or archive only threads it created; t3 was created by @lead");
  });

  it('takes ["all"] and "all" as all, and refuses all beside a handle and a word that is not all', async () => {
    const b = board();
    expect(await thread(b, "lead", { action: "new", slug: "room", participants: ["all"] })).toBe("created #room (t3) · everyone");
    expect(info(b, "room").participants).toBe("all");
    expect(await thread(b, "lead", { action: "new", slug: "hall", participants: "all" })).toBe("created #hall (t4) · everyone");
    expect(await thread(b, "lead", { action: "new", slug: "x", participants: ["w1", "all"] })).toBe("EINVALID: handle `all` is reserved");
    expect(await thread(b, "lead", { action: "new", slug: "x", participants: "everyone" })).toBe('EINVALID: participants must be "all" or a list of handles, not "everyone"');
  });

  it("refuses new without participants or slug, rename and archive without thread, an unknown action, and a thread that is not there", async () => {
    const b = board();
    expect(await thread(b, "lead", { action: "new", slug: "x" })).toBe('EINVALID: thread action="new" requires `participants` (handles, or ["all"]).');
    expect(await thread(b, "lead", { action: "new", slug: "x", participants: null })).toBe('EINVALID: thread action="new" requires `participants` (handles, or ["all"]).');
    expect(await thread(b, "lead", { action: "new", participants: ["w1"] })).toBe("EINVALID: thread `slug` is required");
    expect(await thread(b, "lead", { action: "rename", title: "x" })).toBe("EINVALID: `thread` is required for rename");
    expect(await thread(b, "lead", { action: "archive" })).toBe("EINVALID: `thread` is required for archive");
    expect(await thread(b, "lead", { action: "delete", thread: "general" })).toBe("EINVALID: unknown thread action `delete`; expected new, rename, or archive");
    expect(await thread(b, "lead", { action: "archive", thread: "nope" })).toBe(`ENOTFOUND: no thread nope on b${b.id}; threads: #main, #general`);
  });

  it("refuses the lead's archive of #main and #general; archives a topic thread and, with archived: false, opens it again", async () => {
    const b = board();
    expect(await thread(b, "lead", { action: "archive", thread: "main" })).toBe("EINVALID: cannot archive the built-in thread t1");
    expect(await thread(b, "lead", { action: "archive", thread: "general" })).toBe("EINVALID: cannot archive the built-in thread t2");
    expect(await thread(b, "human", { action: "archive", thread: "t2" })).toBe("EINVALID: cannot archive the built-in thread t2");
    expect(await thread(b, "lead", { action: "new", slug: "x", participants: ["w1", "w2"] })).toBe("created #x (t3) · @lead @w1 @w2");
    expect(await thread(b, "lead", { action: "archive", thread: "x" })).toBe("archived #x (t3) · @lead @w1 @w2");
    expect(info(b, "x").archived).toBe(true);
    expect(await thread(b, "lead", { action: "archive", thread: "x", archived: false })).toBe("reopened #x (t3) · @lead @w1 @w2");
    expect(info(b, "x").archived).toBe(false);
    expect(types(b).slice(-2)).toEqual(["thread_archived", "thread_reopened"]);
    // As in the reference, neither checks the thread's state first: each writes its event.
    expect(await thread(b, "lead", { action: "archive", thread: "x", archived: false })).toBe("reopened #x (t3) · @lead @w1 @w2");
    expect(types(b).slice(-1)).toEqual(["thread_reopened"]);
  });
});

describe("C. a client's thread lists the client; the human's lists nobody", () => {
  it("a client making a thread with [] is its one participant; the human's thread with [] lists nobody", async () => {
    const b = board();
    const claude = b.ensureClient("claude");
    expect(await thread(b, claude, { action: "new", slug: "side", participants: [] })).toBe("created #side (t3) · @claude");
    expect(info(b, "side")).toMatchObject({ created_by: "claude", participants: ["claude"] });
    expect(await thread(b, "human", { action: "new", slug: "mine", participants: [] })).toBe("created #mine (t4) · nobody");
    expect(info(b, "mine")).toMatchObject({ created_by: "human", participants: [] });
    // A client and the human have the lead's rights: an all thread, and a change to any thread.
    expect(await thread(b, claude, { action: "new", slug: "room", participants: ["all"] })).toBe("created #room (t5) · everyone");
    expect(await thread(b, claude, { action: "rename", thread: "mine", title: "The human's" })).toBe("renamed #mine (t4) — The human's · nobody");
    expect(await thread(b, "human", { action: "archive", thread: "side" })).toBe("archived #side (t3) · @claude");
  });
});

describe("D. the rename event and the fold", () => {
  it("thread_created, then thread_renamed with null and thread_archived, leave no title and the thread archived", () => {
    const fold = new BoardFold(1);
    const events: BoardEvent[] = [
      { type: "created", cwd: "/w", project_root: "/w" },
      { type: "member_added", handle: "w1", permission: "worker", owner: null, cwd: "/w", options: {} },
      { type: "thread_created", thread: 3, slug: "auth", title: "Auth redesign", created_by: "human", participants: ["w1"] },
    ];
    events.forEach((event, i) => fold.apply({ board: 1, seq: i + 1, at_ms: 100 * (i + 1), event }));
    expect(fold.threads.get(3)).toMatchObject({ slug: "auth", title: "Auth redesign", archived: false });
    fold.apply({ board: 1, seq: 4, at_ms: 900, event: renamed(3, null) });
    fold.apply({ board: 1, seq: 5, at_ms: 900, event: { type: "thread_archived", thread: 3 } });
    expect(fold.threads.get(3)!.title).toBeNull();
    expect(fold.threads.get(3)!.archived).toBe(true);
  });

  it("thread_renamed with a title and with null each parse back the same", () => {
    for (const ev of [renamed(2, null), renamed(2, "Auth")]) {
      const parsed = BoardEventSchema.safeParse(JSON.parse(JSON.stringify(ev)));
      expect(parsed.success, JSON.stringify(ev)).toBe(true);
      expect(parsed.data).toEqual(ev);
    }
  });

  it("after a rename, the store's threads view has the new title, and so does the board loaded again from the log", async () => {
    const b: BoardRuntime = hub.create({ cwd: root, lead: false });
    store.appendBoard(b.id, [{ type: "thread_created", thread: 3, slug: "auth", title: "Auth redesign", created_by: "human", participants: [] }]);
    store.appendBoard(b.id, [renamed(3, "Auth v2")]);
    expect(b.threads().find((t) => t.id === 3)?.title).toBe("Auth v2");
    const sql = await boardSql({ file: store.file, board: b.id, handle: "human", query: "SELECT id, slug, title FROM threads WHERE id = 3" });
    expect(sql.isError).toBe(false);
    expect(sql.text).toContain("3 | auth | Auth v2");

    store.appendBoard(b.id, [renamed(3, null)]);
    const cleared = await boardSql({ file: store.file, board: b.id, handle: "human", query: "SELECT title IS NULL AS none FROM threads WHERE id = 3" });
    expect(cleared.text).toContain("1");

    store.appendBoard(b.id, [renamed(3, "Auth v3")]);
    hub.closeAll();
    hub = openHub(store);
    expect(hub.loadAll()).toMatchObject({ boards: 1 });
    expect(hub.get(b.id).threads().find((t) => t.id === 3)).toMatchObject({ slug: "auth", title: "Auth v3", archived: false });
  });
});

describe("E. the schemas", () => {
  type Schema = { name: string; description: string; parameters: Record<string, any> };
  const threadOf = (tools: readonly Schema[]): Schema | undefined => tools.find((t) => t.name === "thread");
  /** The board tools a Claude Code member's plugin is written with. */
  const baked = (b: BoardRuntime, h: string): Schema[] => {
    const module = new Map(memberPluginFiles(boardToolSchemas(b, h))).get("hooks/register.tsx")!;
    const tools = JSON.parse(/^const BOARD_TOOLS: ToolInfo\[\] = (.*);$/m.exec(module)![1]!) as { name: string; description: string; inputSchema: Record<string, any> }[];
    return tools.map((t) => ({ name: t.name, description: t.description, parameters: t.inputSchema }));
  };

  it("every lead and worker of both drivers is offered thread with new, rename and archive; a worker's renames or archives only a thread it created", () => {
    const b = board();
    b.addMember({ handle: "cc-lead", permission: "orchestrator", driver: "claude", model: "sonnet" });
    b.addMember({ handle: "cc", permission: "worker", owner: "lead", driver: "claude", model: "haiku" });
    // A worker on the cheapest tier, which can start nobody.
    b.addMember({ handle: "low", permission: "worker", owner: "lead", model: "fake/small" });
    for (const h of ["lead", "w1", "cc-lead", "cc", "low"]) {
      const worker = h === "w1" || h === "cc" || h === "low";
      const claude = h.startsWith("cc");
      const offered = threadOf(boardToolSchemas(b, h));
      expect(offered, h).toBeDefined();
      expect(offered!.parameters["properties"]["action"]["enum"], h).toEqual(["new", "rename", "archive"]);
      expect(offered!.parameters["required"], h).toEqual(["action"]);
      expect(Object.keys(offered!.parameters["properties"]), h).toEqual(["action", "slug", "participants", "thread", "title", "archived"]);
      if (worker) {
        expect(offered!.description, h).toBe("Create a topic thread (`new`, with explicit `participants`), or `rename` or `archive` a thread you created.");
        expect(offered!.description, h).toContain("a thread you created");
        expect(offered!.parameters["properties"]["participants"]["description"], h).toBe("new: member handles (you are always added; `all` is the lead's)");
      } else {
        expect(offered!.description, h).toBe("Create (`new`, with `participants`), `rename` or `archive` a board thread.");
        expect(offered!.parameters["properties"]["participants"]["description"], h).toBe('new: member handles, or `["all"]` for everyone');
      }
      // The daemon driver is given it as one of its run's tools; a Claude Code member's plugin is written with it.
      if (claude) expect(threadOf(baked(b, h)), h).toEqual(offered);
      else expect(memberTools(b, h).schemas.map((s) => s.name), h).toContain("thread");
    }
    // A worker that can start nobody is offered thread all the same.
    expect(boardToolSchemas(b, "low").map((t) => t.name)).not.toContain("member_spawn");
  });
});

describe("I. the wake guard in a thread a worker made", () => {
  it("two workers waking each other in w1's pair wake the lead with the notice after WAKE_GUARD_STREAK wakes in a row", async () => {
    // The notice starts a run of the lead: it reads it and stops.
    fake.enqueueFor("You are @lead", ...Array.from({ length: 4 }, () => ({ text: "noted" })));
    const b = board();
    expect(await thread(b, "w1", { action: "new", slug: "pair", participants: ["w2"] })).toBe("created #pair (t3) · @w1 @w2");
    const notices = (): { author: string; thread: number; wake: string[]; body: string }[] =>
      b.fold.posts.filter((p) => p.author === "system" && p.body.startsWith("[wake-guard]")).map((p) => ({ author: p.author, thread: p.thread, wake: p.wake, body: p.body }));
    const volley = (n: number): void => {
      for (let i = 0; i < n; i++) {
        const [from, to] = i % 2 === 0 ? ["w1", "w2"] : ["w2", "w1"];
        b.post({ author: from!, thread: "pair", body: "again", wake: [to!] });
      }
    };
    // A worker post that wakes nobody does not count.
    b.post({ author: "w1", thread: "pair", body: "note", wake: [] });
    volley(WAKE_GUARD_STREAK - 1);
    expect(notices()).toEqual([]);
    volley(1);
    expect(notices()).toEqual([
      {
        author: "system",
        thread: 3,
        wake: ["lead"],
        body: `[wake-guard] ${WAKE_GUARD_STREAK} agent-to-agent wakes in a row in #pair with no post from the lead or the human. @lead: check whether this exchange is converging; any post of yours here resets the count.`,
      },
    ]);
    // The notice ends the streak; a post of the lead's there does too (the lead is added to the thread by its wake).
    volley(WAKE_GUARD_STREAK - 1);
    b.post({ author: "lead", thread: "pair", body: "carry on", wake: [] });
    volley(WAKE_GUARD_STREAK - 1);
    expect(notices()).toHaveLength(1);
  });
});
