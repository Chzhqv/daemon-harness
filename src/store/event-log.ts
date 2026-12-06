/**
 * The append-only event log of one thread (SPEC section 6, invariants L1 to L7).
 *
 * One file, one Envelope per line, LF terminated. The whole file is parsed once on open and kept in
 * memory (a known M1 limit); reads never touch the disk. Everything here is synchronous so that no other
 * code can run between "the bytes are on disk" and "subscribers are told".
 */
import {
  closeSync,
  existsSync,
  fdatasyncSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { parseStored, type Envelope, type Event } from "../proto/events.js";

/** The log file is corrupt in a way that is not a torn tail (L6). */
export class LogCorruptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LogCorruptError";
  }
}

/** A seam so tests can inject failures; defaults to node:fs. */
export interface EventLogIo {
  writeSync(fd: number, data: Buffer, offset: number, length: number): number;
  fdatasyncSync(fd: number): void;
  /** Used only to undo a failed append. Defaults to node:fs. */
  ftruncateSync?(fd: number, length: number): void;
}

export interface OpenOptions {
  io?: EventLogIo;
  now?: () => number;
  onTorn?: (info: { bytes: number; file: string }) => void;
}

const LF = 0x0a;

const defaultIo: EventLogIo = {
  writeSync: (fd, data, offset, length) => writeSync(fd, data, offset, length),
  fdatasyncSync: (fd) => fdatasyncSync(fd),
  ftruncateSync: (fd, length) => ftruncateSync(fd, length),
};

function fsyncDir(dir: string): void {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Writes a new file in full and fsyncs it. Fails if the file exists. */
function writeNewFileDurably(file: string, data: Buffer): void {
  const fd = openSync(file, "wx", 0o600);
  try {
    let done = 0;
    while (done < data.length) done += writeSync(fd, data, done, data.length - done);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The first free `<file>.torn-<ms>`; a clash within the same millisecond moves to the next one. */
function tornPath(file: string, ms: number): string {
  let candidate = ms;
  while (existsSync(`${file}.torn-${candidate}`)) candidate += 1;
  return `${file}.torn-${candidate}`;
}

export class EventLog {
  readonly thread: number;
  readonly file: string;

  #fd: number;
  readonly #io: EventLogIo;
  readonly #now: () => number;
  /** Raw stored objects; index i holds seq i + 1. */
  readonly #raws: Record<string, unknown>[];
  /** Validated envelopes in order; unknown events are not in here. */
  readonly #known: Envelope[];
  readonly #listeners = new Set<(envelope: Envelope) => void>();
  /** Byte length of the file up to and including the last good line. */
  #size: number;
  #broken: unknown = undefined;
  #closed = false;

  private constructor(
    file: string,
    thread: number,
    fd: number,
    io: EventLogIo,
    now: () => number,
    raws: Record<string, unknown>[],
    known: Envelope[],
    size: number,
  ) {
    this.file = file;
    this.thread = thread;
    this.#fd = fd;
    this.#io = io;
    this.#now = now;
    this.#raws = raws;
    this.#known = known;
    this.#size = size;
  }

  /** Opens (and creates, if missing) the log, validates it and repairs a torn tail. */
  static open(file: string, thread: number, options: OpenOptions = {}): EventLog {
    const io = options.io ?? defaultIo;
    const now = options.now ?? Date.now;
    const existed = existsSync(file);
    const fd = openSync(file, "a+", 0o600);
    try {
      if (!existed) fsyncDir(dirname(file));
      const buf = readFileSync(file);

      // Split into complete lines; a final segment without LF is torn.
      const lines: { start: number; end: number }[] = [];
      let tornStart: number | null = null;
      let pos = 0;
      while (pos < buf.length) {
        const nl = buf.indexOf(LF, pos);
        if (nl < 0) {
          tornStart = pos;
          break;
        }
        lines.push({ start: pos, end: nl });
        pos = nl + 1;
      }
      // The last complete line is torn too when it is not a JSON object with a numeric seq.
      if (tornStart === null && lines.length > 0) {
        const last = lines[lines.length - 1]!;
        if (parseStored(buf.toString("utf8", last.start, last.end)) === null) {
          tornStart = last.start;
          lines.pop();
        }
      }

      // Validate everything before touching the file, so a corrupt file stays byte-identical.
      const raws: Record<string, unknown>[] = [];
      const known: Envelope[] = [];
      lines.forEach((line, index) => {
        const lineNo = index + 1;
        const stored = parseStored(buf.toString("utf8", line.start, line.end));
        if (stored === null) {
          throw new LogCorruptError(`${file}: line ${lineNo} is not a JSON object with a numeric seq`);
        }
        if (stored.seq !== lineNo) {
          throw new LogCorruptError(`${file}: line ${lineNo} has seq ${stored.seq}, expected ${lineNo}`);
        }
        if (stored.raw["thread"] !== thread) {
          throw new LogCorruptError(
            `${file}: line ${lineNo} belongs to thread ${JSON.stringify(stored.raw["thread"])}, expected ${thread}`,
          );
        }
        raws.push(stored.raw);
        if (stored.envelope !== null) known.push(stored.envelope);
      });

      let size = buf.length;
      if (tornStart !== null) {
        const torn = buf.subarray(tornStart);
        writeNewFileDurably(tornPath(file, now()), torn);
        ftruncateSync(fd, tornStart);
        fsyncSync(fd);
        fsyncDir(dirname(file));
        size = tornStart;
        options.onTorn?.({ bytes: torn.length, file });
      }
      return new EventLog(file, thread, fd, io, now, raws, known, size);
    } catch (err) {
      closeSync(fd);
      throw err;
    }
  }

  /** Highest seq, 0 when empty. */
  get head(): number {
    return this.#raws.length;
  }

  /**
   * Writes the event as the next line, fdatasyncs it, and only then updates state and notifies listeners.
   * On a failed write or sync the file is cut back to the last good length and the error is rethrown.
   */
  append(event: Event): Envelope {
    if (this.#closed) throw new Error(`${this.file}: log is closed`);
    if (this.#broken !== undefined) {
      throw new Error(`${this.file}: log is broken after a failed append that could not be undone`, {
        cause: this.#broken,
      });
    }
    const envelope: Envelope = { thread: this.thread, seq: this.head + 1, at_ms: this.#now(), event };
    const data = Buffer.from(`${JSON.stringify(envelope)}\n`, "utf8");
    const raw = JSON.parse(data.toString("utf8", 0, data.length - 1)) as Record<string, unknown>;

    try {
      let done = 0;
      while (done < data.length) {
        const n = this.#io.writeSync(this.#fd, data, done, data.length - done);
        if (!(n > 0)) throw new Error(`${this.file}: write made no progress`);
        done += n;
      }
      this.#io.fdatasyncSync(this.#fd);
    } catch (err) {
      try {
        (this.#io.ftruncateSync ?? defaultIo.ftruncateSync!)(this.#fd, this.#size);
        fsyncSync(this.#fd);
      } catch (undoErr) {
        this.#broken = undoErr;
      }
      throw err;
    }

    this.#size += data.length;
    this.#raws.push(raw);
    this.#known.push(envelope);
    for (const listener of Array.from(this.#listeners)) {
      try {
        listener(envelope);
      } catch {
        // The event is durable; a bad listener must not undo that or starve the others.
      }
    }
    return envelope;
  }

  /** Raw stored objects with `afterSeq < seq < beforeSeq`, ascending, at most `limit`. */
  read(afterSeq: number, limit?: number, beforeSeq?: number): Record<string, unknown>[] {
    const from = Math.max(0, Math.floor(afterSeq));
    const to = beforeSeq === undefined ? this.#raws.length : Math.min(this.#raws.length, Math.floor(beforeSeq) - 1);
    if (to <= from) return [];
    const end = limit === undefined ? to : Math.min(to, from + Math.max(0, Math.floor(limit)));
    return this.#raws.slice(from, end);
  }

  /** Every known event in order; events of a type this build does not know are skipped. */
  envelopes(): Envelope[] {
    return this.#known.slice();
  }

  /** Calls `listener` after each durable append. Returns an unsubscribe. */
  onAppend(listener: (envelope: Envelope) => void): () => void {
    // Wrapped so that subscribing the same function twice gives two independent subscriptions.
    const entry = (envelope: Envelope): void => listener(envelope);
    this.#listeners.add(entry);
    return () => {
      this.#listeners.delete(entry);
    };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#listeners.clear();
    closeSync(this.#fd);
  }
}
