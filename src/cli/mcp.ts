/**
 * `daemon member-mcp`: the board tools as an MCP server, for a Claude Code member. Claude Code starts
 * it (from the run's MCP config) and talks JSON-RPC over stdin and stdout, one message per line. Each
 * tool call goes to the daemon's `member.tool`, as the member whose run this is, so the board checks
 * it exactly as it checks `daemon-board`. Posting this way needs no shell quoting at all. The tools
 * and their schemas come from the daemon too (`member.tools`), which builds them for this member.
 */
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

export interface BoardToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolCaller {
  (name: string, args: unknown): Promise<{ text: string; isError: boolean }>;
}

const PROTOCOL = "2025-06-18";

type Msg = { jsonrpc?: string; id?: number | string | null; method?: string; params?: Record<string, unknown> };

/** Serves MCP on these streams until the input ends. */
export async function serveMcp(o: { input: Readable; output: Writable; call: ToolCaller; tools: () => Promise<BoardToolSchema[]> }): Promise<void> {
  // Asked once, at the first need, and kept: the list is this member's for the whole run.
  let listed: Promise<{ name: string; description: string; inputSchema: Record<string, unknown> }[]> | undefined;
  const list = (): NonNullable<typeof listed> => (listed ??= o.tools().then((ts) => ts.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters }))));
  const send = (m: unknown): void => {
    o.output.write(`${JSON.stringify(m)}\n`);
  };
  const reply = (id: Msg["id"], result: unknown): void => send({ jsonrpc: "2.0", id, result });
  const fail = (id: Msg["id"], code: number, message: string): void => send({ jsonrpc: "2.0", id, error: { code, message } });

  const pending: Promise<void>[] = [];
  const lines = createInterface({ input: o.input });
  for await (const line of lines) {
    if (line.trim() === "") continue;
    let m: Msg;
    try {
      m = JSON.parse(line) as Msg;
    } catch {
      fail(null, -32700, "not JSON");
      continue;
    }
    const id = m.id;
    if (id === undefined || id === null) continue; // a notification, e.g. notifications/initialized
    switch (m.method) {
      case "initialize": {
        const asked = m.params?.["protocolVersion"];
        reply(id, { protocolVersion: typeof asked === "string" ? asked : PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: "daemon", version: "1" } });
        break;
      }
      case "ping":
        reply(id, {});
        break;
      case "tools/list":
        try {
          reply(id, { tools: await list() });
        } catch (err) {
          listed = undefined; // ask again next time
          fail(id, -32603, `cannot reach the daemon: ${err instanceof Error ? err.message : String(err)}`);
        }
        break;
      case "tools/call": {
        const name = String(m.params?.["name"] ?? "");
        const known = await list().then((ts) => ts.some((t) => t.name === name), () => true); // unreachable: let the call say so
        if (!known) {
          reply(id, { content: [{ type: "text", text: `EINVALID: no board tool ${name}` }], isError: true });
          break;
        }
        // Calls may overlap; each answers when it is done.
        pending.push(
          o.call(name, m.params?.["arguments"] ?? {}).then(
            (r) => reply(id, { content: [{ type: "text", text: r.text }], isError: r.isError }),
            (err: unknown) => reply(id, { content: [{ type: "text", text: `cannot reach the daemon: ${err instanceof Error ? err.message : String(err)}` }], isError: true }),
          ),
        );
        break;
      }
      default:
        fail(id, -32601, `unknown method ${String(m.method)}`);
    }
  }
  await Promise.all(pending);
}
