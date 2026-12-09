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
 * It is read once per process and kept. The entry (`src/cli/main.ts`) reads it first, before it loads
 * any other module of the build, in every process of the CLI and of the daemon, the new image of an
 * upgrade's exec in place included. `npm run build` writes the id only after its compile has written
 * `dist/`, so a process's id names the code it loaded or an older build, never a newer one: a build
 * that finishes while a daemon starts leaves the daemon an id older than its code, and the next
 * `daemon daemon upgrade` acts on it. A build while a process runs changes no id it gives. This
 * module must import only `node:` modules, so that reading the id loads no other module of the build.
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
