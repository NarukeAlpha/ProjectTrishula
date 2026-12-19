const ROBINHOOD_AUTHORIZATION_HOST = "robinhood.com";

export function safeRobinhoodAuthorizationUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.hostname !== ROBINHOOD_AUTHORIZATION_HOST ||
      url.pathname !== "/oauth" ||
      url.hash ||
      url.username ||
      url.password ||
      (url.port && url.port !== "443")
    ) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

// The original tab may have been discarded while the user signed in on a phone.
// Convex checks the exact redirect and owner even when this tab has no link.
export function isRobinhoodCallback(
  value: string,
  authorizationUrl: string | null,
): boolean {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.hash) return false;
    const loopback =
      url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    const hosted =
      url.protocol === "https:" &&
      url.pathname === "/http/broker/robinhood/callback";
    if (!loopback && !hosted) return false;
    const state = url.searchParams.get("state");
    if (
      !state ||
      !(url.searchParams.get("code") || url.searchParams.get("error"))
    ) {
      return false;
    }
    if (!authorizationUrl) return true;
    const params = new URL(authorizationUrl).searchParams;
    return (
      state === params.get("state") &&
      url.origin + url.pathname === params.get("redirect_uri")
    );
  } catch {
    return false;
  }
}

export const ROBINHOOD_CHAT_WARNING =
  "Keep Robinhood sign-in links private. Paste the redirect URL in the Robinhood panel under Journal Settings.";

export function containsRobinhoodSignInLink(text: string): boolean {
  const links = text.match(/https?:\/\/\S+/gi) ?? [];
  return links.some(
    (link) =>
      isRobinhoodCallback(link, null) ||
      (link.includes("state=") && safeRobinhoodAuthorizationUrl(link) !== null),
  );
}
