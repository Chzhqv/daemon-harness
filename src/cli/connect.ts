/**
 * Connecting the CLI to the daemon (SPEC section 11). A client never starts a daemon: when the socket
 * cannot be reached, the caller gets `NoDaemon`. A stale socket file left by a SIGKILLed daemon gives
 * ECONNREFUSED, which is the same answer as no socket at all.
 */
import type { Socket } from "node:net";
import { RpcClient } from "../rpc/client.js";
import { PROTOCOL } from "../proto/rpc.js";
import type { StatePaths } from "../paths.js";
import { connectUnix } from "../rpc/unix.js";
import { VERSION } from "../version.js";

export const NO_DAEMON_MESSAGE = "no daemon running; start one with: daemon daemon run";

/** Raised when nothing listens on the daemon socket. */
export class NoDaemon extends Error {}

export interface Session {
  client: RpcClient;
  daemon: { version: string; build: string; pid: number; started_ms: number };
}

function errorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err && typeof err.code === "string") {
    return err.code;
  }
  return undefined;
}

/**
 * Connects to the daemon at `paths.socket` and runs the `initialize` handshake. On any failure after
 * the connection is up, the client is closed before the error goes out.
 */
export async function connectDaemon(
  paths: StatePaths,
  onNotification?: (method: string, params: unknown) => void,
): Promise<Session> {
  let socket: Socket;
  try {
    socket = await connectUnix(paths.socket);
  } catch (err) {
    const code = errorCode(err);
    if (code === "ENOENT" || code === "ECONNREFUSED") throw new NoDaemon(NO_DAEMON_MESSAGE);
    throw err;
  }
  return openSession(socket, onNotification);
}

/**
 * Runs the `initialize` handshake on a socket that is connected to the daemon. When it fails, the
 * client is closed before the error goes out.
 */
export async function openSession(socket: Socket, onNotification?: (method: string, params: unknown) => void): Promise<Session> {
  const client = new RpcClient(socket, onNotification);
  try {
    const reply = await client.call("initialize", {
      protocol: PROTOCOL,
      client: { name: "daemon", version: VERSION },
    });
    return { client, daemon: reply.daemon };
  } catch (err) {
    client.close();
    throw err;
  }
}
