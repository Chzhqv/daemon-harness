/**
 * Tab completion for the `daemon` command. One table lists every command line the CLI takes: its
 * words, its flags, and which positional is a board id. `daemon completion bash` prints a script
 * written from the table. `completion.test.ts` holds the table to the usage text and to the parser:
 * a command line or a flag of the usage text, and a flag of the parser, cannot change without the
 * table. (A command that the parser alone takes, named in neither, is what it cannot see.) A board
 * id is read when Tab is pressed, through the hidden `daemon __complete boards` or, for `board
 * restore`, `daemon __complete archived`.
 */
import type { StatePaths } from "../paths.js";
import { formatBoardId } from "../proto/board.js";
import type { Output } from "./commands.js";
import { openSession } from "./connect.js";
import { connectUnix } from "../rpc/unix.js";

/** How long `daemon __complete boards` waits for the daemon's answer. */
export const COMPLETE_LIMIT_MS = 2_000;

export interface Flag {
  /** As typed: `--json`. */
  name: string;
  /** Whether it takes a value, as `--posts 5`. */
  value: boolean;
  /** The only values it takes, when the parser refuses every other one. */
  values?: readonly string[];
  /** Its value is a folder, as `--cwd <dir>`: Tab completes folder names there. */
  dir?: true;
}

export interface CommandLine {
  /** The words that choose it: `board`, `show`. */
  words: readonly string[];
  /** Its flags, in the order of the usage text. */
  flags: readonly Flag[];
  /** Which positional is a board id, counted from 0. Left out when none is. */
  board?: number;
  /** That board is an archived one (`board restore`): the others are not offered. */
  archived?: true;
}

/** What `daemon __complete <what>` can list: the boards that are open, or the archived ones. */
export type BoardSet = "boards" | "archived";

/**
 * One row of the table. `words` are separated by spaces, and so are `flags`: `--json` takes
 * nothing, `--posts=` takes a value, `--driver=daemon|claude` takes one of those, and
 * `--cwd=<dir>` takes a folder.
 */
function line(words: string, flags = ""): CommandLine {
  return {
    words: words.split(" "),
    flags: flags.split(" ").filter((text) => text !== "").map((text) => {
      const [name = "", values] = text.split("=");
      if (values === undefined) return { name, value: false };
      if (values === "<dir>") return { name, value: true, dir: true };
      return values === "" ? { name, value: true } : { name, value: true, values: values.split("|") };
    }),
  };
}

/** A row whose first positional is a board id. */
function onBoard(words: string, flags = ""): CommandLine {
  return { ...line(words, flags), board: 0 };
}

/**
 * Every command line of `daemon --help`, in its order. The hidden ones (`member-tool`,
 * `__complete`) are not here, so they are not completed.
 */
export const COMMAND_LINES: readonly CommandLine[] = [
  line("daemon run"),
  line("daemon status", "--json"),
  line("daemon stop", "--force"),
  line("daemon restart", "--force"),
  line("daemon upgrade", "--now --wait= --always"),
  line("new", "--cwd=<dir> --model= --follow --json"),
  line("monitor", "--after= --json"),
  line("thread", "--json"),
  line("board new", "--cwd=<dir> --model= --driver=daemon|claude --title= --recipe= --no-lead"),
  line("board list", "--all --json"),
  onBoard("board archive"),
  { ...onBoard("board restore"), archived: true },
  onBoard("board show", "--posts= --json"),
  onBoard("board watch", "--after= --json --no-follow"),
  onBoard("board wait", "--timeout="),
  onBoard("board cost", "--json"),
  line("board usage", "--days= --json"),
  onBoard("board export", "--out= --force"),
  onBoard("board branches", "--json"),
  onBoard("board changes", "--json"),
  onBoard("board diff", "--json"),
  onBoard("board budget"),
  onBoard("board merge"),
  onBoard("board recipe"),
  onBoard("board check", "--timeout="),
  onBoard("board pin"),
  onBoard("board unpin"),
  onBoard("board thread new", "--title= --participants="),
  onBoard("board thread rename", "--title="),
  onBoard("board thread archive", "--unarchive"),
  line("attention", "--json"),
  line("attention clear"),
  onBoard("post", "--thread= --wake= --pin --supersedes= --in= --at= --every="),
  line("search", "--board= --author= --since= --limit= --all --json"),
  line("later", "--json"),
  onBoard("later cancel"),
  onBoard("member add", "--model= --driver=daemon|claude --lead --owner= --worktree --repo=<dir> --desktop"),
  onBoard("member retire"),
  onBoard("trace", "--after= --json --follow"),
  line("recap", "--hours= --board= --json"),
  onBoard("job list", "--all --json"),
  onBoard("job read", "--lines="),
  onBoard("job stop", "--reason="),
  line("backup", "--out=<dir> --keep= --json"),
  line("backup list", "--out=<dir> --json"),
  line("backup verify"),
  line("setup"),
  line("setup claude", "--remove"),
  line("setup service", "--remove"),
  line("notify test"),
  line("doctor", "--json"),
  line("completion bash"),
];

/**
 * The bash completion script, written from the table. It is plain bash: the only program it runs
 * is `daemon __complete boards` (or `archived`). Every variable is set before it is read, so it
 * works under `set -u`, and an empty array is read as bash 4.4 and later allow. It leaves out what
 * zsh's `bashcompinit` does not have (`mapfile`, an unquoted variable split into words);
 * `compopt`, which zsh may lack, is called for a folder only and its failure is ignored. Only bash
 * is tested.
 *
 * Bash hands the function the line cut at `=`, `:` and `@` as well as at blanks (its
 * `COMP_WORDBREAKS`): `--model a/b:free` comes as `--model`, `a/b`, `:`, `free`, and `--wake=@w1`
 * as `--wake`, `=@`, `w1`. The script first puts the pieces together again by where they stand in
 * `COMP_LINE`, so that it counts arguments as the CLI does. A reply takes the place of the last
 * piece only, so nothing is offered while the cursor is in an argument cut at `:` or `@`.
 */
export function bashCompletion(): string {
  // What may follow each run of words: after `board`, its subcommands; after nothing, the commands.
  const next = new Map<string, string[]>();
  for (const { words } of COMMAND_LINES) {
    words.forEach((word, i) => {
      const before = words.slice(0, i).join(" ");
      const known = next.get(before) ?? [];
      if (!known.includes(word)) next.set(before, [...known, word]);
    });
  }
  const lines = new Map(COMMAND_LINES.map((l) => [l.words.join(" "), l]));
  // One arm for each run of words that has something to set, in the table's order.
  const runs = new Set(["", ...COMMAND_LINES.flatMap(({ words }) => words.map((_, i) => words.slice(0, i + 1).join(" ")))]);
  const arms: string[] = [];
  for (const run of runs) {
    const l = lines.get(run);
    const flags = l?.flags ?? [];
    const valued = flags.filter((f) => f.value);
    const sets = [
      ...(next.has(run) ? [`subs=(${(next.get(run) ?? []).join(" ")})`] : []),
      ...(flags.length > 0 ? [`flags=(${flags.map((f) => f.name).join(" ")})`] : []),
      ...(valued.length > 0 ? [`valued=" ${valued.map((f) => f.name).join(" ")} "`] : []),
      ...(l?.board !== undefined ? [`board=${l.board}`] : []),
      ...(l?.archived === true ? ["which=archived"] : []),
    ];
    if (sets.length > 0) arms.push(`      "${run}") ${sets.join(" ")} ;;`);
  }
  const choices = COMMAND_LINES.flatMap((l) =>
    l.flags.flatMap((f) => {
      const at = `      "${l.words.join(" ")} ${f.name}")`;
      if (f.dir === true) return [`${at} dir=1 ;;`];
      return f.values === undefined ? [] : [`${at} offer=(${f.values.join(" ")}) ;;`];
    }),
  );

  return `# Tab completion for the daemon command, for bash 4.4 and later.
# Written by "daemon completion bash" from the CLI's table of commands. Do not edit it:
# write it again after an update.

_daemon() {
  local cur="\${COMP_WORDS[COMP_CWORD]-}" cmd="" word="" flag="" valued="" which="" board=-1 i=0 at=0 last=0 npos=0 over=0 found=0 dir=0
  local -a subs flags offer args
  offer=() args=()
  COMPREPLY=()

  # Bash cuts the line at = : and @ as well as at blanks. Its pieces, up to the one the cursor is
  # on, are put together again as they stand in the line: two with nothing between them are one
  # argument, as the CLI will get it.
  for (( i = 0; i <= COMP_CWORD; i++ )); do
    word="\${COMP_LINE:at}"
    word="\${word%%[![:space:]]*}"
    at=$((at + \${#word}))
    # Pieces that are not the line's: nothing is known about the arguments, so nothing is offered.
    [[ "\${COMP_LINE:at:\${#COMP_WORDS[i]}}" == "\${COMP_WORDS[i]}" ]] || return 0
    if (( i > 0 && \${#word} == 0 )); then
      args[\${#args[@]} - 1]+="\${COMP_WORDS[i]}"
    else
      args+=("\${COMP_WORDS[i]}")
    fi
    at=$((at + \${#COMP_WORDS[i]}))
  done
  last=$((\${#args[@]} - 1))
  i=1

  # The command's words. Each run of words is looked up, and the next word joins it while it is
  # one of its subcommands.
  while :; do
    subs=() flags=() valued="" board=-1 which=boards
    case "$cmd" in
${arms.join("\n")}
    esac
    (( i < last )) || break
    found=0
    for word in "\${subs[@]}"; do
      [[ $word == "\${args[i]}" ]] && found=1
    done
    (( found )) || break
    cmd="\${cmd:+$cmd }\${args[i]}"
    i=$((i + 1))
  done
  # A word before the cursor that is no subcommand is an argument: no subcommand follows it.
  (( i < last )) && subs=()

  # The arguments before the cursor, read as the CLI reads them: a bare -- ends the flags, a flag
  # that takes a value takes the next argument, and --flag=value is one argument.
  while (( i < last )); do
    word="\${args[i]}"
    i=$((i + 1))
    if [[ -n $flag ]]; then
      flag=""
    elif (( over )) || [[ $word != -* || $word == "-" ]]; then
      npos=$((npos + 1))
    elif [[ $word == "--" ]]; then
      over=1
    elif [[ $valued == *" $word "* ]]; then
      flag=$word
    fi
  done

  # The argument the cursor is on. As --flag=value it is that flag's value: bash gives the = as
  # a piece of its own, or the value typed so far.
  word="\${args[last]}"
  if [[ -z $flag ]] && (( over == 0 )) && [[ $word == --*=* && $valued == *" \${word%%=*} "* ]]; then
    flag="\${word%%=*}"
    word="\${word#*=}"
    [[ $cur == "=" ]] && cur=""
  fi

  if [[ $word != "$cur" ]]; then
    # The cursor is in an argument that bash cut at a : or an @. A reply would take the place of
    # its last piece only, so none is given.
    return 0
  elif [[ -n $flag ]]; then
    # The cursor is on a flag's value. A closed set of values is offered, and for a folder the
    # folder names, which bash then writes as it writes file names (a / after one, a space quoted).
    case "$cmd $flag" in
${choices.join("\n")}
    esac
    if (( dir )); then
      while IFS= read -r word; do
        COMPREPLY+=("$word")
      done < <(compgen -d -- "$cur")
      compopt -o filenames 2>/dev/null
      return 0
    fi
  elif [[ $cur == -* ]]; then
    # Flags are offered once -- has been typed, and never after a bare -- argument.
    if (( over == 0 )) && [[ $cur == --* ]]; then
      offer=("\${flags[@]}")
    fi
  elif (( npos == board )); then
    # A board id: the open boards (the archived ones, for a command on those), asked of the
    # daemon now. It prints nothing when none runs.
    offer=($(daemon __complete "$which" 2>/dev/null))
  else
    offer=("\${subs[@]}")
  fi

  for word in "\${offer[@]}"; do
    [[ $word == "$cur"* ]] && COMPREPLY+=("$word")
  done
  return 0
}

complete -F _daemon daemon`;
}

/**
 * `daemon __complete boards`: the ids of the boards that are not archived, one a line, for the
 * completion script; `daemon __complete archived`: those of the archived ones, for `board
 * restore`. It runs at every Tab on a board id, so it asks the daemon once and tries nothing
 * twice. It says nothing when that fails and still exits 0: an error would be printed into the
 * line the user is typing. A daemon that takes the connection and does not answer within
 * `limitMs` is hung up on, so a press of Tab never waits longer than that.
 */
export async function completeBoards(paths: StatePaths, output: Output, limitMs = COMPLETE_LIMIT_MS, which: BoardSet = "boards"): Promise<number> {
  try {
    const socket = await connectUnix(paths.socket);
    // Closing the socket fails the call that waits on it.
    const limit = setTimeout(() => socket.destroy(), limitMs);
    try {
      const { client } = await openSession(socket);
      try {
        const { boards } = await client.call("board.list", {});
        for (const b of boards) if ((b.archived === true) === (which === "archived")) output.out(formatBoardId(b.id));
      } finally {
        client.close();
      }
    } finally {
      clearTimeout(limit);
    }
  } catch {
    // No daemon, or it did not answer in time: there is nothing to offer.
  }
  return 0;
}
