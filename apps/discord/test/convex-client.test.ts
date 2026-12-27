import { afterEach, describe, expect, it, vi } from "vitest";
import type { DiscordGatewayConfig } from "../src/config.js";
import {
  ConvexDiscordClient,
  type RunIdentity,
} from "../src/convex/client.js";
import type {
  PortableCheckpointRequest,
  PortableCheckpointResponse,
} from "../src/personality-contracts.js";

const config: DiscordGatewayConfig = {
  environment: "test",
  host: "127.0.0.1",
  port: 8_080,
  discordBotToken: undefined,
  chartImgApiKey: undefined,
  discordOwnerId: "owner-1",
  convexSharedSecret: "c".repeat(32),
  piSharedSecret: "p".repeat(32),
  convexSiteUrl: "https://convex.example/http",
  piServiceUrl: "https://pi.example",
  loopPollIntervalMs: 5_000,
  outboxPollIntervalMs: 2_000,
  channelSyncIntervalMs: 300_000,
  leaseHeartbeatIntervalMs: 30_000,
  requestTimeoutMs: 30_000,
  agentTimeoutMs: 600_000,
  maxReconcileMessages: 500,
  durableConversationsEnabled: true,
  marketResearchEnabled: false,
  marketResearchChartsEnabled: false,
  marketResearchPollIntervalMs: 5_000,
  portableCheckpointsEnabled: false,
};

const run: RunIdentity = {
  guildId: "guild-1",
  channelId: "channel-1",
  runId: "run-1",
  generation: 2,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Discord ingestion and work notifications", () => {
  const message = {
    guildId: "123", channelId: "456", authorId: "789", messageId: "999",
    authorName: "Test", content: "Hello", mentionsBot: false, isBot: false, createdAt: 123,
  };

  it.each(["market_research_forum", "not_monitored"])("ignores only a routed 409 for %s", async (error) => {
    const onWork = vi.fn();
    const client = new ConvexDiscordClient(config, "instance", onWork);
    const body = { ok: false, operation: "ingestMessage", error };
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json(body, { status: 409 }))
      .mockResolvedValueOnce(Response.json(body, { status: 500 }))
      .mockResolvedValueOnce(Response.json({ ...body, error: "message_id_conflict" }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ ...body, operation: "claimLoop" }, { status: 409 })));
    await expect(client.ingestMessage(message)).resolves.toBeNull();
    await expect(client.ingestMessage(message)).rejects.toMatchObject({ status: 500 });
    await expect(client.ingestMessage(message)).rejects.toMatchObject({ code: "message_id_conflict" });
    await expect(client.ingestMessage(message)).rejects.toMatchObject({ status: 409 });
    expect(onWork).not.toHaveBeenCalled();
  });

  it("wakes for new ambient messages and queued replies, including after a long agent call", async () => {
    const onWork = vi.fn();
    const client = new ConvexDiscordClient(config, "instance", onWork);
    const ingested = (duplicate: boolean) => Response.json({
      ok: true, operation: "ingestMessage", result: { accepted: true, sequence: 1, duplicate, shouldSchedule: false },
    });
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(ingested(false))
      .mockResolvedValueOnce(ingested(true))
      .mockResolvedValueOnce(Response.json({
        ok: true, operation: "enqueueReply",
        result: { accepted: true, duplicate: false, outboxId: "outbox-1", status: "pending" },
      }))
      .mockRejectedValueOnce(new Error("response lost")));
    await client.ingestMessage(message);
    await client.ingestMessage(message);
    expect(onWork).toHaveBeenCalledOnce();
    const reply = {
      ...run, targetChannelId: "456", idempotencyKey: "reply-1", replyKind: "final" as const,
      content: "Hello!", recheckRequested: false, finalizesLoop: true,
    };
    await client.enqueueReply(reply);
    expect(onWork).toHaveBeenCalledTimes(2);
    await expect(client.enqueueReply(reply)).rejects.toThrow("response lost");
    expect(onWork).toHaveBeenCalledTimes(3);
  });
});

describe("Convex Discord heartbeats", () => {
  it("negotiates durable responses and sends only strict nested run fields", async () => {
    const requests: unknown[] = [];
    const protocolHeaders: Array<string | null> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        const request: unknown = JSON.parse(String(init?.body));
        requests.push(request);
        protocolHeaders.push(new Headers(init?.headers).get("x-trishula-discord-protocol"));
        return new Response(
          JSON.stringify({
            ok: true,
            operation: "heartbeat",
            result: { gatewayAccepted: true, loopAccepted: true },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }),
    );

    const client = new ConvexDiscordClient(config, "discord-instance-1");
    await expect(client.heartbeatRun(run, "acknowledging")).resolves.toBe(
      true,
    );
    await expect(client.renewRunLease(run)).resolves.toBe(true);

    expect(requests).toEqual([
      {
        operation: "heartbeat",
        actorId: "owner-1",
        instanceId: "discord-instance-1",
        status: "online",
        run: {
          channelId: "channel-1",
          runId: "run-1",
          generation: 2,
          stage: "acknowledging",
        },
      },
      {
        operation: "heartbeat",
        actorId: "owner-1",
        instanceId: "discord-instance-1",
        status: "online",
        run: {
          channelId: "channel-1",
          runId: "run-1",
          generation: 2,
        },
      },
    ]);
    expect(protocolHeaders).toEqual(["native-v2", "native-v2"]);
  });
});

describe("Convex outbox conversation epochs", () => {
  function mockReply(epoch: number | undefined, conversationGeneration = 1) {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      operation: "listRunnable",
      result: {
        channels: [],
        replies: [{
          outboxId: "outbox_1", sourceGuildId: "123", sourceChannelId: "456", guildId: "123", channelId: "456",
          runId: "run_1", generation: 1, conversationId: "discord:123", epoch, conversationGeneration,
          routingGeneration: 1, turnId: "turn_1", conversationLeaseToken: "lease_1", replyKind: "final",
          status: "pending", content: "Done.", deliveryState: "pending", recheckRequested: false,
          finalizesLoop: true, deliveryToken: "delivery_1", nonce: "123456789", payloadHash: "a".repeat(64),
          attempts: 0, createdAt: 1,
        }],
      },
    }), { status: 200, headers: { "content-type": "application/json" } })));
    return new ConvexDiscordClient(config, "discord-instance-1");
  }

  it.each([0, 1])("restores a reply fence at epoch %s", async (epoch) => {
    const result = await mockReply(epoch).listRunnable("outbox-worker");
    expect(result.replies[0]?.fence).toEqual({
      conversationId: "discord:123", epoch, generation: 1, routingGeneration: 1,
      turnId: "turn_1", leaseToken: "lease_1",
    });
  });

  it.each([-1, 0.5, undefined])("rejects an invalid or missing epoch %s", async (epoch) => {
    await expect(mockReply(epoch).listRunnable("outbox-worker")).rejects.toThrow();
  });

  it.each([0, -1, 0.5])("still rejects inactive or invalid generation %s", async (generation) => {
    await expect(mockReply(0, generation).listRunnable("outbox-worker")).rejects.toThrow();
  });
});

describe("Convex portable checkpoints", () => {
  it("forwards a validated opaque artifact only on the durable protocol", async () => {
    let body: unknown;
    let protocol: string | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        // SAFETY: The client serializes this request body as JSON immediately before fetch.
        body = JSON.parse(String(init?.body)) as unknown;
        protocol = new Headers(init?.headers).get("x-trishula-discord-protocol");
        return new Response(JSON.stringify({
          ok: true,
          operation: "storePortableCheckpoint",
          result: {
            accepted: true,
            duplicate: false,
            checkpointId: "checkpoint:native:1",
            status: "active",
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }),
    );
    const request: PortableCheckpointRequest = {
      profile: "portable_checkpoint",
      requestId: "checkpoint:native:1",
      conversation: {
        ownerId: "owner-1",
        ownerBindingVersion: 1,
        guildId: "123456789012345678",
        conversationId: "discord:123456789012345678",
        epoch: 1,
        generation: 2,
        routingGeneration: 3,
        revision: 4,
        personalityVersion: "trishula-discord-v1",
        systemPromptHash: "a".repeat(64),
        capabilityProfileHash: "b".repeat(64),
      },
      sourceContextHash: "c".repeat(64),
      compactedThroughOrdinal: 3,
      sourceEvents: [{
        eventId: "event:3",
        ordinal: 3,
        role: "human",
        authorId: "234567890123456789",
        content: "Keep the correction.",
        createdAt: "2026-09-07T12:00:00.000Z",
      }],
      retainedRecentEventIds: ["event:4"],
      inputEstimatedTokens: 100,
    };
    const response: PortableCheckpointResponse = {
      profile: "portable_checkpoint",
      checkpointId: request.requestId,
      portableSummary: {
        participants: [{ authorId: "234567890123456789" }],
        acceptedFacts: [],
        corrections: [],
        unresolvedQuestions: [],
        commitments: [],
        conversationPreferences: [],
        sourceFreshnessNotes: [],
      },
      estimator: {
        exact: false,
        version: "utf8-bytes-div-3-plus-message-overhead:v1",
        inputEstimatedTokens: 100,
        outputEstimatedTokens: 20,
        estimatedSavedTokens: 80,
        serializedBytes: 100,
      },
      nativeCompaction: {
        schemaVersion: 1,
        implementationVersion: "responses-compaction-v2-pi-0_84_1-v1",
        provider: "openai-codex",
        model: "gpt-5.6-luna",
        replacementHistory: [{ type: "compaction", encrypted_content: "opaque" }],
        artifactSha256: "d".repeat(64),
        serializedBytes: 52,
        usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
        requestEvidence: {
          store: false,
          transport: "sse",
          betaFeature: "remote_compaction_v2",
          endpoint: "chatgpt-codex-responses",
        },
      },
    };

    const client = new ConvexDiscordClient(config, "discord-instance-1");
    await expect(client.storePortableCheckpoint(request, response)).resolves.toBeUndefined();
    expect(protocol).toBe("native-v2");
    expect(body).toMatchObject({
      operation: "storePortableCheckpoint",
      nativeCompaction: response.nativeCompaction,
    });
  });

  it("invalidates rejected opaque state with the exact native-v2 fence", async () => {
    let body: unknown;
    let protocol: string | null = null;
    vi.stubGlobal("fetch", vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      // SAFETY: The client serializes this request body as JSON immediately before fetch.
      body = JSON.parse(String(init?.body)) as unknown;
      protocol = new Headers(init?.headers).get("x-trishula-discord-protocol");
      return new Response(JSON.stringify({
        ok: true,
        operation: "invalidateNativeCheckpoint",
        result: { accepted: true, invalidated: true },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }));

    const client = new ConvexDiscordClient(config, "discord-instance-1");
    await expect(client.invalidateNativeCheckpoint({
      guildId: "123456789012345678",
      conversationId: "discord:123456789012345678",
      checkpointId: "checkpoint:native:1",
      epoch: 1,
      ownerBindingVersion: 2,
      revision: 10,
      generation: 3,
      routingGeneration: 4,
    })).resolves.toBeUndefined();

    expect(protocol).toBe("native-v2");
    expect(body).toEqual({
      operation: "invalidateNativeCheckpoint",
      actorId: "owner-1",
      guildId: "123456789012345678",
      conversationId: "discord:123456789012345678",
      checkpointId: "checkpoint:native:1",
      epoch: 1,
      expectedOwnerBindingVersion: 2,
      expectedRevision: 10,
      expectedGeneration: 3,
      expectedRoutingGeneration: 4,
    });
  });
});
