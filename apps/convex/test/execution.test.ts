import { afterEach, describe, expect, it, vi } from "vitest";
import {
  executionRequest,
  executionServiceName,
  executionUrl,
  journalExecutionUrl,
} from "../convex/lib/execution.js";

const originalDomainSuffix = process.env.EXECUTION_PRIVATE_DOMAIN_SUFFIX;
const originalSharedSecret = process.env.SERVICE_SHARED_SECRET;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (originalDomainSuffix === undefined) delete process.env.EXECUTION_PRIVATE_DOMAIN_SUFFIX;
  else process.env.EXECUTION_PRIVATE_DOMAIN_SUFFIX = originalDomainSuffix;
  if (originalSharedSecret === undefined) delete process.env.SERVICE_SHARED_SECRET;
  else process.env.SERVICE_SHARED_SECRET = originalSharedSecret;
});

describe("actor-derived Pi routing", () => {
  it("derives the documented deterministic service name", async () => {
    await expect(executionServiceName("user_01HWORKOSALLOWED")).resolves.toBe(
      "pi-u-f5bd51748dab9767072f",
    );
  });

  it("keeps distinct actors on distinct private service URLs", async () => {
    vi.stubEnv("EXECUTION_BASE_URL", "");
    process.env.EXECUTION_PRIVATE_DOMAIN_SUFFIX = "railway.internal:8080";
    process.env.SERVICE_SHARED_SECRET = "test-only-secret";

    const first = await executionUrl("user_01HWORKOSALLOWED", "/runs");
    const second = await executionUrl("user_01HWORKOSSECOND", "/runs");

    expect(first).toBe(
      "http://pi-u-f5bd51748dab9767072f.railway.internal:8080/runs",
    );
    expect(second).not.toBe(first);
  });

  it("routes Web Chat, Journal and OAuth requests to a shared Pi without replacing the actor", async () => {
    vi.stubEnv("EXECUTION_BASE_URL", "http://pi.railway.internal:8080/");
    vi.stubEnv("EXECUTION_PRIVATE_DOMAIN_SUFFIX", "");
    vi.stubEnv("JOURNAL_AGENT_BASE_URL", "");
    vi.stubEnv("MARKET_RESEARCH_OWNER_ID", "a_different_user");
    vi.stubEnv("SERVICE_SHARED_SECRET", "test-only-secret");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());
    for (const actorId of ["user_a", "user_b"]) {
      for (const path of ["/runs", "/connections/robinhood/start"]) {
        await executionRequest(actorId, path, { actorId });
        expect(fetchMock).toHaveBeenLastCalledWith(
          `http://pi.railway.internal:8080${path}`,
          expect.objectContaining({
            method: "POST",
            body: JSON.stringify({ actorId }),
            redirect: "error",
            signal: expect.any(AbortSignal),
          }),
        );
      }
      await expect(journalExecutionUrl(actorId, "/v1/journal/runs"))
        .resolves.toBe("http://pi.railway.internal:8080/v1/journal/runs");
    }
    await expect(executionUrl("bad actor", "/runs")).rejects.toThrow("actor ID");
    vi.stubEnv("EXECUTION_BASE_URL", "https://name:pass@pi.example.com");
    await expect(executionUrl("user_a", "/runs")).rejects.toThrow("EXECUTION_BASE_URL");
  });

  it("passes an explicit deadline signal to bounded execution requests", async () => {
    process.env.EXECUTION_PRIVATE_DOMAIN_SUFFIX = "railway.internal:8080";
    process.env.SERVICE_SHARED_SECRET = "test-only-secret";
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 202 }),
    );

    await executionRequest(
      "user_01HWORKOSALLOWED",
      "/market-research/jobs",
      { editionId: "MR-2026-09-07" },
      { timeoutMs: 15_000 },
    );

    const request = fetchMock.mock.calls[0];
    const init = request?.[1];
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.signal?.aborted).toBe(false);
  });
});
