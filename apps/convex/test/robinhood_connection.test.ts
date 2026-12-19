import { getFunctionName, type DefaultFunctionArgs, type FunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { brokerConnectionStatus, robinhoodCallback } from "../convex/http.js";
import { ROBINHOOD_OAUTH_TRANSACTION_TTL_MS } from "../convex/lib/robinhood_oauth.js";
import {
  beginBrokerOAuthTransaction,
  bindBrokerOAuthTransaction,
  completeRobinhoodConnection,
  consumeBrokerOAuthTransaction,
  disconnectRobinhood,
  getDashboard,
  invalidatePendingProposals,
  setConnectionStatus,
  startRobinhoodConnection,
} from "../convex/trading.js";
import { convexMutationFixture, invokeMutation } from "./helpers/convex-fixture.js";

const redirectUri = "http://127.0.0.1:8787/callback";
const callbackUrl = `${redirectUri}?code=temporary-code&state=nonce`;
const serviceSecret = "test-service-secret";
const piBase = "http://pi.railway.internal:8080";
type RegisteredFunction = { isConvexFunction: true } | { isHttp: true };

function authorization(state = "nonce") {
  const url = new URL("https://robinhood.com/oauth");
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);
  return Response.json({ status: "authorization_required", authorizationUrl: url.href });
}

function fixture() {
  const db = convexMutationFixture();
  const mutations = {
    beginBrokerOAuthTransaction, bindBrokerOAuthTransaction, consumeBrokerOAuthTransaction,
    setConnectionStatus, invalidatePendingProposals,
  };
  const context = (subject: string | null) => ({
    db: db.ctx.db,
    auth: { getUserIdentity: async () => subject && { subject } },
    runMutation(reference: FunctionReference<"mutation", "internal">, args: DefaultFunctionArgs) {
      const name = getFunctionName(reference);
      const entry = Object.entries(mutations).find(([key]) => name === `trading:${key}`);
      if (!entry) throw new Error(`Unexpected mutation ${name}`);
      return invokeMutation(entry[1], db.ctx, args);
    },
  });
  function invoke<TArgs, TResult = void>(
    fn: RegisteredFunction, subject: string | null, args: TArgs,
  ): Promise<TResult> {
    // SAFETY: Registered Convex actions store the callback on _handler.
    const action = fn as RegisteredFunction & {
      _handler(ctx: ReturnType<typeof context>, input: TArgs): Promise<TResult>;
    };
    return action._handler(context(subject), args);
  }
  const pi = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected Pi request"));
  return {
    db,
    pi,
    dashboard: () => invoke(getDashboard, "user_a", {}),
    start: (state?: string) => {
      pi.mockResolvedValueOnce(authorization(state));
      return invoke(startRobinhoodConnection, "user_a", {});
    },
    finish: (subject: string | null, url = callbackUrl) =>
      invoke(completeRobinhoodConnection, subject, { callbackUrl: url }),
    disconnect: () => invoke(disconnectRobinhood, "user_a", {}),
    getCallback: () => invoke<Request, Response>(robinhoodCallback, null, new Request(callbackUrl)),
    reportReauth: (secret: string) => invoke<Request, Response>(
      brokerConnectionStatus, null, new Request("https://convex.example.com/service/broker-connections/status", {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
        body: JSON.stringify({
          actorId: "user_a", schemaVersion: 1, provider: "robinhood",
          status: "reauth_required", errorCode: "invalid_grant",
        }),
      }),
    ),
  };
}

beforeEach(() => {
  vi.stubEnv("WORKOS_ALLOWED_USER_IDS", "user_a,user_b");
  vi.stubEnv("EXECUTION_BASE_URL", piBase);
  vi.stubEnv("SERVICE_SHARED_SECRET", serviceSecret);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("Robinhood account linking", () => {
  it("only lets the signed-in owner consume the expected callback once", async () => {
    const test = fixture();
    await test.start();
    const guidance = await test.getCallback();
    expect(guidance.headers.get("cache-control")).toBe("no-store");
    expect(await guidance.text()).not.toContain("temporary-code");
    await expect(test.finish(null)).rejects.toThrow("Authentication required");
    await expect(test.finish("user_b")).rejects.toThrow("does not match");
    await expect(test.finish("user_a", callbackUrl.replace(":8787", ":9000"))).rejects.toThrow("does not match");
    await expect(test.finish("user_a", callbackUrl.replace("nonce", "other"))).rejects.toThrow("does not match");
    expect(test.pi).toHaveBeenCalledTimes(1);
    test.pi.mockResolvedValueOnce(Response.json({ status: "connected", grantedScopes: ["read"] }));
    await expect(test.finish("user_a")).resolves.toMatchObject({ status: "connected" });
    expect(test.pi).toHaveBeenLastCalledWith(`${piBase}/connections/robinhood/complete`,
      expect.objectContaining({
        body: JSON.stringify({ actorId: "user_a", code: "temporary-code", state: "nonce" }),
        redirect: "error",
      }),
    );
    await expect(test.finish("user_a")).rejects.toThrow("does not match");
    expect(test.pi).toHaveBeenCalledTimes(2);
    expect(test.db.rows("brokerOAuthTransactions")).toHaveLength(0);
    expect((await test.reportReauth("wrong-secret")).status).toBe(401);
    expect(test.db.rows("brokerConnections")[0]?.status).toBe("connected");
    expect((await test.reportReauth(serviceSecret)).status).toBe(200);
    expect(test.db.rows("brokerConnections")[0]).toMatchObject({
      ownerId: "user_a", status: "reauth_required", grantedScopes: [], errorCode: "invalid_grant",
    });
  });

  it("records provider denial or expired state without contacting Pi again", async () => {
    vi.useFakeTimers();
    const test = fixture();
    await test.start();
    await expect(test.finish("user_a", `${redirectUri}?state=nonce&error=access_denied`))
      .rejects.toThrow("denied");
    expect(test.db.rows("brokerConnections")[0]?.errorCode).toBe("authorization_denied");
    await test.start();
    vi.advanceTimersByTime(ROBINHOOD_OAUTH_TRANSACTION_TTL_MS);
    await expect(test.dashboard()).resolves.toMatchObject({
      connection: { status: "error", errorCode: "authorization_expired" },
    });
    await expect(test.finish("user_a")).rejects.toThrow("expired");
    expect(test.db.rows("brokerConnections")[0]?.errorCode).toBe("authorization_expired");
    expect(test.pi).toHaveBeenCalledTimes(2);
  });

  it("retries a cold Pi only after connection refusal", async () => {
    vi.useFakeTimers();
    const test = fixture();
    const cause = Object.assign(new Error("TCP"), { code: "ECONNREFUSED" });
    test.pi.mockRejectedValueOnce(new TypeError("fetch failed", { cause }));
    test.pi.mockRejectedValueOnce(new Error("Connection refused (os error 111)"));
    const start = test.start();
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(start).resolves.toMatchObject({ status: "authorization_required" });
    expect(test.pi).toHaveBeenCalledTimes(3);
    test.pi.mockRejectedValueOnce(new Error("Timed out"));
    await expect(test.finish("user_a")).rejects.toThrow("Timed out");
    expect(test.pi).toHaveBeenCalledTimes(4);
    expect(test.db.rows("brokerConnections")[0]?.errorCode).toBe("authorization_callback_failed");
    await test.start();
    test.pi.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(test.finish("user_a")).rejects.toThrow("could not finish");
    expect(test.pi).toHaveBeenCalledTimes(6);
  });

  it("ignores a previous connection's late exchange result and expiry timer after a restart", async () => {
    const test = fixture();
    await test.start();
    const pending = Promise.withResolvers<Response>();
    const exchanging = Promise.withResolvers<void>();
    test.pi.mockImplementationOnce(() => {
      exchanging.resolve();
      return pending.promise;
    });
    const completion = test.finish("user_a");
    await exchanging.promise;
    await expect(test.finish("user_a")).rejects.toThrow("does not match");
    await test.start("new-state");
    pending.resolve(Response.json({ status: "connected" }));
    await expect(completion).rejects.toThrow("superseded");
    await invokeMutation(setConnectionStatus, test.db.ctx, test.db.scheduled[0]!.args);
    expect(test.db.rows("brokerConnections")[0]?.status).toBe("connecting");
    await invokeMutation(setConnectionStatus, test.db.ctx, test.db.scheduled[1]!.args);
    expect(test.db.rows("brokerConnections")[0]?.errorCode).toBe("authorization_expired");
    expect(test.db.rows("brokerOAuthTransactions")).toHaveLength(0);
  });

  it("invalidates pending state on disconnect", async () => {
    const test = fixture();
    await test.start();
    test.pi.mockResolvedValueOnce(Response.json({ status: "disconnected" }));
    await test.disconnect();
    await expect(test.finish("user_a")).rejects.toThrow("does not match");
    expect(test.db.rows("brokerConnections")[0]?.status).toBe("disconnected");
    expect(test.pi).toHaveBeenCalledTimes(2);
  });
});
