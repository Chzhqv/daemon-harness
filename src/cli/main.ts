#!/usr/bin/env node
/**
 * The entry of the `daemon` command: `package.json`'s bin, what `daemon daemon restart` and `upgrade`
 * start (`daemon daemon run`), and what an upgrade's exec in place runs again.
 *
 * It reads the build's id before it loads the code that id names. Its only static imports are `node:`
 * modules and `../version.js`, so no other module of the build has been read when `buildString()`
 * reads `dist/build.json`; the command itself (`cli.ts`) comes after, with a dynamic import(). A build
 * that finishes while a daemon starts then leaves that daemon an id older than its code, never newer,
 * and the next `daemon daemon upgrade` acts on it.
 */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildString } from "../version.js";

buildString();

/** True when this file is the script Node runs, also through a link (an installed bin). */
function isEntryPoint(): boolean {
  const script = process.argv[1];
  if (script === undefined) return false;
  try {
    return realpathSync(script) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  void import("./cli.js").then(
    ({ runCli }) => runCli(),
    (err: unknown) => {
      process.stderr.write(`daemon: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    },
  );
}
