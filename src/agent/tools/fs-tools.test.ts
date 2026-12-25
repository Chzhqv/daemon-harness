import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  RESULT_CAP_BYTES,
  ToolError,
  capResult,
  resolvePath,
  type ToolContext,
} from "./common.js";
import { editTool, readTool, writeTool } from "./fs-tools.js";

let root: string;
let ctx: ToolContext;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "fs-tools-"));
  ctx = {
    cwd: join(root, "work"),
    home: join(root, "home"),
    signal: new AbortController().signal,
  };
  await mkdir(ctx.cwd);
  await mkdir(ctx.home);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Resolves with the ToolError that the promise rejects with, failing the test otherwise. */
async function toolError(promise: Promise<unknown>): Promise<ToolError> {
  const err = await promise.then(
    () => new Error("expected a rejection"),
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ToolError);
  return err as ToolError;
}

describe("resolvePath", () => {
  it("resolves relative paths against cwd", () => {
    expect(resolvePath(ctx, "a/b.txt")).toBe(join(ctx.cwd, "a", "b.txt"));
  });

  it("keeps absolute paths", () => {
    const abs = join(root, "abs.txt");
    expect(resolvePath(ctx, abs)).toBe(abs);
  });

  it("maps ~ and ~/x to home", () => {
    expect(resolvePath(ctx, "~")).toBe(ctx.home);
    expect(resolvePath(ctx, "~/x.txt")).toBe(join(ctx.home, "x.txt"));
  });
});

describe("the daemon's own files", () => {
  it("are refused by read, write and edit, however the path is written", async () => {
    const state = join(ctx.home, ".local", "state", "daemon-harness");
    await mkdir(join(ctx.home, ".daemon"), { recursive: true });
    await mkdir(state, { recursive: true });
    await writeFile(join(ctx.home, ".daemon", "config.toml"), 'api_key = "secret"\n');
    await writeFile(join(state, "token"), "owner-token\n");
    await writeFile(join(state, "daemon.db"), "db");
    // A backup is a whole copy of the database.
    await mkdir(join(state, "backups"), { recursive: true });
    await writeFile(join(state, "backups", "daemon-20261225-101500.db"), "db");
    const refused = /EPERM|not a member's to read or change/;
    for (const path of [
      "~/.daemon/config.toml",
      join(ctx.home, ".daemon", "config.toml"),
      "../home/.daemon/config.toml",
      join(state, "token"),
      join(state, "daemon.db"),
      join(state, "daemon.db-wal"),
      join(state, "backups", "daemon-20261225-101500.db"),
      "~/.local/state/daemon-harness/backups/daemon-20261225-101500.db",
    ]) {
      await expect(readTool(ctx, { path }), path).rejects.toThrow(refused);
    }
    await expect(writeTool(ctx, { path: "~/.daemon/config.toml", content: "x" })).rejects.toThrow(refused);
    await expect(editTool(ctx, { path: join(state, "token"), oldString: "owner", newString: "x" })).rejects.toThrow(refused);
    expect(await readFile(join(ctx.home, ".daemon", "config.toml"), "utf8")).toBe('api_key = "secret"\n');
    // The rest of the state folder is a member's to use: its worktree lives there.
    await mkdir(join(state, "worktrees", "b1", "w1"), { recursive: true });
    await writeFile(join(state, "worktrees", "b1", "w1", "a.txt"), "mine\n");
    expect(await readTool(ctx, { path: join(state, "worktrees", "b1", "w1", "a.txt") })).toBe("mine\n");
  });
});

describe("readTool", () => {
  it("reads a relative path against cwd", async () => {
    await writeFile(join(ctx.cwd, "rel.txt"), "hello\n");
    expect(await readTool(ctx, { path: "rel.txt" })).toBe("hello\n");
  });

  it("reads an absolute path", async () => {
    const abs = join(root, "abs.txt");
    await writeFile(abs, "absolute\n");
    expect(await readTool(ctx, { path: abs })).toBe("absolute\n");
  });

  it("reads a ~/ path from home", async () => {
    await writeFile(join(ctx.home, "note.txt"), "from home\n");
    expect(await readTool(ctx, { path: "~/note.txt" })).toBe("from home\n");
  });

  it("applies offset (1-based) and limit (line count)", async () => {
    const file = join(ctx.cwd, "lines.txt");
    await writeFile(file, "l1\nl2\nl3\nl4\n");
    expect(await readTool(ctx, { path: file, offset: 2, limit: 2 })).toBe("l2\nl3\n");
    expect(await readTool(ctx, { path: file, offset: 3 })).toBe("l3\nl4\n");
    expect(await readTool(ctx, { path: file, limit: 1 })).toBe("l1\n");
  });

  it("rejects offset 0 as EARGS and says it is 1-based", async () => {
    const file = join(ctx.cwd, "lines.txt");
    await writeFile(file, "l1\n");
    const err = await toolError(readTool(ctx, { path: file, offset: 0 }));
    expect(err.code).toBe("EARGS");
    expect(err.message).toMatch(/1-based/);
  });

  it("returns a note, not an error, for a window past the end", async () => {
    const file = join(ctx.cwd, "short.txt");
    await writeFile(file, "only\none\n");
    const result = await readTool(ctx, { path: file, offset: 10 });
    expect(result).toMatch(/past the end of the file/);
  });

  it("throws EBINARY when a NUL byte is in the first 8 KiB", async () => {
    const file = join(ctx.cwd, "data.bin");
    await writeFile(file, Buffer.from([0x61, 0x00, 0x62]));
    const err = await toolError(readTool(ctx, { path: file }));
    expect(err.code).toBe("EBINARY");
  });

  it("throws ENOENT for a missing file", async () => {
    const err = await toolError(readTool(ctx, { path: "missing.txt" }));
    expect(err.code).toBe("ENOENT");
  });

  it("does not repeat the code at the start of the message for a missing file", async () => {
    const err = await toolError(readTool(ctx, { path: "missing.txt" }));
    expect(err.code).toBe("ENOENT");
    expect(err.message).toMatch(/^no such file or directory/);
    expect(err.message).not.toMatch(/^ENOENT/);
  });

  it("does not repeat the code at the start of the message for a directory (EISDIR)", async () => {
    const err = await toolError(readTool(ctx, { path: "." }));
    expect(err.code).toBe("EISDIR");
    expect(err.message).not.toMatch(/^EISDIR/);
  });

  it("caps a long result", async () => {
    const file = join(ctx.cwd, "big.txt");
    await writeFile(file, "x".repeat(100_000));
    const result = await readTool(ctx, { path: file });
    expect(result).toMatch(/bytes left out/);
    expect(Buffer.byteLength(result, "utf8")).toBeLessThan(RESULT_CAP_BYTES + 200);
  });

  it("rejects bad arguments as EARGS", async () => {
    expect((await toolError(readTool(ctx, {}))).code).toBe("EARGS");
    expect((await toolError(readTool(ctx, { path: 5 }))).code).toBe("EARGS");
    expect((await toolError(readTool(ctx, { path: "x", limit: 0 }))).code).toBe("EARGS");
  });
});

describe("capResult", () => {
  it("returns text at or under the cap unchanged", () => {
    expect(capResult("short")).toBe("short");
    const exact = "a".repeat(RESULT_CAP_BYTES);
    expect(capResult(exact)).toBe(exact);
  });

  it("keeps the first and last 20,000 bytes of a large multi-byte string without U+FFFD", () => {
    const unit = "é€😀"; // 2 + 3 + 4 = 9 UTF-8 bytes per unit
    const text = unit.repeat(20_000); // 180,000 bytes
    const total = Buffer.byteLength(text, "utf8");

    const result = capResult(text);
    expect(result).not.toContain("�");

    const newline = result.indexOf("\n");
    const note = result.slice(0, newline);
    const body = result.slice(newline + 1);
    const omitted = Number(/^\[(\d+) bytes/.exec(note)?.[1]);
    expect(omitted).toBeGreaterThan(0);

    expect(Buffer.byteLength(body, "utf8") + omitted).toBe(total);
    expect(body.startsWith(unit)).toBe(true);
    expect(body.endsWith(unit)).toBe(true);
  });

  it("cuts head and tail at character boundaries that are not byte-aligned", () => {
    const text = "€".repeat(30_000); // 90,000 bytes; 20,000 is not a multiple of 3
    const result = capResult(text);
    expect(result).not.toContain("�");
    const body = result.slice(result.indexOf("\n") + 1);
    expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(40_000);
    expect([...body].every((ch) => ch === "€")).toBe(true);
  });
});

describe("writeTool", () => {
  it("creates parent directories and reports the UTF-8 byte count", async () => {
    const result = await writeTool(ctx, { path: "deep/er/out.txt", content: "héllo" });
    expect(result).toBe("wrote 6 bytes");
    const file = join(ctx.cwd, "deep", "er", "out.txt");
    expect(await readFile(file, "utf8")).toBe("héllo");
  });

  it("replaces an existing file, keeps its mode, and leaves no temp file", async () => {
    const file = join(ctx.cwd, "keep.txt");
    await writeFile(file, "old");
    await chmod(file, 0o640);

    const result = await writeTool(ctx, { path: file, content: "new content" });
    expect(result).toBe("wrote 11 bytes");
    expect(await readFile(file, "utf8")).toBe("new content");
    expect((await stat(file)).mode & 0o777).toBe(0o640);
    expect(await readdir(dirname(file))).toEqual(["keep.txt"]);
  });

  it("leaves no temp file behind when the rename fails", async () => {
    const dir = join(ctx.cwd, "adir");
    await mkdir(dir);
    // Renaming a regular file onto an existing directory fails.
    const err = await toolError(writeTool(ctx, { path: dir, content: "x" }));
    expect(err.code).toBe("EISDIR");
    expect(await readdir(ctx.cwd)).toEqual(["adir"]);
  });

  it("rejects bad arguments as EARGS", async () => {
    expect((await toolError(writeTool(ctx, { path: "x" }))).code).toBe("EARGS");
  });
});

describe("editTool", () => {
  async function seed(name: string, text: string): Promise<string> {
    const file = join(ctx.cwd, name);
    await writeFile(file, text);
    return file;
  }

  it("replaces a single occurrence", async () => {
    const file = await seed("one.txt", "one two three");
    const result = await editTool(ctx, {
      path: file,
      oldString: "two",
      newString: "2",
    });
    expect(result).toBe("1 replacement");
    expect(await readFile(file, "utf8")).toBe("one 2 three");
  });

  it("replaces every occurrence with replaceAll", async () => {
    const file = await seed("many.txt", "a-a-a");
    const result = await editTool(ctx, {
      path: file,
      oldString: "a",
      newString: "b",
      replaceAll: true,
    });
    expect(result).toBe("3 replacements");
    expect(await readFile(file, "utf8")).toBe("b-b-b");
  });

  it("reports one replacement with replaceAll when there is one match", async () => {
    const file = await seed("single.txt", "only once");
    const result = await editTool(ctx, {
      path: file,
      oldString: "once",
      newString: "twice",
      replaceAll: true,
    });
    expect(result).toBe("1 replacement");
  });

  it("fails with ENOMATCH and leaves the file unchanged", async () => {
    const file = await seed("nomatch.txt", "unchanged");
    const err = await toolError(
      editTool(ctx, { path: file, oldString: "absent", newString: "x" }),
    );
    expect(err.code).toBe("ENOMATCH");
    expect(await readFile(file, "utf8")).toBe("unchanged");
  });

  it("fails with EAMBIGUOUS without replaceAll and leaves the file unchanged", async () => {
    const file = await seed("ambiguous.txt", "dup dup");
    const err = await toolError(
      editTool(ctx, { path: file, oldString: "dup", newString: "x" }),
    );
    expect(err.code).toBe("EAMBIGUOUS");
    expect(await readFile(file, "utf8")).toBe("dup dup");
  });

  it("fails with ENOCHANGE when oldString equals newString and leaves the file unchanged", async () => {
    const file = await seed("same.txt", "same");
    const err = await toolError(
      editTool(ctx, { path: file, oldString: "same", newString: "same" }),
    );
    expect(err.code).toBe("ENOCHANGE");
    expect(await readFile(file, "utf8")).toBe("same");
  });

  it("inserts newString literally, so $& and $1 are not expanded", async () => {
    const file = await seed("literal.txt", "x");
    await editTool(ctx, { path: file, oldString: "x", newString: "[$&] $1 $$" });
    expect(await readFile(file, "utf8")).toBe("[$&] $1 $$");
  });

  it("inserts newString literally with replaceAll too", async () => {
    const file = await seed("literal-all.txt", "x x");
    await editTool(ctx, { path: file, oldString: "x", newString: "$&", replaceAll: true });
    expect(await readFile(file, "utf8")).toBe("$& $&");
  });

  it("throws ENOENT for a missing file", async () => {
    const err = await toolError(
      editTool(ctx, { path: "missing.txt", oldString: "a", newString: "b" }),
    );
    expect(err.code).toBe("ENOENT");
  });

  it("rejects bad arguments as EARGS", async () => {
    expect(
      (await toolError(editTool(ctx, { path: "f", oldString: "", newString: "b" }))).code,
    ).toBe("EARGS");
    expect((await toolError(editTool(ctx, { path: "f", oldString: "a" }))).code).toBe("EARGS");
  });
});

describe("aborted signal", () => {
  it("makes every tool throw EABORTED before touching the disk", async () => {
    const controller = new AbortController();
    controller.abort();
    const aborted: ToolContext = { ...ctx, signal: controller.signal };
    const target = join(ctx.cwd, "never.txt");
    await writeFile(join(ctx.cwd, "exists.txt"), "a");

    expect((await toolError(readTool(aborted, { path: "exists.txt" }))).code).toBe("EABORTED");
    expect(
      (await toolError(writeTool(aborted, { path: target, content: "x" }))).code,
    ).toBe("EABORTED");
    expect(
      (
        await toolError(
          editTool(aborted, { path: "exists.txt", oldString: "a", newString: "b" }),
        )
      ).code,
    ).toBe("EABORTED");
    expect(await readFile(join(ctx.cwd, "exists.txt"), "utf8")).toBe("a");
    await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
