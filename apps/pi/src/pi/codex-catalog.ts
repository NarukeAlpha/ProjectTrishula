import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

export const ASTRA_CODEX_MODEL_ID = "gpt-6-astra";
export const ASTRA_6_3_CODEX_MODEL_ID = "gpt-6.3-astra";

const ASTRA_CODEX_MODEL_IDS = new Set([
  ASTRA_CODEX_MODEL_ID,
  "gpt-6.2-astra",
  ASTRA_6_3_CODEX_MODEL_ID,
]);

export function isAstraCodexModel(modelId: string): boolean {
  return ASTRA_CODEX_MODEL_IDS.has(modelId);
}

/** Ensure the Codex Astra research model exists without replacing built-in Pi 1.10.0 definitions. */
export function registerCodexResearchModel(runtime: ModelRuntime): void {
  if (runtime.getModel("openai-codex", ASTRA_CODEX_MODEL_ID) !== undefined) {
    return;
  }
  runtime.registerProvider("openai-codex", {
    models: [...runtime.getModels("openai-codex"), {
      id: ASTRA_CODEX_MODEL_ID,
      name: "GPT-6 Astra",
      api: "openai-codex-responses",
      reasoning: true,
      thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
      input: ["text", "image"],
      // API-equivalent estimates, not subscription charges: https://developers.openai.com/api/docs/pricing
      cost: {
        input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5,
        tiers: [{ inputTokensAbove: 272_000, input: 20, output: 75, cacheRead: 2, cacheWrite: 25 }],
      },
      // Keep the existing application budget even though Astra supports a larger context.
      contextWindow: 272_000,
      maxTokens: 128_000,
      compat: { supportsOpenAIGrammarTools: true, supportsToolSearch: true },
    }],
  });
}
