/** The desktop notifier, with a stub `notify-send` that records its arguments: no real notification is shown. */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { Notice } from "../board/board.js";
import { desktopNotifier, noticeText } from "./notify.js";

let root: string;
let calls: string;
let logs: string[];
const notice: Notice = { board: 3, title: "Shop", kind: "post", from: "lead", text: "Merge it?\n  <b>2 & 3</b>" };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "daemon-notify-"));
  calls = join(root, "calls");
  logs = [];
  mkdirSync(join(root, "bin"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function stub(body: string): void {
  writeFileSync(join(root, "bin", "notify-send"), `#!/bin/sh\n${body}\n`);
  chmodSync(join(root, "bin", "notify-send"), 0o755);
}
const env = (bus = "unix:path=/nowhere"): NodeJS.ProcessEnv => ({ PATH: join(root, "bin"), DBUS_SESSION_BUS_ADDRESS: bus });
async function until(cond: () => boolean): Promise<void> {
  const end = Date.now() + 5000;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

it("says which board and who, with the text on one line and its markup escaped", async () => {
  stub(`printf '%s\\n' "$@" >> '${calls}'`);
  desktopNotifier({ enabled: () => true, log: (m) => logs.push(m), env: env() })(notice);
  await until(() => existsSync(calls) && readFileSync(calls, "utf8").split("\n").length > 4);
  expect(readFileSync(calls, "utf8").split("\n").slice(0, 4)).toEqual(["--app-name=Daemon Harness", "--", "Shop (b3): @lead wrote to you", "Merge it? &lt;b&gt;2 &amp; 3&lt;/b&gt;"]);
  expect(logs).toEqual([]);
});

it("names a board without a title by its id, and cuts a long text", () => {
  expect(noticeText({ ...notice, title: null, kind: "hold", text: "x".repeat(500) })).toEqual({ summary: "b3: @lead is on hold", body: `${"x".repeat(239)}…` });
  expect(noticeText({ ...notice, kind: "done", text: "" }).summary).toBe("Shop (b3): finished: no agent is working");
});

it("sends nothing when it is off or there is no session bus", async () => {
  stub(`echo called >> '${calls}'`);
  desktopNotifier({ enabled: () => false, log: (m) => logs.push(m), env: env() })(notice);
  desktopNotifier({ enabled: () => true, log: (m) => logs.push(m), env: env("") })(notice);
  await new Promise((r) => setTimeout(r, 200));
  expect(existsSync(calls)).toBe(false);
});

it("logs once that notify-send is missing, and each time that it fails", async () => {
  const none = desktopNotifier({ enabled: () => true, log: (m) => logs.push(m), env: env() });
  none(notice);
  await until(() => logs.length === 1);
  none(notice);
  await new Promise((r) => setTimeout(r, 100));
  expect(logs).toEqual([expect.stringMatching(/not installed/)]);
  stub("echo 'no server' >&2; exit 1");
  const failing = desktopNotifier({ enabled: () => true, log: (m) => logs.push(m), env: env() });
  failing(notice);
  await until(() => logs.length === 2);
  expect(logs[1]).toMatch(/failed:.*[\s\S]*no server/);
});

it("never reaches the desktop of whoever runs the tests", () => {
  expect(process.env["DBUS_SESSION_BUS_ADDRESS"]).toBeUndefined();
});
