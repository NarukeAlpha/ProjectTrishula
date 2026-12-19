import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { interactiveActorBinding } from "../src/identity/actor-binding.js";

const base = {
  NODE_ENV: "test",
  SERVICE_SHARED_SECRET: "a-secure-service-secret-with-32-chars",
  PI_DISCORD_SHARED_SECRET: "an-independent-discord-secret-with-32-chars",
  CONVEX_SITE_URL: "http://convex.internal/http",
};

describe("loadConfig", () => {
  it("loads strict defaults", () => {
    const config = loadConfig(base);
    expect(config.globalConcurrency).toBe(4);
    expect(config.batchWindowMs).toBe(25);
    expect(config.piAuthPath).toBe("/data/auth.json");
    expect(config.piModel).toBe("gpt-6.3-astra");
    expect(config.piServiceTier).toBe("default");
    expect(config.brokerMode).toBe("mock");
    expect(config.robinhoodOAuthRedirectUri).toBe("http://127.0.0.1:8787/callback");
    expect(config.multiActorEnabled).toBe(false);
    expect(config.piCredentialKeyVersion).toBe(1);
    expect(config.discordSharedSecret).toBe(base.PI_DISCORD_SHARED_SECRET);
    expect(config.marketResearchEnabled).toBe(false);
    expect(config.exaApiKey).toBeUndefined();
    expect(config.exaSearchConcurrency).toBe(2);
    expect(config.exaContentsConcurrency).toBe(5);
    expect(config.exaMaxSearchRequestsPerEdition).toBe(12);
    expect(config.exaMaxContentPagesPerEdition).toBe(24);
    expect(config.marketDataProviderId).toBe("disabled");
    expect(config.financialDatasetsOwnerDecision).toBe("pending");
    expect(config.financialDatasetsMaxCostUsdPerRequest).toBeUndefined();
    expect(config).toMatchObject({
      trishulaLunaModel: "gpt-5.6-luna",
      trishulaLunaReasoningEffort: "xhigh",
      trishulaLunaServiceTier: "priority",
      trishulaSolModel: "gpt-6-astra",
      trishulaSolReasoningEffort: "max",
      trishulaSolServiceTier: "priority",
      trishulaPersonalityVersion: "trishula-discord-v1",
      trishulaLunaProfileVersion: "luna-frontman-v1",
      trishulaSolProfileVersion: "sol-research-v1",
      trishulaModelContextWindow: 272_000,
      trishulaLunaMaxOutputTokens: 8_000,
      trishulaSolMaxOutputTokens: 16_000,
      trishulaResearchPacketTokenTarget: 2_500,
      trishulaResearchPacketMaxBytes: 16_384,
      trishulaRecentTailTokenBudget: 20_000,
      trishulaMaxAutonomousRechecks: 2,
      trishulaAmbientMinConfidence: 0.85,
      trishulaAmbientMinAdditiveValue: 0.9,
      trishulaCompactionReserve: 32_000,
      trishulaCompactionThreshold: 190_400,
      trishulaDurableConversationsEnabled: true,
      trishulaHotSessionReuseEnabled: true,
      trishulaPortableCheckpointsEnabled: false,
      trishulaNativeCompactionEnabled: false,
    });
  });

  it("migrates active Sol settings to Astra without changing efforts or other models", () => {
    const config = loadConfig({ ...base, TRISHULA_SOL_MODEL: "gpt-5.6-sol", PI_MARKET_RESEARCH_MODEL: "gpt-5.6-sol", PI_MODEL: "gpt-5.6-sol" });
    expect(config).toMatchObject({ trishulaSolModel: "gpt-6-astra", marketResearchModel: "gpt-6-astra", piModel: "gpt-6-astra", trishulaSolReasoningEffort: "max", trishulaSolServiceTier: "priority", trishulaLunaModel: "gpt-5.6-luna", trishulaLunaReasoningEffort: "xhigh", trishulaModelContextWindow: 272_000 });
    expect(loadConfig(base).marketResearchModel).toBe("gpt-6-astra");
    expect(loadConfig({ ...base, TRISHULA_SOL_MODEL: "gpt-6-astra" }).trishulaSolModel).toBe("gpt-6-astra");
    expect(loadConfig({ ...base, PI_MARKET_RESEARCH_MODEL: "gpt-5.6-luna" }).marketResearchModel).toBe("gpt-5.6-luna");
    expect(() => loadConfig({ ...base, TRISHULA_SOL_MODEL: "gpt-5.6-terra" })).toThrow(/TRISHULA_SOL_MODEL/);
  });

  it("rejects model drift and gates opaque compaction on a reviewed live probe", () => {
    expect(() => loadConfig({
      ...base,
      TRISHULA_LUNA_MODEL: "gpt-5.6-terra",
    })).toThrow(/TRISHULA_LUNA_MODEL/);
    expect(() => loadConfig({
      ...base,
      TRISHULA_SOL_REASONING_EFFORT: "ultra",
    })).toThrow(/TRISHULA_SOL_REASONING_EFFORT/);
    expect(() => loadConfig({
      ...base,
      TRISHULA_NATIVE_COMPACTION_ENABLED: "true",
      TRISHULA_PORTABLE_CHECKPOINTS_ENABLED: "true",
    })).toThrow(/LIVE_PROBE_ATTESTATION/);
    expect(() => loadConfig({
      ...base,
      TRISHULA_NATIVE_COMPACTION_ENABLED: "true",
      TRISHULA_NATIVE_COMPACTION_LIVE_PROBE_ATTESTATION:
        "responses-compaction-v2-pi-0_84_1-live-2026-09-07",
    })).toThrow(/PORTABLE_CHECKPOINTS_ENABLED/);
    expect(loadConfig({
      ...base,
      TRISHULA_NATIVE_COMPACTION_ENABLED: "true",
      TRISHULA_PORTABLE_CHECKPOINTS_ENABLED: "true",
      TRISHULA_NATIVE_COMPACTION_LIVE_PROBE_ATTESTATION:
        "responses-compaction-v2-pi-0_84_1-live-2026-09-07",
    }).trishulaNativeCompactionEnabled).toBe(true);
    expect(loadConfig({
      ...base,
      TRISHULA_PORTABLE_CHECKPOINTS_ENABLED: "true",
    }).trishulaPortableCheckpointsEnabled).toBe(true);
    expect(() => loadConfig({
      ...base,
      TRISHULA_MODEL_CONTEXT_WINDOW: "400000",
    })).toThrow(/TRISHULA_MODEL_CONTEXT_WINDOW/);
    expect(() => loadConfig({
      ...base,
      TRISHULA_PERSONALITY_VERSION: "unreviewed-v2",
    })).toThrow(/TRISHULA_PERSONALITY_VERSION/);
    expect(() => loadConfig({
      ...base,
      TRISHULA_RESEARCH_PACKET_MAX_BYTES: "20000",
    })).toThrow(/TRISHULA_RESEARCH_PACKET_MAX_BYTES/);
  });

  it("requires HTTPS for the production Convex endpoint", () => {
    expect(() => loadConfig({ ...base, NODE_ENV: "production" })).toThrow(/HTTPS/);
  });

  it("requires a bound actor in production", () => {
    expect(() => loadConfig({
      ...base,
      NODE_ENV: "production",
      CONVEX_SITE_URL: "https://convex.example.com/http",
    })).toThrow(/BOUND_ACTOR_ID/);
  });

  it("requires the exact Convex HTTP actions prefix", () => {
    expect(() => loadConfig({ ...base, CONVEX_SITE_URL: "http://convex.internal" })).toThrow(/\/http/);
  });

  it("requires the dedicated Robinhood callback path", () => {
    expect(() => loadConfig({
      ...base,
      ROBINHOOD_OAUTH_REDIRECT_URI: "http://convex.internal/http/oauth/robinhood/callback",
    })).toThrow(/\/http\/broker\/robinhood\/callback/);
  });

  it("requires an HTTPS Robinhood callback in production", () => {
    expect(() => loadConfig({
      ...base,
      NODE_ENV: "production",
      CONVEX_SITE_URL: "https://convex.example.com/http",
      BOUND_ACTOR_ID: "actor_1",
      ROBINHOOD_OAUTH_REDIRECT_URI: "http://convex.example.com/http/broker/robinhood/callback",
    })).toThrow(/ROBINHOOD_OAUTH_REDIRECT_URI must use HTTPS/);
  });

  it("accepts loopback redirect URIs and multi-actor mode in production", () => {
    const config = loadConfig({
      ...base,
      NODE_ENV: "production",
      CONVEX_SITE_URL: "https://convex.example.com/http",
      MULTI_ACTOR_ENABLED: "true",
      BOUND_ACTOR_ID: "legacy_owner",
      ROBINHOOD_OAUTH_REDIRECT_URI: "http://localhost:9999/callback",
    });
    expect(config.multiActorEnabled).toBe(true);
    expect(config.boundActorId).toBe("legacy_owner");
    expect(interactiveActorBinding(config)).toBeUndefined();
    expect(config.robinhoodOAuthRedirectUri).toBe("http://localhost:9999/callback");
  });

  it("accepts the dedicated HTTPS callback in production", () => {
    const config = loadConfig({
      ...base,
      NODE_ENV: "production",
      CONVEX_SITE_URL: "https://convex.example.com/http",
      BOUND_ACTOR_ID: "actor_1",
      ROBINHOOD_OAUTH_REDIRECT_URI: "https://convex.example.com/http/broker/robinhood/callback",
    });
    expect(config.robinhoodOAuthRedirectUri).toBe("https://convex.example.com/http/broker/robinhood/callback");
    expect(config.boundActorId).toBe("actor_1");
    expect(interactiveActorBinding(config)).toBe("actor_1");
  });

  it("requires an independent credential key in Robinhood mode", () => {
    expect(() => loadConfig({ ...base, BROKER_MODE: "robinhood" })).toThrow(/PI_CREDENTIAL_ENCRYPTION_KEY/);
  });

  it("does not fall back to the service secret for broker encryption", () => {
    const config = loadConfig(base);
    expect(config.piCredentialEncryptionKey).toBeUndefined();
  });

  it("requires a dedicated Discord agent secret", () => {
    expect(() => loadConfig({
      ...base,
      PI_DISCORD_SHARED_SECRET: base.SERVICE_SHARED_SECRET,
    })).toThrow(/must be independent/);
  });

  it("rejects batching windows above 100 milliseconds", () => {
    expect(() => loadConfig({ ...base, RESULT_BATCH_WINDOW_MS: "101" })).toThrow(/configuration/);
  });

  it("starts without an Exa key while market research is disabled", () => {
    expect(loadConfig(base).marketResearchEnabled).toBe(false);
  });

  it("requires an Exa key only when market research is enabled", () => {
    expect(() => loadConfig({ ...base, MARKET_RESEARCH_ENABLED: "true" })).toThrow(/EXA_API_KEY/);
    const config = loadConfig({
      ...base,
      MARKET_RESEARCH_ENABLED: "true",
      EXA_API_KEY: "test-exa-key-not-a-production-secret",
    });
    expect(config.marketResearchEnabled).toBe(true);
    expect(config.exaApiKey).toBe("test-exa-key-not-a-production-secret");
  });

  it("requires explicit approval and a cost cap for Financial Datasets", () => {
    expect(() => loadConfig({
      ...base,
      MARKET_DATA_PROVIDER_ID: "exa_financial_datasets",
    })).toThrow(/approved owner decision/);
    const config = loadConfig({
      ...base,
      MARKET_DATA_PROVIDER_ID: "exa_financial_datasets",
      EXA_FINANCIAL_DATASETS_OWNER_DECISION: "approved",
      EXA_FINANCIAL_DATASETS_MAX_COST_USD_PER_REQUEST: "0.25",
    });
    expect(config.marketDataProviderId).toBe("exa_financial_datasets");
    expect(config.financialDatasetsOwnerDecision).toBe("approved");
    expect(config.financialDatasetsMaxCostUsdPerRequest).toBe(0.25);
  });

  it("loads optional journal configuration with valid Codex defaults", () => {
    const defaults = loadConfig(base);
    expect(defaults.chartImgApiKey).toBeUndefined();
    expect(defaults.chartImgPlan).toBe("pro");
    expect(defaults.convexCloudOrigin).toBeUndefined();
    expect(defaults.journalModel).toBe("gpt-6.3-astra");
    expect(defaults.journalReasoningEffort).toBe("high");
    expect(defaults.journalServiceTier).toBe("default");

    const blankKey = loadConfig({
      ...base,
      CHART_IMG_API_KEY: "   ",
      CONVEX_CLOUD_ORIGIN: "   ",
    });
    expect(blankKey.chartImgApiKey).toBeUndefined();
    expect(blankKey.convexCloudOrigin).toBeUndefined();

    const configured = loadConfig({
      ...base,
      CHART_IMG_API_KEY: "test-chart-img-key",
      CHART_IMG_PLAN: "mega",
      CONVEX_CLOUD_ORIGIN: "https://cloud.convex.example.com/",
      JOURNAL_MODEL: "gpt-5.6-sol",
      JOURNAL_REASONING_EFFORT: "xhigh",
    });
    expect(configured.chartImgApiKey).toBe("test-chart-img-key");
    expect(configured.chartImgPlan).toBe("mega");
    expect(configured.convexCloudOrigin).toBe("https://cloud.convex.example.com");
    expect(configured.journalModel).toBe("gpt-6-astra");
    expect(configured.journalReasoningEffort).toBe("xhigh");

    expect(() => loadConfig({
      ...base,
      NODE_ENV: "production",
      CONVEX_SITE_URL: "https://site.convex.example.com/http",
      BOUND_ACTOR_ID: "actor_1",
      CONVEX_CLOUD_ORIGIN: "http://cloud.convex.example.com",
    })).toThrow(/CONVEX_CLOUD_ORIGIN must use HTTPS/);
  });
});
