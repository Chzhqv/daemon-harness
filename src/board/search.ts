/**
 * The text side of `board.search`: how a query becomes the pattern SQLite is given, and the one-line
 * cut of a post's body around the first match. Pure: the SQL is in `BoardStore.searchPosts`.
 *
 * A query is literal text. Each of its characters matches itself, its lower case and its upper case.
 */

/** A snippet's length, its `…` marks included. */
export const SNIPPET_MAX = 160;

/** The forms a character is matched in: itself, and its lower and upper case where that is one character too. */
function forms(ch: string): string[] {
  return [...new Set([ch, ch.toLowerCase(), ch.toUpperCase()])].filter((f) => [...f].length === 1);
}

/**
 * The pattern for `body LIKE ? ESCAPE '\'` or `body GLOB ?`, bound as a parameter, never put into
 * the SQL text. SQLite's LIKE ignores the case of ASCII letters only, and it is the fast one, so it
 * is used unless the query has another letter with two cases. Then GLOB is, with a class per letter.
 * SQLite refuses a pattern of more than 50,000 bytes; the RPC's limit on the query keeps it far below.
 */
export function searchPattern(text: string): { op: "LIKE" | "GLOB"; pattern: string } {
  const chars = [...text];
  if (chars.every((ch) => ch.codePointAt(0)! < 0x80 || forms(ch).length === 1)) {
    return { op: "LIKE", pattern: `%${text.replace(/[\\%_]/g, "\\$&")}%` };
  }
  // GLOB has no escape character: `*`, `?` and `[` are literal inside a class of their own.
  const glob = chars.map((ch) => {
    const f = forms(ch);
    return f.length > 1 ? `[${f.join("")}]` : "*?[".includes(ch) ? `[${ch}]` : ch;
  });
  return { op: "GLOB", pattern: `*${glob.join("")}*` };
}

/** The same match as `searchPattern`'s, for finding where in a body it is. */
function matcher(text: string): RegExp {
  const source = [...text].map((ch) => {
    const f = forms(ch);
    return f.length > 1 ? `[${f.join("")}]` : ch.replace(/[\\^$.*+?()[\]{}|]/, "\\$&");
  });
  return new RegExp(source.join(""), "u");
}

/**
 * `body` as one line of at most `max` characters around the first match of `text`: whitespace
 * flattened, the match in the middle, and `…` at each end that is cut.
 */
export function snippet(body: string, text: string, max = SNIPPET_MAX): string {
  const found = matcher(text).exec(body);
  // No match: only for a text SQLite read differently, such as half a surrogate pair. The cut is then of the body's start.
  const at = found?.index ?? 0;
  const flat = (s: string): string => s.replace(/\s+/g, " ");
  const tail = flat(body.slice(at)).trimEnd();
  // A run of whitespace the match starts in is one space, and it is the match's.
  const head = tail.startsWith(" ") ? flat(body.slice(0, at)).trim() : flat(body.slice(0, at)).trimStart();
  const line = (head + tail).trim();
  if (line.length <= max) return line;
  // A match longer than the line is shown from its start, after the `…` mark.
  const matched = Math.min(flat(found?.[0] ?? "").length, max - 2);
  const from = Math.max(0, Math.min(Math.round(head.length + matched / 2 - max / 2), line.length - max));
  const to = from + max;
  const left = from > 0 ? "…" : "";
  const right = to < line.length ? "…" : "";
  // A character of two code units (an emoji) is never cut in half: the cut moves inward by one.
  const pairAt = (i: number): boolean => i > 0 && i < line.length && /[\ud800-\udbff]/.test(line[i - 1]!) && /[\udc00-\udfff]/.test(line[i]!);
  const start = from + left.length;
  const end = to - right.length;
  return left + line.slice(pairAt(start) ? start + 1 : start, pairAt(end) ? end - 1 : end) + right;
}
