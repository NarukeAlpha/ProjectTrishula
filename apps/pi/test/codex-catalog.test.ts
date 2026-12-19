import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore, normalizeContext, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { describe, expect, it, vi } from "vitest";
import { registerCodexResearchModel } from "../src/pi/codex-catalog.js";
import { validateLockedDiscordProviderTransport } from "../src/assistant/profiles.js";
import { withAstraServiceTier } from "../src/pi/codex-transport.js";
import { CodexRuntime } from "../src/pi/codex-runtime.js";
import { createCodexJournalModelAdapter } from "../src/journal/model.js";

async function offlineRuntime() {
  return ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
}

describe("pinned Codex Astra catalog", () => {
  it("preserves every built-in model including gpt-6-astra, gpt-6.3-astra, and the built-in OAuth provider", async () => {
    const runtime = await offlineRuntime();
    const existing = [...runtime.getModels("openai-codex")];
    const oauth = runtime.getProvider("openai-codex")?.auth.oauth;
    registerCodexResearchModel(runtime);
    await runtime.refresh({ allowNetwork: false });
    for (const model of existing) expect(runtime.getModel("openai-codex", model.id)).toMatchObject({ id: model.id, api: model.api, contextWindow: model.contextWindow, thinkingLevelMap: model.thinkingLevelMap });
    const astra = runtime.getModel("openai-codex", "gpt-6-astra");
    const astra63 = runtime.getModel("openai-codex", "gpt-6.3-astra");
    expect(astra).toMatchObject({ id: "gpt-6-astra", api: "openai-codex-responses", provider: "openai-codex", baseUrl: "https://chatgpt.com/backend-api", contextWindow: 272_000, maxTokens: 128_000, thinkingLevelMap: { high: "high", xhigh: "xhigh", max: "max" }, input: ["text", "image"] });
    expect(astra63).toMatchObject({ id: "gpt-6.3-astra", api: "openai-codex-responses", provider: "openai-codex", baseUrl: "https://chatgpt.com/backend-api", contextWindow: 272_000, maxTokens: 128_000, thinkingLevelMap: { high: "high", xhigh: "xhigh", max: "max" }, input: ["text", "image"] });
    expect(runtime.getProvider("openai-codex")?.auth.oauth?.name).toBe(oauth?.name);
    expect(runtime.getProvider("openai-codex")?.auth.oauth?.isSubscription).toBe(true);
    expect(await runtime.listCredentials()).toEqual([]);
    const luna = runtime.getModel("openai-codex", "gpt-5.6-luna");
    if (!luna || !astra) throw new Error("Expected catalog models.");
    expect(() => validateLockedDiscordProviderTransport({ luna, sol: astra }, 272_000)).not.toThrow();
    registerCodexResearchModel(runtime);
    expect(runtime.getModels("openai-codex").filter((model) => model.id === "gpt-6-astra")).toHaveLength(1);
    expect(runtime.getModels("openai-codex").filter((model) => model.id === "gpt-6.3-astra")).toHaveLength(1);
  });

  it.each([
    ["gpt-6-astra", "xhigh", "priority"],
    ["gpt-6-astra", "max", "priority"],
    ["gpt-6.3-astra", "high", "default"],
  ] as const)("preserves %s %s and %s tier in the pinned transport without contacting a provider", async (modelId, reasoning, serviceTier) => {
    const runtime = await offlineRuntime();
    registerCodexResearchModel(runtime);
    const model = runtime.getModel("openai-codex", modelId);
    if (!model) throw new Error(`Expected Astra catalog model ${modelId}.`);
    const apiKey = `fixture.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "offline-test-account" } })).toString("base64url")}.unsigned`;
    const fetch = vi.fn<typeof globalThis.fetch>();
    const onPayload = vi.fn<NonNullable<SimpleStreamOptions["onPayload"]>>(() => {
      throw new Error("offline-payload-inspection-complete");
    });
    const options = { apiKey, reasoning, serviceTier, fetch, onPayload, maxRetries: 0 };
    const output = streamSimple({ ...model, api: "openai-codex-responses" }, normalizeContext({ messages: [] }), withAstraServiceTier(model, options));
    await output.result();
    expect(onPayload).toHaveBeenCalledOnce();
    const payload = onPayload.mock.calls[0]?.[0];
    expect(payload).toMatchObject({ model: modelId, reasoning: { effort: reasoning }, service_tier: serviceTier });
    expect(payload).not.toHaveProperty("temperature");
    expect(payload).not.toHaveProperty("top_p");
    expect(payload).not.toHaveProperty("prompt_cache_retention");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("defaults journal adapter calls to high reasoning and default service tier on gpt-6.3-astra", async () => {
    const runtime = await offlineRuntime();
    const model = runtime.getModel("openai-codex", "gpt-6.3-astra");
    if (!model) throw new Error("Expected gpt-6.3-astra catalog model.");
    const completeSimple = vi.spyOn(runtime, "completeSimple").mockImplementation(async (_m, _ctx, opts) => {
      const transformed = await opts?.onPayload?.({ model: "gpt-6.3-astra", input: [] }, model);
      expect(transformed).toMatchObject({ model: "gpt-6.3-astra", service_tier: "default" });
      expect(opts).toMatchObject({ reasoning: "high", serviceTier: "default" });
      return {
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        api: "openai-codex-responses",
        provider: "openai-codex",
        model: "gpt-6.3-astra",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: Date.now(),
      };
    });
    const codex = new CodexRuntime("unused");
    vi.spyOn(codex, "get").mockResolvedValue(runtime);
    vi.spyOn(codex, "requireModel").mockResolvedValue(model);
    const adapter = createCodexJournalModelAdapter(codex, "gpt-6.3-astra");
    await adapter.complete({ context: { messages: [] } });
    expect(completeSimple).toHaveBeenCalledOnce();
  });

  it("leaves non-Astra models, other providers, and unspecified tiers unchanged", async () => {
    const runtime = await offlineRuntime();
    const onPayload = vi.fn<NonNullable<SimpleStreamOptions["onPayload"]>>();
    const options = { serviceTier: "priority", onPayload };
    for (const id of ["gpt-5.6-luna", "gpt-5.6-terra", "gpt-5.6-sol"]) {
      const model = runtime.getModel("openai-codex", id);
      if (!model) throw new Error("Expected existing catalog model.");
      expect(withAstraServiceTier(model, options)).toBe(options);
    }
    expect(withAstraServiceTier({ id: "gpt-6-astra", provider: "openai" }, options)).toBe(options);
    expect(withAstraServiceTier({ id: "gpt-6.3-astra", provider: "openai" }, options)).toBe(options);
    const withoutTier = { onPayload };
    expect(withAstraServiceTier({ id: "gpt-6-astra", provider: "openai-codex" }, withoutTier)).toBe(withoutTier);
    expect(withAstraServiceTier({ id: "gpt-6.3-astra", provider: "openai-codex" }, withoutTier)).toBe(withoutTier);
    expect(onPayload).not.toHaveBeenCalled();
  });

  it("chains existing async payload hooks and preserves their replacement fields", async () => {
    const runtime = await offlineRuntime();
    registerCodexResearchModel(runtime);
    const model = runtime.getModel("openai-codex", "gpt-6-astra");
    if (!model) throw new Error("Expected Astra catalog model.");
    const payload = { model: model.id, input: [{ type: "message", content: "fixture" }], reasoning: { effort: "max" } };
    const replacement = { ...payload, input: [{ type: "compaction", content: "opaque-fixture" }], metadata: { hook: "preserved" }, service_tier: "default" };
    const onPayload = vi.fn<NonNullable<SimpleStreamOptions["onPayload"]>>().mockResolvedValue(replacement);
    const wrapped = withAstraServiceTier(model, { serviceTier: "priority", onPayload });
    await expect(wrapped.onPayload?.(payload, model)).resolves.toEqual({ ...replacement, service_tier: "priority" });
    expect(onPayload).toHaveBeenCalledWith({ ...payload, service_tier: "priority" }, model);
    expect(payload).not.toHaveProperty("service_tier");
    expect(replacement.service_tier).toBe("default");
  });

  it("preserves the payload when an existing observer returns no replacement", async () => {
    const runtime = await offlineRuntime();
    registerCodexResearchModel(runtime);
    const model = runtime.getModel("openai-codex", "gpt-6.3-astra");
    if (!model) throw new Error("Expected Astra 6.3 catalog model.");
    const payload = { model: model.id, input: [], reasoning: { effort: "high" }, extra: "retained" };
    const onPayload = vi.fn<NonNullable<SimpleStreamOptions["onPayload"]>>().mockResolvedValue(undefined);
    const wrapped = withAstraServiceTier(model, { serviceTier: "default", onPayload });
    await expect(wrapped.onPayload?.(payload, model)).resolves.toEqual({ ...payload, service_tier: "default" });
    expect(onPayload).toHaveBeenCalledOnce();
  });
});
