import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  auth,
  refreshAuthorization,
  type OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { CanonicalJsonValue } from "../results/canonical-json.js";
import {
  defaultConnection,
  type ActorCredentialStore,
  type StoredClientRegistrationBinding,
  type StoredOAuthTransaction,
  type StoredRobinhoodConnection,
} from "./actor-store.js";
import type {
  ApplicationToolArguments,
  McpDiscoveredTool,
  McpToolSchemaObject,
  RobinhoodRunSession,
  RobinhoodSessionOpenResult,
} from "./types.js";

export const ROBINHOOD_MCP_URL = "https://agent.robinhood.com/mcp/trading";
export const ROBINHOOD_MCP_ISSUER = "https://agent.robinhood.com/mcp/trading";
export const ROBINHOOD_OAUTH_TOKEN_URL = "https://api.robinhood.com/oauth2/token/";
export const ROBINHOOD_OAUTH_SCOPE = "internal";
export const OAUTH_TRANSACTION_TTL_MS = 20 * 60 * 1_000;
export const TOKEN_REFRESH_SKEW_MS = 5 * 60 * 1_000;
const DEFAULT_ROBINHOOD_FETCH_TIMEOUT_MS = 20_000;

const ROBINHOOD_AUTHORIZATION_URL = "https://robinhood.com/oauth";
const ALLOWED_ROBINHOOD_API_HOSTS: ReadonlySet<string> = new Set([
  "agent.robinhood.com",
  "api.robinhood.com",
]);
const CLIENT_REGISTRATION_PROFILE_VERSION = 1 as const;

export const APPLICATION_MCP_TOOLS = [
  "get_accounts",
  "get_portfolio",
  "get_equity_positions",
  "get_equity_quotes",
  "get_equity_orders",
] as const;

export type ApplicationMcpTool = (typeof APPLICATION_MCP_TOOLS)[number];

export interface RobinhoodConnectionStatus {
  status: "authorization_required" | "connected" | "reauth_required" | "disconnected";
  authorizationUrl?: string;
  label?: string;
  grantedScopes?: string[];
  errorCode?: string;
}

export class RobinhoodReauthRequiredError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "RobinhoodReauthRequiredError";
  }
}

interface AuthStartOptions {
  serverUrl: URL;
  fetchFn?: FetchLike;
}

interface AuthCompleteOptions extends AuthStartOptions {
  authorizationCode: string;
}

type Authorize = (
  provider: OAuthClientProvider,
  options: AuthStartOptions | AuthCompleteOptions,
) => Promise<void>;

export interface RobinhoodMcpClientOptions {
  store: ActorCredentialStore;
  serverUrl: string;
  redirectUri: string;
  clientId?: string;
  fetchFn?: FetchLike;
  fetchTimeoutMs?: number;
  now?: () => number;
  authorize?: Authorize;
  verifyConnection?: (actorId: string) => Promise<void>;
  onReauthRequired?: (actorId: string, errorCode: string) => Promise<void>;
}

// Only expose reviewed reads from Robinhood's external agent tool catalog.
// Annotations can veto a tool, but cannot grant access to new operations.
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  ...APPLICATION_MCP_TOOLS,
  "get_realized_pnl",
  "get_pnl_trade_history",
  "get_advanced_orders",
  "get_equity_tax_lots",
  "get_equity_historicals",
  "get_equity_fundamentals",
  "get_equity_price_book",
  "get_equity_technical_indicators",
  "get_financials",
  "get_earnings_results",
  "get_earnings_calendar",
  "get_indexes",
  "get_index_quotes",
  "get_index_historicals",
  "get_watchlists",
  "get_watchlist_items",
  "get_option_watchlist",
  "get_option_chains",
  "get_option_historicals",
  "get_option_instruments",
  "get_option_quotes",
  "get_option_positions",
  "get_option_orders",
  "get_currency_pairs",
  "get_crypto_orders",
  "get_crypto_positions",
  "get_crypto_quotes",
  "get_crypto_tax_lots",
]);

export interface ToolReadOnlyCandidate {
  readonly name: string;
  readonly annotations?: {
    readonly readOnlyHint?: boolean | undefined;
    readonly destructiveHint?: boolean | undefined;
  } | undefined;
}

export function isReadOnlyRobinhoodTool(tool: ToolReadOnlyCandidate): boolean {
  return READ_ONLY_TOOLS.has(tool.name)
    && tool.annotations?.destructiveHint !== true
    && tool.annotations?.readOnlyHint !== false;
}

export function isLoopbackRedirectUri(redirectUri: string): boolean {
  try {
    const parsed = new URL(redirectUri);
    const host = parsed.hostname.toLowerCase();
    return parsed.protocol === "http:" && (host === "127.0.0.1" || host === "localhost" || host === "[::1]");
  } catch {
    return false;
  }
}

function safeActorId(actorId: string): void {
  if (!/^[A-Za-z0-9:_-]{1,256}$/.test(actorId)) throw new Error("Invalid actor ID.");
}

function stateMatches(expected: string, supplied: string): boolean {
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(supplied, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function createGuardedRobinhoodFetch(
  baseFetch: FetchLike,
  timeoutMs: number,
): FetchLike {
  return async (input, init) => {
    const url = input instanceof URL ? input : new URL(input);
    const host = url.hostname.toLowerCase();
    if (
      url.protocol !== "https:"
      || !ALLOWED_ROBINHOOD_API_HOSTS.has(host)
      || url.username !== ""
      || url.password !== ""
      || (url.port !== "" && url.port !== "443")
    ) {
      throw new Error("Blocked outbound request outside the allowlisted Robinhood HTTPS hosts.");
    }
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal
      ? AbortSignal.any([init.signal, timeoutSignal])
      : timeoutSignal;
    return baseFetch(url, {
      ...init,
      redirect: "error",
      signal,
    });
  };
}

interface RobinhoodClientMetadata extends OAuthClientMetadata {
  application_type: "web" | "native";
  scope: typeof ROBINHOOD_OAUTH_SCOPE;
}

function clientMetadata(redirectUri: string): RobinhoodClientMetadata {
  return {
    redirect_uris: [redirectUri],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    client_name: "Project Trishula",
    application_type: isLoopbackRedirectUri(redirectUri) ? "native" : "web",
    scope: ROBINHOOD_OAUTH_SCOPE,
  };
}

function registrationBinding(redirectUri: string): StoredClientRegistrationBinding {
  const metadataHash = createHash("sha256")
    .update(JSON.stringify(clientMetadata(redirectUri)), "utf8")
    .digest("hex");
  return {
    profileVersion: CLIENT_REGISTRATION_PROFILE_VERSION,
    issuer: ROBINHOOD_MCP_ISSUER,
    resource: ROBINHOOD_MCP_URL,
    redirectUri,
    scope: ROBINHOOD_OAUTH_SCOPE,
    metadataHash,
  };
}

function registrationMatches(
  stored: StoredClientRegistrationBinding | undefined,
  expected: StoredClientRegistrationBinding,
): boolean {
  return stored?.profileVersion === expected.profileVersion
    && stored.issuer === expected.issuer
    && stored.resource === expected.resource
    && stored.redirectUri === expected.redirectUri
    && stored.scope === expected.scope
    && stored.metadataHash === expected.metadataHash;
}

function storedClientInformation(
  clientInformation: OAuthClientInformationMixed,
): OAuthClientInformationMixed {
  const result: OAuthClientInformationMixed = {
    client_id: clientInformation.client_id,
    issuer: ROBINHOOD_MCP_ISSUER,
  };
  if (clientInformation.client_secret !== undefined) result.client_secret = clientInformation.client_secret;
  if (clientInformation.client_id_issued_at !== undefined) {
    result.client_id_issued_at = clientInformation.client_id_issued_at;
  }
  if (clientInformation.client_secret_expires_at !== undefined) {
    result.client_secret_expires_at = clientInformation.client_secret_expires_at;
  }
  return result;
}

function requireDynamicRegistration(
  clientInformation: OAuthClientInformationMixed,
  redirectUri: string,
): void {
  if (clientInformation.issuer !== undefined && clientInformation.issuer !== ROBINHOOD_MCP_ISSUER) {
    throw new Error("Robinhood registration issuer is invalid.");
  }
  if (!("redirect_uris" in clientInformation)) {
    throw new Error("Robinhood returned incomplete client registration metadata.");
  }
  if (
    clientInformation.redirect_uris.length !== 1
    || clientInformation.redirect_uris[0] !== redirectUri
    || (
      clientInformation.token_endpoint_auth_method !== undefined
      && clientInformation.token_endpoint_auth_method !== "none"
    )
    || (clientInformation.scope !== undefined && clientInformation.scope !== ROBINHOOD_OAUTH_SCOPE)
  ) {
    throw new Error("Robinhood returned mismatched client registration metadata.");
  }
}

function exactParameter(url: URL, name: string, expected: string): boolean {
  const values = url.searchParams.getAll(name);
  return values.length === 1 && values[0] === expected;
}

function requireAuthorizationUrl(
  authorizationUrl: URL,
  clientId: string,
  transaction: StoredOAuthTransaction,
): void {
  const challenge = authorizationUrl.searchParams.getAll("code_challenge");
  if (
    `${authorizationUrl.origin}${authorizationUrl.pathname}` !== ROBINHOOD_AUTHORIZATION_URL
    || authorizationUrl.username !== ""
    || authorizationUrl.password !== ""
    || authorizationUrl.port !== ""
    || authorizationUrl.hash !== ""
    || !exactParameter(authorizationUrl, "response_type", "code")
    || !exactParameter(authorizationUrl, "client_id", clientId)
    || !exactParameter(authorizationUrl, "code_challenge_method", "S256")
    || challenge.length !== 1
    || !/^[A-Za-z0-9_-]{43}$/.test(challenge[0] ?? "")
    || !exactParameter(authorizationUrl, "redirect_uri", transaction.expectedRedirectUri)
    || !exactParameter(authorizationUrl, "state", transaction.state)
    || !exactParameter(authorizationUrl, "scope", ROBINHOOD_OAUTH_SCOPE)
    || !exactParameter(authorizationUrl, "resource", transaction.expectedResource)
  ) {
    throw new Error("Robinhood returned an invalid authorization request.");
  }
}

function currentTransaction(
  current: StoredRobinhoodConnection,
): StoredOAuthTransaction {
  const transaction = current.oauthTransaction;
  if (!transaction) throw new Error("Robinhood OAuth transaction is unavailable.");
  return transaction;
}

function requiredConnection(
  current: StoredRobinhoodConnection | undefined,
): StoredRobinhoodConnection {
  if (!current) throw new Error("Robinhood connection is unavailable.");
  return current;
}

interface McpTextContent {
  readonly type: "text";
  readonly text: string;
}

interface McpToolResult {
  readonly isError?: boolean;
  readonly structuredContent?: CanonicalJsonValue;
  readonly content?: readonly McpTextContent[];
}

const jsonRecordSchema = z.record(z.string(), z.json());

interface MutableToolSchemaObject {
  [key: string]: CanonicalJsonValue;
}

function normalizedToolSchema(rawSchema: Tool["inputSchema"]): McpToolSchemaObject {
  const fallback: McpToolSchemaObject = {
    type: "object",
    properties: {},
    additionalProperties: false,
  };
  if (!rawSchema) return fallback;
  const parsed = jsonRecordSchema.safeParse(rawSchema);
  if (!parsed.success) return fallback;
  const schema: MutableToolSchemaObject = { ...parsed.data };
  if (schema.type !== "object") {
    schema.type = "object";
  }
  if (!schema.properties || Array.isArray(schema.properties) || !(schema.properties instanceof Object)) {
    schema.properties = {};
  }
  return schema;
}

function normalizedToolData(result: McpToolResult): CanonicalJsonValue {
  if (result.isError === true) throw new Error("Robinhood MCP tool failed.");
  if (result.structuredContent !== undefined) return result.structuredContent;
  const content = result.content;
  if (!content) return {};
  const text = content.map((part) => part.text).join("\n");
  if (!text) return {};
  const bounded = text.slice(0, 64 * 1024);
  try {
    // SAFETY: MCP text content is parsed only as the bounded JSON result returned by the approved tool.
    return JSON.parse(bounded) as CanonicalJsonValue;
  } catch {
    return { text: bounded };
  }
}

function tokenExpiryFrom(tokens: OAuthTokens, obtainedAt: number): number | undefined {
  if (tokens.expires_in === undefined || !Number.isFinite(tokens.expires_in) || tokens.expires_in < 0) {
    return undefined;
  }
  return obtainedAt + Math.round(tokens.expires_in * 1_000);
}

function withTokens(
  current: StoredRobinhoodConnection,
  tokens: OAuthTokens,
  obtainedAt: number,
): StoredRobinhoodConnection {
  if (tokens.issuer !== undefined && tokens.issuer !== ROBINHOOD_MCP_ISSUER) {
    throw new Error("Robinhood token issuer is invalid.");
  }
  return {
    ...current,
    tokens: { ...tokens, issuer: ROBINHOOD_MCP_ISSUER },
    tokenObtainedAt: obtainedAt,
    tokenExpiresAt: tokenExpiryFrom(tokens, obtainedAt),
    grantedScopes: tokens.scope?.split(" ").filter(Boolean) ?? current.grantedScopes,
    updatedAt: obtainedAt,
    reauthReason: undefined,
  };
}

class ActorOAuthProvider implements OAuthClientProvider {
  constructor(
    private readonly actorId: string,
    private readonly store: ActorCredentialStore,
    private readonly redirectUri: string,
    private readonly configuredClientId: string | undefined,
    private readonly now: () => number,
    private readonly expectedState: string,
  ) {}

  private transaction(connection: StoredRobinhoodConnection): StoredOAuthTransaction {
    const transaction = currentTransaction(connection);
    if (!stateMatches(transaction.state, this.expectedState)) {
      throw new Error("Robinhood authorization changed. Start again.");
    }
    return transaction;
  }

  get redirectUrl(): string {
    return this.redirectUri;
  }

  get clientMetadata(): OAuthClientMetadata {
    return clientMetadata(this.redirectUri);
  }

  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    const record = await this.store.read(this.actorId);
    if (this.configuredClientId) return { client_id: this.configuredClientId, issuer: ROBINHOOD_MCP_ISSUER };
    if (
      record?.clientInformation
      && registrationMatches(record.clientRegistration, registrationBinding(this.redirectUri))
    ) {
      return record.clientInformation;
    }
    return undefined;
  }

  async saveClientInformation(clientInformation: OAuthClientInformationMixed): Promise<void> {
    requireDynamicRegistration(clientInformation, this.redirectUri);
    await this.store.update(this.actorId, (current) => {
      const connection = requiredConnection(current);
      this.transaction(connection);
      return {
        ...connection,
        clientInformation: storedClientInformation(clientInformation),
        clientRegistration: registrationBinding(this.redirectUri),
        updatedAt: this.now(),
      };
    });
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    return (await this.store.read(this.actorId))?.tokens;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    await this.store.update(this.actorId, (current) => {
      const connection = requiredConnection(current);
      const transaction = this.transaction(connection);
      if (transaction.consumedAt === undefined || transaction.expiresAt <= this.now()) {
        throw new Error("Robinhood authorization changed during exchange.");
      }
      return {
        ...withTokens(connection, tokens, this.now()),
        connectionId: randomUUID(),
        oauthTransaction: undefined,
        label: "Robinhood",
      };
    });
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    await this.store.update(this.actorId, (current) => {
      const connection = requiredConnection(current);
      const transaction = this.transaction(connection);
      const clientId = this.configuredClientId ?? connection.clientInformation?.client_id;
      if (!clientId) throw new Error("Robinhood OAuth client is unavailable.");
      requireAuthorizationUrl(authorizationUrl, clientId, transaction);
      return {
        ...connection,
        oauthTransaction: { ...transaction, authorizationUrl: authorizationUrl.toString() },
        updatedAt: this.now(),
      };
    });
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    await this.store.update(this.actorId, (current) => {
      const connection = requiredConnection(current);
      const transaction = this.transaction(connection);
      return {
        ...connection,
        oauthTransaction: { ...transaction, codeVerifier },
        updatedAt: this.now(),
      };
    });
  }

  async codeVerifier(): Promise<string> {
    const transaction = this.transaction(requiredConnection(await this.store.read(this.actorId)));
    if (!transaction.codeVerifier) throw new Error("Robinhood OAuth code verifier is unavailable.");
    return transaction.codeVerifier;
  }

  async state(): Promise<string> {
    return this.transaction(requiredConnection(await this.store.read(this.actorId))).state;
  }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier"): Promise<void> {
    await this.store.update(this.actorId, (current) => {
      const next = requiredConnection(current);
      this.transaction(next);
      if (scope === "all" || scope === "client") {
        next.clientInformation = undefined;
        next.clientRegistration = undefined;
      }
      if (scope === "all" || scope === "tokens") {
        next.tokens = undefined;
        next.tokenObtainedAt = undefined;
        next.tokenExpiresAt = undefined;
      }
      if ((scope === "all" || scope === "verifier") && next.oauthTransaction) {
        const { authorizationUrl: _authorizationUrl, codeVerifier: _codeVerifier, ...transaction } = next.oauthTransaction;
        next.oauthTransaction = transaction;
      }
      next.updatedAt = this.now();
      return next;
    });
  }
}

export class RobinhoodMcpClient {
  private readonly serverUrl: URL;
  private readonly now: () => number;
  private readonly guardedFetch: FetchLike;
  private readonly authorize: Authorize;
  private readonly actorLocks = new Map<string, Promise<void>>();

  constructor(private readonly options: RobinhoodMcpClientOptions) {
    this.serverUrl = new URL(options.serverUrl);
    if (this.serverUrl.toString() !== ROBINHOOD_MCP_URL) {
      throw new Error("Robinhood MCP URL must be the fixed official HTTPS endpoint.");
    }
    this.now = options.now ?? Date.now;
    this.guardedFetch = createGuardedRobinhoodFetch(
      options.fetchFn ?? fetch,
      options.fetchTimeoutMs ?? DEFAULT_ROBINHOOD_FETCH_TIMEOUT_MS,
    );
    this.authorize = options.authorize ?? (async (provider, authorizationOptions) => {
      await auth(provider, authorizationOptions);
    });
  }

  start(actorId: string): Promise<RobinhoodConnectionStatus> {
    return this.serialized(actorId, () => this.startUnlocked(actorId));
  }

  complete(actorId: string, code: string, state: string): Promise<RobinhoodConnectionStatus> {
    return this.serialized(actorId, () => this.completeUnlocked(actorId, code, state));
  }

  status(actorId: string): Promise<RobinhoodConnectionStatus> {
    return this.serialized(actorId, async () => {
      safeActorId(actorId);
      const record = await this.options.store.read(actorId);
      return record ? this.statusFrom(record) : { status: "disconnected" };
    });
  }

  disconnect(actorId: string): Promise<RobinhoodConnectionStatus> {
    return this.serialized(actorId, async () => {
      safeActorId(actorId);
      await this.options.store.delete(actorId);
      return { status: "disconnected" };
    });
  }

  async ensureFreshTokens(actorId: string): Promise<OAuthTokens> {
    return this.serialized(actorId, () => this.ensureFreshTokensUnlocked(actorId));
  }

  async openRunSession(actorId: string, signal?: AbortSignal): Promise<RobinhoodSessionOpenResult> {
    safeActorId(actorId);
    signal?.throwIfAborted();
    const existing = await this.serialized(actorId, async () => {
      const record = await this.options.store.read(actorId);
      if (record?.reauthReason && record.reauthPending) await this.notifyReauth(record);
      return record;
    });
    if (existing?.reauthReason) return { status: "reauth_required", reason: existing.reauthReason };
    if (!existing?.tokens) return { status: "disconnected" };
    try {
      const session = await this.connect(actorId, this.runFetch(existing), signal);
      return { status: "connected", session };
    } catch (error) {
      if (error instanceof RobinhoodReauthRequiredError) {
        return { status: "reauth_required", reason: error.code };
      }
      throw error;
    }
  }

  // Keep the SDK's interactive OAuth flow out of background runs. A 401 can
  // rotate a refresh token once, under the same actor lock as sign-in and unlink.
  private runFetch(connection: StoredRobinhoodConnection): FetchLike {
    const { actorId, connectionId } = connection;
    const tokensForRun = (rejectedToken?: string) => this.serialized(actorId, async () => {
      const current = await this.options.store.read(actorId);
      if (!current?.tokens || current.connectionId !== connectionId) {
        throw new Error("Robinhood connection changed. Start a new run.");
      }
      return this.ensureFreshTokensUnlocked(actorId, current, rejectedToken);
    });
    return async (input, init) => {
      const tokens = await tokensForRun();
      const response = await this.sendAuthorized(tokens, input, init);
      if (response.status !== 401) return response;
      await response.body?.cancel();
      const refreshed = await tokensForRun(tokens.access_token);
      const retry = await this.sendAuthorized(refreshed, input, init);
      if (retry.status !== 401) return retry;
      await retry.body?.cancel();
      return this.serialized(actorId, () => this.requireReauth(
        connection, refreshed, "token_rejected",
      ));
    };
  }

  private sendAuthorized(tokens: OAuthTokens, input: string | URL, init?: RequestInit): Promise<Response> {
    if (new URL(input).href !== ROBINHOOD_MCP_URL) {
      throw new Error("Unexpected Robinhood MCP destination.");
    }
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${tokens.access_token}`);
    return this.guardedFetch(input, { ...init, headers });
  }

  private async connect(actorId: string, fetchFn: FetchLike, signal?: AbortSignal): Promise<RobinhoodRunSession> {
    const transport = new StreamableHTTPClientTransport(this.serverUrl, {
      requestInit: { headers: { "User-Agent": "project-trishula/0.1" } },
      fetch: fetchFn,
    });
    const client = new Client(
      { name: "project-trishula", version: "0.1.0" },
      { capabilities: {} },
    );

    try {
      if (signal?.aborted) {
        throw new Error("Robinhood MCP run session setup was aborted.");
      }
      // SAFETY: StreamableHTTPClientTransport implements the MCP Transport interface; exactOptionalPropertyTypes requires narrowing here.
      await client.connect(transport as never);
      const discoveredTools: McpDiscoveredTool[] = [];
      const allowedNames = new Set<string>();
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const listed = await client.listTools(
          cursor ? { cursor } : undefined,
          signal ? { signal, timeout: 20_000 } : { timeout: 20_000 },
        );
        for (const tool of listed.tools) {
          if (!isReadOnlyRobinhoodTool(tool) || allowedNames.has(tool.name)) continue;
          allowedNames.add(tool.name);
          discoveredTools.push({
            name: tool.name,
            description: tool.description?.trim() || `Read data using Robinhood MCP tool ${tool.name}.`,
            inputSchema: normalizedToolSchema(tool.inputSchema),
          });
        }
        cursor = listed.nextCursor;
        if (cursor) {
          if (cursors.has(cursor) || cursors.size >= 20) throw new Error("Invalid MCP tool pagination.");
          cursors.add(cursor);
        }
      } while (cursor);
      if (!discoveredTools.length) throw new Error("Robinhood MCP exposed no approved read tools.");

      let closed = false;
      const session: RobinhoodRunSession = {
        actorId,
        tools: discoveredTools,
        callTool: async (name, args, callSignal) => {
          if (closed) throw new Error("Robinhood MCP run session is closed.");
          if (!allowedNames.has(name)) {
            throw new Error(`Robinhood MCP tool ${name} is not in the read-only run allowlist.`);
          }
          const result = await client.callTool(
            { name, arguments: args },
            undefined,
            callSignal ? { signal: callSignal, timeout: 30_000 } : { timeout: 30_000 },
          );
          // SAFETY: The MCP SDK has validated the response envelope.
          return normalizedToolData(result as McpToolResult);
        },
        close: async () => {
          if (closed) return;
          closed = true;
          await client.close().catch(() => undefined);
          await transport.close().catch(() => undefined);
        },
      };
      return session;
    } catch (error) {
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
      throw error;
    }
  }

  async callTool(
    actorId: string,
    name: ApplicationMcpTool,
    args: ApplicationToolArguments,
    signal?: AbortSignal,
  ): Promise<CanonicalJsonValue> {
    if (!APPLICATION_MCP_TOOLS.includes(name)) {
      throw new Error("MCP tool is not in the application allowlist.");
    }
    const result = await this.openRunSession(actorId, signal);
    if (result.status !== "connected") throw new Error("Robinhood connection is not authorized.");
    try {
      return await result.session.callTool(name, jsonRecordSchema.parse(args), signal);
    } finally {
      await result.session.close();
    }
  }

  private async ensureFreshTokensUnlocked(
    actorId: string,
    provided?: StoredRobinhoodConnection,
    rejectedToken?: string,
  ): Promise<OAuthTokens> {
    safeActorId(actorId);
    const record = provided ?? await this.options.store.read(actorId);
    const tokens = record?.tokens;
    if (!tokens) throw new RobinhoodReauthRequiredError("not_connected", "Robinhood is not authorized.");
    if (tokens.issuer !== undefined && tokens.issuer !== ROBINHOOD_MCP_ISSUER) {
      return this.requireReauth(record, tokens, "issuer_mismatch");
    }
    const now = this.now();
    const expiresAt = record.tokenExpiresAt;
    const lifetimeMs = (tokens.expires_in ?? 3_600) * 1_000;
    const skew = Math.min(TOKEN_REFRESH_SKEW_MS, lifetimeMs / 10);
    if (rejectedToken !== undefined ? rejectedToken !== tokens.access_token
      : expiresAt === undefined || expiresAt - skew > now) {
      return tokens;
    }
    if (!tokens.refresh_token) {
      if (!rejectedToken && expiresAt !== undefined && expiresAt > now) return tokens;
      return this.requireReauth(record, tokens, "token_expired");
    }
    const clientInformation = this.options.clientId
      ? { client_id: this.options.clientId }
      : record.clientInformation;
    if (!clientInformation) return this.requireReauth(record, tokens, "client_registration_missing");
    try {
      const refreshed = await refreshAuthorization(this.serverUrl, {
        metadata: {
          issuer: ROBINHOOD_MCP_ISSUER,
          authorization_endpoint: ROBINHOOD_AUTHORIZATION_URL,
          token_endpoint: ROBINHOOD_OAUTH_TOKEN_URL,
          response_types_supported: ["code"],
          token_endpoint_auth_methods_supported: ["none"],
        },
        clientInformation,
        refreshToken: tokens.refresh_token,
        resource: this.serverUrl,
        fetchFn: this.guardedFetch,
      });
      const updated = await this.options.store.update(actorId, (current) => {
        if (!current?.tokens || current.connectionId !== record.connectionId) {
          throw new Error("Robinhood connection changed during refresh.");
        }
        if (current.tokens.refresh_token !== tokens.refresh_token) return current;
        return withTokens(current, refreshed, this.now());
      });
      if (!updated.tokens) throw new Error("Robinhood refresh did not persist.");
      return updated.tokens;
    } catch (error) {
      if (error instanceof OAuthError && [
        "invalid_grant", "invalid_client", "invalid_token", "unauthorized_client",
      ].includes(error.errorCode)) {
        return this.requireReauth(record, tokens, "token_refresh_failed");
      }
      throw error;
    }
  }

  private async requireReauth(
    record: StoredRobinhoodConnection,
    rejected: OAuthTokens,
    reason: string,
  ): Promise<never> {
    const cleared = await this.options.store.update(record.actorId, (current) => {
      if (!current?.tokens || current.connectionId !== record.connectionId
        || current.tokens.access_token !== rejected.access_token
        || current.tokens.refresh_token !== rejected.refresh_token) {
        throw new Error("Robinhood credentials changed during authorization.");
      }
      return {
        ...current,
        tokens: undefined,
        tokenObtainedAt: undefined,
        tokenExpiresAt: undefined,
        grantedScopes: [],
        reauthReason: reason,
        reauthPending: true,
        updatedAt: this.now(),
      };
    });
    await this.notifyReauth(cleared);
    throw new RobinhoodReauthRequiredError(reason, "Reconnect Robinhood in the app.");
  }

  private async notifyReauth(record: StoredRobinhoodConnection): Promise<void> {
    if (!record.reauthReason || !this.options.onReauthRequired) return;
    try {
      await this.options.onReauthRequired(record.actorId, record.reauthReason);
      await this.options.store.update(record.actorId, (current) => {
        const value = requiredConnection(current);
        return value.connectionId === record.connectionId ? { ...value, reauthPending: false } : value;
      });
    } catch {
      // The encrypted pending flag lets the next run retry a failed notification.
    }
  }

  private async startUnlocked(actorId: string): Promise<RobinhoodConnectionStatus> {
    safeActorId(actorId);
    const existing = await this.options.store.read(actorId);
    if (existing?.tokens) {
      try {
        await this.verifyTools(existing);
        return this.statusFrom(existing);
      } catch (error) {
        if (!(error instanceof RobinhoodReauthRequiredError)) throw error;
      }
    }
    const state = randomBytes(24).toString("base64url");
    const createdAt = this.now();
    await this.options.store.update(actorId, (current) => ({
      ...(current ?? defaultConnection(actorId)),
      reauthReason: undefined,
      reauthPending: undefined,
      oauthTransaction: {
        state,
        expectedIssuer: ROBINHOOD_MCP_ISSUER,
        expectedResource: this.serverUrl.toString(),
        expectedRedirectUri: this.options.redirectUri,
        createdAt,
        expiresAt: createdAt + OAUTH_TRANSACTION_TTL_MS,
      },
      updatedAt: createdAt,
    }));
    const provider = this.provider(actorId, state);
    const authOptions: AuthStartOptions = {
      serverUrl: this.serverUrl,
      fetchFn: this.guardedFetch,
    };
    try {
      await this.authorize(provider, authOptions);
      const record = await this.options.store.read(actorId);
      const authorizationUrl = record?.oauthTransaction?.authorizationUrl;
      if (!authorizationUrl) throw new Error("Robinhood OAuth did not return an authorization URL.");
      return { status: "authorization_required", authorizationUrl };
    } catch (error) {
      await this.clearTransaction(actorId, state).catch(() => undefined);
      throw error;
    }
  }

  private async completeUnlocked(
    actorId: string,
    code: string,
    state: string,
  ): Promise<RobinhoodConnectionStatus> {
    safeActorId(actorId);
    if (!code.trim() || !state.trim()) throw new Error("Robinhood OAuth code and state are required.");
    const now = this.now();
    let terminalTransactionError: Error | undefined;
    await this.options.store.update(actorId, (current) => {
      const connection = requiredConnection(current);
      const transaction = currentTransaction(connection);
      if (!stateMatches(transaction.state, state)) throw new Error("Robinhood OAuth state mismatch.");
      if (transaction.consumedAt !== undefined) {
        terminalTransactionError = new Error("Robinhood OAuth state was already consumed.");
        return { ...connection, oauthTransaction: undefined, updatedAt: now };
      }
      if (transaction.expiresAt <= now) {
        terminalTransactionError = new Error("Robinhood OAuth transaction expired.");
        return { ...connection, oauthTransaction: undefined, updatedAt: now };
      }
      if (
        transaction.expectedIssuer !== ROBINHOOD_MCP_ISSUER
        || transaction.expectedResource !== this.serverUrl.toString()
        || transaction.expectedRedirectUri !== this.options.redirectUri
      ) {
        terminalTransactionError = new Error("Robinhood OAuth transaction metadata mismatch.");
        return { ...connection, oauthTransaction: undefined, updatedAt: now };
      }
      return {
        ...connection,
        oauthTransaction: { ...transaction, consumedAt: now },
        updatedAt: now,
      };
    });
    if (terminalTransactionError) throw terminalTransactionError;

    const provider = this.provider(actorId, state);
    const authOptions: AuthCompleteOptions = {
      serverUrl: this.serverUrl,
      authorizationCode: code,
      fetchFn: this.guardedFetch,
    };
    try {
      await this.authorize(provider, authOptions);
    } catch (error) {
      await this.clearTransaction(actorId, state).catch(() => undefined);
      throw error;
    }
    const connected = requiredConnection(await this.options.store.read(actorId));
    await this.verifyTools(connected);
    return this.statusFrom(connected);
  }

  private provider(actorId: string, state: string): ActorOAuthProvider {
    return new ActorOAuthProvider(
      actorId,
      this.options.store,
      this.options.redirectUri,
      this.options.clientId,
      this.now,
      state,
    );
  }

  private clearTransaction(actorId: string, state: string): Promise<StoredRobinhoodConnection> {
    return this.options.store.update(actorId, (current) => {
      const next = requiredConnection(current);
      if (next.oauthTransaction?.state !== state) return next;
      return { ...next, oauthTransaction: undefined, updatedAt: this.now() };
    });
  }

  private serialized<T>(actorId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.actorLocks.get(actorId) ?? Promise.resolve();
    const result = previous.then(operation, operation);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.actorLocks.set(actorId, tail);
    void tail.finally(() => {
      if (this.actorLocks.get(actorId) === tail) {
        this.actorLocks.delete(actorId);
      }
    });
    return result;
  }

  private async verifyTools(record: StoredRobinhoodConnection): Promise<void> {
    if (!record.tokens) throw new Error("Robinhood OAuth did not return tokens.");
    if (this.options.verifyConnection) return this.options.verifyConnection(record.actorId);
    const tokens = await this.ensureFreshTokensUnlocked(record.actorId, record);
    const session = await this.connect(record.actorId, async (input, init) => {
      const response = await this.sendAuthorized(tokens, input, init);
      if (response.status !== 401) return response;
      await response.body?.cancel();
      return this.requireReauth(record, tokens, "token_rejected");
    });
    await session.close();
  }

  private statusFrom(record: StoredRobinhoodConnection): RobinhoodConnectionStatus {
    if (record.reauthReason) return { status: "reauth_required", errorCode: record.reauthReason };
    if (!record.tokens) {
      if (!record.oauthTransaction || record.oauthTransaction.expiresAt <= this.now()) {
        return { status: "disconnected" };
      }
      const authorizationUrl = record.oauthTransaction?.authorizationUrl;
      return authorizationUrl
        ? { status: "authorization_required", authorizationUrl }
        : { status: "disconnected" };
    }
    const status: RobinhoodConnectionStatus = {
      status: "connected",
      grantedScopes: record.grantedScopes,
    };
    if (record.label) status.label = record.label;
    return status;
  }
}
