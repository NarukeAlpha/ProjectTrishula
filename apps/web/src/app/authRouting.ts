import { parse } from "tldts";

function cookieSite(hostname: string) {
  const site = parse(hostname, { allowPrivateDomains: true });
  // Treat railway.app as shared too. Only up.railway.app is on the suffix list.
  if (
    site.hostname !== hostname.toLowerCase() ||
    !site.isIcann ||
    site.domain === "railway.app" ||
    site.domain === "workos.com"
  )
    return null;
  return site.domain;
}

export function shouldUseAuthKitDevMode(
  pageHostname: string,
  workosApiHostname?: string,
): boolean {
  const site = workosApiHostname && cookieSite(workosApiHostname);
  return !site || site !== cookieSite(pageHostname);
}

const fallback = "/journal";

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- OAuth state is untrusted JSON even when the SDK types it as any.
export function sanitizeReturnTo(value: unknown): string {
  if (
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Only a primitive string can be a return path.
    typeof value !== "string" ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.includes("\\") ||
    value !== value.trim() ||
    /[\r\n\t]/.test(value)
  )
    return fallback;

  try {
    const url = new URL(value, "https://trishula.invalid");
    // Dot segments can normalize a single leading slash into a double one.
    const path = decodeURIComponent(url.pathname);
    if (/^\/(?:[\\/]|(?:login|callback)(?:\/|$))/i.test(path)) return fallback;
    return url.pathname + url.search + url.hash;
  } catch {
    return fallback;
  }
}

export function signInState({
  pathname,
  search,
  hash,
}: Pick<Location, "pathname" | "search" | "hash">) {
  const destination =
    pathname === "/login"
      ? new URLSearchParams(search).get("returnTo")
      : pathname + search + hash;
  return { state: { returnTo: sanitizeReturnTo(destination) } };
}
