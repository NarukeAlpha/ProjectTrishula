import type { AuthConfig } from "convex/server";

const clientId = process.env.WORKOS_CLIENT_ID?.trim();

if (!clientId) {
  throw new Error("WORKOS_CLIENT_ID is required.");
}

function readOptionalWorkosApiHostname(): string | undefined {
  // Convex wraps process.env in auth.config.ts with a strict proxy that throws on unset keys.
  try {
    return process.env.WORKOS_API_HOSTNAME?.trim().toLowerCase();
  } catch {
    return undefined;
  }
}

const apiHostname = readOptionalWorkosApiHostname();
const hosts = ["api.workos.com"];
if (apiHostname && apiHostname !== hosts[0]) {
  const hostnamePattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
  if (apiHostname.length > 253 || !hostnamePattern.test(apiHostname)) {
    throw new Error("WORKOS_API_HOSTNAME must be a hostname without a scheme, port, or path.");
  }
  hosts.push(apiHostname);
}

export default {
  providers: hosts.flatMap((host): AuthConfig["providers"] => [
    {
      type: "customJwt",
      issuer: `https://${host}/`,
      algorithm: "RS256",
      jwks: `https://${host}/sso/jwks/${clientId}`,
      applicationID: clientId,
    },
    {
      type: "customJwt",
      issuer: `https://${host}/user_management/${clientId}`,
      algorithm: "RS256",
      jwks: `https://${host}/sso/jwks/${clientId}`,
    },
  ]),
} satisfies AuthConfig;
