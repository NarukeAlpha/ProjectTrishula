/* oxlint-disable anti-slop/no-conditional-empty-object-spread -- Exact optional properties require omission when Chart-img is not configured. */
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { Server } from "node:http";
import { Events } from "discord.js";
import express, { type Express } from "express";
import type { DiscordGatewayConfig } from "./config.js";
import { ConvexDiscordClient } from "./convex/client.js";
import {
  DiscordGateway,
  type DiscordGatewayHealth,
} from "./discord/gateway.js";
import { ChartImgClient } from "./media/chart-img.js";
import { ConvexMarketResearchPublicationClient } from "./market-research/convex-client.js";
import { ForumPublisher } from "./market-research/forum-publisher.js";
import { ChannelLoopOrchestrator } from "./orchestrator/channel-loop.js";
import { PortableCheckpointCoordinator } from "./orchestrator/portable-checkpoints.js";
import {
  OutboxDispatcher,
  type OutboxDispatcherDependencies,
} from "./outbox/dispatcher.js";
import { PiAgentClient } from "./pi/client.js";
import { logger } from "./runtime/logger.js";
import { IDLE_INTERVAL_MS, QueuePoller } from "./runtime/queue-poller.js";

export interface ServiceHealthResult {
  statusCode: number;
  body: {
    status: "ok" | "starting" | "not_configured";
    discord: DiscordGatewayHealth;
    marketResearch: { enabled: boolean; chartsEnabled: boolean };
  };
}

export function serviceHealth(
  health: DiscordGatewayHealth,
  marketResearch: { enabled: boolean; chartsEnabled: boolean } = { enabled: false, chartsEnabled: false },
): ServiceHealthResult {
  const status = !health.configured
    ? ("not_configured" as const)
    : health.connected
      ? ("ok" as const)
      : ("starting" as const);
  return { statusCode: 200, body: { status, discord: health, marketResearch } };
}

export class DiscordGatewayService {
  private readonly instanceId = `discord-${randomUUID()}`;
  private readonly workerId = `${this.instanceId}-worker`;
  private readonly convex: ConvexDiscordClient;
  private readonly orchestrator: ChannelLoopOrchestrator;
  private readonly gateway: DiscordGateway;
  private readonly checkpoints: PortableCheckpointCoordinator;
  private readonly outbox: OutboxDispatcher;
  private readonly workPoller: QueuePoller;
  private readonly publicationPoller?: QueuePoller;
  private readonly app: Express;
  private readonly timers: NodeJS.Timeout[] = [];
  private server: Server | null = null;

  constructor(private readonly config: DiscordGatewayConfig) {
    this.convex = new ConvexDiscordClient(config, this.instanceId, () => this.workPoller.wake());
    const pi = new PiAgentClient(config);
    this.checkpoints = new PortableCheckpointCoordinator({
      enabled: config.portableCheckpointsEnabled,
      convex: this.convex,
      pi,
    });
    this.orchestrator = new ChannelLoopOrchestrator({
      convex: this.convex,
      pi,
      workerId: this.workerId,
      heartbeatIntervalMs: config.leaseHeartbeatIntervalMs,
      durableConversationsEnabled: config.durableConversationsEnabled,
      typing: { start: (channel, signal) => this.gateway.typing.start(channel, signal) },
    });
    this.gateway = new DiscordGateway({
      config,
      convex: this.convex,
      orchestrator: this.orchestrator,
    });
    const chartImages =
      config.chartImgApiKey === undefined
        ? undefined
        : new ChartImgClient({
            apiKey: config.chartImgApiKey,
            timeoutMs: Math.min(config.requestTimeoutMs, 20_000),
          });
    const outboxDependencies: OutboxDispatcherDependencies = {
      client: this.gateway.client,
      convex: this.convex,
      schedule: (channel) => this.orchestrator.schedule(channel),
    };
    if (chartImages !== undefined) {
      outboxDependencies.chartImages = chartImages;
    }
    this.outbox = new OutboxDispatcher(outboxDependencies);
    this.workPoller = new QueuePoller(
      Math.min(config.loopPollIntervalMs, config.outboxPollIntervalMs),
      () => this.pollWork(),
      () => logger.error("Runnable Discord work polling failed.", { code: "work_poll_failed" }),
    );
    if (config.marketResearchEnabled) {
      const publisher = new ForumPublisher({
        client: this.gateway.client,
        convex: new ConvexMarketResearchPublicationClient(config, config.discordOwnerId),
        workerId: `${this.workerId}-market-research`,
        chartsEnabled: config.marketResearchChartsEnabled,
        ...(chartImages === undefined ? {} : { chartImages }),
      });
      this.publicationPoller = new QueuePoller(
        config.marketResearchPollIntervalMs,
        () => publisher.poll(),
        () => logger.error("Market-research publication polling failed.", {
          code: "market_research_poll_failed",
        }),
      );
    }
    const resume = () => {
      this.workPoller.wake();
      this.publicationPoller?.wake();
    };
    this.gateway.client.on(Events.ClientReady, resume);
    this.gateway.client.on(Events.ShardResume, () => {
      resume();
      void this.gateway.synchronizeAndReconcile();
    });
    this.app = this.createHttpApp();
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const server = this.app.listen(this.config.port, this.config.host, () => {
        this.server = server;
        resolve();
      });
      server.once("error", reject);
    });
    logger.info("Discord gateway health server listening.");
    const token = this.config.discordBotToken;
    if (token === undefined) {
      logger.warn("Discord gateway is waiting for DISCORD_BOT_TOKEN.");
      return;
    }
    try {
      await this.gateway.start(token);
    } catch (error) {
      await this.stop();
      throw error;
    }
    this.installMaintenance();
  }

  async stop(): Promise<void> {
    this.workPoller.stop();
    this.publicationPoller?.stop();
    for (const timer of this.timers) clearInterval(timer);
    this.timers.length = 0;
    this.gateway.typing.dispose();
    await this.checkpoints.dispose();
    await this.gateway.stop();
    if (this.server !== null) {
      const server = this.server;
      this.server = null;
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  }

  private installMaintenance(): void {
    // syncGuilds also refreshes gateway presence. Run leases have their own
    // short heartbeat in the orchestrator, independent of quiet periods.
    this.timers.push(setInterval(
      () => void this.gateway.synchronizeAndReconcile(),
      this.config.channelSyncIntervalMs,
    ));
    this.timers.push(setInterval(() => {
      this.workPoller.checkIfIdle();
      this.publicationPoller?.checkIfIdle();
      if (this.config.channelSyncIntervalMs > IDLE_INTERVAL_MS) {
        void this.convex.heartbeatGateway(this.gateway.heartbeatDetails()).catch(() => {
          logger.error("Discord gateway heartbeat failed.", { code: "gateway_heartbeat_failed" });
        });
      }
    }, IDLE_INTERVAL_MS));
  }

  private async pollWork(): Promise<boolean> {
    if (!this.gateway.client.isReady()) return false;
    const work = await this.convex.listRunnable(this.workerId);
    for (const { guildId, channelId } of work.channels) {
      this.orchestrator.schedule({ guildId, channelId });
    }
    await this.outbox.dispatch(work.replies);
    this.checkpoints.schedule();
    return work.channels.length > 0 || work.replies.length > 0;
  }

  private createHttpApp(): Express {
    const app = express();
    app.disable("x-powered-by");
    app.post("/internal/market-research/wake", (request, response) => {
      const expected = Buffer.from(`Bearer ${this.config.convexSharedSecret}`);
      const supplied = Buffer.from(request.get("authorization") ?? "");
      if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
        response.sendStatus(401);
        return;
      }
      if (!this.publicationPoller || !this.gateway.client.isReady()) {
        response.sendStatus(503);
        return;
      }
      // Only Convex can assign a delivery. This notification carries no work.
      this.publicationPoller.wake();
      response.sendStatus(202);
    });
    app.get("/health", (_request, response) => {
      const result = serviceHealth(this.gateway.health(), {
        enabled: this.config.marketResearchEnabled,
        chartsEnabled: this.config.marketResearchChartsEnabled,
      });
      response.status(result.statusCode).json(result.body);
    });
    app.get("/ready", (_request, response) => {
      const discord = this.gateway.health();
      response.status(discord.connected ? 200 : 503).json({
        ready: discord.connected,
        reason: discord.configured ? undefined : "not_configured",
        discord,
      });
    });
    return app;
  }
}
