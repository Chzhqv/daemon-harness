/**
 * Part 9f, T-FA0: the build's id, as `node scripts/stamp-build.mjs --print` gives it for the folder it
 * runs in, in scratch folders under the system's temp folder, each with a package.json of its own
 * version. git runs with an identity of the test's own and no system or user config, and
 * GIT_CEILING_DIRECTORIES keeps it from finding a repository above a scratch folder. The hash is computed
 * here too, apart from the script, over the same bytes in the same order.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VERSION } from "../../src/version.js";

const SCRIPT = fileURLToPath(new URL("../../scripts/stamp-build.mjs", import.meta.url));
const REPO_PACKAGE = fileURLToPath(new URL("../../package.json", import.meta.url));
/** The folder of this Node, which holds no git. */
const NODE_DIR = dirname(process.execPath);

let root: string;
/** The package under test: root/pkg, with version 3.2.1. */
let dir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "daemon-stamp-"));
  dir = join(root, "pkg");
  mkdirSync(dir);
  writeFileSync(join(dir, "package.json"), `{"name":"scratch","version":"3.2.1","private":true}\n`);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function env(path = `${NODE_DIR}:/usr/bin:/bin`): NodeJS.ProcessEnv {
  return { PATH: path, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: root };
}

/** git in the package folder, with the test's own identity. */
function gitRaw(args: string[]): Buffer {
  const r = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "init.defaultBranch=main", ...args], { cwd: dir, env: env() });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${String(r.stderr)}`);
  return r.stdout;
}
const git = (...args: string[]): string => gitRaw(args).toString("utf8").trim();

/** A repository with one commit of a.txt; its clean id. */
function committed(): string {
  writeFileSync(join(dir, "a.txt"), "first\n");
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "first");
  return `3.2.1+${git("rev-parse", "--short=7", "HEAD")}`;
}

function print(path?: string): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [SCRIPT, "--print"], { cwd: dir, encoding: "utf8", env: env(path) });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr };
}

/** The id `--print` gives; the test fails on this assertion when it does not exit 0. */
function id(path?: string): string {
  const r = print(path);
  expect({ code: r.code, err: r.err }).toEqual({ code: 0, err: "" });
  return r.out;
}

const MASK = (1n << 64n) - 1n;
function fnv1a64(chunks: readonly Uint8Array[]): bigint {
  let hash = 0xcbf29ce484222325n;
  for (const chunk of chunks) {
    for (const byte of chunk) {
      hash ^= BigInt(byte);
      hash = (hash * 0x100000001b3n) & MASK;
    }
  }
  return hash;
}

/** The dirty hash by the rules, computed here: the status, the diff, then each untracked file's size and mtime. */
function ruleHash(): string {
  const status = gitRaw(["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const chunks: Uint8Array[] = [status, gitRaw(["--no-optional-locks", "diff", "HEAD", "--binary"])];
  for (const entry of status.toString("utf8").split("\0")) {
    if (!entry.startsWith("?? ")) continue;
    const meta = statSync(join(dir, entry.slice(3)), { bigint: true });
    const bytes = Buffer.alloc(24);
    bytes.writeBigUInt64LE(meta.size, 0);
    bytes.writeBigUInt64LE(meta.mtimeNs & MASK, 8);
    bytes.writeBigUInt64LE(meta.mtimeNs >> 64n, 16);
    chunks.push(bytes);
  }
  return (fnv1a64(chunks) >> 32n).toString(16).padStart(8, "0");
}

describe("T-FA0: the build's id (scripts/stamp-build.mjs --print)", () => {
  it("the hash of this test is 64-bit FNV-1a (its published values)", () => {
    expect([fnv1a64([]), fnv1a64([Buffer.from("a")]), fnv1a64([Buffer.from("foobar")])].map((h) => h.toString(16))).toEqual(["cbf29ce484222325", "af63dc4c8601ec8c", "85944171f73967e8"]);
  });

  it("a clean repository is <version>+<rev7>, the same each time", () => {
    const clean = committed();
    expect(clean).toMatch(/^3\.2\.1\+[0-9a-f]{7}$/);
    expect(id()).toBe(clean);
    expect(id()).toBe(clean);
  });

  it("an edited tracked file gives <version>+<rev7>.dirty-<8 hex>, its hash the top 32 bits of FNV-1a over the status and the diff; the same tree twice gives the same id, and a second, different edit another hash", () => {
    const clean = committed();
    writeFileSync(join(dir, "a.txt"), "first\nan edit\n");
    const first = id();
    expect(first).toMatch(/^3\.2\.1\+[0-9a-f]{7}\.dirty-[0-9a-f]{8}$/);
    expect(first).toBe(`${clean}.dirty-${ruleHash()}`);
    expect(id()).toBe(first);
    writeFileSync(join(dir, "a.txt"), "first\nanother edit\n");
    const second = id();
    expect(second).toBe(`${clean}.dirty-${ruleHash()}`);
    expect(second).not.toBe(first);
  });

  it("a new untracked file in a clean tree, in a folder of its own, is dirty; the same file with another size, or another mtime, gives another hash", () => {
    const clean = committed();
    mkdirSync(join(dir, "new"));
    const file = join(dir, "new", "u.txt");
    const at = 1_700_000_000;
    writeFileSync(file, "x");
    utimesSync(file, at, at);
    const first = id();
    expect(first).toBe(`${clean}.dirty-${ruleHash()}`);
    expect(id()).toBe(first);

    writeFileSync(file, "xy");
    utimesSync(file, at, at);
    const sized = id();
    expect(sized).toBe(`${clean}.dirty-${ruleHash()}`);
    expect(sized).not.toBe(first);

    utimesSync(file, at + 1, at + 1);
    const timed = id();
    expect(timed).toBe(`${clean}.dirty-${ruleHash()}`);
    expect(timed).not.toBe(sized);
    expect(timed).not.toBe(first);
  });

  it("is the version alone in a folder that is in no repository, where git is missing, and in a repository with no commit", () => {
    expect(id()).toBe("3.2.1");
    git("init", "-q");
    expect(id()).toBe("3.2.1");
    committed();
    expect(id()).toMatch(/^3\.2\.1\+[0-9a-f]{7}$/);
    // The same repository, with no git on PATH.
    expect(id(NODE_DIR)).toBe("3.2.1");
  });

  it("reads the status without writing the index: a tracked file's mtime moved, its content unchanged, leaves .git/index byte for byte, where a plain git status rewrites it", () => {
    const clean = committed();
    const file = join(dir, "a.txt");
    const moved = Math.floor(statSync(file).mtimeMs / 1000) - 100;
    utimesSync(file, moved, moved);
    const index = join(dir, ".git", "index");
    const before = readFileSync(index);
    expect(id()).toBe(clean);
    expect(readFileSync(index).equals(before)).toBe(true);
    // Without --no-optional-locks the same status rewrites it, so this case can fail.
    git("status", "--porcelain=v1");
    expect(readFileSync(index).equals(before)).toBe(false);
  });

  it("the repository's own package.json has VERSION", () => {
    expect((JSON.parse(readFileSync(REPO_PACKAGE, "utf8")) as { version: string }).version).toBe(VERSION);
  });
});
