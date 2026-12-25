/**
 * `daemon board export`: a board as one Markdown document, for a person to read, attach or keep.
 *
 * `renderBoardExport` is pure. The board's events and its ledger go in and a string comes out: it
 * makes no call and reads no clock. The command (`boardExport` in `board.ts`) fetches and writes.
 *
 * Text from the log must not change the document around it. One way is used for a post's body: it
 * goes in verbatim, inside a code fence that is longer than any run of backticks in it (`fenced`).
 * Nothing inside a fence is read as Markdown, and only a line of at least as many backticks closes
 * it, so a heading line or an unclosed fence in a body ends with its own post. The other text is one
 * line each: a title is escaped (`plain`), and a path, a model and a command are code spans
 * (`code`). Handles and slugs are written as they are, since the board takes only `[a-z0-9_-]`.
 *
 * Left out because it can hold a secret: a job's output (`job_ended.tail` is whatever the command
 * printed, and a command can print its environment) and the path of its log. No event holds a
 * member token or anything of the daemon's config.
 */
import { BoardFold } from "../board/fold.js";
import { renderPost } from "../board/member.js";
import { formatBoardId, formatJobId, type BoardEnvelope, type BoardLedger, type JobEndedEvent, type PostView } from "../proto/board.js";

/** What the document is made from: every event of the board, in order, and its ledger (`board.cost`). */
export interface BoardExport {
  events: readonly BoardEnvelope[];
  ledger: BoardLedger;
}

/** The most characters of a job's command that the jobs table shows. */
const COMMAND_CHARS = 100;

// The numbers are written as `daemon board cost` writes them.
const thousands = (n: number): string => n.toLocaleString("en-US");
const dollars = (micros: number): string => `$${(micros / 1_000_000).toFixed(4)}`;
const seconds = (ms: number | null): string => (ms === null ? "-" : `${(ms / 1000).toFixed(1)}s`);

/** A time as the document says it: local, "2026-12-25 10:03". */
function localTime(ms: number): string {
  const d = new Date(ms);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** The longest run of backticks in `text`. */
function longestTicks(text: string): number {
  let longest = 0;
  for (const run of text.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
  return longest;
}

/** `text` verbatim in a code fence that nothing in it can close: one backtick longer than its longest run, and at least three. */
function fenced(text: string): string {
  const fence = "`".repeat(Math.max(3, longestTicks(text) + 1));
  return `${fence}text\n${text}\n${fence}`;
}

/** `text` on one line as a code span, with a delimiter longer than any run of backticks in it. */
function code(text: string): string {
  const flat = oneLine(text);
  if (flat === "") return "";
  const ticks = "`".repeat(longestTicks(flat) + 1);
  // A span that starts or ends with a backtick needs a space there; the two are not shown.
  const pad = flat.startsWith("`") || flat.endsWith("`") ? " " : "";
  return `${ticks}${pad}${flat}${pad}${ticks}`;
}

/** `text` on one line with the characters Markdown reads escaped, so it is shown as it was written. A `|` is a table's to escape (`row`). */
function plain(text: string): string {
  return oneLine(text).replace(/[\\`*_[\]<>~#&]/g, "\\$&");
}

/**
 * One table row. A `|` in a cell would end the cell, in a code span too, so it is escaped. A table
 * reads backslashes in pairs before it looks for the next `|`: after an odd number of them one more
 * is added, or the pair would take the escape and the `|` would end the cell. A reader then shows
 * a command that has `\|` in it with one backslash too many, and the row stays whole.
 */
function row(cells: readonly string[]): string {
  const cell = (text: string): string => text.replace(/(\\*)\|/g, (_all, slashes: string) => `${slashes}${slashes.length % 2 === 1 ? "\\" : ""}\\|`);
  return `| ${cells.map(cell).join(" | ")} |`;
}

/** A table: its head, the columns of numbers on the right, and its rows. */
function table(head: readonly string[], numeric: number, rows: readonly (readonly string[])[]): string[] {
  const rule = head.map((_, i) => (i >= head.length - numeric ? "---:" : "---"));
  return [row(head), row(rule), ...rows.map(row)];
}

const at = (handle: string): string => `@${handle}`;

/** How a job ended, in a few words; `running` for one that has not. */
function jobEnd(e: JobEndedEvent | null): string {
  if (e === null) return "running";
  switch (e.ended) {
    case "exited":
      return "exited";
    case "signalled":
      return `killed by ${plain(e.signal ?? "a signal")}`;
    case "stopped":
      return e.stopped_by === null ? "stopped" : `stopped by ${at(e.stopped_by)}`;
    case "timed_out":
      return "stopped at its time limit";
    default:
      return "not known";
  }
}

/** The line above a post's body: its seq, author and time, then what else is to say of it. */
function postHead(p: PostView): string {
  const parts = [
    `#${p.seq} ${at(p.author)}`,
    localTime(p.at_ms),
    ...(p.kind !== "chat" ? [p.kind] : []),
    ...(p.reply_to !== null ? [`reply to #${p.reply_to}`] : []),
    ...(p.wake.length > 0 ? [`woke ${p.wake.map(at).join(" ")}`] : []),
    ...(p.pinned ? ["pinned"] : []),
    ...(p.supersedes !== null ? [`supersedes #${p.supersedes}`] : []),
    ...(p.superseded_by !== null ? [`superseded by #${p.superseded_by}`] : []),
  ];
  return parts.join(" · ");
}

/** The board as one Markdown document, without a newline at its end. */
export function renderBoardExport(data: BoardExport): string {
  const fold = new BoardFold(data.ledger.board);
  for (const env of data.events) fold.apply(env);
  const id = formatBoardId(fold.id);
  const blocks: string[] = [];

  // 1. The title and the facts.
  blocks.push(`# ${fold.title !== null && fold.title.trim() !== "" ? plain(fold.title) : id}`);
  blocks.push(
    [
      `- Board: ${id}`,
      `- Working folder: ${code(fold.cwd)}`,
      `- Created: ${localTime(fold.createdMs)}`,
      `- Last event: ${localTime(fold.updatedMs)}`,
      `- Archived: ${fold.archived ? "yes" : "no"}`,
      ...(typeof fold.budget === "number" ? [`- Budget: ${dollars(fold.budget)}`] : []),
    ].join("\n"),
  );

  // 2. The members, each with the ledger's sums of its runs, and the ledger's total.
  blocks.push("## Members");
  const sums = (t: { runs: number; calls: number; input: number; cache_write: number; cache_read: number; output: number; cost_usd_micros: number }): string[] => [
    thousands(t.runs),
    thousands(t.calls),
    thousands(t.input),
    thousands(t.cache_write),
    thousands(t.cache_read),
    thousands(t.output),
    dollars(t.cost_usd_micros),
  ];
  // The ledger lists only the members that have run: one that is not in it has no run.
  const none = { runs: 0, calls: 0, input: 0, cache_write: 0, cache_read: 0, output: 0, cost_usd_micros: 0 };
  const members = [...fold.members.values()].map((m) => [
    at(m.handle),
    m.permission,
    // A client is the human's own session: no driver of the board runs it.
    m.permission === "client" ? "-" : (m.driver ?? "daemon"),
    typeof m.options["model"] === "string" ? code(m.options["model"]) : "-",
    m.retired !== null ? "yes" : "no",
    ...sums(data.ledger.members.find((l) => l.handle === m.handle) ?? none),
  ]);
  blocks.push(
    table(["Member", "Role", "Driver", "Model", "Retired", "Runs", "Model calls", "Input", "Cache write", "Cache read", "Output", "Cost"], 7, [
      ...members,
      ["Total", "", "", "", "", ...sums(data.ledger.total)],
    ]).join("\n"),
  );

  // 3. The dossier: every post pinned now, each as a member reads it.
  blocks.push("## Dossier");
  if (fold.dossier.length === 0) blocks.push("Nothing is pinned.");
  else blocks.push("The posts pinned now, oldest first, each as the members are given it.");
  for (const p of fold.dossier) blocks.push(fenced(renderPost(p, fold)));

  // 4. The threads, in the order of their first post; one without posts comes after them.
  const first = new Map<number, number>();
  for (const p of fold.posts) if (!first.has(p.thread)) first.set(p.thread, p.seq);
  const threads = [...fold.threads.values()].sort((a, b) => (first.get(a.id) ?? Infinity) - (first.get(b.id) ?? Infinity) || a.id - b.id);
  for (const t of threads) {
    const title = t.title !== null && t.title.trim() !== "" ? `: ${plain(t.title)}` : "";
    blocks.push(`## Thread #${t.slug}${title}${t.archived ? " (archived)" : ""}`);
    const posts = fold.posts.filter((p) => p.thread === t.id);
    if (posts.length === 0) blocks.push("No posts.");
    for (const p of posts) blocks.push(`### ${postHead(p)}`, fenced(p.body));
  }

  // 5. The jobs, by number: the ended ones and those still running.
  const jobs = [
    ...[...fold.jobs.values()].map((j) => ({ id: j.id, owner: j.owner, command: j.command, end: null })),
    ...[...fold.endedJobs.entries()].map(([job, { event }]) => ({ id: job, owner: event.owner, command: event.command, end: event })),
  ].sort((a, b) => a.id - b.id);
  if (jobs.length > 0) {
    blocks.push("## Jobs");
    const cut = (command: string): string => {
      const chars = Array.from(oneLine(command));
      return chars.length > COMMAND_CHARS ? `${chars.slice(0, COMMAND_CHARS - 1).join("")}…` : chars.join("");
    };
    blocks.push(
      table(
        ["Job", "Member", "Command", "Ended", "Exit code", "Time"],
        2,
        jobs.map((j) => [formatJobId(j.id), at(j.owner), code(cut(j.command)), jobEnd(j.end), j.end === null || j.end.exit_code === null ? "-" : String(j.end.exit_code), seconds(j.end?.ms ?? null)]),
      ).join("\n"),
    );
  }

  return blocks.join("\n\n");
}
