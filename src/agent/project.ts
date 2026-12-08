/**
 * What a model reads besides the conversation: the environment, the project's
 * instructions, the skills it may load, the memory files, and the files a human post references
 * with `@path`.
 *
 * Every function here only reads files. The board records what they return as `context` trace
 * events, so a later replay sees exactly what the model saw, even if the files have changed.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { release } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { shellName } from "../jobs/jobs.js";

/** A file read into context is cut at this many bytes, so one large file cannot fill the window. */
export const FILE_CAP_BYTES = 20_000;

/** The standing kinds of context, in the order they are shown. Each is recorded again only when it changes. */
export const STANDING_KINDS = ["environment", "instructions", "skills", "memory"] as const;
export type StandingKind = (typeof STANDING_KINDS)[number];

export interface ProjectPlace {
  /** The member's working directory. */
  cwd: string;
  /** The board's project root; instructions are looked for from cwd up to here. */
  projectRoot: string;
  home: string;
  /** The member's own temp folder, when it has one: `TMPDIR` of the commands it runs. */
  tmp?: string;
}

export interface Skill {
  name: string;
  description: string;
  file: string;
}

/** Reads a text file, cut at FILE_CAP_BYTES; null when it is missing or unreadable. */
export function readCapped(file: string): string | null {
  let text: string;
  try {
    if (!statSync(file).isFile()) return null;
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const bytes = Buffer.byteLength(text);
  if (bytes <= FILE_CAP_BYTES) return text;
  const cut = Buffer.from(text).subarray(0, FILE_CAP_BYTES).toString("utf8");
  return `${cut}\n[... cut: ${bytes - FILE_CAP_BYTES} more bytes; read the file to see the rest]`;
}

function gitBranch(cwd: string): string | null {
  try {
    const out = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.trim() || null;
  } catch {
    return null;
  }
}

/** Where the member is and what machine it is on. The date makes it change once a day. */
export function environmentText(place: ProjectPlace, now = new Date()): string {
  const branch = gitBranch(place.cwd);
  return [
    "Environment:",
    `- working directory: ${place.cwd}`,
    `- project root: ${place.projectRoot}`,
    `- git branch: ${branch ?? "(not a git repository)"}`,
    `- platform: ${process.platform} ${release()}`,
    `- shell: ${shellName()}`,
    ...(place.tmp !== undefined ? [`- temp folder: ${place.tmp} (yours alone, and TMPDIR in every command you run: put scratch files there, not in /tmp)`] : []),
    `- today: ${now.toISOString().slice(0, 10)}`,
  ].join("\n");
}

/** The directories from the project root down to cwd, outermost first (just cwd when it is outside the root). */
function dirsRootToCwd(place: ProjectPlace): string[] {
  const root = resolve(place.projectRoot);
  const cwd = resolve(place.cwd);
  const rel = relative(root, cwd);
  if (rel.startsWith("..") || isAbsolute(rel)) return [cwd];
  const out = [root];
  let at = root;
  for (const part of rel.split(sep).filter((p) => p !== "")) {
    at = join(at, part);
    out.push(at);
  }
  return out;
}

const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md"];

/** The files Claude Code reads by itself in a directory, as a project's own instructions. */
const CLAUDE_OWN_FILES = ["CLAUDE.md", join(".claude", "CLAUDE.md"), "CLAUDE.local.md"];
/** How deep Claude Code follows `@path` imports. */
const IMPORT_DEPTH = 5;

function real(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return resolve(file);
  }
}

/**
 * The files Claude Code already gives a member working here: its own instruction files from the
 * root down to cwd, and what they import with `@path` (relative to the importing file, or `~/`),
 * by real path, so a CLAUDE.md that is a link to AGENTS.md counts too.
 */
export function claudeOwnInstructions(place: ProjectPlace): Set<string> {
  const seen = new Set<string>();
  const visit = (file: string, depth: number): void => {
    if (!existsSync(file)) return;
    const at = real(file);
    if (seen.has(at)) return;
    seen.add(at);
    if (depth >= IMPORT_DEPTH) return;
    const text = readCapped(file);
    if (text === null) return;
    // Not inside code: a fenced block or a `span` only shows an @path, it does not import it.
    const prose = text.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
    for (const m of prose.matchAll(/(?:^|\s)@([^\s]+)/g)) {
      const ref = m[1]!;
      const target = ref.startsWith("~/") ? join(place.home, ref.slice(2)) : resolve(file, "..", ref);
      try {
        if (statSync(target).isFile()) visit(target, depth + 1);
      } catch {
        // not a file: a mention, not an import
      }
    }
  };
  for (const dir of dirsRootToCwd(place)) for (const name of CLAUDE_OWN_FILES) visit(join(dir, name), 0);
  return seen;
}

/**
 * The project's instruction files, outermost first; null when there are none. For a Claude Code
 * member (`driver: "claude"`) only what Claude Code does not read by itself: every AGENTS.md that
 * no CLAUDE.md of the project is, or imports.
 */
export function instructionsText(place: ProjectPlace, driver: "daemon" | "claude" = "daemon"): string | null {
  const parts: string[] = [];
  const own = driver === "claude" ? claudeOwnInstructions(place) : null;
  for (const dir of dirsRootToCwd(place)) {
    for (const name of own === null ? INSTRUCTION_FILES : ["AGENTS.md"]) {
      const file = join(dir, name);
      if (own !== null && own.has(real(file))) continue;
      const text = readCapped(file);
      if (text !== null && text.trim() !== "") parts.push(`--- ${file} ---\n${text.trim()}`);
    }
  }
  if (parts.length === 0) return null;
  return ["Project instructions (follow them; deeper files win where they disagree):", "", ...parts].join("\n");
}

/** `name:` and `description:` from a SKILL.md's frontmatter, or the folder name and first line. */
function skillHeader(file: string, folder: string): { name: string; description: string } {
  const text = readCapped(file) ?? "";
  let name = folder;
  let description = "";
  const fm = /^---\n([\s\S]*?)\n---/.exec(text);
  if (fm) {
    for (const line of fm[1]!.split("\n")) {
      const m = /^(name|description):\s*(.*)$/.exec(line);
      if (m) {
        const value = m[2]!.trim().replace(/^["']|["']$/g, "");
        if (m[1] === "name" && value !== "") name = value;
        if (m[1] === "description") description = value;
      }
    }
  }
  if (description === "") {
    const body = fm ? text.slice(fm[0].length) : text;
    description = body.split("\n").find((l) => l.trim() !== "" && !l.startsWith("#"))?.trim() ?? "";
  }
  return { name, description: description.slice(0, 300) };
}

/** Skills from `<projectRoot>/.agents/skills/<name>/SKILL.md` and `~/.daemon/skills/<name>/SKILL.md`; the project's win. */
export function findSkills(place: ProjectPlace): Skill[] {
  const dirs = [join(place.projectRoot, ".agents", "skills"), join(place.home, ".daemon", "skills")];
  const found = new Map<string, Skill>();
  for (const dir of dirs) {
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      continue;
    }
    for (const folder of entries) {
      const file = join(dir, folder, "SKILL.md");
      if (!existsSync(file)) continue;
      const { name, description } = skillHeader(file, folder);
      if (!found.has(name)) found.set(name, { name, description, file });
    }
  }
  return [...found.values()];
}

export function skillsText(place: ProjectPlace): string | null {
  const skills = findSkills(place);
  if (skills.length === 0) return null;
  return [
    "Skills you can load with the skill tool when a task matches one:",
    ...skills.map((s) => `- ${s.name}: ${s.description || "(no description)"}`),
  ].join("\n");
}

/** The whole SKILL.md of a skill by name, or an explanation the model can act on. */
export function loadSkill(place: ProjectPlace, name: string): { text: string; found: boolean } {
  const skills = findSkills(place);
  const skill = skills.find((s) => s.name === name);
  if (skill === undefined) {
    const names = skills.map((s) => s.name).join(", ") || "none";
    return { text: `ENOTFOUND: no skill "${name}"; available: ${names}`, found: false };
  }
  return { text: readCapped(skill.file) ?? `ENOTFOUND: ${skill.file} could not be read`, found: true };
}

/** The user's and the project's MEMORY.md files; null when neither exists. */
export function memoryText(place: ProjectPlace): string | null {
  const files = [join(place.home, ".daemon", "memory", "MEMORY.md"), join(place.projectRoot, ".agents", "memory", "MEMORY.md")];
  const parts: string[] = [];
  for (const file of files) {
    const text = readCapped(file);
    if (text !== null && text.trim() !== "") parts.push(`--- ${file} ---\n${text.trim()}`);
  }
  if (parts.length === 0) return null;
  return ["Memory (notes kept between sessions; read the files they point to when relevant):", "", ...parts].join("\n");
}

/** Every standing context for this place, in STANDING_KINDS order; a kind with nothing to say is left out. */
export function standingContext(place: ProjectPlace, now?: Date, driver: "daemon" | "claude" = "daemon"): { kind: StandingKind; text: string }[] {
  const out: { kind: StandingKind; text: string }[] = [{ kind: "environment", text: environmentText(place, now) }];
  const instructions = instructionsText(place, driver);
  if (instructions !== null) out.push({ kind: "instructions", text: instructions });
  const skills = skillsText(place);
  if (skills !== null) out.push({ kind: "skills", text: skills });
  const memory = memoryText(place);
  if (memory !== null) out.push({ kind: "memory", text: memory });
  return out;
}

/**
 * The `@path` references in a post body: tokens after "@" that contain "/" or "." (a handle never
 * does) and name an existing file, relative to cwd or absolute (or ~/).
 */
export function findRefs(body: string, place: ProjectPlace): string[] {
  const out: string[] = [];
  for (const m of body.matchAll(/(?<![\w@])@((?:~\/|\/|\.{1,2}\/)?[\w.\-/]*[./][\w.\-/]+)/g)) {
    let raw = m[1]!.replace(/[.,;:!?)]+$/, "");
    if (raw.startsWith("~/")) raw = join(place.home, raw.slice(2));
    const file = isAbsolute(raw) ? raw : join(place.cwd, raw);
    try {
      if (statSync(file).isFile() && !out.includes(file)) out.push(file);
    } catch {
      // not a file: a plain word with a dot, like an email
    }
  }
  return out;
}

/** The referenced files of these bodies, ready to append to a wake prompt; "" when there are none. */
export function refsText(bodies: readonly string[], place: ProjectPlace): string {
  const files: string[] = [];
  for (const b of bodies) for (const f of findRefs(b, place)) if (!files.includes(f)) files.push(f);
  if (files.length === 0) return "";
  const parts = files.map((f) => `--- ${f} ---\n${readCapped(f) ?? "(unreadable)"}`);
  return ["", "Files referenced with @ in these posts:", "", ...parts].join("\n");
}

