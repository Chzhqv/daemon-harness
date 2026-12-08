import { describe, expect, it, vi } from "vitest";
import { FrameError, LineDecoder, MAX_FRAME, encodeFrame } from "./framing.js";

/** Feeds every chunk in order and collects all frames plus the first error. */
function feed(decoder: LineDecoder, chunks: Buffer[]): { frames: string[]; error: FrameError | null } {
  const frames: string[] = [];
  for (const chunk of chunks) {
    const result = decoder.push(chunk);
    frames.push(...result.frames);
    if (result.error !== null) {
      return { frames, error: result.error };
    }
  }
  const tail = decoder.end();
  frames.push(...tail.frames);
  return { frames, error: tail.error };
}

const bytes = (s: string): Buffer => Buffer.from(s, "utf8");

describe("LineDecoder", () => {
  it("splits on LF, strips CR, skips empty lines", () => {
    const d = new LineDecoder(1024);
    expect(feed(d, [bytes('{"a":1}\r\n\n\r\n{"b":2}\n')])).toEqual({
      frames: ['{"a":1}', '{"b":2}'],
      error: null,
    });
  });

  it("treats an unterminated last line as a frame", () => {
    const d = new LineDecoder(1024);
    expect(d.push(bytes("one\ntwo"))).toEqual({ frames: ["one"], error: null });
    expect(d.end()).toEqual({ frames: ["two"], error: null });
  });

  it("does not split on U+2028 or U+2029 inside a string", () => {
    const text = '{"s":"a b c"}';
    const d = new LineDecoder(1024);
    expect(feed(d, [bytes(`${text}\n`)])).toEqual({ frames: [text], error: null });
  });

  it("reports a frame over the limit as FrameError, and accepts exactly the limit", () => {
    const over = new LineDecoder(5);
    const r = over.push(bytes("0123456789\n"));
    expect(r.frames).toEqual([]);
    expect(r.error).toBeInstanceOf(FrameError);

    const exact = new LineDecoder(5);
    expect(exact.push(bytes("01234\n"))).toEqual({ frames: ["01234"], error: null });
  });

  it("counts the frame without its CR against the limit", () => {
    expect(new LineDecoder(5).push(bytes("01234\r\n"))).toEqual({ frames: ["01234"], error: null });
    expect(new LineDecoder(5).push(bytes("012345\r\n")).error).toBeInstanceOf(FrameError);
    expect(new LineDecoder(5).push(bytes("0123456\n")).error).toBeInstanceOf(FrameError);
  });

  it("reports invalid UTF-8 as FrameError after the frames before it", () => {
    const d = new LineDecoder(1024);
    const r = d.push(Buffer.concat([bytes("ok\n"), Buffer.from([0xff, 0xfe]), bytes("\n")]));
    expect(r.frames).toEqual(["ok"]);
    expect(r.error).toBeInstanceOf(FrameError);
  });

  it("preserves a leading BOM in the frame bytes", () => {
    const d = new LineDecoder(1024);
    expect(feed(d, [bytes("﻿x\n")])).toEqual({ frames: ["﻿x"], error: null });
  });

  it("gives no frames at EOF when nothing was read", () => {
    const d = new LineDecoder(1024);
    expect(d.end()).toEqual({ frames: [], error: null });
  });

  it("assembles frames split across pushes", () => {
    const d = new LineDecoder(1024);
    expect(d.push(bytes("hello wor"))).toEqual({ frames: [], error: null });
    expect(d.push(bytes("ld\nnext\n"))).toEqual({ frames: ["hello world", "next"], error: null });
    expect(d.end()).toEqual({ frames: [], error: null });
  });

  it("assembles a partial line across pushes", () => {
    const d = new LineDecoder(1024);
    expect(d.push(bytes("par"))).toEqual({ frames: [], error: null });
    expect(d.push(bytes("tial\n"))).toEqual({ frames: ["partial"], error: null });
  });

  it("reassembles a multi-byte character split across chunks", () => {
    // "é" is C3 A9; "😀" is F0 9F 98 80. Feed one byte at a time.
    const text = "é😀\n";
    const chunks = [...bytes(text)].map((b) => Buffer.from([b]));
    const d = new LineDecoder(1024);
    expect(feed(d, chunks)).toEqual({ frames: ["é😀"], error: null });
  });

  it("keeps an endless line bounded and errors once it exceeds max + 1", () => {
    const max = 8;
    const d = new LineDecoder(max);
    const chunk = bytes("xxx");
    let fed = 0;
    let error: FrameError | null = null;
    while (error === null && fed < 1024 * 1024) {
      const r = d.push(chunk);
      expect(r.frames).toEqual([]);
      error = r.error;
      fed += chunk.length;
    }
    expect(error).toBeInstanceOf(FrameError);
    // The 4th push would take pending to 12 bytes, above max + 1 = 9.
    expect(fed).toBeLessThanOrEqual(max + 1 + chunk.length);
  });

  it("joins a line's chunks once, when the line ends, however many chunks it came in", () => {
    const line = "x".repeat(1024 * 1024);
    const all = bytes(`${line}\n`);
    const d = new LineDecoder();
    const concat = vi.spyOn(Buffer, "concat");
    try {
      const frames: string[] = [];
      for (let at = 0; at < all.length; at += 1024) frames.push(...d.push(all.subarray(at, at + 1024)).frames);
      expect(frames.length).toBe(1);
      expect(frames[0] === line).toBe(true);
      // 1,025 chunks, one join: before, every chunk joined (and so copied) the whole line so far.
      expect(concat).toHaveBeenCalledTimes(1);
    } finally {
      concat.mockRestore();
    }
  });

  it("applies the limit before it holds more than the limit, whatever the chunk size", () => {
    const max = 100;
    for (const size of [1, 7, 30, 101, 5000]) {
      const d = new LineDecoder(max);
      const chunk = Buffer.alloc(size, 0x61);
      let error: FrameError | null = null;
      let pushes = 0;
      while (error === null) {
        expect(d.buffered).toBeLessThanOrEqual(max + 1);
        error = d.push(chunk).error;
        pushes += 1;
        if (pushes > 1000) throw new Error("no error for an endless line");
      }
      expect(error).toBeInstanceOf(FrameError);
      // The push that would pass the limit is refused whole, and what was held is let go.
      expect(pushes).toBe(Math.floor((max + 1) / size) + 1);
      expect(d.buffered).toBe(0);
    }
  });

  it("does not keep the caller's chunk: a chunk reused after push does not change the frame", () => {
    const d = new LineDecoder();
    const chunk = bytes("abc");
    expect(d.push(chunk).frames).toEqual([]);
    chunk.fill(0x7a);
    expect(d.push(bytes("d\n")).frames).toEqual(["abcd"]);
  });

  it("keeps frames before an error and drops nothing from them", () => {
    const d = new LineDecoder(5);
    const r = d.push(bytes("a\nbb\n0123456789\nlater\n"));
    expect(r.frames).toEqual(["a", "bb"]);
    expect(r.error).toBeInstanceOf(FrameError);
  });

  it("stays dead after an error and returns the same error", () => {
    const d = new LineDecoder(5);
    const first = d.push(bytes("0123456\n"));
    expect(first.error).toBeInstanceOf(FrameError);
    const error = first.error;

    expect(d.push(bytes("ok\n"))).toEqual({ frames: [], error });
    expect(d.push(bytes("ok\n")).error).toBe(error);
    expect(d.end()).toEqual({ frames: [], error });
  });

  it("handles CR and LF arriving in separate chunks", () => {
    const d = new LineDecoder(1024);
    expect(d.push(bytes("abc\r"))).toEqual({ frames: [], error: null });
    expect(d.push(bytes("\n"))).toEqual({ frames: ["abc"], error: null });

    const e = new LineDecoder(1024);
    expect(e.push(bytes("\r"))).toEqual({ frames: [], error: null });
    expect(e.push(bytes("\n"))).toEqual({ frames: [], error: null });
  });

  it("counts the CR against the limit only until it is stripped, across chunks", () => {
    const d = new LineDecoder(5);
    expect(d.push(bytes("01234\r"))).toEqual({ frames: [], error: null });
    expect(d.push(bytes("\n"))).toEqual({ frames: ["01234"], error: null });
  });
});

describe("encodeFrame", () => {
  it("appends a single LF", () => {
    expect(encodeFrame('{"x":1}')).toEqual(bytes('{"x":1}\n'));
  });

  it("rejects an embedded newline", () => {
    expect(() => encodeFrame("a\nb")).toThrow(FrameError);
  });

  it("rejects a frame over MAX_FRAME bytes", () => {
    expect(() => encodeFrame("a".repeat(MAX_FRAME + 1))).toThrow(FrameError);
  });
});
