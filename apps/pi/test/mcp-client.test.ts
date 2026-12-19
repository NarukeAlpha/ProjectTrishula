import { describe, expect, it, vi } from "vitest";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { z } from "zod";
import type {
  ActorCredentialStore,
  StoredRobinhoodConnection,
} from "../src/broker/actor-store.js";
import {
  OAUTH_TRANSACTION_TTL_MS,
  ROBINHOOD_MCP_URL,
  RobinhoodMcpClient,
  RobinhoodReauthRequiredError,
  TOKEN_REFRESH_SKEW_MS,
  isReadOnlyRobinhoodTool,
  type RobinhoodMcpClientOptions,
} from "../src/broker/mcp-client.js";
import type { CanonicalJsonValue } from "../src/results/canonical-json.js";

const actorId = "workos_actor_a";
const redirectUri = "https://convex.example.com/http/broker/robinhood/callback";
const codeVerifier = "v".repeat(43);
const protectedResourceMetadataUrl = "https://agent.robinhood.com/.well-known/oauth-protected-resource/mcp/trading";
const authorizationServerMetadataUrl = "https://agent.robinhood.com/.well-known/oauth-authorization-server/mcp/trading";
const registrationUrl = "https://agent.robinhood.com/oauth/trading/register";
const tokenUrl = "https://api.robinhood.com/oauth2/token/";
const registrationSchema = z.object({
  application_type: z.enum(["web", "native"]),
  client_name: z.literal("Project Trishula"),
  grant_types: z.tuple([z.literal("authorization_code"), z.literal("refresh_token")]),
  redirect_uris: z.tuple([z.string().url()]),
  response_types: z.tuple([z.literal("code")]),
  scope: z.literal("internal"),
  token_endpoint_auth_method: z.literal("none"),
}).strict();

class MemoryActorStore implements ActorCredentialStore {
  value: StoredRobinhoodConnection | undefined;

  async read(requestedActorId: string): Promise<StoredRobinhoodConnection | undefined> {
    if (requestedActorId !== actorId) throw new Error("Actor does not match this Pi runtime.");
    return this.value ? structuredClone(this.value) : undefined;
  }

  async write(value: StoredRobinhoodConnection): Promise<void> {
    if (value.actorId !== actorId) throw new Error("Actor does not match this Pi runtime.");
    this.value = structuredClone(value);
  }

  async delete(requestedActorId: string): Promise<void> {
    if (requestedActorId !== actorId) throw new Error("Actor does not match this Pi runtime.");
    this.value = undefined;
  }

  async update(
    requestedActorId: string,
    update: (current: StoredRobinhoodConnection | undefined) => StoredRobinhoodConnection,
  ): Promise<StoredRobinhoodConnection> {
    if (requestedActorId !== actorId) throw new Error("Actor does not match this Pi runtime.");
    const next = update(this.value ? structuredClone(this.value) : undefined);
    this.value = structuredClone(next);
    return structuredClone(next);
  }
}

async function beginAuthorization(provider: OAuthClientProvider): Promise<void> {
  if (!provider.state) throw new Error("OAuth provider state callback is unavailable.");
  if (!provider.saveClientInformation) throw new Error("OAuth provider client registration is unavailable.");
  const state = await provider.state();
  await provider.saveClientInformation({
    client_id: "test-robinhood-client",
    redirect_uris: [redirectUri],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    scope: "internal",
  });
  await provider.saveCodeVerifier(codeVerifier);
  const authorizationUrl = new URL("https://robinhood.com/oauth");
  authorizationUrl.searchParams.set("response_type", "code");
  authorizationUrl.searchParams.set("client_id", "test-robinhood-client");
  authorizationUrl.searchParams.set("code_challenge", "c".repeat(43));
  authorizationUrl.searchParams.set("code_challenge_method", "S256");
  authorizationUrl.searchParams.set("redirect_uri", redirectUri);
  authorizationUrl.searchParams.set("state", state);
  authorizationUrl.searchParams.set("scope", "internal");
  authorizationUrl.searchParams.set("resource", ROBINHOOD_MCP_URL);
  await provider.redirectToAuthorization(authorizationUrl);
}

async function finishAuthorization(provider: OAuthClientProvider): Promise<void> {
  expect(await provider.codeVerifier()).toBe(codeVerifier);
  await provider.saveTokens({
    access_token: "access-token",
    refresh_token: "refresh-token",
    token_type: "Bearer",
    scope: "internal",
    expires_in: 3_600,
  });
}

function createClient(
  store: MemoryActorStore,
  options: {
    now?: () => number;
    authorize?: (provider: OAuthClientProvider, authorizationCode: string | undefined) => Promise<void>;
  } = {},
): RobinhoodMcpClient {
  const clientOptions: RobinhoodMcpClientOptions = {
    store,
    serverUrl: ROBINHOOD_MCP_URL,
    redirectUri,
    authorize: async (provider, authorizationOptions) => {
      await (options.authorize
        ? options.authorize(
          provider,
          "authorizationCode" in authorizationOptions
            ? authorizationOptions.authorizationCode
            : undefined,
        )
        : "authorizationCode" in authorizationOptions
          ? finishAuthorization(provider)
          : beginAuthorization(provider));
    },
    verifyConnection: async () => undefined,
  };
  if (options.now) clientOptions.now = options.now;
  return new RobinhoodMcpClient(clientOptions);
}

function pendingState(store: MemoryActorStore): string {
  const state = store.value?.oauthTransaction?.state;
  if (!state) throw new Error("Test OAuth state is unavailable.");
  return state;
}

function jsonResponse(value: CanonicalJsonValue): Response {
  return new Response(JSON.stringify(value), {
    headers: { "Content-Type": "application/json" },
    status: 200,
  });
}

function createRobinhoodFetchMock() {
  const registrations: Array<z.infer<typeof registrationSchema>> = [];
  const tokenRequests: URLSearchParams[] = [];
  const fetchFn = vi.fn(async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    if (url.href === protectedResourceMetadataUrl) {
      return jsonResponse({
        authorization_servers: [ROBINHOOD_MCP_URL],
        bearer_methods_supported: ["header"],
        resource: ROBINHOOD_MCP_URL,
        scopes_supported: ["internal"],
      });
    }
    if (url.href === authorizationServerMetadataUrl) {
      return jsonResponse({
        authorization_endpoint: "https://robinhood.com/oauth",
        code_challenge_methods_supported: ["S256"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        issuer: ROBINHOOD_MCP_URL,
        registration_endpoint: registrationUrl,
        response_types_supported: ["code"],
        scopes_supported: ["internal"],
        token_endpoint: tokenUrl,
        token_endpoint_auth_methods_supported: ["none"],
      });
    }
    if (url.href === registrationUrl && init?.method === "POST") {
      const registration = registrationSchema.parse(JSON.parse(String(init.body)));
      registrations.push(registration);
      return jsonResponse({ ...registration, client_id: "test-robinhood-client" });
    }
    if (url.href === tokenUrl && init?.method === "POST") {
      tokenRequests.push(new URLSearchParams(String(init.body)));
      return jsonResponse({
        access_token: "test-access-token",
        backup_code: "provider-extension",
        expires_in: 3_600,
        mfa_code: "provider-extension",
        refresh_token: "test-refresh-token",
        scope: "internal",
        token_type: "Bearer",
        user_uuid: "provider-extension",
      });
    }
    throw new Error(`Unexpected OAuth fetch: ${init?.method ?? "GET"} ${url.origin}${url.pathname}`);
  });
  return { fetchFn, registrations, tokenRequests };
}

function connectedStore() {
  const store = new MemoryActorStore();
  store.value = {
    schemaVersion: 1,
    actorId,
    clientInformation: { client_id: "test-robinhood-client" },
    tokens: { access_token: "initial", refresh_token: "refresh", token_type: "Bearer" },
    updatedAt: Date.now(),
    grantedScopes: ["internal"],
  };
  return store;
}

const rpcRequest = z.object({
  id: z.number().optional(),
  method: z.string(),
  params: z.object({ cursor: z.string().optional() }).optional(),
});

function mcpServer() {
  const methods: string[] = [];
  const fetchFn = vi.fn(async (input: string | URL, init?: RequestInit) => {
    expect(init?.redirect).toBe("error");
    if (new URL(input).href === tokenUrl) {
      methods.push("refresh");
      expect(new URLSearchParams(String(init?.body)).get("refresh_token")).toBe("refresh");
      return jsonResponse({
        access_token: "renewed", refresh_token: "rotated", token_type: "Bearer", expires_in: 3600,
      });
    }
    expect(new URL(input).href).toBe(ROBINHOOD_MCP_URL);
    const authorization = new Headers(init?.headers).get("Authorization");
    if (authorization === "Bearer initial") return new Response(null, { status: 401 });
    expect(authorization).toBe("Bearer renewed");
    if (init?.method === "GET") return new Response(null, { status: 405 });
    const { method, params, id } = rpcRequest.parse(JSON.parse(String(init?.body)));
    methods.push(method);
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    const respond = (result: CanonicalJsonValue) => jsonResponse({ jsonrpc: "2.0", id, result });
    if (method === "initialize") return respond({
      protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" },
    });
    const inputSchema = { type: "object", properties: {} };
    if (method === "tools/list") {
      if (params?.cursor) return respond({ tools: [{ name: "get_option_orders", inputSchema }] });
      return respond({
        tools: [
          { name: "get_portfolio", inputSchema },
          { name: "add_to_watchlist", annotations: { readOnlyHint: true }, inputSchema },
          { name: "get_accounts", annotations: { readOnlyHint: false }, inputSchema },
        ],
        nextCursor: "page2",
      });
    }
    if (method === "tools/call") return respond({ content: [{ type: "text", text: "[]" }] });
    throw new Error("Unexpected MCP method.");
  });
  return { fetchFn, methods };
}

describe("Robinhood run sessions", () => {
  it("shares a 401 refresh, discovers paginated reads once per run, and stops on relink", async () => {
    const store = connectedStore();
    const { fetchFn, methods } = mcpServer();
    const client = new RobinhoodMcpClient({ store, serverUrl: ROBINHOOD_MCP_URL, redirectUri, fetchFn });
    const [first, second] = await Promise.all([client.openRunSession(actorId), client.openRunSession(actorId)]);
    if (first.status !== "connected" || second.status !== "connected") throw new Error("Expected sessions.");
    expect(methods.filter((method) => method === "refresh")).toHaveLength(1);
    expect(store.value?.tokens).toMatchObject({ refresh_token: "rotated", issuer: ROBINHOOD_MCP_URL });
    expect(first.session.tools.map((tool) => tool.name)).toEqual(["get_portfolio", "get_option_orders"]);
    await expect(first.session.callTool("add_to_watchlist", {})).rejects.toThrow(/allowlist/);
    await expect(first.session.callTool("get_option_orders", {})).resolves.toEqual([]);
    await expect(first.session.callTool("get_portfolio", {})).resolves.toEqual([]);
    expect(methods.filter((method) => method === "tools/list")).toHaveLength(4);
    await client.disconnect(actorId);
    await store.write({ ...connectedStore().value!, connectionId: crypto.randomUUID() });
    await expect(second.session.callTool("get_option_orders", {})).rejects.toThrow(/changed/);
    expect(methods.filter((method) => method === "tools/call")).toHaveLength(2);
    await Promise.all([first.session.close(), second.session.close()]);
    await expect(first.session.callTool("get_portfolio", {})).rejects.toThrow(/closed/);
  });

  it("keeps credentials on a temporary refresh failure and retries a missed revocation notification", async () => {
    const store = connectedStore();
    const notify = vi.fn(async () => undefined).mockRejectedValueOnce(new Error("Unavailable"));
    let unavailable = true;
    const fetchFn = async (input: string | URL) => {
      if (new URL(input).href === ROBINHOOD_MCP_URL) return new Response(null, { status: 401 });
      if (unavailable) return new Response("temporarily unavailable", { status: 503 });
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    };
    const client = new RobinhoodMcpClient({
      store, serverUrl: ROBINHOOD_MCP_URL, redirectUri, fetchFn, onReauthRequired: notify,
    });
    await expect(client.openRunSession(actorId)).rejects.toThrow();
    expect(store.value?.tokens?.refresh_token).toBe("refresh");
    expect(notify).not.toHaveBeenCalled();
    unavailable = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(client.openRunSession(actorId)).resolves.toMatchObject({ status: "reauth_required" });
    }
    expect(notify).toHaveBeenCalledTimes(2);
    expect(store.value?.tokens).toBeUndefined();
    expect(store.value?.reauthPending).toBe(false);
    await expect(client.status(actorId)).resolves.toMatchObject({ status: "reauth_required" });
  });

  it("keeps exchanged tokens after transient verification failure and rechecks on retry", async () => {
    const store = new MemoryActorStore();
    const oauth = createRobinhoodFetchMock();
    const verifyConnection = vi.fn(async () => undefined).mockRejectedValueOnce(new Error("Transient failure"));
    const client = new RobinhoodMcpClient({
      store, serverUrl: ROBINHOOD_MCP_URL, redirectUri, fetchFn: oauth.fetchFn, verifyConnection,
    });
    await client.start(actorId);
    await expect(client.complete(actorId, "code", pendingState(store))).rejects.toThrow(/Transient/);
    expect(store.value?.tokens?.access_token).toBe("test-access-token");
    expect(store.value?.oauthTransaction).toBeUndefined();
    await expect(client.start(actorId)).resolves.toMatchObject({ status: "connected" });
    expect(verifyConnection).toHaveBeenCalledTimes(2);
    expect(oauth.tokenRequests).toHaveLength(1);
  });
});

describe("Robinhood OAuth transaction", () => {
  it("uses Robinhood metadata, DCR, PKCE, and resource binding through the real SDK", async () => {
    const store = new MemoryActorStore();
    const oauth = createRobinhoodFetchMock();
    const client = new RobinhoodMcpClient({
      store,
      serverUrl: ROBINHOOD_MCP_URL,
      redirectUri,
      fetchFn: oauth.fetchFn,
      verifyConnection: async () => undefined,
    });

    const pending = await client.start(actorId);

    expect(oauth.registrations).toHaveLength(1);
    expect(oauth.registrations[0]).toMatchObject({
      application_type: "web",
      client_name: "Project Trishula",
      grant_types: ["authorization_code", "refresh_token"],
      redirect_uris: [redirectUri],
      response_types: ["code"],
      scope: "internal",
      token_endpoint_auth_method: "none",
    });
    expect(pending.status).toBe("authorization_required");
    expect(pending.authorizationUrl).toBeDefined();
    const authorizationUrl = new URL(pending.authorizationUrl!);
    expect(authorizationUrl.origin).toBe("https://robinhood.com");
    expect(authorizationUrl.pathname).toBe("/oauth");
    expect(authorizationUrl.searchParams.get("response_type")).toBe("code");
    expect(authorizationUrl.searchParams.get("redirect_uri")).toBe(redirectUri);
    expect(authorizationUrl.searchParams.get("scope")).toBe("internal");
    expect(authorizationUrl.searchParams.get("resource")).toBe(ROBINHOOD_MCP_URL);
    expect(authorizationUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorizationUrl.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(authorizationUrl.searchParams.get("state")).toBe(pendingState(store));
    expect(authorizationUrl.searchParams.get("client_id")).toBe("test-robinhood-client");

    const metadataHash = store.value?.clientRegistration?.metadataHash;
    expect(store.value?.clientRegistration).toMatchObject({
      issuer: ROBINHOOD_MCP_URL,
      resource: ROBINHOOD_MCP_URL,
      redirectUri,
      scope: "internal",
    });
    expect(metadataHash).toMatch(/^[a-f0-9]{64}$/);

    await client.start(actorId);
    expect(oauth.registrations).toHaveLength(1);
    if (!store.value?.clientRegistration) throw new Error("Test registration binding is unavailable.");
    store.value.clientRegistration.metadataHash = "0".repeat(64);

    await client.start(actorId);
    expect(oauth.registrations).toHaveLength(2);
    expect(store.value?.clientRegistration?.metadataHash).toBe(metadataHash);

    const state = pendingState(store);
    await expect(client.complete(actorId, "test-authorization-code", state)).resolves.toMatchObject({
      grantedScopes: ["internal"],
      status: "connected",
    });

    expect(oauth.tokenRequests).toHaveLength(1);
    const tokenRequest = oauth.tokenRequests[0]!;
    expect(tokenRequest.get("grant_type")).toBe("authorization_code");
    expect(tokenRequest.get("code")).toBe("test-authorization-code");
    expect(tokenRequest.get("code_verifier")).toMatch(/^[A-Za-z0-9._~-]{43,128}$/);
    expect(tokenRequest.get("redirect_uri")).toBe(redirectUri);
    expect(tokenRequest.get("resource")).toBe(ROBINHOOD_MCP_URL);
    expect(tokenRequest.get("client_id")).toBe("test-robinhood-client");
    expect(store.value?.tokens).toEqual({
      access_token: "test-access-token",
      expires_in: 3_600,
      issuer: ROBINHOOD_MCP_URL,
      refresh_token: "test-refresh-token",
      scope: "internal",
      token_type: "Bearer",
    });
  });

  it("stores bounded expected metadata and a twenty-minute expiry", async () => {
    const store = new MemoryActorStore();
    const now = 1_800_000_000_000;
    const client = createClient(store, { now: () => now });

    const status = await client.start(actorId);

    expect(status).toMatchObject({ status: "authorization_required" });
    expect(store.value?.oauthTransaction).toMatchObject({
      expectedIssuer: ROBINHOOD_MCP_URL,
      expectedResource: ROBINHOOD_MCP_URL,
      expectedRedirectUri: redirectUri,
      createdAt: now,
      expiresAt: now + OAUTH_TRANSACTION_TTL_MS,
      codeVerifier,
    });
  });

  it("consumes state once and clears transient data after success", async () => {
    const store = new MemoryActorStore();
    const client = createClient(store);
    await client.start(actorId);
    const state = pendingState(store);

    await expect(client.complete(actorId, "authorization-code", state)).resolves.toMatchObject({
      status: "connected",
      grantedScopes: ["internal"],
    });
    expect(store.value?.oauthTransaction).toBeUndefined();
    expect(store.value?.tokens?.access_token).toBe("access-token");
    await expect(client.complete(actorId, "authorization-code", state)).rejects.toThrow(/transaction/);
  });

  it("rejects a mismatched state without destroying the pending transaction", async () => {
    const store = new MemoryActorStore();
    const client = createClient(store);
    await client.start(actorId);
    const transaction = structuredClone(store.value?.oauthTransaction);

    await expect(client.complete(actorId, "authorization-code", "x".repeat(32))).rejects.toThrow(/state mismatch/);
    expect(store.value?.oauthTransaction).toEqual(transaction);
  });

  it("rejects and clears an expired transaction before token exchange", async () => {
    const store = new MemoryActorStore();
    let now = 1_800_000_000_000;
    const exchange = vi.fn(async (provider: OAuthClientProvider, code: string | undefined) => {
      if (code) await finishAuthorization(provider);
      else await beginAuthorization(provider);
    });
    const client = createClient(store, { now: () => now, authorize: exchange });
    await client.start(actorId);
    const state = pendingState(store);
    now += OAUTH_TRANSACTION_TTL_MS;

    await expect(client.complete(actorId, "authorization-code", state)).rejects.toThrow(/expired/);
    expect(store.value?.oauthTransaction).toBeUndefined();
    expect(exchange).toHaveBeenCalledTimes(1);
  });

  it("allows only one of two concurrent callback attempts", async () => {
    const store = new MemoryActorStore();
    const client = createClient(store);
    await client.start(actorId);
    const state = pendingState(store);

    const results = await Promise.allSettled([
      client.complete(actorId, "authorization-code", state),
      client.complete(actorId, "authorization-code", state),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  });

  it("clears the claimed transaction after token-exchange failure", async () => {
    const store = new MemoryActorStore();
    const client = createClient(store, {
      authorize: async (provider, code) => {
        if (!code) await beginAuthorization(provider);
        else throw new Error("token exchange failed");
      },
    });
    await client.start(actorId);
    const state = pendingState(store);

    await expect(client.complete(actorId, "authorization-code", state)).rejects.toThrow(/exchange/);
    expect(store.value?.oauthTransaction).toBeUndefined();
    expect(store.value?.tokens).toBeUndefined();
  });

  it("clears partial transaction data after authorization-start failure", async () => {
    const store = new MemoryActorStore();
    const client = createClient(store, {
      authorize: async (provider) => {
        await provider.saveCodeVerifier(codeVerifier);
        throw new Error("authorization discovery failed");
      },
    });

    await expect(client.start(actorId)).rejects.toThrow(/discovery/);
    expect(store.value?.oauthTransaction).toBeUndefined();
  });

  it("clears a transaction whose expected redirect metadata changed", async () => {
    const store = new MemoryActorStore();
    const client = createClient(store);
    await client.start(actorId);
    const state = pendingState(store);
    if (!store.value?.oauthTransaction) throw new Error("Test transaction is unavailable.");
    store.value.oauthTransaction.expectedRedirectUri = "https://convex.example.com/http/broker/wrong";

    await expect(client.complete(actorId, "authorization-code", state)).rejects.toThrow(/metadata mismatch/);
    expect(store.value?.oauthTransaction).toBeUndefined();
  });

  it("uses native application_type for loopback redirect URIs and tracks token expiry", async () => {
    const store = new MemoryActorStore();
    const oauth = createRobinhoodFetchMock();
    const loopbackUri = "http://127.0.0.1:8787/callback";
    let now = 1_800_000_000_000;
    const client = new RobinhoodMcpClient({
      store,
      serverUrl: ROBINHOOD_MCP_URL,
      redirectUri: loopbackUri,
      fetchFn: oauth.fetchFn,
      now: () => now,
      verifyConnection: async () => undefined,
    });

    const pending = await client.start(actorId);
    expect(pending.status).toBe("authorization_required");
    expect(oauth.registrations[0]?.application_type).toBe("native");
    expect(oauth.registrations[0]?.redirect_uris).toEqual([loopbackUri]);

    const state = pendingState(store);
    await client.complete(actorId, "loopback-code", state);
    expect(store.value?.tokenObtainedAt).toBe(now);
    expect(store.value?.tokenExpiresAt).toBe(now + 3_600 * 1_000);

    // Advance inside the refresh skew window and verify proactive token refresh
    now += 3_600 * 1_000 - TOKEN_REFRESH_SKEW_MS + 1_000;
    const refreshed = await client.ensureFreshTokens(actorId);
    expect(refreshed.access_token).toBe("test-access-token");
    expect(oauth.tokenRequests).toHaveLength(2);
    expect(oauth.tokenRequests[1]?.get("grant_type")).toBe("refresh_token");
    expect(oauth.tokenRequests[1]?.get("refresh_token")).toBe("test-refresh-token");
    expect(store.value?.tokenObtainedAt).toBe(now);
  });

  it("clears tokens and invokes onReauthRequired when refresh_token is rejected", async () => {
    const store = new MemoryActorStore();
    const now = 1_800_000_000_000;
    store.value = {
      schemaVersion: 1,
      actorId,
      clientInformation: { client_id: "test-robinhood-client" },
      tokens: {
        access_token: "expired-access",
        refresh_token: "revoked-refresh",
        token_type: "Bearer",
        expires_in: 3_600,
      },
      tokenObtainedAt: now - 4_000 * 1_000,
      tokenExpiresAt: now - 400 * 1_000,
      grantedScopes: ["internal"],
      updatedAt: now - 4_000 * 1_000,
    };
    const onReauthRequired = vi.fn(async () => undefined);
    const fetchFn = vi.fn(async () => new Response(
      JSON.stringify({ error: "invalid_grant", error_description: "Refresh token expired" }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    ));
    const client = new RobinhoodMcpClient({
      store,
      serverUrl: ROBINHOOD_MCP_URL,
      redirectUri: "http://127.0.0.1:8787/callback",
      fetchFn,
      now: () => now,
      onReauthRequired,
    });

    await expect(client.ensureFreshTokens(actorId)).rejects.toBeInstanceOf(RobinhoodReauthRequiredError);
    expect(onReauthRequired).toHaveBeenCalledWith(actorId, "token_refresh_failed");
    expect(store.value?.tokens).toBeUndefined();
    expect(store.value?.tokenExpiresAt).toBeUndefined();
  });

  it("blocks outbound OAuth discovery requests to non-Robinhood hosts", async () => {
    const store = new MemoryActorStore();
    const fetchFn = vi.fn(async (input: string | URL) => {
      const url = new URL(input);
      if (url.href === protectedResourceMetadataUrl) {
        return jsonResponse({
          authorization_servers: ["https://attacker.example/oauth"],
          bearer_methods_supported: ["header"],
          resource: ROBINHOOD_MCP_URL,
          scopes_supported: ["internal"],
        });
      }
      throw new Error(`Unexpected fetch to ${url.href}`);
    });
    const client = new RobinhoodMcpClient({
      store,
      serverUrl: ROBINHOOD_MCP_URL,
      redirectUri: "http://127.0.0.1:8787/callback",
      fetchFn,
    });

    await expect(client.start(actorId)).rejects.toThrow(/allowlisted Robinhood HTTPS hosts/);
  });

  it("filters Robinhood MCP tools strictly to read-only operations", () => {
    expect(isReadOnlyRobinhoodTool({ name: "get_portfolio" })).toBe(true);
    expect(isReadOnlyRobinhoodTool({ name: "get_option_orders" })).toBe(true);
    expect(isReadOnlyRobinhoodTool({ name: "get_pnl_trade_history" })).toBe(true);
    expect(isReadOnlyRobinhoodTool({ name: "custom_lookup", annotations: { readOnlyHint: true } })).toBe(false);
    expect(isReadOnlyRobinhoodTool({ name: "add_to_watchlist" })).toBe(false);
    expect(isReadOnlyRobinhoodTool({ name: "get_portfolio", annotations: { readOnlyHint: false } })).toBe(false);
    expect(isReadOnlyRobinhoodTool({ name: "place_equity_order" })).toBe(false);
    expect(isReadOnlyRobinhoodTool({ name: "cancel_order" })).toBe(false);
    expect(isReadOnlyRobinhoodTool({ name: "buy_stock" })).toBe(false);
    expect(isReadOnlyRobinhoodTool({ name: "get_portfolio", annotations: { destructiveHint: true } })).toBe(false);
  });
});
