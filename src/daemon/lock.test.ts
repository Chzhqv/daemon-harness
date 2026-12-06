import { createHash } from "node:crypto";
import { connect } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { acquireDaemonLock, lockName, type DaemonLock } from "./lock.js";

const held: DaemonLock[] = [];

afterEach(async () => {
  for (const lock of held.splice(0)) await lock.release();
});

async function take(dir: string): Promise<DaemonLock | null> {
  const lock = await acquireDaemonLock(dir);
  if (lock !== null) held.push(lock);
  return lock;
}

const unique = (): string => `/tmp/daemon-lock-test/${process.pid}/${Math.random().toString(36).slice(2)}`;

describe("lockName", () => {
  it("is \\0daemon-harness- plus the first 16 hex of sha256(stateDir)", () => {
    const dir = "/home/x/.local/state/daemon-harness";
    const hex = createHash("sha256").update(dir).digest("hex").slice(0, 16);
    expect(lockName(dir)).toBe(`\0daemon-harness-${hex}`);
    expect(lockName(dir)).toMatch(/^\0daemon-harness-[0-9a-f]{16}$/);
    expect(lockName(dir + "2")).not.toBe(lockName(dir));
  });
});

describe("acquireDaemonLock", () => {
  it("refuses a second acquire while the first is held", async () => {
    const dir = unique();
    const first = await take(dir);
    expect(first).not.toBeNull();
    expect(await acquireDaemonLock(dir)).toBeNull();
    expect(await acquireDaemonLock(dir)).toBeNull();
  });

  it("can be acquired again after release, and release is idempotent", async () => {
    const dir = unique();
    const first = await take(dir);
    await first?.release();
    await first?.release();
    const second = await take(dir);
    expect(second).not.toBeNull();
  });

  it("does not conflict across state directories", async () => {
    const a = await take(unique());
    const b = await take(unique());
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
  });

  it("gives exactly one lock to 20 concurrent acquires", async () => {
    const dir = unique();
    const results = await Promise.all(Array.from({ length: 20 }, () => take(dir)));
    expect(results.filter((r) => r !== null)).toHaveLength(1);
  });

  it("destroys any socket that connects to it, and survives", async () => {
    const dir = unique();
    const lock = await take(dir);
    expect(lock).not.toBeNull();
    for (let i = 0; i < 3; i++) {
      await new Promise<void>((resolve) => {
        const socket = connect({ path: lockName(dir) });
        socket.on("error", () => {});
        socket.on("close", () => resolve());
        socket.write("hello");
      });
    }
    expect(await acquireDaemonLock(dir)).toBeNull();
    await lock?.release();
    expect(await take(dir)).not.toBeNull();
  });
});
