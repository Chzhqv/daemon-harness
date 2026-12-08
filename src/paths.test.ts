import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SOCKET_PATH_LIMIT,
  assertSocketPathFits,
  eventsFile,
  metaFile,
  statePaths,
  threadDir,
} from "./paths.js";

const saved = { HOME: process.env.HOME, DAEMON_HOME: process.env.DAEMON_HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME };
let dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "daemon-paths-"));
  dirs.push(dir);
  return dir;
}

beforeEach(() => {
  dirs = [];
});

afterEach(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("statePaths", () => {
  it("derives every path from an explicit home", () => {
    const home = "/tmp/some-home";
    const p = statePaths(home);
    expect(p).toEqual({
      home,
      stateDir: join(home, ".local", "state", "daemon-harness"),
      socket: join(home, ".local", "state", "daemon-harness", "daemon.sock"),
      memberSocket: join(home, ".local", "state", "daemon-harness", "member.sock"),
      log: join(home, ".local", "state", "daemon-harness", "daemon.log"),
      threadsDir: join(home, ".local", "state", "daemon-harness", "threads"),
      db: join(home, ".local", "state", "daemon-harness", "daemon.db"),
      processGroupsDir: join(home, ".local", "state", "daemon-harness", "process-groups"),
      jobsDir: join(home, ".local", "state", "daemon-harness", "jobs"),
      configFile: join(home, ".daemon", "config.toml"),
    });
  });

  it("defaults home to os.homedir(), which honours HOME", async () => {
    const home = await tempDir();
    process.env.HOME = home;
    expect(statePaths().home).toBe(home);
    expect(statePaths().home).toBe(homedir());
  });

  it("does not change when DAEMON_HOME and XDG_STATE_HOME are set", async () => {
    const home = await tempDir();
    process.env.HOME = home;
    const before = statePaths();

    process.env.DAEMON_HOME = "/somewhere/else";
    process.env.XDG_STATE_HOME = "/elsewhere/state";
    expect(statePaths()).toEqual(before);
    expect(statePaths().home).toBe(home);
    expect(statePaths().stateDir).toBe(join(home, ".local", "state", "daemon-harness"));
    expect(statePaths().configFile).toBe(join(home, ".daemon", "config.toml"));
  });
});

describe("per-thread paths", () => {
  const paths = statePaths("/h");

  it("threadDir is <threadsDir>/t<id>", () => {
    expect(threadDir(paths, 7)).toBe(join(paths.threadsDir, "t7"));
  });

  it("eventsFile is <threadDir>/events.jsonl", () => {
    expect(eventsFile(paths, 7)).toBe(join(paths.threadsDir, "t7", "events.jsonl"));
  });

  it("metaFile is <threadDir>/meta.json", () => {
    expect(metaFile(paths, 7)).toBe(join(paths.threadsDir, "t7", "meta.json"));
  });
});

describe("assertSocketPathFits", () => {
  it("has a 108-byte limit", () => {
    expect(SOCKET_PATH_LIMIT).toBe(108);
  });

  it("accepts a path of 107 bytes", () => {
    expect(() => assertSocketPathFits("a".repeat(107))).not.toThrow();
  });

  it("rejects a path of exactly 108 bytes, naming the path, its length and the limit", () => {
    const path = "/" + "b".repeat(107);
    expect(Buffer.byteLength(path)).toBe(108);
    expect(() => assertSocketPathFits(path)).toThrow(Error);
    expect(() => assertSocketPathFits(path)).toThrow(path);
    expect(() => assertSocketPathFits(path)).toThrow("108 bytes");
    expect(() => assertSocketPathFits(path)).toThrow("108-byte limit");
  });

  it("counts bytes, not characters", () => {
    // 54 two-byte characters = 108 bytes, though only 54 characters long.
    const path = "é".repeat(54);
    expect(path.length).toBe(54);
    expect(() => assertSocketPathFits(path)).toThrow("108 bytes");
  });
});
