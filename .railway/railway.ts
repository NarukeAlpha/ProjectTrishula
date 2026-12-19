import {
  bucket,
  defineRailway,
  github,
  postgres,
  preserve,
  project,
  service,
  volume,
} from "railway/iac";

export default defineRailway(() => {
  // Railway normalizes its default ON_FAILURE policy and 10-retry limit to
  // unset values. Keep only non-default retry limits so plans remain stable.
  const projectTrishula = (rootDirectory: string) =>
    github("NarukeAlpha/ProjectTrishula", {
      branch: "master",
      checkSuites: false,
      rootDirectory,
    });

  const Postgres = postgres("Postgres", { region: "us-east4-eqdc4a" });
  const postgresVolume = volume("postgres-volume", {
    alerts: { usage: { "100": {}, "80": {}, "95": {} } },
    allowOnlineResize: true,
    region: "us-east4-eqdc4a",
    sizeMB: 5000,
  });
  const piData067cace47797df4b893f = volume("pi-data-067cace47797df4b893f", {
    alerts: { usage: { "100": {}, "80": {}, "95": {} } },
    allowOnlineResize: true,
    region: "us-east4-eqdc4a",
    sizeMB: 5000,
  });
  const convexArtifacts = bucket("convex-artifacts", { region: "sjc" });
  const discord = service("discord", {
    source: projectTrishula("/apps/discord"),
    build: {
      builder: "DOCKERFILE",
      dockerfilePath: "Dockerfile",
      watchPatterns: ["/apps/discord/**"],
    },
    deploy: {
      healthcheckPath: "/health",
      healthcheckTimeout: 120,
    },
    replicas: { "us-east4-eqdc4a": 1 },
    env: {
      CHART_IMG_API_KEY: preserve(),
      CONVEX_DISCORD_SHARED_SECRET: preserve(),
      CONVEX_SITE_URL: preserve(),
      DISCORD_BOT_TOKEN: preserve(),
      DISCORD_OWNER_ID: preserve(),
      HOST: preserve(),
      MARKET_RESEARCH_CHARTS_ENABLED: preserve(),
      MARKET_RESEARCH_ENABLED: "true",
      MARKET_RESEARCH_POLL_INTERVAL_MS: "5000",
      NODE_ENV: preserve(),
      PI_DISCORD_SHARED_SECRET: preserve(),
      PI_SERVICE_URL: preserve(),
      PORT: preserve(),
      TRISHULA_DURABLE_CONVERSATIONS_ENABLED: preserve(),
    },
  });
  const convexDashboard = service("convex-dashboard", {
    source: projectTrishula("/infra/railway/convex-dashboard"),
    build: {
      builder: "DOCKERFILE",
      dockerfilePath: "Dockerfile",
      watchPatterns: ["/infra/railway/convex-dashboard/**"],
    },
    deploy: {
      sleepApplication: true,
      restartPolicyMaxRetries: 5,
    },
    replicas: { "us-east4-eqdc4a": 1 },
    env: {
      NEXT_PUBLIC_DEPLOYMENT_URL: preserve(),
    },
  });
  const web = service("web", {
    source: projectTrishula("/apps/web"),
    build: {
      builder: "DOCKERFILE",
      dockerfilePath: "Dockerfile",
      watchPatterns: ["/apps/web/**"],
    },
    deploy: {
      sleepApplication: true,
      healthcheckPath: "/healthz",
      healthcheckTimeout: 30,
      restartPolicyMaxRetries: 3,
    },
    replicas: { "us-east4-eqdc4a": 1 },
    env: {
      PUBLIC_APPLICATION_NAME: preserve(),
      PUBLIC_APPLICATION_VERSION: preserve(),
      PUBLIC_CONVEX_URL: preserve(),
      PUBLIC_DEMO_MODE: preserve(),
      PUBLIC_DISCORD_APPLICATION_ID: preserve(),
      PUBLIC_ENVIRONMENT: preserve(),
      PUBLIC_WORKOS_CLIENT_ID: preserve(),
      PUBLIC_WORKOS_REDIRECT_URI: preserve(),
    },
  });
  const convexBackend = service("convex-backend", {
    source: projectTrishula("/infra/railway/convex-backend"),
    build: {
      builder: "DOCKERFILE",
      dockerfilePath: "Dockerfile",
      watchPatterns: ["/infra/railway/convex-backend/**"],
    },
    deploy: {
      healthcheckPath: "/version",
      healthcheckTimeout: 300,
    },
    replicas: { "us-east4-eqdc4a": 1 },
    env: {
      AWS_ACCESS_KEY_ID: preserve(),
      AWS_REGION: preserve(),
      AWS_S3_DISABLE_CHECKSUMS: preserve(),
      AWS_S3_DISABLE_SSE: preserve(),
      AWS_SECRET_ACCESS_KEY: preserve(),
      CONVEX_CLOUD_ORIGIN: preserve(),
      CONVEX_SITE_ORIGIN: preserve(),
      DISABLE_BEACON: preserve(),
      DISCORD_GATEWAY_SHARED_SECRET: preserve(),
      DO_NOT_REQUIRE_SSL: preserve(),
      EXECUTION_BASE_URL: preserve(),
      EXECUTION_PRIVATE_DOMAIN_SUFFIX: preserve(),
      INSTANCE_NAME: preserve(),
      INSTANCE_SECRET: preserve(),
      JOURNAL_RUN_TOKEN_SECRET: preserve(),
      PORT: preserve(),
      POSTGRES_URL: preserve(),
      REDACT_LOGS_TO_CLIENT: preserve(),
      S3_ENDPOINT_URL: preserve(),
      S3_STORAGE_EXPORTS_BUCKET: preserve(),
      S3_STORAGE_FILES_BUCKET: preserve(),
      S3_STORAGE_MODULES_BUCKET: preserve(),
      S3_STORAGE_SEARCH_BUCKET: preserve(),
      S3_STORAGE_SNAPSHOT_IMPORTS_BUCKET: preserve(),
      SERVICE_SHARED_SECRET: preserve(),
      WEB_APP_ORIGIN: preserve(),
      WORKOS_ALLOWED_USER_IDS: preserve(),
      WORKOS_CLIENT_ID: preserve(),
    },
  });
  const pi = service("pi", {
    source: projectTrishula("/apps/pi"),
    build: {
      builder: "DOCKERFILE",
      dockerfilePath: "Dockerfile",
      watchPatterns: ["/apps/pi/**"],
    },
    deploy: {
      healthcheckPath: "/health",
      healthcheckTimeout: 30,
      restartPolicyMaxRetries: 5,
    },
    replicas: { "us-east4-eqdc4a": 1 },
    networking: { privateNetworkEndpoint: "pi-u-067cace47797df4b893f" },
    volumeMounts: {
      "/data": piData067cace47797df4b893f,
    },
    env: {
      BOUND_ACTOR_ID: preserve(),
      BROKER_MODE: preserve(),
      CHART_IMG_API_KEY: discord.env.CHART_IMG_API_KEY,
      CODEX_AUTH_MODE: preserve(),
      CONVEX_SITE_URL: preserve(),
      EXA_API_KEY: preserve(),
      // Retain the existing dashboard name; the runtime reads EXA_API_KEY.
      EXA_AI_KEY: preserve(),
      EXA_CONTENTS_CONCURRENCY: "5",
      EXA_FINANCIAL_DATASETS_OWNER_DECISION: preserve(),
      EXA_FINANCIAL_DATASETS_MAX_COST_USD_PER_REQUEST: preserve(),
      EXA_MAX_CONTENT_PAGES_PER_EDITION: "24",
      EXA_MAX_COST_USD_PER_EDITION: preserve(),
      EXA_MAX_SEARCH_REQUESTS_PER_EDITION: "12",
      EXA_REQUEST_TIMEOUT_MS: "20000",
      EXA_SEARCH_CONCURRENCY: "2",
      GLOBAL_CONCURRENCY: preserve(),
      HOST: preserve(),
      LIVE_TRADING_ENABLED: preserve(),
      MULTI_ACTOR_ENABLED: preserve(),
      MARKET_DATA_PROVIDER_ID: preserve(),
      MARKET_RESEARCH_ENABLED: "true",
      NODE_ENV: preserve(),
      PI_AUTH_BOOTSTRAP: preserve(),
      PI_AUTH_PATH: preserve(),
      PI_CREDENTIALS_PATH: preserve(),
      PI_CREDENTIAL_ENCRYPTION_KEY: preserve(),
      PI_CREDENTIAL_KEY_VERSION: preserve(),
      PI_DISCORD_SHARED_SECRET: preserve(),
      PI_MODEL: preserve(),
      PI_MARKET_RESEARCH_MODEL: "gpt-6-astra",
      // Retain retired dashboard values; Discord profiles use TRISHULA_*.
      PI_LUNA_MODEL: preserve(),
      PI_SOL_MODEL: preserve(),
      PORT: preserve(),
      ROBINHOOD_MCP_URL: preserve(),
      ROBINHOOD_OAUTH_REDIRECT_URI: preserve(),
      SERVICE_SHARED_SECRET: preserve(),
      TRISHULA_DURABLE_CONVERSATIONS_ENABLED: preserve(),
      TRISHULA_HOT_SESSION_IDLE_MS: preserve(),
      TRISHULA_HOT_SESSION_REUSE_ENABLED: preserve(),
      TRISHULA_LUNA_MAX_OUTPUT_TOKENS: preserve(),
      TRISHULA_LUNA_PROFILE_VERSION: preserve(),
      TRISHULA_LUNA_MODEL: preserve(),
      TRISHULA_LUNA_REASONING_EFFORT: preserve(),
      TRISHULA_LUNA_SERVICE_TIER: preserve(),
      TRISHULA_MAX_AUTONOMOUS_RECHECKS: preserve(),
      TRISHULA_MODEL_CONTEXT_WINDOW: preserve(),
      TRISHULA_NATIVE_COMPACTION_ENABLED: preserve(),
      TRISHULA_NATIVE_COMPACTION_LIVE_PROBE_ATTESTATION: preserve(),
      TRISHULA_PORTABLE_CHECKPOINTS_ENABLED: preserve(),
      TRISHULA_PERSONALITY_VERSION: preserve(),
      TRISHULA_RECENT_TAIL_TOKEN_BUDGET: preserve(),
      TRISHULA_RESEARCH_PACKET_MAX_BYTES: preserve(),
      TRISHULA_RESEARCH_PACKET_TOKEN_TARGET: preserve(),
      TRISHULA_AMBIENT_MIN_ADDITIVE_VALUE: preserve(),
      TRISHULA_AMBIENT_MIN_CONFIDENCE: preserve(),
      TRISHULA_SOL_MODEL: "gpt-6-astra",
      TRISHULA_SOL_MAX_OUTPUT_TOKENS: preserve(),
      TRISHULA_SOL_PROFILE_VERSION: preserve(),
      TRISHULA_SOL_REASONING_EFFORT: preserve(),
      TRISHULA_SOL_SERVICE_TIER: preserve(),
    },
  });

  const convexFunctions = service("convex-functions", {
    source: projectTrishula("/"),
    build: {
      builder: "DOCKERFILE",
      dockerfilePath: "infra/railway/convex-functions/Dockerfile",
      watchPatterns: ["/apps/convex/**", "/infra/railway/convex-functions/**"],
    },
    deploy: {
      healthcheckPath: "/health",
      healthcheckTimeout: 300,
      restartPolicyMaxRetries: 3,
    },
    replicas: { "us-east4-eqdc4a": 1 },
    env: {
      CONVEX_INSTANCE_NAME: preserve(),
      CONVEX_INSTANCE_SECRET: preserve(),
      CONVEX_SELF_HOSTED_URL: preserve(),
      DISCORD_GATEWAY_SHARED_SECRET: preserve(),
      EXECUTION_BASE_URL: convexBackend.env.EXECUTION_BASE_URL,
      EXECUTION_PRIVATE_DOMAIN_SUFFIX: convexBackend.env.EXECUTION_PRIVATE_DOMAIN_SUFFIX,
      JOURNAL_RUN_TOKEN_SECRET: preserve(),
      MARKET_RESEARCH_OWNER_ID: pi.env.BOUND_ACTOR_ID,
      SERVICE_SHARED_SECRET: preserve(),
      WEB_APP_ORIGIN: preserve(),
      WORKOS_ALLOWED_USER_IDS: preserve(),
      WORKOS_CLIENT_ID: preserve(),
    },
  });

  return project("signal-trading-poc", {
    resources: [
      discord,
      convexDashboard,
      Postgres,
      web,
      convexFunctions,
      convexBackend,
      pi,
      postgresVolume,
      piData067cace47797df4b893f,
      convexArtifacts,
    ],
  });
});
