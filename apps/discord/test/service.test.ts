import { Events } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { loadConfig } from "../src/config.js";
import { ForumPublisher } from "../src/market-research/forum-publisher.js";
import { QueuePoller, IDLE_INTERVAL_MS } from "../src/runtime/queue-poller.js";
import { DiscordGatewayService, serviceHealth } from "../src/service.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const config = loadConfig({
  NODE_ENV: "test", HOST: "127.0.0.1", DISCORD_OWNER_ID: "owner",
  CONVEX_DISCORD_SHARED_SECRET: "x".repeat(32), PI_DISCORD_SHARED_SECRET: "p".repeat(32),
  CONVEX_SITE_URL: "http://localhost/http", PI_SERVICE_URL: "http://localhost",
  MARKET_RESEARCH_ENABLED: "true",
});

describe("Discord gateway service", () => {
  it("stays healthy but not ready before the Discord token is configured", () => {
    expect(
      serviceHealth({
        configured: false,
        connected: false,
        guildCount: 0,
        readyAt: null,
      }),
    ).toEqual({
      statusCode: 200,
      body: {
        status: "not_configured",
        discord: {
          configured: false,
          connected: false,
          guildCount: 0,
          readyAt: null,
        },
        marketResearch: {
          enabled: false,
          chartsEnabled: false,
        },
      },
    });
  });

  it("batches the three idle checks every 15 minutes and wakes both queues on resume", async () => {
    vi.useFakeTimers();
    const service = new DiscordGatewayService({ ...config, port: 0, discordBotToken: "test" });
    const gateway = service["gateway"];
    vi.spyOn(gateway.client, "isReady").mockReturnValue(true);
    vi.spyOn(gateway, "start").mockImplementation(async () => {
      if (gateway.client.isReady()) gateway.client.emit(Events.ClientReady, gateway.client);
    });
    const sync = vi.spyOn(service["convex"], "syncGuilds").mockResolvedValue({
      guildCount: 0, channelCount: 0, syncedAt: 1, monitoredChannels: [],
    });
    const heartbeat = vi.spyOn(service["convex"], "heartbeatGateway").mockResolvedValue(undefined);
    const work = vi.spyOn(service["convex"], "listRunnable").mockResolvedValue({ channels: [], replies: [] });
    const publish = vi.spyOn(ForumPublisher.prototype, "poll").mockResolvedValue(false);
    try {
      await service.start();
      expect(work).toHaveBeenCalledOnce();
      expect(publish).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      for (const check of [sync, work, publish]) check.mockClear();
      for (let tick = 1; tick <= 4; tick += 1) {
        await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
        for (const check of [sync, work, publish]) expect(check).toHaveBeenCalledTimes(tick - 1);
        await vi.advanceTimersByTimeAsync(1);
        for (const check of [sync, work, publish]) expect(check).toHaveBeenCalledTimes(tick);
      }
      expect(heartbeat).not.toHaveBeenCalled();
      gateway.client.emit(Events.ShardResume, 0, 0);
      for (const check of [sync, work, publish]) expect(check).toHaveBeenCalledTimes(5);
    } finally {
      await service.stop();
    }
  });

  it("accepts only authenticated publication hints while the gateway is ready", async () => {
    const service = new DiscordGatewayService({ ...config, port: 0 });
    const poll = vi.spyOn(ForumPublisher.prototype, "poll").mockResolvedValue(false);
    try {
      await service.start();
      const { port } = z.object({ port: z.number() }).parse(service["server"]?.address());
      const wake = (token: string) => fetch(`http://127.0.0.1:${port}/internal/market-research/wake`, {
        method: "POST", headers: { authorization: `Bearer ${token}` },
      });
      expect((await wake(config.convexSharedSecret)).status).toBe(503);
      vi.spyOn(service["gateway"].client, "isReady").mockReturnValue(true);
      expect((await wake(config.piSharedSecret)).status).toBe(401);
      expect((await wake("short")).status).toBe(401);
      expect(poll).not.toHaveBeenCalled();
      expect((await wake(config.convexSharedSecret)).status).toBe(202);
      expect(poll).toHaveBeenCalledOnce();
    } finally {
      await service.stop();
    }
  });
});

describe("queue polling", () => {
  it("backs off empty queues, then wakes immediately and drains at the active interval", async () => {
    vi.useFakeTimers();
    const poll = vi.fn().mockResolvedValue(false);
    const worker = new QueuePoller(2_000, poll, vi.fn());
    worker.wake();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(poll.mock.calls.length).toBeLessThan(15);
    poll.mockClear();
    await vi.advanceTimersByTimeAsync(IDLE_INTERVAL_MS);
    expect(poll).not.toHaveBeenCalled();
    worker.checkIfIdle();
    await vi.advanceTimersByTimeAsync(0);
    expect(poll).toHaveBeenCalledOnce();
    poll.mockResolvedValueOnce(true);
    worker.wake();
    expect(poll).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(poll).toHaveBeenCalledTimes(3);
    worker.stop();
    await vi.advanceTimersByTimeAsync(IDLE_INTERVAL_MS);
    expect(poll).toHaveBeenCalledTimes(3);
  });

  it("coalesces wakes during a slow check and cannot restart after shutdown", async () => {
    vi.useFakeTimers();
    const first = Promise.withResolvers<boolean>();
    const second = Promise.withResolvers<boolean>();
    const poll = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const worker = new QueuePoller(5_000, poll, vi.fn());
    worker.wake();
    worker.wake();
    worker.wake();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(poll).toHaveBeenCalledOnce();
    first.resolve(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(poll).toHaveBeenCalledTimes(2);
    worker.stop();
    second.resolve(true);
    worker.wake();
    worker.checkIfIdle();
    await vi.advanceTimersByTimeAsync(IDLE_INTERVAL_MS);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it("observes failures and retries a failed idle check within 30 seconds", async () => {
    vi.useFakeTimers();
    const onFailure = vi.fn();
    const poll = vi.fn().mockResolvedValue(false);
    const worker = new QueuePoller(5_000, poll, onFailure);
    worker.wake();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    poll.mockClear().mockRejectedValueOnce(new Error("publication unavailable"));
    worker.checkIfIdle();
    await vi.advanceTimersByTimeAsync(0);
    expect(onFailure).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(poll).toHaveBeenCalledTimes(2);
    worker.stop();
  });
});
