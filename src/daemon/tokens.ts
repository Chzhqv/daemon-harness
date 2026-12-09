/**
 * Tokens for the network door (HTTP and WebSocket) and the member API's socket. The daemon's own
 * socket needs none: only its owner can open it (mode 0600).
 *
 * - The **owner token** lives in `<stateDir>/token` (mode 0600), made at the first start and kept.
 *   It can do everything the socket can. Whoever can read that file is the owner anyway. The
 *   human's own Claude Code session calls the member API with it (session.ts).
 * - A **member token** is minted for one run of one member and forgotten when the run ends. It is
 *   kept only in memory, so a restart revokes them all. It can call only `member.tool`, as that
 *   member on its board: the same board tools the member has inside the daemon.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BoardId } from "../proto/board.js";

export const OWNER_TOKEN_FILE = "token";

export interface MemberGrant {
  board: BoardId;
  handle: string;
  /** Aborted when the token is revoked: a tool call still running through it stops. */
  signal: AbortSignal;
}

function newToken(prefix: string): string {
  return `${prefix}_${randomBytes(32).toString("base64url")}`;
}

/** The same string, compared in time that does not depend on where they differ. */
export function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Reads the owner token, making it first if there is none. */
export function ownerToken(stateDir: string): string {
  const path = join(stateDir, OWNER_TOKEN_FILE);
  try {
    const existing = readFileSync(path, "utf8").trim();
    if (existing !== "") return existing;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const token = newToken("dho");
  try {
    writeFileSync(path, `${token}\n`, { mode: 0o600, flag: "wx" });
    return token;
  } catch (err) {
    // Another start made it first: use theirs.
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return readFileSync(path, "utf8").trim();
    throw err;
  }
}

export class MemberTokens {
  readonly #grants = new Map<string, MemberGrant & { controller: AbortController }>();

  /** A token for one run; call the returned function when the run ends. */
  mint(board: BoardId, handle: string): { token: string; revoke: () => void } {
    const token = newToken("dhm");
    const controller = new AbortController();
    this.#grants.set(token, { board, handle, signal: controller.signal, controller });
    return {
      token,
      revoke: () => {
        const grant = this.#grants.get(token);
        if (grant === undefined) return;
        this.#grants.delete(token);
        grant.controller.abort();
      },
    };
  }

  lookup(token: string): MemberGrant | null {
    // Map lookup by the token itself: the key is a hash, not compared byte by byte.
    const grant = this.#grants.get(token);
    return grant === undefined ? null : { board: grant.board, handle: grant.handle, signal: grant.signal };
  }

  get size(): number {
    return this.#grants.size;
  }
}
