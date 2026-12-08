import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scratchJobs } from "../../../test/helpers/jobs.js";
import { runTool, TOOL_SCHEMAS } from "./registry.js";
import type { ShellContext } from "./shell.js";

let root: string;
let ctx: ShellContext;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "registry-"));
  ctx = {
    cwd: join(root, "work"),
    home: join(root, "home"),
    signal: new AbortController().signal,
    jobs: scratchJobs(root).scope,
  };
  await mkdir(ctx.cwd);
  await mkdir(ctx.home);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("TOOL_SCHEMAS", () => {
  it("lists read, write, edit, shell in that order, as object schemas", () => {
    expect(TOOL_SCHEMAS.map((t) => t.name)).toEqual(["read", "write", "edit", "shell"]);
    for (const t of TOOL_SCHEMAS) {
      expect(t.description.length).toBeGreaterThan(20);
      expect(t.parameters["type"]).toBe("object");
    }
    const required = (name: string): unknown => TOOL_SCHEMAS.find((t) => t.name === name)?.parameters["required"];
    expect(required("read")).toEqual(["path"]);
    expect(required("write")).toEqual(["path", "content"]);
    expect(required("edit")).toEqual(["path", "oldString", "newString"]);
    expect(required("shell")).toEqual(["command"]);
  });

  it("does not mention what M1 does not implement", () => {
    const all = JSON.stringify(TOOL_SCHEMAS);
    for (const word of ["background job", "image", "glob", "spill", "`paths`"]) {
      expect(all).not.toContain(word);
    }
  });
});

describe("runTool", () => {
  it("runs write, read and edit", async () => {
    expect(await runTool(ctx, "write", { path: "a.txt", content: "hello world\n" })).toEqual({
      text: "wrote 12 bytes",
      isError: false,
    });
    expect(await runTool(ctx, "read", { path: "a.txt" })).toEqual({ text: "hello world\n", isError: false });
    expect(await runTool(ctx, "edit", { path: "a.txt", oldString: "world", newString: "there" })).toEqual({
      text: "1 replacement",
      isError: false,
    });
    expect(await readFile(join(ctx.cwd, "a.txt"), "utf8")).toBe("hello there\n");
  });

  it("passes a shell outcome through", async () => {
    const ok = await runTool(ctx, "shell", { command: "echo hi" });
    expect(ok.isError).toBe(false);
    expect(ok.text).toMatch(new RegExp(`^exit 0, \\d+\\.\\ds, cwd ${ctx.cwd}\nhi\n$`));
    const missing = await runTool(ctx, "shell", { command: "exit 127" });
    expect(missing.isError).toBe(true);
    // Status comes from the exit code: a non-zero exit is a failed call.
    const nonZero = await runTool(ctx, "shell", { command: "exit 3" });
    expect(nonZero.isError).toBe(true);
    expect(nonZero.text.startsWith("exit 3, ")).toBe(true);
    // A failure of the tool itself is a result too, never a rejection.
    const nowhere = await runTool(ctx, "shell", { command: "true", cwd: "nope" });
    expect(nowhere).toMatchObject({ isError: true });
    expect(nowhere.text).toMatch(/^ESPAWN: cannot start the command in /);
  });

  it("turns a ToolError into an error outcome with its code", async () => {
    await runTool(ctx, "write", { path: "a.txt", content: "abc" });
    const r = await runTool(ctx, "edit", { path: "a.txt", oldString: "zzz", newString: "y" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^ENOMATCH: /);
    const bad = await runTool(ctx, "read", { path: "" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/^EARGS: /);
    const noFile = await runTool(ctx, "read", { path: "missing.txt" });
    expect(noFile.isError).toBe(true);
    expect(noFile.text).toMatch(/^ENOENT: /);
    expect(noFile.text).toMatch(/^ENOENT: no such file or directory/);
    expect(noFile.text).not.toContain("ENOENT: ENOENT");
  });

  it("reports an unknown tool", async () => {
    const r = await runTool(ctx, "teleport", {});
    expect(r.isError).toBe(true);
    expect(r.text).toContain("unknown tool");
    expect(r.text).toContain("teleport");
  });

  it("does not reject on a non-object argument or a string argument", async () => {
    for (const args of [null, "raw text", 7, []]) {
      for (const name of ["read", "write", "edit", "shell"]) {
        const r = await runTool(ctx, name, args);
        expect(r.isError).toBe(true);
        expect(typeof r.text).toBe("string");
      }
    }
  });

  it("does not reject when the thrown value is not an Error", async () => {
    const hostile = { cwd: ctx.cwd, home: ctx.home, jobs: ctx.jobs } as unknown as ShellContext;
    const r = await runTool(hostile, "read", { path: "a.txt" });
    expect(r.isError).toBe(true);
  });
});
