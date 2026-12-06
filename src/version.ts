import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const VERSION = "0.1.0";

/** The package root: src/ and dist/ both sit directly under it. */
const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));

let cachedBuild: string | undefined;

/**
 * `<VERSION>+<short git rev>`, or VERSION alone when git cannot say. Runs git in the package root, so
 * the process's cwd does not matter. Never throws.
 */
export function buildString(): string {
  if (cachedBuild !== undefined) return cachedBuild;
  let build = VERSION;
  try {
    const out = execFileSync("git", ["rev-parse", "--short=7", "HEAD"], {
      cwd: PACKAGE_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
      windowsHide: true,
    }).trim();
    if (/^[0-9a-f]{7,40}$/.test(out)) build = `${VERSION}+${out}`;
  } catch {
    // no git, not a repository, or too slow: the version alone
  }
  cachedBuild = build;
  return build;
}
