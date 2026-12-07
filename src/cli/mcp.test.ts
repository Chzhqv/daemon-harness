/** The board tools as an MCP server: what a Claude Code member sees and calls. */
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { serveMcp } from "./mcp.js";

async function session(messages: unknown[], desktop = false): Promise<{ answers: Record<string, unknown>[]; calls: [string, unknown][] }> {
  const input = new PassThrough();
  const output = new PassThrough();
  const calls: [string, unknown][] = [];
  let text = "";
  output.on("data", (d: Buffer) => (text += d.toString("utf8")));
  const done = serveMcp({
    input,
    output,
    desktop,
    call: async (name, args) => {
      calls.push([name, args]);
      return name === "board_read" ? { text: "EPERM: no", isError: true } : { text: `posted #9`, isError: false };
    },
  });
  for (const m of messages) input.write(`${JSON.stringify(m)}\n`);
  input.end();
  await done;
  return { answers: text.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>), calls };
}

describe("member-mcp", () => {
  it("initializes, lists the board tools, and calls them as the member", async () => {
    const body = "Line one\n\n- a \"quoted\" {brace}\n- `code`";
    const { answers, calls } = await session([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "board_post", arguments: { thread: "main", body, wake: ["human"] } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "board_read", arguments: {} } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "desktop_click", arguments: { x: 1, y: 1 } } },
      { jsonrpc: "2.0", id: 6, method: "nope" },
    ]);
    const by = (id: number) => answers.find((a) => a["id"] === id)!;
    expect(by(1)["result"]).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "daemon" } });
    const tools = (by(2)["result"] as { tools: { name: string; inputSchema: unknown }[] }).tools;
    expect(tools.map((t) => t.name)).toEqual(["board_post", "board_read", "board_sql", "member_spawn", "member_retire", "skill"]);
    expect(tools[0]!.inputSchema).toMatchObject({ type: "object", required: ["thread", "body", "wake"] });
    // A multi-line body with quotes and braces goes through untouched: no shell in between.
    expect(calls[0]).toEqual(["board_post", { thread: "main", body, wake: ["human"] }]);
    expect(by(3)["result"]).toEqual({ content: [{ type: "text", text: "posted #9" }], isError: false });
    expect(by(4)["result"]).toEqual({ content: [{ type: "text", text: "EPERM: no" }], isError: true });
    expect(by(5)["result"]).toMatchObject({ isError: true }); // no desktop for this member
    expect(calls).toHaveLength(2);
    expect(by(6)["error"]).toMatchObject({ code: -32601 });
  });

  it("offers the desktop tools only to a member given the desktop", async () => {
    const { answers } = await session([{ jsonrpc: "2.0", id: 1, method: "tools/list" }], true);
    expect((answers[0]!["result"] as { tools: { name: string }[] }).tools.map((t) => t.name)).toContain("desktop_screenshot");
  });
});
