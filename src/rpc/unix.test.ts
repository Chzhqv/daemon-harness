import { spawn } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { connectUnix, listenUnix, type UnixServer } from "./unix.js";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error("waitFor timed out");
    }
    await sleep(5);
  }
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function tempSocketPath(): Promise<string> {
  const dir = await mkdtemp("/tmp/daemon-rpc-");
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return join(dir, "s.sock");
}

/** Listens, keeping every accepted socket so cleanup can destroy it. */
async function listen(path: string, onConnection: (socket: Socket) => void = () => {}): Promise<{ server: UnixServer; accepted: Socket[] }> {
  const accepted: Socket[] = [];
  const server = await listenUnix(path, (socket) => {
    accepted.push(socket);
    onConnection(socket);
  });
  cleanups.push(async () => {
    for (const socket of accepted) {
      socket.destroy();
    }
    await server.close();
  });
  return { server, accepted };
}

const readLine = (socket: Socket): Promise<string> =>
  new Promise((resolve) => {
    let text = "";
    const onData = (d: Buffer): void => {
      text += d.toString();
      if (text.includes("\n")) {
        socket.off("data", onData);
        resolve(text.slice(0, text.indexOf("\n")));
      }
    };
    socket.on("data", onData);
  });

describe("listenUnix", () => {
  it("sets the socket file to mode 0600", async () => {
    const path = await tempSocketPath();
    await listen(path);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it("accepts half-open connections", async () => {
    const path = await tempSocketPath();
    const { accepted } = await listen(path);
    const client = await connectUnix(path);
    cleanups.push(() => {
      client.destroy();
    });
    await waitFor(() => accepted.length === 1);
    expect(accepted[0]?.allowHalfOpen).toBe(true);
    // The client half-closes; the server can still write.
    client.end();
    await waitFor(() => accepted[0]?.readableEnded === true);
    const reply = readLine(client);
    accepted[0]?.write("late reply\n");
    expect(await reply).toBe("late reply");
  });

  it("carries frames both ways", async () => {
    const path = await tempSocketPath();
    const { accepted } = await listen(path, (socket) => {
      socket.once("data", (d: Buffer) => socket.write(`pong:${d.toString()}`));
    });
    const client = await connectUnix(path);
    cleanups.push(() => {
      client.destroy();
    });
    client.write('{"jsonrpc":"2.0","method":"ping"}\n');
    expect(await readLine(client)).toBe('pong:{"jsonrpc":"2.0","method":"ping"}');
    expect(accepted).toHaveLength(1);
  });

  it("shows a clean close as the end of the stream", async () => {
    const path = await tempSocketPath();
    const { accepted } = await listen(path);
    const client = await connectUnix(path);
    await waitFor(() => accepted.length === 1);
    const server = accepted[0] as Socket;
    const ended = new Promise<void>((resolve) => server.once("end", resolve));
    client.destroy();
    await ended;
  });

  it("close() stops accepting but does not wait for or touch existing connections", async () => {
    const path = await tempSocketPath();
    const { server, accepted } = await listen(path, (socket) => {
      socket.on("data", (d: Buffer) => socket.write(d));
    });
    const client = await connectUnix(path);
    cleanups.push(() => {
      client.destroy();
    });
    await waitFor(() => accepted.length === 1);
    await server.close(); // resolves with a connection open
    await server.close(); // and again
    const reply = readLine(client);
    client.write("still here\n");
    expect(await reply).toBe("still here");
    await expect(connectUnix(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects when the path is already in use, without crashing", async () => {
    const path = await tempSocketPath();
    await listen(path);
    await expect(listenUnix(path, () => {})).rejects.toMatchObject({ code: "EADDRINUSE" });
  });

  it("destroys a socket whose onConnection throws and keeps serving", async () => {
    const path = await tempSocketPath();
    let calls = 0;
    await listen(path, () => {
      if (calls++ === 0) {
        throw new Error("bug in the caller");
      }
    });
    const first = await connectUnix(path);
    const closed = new Promise<void>((resolve) => first.once("close", resolve));
    await closed;
    const second = await connectUnix(path);
    cleanups.push(() => {
      second.destroy();
    });
    await sleep(30);
    expect(second.destroyed).toBe(false);
    expect(calls).toBe(2);
  });

  it("does not crash when a client dies and the server keeps writing to it", async () => {
    const errors: unknown[] = [];
    const record = (e: unknown): void => {
      errors.push(e);
    };
    process.on("uncaughtException", record);
    cleanups.push(() => {
      process.off("uncaughtException", record);
    });
    const path = await tempSocketPath();
    const { accepted } = await listen(path); // no error handler of the test's own
    const client = await connectUnix(path);
    await waitFor(() => accepted.length === 1);
    client.destroy();
    const server = accepted[0] as Socket;
    for (let i = 0; i < 20; i++) {
      server.write("x".repeat(1024));
      await sleep(2);
    }
    await sleep(30);
    expect(errors).toEqual([]);
  });
});

describe("connectUnix", () => {
  it("rejects with ENOENT when there is no socket file", async () => {
    const path = await tempSocketPath();
    await expect(connectUnix(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects with ECONNREFUSED for a stale socket file", async () => {
    const path = await tempSocketPath();
    // A daemon killed with SIGKILL leaves its socket file behind.
    const child = spawn(
      process.execPath,
      ["-e", `require("node:net").createServer().listen(process.env.SOCK, () => console.log("up")); setInterval(() => {}, 1000);`],
      { env: { ...process.env, SOCK: path }, stdio: ["ignore", "pipe", "inherit"] },
    );
    cleanups.push(() => {
      child.kill("SIGKILL");
    });
    await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGKILL");
    await exited;
    await expect(connectUnix(path)).rejects.toMatchObject({ code: "ECONNREFUSED" });
  });

  it("leaves an error handler on the socket it returns", async () => {
    const path = await tempSocketPath();
    await listen(path);
    const socket = await connectUnix(path);
    cleanups.push(() => {
      socket.destroy();
    });
    expect(socket.listenerCount("error")).toBeGreaterThan(0);
    // An error event with no handler of the caller's own is survivable.
    expect(() => socket.emit("error", new Error("EPIPE"))).not.toThrow();
  });

  it("connects a plain net client the same way", async () => {
    const path = await tempSocketPath();
    await listen(path);
    const socket = createConnection({ path });
    cleanups.push(() => {
      socket.destroy();
    });
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
  });
});
