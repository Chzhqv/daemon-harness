/**
 * The app's end-to-end self-test, loaded only when the app is started with DAEMON_APP_E2E=1. It uses
 * the real window as a person would (clicks buttons, types into forms) against the real daemon, checks
 * what appears, and reports each check through the `e2e_report` command, which prints them and exits.
 *
 * One step waits for a post written from outside the app ("hello from the cli"), so the script that
 * starts the app can show that the daemon's live events reach the window.
 */
import { invoke } from "@tauri-apps/api/core";
import type { Connection, Daemon, LinkState } from "./api.ts";
import { baseName, crumbs } from "./view.ts";

interface Ctx {
  daemon: Daemon;
  conn: Connection;
  state: () => { boardId: number | null; link: LinkState };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(what: string, probe: () => T | null | undefined | false, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = probe();
    if (v !== null && v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error(`timed out after ${ms / 1000} s waiting for ${what}`);
    await sleep(100);
  }
}

function el<T extends HTMLElement>(selector: string): T | null {
  return document.querySelector<T>(selector);
}

/** A click with Ctrl or Shift held, as a person selecting several items does. */
function modClick(selector: string, mod: "ctrl" | "shift"): void {
  const e = el(selector);
  if (e === null) throw new Error(`nothing to click at ${selector}`);
  e.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: mod === "ctrl", shiftKey: mod === "shift" }));
}

function click(selector: string): void {
  const e = el(selector);
  if (e === null) throw new Error(`nothing to click at ${selector}`);
  e.click();
}

/** Types into a field the way the browser reports typing. */
function fill(selector: string, value: string): void {
  const e = el<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(selector);
  if (e === null) throw new Error(`no field at ${selector}`);
  e.value = value;
  e.dispatchEvent(new Event("input", { bubbles: true }));
  e.dispatchEvent(new Event("change", { bubbles: true }));
}

function feedHas(text: RegExp, author?: string): HTMLElement | null {
  for (const post of document.querySelectorAll<HTMLElement>("#feed .post")) {
    if (author !== undefined && post.dataset["author"] !== author) continue;
    if (text.test(post.querySelector(".body")?.textContent ?? "")) return post;
  }
  return null;
}

function countInFeed(text: string): number {
  return [...document.querySelectorAll("#feed .post .body")].filter((b) => b.textContent === text).length;
}

export async function runSelfTest(ctx: Ctx): Promise<void> {
  const lines: string[] = [];
  let ok = true;
  const step = async (name: string, fn: () => Promise<void>): Promise<boolean> => {
    const started = Date.now();
    try {
      await fn();
      lines.push(`  ✓ ${name} (${Date.now() - started} ms)`);
      return true;
    } catch (err) {
      ok = false;
      lines.push(`  ✗ ${name}: ${err instanceof Error ? err.message : String(err)}`);
      // A step that failed half way may have left its dialog open, and an open dialog stops what
      // the steps after it do (Escape, clicks behind it): they would fail for this step's reason.
      for (const d of document.querySelectorAll<HTMLDialogElement>("dialog[open]")) d.close();
      return false;
    }
  };
  const tag = `app-e2e-${Date.now()}`;

  await step("the board list loads", async () => {
    await waitFor("the board list", () => el("[data-e2e=boards]")?.childElementCount);
  });

  const at = (path: string) => () => el("[data-e2e=folder-path]")?.textContent === path;

  const picked = await step("Browse… walks the folders by clicking and fills in the chosen one", async () => {
    const target = ctx.conn.e2e_cwd;
    if (target === null) throw new Error("DAEMON_APP_E2E_CWD is not set");
    click("[data-e2e=new-board]");
    await waitFor("the dialog", () => el<HTMLDialogElement>("#new-board")?.open);
    click("[data-e2e=browse]");
    await waitFor("the picker to open at home", () => el<HTMLDialogElement>("#folder-picker")?.open && el("[data-e2e=folder-list] .folder"));
    // To the top, then down one folder at a time, as a person would.
    click('[data-crumb="/"]');
    await waitFor("the top folder", at("/"));
    for (const hop of crumbs(target).slice(1)) {
      if (hop.name.startsWith(".") && !el<HTMLInputElement>("[data-e2e=folder-hidden]")!.checked) {
        click("[data-e2e=folder-hidden]");
        await waitFor(`${hop.name} to show`, () => el(`[data-dir="${CSS.escape(hop.path)}"]`));
      }
      click(`[data-dir="${CSS.escape(hop.path)}"]`);
      await waitFor(hop.path, at(hop.path));
    }
    // Inside: projects are marked, dot-folders show only on request.
    const names = () => [...document.querySelectorAll("[data-e2e=folder-list] .folder .name")].map((n) => n.textContent);
    if (names().join(",") !== "alpha,Beta") throw new Error(`expected alpha,Beta; saw ${names().join(",")}`);
    if (el(`[data-dir="${CSS.escape(`${target}/alpha`)}"] .git`) === null) throw new Error("alpha is not marked as a git project");
    if (el(`[data-dir="${CSS.escape(`${target}/Beta`)}"] .git`) !== null) throw new Error("Beta is marked as git");
    click("[data-e2e=folder-hidden]");
    await waitFor(".secret to show", () => names().includes(".secret"));
    click("[data-e2e=folder-hidden]");
    await waitFor(".secret to hide", () => !names().includes(".secret"));
    // Filter + Enter goes in; Up comes back.
    fill("[data-e2e=folder-filter]", "alp");
    el("[data-e2e=folder-filter]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await waitFor("alpha", at(`${target}/alpha`));
    click("[data-e2e=folder-up]");
    await waitFor("back up", at(target));
    click("[data-e2e=folder-choose]");
    await waitFor("the picker to close", () => !el<HTMLDialogElement>("#folder-picker")?.open);
    const field = () => el<HTMLInputElement>("#new-board [name=cwd]")!.value;
    await waitFor("the folder field to be filled", () => field() === target, 3_000).catch(() => {
      throw new Error(`the folder field says "${field()}"`);
    });
    if (el<HTMLInputElement>("#new-board [name=title]")!.value !== baseName(target)) throw new Error("the title was not filled from the folder name");
  });
  if (!picked) return report(ok, lines);

  const created = await step("New board dialog creates a board and opens it", async () => {
    fill("#new-board [name=title]", tag);
    fill("#new-board [name=lead]", "none");
    click("[data-e2e=create-board]");
    await waitFor("the new board to open", () => el("#board-title")?.textContent === tag);
    await waitFor("the link to be live", () => ctx.state().link === "open");
  });
  if (!created) return report(ok, lines);

  await step("a post from the composer appears in the feed (live)", async () => {
    fill("#compose-text", "hello from the app");
    click("[data-e2e=send]");
    await waitFor("the post in the feed", () => feedHas(/^hello from the app$/, "human"));
  });

  await step("a post written outside the app (CLI) appears live", async () => {
    await waitFor('"hello from the cli" (the e2e script posts it)', () => feedHas(/hello from the cli/), 60_000);
  });

  await step("the members panel adds a worker", async () => {
    el<HTMLDetailsElement>("[data-e2e=add-fold]")!.open = true;
    fill("[data-e2e=add-member] [name=handle]", "w1");
    // The daemon's default driver ("Default driver" in the form), so the test needs no provider
    // of its own: with `default_driver = "claude"` the run below is one small Claude Code run.
    click("[data-e2e=add-member] [type=submit]");
    await waitFor("@w1 in the members panel", () => el('[data-member="w1"]'));
  });

  await step("waking the worker from #general runs it, live in its diary and the feed", async () => {
    click('[data-thread="general"]');
    await waitFor("#general to open", () => el('[data-thread="general"].active'));
    fill("#compose-text", "@w1 Post the single word pong in #general with board_post, waking nobody. Nothing else.");
    click('[data-wake="w1"]');
    await waitFor("the wake chip to turn on", () => el('[data-wake="w1"].on'));
    click("[data-e2e=send]");
    click('[data-diary="w1"]');
    await waitFor("run 1 to start in the diary", () => [...document.querySelectorAll("[data-e2e=trace] .tl")].some((l) => /Run 1 started/.test(l.textContent ?? "")), 30_000);
    await waitFor("run 1 to finish in the diary", () => [...document.querySelectorAll("[data-e2e=trace] .tl")].some((l) => /Run 1 (finished|error|interrupted)/.test(l.textContent ?? "")), 120_000);
    const finished = [...document.querySelectorAll("[data-e2e=trace] .tl")].find((l) => /Run 1 /.test(l.textContent ?? "") && !/started/.test(l.textContent ?? ""));
    if (!/finished/.test(finished?.textContent ?? "")) throw new Error(`the run did not finish well: ${finished?.textContent ?? "?"}`);
    await waitFor("@w1's pong in the feed", () => feedHas(/pong/i, "w1"), 30_000);
    const totals = el("[data-e2e=diary-cost]")?.textContent ?? "";
    if (!/^\$[\d.]+ · [\d.]+[kM]? read · [\d.]+[kM]? written$/.test(totals) || /· 0 read/.test(totals)) throw new Error(`the diary totals read "${totals}"`);
  });

  await step("a post that wakes you is listed under Waiting for you, with a count on the board, and Seen takes it out", async () => {
    const mine = (): HTMLElement | null => el(`[data-e2e=attention-item][data-attention^="b${String(ctx.state().boardId)}:#"]`);
    // Only an orchestrator may wake the human. On the default driver, like @w1: one more small run.
    await ctx.daemon.call("member.add", { board: ctx.state().boardId, handle: "asker", permission: "orchestrator" });
    await waitFor("@asker's wake chip", () => el('[data-wake="asker"]'), 10_000);
    fill("#compose-text", "@asker Post the single word ready in #general with board_post, waking human. Nothing else.");
    if (el('[data-wake="asker"].on') === null) click('[data-wake="asker"]');
    if (el('[data-wake="w1"].on') !== null) click('[data-wake="w1"]');
    await waitFor("the wake chips to be set", () => el('[data-wake="asker"].on') && el('[data-wake="w1"].on') === null);
    click("[data-e2e=send]");
    await waitFor("@asker's post under Waiting for you", mine, 120_000);
    if (!/^Waiting for you \(\d+\)$/.test(el("[data-e2e=attention-count]")?.textContent ?? "")) throw new Error(`the heading reads "${el("[data-e2e=attention-count]")?.textContent ?? ""}"`);
    await waitFor("the count on the board in the list", () => el(`#boards [data-board="${String(ctx.state().boardId)}"] [data-e2e=board-attention]`), 5_000);
    mine()!.querySelector<HTMLElement>("[data-e2e=seen]")!.click();
    await waitFor("the post to leave the list", () => mine() === null, 10_000);
  });

  await step("the diary goes back to the members, the card shows what it last did, and Retire (two clicks) retires the worker", async () => {
    click("[data-e2e=diary-back]");
    await waitFor("the members panel", () => el('[data-retire="w1"]'));
    // The card's "Now" box shows what @w1 last said or did (it is read every 2 s).
    await waitFor("@w1's Now box on its card", () => el('[data-now="w1"]')?.textContent?.trim(), 10_000);
    click('[data-retire="w1"]');
    click('[data-retire="w1"]');
    await waitFor("@w1 to show retired", () => el('[data-member="w1"][data-state="retired"]'), 40_000);
  });

  await step("after a dropped connection the feed resumes with no gap and no duplicate", async () => {
    ctx.daemon.reconnect();
    await waitFor("the link to drop", () => ctx.state().link !== "open", 5_000);
    // Written while the socket is down: HTTP still works.
    await ctx.daemon.call("board.post", { board: ctx.state().boardId, thread: "general", body: "posted while the link was down", wake: [] });
    await waitFor("the link to come back", () => ctx.state().link === "open", 15_000);
    await waitFor("the missed post", () => countInFeed("posted while the link was down") === 1);
    await sleep(1500);
    if (countInFeed("posted while the link was down") !== 1) throw new Error("the post appeared more than once");
  });

  await step("the page never scrolls; the feed follows new posts, and keeps your place with a ↓ pill when you read higher up", async () => {
    const feed = el("#feed")!;
    const pill = () => el("[data-e2e=feed-jump]")!;
    const atBottom = () => feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;
    const board = ctx.state().boardId;
    for (let i = 1; i <= 30; i++) await ctx.daemon.call("board.post", { board, thread: "general", body: `filler ${i}`, wake: [] });
    await waitFor("filler 30 in the feed", () => countInFeed("filler 30") === 1);
    await waitFor("the feed to follow the newest post", atBottom, 3_000);
    if (feed.scrollHeight <= feed.clientHeight) throw new Error("the feed does not scroll inside itself");
    const page = document.scrollingElement!;
    if (page.scrollHeight > window.innerHeight + 1) throw new Error(`the page is ${page.scrollHeight}px tall in a ${window.innerHeight}px window`);
    for (const side of [".left", "#right"]) {
      const r = el(side)!.getBoundingClientRect();
      if (r.bottom > window.innerHeight + 1) throw new Error(`${side} runs past the window`);
    }
    feed.scrollTop = 0;
    feed.dispatchEvent(new Event("scroll"));
    await ctx.daemon.call("board.post", { board, thread: "general", body: "arrived while reading", wake: [] });
    await waitFor("the post to arrive", () => countInFeed("arrived while reading") === 1);
    if (feed.scrollTop > 5) throw new Error("the feed jumped while you were reading higher up");
    await waitFor("the ↓ New posts pill", () => !pill().hidden, 3_000);
    click("[data-e2e=feed-jump]");
    await waitFor("the pill to take you down and hide", () => atBottom() && pill().hidden, 3_000);
  });

  await step("the members list scrolls on its own and keeps its place (and what you typed) through refreshes", async () => {
    const board = ctx.state().boardId;
    for (let i = 1; i <= 10; i++) await ctx.daemon.call("member.add", { board, handle: `idle-${i}` });
    const list = () => el("[data-e2e=members]")!;
    await waitFor("ten more cards", () => el('[data-member="idle-10"]'), 10_000);
    await waitFor("the members list to overflow", () => list().scrollHeight > list().clientHeight + 50, 5_000);
    el<HTMLDetailsElement>("[data-e2e=add-fold]")!.open = true;
    fill("[data-e2e=add-member] [name=handle]", "half-typed");
    list().scrollTop = 10_000;
    const kept = list().scrollTop;
    if (kept < 50) throw new Error("the members list did not scroll");
    const r = el("#right")!.getBoundingClientRect();
    if (r.bottom > window.innerHeight + 1) throw new Error("the members panel runs past the window");
    await sleep(2600); // past a refresh, which redraws the cards
    if (Math.abs(list().scrollTop - kept) > 2) throw new Error(`a refresh moved the members list from ${kept} to ${list().scrollTop}`);
    if (el<HTMLInputElement>("[data-e2e=add-member] [name=handle]")!.value !== "half-typed") throw new Error("a refresh wiped the Add form");
    fill("[data-e2e=add-member] [name=handle]", "");
  });

  await step("Pin puts a post into the dossier, the Pinned view shows it and leads back to its thread, and Unpin takes it out", async () => {
    click('[data-thread="main"]');
    const post = await waitFor("the first post in #main", () => feedHas(/^hello from the app$/, "human"));
    post.querySelector<HTMLElement>("[data-e2e=pin]")!.click();
    await waitFor("Pinned (1) above the threads", () => /\(1\)/.test(el("[data-e2e=pinned]")?.textContent ?? ""));
    click("[data-e2e=pinned]");
    await waitFor("the pinned post and the note on what members are given", () => el("[data-e2e=pinned-note]") && feedHas(/^hello from the app$/, "human"));
    click("[data-e2e=pinned-thread]");
    await waitFor("#main again", () => el('[data-thread="main"].active') && el("[data-e2e=pinned-note]") === null);
    (await waitFor("the post in #main", () => feedHas(/^hello from the app$/, "human"))).querySelector<HTMLElement>("[data-e2e=unpin]")!.click();
    await waitFor("Pinned to go", () => el("[data-e2e=pinned]") === null);
  });

  await step("the search finds a post by a word, and a click on the result opens its thread at the post", async () => {
    const word = `needle${Date.now()}`;
    await ctx.daemon.call("board.post", { board: ctx.state().boardId, thread: "general", body: `a ${word} in the hay`, wake: [] });
    fill("#search-text", word);
    const found = await waitFor("the result", () => [...document.querySelectorAll<HTMLElement>("[data-e2e=search-item]")].find((r) => r.textContent?.includes(word)), 10_000);
    if (!/^1 /.test(el("[data-e2e=search-note]")?.textContent ?? "")) throw new Error(`the note reads "${el("[data-e2e=search-note]")?.textContent ?? ""}"`);
    found.click();
    await waitFor("#general with the post", () => el('[data-thread="general"].active') && feedHas(new RegExp(word)), 10_000);
    if (!el("#search-results")!.hidden) throw new Error("the results stayed open");
  });

  await step("Later… sets what the composer holds for later, the strip lists it, and Cancel (two clicks) takes it back", async () => {
    await waitFor("the Later… button", () => el("#later-open") && !el("#later-open")!.hidden, 5_000);
    fill("#compose-text", "look at this again");
    click("[data-e2e=later-open]");
    await waitFor("the dialog", () => el<HTMLDialogElement>("#later-dialog")?.open);
    fill("#later-dialog [name=in]", "2h");
    fill("#later-dialog [name=every]", "1d");
    click("[data-e2e=later-set]");
    await waitFor("the dialog to close and the composer to empty", () => !el<HTMLDialogElement>("#later-dialog")?.open && el<HTMLTextAreaElement>("#compose-text")?.value === "");
    await waitFor("the strip", () => !el("#later-strip")?.hidden && /1 post set for later/.test(el("#later-toggle")?.textContent ?? ""));
    if (el("[data-e2e=later-item]") === null) click("#later-toggle");
    const item = await waitFor("the post in the strip", () => el("[data-e2e=later-item]"));
    if (!/then every 1d/.test(item.textContent ?? "") || !/look at this again/.test(item.textContent ?? "")) throw new Error(`the strip reads "${item.textContent ?? ""}"`);
    if (countInFeed("look at this again") !== 0) throw new Error("the post is in the feed already");
    click("[data-e2e=later-cancel]");
    click("[data-e2e=later-cancel]");
    await waitFor("the strip to go", () => el("#later-strip")?.hidden, 10_000);
  });

  await step("the Cost, Jobs and Branches tabs open with the board's own figures, and Members comes back", async () => {
    const tab = async (name: string): Promise<void> => {
      click(`[data-tab="${name}"]`);
      await waitFor(`the ${name} tab`, () => el(`[data-tab="${name}"].active`));
    };
    await tab("cost");
    const total = await waitFor("the board's total", () => (/\$[\d.]+/.test(el("[data-e2e=cost-total]")?.textContent ?? "") ? el("[data-e2e=cost-total]") : null), 10_000);
    if (!/2 runs/.test(total.textContent ?? "")) throw new Error(`the total reads "${total.textContent ?? ""}"`);
    await waitFor("the two runs, @w1's and @asker's", () => document.querySelectorAll("[data-e2e=runs] [data-run]").length === 2, 5_000);
    await tab("jobs");
    await waitFor("the Jobs tab's own content", () => el("[data-e2e=cost-total]") === null && (el("#panel")?.textContent ?? "").trim() !== "", 10_000);
    await tab("branches");
    await waitFor("the Branches tab's summary", () => el("[data-e2e=branches-total]"), 10_000);
    await tab("members");
    await waitFor("the members", () => el("[data-e2e=members]"));
  });

  await step("Usage opens the report over every board, another range reads again, and Close gives the keyboard back", async () => {
    click("[data-e2e=usage-open]");
    await waitFor("the dialog", () => el<HTMLDialogElement>("#usage-dialog")?.open);
    const total = (): string => el("[data-e2e=usage-total]")?.textContent ?? "";
    await waitFor("the totals", () => /\d+ model calls?/.test(total()) && el("[data-e2e=usage-reading]")?.textContent === "", 30_000);
    if (document.querySelectorAll("[data-e2e=usage-days] [data-day]").length !== 14) throw new Error(`${document.querySelectorAll("[data-e2e=usage-days] [data-day]").length} days are drawn for 14`);
    if (el(`#usage [data-open="${String(ctx.state().boardId)}"]`) === null) throw new Error("this board is not in the table of boards");
    click('#usage [data-range="1"]');
    await waitFor("today alone", () => el('#usage [data-range="1"][aria-pressed="true"]') && document.querySelectorAll("[data-e2e=usage-days] [data-day]").length === 1 && el("[data-e2e=usage-reading]")?.textContent === "", 30_000);
    click("[data-e2e=usage-close]");
    await waitFor("the dialog to close", () => !el<HTMLDialogElement>("#usage-dialog")?.open);
    await waitFor("the keyboard on the Usage button", () => document.activeElement === el("[data-e2e=usage-open]"), 3_000);
  });

  await step("a board made with Candidates has the recipe; Check runs a command in a worker's worktree, and Merge (two clicks) merges its branch", async () => {
    const main = ctx.state().boardId!;
    // A real repository beside the picker's folders (`scripts/e2e.sh` makes it, with one commit).
    const repo = (ctx.conn.e2e_cwd ?? "").replace(/\/[^/]+$/, "/repo");
    click("[data-e2e=new-board]");
    await waitFor("the dialog", () => el<HTMLDialogElement>("#new-board")?.open);
    fill("#new-board [name=cwd]", repo);
    fill("#new-board [name=title]", `${tag}-cand`);
    fill("#new-board [name=lead]", "none");
    fill("#new-board [name=recipe]", "candidates");
    click("[data-e2e=create-board]");
    await waitFor("the candidates board to open", () => el("#board-title")?.textContent === `${tag}-cand`);
    const id = ctx.state().boardId!;
    try {
      const got = await ctx.daemon.call<{ board: { recipe?: string | null } }>("board.get", { board: id, posts: 0 });
      if (got.board.recipe !== "candidates") throw new Error(`the board's recipe is ${String(got.board.recipe)}`);
      // A worker in a worktree of its own; it is never woken, so no model is called.
      await ctx.daemon.call("member.add", { board: id, handle: "cand", workspace: "worktree" });
      click('[data-tab="branches"]');
      await waitFor("the check bar", () => el("[data-e2e=branch-test-command]"), 10_000);
      // The command makes the commit the branch is then merged for: the app writes no file itself.
      fill("[data-e2e=branch-test-command]", "git -c user.name=e2e -c user.email=e2e@e2e commit -q --allow-empty -m e2e");
      click("[data-e2e=branch-test-run]");
      await waitFor("the branch to pass the check", () => /check passed/.test(el("[data-e2e=branch-tested]")?.textContent ?? ""), 30_000);
      await waitFor("Merge on the card", () => el("[data-e2e=branch-merge]"), 10_000);
      click("[data-e2e=branch-merge]");
      await waitFor("the are-you-sure step", () => /^Merge into .+\?$/.test(el("[data-e2e=branch-merge]")?.textContent ?? ""));
      click("[data-e2e=branch-merge]");
      await waitFor("the branch to be merged", () => el("[data-e2e=branch-merge]") === null && /nothing to merge into/.test(el('[data-branch="cand"]')?.textContent ?? ""), 20_000);
    } finally {
      // Back to the test's own board, and this one put away.
      await ctx.daemon.call("board.archive", { board: id }).catch(() => undefined);
      click(`#boards [data-board="${String(main)}"]`);
      await waitFor("the test's board again", () => el("#board-title")?.textContent === tag && ctx.state().boardId === main, 10_000);
    }
  });

  await step("Archive (two clicks) hides the board and stops the composer; Restore brings it back", async () => {
    const id = ctx.state().boardId;
    const item = (): HTMLElement | null => el(`#boards [data-board="${String(id)}"]`);
    click("[data-e2e=archive]");
    await waitFor("the are-you-sure step", () => el("[data-e2e=archive-yes]"));
    click("[data-e2e=archive-yes]");
    await waitFor("the archived badge and a locked composer", () => el("[data-e2e=restore]") && el<HTMLTextAreaElement>("#compose-text")?.disabled);
    await waitFor("the board to leave the list", () => item() === null || item()!.classList.contains("archived"));
    if (item() !== null && !el("[data-e2e=archived-toggle]")?.textContent?.startsWith("▾")) throw new Error("an archived board is listed while the archived list is closed");
    click("[data-e2e=archived-toggle]");
    await waitFor("the board under Archived", () => item()?.classList.contains("archived"));
    click("[data-e2e=archived-toggle]");
    click("[data-e2e=restore]");
    await waitFor("the board back in the list and the composer open", () => item() !== null && !item()!.classList.contains("archived") && !el<HTMLTextAreaElement>("#compose-text")?.disabled);
  });

  await step("Ctrl+click and Shift+click select several boards, and Archive archives them all", async () => {
    const main = ctx.state().boardId!;
    const made: number[] = [];
    for (const n of ["x", "y"]) {
      const r = await ctx.daemon.call<{ board: { id: number } }>("board.create", { cwd: `${ctx.conn.e2e_cwd}/Beta`, lead: false, title: `${tag}-${n}` });
      made.push(r.board.id);
    }
    const item = (id: number) => `#boards [data-board="${id}"]`;
    await waitFor("the new boards in the list", () => made.every((id) => el(item(id))));
    const selected = () => [...document.querySelectorAll<HTMLElement>("#boards .board-item.selected")].map((x) => Number(x.dataset["board"])).sort();

    modClick(item(made[0]!), "ctrl");
    await waitFor("the open board and the Ctrl+clicked one to be selected", () => selected().join() === [main, made[0]!].sort().join());
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await waitFor("Esc to clear the selection", () => selected().length === 0 && !el("[data-e2e=select-bar]"));

    modClick(item(made[0]!), "ctrl");
    modClick(item(made[1]!), "shift");
    const want = [main, ...made].sort().join();
    await waitFor("the three test boards, and only them, to be selected", () => selected().join() === want, 5_000).catch(() => {
      // Never archive a board this test did not make.
      throw new Error(`selected ${selected().join()} instead of ${want}`);
    });
    if (!/^3 selected/.test(el("[data-e2e=select-bar]")?.textContent ?? "")) throw new Error("the bar does not say 3 selected");
    click("[data-e2e=archive-many]");
    await waitFor("the are-you-sure step", () => el("[data-e2e=archive-many-yes]"));
    click("[data-e2e=archive-many-yes]");
    const ids = [main, ...made];
    const end = Date.now() + 10_000;
    for (;;) {
      const { boards } = await ctx.daemon.call<{ boards: { id: number; archived?: boolean }[] }>("board.list");
      if (ids.every((id) => boards.find((x) => x.id === id)?.archived === true)) break;
      if (Date.now() > end) throw new Error("the daemon does not list all three as archived");
      await sleep(200);
    }
    await waitFor("the selection to clear", () => selected().length === 0 && !el("[data-e2e=select-bar]"));
  });

  // A moment for the script that started the app to take a screenshot.
  await sleep(4000);
  return report(ok, lines);
}

async function report(ok: boolean, lines: string[]): Promise<void> {
  await invoke("e2e_report", { ok, lines });
}
