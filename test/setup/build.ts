/**
 * Builds `dist/` once, before any test file runs. Tests start the built CLI (`dist/cli/main.js`), and
 * so do the runs they drive (`daemon-board`, `daemon-mcp`). Test files used to build it themselves,
 * several at once, while other files were running it: a file read half-written could fail a test
 * that had nothing to do with the change.
 */
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export default function build(): void {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  try {
    execFileSync("npm", ["run", "build"], { cwd: root, env: process.env, stdio: "pipe", timeout: 180_000 });
  } catch (err) {
    const e = err as { stdout?: Buffer; stderr?: Buffer };
    process.stderr.write(`\nThe build failed, so no test ran:\n${String(e.stdout ?? "")}${String(e.stderr ?? "")}\n`);
    process.exit(1);
  }
}
