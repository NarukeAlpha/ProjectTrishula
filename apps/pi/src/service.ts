import type { Server } from "node:http";
import { createApp, type AppDependencies } from "./app.js";
import type { AppConfig } from "./config.js";
import { ConvexClient } from "./results/convex-client.js";
import type { Logger } from "./runtime/logger.js";
import type { ExecutionExecutor } from "./execution/executor.js";
import { RunRegistry } from "./execution/run-registry.js";
import { SessionCoordinator } from "./execution/session-coordinator.js";
import type { TradingBroker } from "./broker/types.js";
import { createTradingBroker } from "./broker/trading-broker.js";
import type { DiscordAgentRunner } from "./discord/runner.js";
import { DiscordAgentJobRegistry } from "./discord/jobs.js";
import type { MarketResearchRunner } from "./market-research/runner.js";
import { MarketResearchJobRegistry } from "./market-research/jobs.js";
import type { JournalAgentRunner } from "./journal/runner.js";
import { JournalJobRegistry } from "./journal/jobs.js";
import { interactiveActorBinding } from "./identity/actor-binding.js";

export interface RunningExecutionService {
  server: Server;
  registry: RunRegistry;
  shutdown(): Promise<void>;
}

export async function startExecutionService(
  config: AppConfig,
  executor: ExecutionExecutor,
  logger: Logger,
  broker: TradingBroker = createTradingBroker(config),
  discordAgents?: DiscordAgentRunner,
  marketResearch?: MarketResearchRunner,
  journal?: JournalAgentRunner,
): Promise<RunningExecutionService> {
  await executor.initialize();
  if (!executor.readiness().ready) {
    throw new Error(`Pi executor is not ready: ${executor.readiness().reason ?? "unknown reason"}`);
  }
  if (discordAgents) {
    await discordAgents.initialize();
    if (!discordAgents.readiness().ready) {
      throw new Error(`Discord agents are not ready: ${discordAgents.readiness().reason ?? "unknown reason"}`);
    }
  }
  if (marketResearch) {
    await marketResearch.initialize();
    if (!marketResearch.readiness().ready) {
      throw new Error(`Market research is not ready: ${marketResearch.readiness().reason ?? "unknown reason"}`);
    }
  }
  if (journal) {
    try {
      await journal.initialize();
      if (!journal.readiness().ready) {
        logger.error("journal_agent_not_ready", {
          reason: journal.readiness().reason ?? "unknown_reason",
        });
      }
    } catch (error) {
      logger.error("journal_agent_init_failed", {
        error: error instanceof Error ? error.message.slice(0, 200) : "unknown_error",
      });
    }
  }

  const sessions = new SessionCoordinator(executor);
  const convex = new ConvexClient({
    siteUrl: config.convexSiteUrl,
    sharedSecret: config.sharedSecret,
    requestTimeoutMs: config.requestTimeoutMs,
    retryAttempts: config.retryAttempts,
    logger,
  });
  const registry = new RunRegistry({
    executor,
    sessions,
    convex,
    concurrency: config.globalConcurrency,
    batchWindowMs: config.batchWindowMs,
    batchBytes: config.batchBytes,
    logger,
  });
  const discordAgentJobs = discordAgents
    ? new DiscordAgentJobRegistry({ runner: discordAgents, logger })
    : undefined;
  const marketResearchJobs = marketResearch
    ? new MarketResearchJobRegistry({ runner: marketResearch, logger })
    : undefined;
  const journalJobs = journal
    ? new JournalJobRegistry({ runner: journal, logger })
    : undefined;
  const appDependencies: AppDependencies = {
    sharedSecret: config.sharedSecret,
    discordSharedSecret: config.discordSharedSecret,
    executor,
    registry,
    broker,
    marketResearchEnabled: config.marketResearchEnabled,
    exaConfigured: config.exaApiKey !== undefined,
  };
  if (discordAgents && discordAgentJobs) {
    appDependencies.discordAgents = discordAgents;
    appDependencies.discordAgentJobs = discordAgentJobs;
  }
  if (marketResearch && marketResearchJobs) {
    appDependencies.marketResearch = marketResearch;
    appDependencies.marketResearchJobs = marketResearchJobs;
  }
  if (journal && journalJobs) {
    appDependencies.journal = journal;
    appDependencies.journalJobs = journalJobs;
  }
  if (config.boundActorId) appDependencies.marketResearchOwnerId = config.boundActorId;
  const interactiveActor = interactiveActorBinding(config);
  if (interactiveActor) appDependencies.boundActorId = interactiveActor;
  const app = createApp(appDependencies);

  const server = await new Promise<Server>((resolve, reject) => {
    const listening = app.listen(config.port, config.host, () => resolve(listening));
    listening.once("error", reject);
  });
  logger.info("execution_service_listening", { host: config.host, port: config.port });

  let shutdownPromise: Promise<void> | undefined;
  return {
    server,
    registry,
    shutdown: () => {
      shutdownPromise ??= (async () => {
        logger.info("execution_service_shutdown_started");
        const closed = new Promise<void>((resolve) => server.close(() => resolve()));
        const work = (async () => {
          await discordAgentJobs?.dispose();
          await marketResearchJobs?.dispose();
          await journalJobs?.dispose();
          await registry.shutdown();
          await registry.waitForIdle();
          await sessions.dispose();
          await broker.dispose();
          await discordAgents?.dispose();
          await marketResearch?.dispose();
          await journal?.dispose();
          await executor.dispose();
        })();
        await Promise.race([
          Promise.allSettled([closed, work]),
          new Promise<void>((_, reject) => {
            const timer = setTimeout(
              () => reject(new Error("Execution service shutdown timed out.")),
              config.shutdownTimeoutMs,
            );
            timer.unref();
          }),
        ]);
        logger.info("execution_service_shutdown_completed");
      })();
      return shutdownPromise;
    },
  };
}
