/**
 * The `js` tool's QuickJS, pinned per build. Every `js` call starts a fresh worker thread, which loads
 * quickjs-emscripten again, so an install's `npm ci` under a running daemon would change what the
 * next call loads, or remove it for a moment. At its start the daemon copies what that worker loads
 * into `<state>/builds/<build>/quickjs/node_modules/`, and the worker loads it from there. Nothing else
 * is pinned: the rest of the daemon's code and packages are loaded once, at its start.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The packages the worker loads, copied whole. */
export const QUICKJS_PACKAGES: readonly string[] = [
  "quickjs-emscripten",
  "quickjs-emscripten-core",
  "@jitl/quickjs-ffi-types",
  // The build of QuickJS the worker runs (`getQuickJS`): its module and its WebAssembly.
  "@jitl/quickjs-wasmfile-release-sync",
];
/**
 * The other builds of QuickJS. quickjs-emscripten's entry requires each of their entries as it loads,
 * and the worker never loads more of them than that, so only these files of each are copied.
 */
export const QUICKJS_ENTRY_ONLY: readonly string[] = ["@jitl/quickjs-wasmfile-debug-sync", "@jitl/quickjs-wasmfile-release-asyncify", "@jitl/quickjs-wasmfile-debug-asyncify"];
const ENTRY_FILES = ["package.json", join("dist", "index.js")];

/** This package's own node_modules, which the packages are copied from unless a test gives another folder. */
export const PACKAGE_MODULES = fileURLToPath(new URL("../../node_modules", import.meta.url));

/** `<state>/builds`: a folder for each build, holding what it pins. */
export function buildsDir(stateDir: string): string {
  return join(stateDir, "builds");
}

/** `<state>/builds/<build>`, a `/` in the build written `_`. */
function buildDir(stateDir: string, build: string): string {
  return join(buildsDir(stateDir), build.replaceAll("/", "_"));
}

export interface QuickjsPin {
  /** The folder the worker loads quickjs-emscripten from: its node_modules hold the copy. */
  dir: string;
  /** False when the copy was there already. */
  copied: boolean;
}

/**
 * Copies what the `js` worker loads from `source`, a folder laid out as node_modules, into
 * `<state>/builds/<build>/quickjs/node_modules/`, unless that copy is there already. It is made in a
 * temporary folder and renamed into place, so a copy is whole or absent. Symbolic links are followed:
 * the copy holds files, never a link back into `source`. Throws when it cannot.
 */
export function pinQuickjs(stateDir: string, build: string, source: string = PACKAGE_MODULES): QuickjsPin {
  const home = buildDir(stateDir, build);
  const dir = join(home, "quickjs");
  mkdirSync(home, { recursive: true });
  // What a start that died while copying left behind.
  for (const name of readdirSync(home)) {
    if (name.startsWith("quickjs.") && name.endsWith(".tmp")) rmSync(join(home, name), { recursive: true, force: true });
  }
  if (existsSync(dir)) return { dir, copied: false };
  const tmp = join(home, `quickjs.${process.pid}.tmp`);
  try {
    const into = join(tmp, "node_modules");
    for (const name of QUICKJS_PACKAGES) cpSync(join(source, name), join(into, name), { recursive: true, dereference: true });
    for (const name of QUICKJS_ENTRY_ONLY) {
      for (const file of ENTRY_FILES) cpSync(join(source, name, file), join(into, name, file), { dereference: true });
    }
    renameSync(tmp, dir);
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
  return { dir, copied: true };
}

/**
 * Removes the folders of every other build under `<state>/builds`. The daemon that holds the lock
 * calls it, so no daemon of another build runs, and no member of one. Returns the builds removed.
 */
export function pruneBuilds(stateDir: string, build: string): string[] {
  const keep = buildDir(stateDir, build);
  let names: string[];
  try {
    names = readdirSync(buildsDir(stateDir));
  } catch {
    return []; // no build pinned anything yet
  }
  const removed: string[] = [];
  for (const name of names) {
    const path = join(buildsDir(stateDir), name);
    if (path === keep) continue;
    rmSync(path, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}
