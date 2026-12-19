import { afterEach, describe, expect, it, vi } from "vitest";
import type { UserIdentity } from "convex/server";
import { actorFromIdentity, requireAllowedWorkosUserId } from "../convex/lib/auth.js";

const allowedUserId = "user_01HWORKOSALLOWED";
const originalAllowedUserIds = process.env.WORKOS_ALLOWED_USER_IDS;

function identity(subject = allowedUserId): UserIdentity {
  return {
    subject,
    issuer: "https://api.workos.com/",
    tokenIdentifier: `${subject}|https://api.workos.com/`,
    name: "Railway Test User",
    email: "railway-test@example.com",
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  if (originalAllowedUserIds === undefined) delete process.env.WORKOS_ALLOWED_USER_IDS;
  else process.env.WORKOS_ALLOWED_USER_IDS = originalAllowedUserIds;
});

describe("WorkOS public-function authorization", () => {
  it("derives the actor from the allowed WorkOS subject", () => {
    process.env.WORKOS_ALLOWED_USER_IDS = `${allowedUserId},user_01HWORKOSSECOND`;
    expect(actorFromIdentity(identity())).toMatchObject({
      id: allowedUserId,
      workosUserId: allowedUserId,
      displayName: "Railway Test User",
    });
  });

  it("keeps ownership isolated for each allowed WorkOS subject", () => {
    process.env.WORKOS_ALLOWED_USER_IDS = `${allowedUserId},user_01HWORKOSSECOND`;
    expect(actorFromIdentity(identity("user_01HWORKOSSECOND"))).toMatchObject({
      id: "user_01HWORKOSSECOND",
      workosUserId: "user_01HWORKOSSECOND",
    });
  });

  it("rejects a missing allowlist before public access", () => {
    delete process.env.WORKOS_ALLOWED_USER_IDS;
    expect(() => actorFromIdentity(identity())).toThrow("WORKOS_ALLOWED_USER_IDS is required");
  });

  it("rejects a valid WorkOS token for another user", () => {
    process.env.WORKOS_ALLOWED_USER_IDS = allowedUserId;
    expect(() => actorFromIdentity(identity("user_01NOTALLOWED"))).toThrow("not allowed");
  });

  it("applies the WorkOS allowlist to service-supplied actor IDs", () => {
    process.env.WORKOS_ALLOWED_USER_IDS = `${allowedUserId},user_01HWORKOSSECOND`;
    expect(requireAllowedWorkosUserId(allowedUserId)).toBe(allowedUserId);
    expect(() => requireAllowedWorkosUserId("user_01NOTALLOWED")).toThrow("not allowed");
  });
});

describe("WorkOS JWT providers", () => {
  async function providers(hostname?: string) {
    vi.resetModules();
    vi.stubEnv("WORKOS_CLIENT_ID", "client_01HWORKOSCLIENT");
    vi.stubEnv("WORKOS_API_HOSTNAME", hostname);
    const { default: config } = await import("../convex/auth.config.js");
    return config.providers;
  }

  it.each([undefined, "", " API.WORKOS.COM "])("uses only the default issuers for %s", async (hostname) => {
    expect(await providers(hostname)).toEqual([
      {
        type: "customJwt",
        issuer: "https://api.workos.com/",
        algorithm: "RS256",
        jwks: "https://api.workos.com/sso/jwks/client_01HWORKOSCLIENT",
        applicationID: "client_01HWORKOSCLIENT",
      },
      {
        type: "customJwt",
        issuer: "https://api.workos.com/user_management/client_01HWORKOSCLIENT",
        algorithm: "RS256",
        jwks: "https://api.workos.com/sso/jwks/client_01HWORKOSCLIENT",
      },
    ]);
  });

  it("keeps existing sessions valid while accepting both custom issuers", async () => {
    const defaults = await providers();
    const base = "https://auth.nasdaquistan.app";
    const jwks = `${base}/sso/jwks/client_01HWORKOSCLIENT`;
    expect(await providers(" Auth.Nasdaquistan.App ")).toEqual([
      ...defaults,
      {
        type: "customJwt",
        issuer: `${base}/`,
        algorithm: "RS256",
        jwks,
        applicationID: "client_01HWORKOSCLIENT",
      },
      {
        type: "customJwt",
        issuer: `${base}/user_management/client_01HWORKOSCLIENT`,
        algorithm: "RS256",
        jwks,
      },
    ]);
  });

  it.each([
    "https://auth.example.com",
    "auth.example.com/path",
    "auth.example.com:443",
    "auth..example.com",
    "auth.example.com@evil.com",
  ])("rejects an invalid issuer host %s", async (hostname) => {
    await expect(providers(hostname)).rejects.toThrow("WORKOS_API_HOSTNAME");
  });

  it("falls back to default issuers when Convex throws on an unset WORKOS_API_HOSTNAME", async () => {
    vi.resetModules();
    const originalEnv = process.env;
    const strictEnv = {
      WORKOS_CLIENT_ID: "client_01HWORKOSCLIENT",
      get WORKOS_API_HOSTNAME(): string {
        throw new Error(
          "Environment variable WORKOS_API_HOSTNAME is used in auth config file but its value was not set",
        );
      },
    };
    Object.defineProperty(process, "env", { value: strictEnv, configurable: true });
    try {
      const { default: config } = await import("../convex/auth.config.js");
      expect(config.providers).toEqual([
        {
          type: "customJwt",
          issuer: "https://api.workos.com/",
          algorithm: "RS256",
          jwks: "https://api.workos.com/sso/jwks/client_01HWORKOSCLIENT",
          applicationID: "client_01HWORKOSCLIENT",
        },
        {
          type: "customJwt",
          issuer: "https://api.workos.com/user_management/client_01HWORKOSCLIENT",
          algorithm: "RS256",
          jwks: "https://api.workos.com/sso/jwks/client_01HWORKOSCLIENT",
        },
      ]);
    } finally {
      Object.defineProperty(process, "env", { value: originalEnv, configurable: true });
    }
  });
});
