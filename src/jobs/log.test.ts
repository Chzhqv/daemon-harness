import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { END_BYTES, JobLog, lastLines, LOG_LIMIT_BYTES, LOG_TAIL_BYTES, readExcerpt } from "./log.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "joblog-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("a job's log file", () => {
  it("is private, and holds exactly what was written while it is under the limit", () => {
    const log = new JobLog(join(dir, "b1", "j1.log"));
    log.write(Buffer.from("one\n"));
    log.write(Buffer.from("two\n"));
    expect(readFileSync(log.path, "utf8")).toBe("one\ntwo\n"); // on disk at once, not at close
    log.close();
    log.close();
    expect(readFileSync(log.path, "utf8")).toBe("one\ntwo\n");
    expect(statSync(log.path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "b1")).mode & 0o777).toBe(0o700);
    expect({ bytes: log.bytes, cut: log.cut }).toEqual({ bytes: 8, cut: false });
  });

  it("cannot grow past its limit: it is checked after every write, and holds the start, a note at the cut, and the end", () => {
    const limit = 4096;
    const tail = 512;
    const log = new JobLog(join(dir, "j2.log"), limit, tail);
    let printed = "";
    for (let i = 0; i < 2000; i++) {
      const line = `line ${String(i).padStart(5, "0")} ${"x".repeat(i % 37)}\n`;
      printed += line;
      log.write(Buffer.from(line));
      expect(statSync(log.path).size).toBeLessThanOrEqual(limit);
    }
    expect(log.cut).toBe(true);
    expect(log.bytes).toBe(printed.length);
    log.close();
    const text = readFileSync(log.path, "utf8");
    expect(text.length).toBeLessThanOrEqual(limit);
    expect(text.length).toBeGreaterThan(limit - 300); // the limit is used, not wasted

    const cutNote = `\n[log cut here: this file is limited to ${limit} bytes; the end of the output follows when the command has ended]\n`;
    const at = text.indexOf(cutNote);
    expect(at).toBeGreaterThan(0);
    const head = text.slice(0, at);
    const m = /^\[(\d+) bytes left out\]\n/.exec(text.slice(at + cutNote.length));
    expect(m).not.toBeNull();
    const end = text.slice(at + cutNote.length + (m as RegExpExecArray)[0].length);
    expect(printed.startsWith(head)).toBe(true);
    expect(printed.endsWith(end)).toBe(true);
    expect(end.length).toBe(tail);
    expect(end.endsWith("line 01999 x\n")).toBe(true);
    // Every byte is accounted for: kept at the start, kept at the end, or counted as left out.
    expect(head.length + Number((m as RegExpExecArray)[1]) + end.length).toBe(printed.length);
  });

  it("holds the default limit for one huge write and for many small ones", () => {
    const one = new JobLog(join(dir, "j3.log"));
    one.write(Buffer.alloc(3 * LOG_LIMIT_BYTES, 0x61));
    expect(statSync(one.path).size).toBeLessThanOrEqual(LOG_LIMIT_BYTES);
    one.close();
    expect(statSync(one.path).size).toBeLessThanOrEqual(LOG_LIMIT_BYTES);
    expect(statSync(one.path).size).toBeGreaterThan(LOG_LIMIT_BYTES - 1024);
    expect(one.bytes).toBe(3 * LOG_LIMIT_BYTES);

    const many = new JobLog(join(dir, "j4.log"));
    const chunk = Buffer.alloc(64 * 1024, 0x62);
    for (let i = 0; i < 300; i++) many.write(chunk); // 18.75 MiB
    many.close();
    const size = statSync(many.path).size;
    expect(size).toBeLessThanOrEqual(LOG_LIMIT_BYTES);
    expect(readFileSync(many.path).subarray(size - LOG_TAIL_BYTES).every((b) => b === 0x62)).toBe(true);
  });

  it("does not cut a character in two at the limit", () => {
    const log = new JobLog(join(dir, "j5.log"), 1024, 128);
    log.write(Buffer.from("é".repeat(2000))); // two bytes each
    log.close();
    const text = readFileSync(log.path, "utf8");
    expect(text.includes("�")).toBe(false);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1024);
  });

  it("refuses a limit that leaves no room beside the kept end", () => {
    expect(() => new JobLog(join(dir, "j6.log"), 100, 64)).toThrow(/leaves no room/);
  });
});

describe("reading a log back", () => {
  it("gives the whole of a short log, and half its start and half its end of a long one, naming the file", () => {
    const short = new JobLog(join(dir, "s.log"));
    short.write(Buffer.from("hello\n"));
    short.close();
    expect(readExcerpt(short.path, 40_000)).toEqual({ text: "hello\n", bytes: 6, leftOut: 0 });

    const long = new JobLog(join(dir, "l.log"));
    const body = Array.from({ length: 20_000 }, (_, i) => `row ${i}\n`).join("");
    long.write(Buffer.from(body));
    long.close();
    const e = readExcerpt(long.path, 40_000);
    expect(Buffer.byteLength(e.text)).toBeLessThanOrEqual(40_000);
    expect(Buffer.byteLength(e.text)).toBeGreaterThan(39_900);
    const marker = `\n[... ${e.leftOut} bytes left out; the whole output is in ${long.path} ...]\n`;
    const at = e.text.indexOf(marker);
    expect(at).toBeGreaterThan(0);
    const head = e.text.slice(0, at);
    const tail = e.text.slice(at + marker.length);
    expect(body.startsWith(head)).toBe(true);
    expect(body.endsWith(tail)).toBe(true);
    expect(Math.abs(head.length - tail.length)).toBeLessThanOrEqual(1); // half and half
    expect(head.length + e.leftOut + tail.length).toBe(body.length);
    expect(e.bytes).toBe(body.length);
  });

  it("gives nothing for a file that is not there", () => {
    expect(readExcerpt(join(dir, "none.log"), 100)).toEqual({ text: "", bytes: 0, leftOut: 0 });
    expect(lastLines(join(dir, "none.log"))).toBe("");
  });

  it("gives the last 20 lines, and at most about 4 KiB of them", () => {
    const log = new JobLog(join(dir, "t.log"));
    log.write(Buffer.from(Array.from({ length: 50 }, (_, i) => `l${i}\n`).join("")));
    log.close();
    expect(lastLines(log.path)).toBe(Array.from({ length: 20 }, (_, i) => `l${i + 30}\n`).join(""));

    const wide = new JobLog(join(dir, "w.log"));
    wide.write(Buffer.from(Array.from({ length: 50 }, (_, i) => `${i} ${"y".repeat(500)}\n`).join("")));
    wide.close();
    const t = lastLines(wide.path);
    expect(Buffer.byteLength(t)).toBeLessThanOrEqual(END_BYTES);
    expect(t.endsWith(`49 ${"y".repeat(500)}\n`)).toBe(true);
    expect(t.split("\n")[0]).toMatch(/^\d+ y+$/); // whole lines only: the cut piece is dropped

    const open = new JobLog(join(dir, "o.log"));
    open.write(Buffer.from("a\nb")); // no newline at the end
    open.close();
    expect(lastLines(open.path)).toBe("a\nb");
    const one = new JobLog(join(dir, "1.log"));
    one.write(Buffer.from("z".repeat(10_000))); // one line longer than the bytes kept
    one.close();
    expect(lastLines(one.path)).toBe("z".repeat(END_BYTES));
  });
});
