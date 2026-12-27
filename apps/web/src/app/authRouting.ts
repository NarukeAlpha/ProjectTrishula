import { tradeReviewsPage } from "../features/navigation/routes";

const HOSTNAME_PATTERN =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

const RESERVED_TLDS = new Set(["localhost", "local", "internal", "invalid"]);

const SHARED_HOSTING_SUFFIXES = new Set([
  "railway.app",
  "up.railway.app",
  "vercel.app",
  "netlify.app",
  "pages.dev",
  "onrender.com",
  "fly.dev",
  "github.io",
  "web.app",
  "firebaseapp.com",
  "workers.dev",
  "herokuapp.com",
  "appspot.com",
  "cloudfront.net",
  "azurewebsites.net",
  "workos.com",
]);

const MULTI_LABEL_CCTLD_PREFIXES = new Set([
  "ac",
  "co",
  "com",
  "edu",
  "go",
  "gov",
  "gr",
  "ltd",
  "me",
  "mil",
  "ne",
  "net",
  "or",
  "org",
  "plc",
  "sch",
]);

function cookieSite(hostname: string): string | null {
  const host = hostname.toLowerCase();
  if (host.length > 253 || !HOSTNAME_PATTERN.test(host)) return null;
  const labels = host.split(".");
  const tld = labels[labels.length - 1] ?? "";
  if (RESERVED_TLDS.has(tld)) return null;
  const lastTwo = labels.slice(-2).join(".");
  const lastThree = labels.length >= 3 ? labels.slice(-3).join(".") : null;
  if (
    SHARED_HOSTING_SUFFIXES.has(lastTwo) ||
    (lastThree !== null && SHARED_HOSTING_SUFFIXES.has(lastThree))
  ) {
    return null;
  }
  const secondLevel = labels[labels.length - 2] ?? "";
  if (tld.length === 2 && MULTI_LABEL_CCTLD_PREFIXES.has(secondLevel)) {
    return labels.length >= 3 ? lastThree : null;
  }
  return lastTwo;
}

export function shouldUseAuthKitDevMode(
  pageHostname: string,
  workosApiHostname?: string,
): boolean {
  const site = workosApiHostname && cookieSite(workosApiHostname);
  return !site || site !== cookieSite(pageHostname);
}

const fallback = tradeReviewsPage.path;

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
