import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { wakePublisher } from "../convex/market_research_dispatch.js";

// SAFETY: Convex exposes the registered action handler. This action uses no context or arguments.
const wake = (wakePublisher as typeof wakePublisher & { _handler: () => Promise<void> })._handler;

describe("private publication wake", () => {
  beforeEach(() => {
    vi.stubEnv("DISCORD_GATEWAY_SHARED_SECRET", "test-gateway-secret");
    vi.stubEnv("DISCORD_GATEWAY_HOST", "discord.railway.internal");
    vi.stubEnv("DISCORD_GATEWAY_PORT", "8080");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 202 })));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("sends a bounded, authenticated POST without edition data", async () => {
    await wake();
    expect(fetch).toHaveBeenCalledWith("http://discord.railway.internal:8080/internal/market-research/wake", {
      method: "POST", redirect: "error", headers: { authorization: "Bearer test-gateway-secret" },
      signal: expect.any(AbortSignal),
    });
  });

  it("does not send credentials outside the private network", async () => {
    vi.stubEnv("DISCORD_GATEWAY_HOST", "discord.railway.internal@external.invalid");
    await expect(wake()).rejects.toThrow("not configured");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports an unavailable gateway without claiming work", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(wake()).rejects.toThrow("wake failed");
  });
});
