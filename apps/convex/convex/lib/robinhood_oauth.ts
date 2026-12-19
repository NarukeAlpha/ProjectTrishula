export const ROBINHOOD_OAUTH_TRANSACTION_TTL_MS = 20 * 60 * 1_000;

function isRobinhoodHost(hostname: string): boolean {
  return hostname.toLowerCase() === "robinhood.com";
}

export function requireRobinhoodAuthorizationUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Robinhood authorization URL is invalid.");
  }
  if (
    url.protocol !== "https:" ||
    !isRobinhoodHost(url.hostname) ||
    url.pathname !== "/oauth" ||
    url.hash !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== ""
  ) {
    throw new Error("Robinhood authorization URL must use an HTTPS Robinhood host.");
  }
  return url.toString();
}

export function requireRobinhoodOAuthState(value: string): string {
  const state = value.trim();
  if (state.length === 0 || state.length > 512) {
    throw new Error("Robinhood OAuth state is invalid.");
  }
  return state;
}

export function requireRobinhoodOAuthCode(value: string): string {
  const code = value.trim();
  if (code.length === 0 || code.length > 8_192) {
    throw new Error("Robinhood OAuth code is invalid.");
  }
  return code;
}

function singleParameter(url: URL, name: string): string {
  const values = url.searchParams.getAll(name);
  if (values.length !== 1 || !values[0]?.trim()) {
    throw new Error("Robinhood OAuth parameters are missing or ambiguous.");
  }
  return values[0];
}

function callbackEndpoint(url: URL): string {
  const loopback = url.protocol === "http:" &&
    ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  const https = url.protocol === "https:" && url.pathname === "/http/broker/robinhood/callback";
  if ((!loopback && !https) || url.username || url.password || url.hash) {
    throw new Error("Robinhood callback URL must use HTTPS or a localhost loopback address.");
  }
  return `${url.origin}${url.pathname}`;
}

export function robinhoodAuthorizationParameters(authorizationUrl: string) {
  const url = new URL(requireRobinhoodAuthorizationUrl(authorizationUrl));
  const redirect = new URL(singleParameter(url, "redirect_uri"));
  if (redirect.search) throw new Error("Unexpected Robinhood redirect parameters.");
  return {
    state: requireRobinhoodOAuthState(singleParameter(url, "state")),
    redirectUri: callbackEndpoint(redirect),
  };
}

export function parseRobinhoodCallbackInput(rawValue: string) {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0 || trimmed.length > 16_384) {
    throw new Error("Paste the full redirect URL from your browser address bar.");
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("Paste the full redirect URL from your browser address bar.");
  }
  const redirectUri = callbackEndpoint(url);
  const state = requireRobinhoodOAuthState(singleParameter(url, "state"));
  if (url.searchParams.has("error")) {
    if (url.searchParams.has("code")) throw new Error("Ambiguous Robinhood callback.");
    singleParameter(url, "error");
    return { state, redirectUri, code: undefined };
  }
  const code = requireRobinhoodOAuthCode(singleParameter(url, "code"));
  return { code, state, redirectUri };
}

export function requireWebAppOrigin(value = process.env.WEB_APP_ORIGIN): string {
  if (!value?.trim()) throw new Error("WEB_APP_ORIGIN is not configured.");
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("WEB_APP_ORIGIN is invalid.");
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("WEB_APP_ORIGIN must be an HTTPS origin.");
  }
  return url.origin;
}
