import { expect, test } from "bun:test";
import { contextWindowOf, createModelProviders, MODEL_CATALOG, PROVIDERS } from "../src";

const sse = [
  'data: {"choices":[{"delta":{"content":"ok"}}]}',
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2}}',
  "data: [DONE]",
  "",
].join("\n\n");

async function capture(provider: "nvidia" | "subq", model: string, effort: "none" | "low" | "medium" | "high") {
  const seen: { url: string; auth: string | null; body: Record<string, unknown> }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({
      url: String(url),
      auth: new Headers(init?.headers).get("authorization"),
      body: JSON.parse(String(init?.body)),
    });
    return new Response(sse, { headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  try {
    const result = await createModelProviders()[provider]?.stream(
      { model, system: "s", messages: [{ role: "user", content: "hi" }], maxTokens: 20, effort },
      { apiKey: `${provider}-key`, onDelta() {} },
    );
    expect(result?.text).toBe("ok");
  } finally {
    globalThis.fetch = original;
  }
  return seen[0];
}

test("NVIDIA NIM calls its OpenAI-compatible chat endpoint and leaves Nemotron's thinking at its own default", async () => {
  const seen = await capture("nvidia", "nvidia:nvidia/nemotron-3.5-lightning-30b-a3b", "high");
  expect(PROVIDERS.nvidia.baseURL).toBe("https://integrate.api.nvidia.com/v1");
  expect(seen?.url).toBe("https://integrate.api.nvidia.com/v1/chat/completions");
  expect(seen?.auth).toBe("Bearer nvidia-key");
  expect(seen?.body).toMatchObject({ model: "nvidia/nemotron-3.5-lightning-30b-a3b" });
  // NVIDIA's catalog rejects the content-part array on system messages of several models.
  expect((seen?.body.messages as unknown[])?.[0]).toEqual({ role: "system", content: "s" });
  expect(seen?.body.reasoning_effort).toBeUndefined();
});

test("NVIDIA Kimi, Ultra and MiniMax use their documented reasoning_effort values", async () => {
  expect((await capture("nvidia", "nvidia:moonshotai/kimi-k3.1-pro", "none"))?.body.reasoning_effort).toBe("low");
  expect((await capture("nvidia", "nvidia:moonshotai/kimi-k3.1-pro", "medium"))?.body.reasoning_effort).toBe("high");
  expect((await capture("nvidia", "nvidia:nvidia/nemotron-3-ultra-550b-a55b", "none"))?.body.reasoning_effort).toBe(
    "none",
  );
  expect((await capture("nvidia", "nvidia:nvidia/nemotron-3-ultra-550b-a55b", "low"))?.body.reasoning_effort).toBe(
    "medium",
  );
  expect((await capture("nvidia", "nvidia:minimaxai/minimax-m3.1-flash", "none"))?.body.reasoning_effort).toBe("low");
});

test("SubQ Savant calls its OpenAI-compatible endpoint and maps the effort scale to low/high/max", async () => {
  expect(PROVIDERS.subq.baseURL).toBe("https://api.subq.ai/v1");
  expect((await capture("subq", "subq-savant-1.4", "none"))?.body.reasoning_effort).toBe("low");
  expect((await capture("subq", "subq-savant-1.4", "medium"))?.body.reasoning_effort).toBe("high");
  const low = await capture("subq", "subq-savant-1.4", "low");
  expect(low?.auth).toBe("Bearer subq-key");
  expect(low?.body.stream_options).toBeUndefined();
});

test("their catalog rows are tool-capable chat models with documented context and documented free prices", () => {
  expect(MODEL_CATALOG["nvidia:nvidia/nemotron-3.5-lightning-30b-a3b"]).toMatchObject({
    provider: "nvidia",
    cheap: true,
    router: true,
    recommended: true,
    tier: "small",
  });
  expect(contextWindowOf("nvidia:nvidia/nemotron-3.5-lightning-30b-a3b")).toBe(1_000_000);
  expect(contextWindowOf("nvidia:moonshotai/kimi-k3.1-pro")).toBe(1_048_576);
  expect(MODEL_CATALOG["nvidia:moonshotai/kimi-k3.1-pro"]?.efforts).toEqual(["max", "high", "low"]);
  expect(MODEL_CATALOG["nvidia:nvidia/nemotron-3-ultra-550b-a55b"]).toMatchObject({
    leastThinking: "off",
    efforts: ["high", "medium", "none"],
  });
  expect(contextWindowOf("subq-savant-1.4")).toBe(4_000_000);
  expect(MODEL_CATALOG["subq-savant-1.4"]).toMatchObject({
    provider: "subq",
    prices: { input: 0, output: 0 },
    efforts: ["max", "high", "low"],
    tier: "medium",
  });
});

test("Savant 1.5 uses its exact model id, documented prices and effort without replacing 1.4 in Auto", async () => {
  const id = "subq-savant-1.5";
  expect(MODEL_CATALOG[id]).toMatchObject({
    provider: "subq",
    label: "SubQ Savant 1.5",
    prices: { input: 50, output: 250, cacheRead: 5, cacheWrite: 50 },
    contextWindow: 4_000_000,
    efforts: ["max", "high", "low"],
    reasoning: true,
  });
  expect(MODEL_CATALOG[id]?.recommended).toBeFalsy();
  expect(MODEL_CATALOG[id]?.tier).toBeUndefined();
  const seen = await capture("subq", id, "high");
  expect(seen?.url).toBe("https://api.subq.ai/v1/chat/completions");
  expect(seen?.body).toMatchObject({ model: id, reasoning_effort: "high" });
  expect(seen?.body.stream_options).toBeUndefined();
});
