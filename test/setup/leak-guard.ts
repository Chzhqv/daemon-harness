/**
 * Every test file gets a temporary directory of its own as TMPDIR. After the file, any process still
 * running whose environment carries that TMPDIR, or whose working directory is inside it, was left
 * behind by the file: the file fails and the process is killed. Linux only (it reads /proc).
 */
import { mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll } from "vitest";

const linux = process.platform === "linux";
const base = process.env["DAEMON_TEST_TMP_BASE"] ?? process.env["TMPDIR"] ?? "/tmp";
process.env["DAEMON_TEST_TMP_BASE"] = base;
const root = mkdtempSync(join(base, "daemon-test-"));
process.env["TMPDIR"] = root;

function leftBehind(): { pid: number; what: string }[] {
  const out: { pid: number; what: string }[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "latin1");
      const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
      if (state === "Z" || state === "X") continue;
      let cwd = "";
      try {
        cwd = readlinkSync(`/proc/${pid}/cwd`);
      } catch {
        // not ours to read
      }
      const env = readFileSync(`/proc/${pid}/environ`, "latin1").split("\0");
      if (env.includes(`TMPDIR=${root}`) || cwd === root || cwd.startsWith(`${root}/`)) {
        out.push({ pid, what: readFileSync(`/proc/${pid}/cmdline`, "latin1").split("\0").join(" ").trim() });
      }
    } catch {
      // gone, or not ours
    }
  }
  return out;
}

afterAll(async () => {
  if (!linux) return;
  // A process stopped at the very end of a test gets a moment to go.
  const end = Date.now() + 3000;
  let left = leftBehind();
  while (left.length > 0 && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 50));
    left = leftBehind();
  }
  for (const p of left) {
    try {
      process.kill(p.pid, "SIGKILL");
    } catch {
      // gone
    }
  }
  rmSync(root, { recursive: true, force: true });
  if (left.length > 0) {
    throw new Error(`this test file left ${left.length} process(es) running:\n${left.map((p) => `  ${p.pid}: ${p.what}`).join("\n")}`);
  }
}, 10_000);
