/**
 * Unix domain socket transport. The socket file gets mode 0600, so only the owner can connect.
 */
import { chmod } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";

export interface UnixServer {
  readonly path: string;
  /** Stops accepting. Does not wait for existing connections; the caller owns those. */
  close(): Promise<void>;
}

const ignore = (): void => {};

/**
 * Listens on `path` (the caller removes a stale socket file first) with `allowHalfOpen: true`, so a
 * client that half-closes still gets the replies to requests it already sent. The server and every
 * accepted socket have an `error` handler for their whole life: a dead client's EPIPE or ECONNRESET
 * must not kill the process.
 */
export async function listenUnix(path: string, onConnection: (socket: Socket) => void): Promise<UnixServer> {
  const server: Server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on("error", ignore); // before the caller's code can run
    try {
      onConnection(socket);
    } catch {
      socket.destroy();
    }
  });
  await new Promise<void>((resolve, reject) => {
    let listening = false;
    server.on("error", (error) => {
      if (!listening) {
        reject(error);
      }
      // After that an accept error (EMFILE and the like) is not fatal: the server keeps serving.
    });
    server.listen(path, () => {
      chmod(path, 0o600).then(
        () => {
          listening = true;
          resolve();
        },
        (error: unknown) => {
          server.close();
          reject(error);
        },
      );
    });
  });
  let closing: Promise<void> | null = null;
  return {
    path,
    close(): Promise<void> {
      closing ??= new Promise<void>((resolve) => {
        // The callback waits for open connections; the listening handle is closed (and the socket
        // file unlinked) by the call itself, which is all this promise promises.
        server.close(ignore);
        resolve();
      });
      return closing;
    },
  };
}

/** Connects to `path`. Rejects with the Node error (code ENOENT, ECONNREFUSED, ...), so "no daemon" is recognisable. */
export function connectUnix(path: string): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const socket = createConnection({ path });
    socket.on("error", ignore); // stays for the socket's life; the RpcClient adds its own
    const onError = (error: Error): void => {
      reject(error);
    };
    socket.once("error", onError);
    socket.once("connect", () => {
      socket.removeListener("error", onError);
      resolve(socket);
    });
  });
}
