/**
 * Desktop control: a member with the desktop can see this computer's screen and use its mouse and
 * keyboard, through the X11 tools xdotool, wmctrl, xrandr and ImageMagick's `import`.
 *
 * - One member at a time holds the desktop: the first action of a run takes it, and the run's end
 *   gives it back. Anyone else gets EBUSY until then.
 * - A screenshot is scaled down to at most SHOT_MAX px on its long edge (models read small images
 *   better, and big ones cost more). Click and scroll coordinates are pixels of the holder's latest
 *   screenshot, mapped back to the screen here, so the model never does the arithmetic.
 * - Nothing here is recorded: the board records each call as the member's tool call and result.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";

/** Longest edge of a screenshot, in pixels. */
export const SHOT_MAX = 1280;
/** Screenshots kept per member; older ones are deleted. */
const SHOTS_KEPT = 10;
const COMMAND_TIMEOUT_MS = 15_000;
const TYPE_MAX = 2000;

export type DesktopErrorCode = "EBUSY" | "EINVALID" | "EFAILED";

export class DesktopError extends Error {
  constructor(
    readonly code: DesktopErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "DesktopError";
  }
}

/** How commands are run: real processes, or a fake in tests. */
export interface DesktopRunner {
  run(command: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }>;
  /** Starts a program that outlives the call (a browser, an app), detached. */
  launch(command: string, args: readonly string[], env: NodeJS.ProcessEnv): void;
}

export const processRunner: DesktopRunner = {
  run: (command, args, env) =>
    new Promise((resolve) => {
      execFile(command, [...args], { env, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        const code = err === null ? 0 : typeof err.code === "number" ? err.code : 127;
        resolve({ code, stdout: String(stdout), stderr: err !== null && stderr === "" ? err.message : String(stderr) });
      });
    }),
  launch: (command, args, env) => {
    const child = spawn(command, [...args], { env, detached: true, stdio: "ignore" });
    child.on("error", () => {}); // reported by the caller's own check
    child.unref();
  },
};

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Monitor extends Rect {
  index: number;
  name: string;
  primary: boolean;
}

export interface Window extends Rect {
  id: string;
  title: string;
}

/** `xrandr --listmonitors`: " 0: +*DisplayPort-1 2560/597x1440/336+1080+339  DisplayPort-1". */
export function parseMonitors(text: string): Monitor[] {
  const out: Monitor[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+):\s+\+?(\*?)(\S+)\s+(\d+)\/\d+x(\d+)\/\d+\+(-?\d+)\+(-?\d+)/.exec(line);
    if (m === null) continue;
    out.push({ index: Number(m[1]), primary: m[2] === "*", name: m[3]!, width: Number(m[4]), height: Number(m[5]), x: Number(m[6]), y: Number(m[7]) });
  }
  return out;
}

/** `wmctrl -lG`: "0x03000017  0 2160 742  2560 1408 host Title words". The host is dropped. */
export function parseWindows(text: string): Window[] {
  const out: Window[] = [];
  for (const line of text.split("\n")) {
    const m = /^(0x[0-9a-fA-F]+)\s+-?\d+\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+\S+\s?(.*)$/.exec(line);
    if (m === null) continue;
    out.push({ id: m[1]!.toLowerCase(), x: Number(m[2]), y: Number(m[3]), width: Number(m[4]), height: Number(m[5]), title: m[6]!.trim() });
  }
  return out;
}

/** The scale that fits `rect` into SHOT_MAX on its long edge (never up). */
export function shotScale(rect: Rect): number {
  return Math.min(1, SHOT_MAX / Math.max(rect.width, rect.height));
}

/** Where a screenshot was taken from, so its pixels can be mapped back to the screen. */
interface Shot {
  origin: Rect;
  scale: number;
  width: number;
  height: number;
}

const WindowRef = z.string().min(1).describe('A window id from desktop_windows (e.g. "0x03000017"), or part of its title.');
const Coord = z.number().finite().nonnegative();

export const DESKTOP_ARGS = {
  desktop_screenshot: z.object({
    window: WindowRef.optional(),
    monitor: z.number().int().nonnegative().optional(),
    delay_ms: z.number().int().min(0).max(10_000).optional(),
  }),
  desktop_windows: z.object({}),
  desktop_focus: z.object({ window: WindowRef }),
  desktop_click: z.object({
    x: Coord,
    y: Coord,
    button: z.enum(["left", "right", "middle"]).optional(),
    double: z.boolean().optional(),
  }),
  desktop_scroll: z.object({ x: Coord, y: Coord, direction: z.enum(["up", "down"]), amount: z.number().int().min(1).max(20).optional() }),
  desktop_type: z.object({ text: z.string().min(1).max(TYPE_MAX) }),
  desktop_key: z.object({ keys: z.string().min(1).max(200) }),
  desktop_open: z.object({ target: z.string().min(1), args: z.array(z.string()).max(20).optional() }),
} as const;

export type DesktopToolName = keyof typeof DESKTOP_ARGS;
export const DESKTOP_TOOLS = Object.keys(DESKTOP_ARGS) as DesktopToolName[];
export const isDesktopTool = (name: string): name is DesktopToolName => (DESKTOP_TOOLS as string[]).includes(name);

const object = (properties: Record<string, unknown>, required: string[]): Record<string, unknown> => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const windowProp = { type: "string", description: 'A window id from desktop_windows (e.g. "0x03000017"), or part of its title.' };

/** The desktop tools as a model sees them. */
export const DESKTOP_SCHEMAS: readonly { name: DesktopToolName; description: string; parameters: Record<string, unknown> }[] = [
  {
    name: "desktop_screenshot",
    description: `Take a screenshot (the main monitor by default, or one monitor, or one window) and save it as a PNG; returns its path and size. It is scaled to at most ${SHOT_MAX} px; click and scroll coordinates are pixels of your latest screenshot.`,
    parameters: object(
      {
        window: windowProp,
        monitor: { type: "integer", description: "A monitor's number (0, 1, ...), from the list this tool prints." },
        delay_ms: { type: "integer", description: "Wait this long first (at most 10000), e.g. for a page to load." },
      },
      [],
    ),
  },
  { name: "desktop_windows", description: "List the open windows: id, position, size and title.", parameters: object({}, []) },
  { name: "desktop_focus", description: "Bring a window to the front and focus it.", parameters: object({ window: windowProp }, ["window"]) },
  {
    name: "desktop_click",
    description: "Click at a point of your latest screenshot.",
    parameters: object(
      {
        x: { type: "number" },
        y: { type: "number" },
        button: { type: "string", enum: ["left", "right", "middle"], description: "Default left." },
        double: { type: "boolean", description: "Double-click." },
      },
      ["x", "y"],
    ),
  },
  {
    name: "desktop_scroll",
    description: "Scroll the mouse wheel at a point of your latest screenshot.",
    parameters: object(
      {
        x: { type: "number" },
        y: { type: "number" },
        direction: { type: "string", enum: ["up", "down"] },
        amount: { type: "integer", description: "Wheel steps, 1-20; default 3." },
      },
      ["x", "y", "direction"],
    ),
  },
  { name: "desktop_type", description: "Type text into the focused window. Never a password.", parameters: object({ text: { type: "string" } }, ["text"]) },
  {
    name: "desktop_key",
    description: 'Press keys, e.g. "Return", "ctrl+l", "ctrl+shift+t", or several separated by spaces: "Tab Tab Return".',
    parameters: object({ keys: { type: "string" } }, ["keys"]),
  },
  {
    name: "desktop_open",
    description: "Open a web address (https://...) or a file in its default app, or start a program by name (e.g. firefox, google-chrome, nautilus) with optional args.",
    parameters: object({ target: { type: "string" }, args: { type: "array", items: { type: "string" } } }, ["target"]),
  },
];

export interface DesktopOptions {
  /** Where screenshots are written. */
  screensDir: string;
  runner?: DesktopRunner;
  /** For tests: what a delay waits on. */
  sleep?: (ms: number) => Promise<void>;
}

/** The one desktop of the machine the daemon runs on, shared by every board. */
export class Desktop {
  readonly #screensDir: string;
  readonly #runner: DesktopRunner;
  readonly #sleep: (ms: number) => Promise<void>;
  #enabled = false;
  #display: string | undefined;
  #holder: { key: string; label: string } | null = null;
  readonly #shots = new Map<string, Shot>();
  readonly #files = new Map<string, string[]>();
  #count = 0;

  constructor(o: DesktopOptions) {
    this.#screensDir = o.screensDir;
    this.#runner = o.runner ?? processRunner;
    this.#sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** From the config (`[desktop]`), read again before each use. */
  configure(c: { enabled: boolean; display?: string }): void {
    this.#enabled = c.enabled;
    this.#display = c.display;
  }

  /** Why the desktop cannot be used now, or null when it can. */
  unavailable(): string | null {
    if (!this.#enabled) return "desktop control is off: add [desktop] enabled = true to ~/.daemon/config.toml";
    if ((this.#display ?? process.env["DISPLAY"] ?? "") === "") {
      return 'the daemon has no X display: start it from your desktop session, or set [desktop] display = ":0"';
    }
    return null;
  }

  /** Who holds the desktop, e.g. "@w1 on b3", or null. */
  get holder(): string | null {
    return this.#holder?.label ?? null;
  }

  /** Gives the desktop back (the holder's run ended). Harmless when `key` does not hold it. */
  release(key: string): void {
    if (this.#holder?.key === key) this.#holder = null;
    this.#shots.delete(key);
  }

  /** Runs one desktop tool as `key` (one member of one board), taking the desktop if it is free. */
  async act(key: string, label: string, name: DesktopToolName, rawArgs: unknown): Promise<string> {
    const why = this.unavailable();
    if (why !== null) throw new DesktopError("EINVALID", why);
    const parsed = DESKTOP_ARGS[name].safeParse(rawArgs ?? {});
    if (!parsed.success) throw new DesktopError("EINVALID", `${name}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ")}`);
    if (this.#holder !== null && this.#holder.key !== key) {
      throw new DesktopError("EBUSY", `the desktop is in use by ${this.#holder.label}; it is free again when that run ends. Report this to whoever briefed you, or try again later.`);
    }
    this.#holder = { key, label };
    const a = parsed.data as Record<string, unknown>;
    switch (name) {
      case "desktop_screenshot":
        return this.#screenshot(key, a as z.infer<(typeof DESKTOP_ARGS)["desktop_screenshot"]>);
      case "desktop_windows": {
        const wins = await this.#windows();
        return wins.length === 0 ? "(no windows)" : wins.map((w) => `${w.id}  ${w.width}x${w.height}+${w.x}+${w.y}  ${w.title}`).join("\n");
      }
      case "desktop_focus": {
        const w = await this.#window(a["window"] as string);
        await this.#run("wmctrl", ["-ia", w.id]);
        return `focused ${w.id} ${w.title}`;
      }
      case "desktop_click": {
        const c = a as z.infer<(typeof DESKTOP_ARGS)["desktop_click"]>;
        const p = this.#toScreen(key, c.x, c.y);
        const button = c.button === "right" ? "3" : c.button === "middle" ? "2" : "1";
        await this.#run("xdotool", ["mousemove", String(p.x), String(p.y), "click", ...(c.double === true ? ["--repeat", "2", "--delay", "80"] : []), button]);
        return `${c.double === true ? "double-" : ""}clicked ${c.button ?? "left"} at (${c.x}, ${c.y}) of the screenshot. Take a new screenshot to see what changed.`;
      }
      case "desktop_scroll": {
        const s = a as z.infer<(typeof DESKTOP_ARGS)["desktop_scroll"]>;
        const p = this.#toScreen(key, s.x, s.y);
        const n = s.amount ?? 3;
        await this.#run("xdotool", ["mousemove", String(p.x), String(p.y), "click", "--repeat", String(n), "--delay", "40", s.direction === "up" ? "4" : "5"]);
        return `scrolled ${s.direction} ${n} at (${s.x}, ${s.y})`;
      }
      case "desktop_type": {
        const text = a["text"] as string;
        await this.#run("xdotool", ["type", "--delay", "12", "--", text]);
        return `typed ${text.length} characters`;
      }
      case "desktop_key": {
        const keys = (a["keys"] as string).trim().split(/\s+/);
        const bad = keys.find((k) => !/^[A-Za-z0-9_]+(\+[A-Za-z0-9_]+)*$/.test(k));
        if (bad !== undefined) throw new DesktopError("EINVALID", `"${bad}" is not a key: use names like Return, Tab, Escape, ctrl+l, alt+F4`);
        await this.#run("xdotool", ["key", "--clearmodifiers", "--", ...keys]);
        return `pressed ${keys.join(" ")}`;
      }
      case "desktop_open":
        return this.#open(a["target"] as string, (a["args"] as string[] | undefined) ?? []);
    }
  }

  #env(): NodeJS.ProcessEnv {
    const display = this.#display ?? process.env["DISPLAY"];
    return { ...process.env, ...(display !== undefined ? { DISPLAY: display } : {}) };
  }

  async #run(command: string, args: readonly string[]): Promise<string> {
    const r = await this.#runner.run(command, args, this.#env());
    if (r.code !== 0) {
      const said = r.stderr.trim().split("\n").slice(-3).join(" ");
      const missing = r.code === 127 || /ENOENT/.test(said) ? ` (is ${command} installed?)` : "";
      throw new DesktopError("EFAILED", `${command} failed${missing}${said !== "" ? `: ${said}` : ""}`);
    }
    return r.stdout;
  }

  async #windows(): Promise<Window[]> {
    return parseWindows(await this.#run("wmctrl", ["-lG"]));
  }

  async #window(ref: string): Promise<Window> {
    const wins = await this.#windows();
    const byId = wins.find((w) => w.id === ref.toLowerCase());
    if (byId !== undefined) return byId;
    const hits = wins.filter((w) => w.title.toLowerCase().includes(ref.toLowerCase()));
    if (hits.length === 1) return hits[0]!;
    if (hits.length === 0) throw new DesktopError("EINVALID", `no window matches "${ref}"; desktop_windows lists them`);
    throw new DesktopError("EINVALID", `"${ref}" matches ${hits.length} windows; use an id:\n${hits.map((w) => `${w.id}  ${w.title}`).join("\n")}`);
  }

  async #screenshot(key: string, a: z.infer<(typeof DESKTOP_ARGS)["desktop_screenshot"]>): Promise<string> {
    if (a.delay_ms !== undefined && a.delay_ms > 0) await this.#sleep(a.delay_ms);
    const monitors = parseMonitors(await this.#run("xrandr", ["--listmonitors"]));
    let origin: Rect;
    let what: string;
    if (a.window !== undefined) {
      const w = await this.#window(a.window);
      origin = w;
      what = `window ${w.id} "${w.title}"`;
    } else if (a.monitor !== undefined) {
      const m = monitors.find((x) => x.index === a.monitor);
      if (m === undefined) throw new DesktopError("EINVALID", `no monitor ${a.monitor}; there are ${monitors.map((x) => x.index).join(", ")}`);
      origin = m;
      what = `monitor ${m.index}`;
    } else {
      const m = monitors.find((x) => x.primary) ?? monitors[0];
      if (m === undefined) throw new DesktopError("EFAILED", "xrandr listed no monitors");
      origin = m;
      what = `monitor ${m.index} (main)`;
    }
    const scale = shotScale(origin);
    const width = Math.max(1, Math.round(origin.width * scale));
    const height = Math.max(1, Math.round(origin.height * scale));
    mkdirSync(this.#screensDir, { recursive: true, mode: 0o700 });
    const file = join(this.#screensDir, `${key.replace(/[^a-z0-9_-]/gi, "-")}-${++this.#count}.png`);
    await this.#run("import", [
      "-window",
      "root",
      "-crop",
      `${origin.width}x${origin.height}+${origin.x}+${origin.y}`,
      "+repage",
      "-resize",
      `${width}x${height}!`,
      `png:${file}`,
    ]);
    if (!existsSync(file)) throw new DesktopError("EFAILED", "import wrote no screenshot");
    this.#shots.set(key, { origin, scale, width, height });
    this.#keep(key, file);
    const others = monitors.length > 1 ? `\nMonitors: ${monitors.map((m) => `${m.index}${m.primary ? " (main)" : ""} ${m.width}x${m.height}`).join(", ")}.` : "";
    return `Saved ${file}: ${what}, ${width}x${height} px. Look at the image; click and scroll coordinates are its pixels.${others}`;
  }

  #keep(key: string, file: string): void {
    const files = this.#files.get(key) ?? [];
    files.push(file);
    while (files.length > SHOTS_KEPT) {
      try {
        unlinkSync(files.shift()!);
      } catch {
        // gone already
      }
    }
    this.#files.set(key, files);
  }

  #toScreen(key: string, x: number, y: number): { x: number; y: number } {
    const s = this.#shots.get(key);
    if (s === undefined) throw new DesktopError("EINVALID", "take a desktop_screenshot first: coordinates are pixels of your latest screenshot");
    if (x > s.width || y > s.height) throw new DesktopError("EINVALID", `(${x}, ${y}) is outside your latest screenshot, which is ${s.width}x${s.height}`);
    return { x: s.origin.x + Math.round(x / s.scale), y: s.origin.y + Math.round(y / s.scale) };
  }

  async #open(target: string, args: readonly string[]): Promise<string> {
    if (/^(https?|file):\/\//i.test(target) || (isAbsolute(target) && existsSync(target))) {
      if (args.length > 0) throw new DesktopError("EINVALID", "args go with a program, not a web address or file");
      this.#runner.launch("xdg-open", [target], this.#env());
      return `opened ${target}. Take a screenshot (delay_ms helps while it loads).`;
    }
    if (!/^[A-Za-z0-9._+-]+$/.test(target)) {
      throw new DesktopError("EINVALID", `"${target}" is not a web address (https://...), an existing absolute path, or a program name`);
    }
    const found = await this.#runner.run("sh", ["-c", 'command -v -- "$1"', "sh", target], this.#env());
    if (found.code !== 0) throw new DesktopError("EINVALID", `no program "${target}" on this computer`);
    this.#runner.launch(target, args, this.#env());
    return `started ${target}${args.length > 0 ? ` ${args.join(" ")}` : ""}. Take a screenshot (delay_ms helps while it starts).`;
  }
}
