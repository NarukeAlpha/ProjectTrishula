import { describe, expect, it } from "vitest";
import {
  sanitizeReturnTo,
  shouldUseAuthKitDevMode,
  signInState,
} from "./authRouting";

describe("AuthKit refresh storage", () => {
  it.each([
    ["nasdaquistan.app", "auth.nasdaquistan.app"],
    ["app.nasdaquistan.app", "AUTH.NASDAQUISTAN.APP"],
    ["App.Example.co.uk", "auth.example.co.uk"],
    ["app.example.com", "app.example.com"],
  ])("uses cookies for %s and %s", (page, api) => {
    expect(shouldUseAuthKitDevMode(page, api)).toBe(false);
  });

  it.each([
    ["nasdaquistan.app", undefined],
    ["nasdaquistan.app", ""],
    ["nasdaquistan.app", "api.workos.com"],
    ["app.workos.com", "auth.workos.com"],
    ["app.workos.com", "api.workos.com"],
    ["nasdaquistan.app", "auth.nasdaquistan.app.example.com"],
    ["nasdaquistan.app", "auth.fakenasdaquistan.app"],
    ["nasdaquistan.app", "auth..nasdaquistan.app"],
    ["nasdaquistan.app", "https://auth.nasdaquistan.app"],
    ["nasdaquistan.app", "auth.nasdaquistan.app:443"],
    ["localhost", "localhost"],
    ["app.localhost", "auth.localhost"],
    ["127.0.0.1", "127.0.0.1"],
    ["192.168.0.12", "192.168.0.12"],
    ["[::1]", "[::1]"],
    ["app.nasdaquistan.app", "10.0.0.1"],
    ["app.example.com", "auth.example.org"],
    ["co.uk", "co.uk"],
  ])("uses local refresh for %s and %s", (page, api) => {
    expect(shouldUseAuthKitDevMode(page, api)).toBe(true);
  });

  it.each([
    "railway.app",
    "up.railway.app",
    "vercel.app",
    "netlify.app",
    "pages.dev",
    "onrender.com",
    "fly.dev",
    "github.io",
    "co.uk",
    "com.au",
  ])("does not share cookies across tenants of %s", (suffix) => {
    expect(shouldUseAuthKitDevMode("web." + suffix, "auth." + suffix)).toBe(
      true,
    );
  });
});

describe("WorkOS return paths", () => {
  it("preserves path, query and fragment, including encoded data", () => {
    const route = "/threads/abc%201?filter=one%2Ftwo&state=open#reply";
    expect(signInState(new URL(route, "https://example.com"))).toEqual({
      state: { returnTo: route },
    });
    expect(sanitizeReturnTo(route)).toBe(route);
    expect(sanitizeReturnTo("/login-history")).toBe("/login-history");
  });

  it.for([
    undefined,
    null,
    3,
    {},
    ["/ask"],
    "",
    "threads/1",
    "https://example.com/ask",
    "javascript:alert(1)",
    "//evil.example",
    "/\\evil.example",
    "/\t/evil.example",
    "/%2Fevil.example",
    "/%5Cevil.example",
    "/ask/..//evil.example",
    "/%zz",
    "/login",
    "/LOGIN/?x=1",
    "/callback?code=abc",
    "/callback#hash",
    "/%6cogin",
    "/ask/../login",
    "/a/%2e%2e/callback",
  ])("falls back safely for %j", (path) => {
    expect(sanitizeReturnTo(path)).toBe("/trade-reviews");
  });
});
