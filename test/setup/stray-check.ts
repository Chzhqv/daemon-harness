/**
 * Fails the whole run when it leaves an orphaned process, however that process hid: see
 * test/helpers/oracle.ts. It backs up leak-guard.ts, which only knows a process by its TMPDIR or
 * working directory. It reports and does not kill, since it cannot prove which test started one.
 */
import { cgroupOf, proc, strays } from "../helpers/oracle.js";

export default function setup(): (() => Promise<void>) | undefined {
  const self = proc(process.pid);
  if (self === null || cgroupOf("self") === null) {
    process.stderr.write("stray check unavailable here (needs Linux with cgroup v2): leftovers may go unnoticed\n");
    return undefined;
  }
  return async () => {
    const end = Date.now() + 3000;
    let left = strays(self.start);
    while (left.length > 0 && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 100));
      left = strays(self.start);
    }
    if (left.length === 0) return;
    process.exitCode = 1;
    throw new Error(`the test run left ${left.length} orphaned process(es) running:\n${left.map((p) => `  ${p.pid}: ${p.cmd}`).join("\n")}`);
  };
}
