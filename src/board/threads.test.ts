/**
 * Part 9d. The `thread` tool, as the reference has it.
 *
 * D: the event and the fold. A rename is its own event, `thread_renamed` (null clears the title);
 * the fold, the store's `threads` view (`board_sql`) and a board loaded again from the log all read
 * it. Port of the reference's fold test of a thread's creation and update, and of its event test
 * of the update's title (set, cleared).
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import type { ResolvedModel } from "../config.js";
import { statePaths, type StatePaths } from "../paths.js";
import { BoardEventSchema, type BoardEvent } from "../proto/board.js";
import type { BoardRuntime } from "./board.js";
import { BoardFold } from "./fold.js";
import { BoardHub } from "./hub.js";
import { boardSql } from "./sql.js";
import { BoardStore } from "./store.js";

let root: string;
let paths: StatePaths;
let store: BoardStore;
let hub: BoardHub;

const model: ResolvedModel = { id: "fake/fake-model", provider: { id: "fake", url: "http://127.0.0.1:9" }, upstream: "fake-model" };
const openHub = (s: BoardStore): BoardHub =>
  new BoardHub({ ...NO_WAKE_DELAY, store: s, paths, logMessage: () => {}, resolveModel: (id) => ({ ...model, id: id ?? model.id }), modelTier: () => 2 });

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "threads-")));
  paths = statePaths(join(root, "home"));
  mkdirSync(paths.stateDir, { recursive: true });
  store = BoardStore.open(paths.db);
  hub = openHub(store);
});

afterEach(() => {
  hub.closeAll();
  store.close();
  rmSync(root, { recursive: true, force: true });
});

/** The rename event, typed loosely so that this file reads the same on a build without it. */
const renamed = (thread: number, title: string | null): BoardEvent => ({ type: "thread_renamed", thread, title }) as unknown as BoardEvent;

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
