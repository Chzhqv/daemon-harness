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
      return false;
    }
  };
  const tag = `app-e2e-${Date.now()}`;

  await step("the board list loads", async () => {
    await waitFor("the board list", () => el("[data-e2e=boards]")?.childElementCount);
  });

  const created = await step("New board dialog creates a board and opens it", async () => {
    if (ctx.conn.e2e_cwd === null) throw new Error("DAEMON_APP_E2E_CWD is not set");
    click("[data-e2e=new-board]");
    await waitFor("the dialog", () => el<HTMLDialogElement>("#new-board")?.open);
    fill("#new-board [name=cwd]", ctx.conn.e2e_cwd);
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
    fill("[data-e2e=add-member] [name=handle]", "w1");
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
  });

  await step("the diary goes back to the members, and Retire (two clicks) retires the worker", async () => {
    click("[data-e2e=diary-back]");
    await waitFor("the members panel", () => el('[data-retire="w1"]'));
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

  // A moment for the script that started the app to take a screenshot.
  await sleep(4000);
  return report(ok, lines);
}

async function report(ok: boolean, lines: string[]): Promise<void> {
  await invoke("e2e_report", { ok, lines });
}
