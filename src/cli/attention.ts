/**
 * `daemon attention`: what waits for the human over every board, and `daemon attention clear`, which
 * records that they have seen it. Each returns its exit code and prints only through `Output`. Exit
 * codes: 0 fine, 1 refused, 2 usage or the daemon cannot be reached.
 */
import type { StatePaths } from "../paths.js";
import { SYSTEM, formatBoardId, type AttentionItem, type BoardId } from "../proto/board.js";
import { withDaemon, type Output } from "./commands.js";

const TEXT_CHARS = 200;

function oneLine(text: string, max = TEXT_CHARS): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** How long ago, in the largest unit that fits: `just now`, `5 min ago`, `3 h ago`, `2 d ago`. */
export function ago(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  return h < 48 ? `${h} h ago` : `${Math.floor(h / 24)} d ago`;
}

/** A time of day, with the date when it is not today's. */
function clock(ms: number, now: number): string {
  const d = new Date(ms);
  const two = (n: number): string => String(n).padStart(2, "0");
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  return d.toDateString() === new Date(now).toDateString() ? time : `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${time}`;
}

const boardName = (i: AttentionItem): string => (i.title === null || i.title === "" ? formatBoardId(i.board) : `${formatBoardId(i.board)} ${oneLine(i.title, 40)}`);

/** The head line of one item: which board, who, where and since when. */
export function itemLine(i: AttentionItem, now: number): string {
  const since = ago(Math.max(0, now - i.at_ms));
  if (i.kind === "hold") {
    const next = i.resumes_ms === null ? "a post that wakes it starts it again" : `goes on by itself at ${clock(i.resumes_ms, now)}`;
    return `${boardName(i)} · @${i.from} is on hold at a usage limit · ${since} · ${next}`;
  }
  return `${boardName(i)} · @${i.from} in #${i.thread ?? "?"} · #${i.seq} · ${since}`;
}

/**
 * The command that answers a post; none for a post of the daemon, which nobody reads an answer to.
 * Outside #main it wakes the member that asked, unless that member has been retired since: a post
 * that wakes a retired member is refused, so the answer then wakes whom the thread wakes anyway.
 */
function answer(i: AttentionItem): string | null {
  if (i.kind !== "post" || i.from === SYSTEM) return null;
  const where = i.thread === null || i.thread === "main" ? "" : ` --thread ${i.thread}${i.from_retired ? "" : ` --wake ${i.from}`}`;
  return `daemon post ${formatBoardId(i.board)}${where} -- "<your answer>"`;
}

/** The list as text: a count, then each item with the start of its text and how to answer it. */
export function renderAttention(items: readonly AttentionItem[], now = Date.now()): string[] {
  if (items.length === 0) return ["nothing waits for you"];
  const out = [items.length === 1 ? "1 thing waits for you" : `${items.length} things wait for you, the oldest first`];
  for (const i of items) {
    out.push("", itemLine(i, now));
    const text = oneLine(i.text);
    if (text !== "") out.push(`  ${text}`);
    const how = answer(i);
    if (how !== null) out.push(`  answer: ${how}`);
  }
  // Only a post can be marked seen: a hold is listed until it ends.
  if (items.some((i) => i.kind === "post")) out.push("", "seen the posts? daemon attention clear [<board>]");
  return out;
}

/** `daemon attention`: the list. */
export async function attentionList(paths: StatePaths, opts: { json: boolean }, output: Output): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    const { items } = await client.call("board.attention", {});
    if (opts.json) output.out(JSON.stringify(items));
    else for (const line of renderAttention(items)) output.out(line);
    return 0;
  });
}

/**
 * `daemon attention clear [<board>]`: records that the human has seen the posts that wait now, on
 * one board or on all. Each board is marked through the last post listed here, so a post that comes
 * in meanwhile stays; what was cleared is printed, so no post leaves unseen. A member on hold is not
 * cleared: it is printed as still on hold, and leaves the list when its hold ends.
 */
export async function attentionClear(paths: StatePaths, opts: { board?: BoardId }, output: Output): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    const { items } = await client.call("board.attention", {});
    const mine = opts.board === undefined ? items : items.filter((i) => i.board === opts.board);
    if (mine.length === 0) {
      // A board that is not there is said so, as every other command says it: the list alone
      // cannot tell it from a board with nothing waiting.
      if (opts.board !== undefined) await client.call("board.get", { board: opts.board, posts: 0 });
      output.out(opts.board === undefined ? "nothing waits for you" : `${formatBoardId(opts.board)}: nothing waits for you`);
      return 0;
    }
    const now = Date.now();
    const through = new Map<BoardId, number>();
    for (const i of mine) if (i.kind === "post") through.set(i.board, Math.max(through.get(i.board) ?? 0, i.seq));
    for (const [board, seq] of through) {
      await client.call("board.seen", { board, through: seq });
      for (const i of mine) if (i.kind === "post" && i.board === board) output.out(`seen: ${itemLine(i, now)}`);
    }
    for (const i of mine) if (i.kind === "hold") output.out(`still on hold: ${itemLine(i, now)}`);
    return 0;
  });
}
