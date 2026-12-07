/**
 * `daemon member-mcp`: the board tools as an MCP server, for a Claude Code member. Claude Code starts
 * it (from the run's MCP config) and talks JSON-RPC over stdin and stdout, one message per line. Each
 * tool call goes to the daemon's `member.tool`, as the member whose run this is, so the board checks
 * it exactly as it checks `daemon-board`. Posting this way needs no shell quoting at all.
 */
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { boardToolSchemas } from "../board/member.js";

export interface ToolCaller {
  (name: string, args: unknown): Promise<{ text: string; isError: boolean }>;
}

const PROTOCOL = "2025-06-18";

type Msg = { jsonrpc?: string; id?: number | string | null; method?: string; params?: Record<string, unknown> };

/** Serves MCP on these streams until the input ends. */
export async function serveMcp(o: { input: Readable; output: Writable; call: ToolCaller; desktop: boolean }): Promise<void> {
  const tools = boardToolSchemas(o.desktop).map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters }));
  const names = new Set(tools.map((t) => t.name));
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
        reply(id, { tools });
        break;
      case "tools/call": {
        const name = String(m.params?.["name"] ?? "");
        if (!names.has(name)) {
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
