/**
 * Phase A: model config (fallback, effort, tiers, caps), what the provider sends and reads (effort,
 * max_tokens, cost, error kinds), and the loop's retry-then-fallback.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { scratchJobs } from "../../test/helpers/jobs.js";
import { ConfigError, loadConfig, modelTier, resolveModel, type ResolvedModel } from "../config.js";
import { statePaths } from "../paths.js";
import type { Envelope, Event } from "../proto/events.js";
import { runLoop, type ModelSwitch, type RunLog } from "./loop.js";
import { httpErrorKind, ProviderError } from "./provider.js";

let root: string;
let fake: FakeModel;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "daemon-models-"));
  fake = await startFakeModel();
});

afterEach(async () => {
  await fake.close();
  await rm(root, { recursive: true, force: true });
});

async function configFrom(toml: string): Promise<ReturnType<typeof loadConfig>> {
  const paths = statePaths(join(root, "home"));
  await mkdir(join(root, "home", ".daemon"), { recursive: true });
  await writeFile(paths.configFile, toml);
  return loadConfig(paths);
}

describe("config: fallback, effort, tiers, caps", () => {
  it("reads every new key", async () => {
    const config = await configFrom(`
default_model = "gw/claude-sonnet"
fallback_model = "other/cheap"

[model_effort]
"gw/claude-sonnet" = "high"

[tiers]
"Mystery" = 2

[providers.gw]
url = "http://gw/v1/chat/completions"
fallback_model = "claude-haiku"
context = 100000
max_output = 8000

[providers.other]
url = "http://other/v1/chat/completions"
`);
    expect(config.fallbackModel).toBe("other/cheap");
    expect(config.modelEffort?.get("gw/claude-sonnet")).toBe("high");
    expect(config.tiers?.get("mystery")).toBe(2);
    const gw = config.providers.get("gw");
    expect(gw).toMatchObject({ fallbackModel: "claude-haiku", context: 100000, maxOutput: 8000 });
  });

  it("refuses an effort that is not a level", async () => {
    await expect(configFrom(`[model_effort]\n"gw/x" = "extreme"\n`)).rejects.toThrow(ConfigError);
  });

  it("resolves the effort and the provider's own fallback first", async () => {
    const config = await configFrom(`
default_model = "gw/claude-sonnet"
fallback_model = "other/cheap"
[model_effort]
"gw/claude-sonnet" = "high"
[providers.gw]
url = "http://gw/x"
fallback_model = "claude-haiku"
[providers.other]
url = "http://other/x"
`);
    const m = resolveModel(config);
    expect(m?.effort).toBe("high");
    expect(m?.fallback?.id).toBe("gw/claude-haiku");
    expect(m?.fallback?.fallback).toBeUndefined();
    // a provider without its own fallback uses the top-level one
    expect(resolveModel(config, "other/big")?.fallback?.id).toBe("other/cheap");
    // a model is never its own fallback
    expect(resolveModel(config, "other/cheap")?.fallback).toBeUndefined();
  });

  it("drops a fallback that does not resolve", async () => {
    const config = await configFrom(`fallback_model = "nowhere/x"\n[providers.gw]\nurl = "http://gw/x"\n`);
    expect(resolveModel(config, "gw/a")?.fallback).toBeUndefined();
  });

  it("finds the tier by the longest matching pattern", () => {
    expect(modelTier({}, "openrouter/anthropic/claude-haiku-5.5")).toBe(1);
    expect(modelTier({}, "openrouter/anthropic/claude-sonnet-5.5")).toBe(2);
    expect(modelTier({}, "openrouter/anthropic/claude-opus-5.5")).toBe(3);
    expect(modelTier({}, "x/gemini-4-pro")).toBe(3);
    expect(modelTier({}, "x/mystery")).toBeNull();
    // config patterns extend the built-ins, and a longer pattern wins over "sonnet"
    expect(modelTier({ tiers: new Map([["sonnet-mini", 1]]) }, "x/claude-sonnet-mini")).toBe(1);
    expect(modelTier({ tiers: new Map([["opus", 5]]) }, "x/claude-opus")).toBe(5);
  });
});

describe("provider: what it sends and reads", () => {
  function model(extra: Partial<ResolvedModel> = {}): ResolvedModel {
    return { id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model", ...extra };
  }

  function memoryLog(): RunLog & { events: Event[]; switches: ModelSwitch[] } {
    const events: Event[] = [
      { type: "user_message", from: { kind: "user" }, delivery: "auto", hops: 0, content: [{ type: "text", text: "hi" }] },
    ];
    const switches: ModelSwitch[] = [];
    return {
      events,
      switches,
      append: (e) => events.push(e),
      envelopes: () => events.map((event) => ({ event }) as Pick<Envelope, "event">),
      modelSwitched: (s) => switches.push(s),
    };
  }

  async function run(m: ResolvedModel, log = memoryLog()) {
    const result = await runLoop({
      run: 1,
      log,
      model: m,
      cwd: root,
      home: root,
      jobs: scratchJobs(root).scope, // no test here runs a command
      signal: new AbortController().signal,
      onDelta: () => {},
      retryDelaysMs: [1, 1],
    });
    return { result, log };
  }

  it("sends effort as reasoning_effort and the output cap as max_tokens", async () => {
    fake.enqueue({ text: "ok" });
    await run(model({ effort: "high", provider: { id: "fake", url: fake.url, maxOutput: 1234 } }));
    const body = fake.requests[0]!.body;
    expect(body.reasoning_effort).toBe("high");
    expect(body.max_tokens).toBe(1234);
    expect(body.reasoning).toBeUndefined();
  });

  it("sends neither when unset", async () => {
    fake.enqueue({ text: "ok" });
    await run(model());
    const body = fake.requests[0]!.body;
    expect(body.reasoning_effort).toBeUndefined();
    expect(body.max_tokens).toBeUndefined();
  });

  it("records the cost a provider reports", async () => {
    fake.enqueue({ text: "ok", usage: { prompt_tokens: 100, completion_tokens: 10, cost: 0.0012 } });
    const { log } = await run(model());
    const reply = log.events.find((e) => e.type === "assistant_message");
    expect(reply?.type === "assistant_message" ? reply.usage.cost_usd_micros : -1).toBe(1200);
  });

  it("classifies HTTP errors", () => {
    expect(httpErrorKind(402, "")).toBe("quota");
    expect(httpErrorKind(403, "Insufficient credits")).toBe("quota");
    expect(httpErrorKind(429, "")).toBe("rate_limit");
    expect(httpErrorKind(503, "")).toBe("upstream");
    expect(httpErrorKind(400, "bad request")).toBe("fatal");
    expect(new ProviderError("x", 429, "rate_limit").retryable).toBe(true);
    expect(new ProviderError("x", 402, "quota").retryable).toBe(false);
    expect(new ProviderError("x", 402, "quota").fallbackable).toBe(true);
    expect(new ProviderError("x", 400, "fatal").fallbackable).toBe(false);
  });

  it("retries a passing error, then moves the rest of the run to the fallback", async () => {
    fake.enqueue({ status: 503 }, { status: 503 }, { status: 503 }, { text: "done on the fallback" });
    const fallback: ResolvedModel = { id: "fake/cheap", provider: { id: "fake", url: fake.url }, upstream: "cheap" };
    const { result, log } = await run(model({ fallback }));
    expect(result).toEqual({ reason: "done" });
    expect(fake.requests.map((r) => r.body.model)).toEqual(["fake-model", "fake-model", "fake-model", "cheap"]);
    expect(log.switches).toHaveLength(1);
    expect(log.switches[0]).toMatchObject({ run: 1, from: "fake/fake-model", to: "fake/cheap" });
    const reply = log.events.find((e) => e.type === "assistant_message");
    expect(reply?.type === "assistant_message" ? reply.model : "").toBe("fake/cheap");
  });

  it("falls back at once on a quota error, without retrying", async () => {
    fake.enqueue({ status: 402 }, { text: "ok" });
    const fallback: ResolvedModel = { id: "fake/cheap", provider: { id: "fake", url: fake.url }, upstream: "cheap" };
    const { result } = await run(model({ fallback }));
    expect(result.reason).toBe("done");
    expect(fake.requests.map((r) => r.body.model)).toEqual(["fake-model", "cheap"]);
  });

  it("does not fall back on a fatal error", async () => {
    fake.enqueue({ status: 400 });
    const fallback: ResolvedModel = { id: "fake/cheap", provider: { id: "fake", url: fake.url }, upstream: "cheap" };
    const { result, log } = await run(model({ fallback }));
    expect(result.reason).toBe("error");
    expect(fake.requests).toHaveLength(1);
    expect(log.switches).toHaveLength(0);
  });

  it("settles error when the fallback fails too", async () => {
    fake.enqueue({ status: 402 }, { status: 402 });
    const fallback: ResolvedModel = { id: "fake/cheap", provider: { id: "fake", url: fake.url }, upstream: "cheap" };
    const { result, log } = await run(model({ fallback }));
    expect(result.reason).toBe("error");
    expect(fake.requests).toHaveLength(2);
    expect(log.switches).toHaveLength(1);
  });
});
