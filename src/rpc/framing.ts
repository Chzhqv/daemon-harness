// JSONL framing for the JSON-RPC transport: one frame per LF-terminated line.
// Splits on byte 0x0A only, so U+2028/U+2029 inside a JSON string are not separators.

export const MAX_FRAME = 16 * 1024 * 1024;

export class FrameError extends Error {}

const LF = 0x0a;
const CR = 0x0d;

type LineResult = { frame: string | null; error: FrameError | null };

export class LineDecoder {
  readonly #max: number;
  readonly #decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  /** Bytes of the line being read; never more than max + 1 (one slack byte for a CR). */
  #pending: Buffer = Buffer.alloc(0);
  #error: FrameError | null = null;

  constructor(maxFrame: number = MAX_FRAME) {
    this.#max = maxFrame;
  }

  push(chunk: Buffer): { frames: string[]; error: FrameError | null } {
    if (this.#error !== null) {
      return { frames: [], error: this.#error };
    }
    const frames: string[] = [];
    let start = 0;
    let nl = chunk.indexOf(LF, start);
    while (nl !== -1) {
      const appendError = this.#append(chunk.subarray(start, nl));
      if (appendError !== null) {
        return this.#die(frames, appendError);
      }
      const line = this.#takeLine();
      if (line.error !== null) {
        return this.#die(frames, line.error);
      }
      if (line.frame !== null) {
        frames.push(line.frame);
      }
      start = nl + 1;
      nl = chunk.indexOf(LF, start);
    }
    const tailError = this.#append(chunk.subarray(start));
    if (tailError !== null) {
      return this.#die(frames, tailError);
    }
    return { frames, error: null };
  }

  /** Call at EOF. A final line without LF still counts. */
  end(): { frames: string[]; error: FrameError | null } {
    if (this.#error !== null) {
      return { frames: [], error: this.#error };
    }
    if (this.#pending.length === 0) {
      return { frames: [], error: null };
    }
    const line = this.#takeLine();
    if (line.error !== null) {
      return this.#die([], line.error);
    }
    return { frames: line.frame === null ? [] : [line.frame], error: null };
  }

  #append(bytes: Buffer): FrameError | null {
    if (this.#pending.length + bytes.length > this.#max + 1) {
      return new FrameError(`frame exceeds ${this.#max} bytes`);
    }
    this.#pending = Buffer.concat([this.#pending, bytes]);
    return null;
  }

  /** Turns the pending bytes into a frame, clearing them; frame is null for an empty line. */
  #takeLine(): LineResult {
    let bytes = this.#pending;
    this.#pending = Buffer.alloc(0);
    if (bytes.length > 0 && bytes[bytes.length - 1] === CR) {
      bytes = bytes.subarray(0, -1);
    }
    if (bytes.length === 0) {
      return { frame: null, error: null };
    }
    if (bytes.length > this.#max) {
      return { frame: null, error: new FrameError(`frame exceeds ${this.#max} bytes`) };
    }
    try {
      return { frame: this.#decoder.decode(bytes), error: null };
    } catch {
      return { frame: null, error: new FrameError("frame is not valid UTF-8") };
    }
  }

  #die(frames: string[], error: FrameError): { frames: string[]; error: FrameError } {
    this.#error = error;
    this.#pending = Buffer.alloc(0);
    return { frames, error };
  }
}

/** Encodes one frame as its bytes plus a trailing LF. */
export function encodeFrame(frame: string): Buffer {
  if (frame.includes("\n")) {
    throw new FrameError("frame contains a newline");
  }
  const body = Buffer.from(frame, "utf8");
  if (body.length > MAX_FRAME) {
    throw new FrameError(`frame exceeds ${MAX_FRAME} bytes`);
  }
  return Buffer.concat([body, Buffer.from("\n", "utf8")]);
}
