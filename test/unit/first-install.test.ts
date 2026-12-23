/**
 * `scripts/first-install.sh` in a scratch home and checkout, with a scratch mirror (`file://`) that holds
 * a stub Node: no network, no real build. It checks the download, builds with the pinned Node, and
 * writes a launcher that runs the checkout's CLI.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("../../scripts/first-install.sh", import.meta.url));
const NODE = `node-v26.0.1-${process.platform === "darwin" ? "darwin" : "linux"}-${process.arch}`;

let root: string;
let home: string;
let src: string;
let mirror: string;

function program(file: string, body: string): void {
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "daemon-first-"));
  home = join(root, "home");
  src = join(root, "it's here"); // a path the shell has to quote
  mirror = join(root, "mirror");
  for (const d of [home, join(src, "scripts"), join(src, "dist", "cli"), join(mirror, "v26.0.1")]) mkdirSync(d, { recursive: true });
  copyFileSync(SCRIPT, join(src, "scripts", "first-install.sh"));
  writeFileSync(join(src, ".nvmrc"), "26.0.1\n");
  // The stub Node says its version, and echoes what else it is given; its npm records its calls.
  mkdirSync(join(root, "pack", NODE, "bin"), { recursive: true });
  program(join(root, "pack", NODE, "bin", "node"), 'if [ "$1" = --version ]; then echo v26.0.1; else echo "node: $*"; fi');
  program(join(root, "pack", NODE, "bin", "npm"), `echo "npm $*" >> '${root}/calls'`);
  const tar = join(mirror, "v26.0.1", `${NODE}.tar.gz`);
  expect(spawnSync("tar", ["-czf", tar, "-C", join(root, "pack"), NODE]).status).toBe(0);
  publish(createHash("sha256").update(readFileSync(tar)).digest("hex"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const publish = (sum: string): void => writeFileSync(join(mirror, "v26.0.1", "SHASUMS256.txt"), `${"0".repeat(64)}  ${NODE}.tar.xz\n${sum}  ${NODE}.tar.gz\n`);
function run(): { code: number | null; out: string; err: string; calls: string[] } {
  rmSync(join(root, "calls"), { force: true });
  const r = spawnSync("sh", [join(src, "scripts", "first-install.sh")], { cwd: root, encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: home, NODE_MIRROR: `file://${mirror}` } });
  return { code: r.status, out: r.stdout, err: r.stderr, calls: existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf8").trim().split("\n") : [] };
}
const launcher = (): string => join(home, ".local", "bin", "daemon");

it("gets the pinned Node, builds with it, and writes a launcher that runs the CLI; a second run downloads nothing", () => {
  const first = run();
  expect(first).toMatchObject({ code: 0, calls: ["npm ci", "npm run build"] });
  expect(first.out).toMatch(/getting Node 26\.0\.1[\s\S]*installed\. Next:/);
  expect(first.err).toMatch(/is not on your PATH/);
  const r = spawnSync(launcher(), ["board", "a b"], { encoding: "utf8" });
  expect(r.stdout).toBe(`node: ${join(src, "dist", "cli", "main.js")} board a b\n`);
  expect(readdirSync(join(src, ".tools")).sort()).toEqual(["node", NODE]); // no temporary folder is left

  rmSync(mirror, { recursive: true });
  const second = run();
  expect(second.code).toBe(0);
  expect(second.out).toMatch(/^Node 26\.0\.1 is in \.tools\/node/);
});

it("installs nothing when the checksum is not the published one", () => {
  publish("f".repeat(64));
  const r = run();
  expect(r).toMatchObject({ code: 1, calls: [] });
  expect(r.err).toMatch(/checksum/);
  expect(readdirSync(join(src, ".tools"))).toEqual([]);
  expect(existsSync(launcher())).toBe(false);
});

it("leaves another program named daemon alone, and replaces its own launcher", () => {
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  writeFileSync(launcher(), "#!/bin/sh\necho mine\n");
  expect(run().err).toMatch(/is another program and was left alone/);
  expect(readFileSync(launcher(), "utf8")).toBe("#!/bin/sh\necho mine\n");
  writeFileSync(launcher(), "#!/bin/sh\n# Runs the daemon harness from /old with the Node kept in that repo.\n");
  expect(run().code).toBe(0);
  expect(readFileSync(launcher(), "utf8")).toContain("exec ");
});
