/**
 * Tab completion: the table of command lines against the usage text and the parser, the bash script
 * driven in a real bash the way bash calls a completion function, and `daemon __complete boards`
 * through the CLI against the daemon's handler.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import { BoardHub } from "../board/hub.js";
import { BoardStore } from "../board/store.js";
import { DaemonHandler, type DaemonControl } from "../daemon/handler.js";
import { ThreadRegistry } from "../daemon/registry.js";
import { statePaths } from "../paths.js";
import { serveConnection } from "../rpc/server.js";
import { listenUnix, type UnixServer } from "../rpc/unix.js";
import { main } from "./cli.js";
import { COMMAND_LINES, COMPLETE_LIMIT_MS, bashCompletion, completeBoards, type Flag } from "./completion.js";
import { NO_DAEMON_MESSAGE } from "./connect.js";

let home: string;
let savedHome: string | undefined;

beforeEach(async () => {
  home = await mkdtemp("/tmp/daemon-compl-"); // short: a socket's path is limited to 108 bytes
  savedHome = process.env["HOME"];
  // A command that parses goes to this home's daemon, never to the user's own.
  process.env["HOME"] = home;
});

afterEach(async () => {
  if (savedHome === undefined) delete process.env["HOME"];
  else process.env["HOME"] = savedHome;
  await rm(home, { recursive: true, force: true });
});

async function cli(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** What the parser answers a command line it rejects with. */
const usageError = (message: string): { code: number; out: string; err: string } => ({ code: 2, out: "", err: `daemon: ${message}\nrun "daemon --help" for usage` });

const NOT_A_FLAG = "--definitely-not-a-flag";
/** Commands the parser takes and completion leaves out. `member-tool` is in the usage text too. */
const HIDDEN = ["member-tool", "__complete"];

const firstWord = (words: string): string => words.split(" ")[0] ?? "";
/** A flag as the table's rows write it: `--json`, `--posts=`, `--driver=daemon|claude`. */
const flagText = (f: Flag): string => (f.dir === true ? `${f.name}=<dir>` : f.values !== undefined ? `${f.name}=${f.values.join("|")}` : f.value ? `${f.name}=` : f.name);

/**
 * The command lines of `daemon --help`, read from its `daemon ...` lines: the words before the first
 * `<` or `[`, every `--flag` of the line (one followed by `<x>` takes a value, by `<dir>` a folder,
 * and one followed by `a|b` takes one of those), and which of its positionals is `<board>` (-1: none).
 */
async function usageLines(): Promise<{ words: string; flags: string[]; board: number }[]> {
  const help = await cli("--help");
  expect(help).toMatchObject({ code: 0, err: "" });
  return help.out
    .split("\n")
    .filter((l) => l.startsWith("  daemon "))
    .map((l) => {
      const text = l.trim().slice("daemon ".length);
      // From "(" on it is a note. A note may name a flag again, so flags are read from the whole line.
      const usage = text.split("(")[0] ?? "";
      const flags = new Map<string, string>();
      for (const [, name = "", value] of text.matchAll(/(--[a-z][a-z-]*)(?: (<[^>]*>|[a-z]+(?:\|[a-z]+)+(?=\])))?/g)) {
        if (!flags.has(name)) flags.set(name, value === undefined ? name : value === "<dir>" ? `${name}=<dir>` : value.startsWith("<") ? `${name}=` : `${name}=${value}`);
      }
      // Without its optional parts, what is left in <> are the positionals.
      let bare = usage;
      while (/\[[^\][]*\]/.test(bare)) bare = bare.replace(/\[[^\][]*\]/g, "");
      const board = bare.split(/\s+/).filter((t) => t.includes("<")).indexOf("<board>");
      return { words: (usage.split(/[<[]/)[0] ?? "").trim(), flags: [...flags.values()], board };
    });
}

describe("the table of command lines", () => {
  it("is the usage text's: every command line, its flags and its board, and no other", async () => {
    const usage = await usageLines();
    const table = COMMAND_LINES.map((l) => ({ words: l.words.join(" "), flags: l.flags.map(flagText), board: l.board ?? -1 }));
    expect(table).toEqual(usage.filter((u) => !HIDDEN.includes(firstWord(u.words))));
    // The hidden commands: the usage text has one of the two, the table neither.
    expect(usage.map((u) => firstWord(u.words)).filter((w) => HIDDEN.includes(w))).toEqual(["member-tool"]);
    expect(table.filter((t) => HIDDEN.includes(firstWord(t.words)))).toEqual([]);
  });

  /**
   * Every flag the parser declares, with its kind: the `["--flag", "bool"]` and `["--flag",
   * "value"]` pairs of the maps that `cli.ts` hands `scanArgs`, read from its source.
   */
  const parserFlags = (): Map<string, Set<string>> => {
    const source = readFileSync(join(import.meta.dirname, "cli.ts"), "utf8");
    const found = new Map<string, Set<string>>();
    for (const [, name = "", kind = ""] of source.matchAll(/\["(--[a-z][a-z-]*)", "(bool|value)"\]/g)) found.set(name, (found.get(name) ?? new Set()).add(kind));
    return found;
  };

  it("has every flag the parser declares, as the kind it is declared", () => {
    const declared = parserFlags();
    // The parser is read the right way: it has far more than a few, and every scan is given a map.
    expect(declared.size).toBeGreaterThan(20);
    const inTable = new Map<string, Set<string>>();
    for (const l of COMMAND_LINES) for (const f of l.flags) inTable.set(f.name, (inTable.get(f.name) ?? new Set()).add(f.value ? "value" : "bool"));
    expect([...declared].map(([name, kinds]) => [name, [...kinds].sort()]).sort()).toEqual([...inTable].map(([name, kinds]) => [name, [...kinds].sort()]).sort());
  });

  it.each(COMMAND_LINES.map((l) => [l.words.join(" "), l] as const))("daemon %s: the parser knows the command, takes each of its flags and no other", async (words, l) => {
    // Every probe ends with a flag no command has, so the parser stops there and nothing runs.
    const unknown = usageError(`unknown flag ${NOT_A_FLAG}`);
    expect(await cli(...l.words, NOT_A_FLAG)).toEqual(unknown);
    for (const f of l.flags) {
      // A flag the parser does not have is named in the error instead. So is one of the other kind:
      // `--flag=x` "takes no value", and a flag before another flag "needs a value".
      expect(await cli(...l.words, f.value ? `${f.name}=x` : f.name, NOT_A_FLAG), f.name).toEqual(unknown);
    }
    // No other: every other flag the parser declares anywhere is refused here. The parser reads a
    // flag wherever it stands, so `setup` takes what `setup claude` takes: the flags of a longer
    // command line of the same words are this one's too.
    const own = new Set(COMMAND_LINES.filter((other) => other === l || other.words.join(" ").startsWith(`${words} `)).flatMap((other) => other.flags.map((f) => f.name)));
    for (const name of parserFlags().keys()) {
      if (!own.has(name)) expect(await cli(...l.words, name, NOT_A_FLAG), name).toEqual(usageError(`unknown flag ${name}`));
    }
    if (l.board !== undefined) {
      const before = Array.from({ length: l.board }, () => "x");
      expect(await cli(...l.words, ...before, "not-a-board")).toEqual(usageError("not a board id: not-a-board"));
    }
  });

  it("gives --driver the values the parser takes, and the parser refuses any other", async () => {
    // The parser checks a value after the positionals, so each line is given the ones it needs.
    const positionals: Record<string, string[]> = { "board new": [], "member add": ["b1", "w1"] };
    const closed = COMMAND_LINES.flatMap((l) => l.flags.filter((f) => f.values !== undefined).map((f) => ({ words: l.words, name: f.name, values: f.values ?? [] })));
    expect(closed.map((c) => `${c.words.join(" ")} ${c.name}=${c.values.join("|")}`)).toEqual(["board new --driver=daemon|claude", "member add --driver=daemon|claude"]);
    for (const c of closed) {
      const args = [...c.words, ...(positionals[c.words.join(" ")] ?? [])];
      // A value the parser takes: the command goes on to the daemon, and this home has none.
      for (const value of c.values) expect(await cli(...args, c.name, value), value).toEqual({ code: 2, out: "", err: NO_DAEMON_MESSAGE });
      expect(await cli(...args, c.name, "other")).toEqual(usageError(`${c.name} is ${c.values.join(" or ")}, not other`));
    }
  });

  it("holds only plain words, so the script needs to quote none", () => {
    for (const l of COMMAND_LINES) {
      for (const word of l.words) expect(word).toMatch(/^[a-z]+$/);
      for (const f of l.flags) {
        expect(f.name).toMatch(/^--[a-z]+(-[a-z]+)*$/);
        for (const value of f.values ?? []) expect(value).toMatch(/^[a-z]+$/);
      }
    }
  });

  it("thread reads its flags wherever they stand, as the other commands do", async () => {
    // Completion offers --json from `daemon thread` on. Taken: the command goes on to the daemon.
    expect(await cli("thread", "--json", "t1", "show")).toEqual({ code: 2, out: "", err: NO_DAEMON_MESSAGE });
    expect(await cli("thread", "t1", "show", "--json")).toEqual({ code: 2, out: "", err: NO_DAEMON_MESSAGE });
    expect(await cli("thread", "t1", "show", "more")).toEqual(usageError("unexpected argument more"));
  });
});

describe("daemon completion", () => {
  it("bash prints the script", async () => {
    const r = await cli("completion", "bash");
    expect(r).toEqual({ code: 0, out: bashCompletion(), err: "" });
    expect(r.out.split("\n").at(-1)).toBe("complete -F _daemon daemon");
  });

  it.each([
    [[], "completion needs a shell: bash"],
    [["zsh"], "unknown completion shell zsh: the only one is bash"],
    [["bash", "more"], "unexpected argument more"],
  ])("%j is a usage error", async (args, message) => {
    expect(await cli("completion", ...args)).toEqual(usageError(message));
  });
});

/**
 * Stands for the CLI on the PATH of the bash under test. It notes each call beside itself and
 * answers the two calls the script may make: with three open boards, and with two archived ones.
 * Any other call shows up as a completion.
 */
const FAKE_DAEMON = `#!/bin/sh
echo "$*" >> "$0.calls"
[ "$*" = "__complete archived" ] && { printf '%s\\n' b7 b9; exit 0; }
[ "$*" = "__complete boards" ] || { echo "unexpected-call"; exit 1; }
printf '%s\\n' b1 b2 b12
`;

/** A CLI with no daemon to ask, were it to say so: the script must keep that out of the prompt. */
const FAILING_DAEMON = `#!/bin/sh
echo "no daemon running" >&2
exit 2
`;

/**
 * What bash does at Tab, after the script is sourced ($1): the line ($2) and the cursor at its end,
 * the line's words (the rest) and the index of the last one, then the function with the command,
 * the word the cursor is on and the one before it. Prints one reply a line.
 */
const DRIVE = [
  'source "$1"',
  'COMP_LINE=$2; COMP_POINT=${#2}; shift 2',
  'COMP_WORDS=("$@"); COMP_CWORD=$(($# - 1))',
  '_daemon daemon "${COMP_WORDS[COMP_CWORD]}" "${COMP_WORDS[COMP_CWORD-1]}"',
  'for reply in "${COMPREPLY[@]}"; do printf "%s\\n" "$reply"; done',
].join("\n");

describe("the bash script", () => {
  let script: string;

  beforeEach(() => {
    script = join(home, "daemon.bash");
    writeFileSync(script, `${bashCompletion()}\n`);
    for (const [dir, text] of [["bin", FAKE_DAEMON], ["failing", FAILING_DAEMON]] as const) {
      mkdirSync(join(home, dir));
      writeFileSync(join(home, dir, "daemon"), text);
      chmodSync(join(home, dir, "daemon"), 0o755);
    }
  });

  /** The calls of the fake `daemon` so far, one line each. */
  const calls = (): string => (existsSync(join(home, "bin", "daemon.calls")) ? readFileSync(join(home, "bin", "daemon.calls"), "utf8") : "");

  /**
   * The completions of `line` with the cursor at its end, in a new bash that has the fake `daemon`
   * of `dir` first on its PATH and no other. It must exit 0 and print nothing on stderr.
   */
  function complete(line: string, opts: { nounset?: boolean; dir?: string; words?: string[] } = {}): string[] {
    // Bash cuts the line at blanks, and at each run of = : and @, which is a piece of its own
    // (seen in an interactive bash 5.2: `--wake=@w1` is `--wake`, `=@`, `w1`). The last piece,
    // empty or not, has the cursor.
    const words = opts.words ?? line.split(" ").flatMap((w) => (w === "" ? [""] : w.split(/([=:@]+)/).filter((part) => part !== "")));
    const r = spawnSync("bash", ["--norc", "--noprofile", "-c", `${opts.nounset === true ? "set -u\n" : ""}${DRIVE}`, "bash", script, line, ...words], {
      env: { PATH: `${join(home, opts.dir ?? "bin")}:/usr/bin:/bin`, HOME: home },
      encoding: "utf8",
      timeout: 10_000,
    });
    expect({ status: r.status, stderr: r.stderr }, line).toEqual({ status: 0, stderr: "" });
    return r.stdout.split("\n").filter((l) => l !== "");
  }

  it("is valid bash (bash -n)", () => {
    const r = spawnSync("bash", ["-n", script], { env: { PATH: "/usr/bin:/bin", HOME: home }, encoding: "utf8", timeout: 10_000 });
    expect({ status: r.status, stdout: r.stdout, stderr: r.stderr }).toEqual({ status: 0, stdout: "", stderr: "" });
  });

  const BOARDS = ["b1", "b2", "b12"];
  const CASES: [line: string, replies: string[]][] = [
    // Commands and subcommands.
    ["daemon ", ["daemon", "new", "monitor", "thread", "board", "attention", "post", "search", "later", "member", "trace", "recap", "job", "backup", "setup", "notify", "doctor", "completion"]],
    ["daemon b", ["board", "backup"]],
    ["daemon backup ", ["list", "verify"]],
    ["daemon backup --", ["--out", "--keep", "--json"]],
    ["daemon attention ", ["clear"]],
    ["daemon notify ", ["test"]],
    ["daemon recap --", ["--hours", "--board", "--json"]],
    ["daemon daemon ", ["run", "status", "stop", "restart", "upgrade"]],
    ["daemon board ", ["new", "list", "archive", "restore", "show", "watch", "wait", "cost", "usage", "export", "branches", "changes", "diff", "budget", "merge", "recipe", "check", "pin", "unpin", "thread"]],
    ["daemon board export ", BOARDS],
    ["daemon board thread ", ["new", "rename", "archive"]],
    ["daemon member ", ["add", "retire"]],
    ["daemon job ", ["list", "read", "stop"]],
    ["daemon setup ", ["claude", "service"]],
    ["daemon completion ", ["bash"]],
    // Flags: of the command line being typed, and only once -- has been typed.
    ["daemon board show b1 --", ["--posts", "--json"]],
    ["daemon board show b1 --p", ["--posts"]],
    ["daemon board show --", ["--posts", "--json"]],
    ["daemon board show b1 -", []],
    ["daemon board show b1 ", []],
    ["daemon member add b1 w1 --", ["--model", "--driver", "--lead", "--owner", "--worktree", "--repo", "--desktop"]],
    ["daemon setup claude --", ["--remove"]],
    ["daemon thread --", ["--json"]],
    ["daemon thread t1 show --", ["--json"]],
    ["daemon board --", []],
    ["daemon daemon run --", []],
    // A bare -- ends the flags: nothing that looks like one is offered after it.
    ["daemon board show b1 -- --", []],
    ["daemon board show -- --", []],
    ["daemon post b1 -- --", []],
    ["daemon post b1 -- ", []],
    // Board ids, where the command takes a board.
    ["daemon post ", BOARDS],
    ["daemon board show ", BOARDS],
    ["daemon board thread new ", BOARDS],
    ["daemon post b1", ["b1", "b12"]],
    ["daemon post b2", ["b2"]],
    ["daemon post b3", []],
    ["daemon post -- ", BOARDS],
    ["daemon post --pin ", BOARDS],
    ["daemon post b1 ", []],
    ["daemon board list ", []],
    ["daemon new ", []],
    // A flag's value: a closed set is offered, any other value is the user's to type.
    ["daemon board new --driver ", ["daemon", "claude"]],
    ["daemon board new --driver c", ["claude"]],
    ["daemon board new --driver=", ["daemon", "claude"]],
    ["daemon board new --driver=d", ["daemon"]],
    ["daemon member add b1 w1 --driver ", ["daemon", "claude"]],
    ["daemon board new --title ", []],
    ["daemon board show --posts ", []],
    ["daemon board show --posts 5 ", BOARDS],
    ["daemon board show --posts=5 ", BOARDS],
    // board restore is for an archived board: those are offered, and no open one.
    ["daemon board restore ", ["b7", "b9"]],
    ["daemon board restore b", ["b7", "b9"]],
    ["daemon board restore b9", ["b9"]],
    ["daemon board restore b1", []],
    ["daemon board archive ", BOARDS],
    // Bash cuts a value at : and @ too. It is still one argument, so the board comes after it.
    ["daemon member add --model openrouter/x/y:free ", BOARDS],
    ["daemon member add --model=openrouter/x/y:free ", BOARDS],
    ["daemon post --wake @w1 ", BOARDS],
    ["daemon post --wake=@w1 ", BOARDS],
    ["daemon post --wake @w1 b1", ["b1", "b12"]],
    ["daemon post --wake @w1 b1 ", []],
    ["daemon post --wake=@w1 b1 --", ["--thread", "--wake", "--pin", "--supersedes", "--in", "--at", "--every"]],
    ["daemon later ", ["cancel"]],
    ["daemon later cancel ", ["b1", "b2", "b12"]],
    ["daemon post b1 -- a:b --", []],
    ["daemon board new --title a:b --driver ", ["daemon", "claude"]],
    ["daemon board new --title=a:b --driver=c", ["claude"]],
    // The cursor inside an argument cut at : or @: a reply would replace its last piece only.
    ["daemon post @b", []],
    ["daemon post x:b", []],
    ["daemon post x:", []],
    ["daemon board new --driver=x:c", []],
    ["daemon board new --driver x:c", []],
    // An unknown command, and the hidden ones, complete nothing.
    ["daemon bogus ", []],
    ["daemon bogus --", []],
    ["daemon bogus board ", []],
    ["daemon member-tool ", []],
    ["daemon __complete ", []],
  ];

  describe.each([
    ["bash", false],
    ["bash with set -u", true],
  ])("in %s", (_name, nounset) => {
    it.each(CASES)("completes %j", (line, replies) => {
      expect(complete(line, { nounset })).toEqual(replies);
    });
  });

  describe.each([
    ["bash", false],
    ["bash with set -u", true],
  ])("a folder's value in %s", (_name, nounset) => {
    let work: string;

    beforeEach(() => {
      work = join(home, "work");
      for (const dir of ["alpha", "alto beta", "gamma"]) mkdirSync(join(work, dir), { recursive: true });
      writeFileSync(join(work, "afile"), "");
    });

    it.each([
      ["daemon new --cwd", " "],
      ["daemon new --cwd", "="],
      ["daemon board new --cwd", " "],
      ["daemon member add b1 w1 --worktree --repo", " "],
      ["daemon member add --repo", "="],
    ])("%s%sis completed with folder names, and no file's", (words, sep) => {
      expect(complete(`${words}${sep}${work}/a`, { nounset }).sort()).toEqual([`${work}/alpha`, `${work}/alto beta`]);
      expect(complete(`${words}${sep}${work}/g`, { nounset })).toEqual([`${work}/gamma`]);
      expect(complete(`${words}${sep}${work}/af`, { nounset })).toEqual([]);
      expect(complete(`${words}${sep}${work}/`, { nounset }).sort()).toEqual([`${work}/alpha`, `${work}/alto beta`, `${work}/gamma`]);
    });

    it("the word after the folder is the command's next argument again", () => {
      expect(complete(`daemon member add --repo ${work}/alpha `, { nounset })).toEqual(BOARDS);
      expect(complete(`daemon board new --cwd ${work}/alpha --`, { nounset })).toEqual(["--cwd", "--model", "--driver", "--title", "--recipe", "--no-lead"]);
    });

    it("no other flag's value is completed with a folder", () => {
      expect(complete(`daemon new --model ${work}/a`, { nounset })).toEqual([]);
      expect(complete(`daemon board new --title ${work}/a`, { nounset })).toEqual([]);
    });
  });

  it("asks the daemon only for a board id, once a Tab", () => {
    complete("daemon board ");
    complete("daemon board show b1 --");
    complete("daemon board new --driver ");
    complete(`daemon new --cwd ${home}/`);
    expect(calls()).toBe("");
    complete("daemon post ");
    expect(calls()).toBe("__complete boards\n");
    complete("daemon board restore ");
    expect(calls()).toBe("__complete boards\n__complete archived\n");
  });

  it("offers nothing for words that are not the line's", () => {
    // Bash never hands it such words. Were it to, the script could not tell the arguments apart.
    expect(complete("daemon post ", { words: ["daemon", "past", ""] })).toEqual([]);
    expect(complete("daemon post ", { words: ["daemon", "past", ""], nounset: true })).toEqual([]);
    expect(calls()).toBe("");
  });

  it("reads the line up to the cursor's word, whatever follows it", () => {
    // The cursor on `b` of "daemon post b --pin hello": the words after it are not arguments yet.
    const drive = DRIVE.replace("COMP_CWORD=$(($# - 1))", "COMP_CWORD=2");
    const r = spawnSync("bash", ["--norc", "--noprofile", "-c", drive, "bash", script, "daemon post b --pin hello", "daemon", "post", "b", "--pin", "hello"], {
      env: { PATH: `${join(home, "bin")}:/usr/bin:/bin`, HOME: home },
      encoding: "utf8",
      timeout: 10_000,
    });
    expect({ status: r.status, stderr: r.stderr, stdout: r.stdout }).toEqual({ status: 0, stderr: "", stdout: "b1\nb2\nb12\n" });
  });

  it("offers no board and prints nothing when the daemon command fails", () => {
    expect(complete("daemon post ", { dir: "failing" })).toEqual([]);
    expect(complete("daemon post ", { dir: "failing", nounset: true })).toEqual([]);
  });
});

describe("daemon __complete", () => {
  const silent = { code: 0, out: "", err: "" };

  describe("with a daemon", () => {
    let fake: FakeModel;
    let store: BoardStore;
    let hub: BoardHub;
    let server: UnixServer;

    beforeEach(async () => {
      const paths = statePaths(home);
      await mkdir(paths.stateDir, { recursive: true });
      fake = await startFakeModel();
      store = BoardStore.open(paths.db);
      hub = new BoardHub({ ...NO_WAKE_DELAY, store, paths, logMessage: () => {}, resolveModel: () => ({ id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" }) });
      const control: DaemonControl = { info: { version: "t", build: "t", pid: 1, started_ms: Date.now() }, connections: 0, stopping: false, shutdown: () => {} };
      const handler = new DaemonHandler({ registry: new ThreadRegistry({ paths, logMessage: () => {} }), control, boards: { hub, store } });
      server = await listenUnix(paths.socket, (socket) => void serveConnection(socket, handler));
    });

    afterEach(async () => {
      await server.close();
      await hub.interruptAll();
      hub.closeAll();
      store.close();
      await fake.close();
    });

    it("boards prints the ids of the open boards, one a line, and not the archived ones", async () => {
      expect(await cli("__complete", "boards")).toEqual(silent);
      for (let i = 0; i < 3; i++) hub.create({ cwd: home, lead: false });
      expect(await cli("board", "archive", "b2")).toMatchObject({ code: 0, err: "" });
      expect(await cli("__complete", "boards")).toEqual({ code: 0, out: "b1\nb3", err: "" });
    });

    it("archived prints the ids of the archived boards, and not the open ones", async () => {
      for (let i = 0; i < 3; i++) hub.create({ cwd: home, lead: false });
      expect(await cli("__complete", "archived")).toEqual(silent);
      expect(await cli("board", "archive", "b2")).toMatchObject({ code: 0, err: "" });
      expect(await cli("__complete", "archived")).toEqual({ code: 0, out: "b2", err: "" });
      expect(await cli("board", "restore", "b2")).toMatchObject({ code: 0, err: "" });
      expect(await cli("__complete", "archived")).toEqual(silent);
    });

    it("prints nothing and exits 0 for anything else", async () => {
      hub.create({ cwd: home, lead: false });
      expect(await cli("__complete")).toEqual(silent);
      expect(await cli("__complete", "members")).toEqual(silent);
    });
  });

  it("boards prints nothing and exits 0 with no daemon", async () => {
    expect(await cli("__complete", "boards")).toEqual(silent);
  });

  it("boards prints nothing and exits 0 when the daemon hangs up", async () => {
    const paths = statePaths(home);
    await mkdir(paths.stateDir, { recursive: true });
    let connections = 0;
    const server = await listenUnix(paths.socket, (socket) => {
      connections++;
      socket.destroy();
    });
    try {
      expect(await cli("__complete", "boards")).toEqual(silent);
      // It was asked once: nothing is tried again.
      expect(connections).toBe(1);
    } finally {
      await server.close();
    }
  });

  it("boards hangs up on a daemon that takes the connection and never answers", async () => {
    const paths = statePaths(home);
    await mkdir(paths.stateDir, { recursive: true });
    let connections = 0;
    let hungUp: () => void = () => {};
    const closed = new Promise<void>((resolve) => (hungUp = resolve));
    const server = await listenUnix(paths.socket, (socket) => {
      connections++;
      // The server's sockets stay open for writing after the other side has ended: close it then.
      socket.on("end", () => {
        socket.destroy();
        hungUp();
      });
      socket.resume(); // reads the handshake and says nothing
    });
    try {
      const out: string[] = [];
      const err: string[] = [];
      const started = performance.now();
      // With no limit this call would never return, and the test would end at its own time limit.
      expect(await completeBoards(paths, { out: (l) => out.push(l), err: (l) => err.push(l) }, 150)).toBe(0);
      expect(performance.now() - started).toBeGreaterThanOrEqual(140);
      expect({ out, err }).toEqual({ out: [], err: [] });
      await closed;
      expect(connections).toBe(1);
      // The limit the command itself runs with keeps a press of Tab short.
      expect(COMPLETE_LIMIT_MS).toBe(2_000);
    } finally {
      await server.close();
    }
  });
});
