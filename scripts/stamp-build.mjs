#!/usr/bin/env node
/**
 * The build's id. `npm run build` runs `node scripts/stamp-build.mjs tsc -p tsconfig.build.json` in the
 * package root: it takes the id of the tree as it is before the compile, runs the compile, and only when
 * that exits 0 writes `dist/build.json` (`{"build":"<id>"}`, a temporary file renamed into place).
 * `buildString()` (src/version.ts) reads that file. So the id may be older than the code it names, never
 * newer: a source changed during a build gives the next build another id. A compile that fails
 * (tsconfig.build.json has `noEmitOnError`) leaves `dist/` and its id as they were.
 *
 * `node scripts/stamp-build.mjs --print`, run in a folder, prints that folder's id and writes nothing.
 *
 * The id is `<version>+<rev>`: package.json's version and `git rev-parse --short=7 HEAD`. When the tree
 * differs from HEAD (`git status --porcelain=v1 -z --untracked-files=all` prints anything, untracked
 * files included) it is `<version>+<rev>.dirty-<hash>`: the top 32 bits, as 8 hex digits, of a 64-bit
 * FNV-1a over that status, then `git diff HEAD --binary`, then each untracked file's size (8 bytes) and
 * mtime in nanoseconds (16 bytes), little-endian. So an edit of a dirty tree changes its id. Without git,
 * outside a repository or before its first commit, the id is the version alone. Every git call passes
 * `--no-optional-locks`, so reading the status never rewrites the index.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** What `buildString()` takes as an id: it names a folder under the state folder's `builds/`. */
const ID = /^[0-9A-Za-z.+-]{1,80}$/;

/** `git --no-optional-locks <args>` in this folder: its output, or null when git is missing or fails. */
function gitBytes(args) {
  try {
    return execFileSync("git", ["--no-optional-locks", ...args], { stdio: ["ignore", "pipe", "ignore"], maxBuffer: Infinity });
  } catch {
    return null;
  }
}

/** The same, as trimmed text; null when it is empty or not UTF-8. */
function git(args) {
  const out = gitBytes(args);
  if (out === null) return null;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(out).trim();
    return text === "" ? null : text;
  } catch {
    return null;
  }
}

/** 64-bit FNV-1a, folded over every chunk. The hash is kept as two 32-bit halves. */
function fnv(hash, bytes) {
  let { hi, lo } = hash;
  for (let i = 0; i < bytes.length; i++) {
    lo = (lo ^ bytes[i]) >>> 0;
    // Times the prime 2^40 + 0x1b3, modulo 2^64: the low half times 0x1b3 carries into the high half,
    // and the low half shifted by 40 lands in the high half shifted by 8.
    const low = lo * 0x1b3;
    hi = (hi * 0x1b3 + Math.floor(low / 0x100000000) + ((lo << 8) >>> 0)) >>> 0;
    lo = low >>> 0;
  }
  hash.hi = hi;
  hash.lo = lo;
}

/** The dirty tree's hash, null for a clean tree. `root` is the repository's top folder. */
function dirtyHash(root) {
  const status = gitBytes(["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (status === null || status.length === 0) return null;
  const hash = { hi: 0xcbf29ce4, lo: 0x84222325 };
  fnv(hash, status);
  fnv(hash, gitBytes(["diff", "HEAD", "--binary"]) ?? Buffer.alloc(0));
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  for (let start = 0; start < status.length; ) {
    let end = status.indexOf(0, start);
    if (end < 0) end = status.length;
    const entry = status.subarray(start, end);
    start = end + 1;
    // "?? <path>": an untracked file, its path relative to the top folder.
    if (entry.length < 3 || entry[0] !== 0x3f || entry[1] !== 0x3f || entry[2] !== 0x20) continue;
    let meta;
    try {
      meta = statSync(join(root, utf8.decode(entry.subarray(3))), { bigint: true });
    } catch {
      continue;
    }
    const mtime = meta.mtimeNs > 0n ? meta.mtimeNs : 0n;
    const bytes = Buffer.alloc(24);
    bytes.writeBigUInt64LE(meta.size, 0);
    bytes.writeBigUInt64LE(mtime & 0xffffffffffffffffn, 8);
    bytes.writeBigUInt64LE(mtime >> 64n, 16);
    fnv(hash, bytes);
  }
  return hash.hi.toString(16).padStart(8, "0");
}

/** The id of the tree in this folder. Throws when its package.json has no version. */
function buildId() {
  const version = JSON.parse(readFileSync("package.json", "utf8")).version;
  if (typeof version !== "string" || version === "") throw new Error("package.json has no version");
  const rev = git(["rev-parse", "--short=7", "HEAD"]);
  if (rev === null) return version;
  const root = git(["rev-parse", "--show-toplevel"]);
  const hash = root === null ? null : dirtyHash(root);
  return hash === null ? `${version}+${rev}` : `${version}+${rev}.dirty-${hash}`;
}

function fail(message, code = 1) {
  process.stderr.write(`stamp-build: ${message}\n`);
  process.exit(code);
}

const args = process.argv.slice(2);
if (args.length === 0 || (args[0]?.startsWith("-") && !(args.length === 1 && args[0] === "--print"))) {
  fail("usage: node scripts/stamp-build.mjs --print | <compile command and its arguments>", 2);
}
let id;
try {
  id = buildId();
} catch (err) {
  fail(`cannot take the build's id: ${err instanceof Error ? err.message : String(err)}`);
}
if (args[0] === "--print") {
  process.stdout.write(`${id}\n`);
  process.exit(0);
}
if (!ID.test(id)) fail(`the build's id ${JSON.stringify(id)} is not 1 to 80 characters of [0-9A-Za-z.+-]`);

const compile = spawnSync(args[0], args.slice(1), { stdio: "inherit" });
if (compile.error) fail(`cannot run ${args[0]}: ${compile.error.message}`);
if (compile.status !== 0) {
  fail(`${args.join(" ")} failed (${compile.status !== null ? `exit ${compile.status}` : compile.signal}), so dist/build.json is as it was`, compile.status || 1);
}

const file = join("dist", "build.json");
const tmp = join("dist", `build.json.${process.pid}.tmp`);
try {
  mkdirSync("dist", { recursive: true });
  writeFileSync(tmp, `${JSON.stringify({ build: id })}\n`);
  renameSync(tmp, file);
} catch (err) {
  rmSync(tmp, { force: true });
  fail(`cannot write ${file}: ${err instanceof Error ? err.message : String(err)}`);
}
process.stdout.write(`build ${id} written to ${file}\n`);
