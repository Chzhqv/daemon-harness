import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Envelope, Event } from "../proto/events.js";
import { EventLog, LogCorruptError, type EventLogIo } from "./event-log.js";

let dir = "";
let file = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "daemon-log-"));
  file = join(dir, "events.jsonl");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const T = 7;

function status(n = 0): Event {
  return { type: "status", status: { state: "paused", reason: `r${n}` } };
}

function envLine(seq: number, event: Record<string, unknown> = status(seq), thread = T): string {
  return `${JSON.stringify({ thread, seq, at_ms: 1000 + seq, event })}\n`;
}

function realIo(overrides: Partial<EventLogIo> = {}): EventLogIo {
  return {
    writeSync: (fd, data, offset, length) => fs.writeSync(fd, data, offset, length),
    fdatasyncSync: (fd) => fs.fdatasyncSync(fd),
    ftruncateSync: (fd, length) => fs.ftruncateSync(fd, length),
    ...overrides,
  };
}

function lines(): string[] {
  const text = readFileSync(file, "utf8");
  expect(text === "" || text.endsWith("\n")).toBe(true);
  return text === "" ? [] : text.slice(0, -1).split("\n");
}

function tornFiles(): string[] {
  return readdirSync(dir).filter((name) => name.startsWith("events.jsonl.torn-"));
}

describe("append and reopen", () => {
  it("creates the file and assigns gapless seqs from 1", () => {
    const log = EventLog.open(file, T);
    expect(existsSync(file)).toBe(true);
    expect(log.head).toBe(0);
    const seqs = [1, 2, 3].map((n) => log.append(status(n)).seq);
    expect(seqs).toEqual([1, 2, 3]);
    expect(log.head).toBe(3);
    log.close();
  });

  it("continues the seq after reopen", () => {
    const a = EventLog.open(file, T);
    a.append(status(1));
    a.append(status(2));
    a.close();
    const b = EventLog.open(file, T);
    expect(b.head).toBe(2);
    expect(b.append(status(3)).seq).toBe(3);
    expect(b.envelopes().map((e) => e.seq)).toEqual([1, 2, 3]);
    b.close();
  });

  it("writes every line as parseable JSON with the thread and a timestamp", () => {
    const log = EventLog.open(file, T, { now: () => 4242 });
    for (let i = 1; i <= 5; i++) log.append(status(i));
    log.close();
    const parsed = lines().map((l) => JSON.parse(l) as Envelope);
    expect(parsed.map((p) => p.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(parsed.every((p) => p.thread === T && p.at_ms === 4242)).toBe(true);
    expect(parsed[2]?.event).toEqual(status(3));
  });

  it("refuses to append after close", () => {
    const log = EventLog.open(file, T);
    log.close();
    expect(() => log.append(status())).toThrow();
  });
});

describe("ordering (L2)", () => {
  it("has the bytes on disk and fdatasync done before any listener runs", () => {
    let written = 0;
    let synced = false;
    let bytesAtSync = -1;
    const io = realIo({
      writeSync: (fd, data, offset, length) => {
        const n = fs.writeSync(fd, data, offset, length);
        written += n;
        return n;
      },
      fdatasyncSync: (fd) => {
        bytesAtSync = written;
        fs.fdatasyncSync(fd);
        synced = true;
      },
    });
    const log = EventLog.open(file, T, { io });
    const seen: { synced: boolean; head: number; onDisk: number }[] = [];
    log.onAppend((env) => {
      seen.push({ synced, head: log.head, onDisk: readFileSync(file, "utf8").split("\n").length - 1 });
      expect(env.seq).toBe(log.head);
    });
    log.append(status(1));
    expect(seen).toEqual([{ synced: true, head: 1, onDisk: 1 }]);
    expect(bytesAtSync).toBe(statSync(file).size);
    log.close();
  });

  it("completes a line when writeSync writes 3 bytes at a time", () => {
    const io = realIo({
      writeSync: (fd, data, offset, length) => fs.writeSync(fd, data, offset, Math.min(3, length)),
    });
    const log = EventLog.open(file, T, { io });
    log.append(status(1));
    log.append(status(2));
    log.close();
    expect(lines().map((l) => (JSON.parse(l) as Envelope).seq)).toEqual([1, 2]);
  });
});

describe("failed appends (L3)", () => {
  it("leaves the file clean when a write throws mid-line, and the next append reuses the seq", () => {
    let failNext = false;
    const io = realIo({
      writeSync: (fd, data, offset, length) => {
        if (failNext) {
          failNext = false;
          fs.writeSync(fd, data, offset, 5); // half a line lands, then the write fails
          throw new Error("disk exploded");
        }
        return fs.writeSync(fd, data, offset, length);
      },
    });
    const log = EventLog.open(file, T, { io });
    log.append(status(1));
    const before = readFileSync(file);
    const heard: number[] = [];
    log.onAppend((e) => heard.push(e.seq));
    failNext = true;
    expect(() => log.append(status(2))).toThrow("disk exploded");
    expect(log.head).toBe(1);
    expect(heard).toEqual([]);
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(log.append(status(2)).seq).toBe(2);
    expect(heard).toEqual([2]);
    log.close();
    const reopened = EventLog.open(file, T);
    expect(reopened.head).toBe(2);
    expect(tornFiles()).toEqual([]);
    reopened.close();
  });

  it("does the same when fdatasync throws", () => {
    let failNext = false;
    const io = realIo({
      fdatasyncSync: (fd) => {
        if (failNext) {
          failNext = false;
          throw new Error("sync failed");
        }
        fs.fdatasyncSync(fd);
      },
    });
    const log = EventLog.open(file, T, { io });
    log.append(status(1));
    const before = readFileSync(file);
    const heard: number[] = [];
    log.onAppend((e) => heard.push(e.seq));
    failNext = true;
    expect(() => log.append(status(2))).toThrow("sync failed");
    expect(log.head).toBe(1);
    expect(heard).toEqual([]);
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(log.read(0)).toHaveLength(1);
    expect(log.append(status(2)).seq).toBe(2);
    log.close();
    expect(lines()).toHaveLength(2);
  });

  it("breaks the log when the truncate fails, so every later append throws", () => {
    let failWrite = true;
    const io = realIo({
      writeSync: (fd, data, offset, length) => {
        if (failWrite) {
          fs.writeSync(fd, data, offset, 4);
          throw new Error("write failed");
        }
        return fs.writeSync(fd, data, offset, length);
      },
      ftruncateSync: () => {
        throw new Error("truncate failed");
      },
    });
    const log = EventLog.open(file, T, { io });
    expect(() => log.append(status(1))).toThrow("write failed");
    failWrite = false; // the disk recovers, but the garbage is still there
    expect(() => log.append(status(2))).toThrow(/broken/);
    expect(() => log.append(status(3))).toThrow(/broken/);
    expect(log.head).toBe(0);
    log.close();
  });
});

describe("listeners", () => {
  it("survives a throwing listener: event durable, other listeners still run", () => {
    const log = EventLog.open(file, T);
    const heard: string[] = [];
    log.onAppend(() => {
      throw new Error("bad listener");
    });
    log.onAppend((e) => heard.push(`b${e.seq}`));
    const env = log.append(status(1));
    expect(env.seq).toBe(1);
    expect(heard).toEqual(["b1"]);
    expect(log.append(status(2)).seq).toBe(2);
    log.close();
    expect(lines()).toHaveLength(2);
  });

  it("is not disturbed by a listener removing itself mid-notification", () => {
    const log = EventLog.open(file, T);
    const heard: string[] = [];
    const offA = log.onAppend(() => {
      heard.push("a");
      offA();
    });
    log.onAppend(() => heard.push("b"));
    log.onAppend(() => heard.push("c"));
    log.append(status(1));
    expect(heard).toEqual(["a", "b", "c"]);
    log.append(status(2));
    expect(heard).toEqual(["a", "b", "c", "b", "c"]);
    log.close();
  });

  it("does not run a listener added during a notification until the next append", () => {
    const log = EventLog.open(file, T);
    const heard: string[] = [];
    let added = false;
    log.onAppend(() => {
      heard.push("a");
      if (!added) {
        added = true;
        log.onAppend(() => heard.push("late"));
      }
    });
    log.append(status(1));
    expect(heard).toEqual(["a"]);
    log.append(status(2));
    expect(heard).toEqual(["a", "a", "late"]);
    log.close();
  });
});

describe("torn tail (L4)", () => {
  const good = envLine(1) + envLine(2);

  async function check(tail: string): Promise<void> {
    writeFileSync(file, good + tail);
    const torn: { bytes: number; file: string }[] = [];
    const log = EventLog.open(file, T, { now: () => 555, onTorn: (info) => torn.push(info) });
    expect(log.head).toBe(2);
    expect(torn).toEqual([{ bytes: Buffer.byteLength(tail), file }]);
    expect(tornFiles()).toEqual(["events.jsonl.torn-555"]);
    expect(readFileSync(join(dir, "events.jsonl.torn-555"), "utf8")).toBe(tail);
    expect(readFileSync(file, "utf8")).toBe(good);
    expect(log.append(status(3)).seq).toBe(3);
    log.close();
    const reopened = EventLog.open(file, T);
    expect(reopened.head).toBe(3);
    expect(reopened.envelopes().map((e) => e.seq)).toEqual([1, 2, 3]);
    reopened.close();
    await rm(join(dir, "events.jsonl.torn-555"));
  }

  it("repairs a last line with no LF", async () => {
    await check(envLine(3).slice(0, -1).slice(0, 20));
  });

  it("repairs half a JSON line", async () => {
    await check('{"thread":7,"seq":3,"at_ms":1,"event":{"ty');
  });

  it("treats valid JSON without LF as torn", async () => {
    await check(envLine(3).slice(0, -1));
  });

  it("repairs a line of garbage that ends in LF", async () => {
    await check("this is not json\n");
  });

  it("repairs a last line that is JSON without a numeric seq", async () => {
    await check('{"thread":7,"event":{}}\n');
  });

  it("turns a file that is only a torn line into an empty log", () => {
    writeFileSync(file, '{"thread":7,"seq":1,"at');
    const torn: number[] = [];
    const log = EventLog.open(file, T, { now: () => 9, onTorn: (i) => torn.push(i.bytes) });
    expect(log.head).toBe(0);
    expect(torn).toEqual([23]);
    expect(statSync(file).size).toBe(0);
    expect(log.append(status(1)).seq).toBe(1);
    log.close();
  });

  it("does not call onTorn or create a torn file for a clean log", () => {
    writeFileSync(file, good);
    let called = false;
    const log = EventLog.open(file, T, { onTorn: () => (called = true) });
    expect(called).toBe(false);
    expect(tornFiles()).toEqual([]);
    log.close();
  });

  it("does not overwrite an existing torn file from the same millisecond", () => {
    writeFileSync(file, good + "junk");
    writeFileSync(join(dir, "events.jsonl.torn-5"), "older");
    const log = EventLog.open(file, T, { now: () => 5 });
    log.close();
    expect(readFileSync(join(dir, "events.jsonl.torn-5"), "utf8")).toBe("older");
    expect(tornFiles()).toHaveLength(2);
  });
});

describe("unknown events (L5)", () => {
  it("keeps an unknown event type, counts its seq and returns it intact", () => {
    const unknown = { thread: T, seq: 2, at_ms: 5, event: { type: "from_the_future", extra: [1, { a: 2 }] }, bonus: "x" };
    writeFileSync(file, envLine(1) + `${JSON.stringify(unknown)}\n` + envLine(3));
    const log = EventLog.open(file, T);
    expect(log.head).toBe(3);
    expect(log.read(0)[1]).toEqual(unknown);
    expect(log.read(1, 1)).toEqual([unknown]);
    expect(log.envelopes().map((e) => e.seq)).toEqual([1, 3]);
    expect(log.append(status(4)).seq).toBe(4);
    log.close();
    expect(lines()[1]).toBe(JSON.stringify(unknown));
  });

  it("keeps an unknown event type on the last line without treating it as torn", () => {
    writeFileSync(file, envLine(1) + envLine(2, { type: "novel" }));
    const log = EventLog.open(file, T);
    expect(log.head).toBe(2);
    expect(tornFiles()).toEqual([]);
    log.close();
  });

  it("keeps unknown fields on known events in read", () => {
    writeFileSync(file, `${JSON.stringify({ thread: T, seq: 1, at_ms: 1, extra: true, event: { ...status(1), more: 1 } })}\n`);
    const log = EventLog.open(file, T);
    expect(log.read(0)[0]).toMatchObject({ extra: true, event: { more: 1 } });
    log.close();
  });
});

describe("corruption (L6)", () => {
  function expectCorrupt(content: string, line: number): void {
    writeFileSync(file, content);
    const before = readFileSync(file);
    let error: unknown;
    try {
      EventLog.open(file, T);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(LogCorruptError);
    const message = (error as Error).message;
    expect(message).toContain(file);
    expect(message).toContain(`line ${line}`);
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(tornFiles()).toEqual([]);
    expect(basename(file)).toBe("events.jsonl");
  }

  it("rejects a bad line in the middle", () => {
    expectCorrupt(envLine(1) + "garbage\n" + envLine(3), 2);
  });

  it("rejects a seq gap", () => {
    expectCorrupt(envLine(1) + envLine(3), 2);
  });

  it("rejects a duplicate seq", () => {
    expectCorrupt(envLine(1) + envLine(2) + envLine(2), 3);
  });

  it("rejects a first seq other than 1", () => {
    expectCorrupt(envLine(2), 1);
  });

  it("rejects a wrong thread", () => {
    expectCorrupt(envLine(1) + envLine(2, status(2), 99), 2);
  });

  it("rejects a gap on the last line even though it is otherwise valid", () => {
    expectCorrupt(envLine(1) + envLine(5), 2);
  });

  it("does not leak a file descriptor when open fails", () => {
    writeFileSync(file, envLine(2));
    const fdsBefore = readdirSync("/proc/self/fd").length;
    for (let i = 0; i < 20; i++) expect(() => EventLog.open(file, T)).toThrow(LogCorruptError);
    expect(readdirSync("/proc/self/fd").length).toBe(fdsBefore);
  });
});

describe("read and envelopes", () => {
  function filled(n: number): EventLog {
    const log = EventLog.open(file, T);
    for (let i = 1; i <= n; i++) log.append(status(i));
    return log;
  }
  const seqs = (rows: Record<string, unknown>[]): unknown[] => rows.map((r) => r["seq"]);

  it("reads after a seq", () => {
    const log = filled(5);
    expect(seqs(log.read(0))).toEqual([1, 2, 3, 4, 5]);
    expect(seqs(log.read(2))).toEqual([3, 4, 5]);
    expect(seqs(log.read(5))).toEqual([]);
    expect(seqs(log.read(50))).toEqual([]);
    log.close();
  });

  it("applies limit", () => {
    const log = filled(5);
    expect(seqs(log.read(1, 2))).toEqual([2, 3]);
    expect(seqs(log.read(0, 0))).toEqual([]);
    expect(seqs(log.read(3, 100))).toEqual([4, 5]);
    log.close();
  });

  it("applies beforeSeq as an exclusive upper bound", () => {
    const log = filled(5);
    expect(seqs(log.read(0, undefined, 4))).toEqual([1, 2, 3]);
    expect(seqs(log.read(1, undefined, 4))).toEqual([2, 3]);
    expect(seqs(log.read(1, 1, 4))).toEqual([2]);
    expect(seqs(log.read(3, undefined, 4))).toEqual([]);
    expect(seqs(log.read(0, undefined, 100))).toEqual([1, 2, 3, 4, 5]);
    log.close();
  });

  it("skips unknown events in envelopes", () => {
    writeFileSync(file, envLine(1) + envLine(2, { type: "novel" }) + envLine(3));
    const log = EventLog.open(file, T);
    expect(log.envelopes().map((e) => e.seq)).toEqual([1, 3]);
    expect(log.read(0)).toHaveLength(3);
    log.close();
  });
});

describe("SIGKILL crash", () => {
  it("leaves a log that opens, is gapless, and takes more appends", async () => {
    const script = `
      import { openSync, writeSync, fdatasyncSync } from "node:fs";
      const fd = openSync(process.env.LOG_FILE, "a");
      const pad = "x".repeat(8192);
      for (let seq = 1; seq <= 5000; seq++) {
        const line = JSON.stringify({ thread: 7, seq, at_ms: Date.now(), event: { type: "status", status: { state: "paused", reason: pad } } }) + "\\n";
        const buf = Buffer.from(line);
        let done = 0;
        while (done < buf.length) done += writeSync(fd, buf, done, buf.length - done);
        fdatasyncSync(fd);
        if (seq === 20) writeSync(1, "ready\\n");
      }
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, LOG_FILE: file },
      stdio: ["ignore", "pipe", "inherit"],
    });
    const exited = new Promise<string | null>((resolve) => child.on("exit", (_code, signal) => resolve(signal)));
    await new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("ready")) resolve();
      });
      child.on("error", reject);
      child.on("exit", () => reject(new Error("child exited before it was ready")));
    });
    child.kill("SIGKILL");
    expect(await exited).toBe("SIGKILL");

    const torn: number[] = [];
    const log = EventLog.open(file, T, { onTorn: (i) => torn.push(i.bytes) });
    expect(log.head).toBeGreaterThanOrEqual(20);
    const all = log.read(0);
    expect(all.map((r) => r["seq"])).toEqual(Array.from({ length: log.head }, (_, i) => i + 1));
    expect(log.envelopes()).toHaveLength(log.head);
    const head = log.head;
    expect(log.append(status(1)).seq).toBe(head + 1);
    log.close();
    expect(tornFiles().length).toBe(torn.length > 0 ? 1 : 0);
    const reopened = EventLog.open(file, T);
    expect(reopened.head).toBe(head + 1);
    reopened.close();
  });
});
