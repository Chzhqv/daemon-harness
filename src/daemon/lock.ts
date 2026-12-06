/**
 * The single-instance lock (SPEC section 8): a Linux abstract socket. `bind` is atomic and the kernel
 * releases the name on any death, SIGKILL included, so there is no stale state and no takeover race.
 */
import { createHash } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";

export interface DaemonLock {
  /** Gives the lock up. Idempotent. */
  release(): Promise<void>;
}

/** "\0daemon-harness-" followed by the first 16 hex digits of sha256(stateDir). */
export function lockName(stateDir: string): string {
  return `\0daemon-harness-${createHash("sha256").update(stateDir).digest("hex").slice(0, 16)}`;
}

/**
 * Takes the lock for `stateDir`. Resolves null when a live daemon holds it; throws on any other
 * failure, and on a platform other than Linux.
 */
export async function acquireDaemonLock(stateDir: string): Promise<DaemonLock | null> {
  if (process.platform !== "linux") {
    throw new Error(
      `the daemon lock needs Linux abstract sockets; this platform is ${process.platform}`,
    );
  }
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    // Nobody is meant to talk to the lock.
    socket.on("error", () => {});
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.destroy();
  });
  // For the server's whole life: an accept error must not become an uncaught exception.
  server.on("error", () => {});

  const outcome = await new Promise<"held" | "taken" | Error>((resolve) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      resolve(error.code === "EADDRINUSE" ? "taken" : error);
    });
    server.listen({ path: lockName(stateDir) }, () => resolve("held"));
  });
  if (outcome === "taken") return null;
  if (outcome instanceof Error) throw outcome;

  let releasing: Promise<void> | null = null;
  return {
    release(): Promise<void> {
      releasing ??= new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      });
      return releasing;
    },
  };
}
