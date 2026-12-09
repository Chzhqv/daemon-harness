import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const VERSION = "0.1.0";

/** The package root: src/ and dist/ both sit directly under it. */
const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** What `npm run build` writes once its compile has succeeded (scripts/stamp-build.mjs). */
const BUILD_FILE = join(PACKAGE_ROOT, "dist", "build.json");

/** An id names a folder under the state folder's `builds/`. */
const BUILD_ID = /^[0-9A-Za-z.+-]{1,80}$/;

let cachedBuild: string | undefined;

/**
 * The id of the build: what `npm run build` wrote into `<package root>/dist/build.json`, the same file
 * from src/ and from dist/. It is `<version>+<rev>`, with `.dirty-<hash>` when the tree it built
 * differed from HEAD. A missing, unreadable or invalid file gives VERSION alone. Never throws.
 *
 * It is read once per process and kept. The daemon's first call is its start line, before it serves,
 * so the daemon names the build it started with, even when a later build rewrites the file while it
 * runs; the new image of an upgrade's exec in place reads the file again at its own start.
 */
export function buildString(): string {
  if (cachedBuild !== undefined) return cachedBuild;
  let build = VERSION;
  try {
    const id = (JSON.parse(readFileSync(BUILD_FILE, "utf8")) as { build?: unknown }).build;
    if (typeof id === "string" && BUILD_ID.test(id)) build = id;
  } catch {
    // not built by `npm run build`, or the file is not JSON: the version alone
  }
  cachedBuild = build;
  return build;
}
