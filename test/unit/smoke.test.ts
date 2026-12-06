import { describe, expect, it } from "vitest";
import { z } from "zod";
import { parse as parseToml } from "smol-toml";

describe("toolchain smoke", () => {
  it("runs on Node 26 or later", () => {
    const major = Number(process.versions.node.split(".")[0]);
    expect(major).toBeGreaterThanOrEqual(26);
  });

  it("zod parses a schema", () => {
    const schema = z.object({ name: z.string() });
    expect(schema.parse({ name: "daemon" })).toEqual({ name: "daemon" });
  });

  it("smol-toml parses a string", () => {
    expect(parseToml('title = "daemon"')).toEqual({ title: "daemon" });
  });
});
