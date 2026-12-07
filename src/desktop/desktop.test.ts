/**
 * The desktop, against a fake runner: no real screen, mouse or keyboard is touched. It must map
 * screenshot pixels back to the screen, hold one member at a time, and refuse what it cannot do.
 */
import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Desktop, DesktopError, parseMonitors, parseWindows, shotScale, type DesktopRunner } from "./desktop.js";

const MONITORS = ` Monitors: 2
 0: +*DisplayPort-1 2560/597x1440/336+1080+339  DisplayPort-1
 1: +HDMI-A-0 1080/531x1920/299+0+0  HDMI-A-0
`;
const WINDOWS = `0x03000017  0 2160 742  2560 1408 debian Firefox - Example
0x0340000a -1 0    0    1080 1920 debian Terminal
0x0340000b  0 10   20   800  600  debian Firefox - Docs
`;

/** Records every command; answers xrandr, wmctrl and `command -v`, and "writes" screenshots. */
class FakeRunner implements DesktopRunner {
  calls: string[][] = [];
  launched: string[][] = [];
  display: string | undefined;
  async run(command: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
    this.calls.push([command, ...args]);
    this.display = env["DISPLAY"];
    if (command === "xrandr") return { code: 0, stdout: MONITORS, stderr: "" };
    if (command === "wmctrl" && args[0] === "-lG") return { code: 0, stdout: WINDOWS, stderr: "" };
    if (command === "sh") return { code: args[3] === "firefox" ? 0 : 1, stdout: "", stderr: "" };
    if (command === "import") writeFileSync(args[args.length - 1]!.replace(/^png:/, ""), "png");
    if (command === "xdotool" && args.includes("boom")) return { code: 1, stdout: "", stderr: "no such key" };
    return { code: 0, stdout: "", stderr: "" };
  }
  launch(command: string, args: readonly string[]): void {
    this.launched.push([command, ...args]);
  }
  last(command: string): string[] | undefined {
    return [...this.calls].reverse().find((c) => c[0] === command);
  }
}

let dir: string;
let runner: FakeRunner;
let desk: Desktop;
const A = "b1/w1";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "daemon-desktop-"));
  runner = new FakeRunner();
  desk = new Desktop({ screensDir: join(dir, "screens"), runner, sleep: async () => {} });
  desk.configure({ enabled: true, display: ":7" });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("parsing", () => {
  it("reads monitors and windows, dropping the host name", () => {
    expect(parseMonitors(MONITORS)).toEqual([
      { index: 0, primary: true, name: "DisplayPort-1", width: 2560, height: 1440, x: 1080, y: 339 },
      { index: 1, primary: false, name: "HDMI-A-0", width: 1080, height: 1920, x: 0, y: 0 },
    ]);
    expect(parseWindows(WINDOWS)[1]).toEqual({ id: "0x0340000a", x: 0, y: 0, width: 1080, height: 1920, title: "Terminal" });
  });

  it("scales the long edge down to 1280, never up", () => {
    expect(shotScale({ x: 0, y: 0, width: 2560, height: 1440 })).toBe(0.5);
    expect(shotScale({ x: 0, y: 0, width: 1080, height: 1920 })).toBe(2 / 3);
    expect(shotScale({ x: 0, y: 0, width: 800, height: 600 })).toBe(1);
  });
});

describe("Desktop", () => {
  it("screenshots the main monitor scaled, and maps clicks back to the screen", async () => {
    const said = await desk.act(A, "@w1 on b1", "desktop_screenshot", {});
    expect(said).toMatch(/Saved .*b1-w1-1\.png: monitor 0 \(main\), 1280x720 px/);
    expect(said).toMatch(/Monitors: 0 \(main\) 2560x1440, 1 1080x1920/);
    expect(runner.last("import")).toEqual(expect.arrayContaining(["-crop", "2560x1440+1080+339", "-resize", "1280x720!"]));
    expect(runner.display).toBe(":7");

    await desk.act(A, "@w1 on b1", "desktop_click", { x: 100, y: 50 });
    expect(runner.last("xdotool")).toEqual(["xdotool", "mousemove", "1280", "439", "click", "1"]);
    await desk.act(A, "@w1 on b1", "desktop_click", { x: 10, y: 10, button: "right", double: true });
    expect(runner.last("xdotool")).toEqual(["xdotool", "mousemove", "1100", "359", "click", "--repeat", "2", "--delay", "80", "3"]);
    await desk.act(A, "@w1 on b1", "desktop_scroll", { x: 0, y: 0, direction: "down" });
    expect(runner.last("xdotool")).toEqual(["xdotool", "mousemove", "1080", "339", "click", "--repeat", "3", "--delay", "40", "5"]);
    await expect(desk.act(A, "@w1 on b1", "desktop_click", { x: 1281, y: 1 })).rejects.toThrow(/outside your latest screenshot, which is 1280x720/);
  });

  it("screenshots one window or monitor; a window is named by id or by a unique part of its title", async () => {
    await desk.act(A, "@w1", "desktop_screenshot", { window: "terminal" });
    expect(runner.last("import")).toEqual(expect.arrayContaining(["-crop", "1080x1920+0+0", "-resize", "720x1280!"]));
    await desk.act(A, "@w1", "desktop_click", { x: 720, y: 1280 });
    expect(runner.last("xdotool")).toEqual(["xdotool", "mousemove", "1080", "1920", "click", "1"]);
    await desk.act(A, "@w1", "desktop_screenshot", { window: "0x0340000B" });
    expect(runner.last("import")).toEqual(expect.arrayContaining(["-crop", "800x600+10+20", "-resize", "800x600!"]));
    await desk.act(A, "@w1", "desktop_screenshot", { monitor: 1 });
    expect(runner.last("import")).toEqual(expect.arrayContaining(["-crop", "1080x1920+0+0"]));
    await expect(desk.act(A, "@w1", "desktop_screenshot", { window: "firefox" })).rejects.toThrow(/matches 2 windows; use an id:\n0x03000017/);
    await expect(desk.act(A, "@w1", "desktop_screenshot", { window: "nope" })).rejects.toThrow(/no window matches "nope"/);
    await expect(desk.act(A, "@w1", "desktop_screenshot", { monitor: 5 })).rejects.toThrow(/no monitor 5/);
  });

  it("keeps only the latest screenshots of a member", async () => {
    for (let i = 0; i < 12; i++) await desk.act(A, "@w1", "desktop_screenshot", {});
    expect(existsSync(join(dir, "screens", "b1-w1-1.png"))).toBe(false);
    expect(existsSync(join(dir, "screens", "b1-w1-3.png"))).toBe(true);
    expect(existsSync(join(dir, "screens", "b1-w1-12.png"))).toBe(true);
  });

  it("is held by one member at a time, until its run gives it back", async () => {
    await desk.act(A, "@w1 on b1", "desktop_windows", {});
    expect(desk.holder).toBe("@w1 on b1");
    await expect(desk.act("b2/w9", "@w9 on b2", "desktop_windows", {})).rejects.toThrow(/in use by @w1 on b1; it is free again when that run ends/);
    desk.release("b2/w9"); // not the holder: nothing happens
    expect(desk.holder).toBe("@w1 on b1");
    desk.release(A);
    expect(desk.holder).toBeNull();
    expect(await desk.act("b2/w9", "@w9 on b2", "desktop_windows", {})).toMatch(/0x03000017  2560x1408\+2160\+742  Firefox - Example/);
  });

  it("needs a screenshot before a click, and forgets it when the desktop is given back", async () => {
    await expect(desk.act(A, "@w1", "desktop_click", { x: 1, y: 1 })).rejects.toThrow(/take a desktop_screenshot first/);
    await desk.act(A, "@w1", "desktop_screenshot", {});
    desk.release(A);
    await expect(desk.act(A, "@w1", "desktop_click", { x: 1, y: 1 })).rejects.toThrow(/take a desktop_screenshot first/);
  });

  it("types text, presses keys, and refuses what is not a key", async () => {
    expect(await desk.act(A, "@w1", "desktop_type", { text: "-- hello" })).toBe("typed 8 characters");
    expect(runner.last("xdotool")).toEqual(["xdotool", "type", "--delay", "12", "--", "-- hello"]);
    await desk.act(A, "@w1", "desktop_key", { keys: " ctrl+l  Return " });
    expect(runner.last("xdotool")).toEqual(["xdotool", "key", "--clearmodifiers", "--", "ctrl+l", "Return"]);
    await expect(desk.act(A, "@w1", "desktop_key", { keys: "ctrl+l; rm" })).rejects.toThrow(/"ctrl\+l;" is not a key/);
    await expect(desk.act(A, "@w1", "desktop_key", { keys: "boom" })).rejects.toThrow(/xdotool failed: no such key/);
    await expect(desk.act(A, "@w1", "desktop_type", { text: "" })).rejects.toThrow(/desktop_type: text/);
  });

  it("opens addresses and files with xdg-open, and starts known programs", async () => {
    expect(await desk.act(A, "@w1", "desktop_open", { target: "https://example.com" })).toMatch(/^opened https:\/\/example.com/);
    await desk.act(A, "@w1", "desktop_open", { target: dir });
    await desk.act(A, "@w1", "desktop_open", { target: "firefox", args: ["--new-window", "about:blank"] });
    expect(runner.launched).toEqual([["xdg-open", "https://example.com"], ["xdg-open", dir], ["firefox", "--new-window", "about:blank"]]);
    await expect(desk.act(A, "@w1", "desktop_open", { target: "nosuchprogram" })).rejects.toThrow(/no program "nosuchprogram"/);
    await expect(desk.act(A, "@w1", "desktop_open", { target: "rm -rf /" })).rejects.toThrow(/is not a web address/);
    await expect(desk.act(A, "@w1", "desktop_open", { target: "https://x.y", args: ["a"] })).rejects.toThrow(/args go with a program/);
  });

  it("does nothing while off, or without a display", async () => {
    desk.configure({ enabled: false });
    const off = await desk.act(A, "@w1", "desktop_windows", {}).catch((e: unknown) => e);
    expect(off).toBeInstanceOf(DesktopError);
    expect((off as DesktopError).code).toBe("EINVALID");
    expect((off as Error).message).toMatch(/\[desktop\] enabled = true/);
    const saved = process.env["DISPLAY"];
    delete process.env["DISPLAY"];
    try {
      desk.configure({ enabled: true });
      expect(desk.unavailable()).toMatch(/no X display/);
    } finally {
      if (saved !== undefined) process.env["DISPLAY"] = saved;
    }
    expect(runner.calls).toEqual([]);
    expect(desk.holder).toBeNull();
  });
});
