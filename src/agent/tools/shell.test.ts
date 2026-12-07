import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ToolError } from "./common.js";
import { processStartTime, shellTool, type ShellContext } from "./shell.js";

let root: string;
let ctx: ShellContext;
let abort: AbortController;
const spawned: ChildProcess[] = [];
const stray: number[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "shell-"));
  abort = new AbortController();
  ctx = {
    cwd: join(root, "work"),
    home: join(root, "home"),
    signal: abort.signal,
    processGroupsDir: join(root, "process-groups"),
  };
  await mkdir(ctx.cwd);
  await mkdir(ctx.home);
});

afterEach(async () => {
  for (const c of spawned.splice(0)) {
    if (c.pid !== undefined) {
      try {
        process.kill(-c.pid, "SIGKILL");
      } catch {
        // gone
      }
    }
  }
  for (const pid of stray.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // gone
    }
  }
  await rm(root, { recursive: true, force: true });
});

const run = (command: string, extra: Record<string, unknown> = {}) =>
  shellTool(ctx, { command, ...extra });

const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** True once the process is gone or a zombie. */
const isDead = (pid: number) => processStartTime(pid) === null;

async function waitDead(pid: number, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (isDead(pid)) return true;
    await sleepMs(20);
  }
  return isDead(pid);
}

describe("shellTool output", () => {
  it("renders stdout and stderr sections", async () => {
    const r = await run("echo out; echo err >&2");
    expect(r).toEqual({ text: "exit 0\nstdout:\nout\nstderr:\nerr\n", isError: false });
  });

  it("adds a trailing newline to a section", async () => {
    const r = await run("printf abc");
    expect(r.text).toBe("exit 0\nstdout:\nabc\n");
  });

  it("says (no output) for a silent command", async () => {
    expect(await run("true")).toEqual({ text: "exit 0\n(no output)", isError: false });
  });

  it("keeps a multi-byte character intact", async () => {
    const r = await run("printf '\\342\\202\\254 \\360\\237\\230\\200 \\303\\251'");
    expect(r.text).toContain("€ \u{1F600} é");
    expect(r.text).not.toContain("�");
  });

  it("inherits the environment", async () => {
    process.env["SHELL_TEST_VAR"] = "visible";
    try {
      expect((await run("echo $SHELL_TEST_VAR")).text).toContain("visible");
    } finally {
      delete process.env["SHELL_TEST_VAR"];
    }
  });
});

describe("shellTool exit codes", () => {
  it("treats exit 3 as a result", async () => {
    expect(await run("exit 3")).toEqual({ text: "exit 3\n(no output)", isError: false });
  });

  it("treats 126 as an error", async () => {
    const file = join(ctx.cwd, "notexec");
    await run(`echo hi > ${file}`);
    const r = await run(file);
    expect(r.text.startsWith("exit 126\n")).toBe(true);
    expect(r.isError).toBe(true);
  });

  it("treats 127 as an error", async () => {
    const r = await run("definitely-not-a-command-xyz");
    expect(r.text.startsWith("exit 127\n")).toBe(true);
    expect(r.isError).toBe(true);
  });

  it("reports a signal death as killed", async () => {
    const r = await run("kill -9 $$");
    expect(r).toEqual({ text: "exit none (killed)\n(no output)", isError: true });
  });
});

describe("shellTool timeout and abort", () => {
  it("kills on timeout", async () => {
    const t0 = Date.now();
    const r = await run("sleep 30", { timeoutMs: 300 });
    expect(r).toEqual({
      text: "exit none (killed after 300 ms), timedOut: true\n(no output)",
      isError: true,
    });
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("escalates to SIGKILL when SIGTERM is ignored", async () => {
    const t0 = Date.now();
    const r = await run('trap "" TERM; sleep 30', { timeoutMs: 300 });
    expect(r.text.startsWith("exit none (killed after 300 ms)")).toBe(true);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(2000);
    expect(Date.now() - t0).toBeLessThan(6000);
  });

  it("aborting kills the whole group, including a child of the shell", async () => {
    const p = run("sleep 30 & echo $!; wait");
    await sleepMs(400);
    abort.abort();
    const r = await p;
    expect(r.text.startsWith("exit none (killed)")).toBe(true);
    expect(r.isError).toBe(true);
    const childPid = Number(/stdout:\n(\d+)/.exec(r.text)?.[1]);
    expect(Number.isInteger(childPid)).toBe(true);
    expect(await waitDead(childPid)).toBe(true);
  });

  it("does not start when already aborted", async () => {
    abort.abort();
    const err = await run(`touch ${join(ctx.cwd, "ran")}`).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).code).toBe("EABORTED");
    expect(await readdir(ctx.cwd)).toEqual([]);
    await expect(readdir(ctx.processGroupsDir)).rejects.toThrow();
  });
});

describe("shellTool environment", () => {
  it("runs in workdir, relative to cwd", async () => {
    await mkdir(join(ctx.cwd, "sub"));
    const r = await run("pwd", { workdir: "sub" });
    expect(r.text).toContain(join(ctx.cwd, "sub"));
  });

  it("runs in cwd by default and resolves ~/ against home", async () => {
    expect((await run("pwd")).text).toContain(ctx.cwd);
    expect((await run("pwd", { workdir: "~/" })).text).toContain(ctx.home);
  });

  it("throws ToolError for a missing cwd", async () => {
    const err = await run("true", { workdir: "nope" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).code).toBe("ESPAWN");
  });

  it("throws EARGS for bad args", async () => {
    for (const bad of [null, {}, { command: 1 }, { command: "x", timeoutMs: -1 }, { command: "x", workdir: 3 }]) {
      const err = await shellTool(ctx, bad).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ToolError);
      expect((err as ToolError).code).toBe("EARGS");
    }
  });
});

describe("shellTool process-group record", () => {
  it("exists during the run and is gone after", async () => {
    const p = run("sleep 0.6");
    await sleepMs(250);
    const names = await readdir(ctx.processGroupsDir);
    expect(names).toHaveLength(1);
    const m = /^(\d+)-(\d+)$/.exec(names[0] ?? "");
    expect(m).not.toBeNull();
    expect(processStartTime(Number(m?.[1]))).toBe(m?.[2]);
    await p;
    expect(await readdir(ctx.processGroupsDir)).toEqual([]);
  });

  it("is removed after a timeout and an abort", async () => {
    await run("sleep 30", { timeoutMs: 200 });
    expect(await readdir(ctx.processGroupsDir)).toEqual([]);
    const p = run("sleep 30");
    await sleepMs(200);
    abort.abort();
    await p;
    expect(await readdir(ctx.processGroupsDir)).toEqual([]);
  });

  it("is removed after a spawn failure", async () => {
    await run("true").catch(() => {});
    await run("true", { workdir: "nope" }).catch(() => {});
    // No folder is fine too: a command that has already exited (a zombie) gets no record at all.
    expect(await readdir(ctx.processGroupsDir).catch(() => [])).toEqual([]);
  });

  it("is created with mode 0700", async () => {
    const { stat } = await import("node:fs/promises");
    // A command that outlives the look: one that has already exited when the tool looks for it
    // (`true`, on a busy machine) gets no record and no folder, and has nothing to be stopped.
    const p = run("sleep 30");
    const end = Date.now() + 10_000; // bounds a hang only
    while ((await readdir(ctx.processGroupsDir).catch(() => [])).length === 0) {
      if (Date.now() > end) throw new Error("no process-group record appeared");
      await sleepMs(5);
    }
    expect((await stat(ctx.processGroupsDir)).mode & 0o777).toBe(0o700);
    abort.abort();
    await p;
  });
});

describe("shellTool bounded output", () => {
  it("keeps both ends of a very large stream and stays bounded", async () => {
    const r = await run(
      "printf START; head -c 30000000 /dev/zero | tr '\\0' x; printf END; echo E1 >&2",
    );
    expect(r.isError).toBe(false);
    expect(r.text.length).toBeLessThan(45_000);
    expect(r.text).toContain("START");
    expect(r.text).toContain("END");
    expect(r.text).toMatch(/output dropped: \d+ bytes/);
    const dropped = Number(/output dropped: (\d+) bytes/.exec(r.text)?.[1]);
    expect(dropped).toBe(30_000_000 + "STARTEND".length - 80_000);
  });

  it("does not corrupt multi-byte characters at the cut", async () => {
    // 3-byte characters never align with the 40,000 byte cut points of an offset stream.
    const r = await run("printf ab; yes '€' | tr -d '\\n' | head -c 600000");
    expect(r.text).not.toContain("�");
  });

  it("reports under-cap output unchanged", async () => {
    const r = await run("head -c 30000 /dev/zero | tr '\\0' y");
    expect(r.text).not.toContain("dropped");
    expect(r.text.length).toBeGreaterThan(30_000);
  });
});

describe("shellTool background children", () => {
  it("returns promptly with output and kills a background sleep", async () => {
    const t0 = Date.now();
    const r = await run("sleep 30 & echo hi; echo $! >&2");
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(r.text).toContain("hi");
    const pid = Number(/stderr:\n(\d+)/.exec(r.text)?.[1]);
    expect(Number.isInteger(pid)).toBe(true);
    expect(await waitDead(pid)).toBe(true);
  });

  it("kills a background child that detached its output too", async () => {
    const r = await run("sleep 30 >/dev/null 2>&1 & echo $!");
    const pid = Number(/stdout:\n(\d+)/.exec(r.text)?.[1]);
    expect(await waitDead(pid)).toBe(true);
  });
});

describe("processStartTime", () => {
  it("returns the start time of a live process and null for a dead one", async () => {
    const child = spawn("sleep", ["30"], { stdio: "ignore", detached: true });
    spawned.push(child);
    const pid = child.pid as number;
    expect(processStartTime(pid)).toMatch(/^\d+$/);
    expect(processStartTime(pid)).toBe(processStartTime(pid));
    process.kill(pid, "SIGKILL");
    await new Promise((r) => child.once("exit", r));
    expect(processStartTime(pid)).toBeNull();
    expect(processStartTime(2 ** 22 + 12345)).toBeNull();
  });

  it("parses a command name holding spaces and parentheses", async () => {
    const dir = join(root, "bin");
    await mkdir(dir);
    const weird = join(dir, "x) S 1 (y");
    await symlink((await import("node:child_process")).execFileSync("which", ["sleep"]).toString().trim(), weird);
    const self = processStartTime(process.pid);
    const child = spawn(weird, ["30"], { stdio: "ignore", detached: true });
    spawned.push(child);
    const pid = child.pid as number;
    await sleepMs(100);
    const stat = await readFile(`/proc/${pid}/stat`, "latin1");
    expect(stat).toContain("(x) S 1 (y)");
    const start = processStartTime(pid);
    expect(start).toMatch(/^\d+$/);
    // Splitting on spaces would shift the fields by four and give a small number such as a priority.
    expect(BigInt(start as string)).toBeGreaterThanOrEqual(BigInt(self as string));
    const naive = stat.split(" ")[21];
    expect(start).not.toBe(naive);
    // The same value comes from a split after the last ")".
    expect(start).toBe(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
  });

  it.skipIf(!existsSync("/usr/bin/perl"))("treats a zombie as gone", async () => {
    // The perl parent never waits, so its exited child stays a zombie.
    const sh = spawn("perl", ["-e", '$|=1; my $p = fork(); exit 0 if $p == 0; print "$p\\n"; sleep 5;'], {
      stdio: ["ignore", "pipe", "ignore"],
      detached: true,
    });
    spawned.push(sh);
    const out = await new Promise<string>((resolve) => sh.stdout?.once("data", (d: Buffer) => resolve(d.toString())));
    const pid = Number(out.trim());
    stray.push(pid);
    await sleepMs(200);
    const stat = await readFile(`/proc/${pid}/stat`, "latin1");
    expect(stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3)).toBe("Z");
    expect(processStartTime(pid)).toBeNull();
  });
});
