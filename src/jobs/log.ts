/**
 * A job's output file. Everything the command prints goes here first, and a result is read back
 * from here: so the file is what a waiter, a later reader and a restart all see.
 *
 * The file has a size limit. Output up to the limit is written as it comes. Past it, a note marks
 * the cut, the newest bytes are kept in memory, and the end of the output is added when the command
 * ends: the start and the end of a long output are what one reads.
 */
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, writeSync } from "node:fs";
import { dirname } from "node:path";

/** The most a job's log file may hold. */
export const LOG_LIMIT_BYTES = 8 * 1024 * 1024;
/** What is kept of the end of an output that passed the limit. */
export const LOG_TAIL_BYTES = 64 * 1024;
/** Room for the two notes of a cut log. */
const NOTE_ROOM = 256;
/** A job's end carries its last lines: at most this many, and at most END_BYTES. */
export const END_LINES = 20;
export const END_BYTES = 4096;

/** Drops a trailing partial UTF-8 sequence. */
export function trimIncompleteEnd(buf: Buffer): Buffer {
  for (let back = 1; back <= Math.min(3, buf.length); back++) {
    const byte = buf[buf.length - back];
    if (byte === undefined) break;
    if ((byte & 0xc0) === 0x80) continue; // continuation byte, keep looking for the lead
    const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return need > back ? buf.subarray(0, buf.length - back) : buf;
  }
  return buf;
}

/** Drops leading continuation bytes left by cutting in the middle of a character. */
export function trimIncompleteStart(buf: Buffer): Buffer {
  let i = 0;
  while (i < buf.length && i < 3 && ((buf[i] ?? 0) & 0xc0) === 0x80) i++;
  return buf.subarray(i);
}

export class JobLog {
  readonly path: string;
  readonly #limit: number;
  readonly #tailBytes: number;
  #fd: number | null;
  /** Bytes in the file. */
  #written = 0;
  /** Bytes the command has printed. */
  #total = 0;
  #cut = false;
  /** After the cut: the newest output, at least the last `#tailBytes` of it. */
  #tail: Buffer[] = [];
  #tailLen = 0;
  /** Bytes of our own notes in the file. */
  #notes = 0;

  /** Creates the file (0600, in a 0700 folder), replacing one of the same name. */
  constructor(path: string, limit: number = LOG_LIMIT_BYTES, tailBytes: number = LOG_TAIL_BYTES) {
    if (limit < tailBytes + NOTE_ROOM) throw new Error(`a log limit of ${limit} bytes leaves no room beside its ${tailBytes}-byte end`);
    this.path = path;
    this.#limit = limit;
    this.#tailBytes = tailBytes;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.#fd = openSync(path, "w", 0o600);
  }

  /** Bytes the command has printed, kept or not. */
  get bytes(): number {
    return this.#total;
  }

  /** True once the output passed the limit: the file no longer holds all of it. */
  get cut(): boolean {
    return this.#cut;
  }

  /** The limit this file is kept under. */
  get limit(): number {
    return this.#limit;
  }

  write(chunk: Buffer): void {
    if (this.#fd === null || chunk.length === 0) return;
    this.#total += chunk.length;
    if (!this.#cut) {
      const room = this.#limit - this.#tailBytes - NOTE_ROOM - this.#written;
      if (chunk.length <= room) {
        this.#put(chunk);
        return;
      }
      const head = trimIncompleteEnd(chunk.subarray(0, Math.max(0, room)));
      this.#put(head);
      this.#put(Buffer.from(`\n[log cut here: this file is limited to ${this.#limit} bytes; the end of the output follows when the command has ended]\n`), true);
      this.#cut = true;
      chunk = chunk.subarray(head.length);
      if (chunk.length === 0) return;
    }
    this.#tail.push(Buffer.from(chunk));
    this.#tailLen += chunk.length;
    for (let first = this.#tail[0]; first !== undefined && this.#tailLen - first.length >= this.#tailBytes; first = this.#tail[0]) {
      this.#tail.shift();
      this.#tailLen -= first.length;
    }
  }

  /** Ends the file: a cut log gets the end of the output. Safe to call twice. */
  close(): void {
    if (this.#fd === null) return;
    if (this.#cut) {
      const joined = Buffer.concat(this.#tail, this.#tailLen);
      const end = trimIncompleteStart(joined.subarray(Math.max(0, joined.length - this.#tailBytes)));
      // Our own notes are in the file and are not output: leave them out of the count.
      const leftOut = this.#total - (this.#written - this.#notes + end.length);
      this.#put(Buffer.from(`[${leftOut} bytes left out]\n`), true);
      this.#put(end);
      this.#tail = [];
      this.#tailLen = 0;
    }
    try {
      closeSync(this.#fd);
    } catch {
      // closed already
    }
    this.#fd = null;
  }

  #put(bytes: Buffer, note = false): void {
    if (this.#fd === null || bytes.length === 0) return;
    try {
      let at = 0;
      while (at < bytes.length) at += writeSync(this.#fd, bytes, at, bytes.length - at);
      this.#written += bytes.length;
      if (note) this.#notes += bytes.length;
    } catch {
      // A full disk or a removed folder: the command goes on, its output is lost from here.
    }
  }
}

function sizeOf(fd: number): number {
  return fstatSync(fd).size;
}

function readAt(fd: number, position: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const n = readSync(fd, buf, got, length - got, position + got);
    if (n === 0) break;
    got += n;
  }
  return buf.subarray(0, got);
}

export interface LogExcerpt {
  /** The output: whole, or its first and last halves with a marker between that names the file. */
  text: string;
  /** Bytes in the file. */
  bytes: number;
  /** Bytes of the file that are not in `text`. */
  leftOut: number;
}

/**
 * At most `budget` bytes of a log: all of it when it fits, else half from its start and half from
 * its end, with a line between that says how much is missing and where all of it is. A file that
 * cannot be read gives an empty text.
 */
export function readExcerpt(path: string, budget: number): LogExcerpt {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return { text: "", bytes: 0, leftOut: 0 };
  }
  try {
    const size = sizeOf(fd);
    if (size <= budget) return { text: readAt(fd, 0, size).toString("utf8"), bytes: size, leftOut: 0 };
    const marker = (n: number): string => `\n[... ${n} bytes left out; the whole output is in ${path} ...]\n`;
    const each = Math.max(0, Math.floor((budget - Buffer.byteLength(marker(size))) / 2));
    const head = trimIncompleteEnd(readAt(fd, 0, each));
    const tail = trimIncompleteStart(readAt(fd, size - each, each));
    const leftOut = size - head.length - tail.length;
    return { text: `${head.toString("utf8")}${marker(leftOut)}${tail.toString("utf8")}`, bytes: size, leftOut };
  } catch {
    return { text: "", bytes: 0, leftOut: 0 };
  } finally {
    closeSync(fd);
  }
}

/**
 * A job's log file as a text for a member may name it: the path while the file is there, else
 * null. A `job_ended` keeps the path it was written with, and the file can go after it: a board's
 * logs are removed when it is archived, and are not brought back by a restore.
 */
export function logIfThere(path: string | null): string | null {
  return path !== null && existsSync(path) ? path : null;
}

/** The last lines of a log: at most `lines`, and at most `bytes`. Empty when it cannot be read. */
export function lastLines(path: string, lines: number = END_LINES, bytes: number = END_BYTES): string {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return "";
  }
  try {
    const size = sizeOf(fd);
    const from = Math.max(0, size - bytes);
    let text = trimIncompleteStart(readAt(fd, from, size - from)).toString("utf8");
    // Cut inside a line: that first piece is not a line.
    if (from > 0) {
      const nl = text.indexOf("\n");
      if (nl >= 0 && nl < text.length - 1) text = text.slice(nl + 1);
    }
    const parts = text.split("\n");
    const ended = parts[parts.length - 1] === "";
    const body = ended ? parts.slice(0, -1) : parts;
    const kept = body.slice(Math.max(0, body.length - lines));
    return kept.join("\n") + (ended && kept.length > 0 ? "\n" : "");
  } catch {
    return "";
  } finally {
    closeSync(fd);
  }
}
