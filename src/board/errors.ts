/**
 * The board's refusal error, in a module of its own so `member.ts` (the board tools) can throw it
 * without importing `board.ts`, which imports `member.ts`.
 */
export type BoardErrorCode = "ENOTFOUND" | "EPERM" | "EINVALID" | "EBUSY" | "EFAILED";

/** A refused board operation. The message is written for the agent or human who asked. */
export class BoardError extends Error {
  constructor(
    readonly code: BoardErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "BoardError";
  }
}
