import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { statePaths, threadDir, metaFile, type StatePaths } from "../paths.js";
import { createThreadDir, listThreads, readThreadMeta } from "./thread-dir.js";

let home = "";
let paths: StatePaths;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "daemon-threads-"));
  paths = statePaths(home);
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const base = { cwd: "/work/a", project_root: "/work", model: "fake/scripted", created_ms: 1234 };

describe("createThreadDir", () => {
  it("gives ids 1, 2, 3 and writes meta.json", () => {
    const a = createThreadDir(paths, base);
    const b = createThreadDir(paths, { ...base, cwd: "/work/b" });
    const c = createThreadDir(paths, base);
    expect([a.id, b.id, c.id]).toEqual([1, 2, 3]);
    expect(a).toEqual({ ...base, id: 1 });
    expect(JSON.parse(readFileSync(metaFile(paths, 2), "utf8"))).toEqual({ ...base, cwd: "/work/b", id: 2 });
    expect(readThreadMeta(paths, 2)).toEqual({ ...base, cwd: "/work/b", id: 2 });
  });

  it("never reuses the id of a directory without meta.json", () => {
    createThreadDir(paths, base);
    mkdirSync(threadDir(paths, 2)); // a crash during creation
    mkdirSync(threadDir(paths, 5));
    expect(createThreadDir(paths, base).id).toBe(6);
    expect(readThreadMeta(paths, 2)).toBeNull();
  });

  it("never hands out the same id twice", () => {
    const ids = new Set<number>();
    for (let i = 0; i < 25; i++) ids.add(createThreadDir(paths, base).id);
    expect(ids.size).toBe(25);
    expect(Math.min(...ids)).toBe(1);
    expect(Math.max(...ids)).toBe(25);
  });

  it("ignores names that are not t<digits> when picking an id", () => {
    mkdirSync(paths.threadsDir, { recursive: true });
    mkdirSync(join(paths.threadsDir, "t99x"));
    mkdirSync(join(paths.threadsDir, "scratch"));
    writeFileSync(join(paths.threadsDir, "t50"), "a file");
    expect(createThreadDir(paths, base).id).toBe(51); // a file named t50 still holds that name
  });

  it("leaves no temp file behind", () => {
    const meta = createThreadDir(paths, base);
    expect(readdirSync(threadDir(paths, meta.id))).toEqual(["meta.json"]);
  });

  it("creates the directories with mode 0700", () => {
    const meta = createThreadDir(paths, base);
    expect(statSync(paths.threadsDir).mode & 0o777).toBe(0o700);
    expect(statSync(threadDir(paths, meta.id)).mode & 0o777).toBe(0o700);
  });
});

describe("listThreads", () => {
  it("returns an empty list when there is no threads directory", () => {
    expect(listThreads(paths)).toEqual([]);
  });

  it("lists in ascending numeric order (t10 after t9)", () => {
    for (let i = 0; i < 11; i++) createThreadDir(paths, base);
    expect(listThreads(paths).map((m) => m.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  it("skips and reports directories without a readable meta.json, and ignores other names", () => {
    createThreadDir(paths, base);
    mkdirSync(threadDir(paths, 2));
    createThreadDir(paths, base); // t3
    mkdirSync(threadDir(paths, 4));
    writeFileSync(metaFile(paths, 4), "{ not json");
    mkdirSync(threadDir(paths, 5));
    writeFileSync(metaFile(paths, 5), JSON.stringify({ id: 5, cwd: 1 }));
    mkdirSync(join(paths.threadsDir, "notes"));
    writeFileSync(join(paths.threadsDir, "t7.bak"), "x");
    const skipped: number[] = [];
    const list = listThreads(paths, (id) => skipped.push(id));
    expect(list.map((m) => m.id)).toEqual([1, 3]);
    expect(skipped).toEqual([2, 4, 5]);
    expect(() => listThreads(paths)).not.toThrow();
  });
});

describe("readThreadMeta", () => {
  it("returns null for a missing thread", () => {
    expect(readThreadMeta(paths, 1)).toBeNull();
    mkdirSync(paths.threadsDir, { recursive: true });
    expect(readThreadMeta(paths, 1)).toBeNull();
  });

  it("keeps unknown fields", () => {
    createThreadDir(paths, base);
    writeFileSync(metaFile(paths, 1), JSON.stringify({ id: 1, ...base, extra: "kept" }));
    expect(readThreadMeta(paths, 1)).toMatchObject({ id: 1, extra: "kept" });
  });
});
