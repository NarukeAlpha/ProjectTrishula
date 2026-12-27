// @vitest-environment-options {"url":"https://app.nasdaquistan.app/"}
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import * as WorkOS from "@workos-inc/authkit-react";
import { ConvexReactClient } from "convex/react";
import { StrictMode, useCallback, useState, type ComponentProps } from "react";
import { BrowserRouter, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProductionRuntimeConfig } from "../config/runtime";
import { publicApi } from "../convex/functions";
import { ConvexSessionProvider, useSession } from "../convex/client";
import { App } from "./App";
import { SessionProvider } from "./SessionProvider";

const config: ProductionRuntimeConfig = {
  applicationName: "Trishula",
  applicationVersion: "test",
  environment: "production",
  demoMode: false,
  convexUrl: "https://test.invalid",
  workosClientId: "client_test",
  workosRedirectUri: window.location.origin + "/callback",
};
const user: WorkOS.User = {
  id: "user_a",
  object: "user",
  email: "a@example.com",
  emailVerified: true,
  firstName: "Ada",
  lastName: null,
  profilePictureUrl: null,
  lastSignInAt: null,
  externalId: undefined,
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
};
const route = "/threads/abc?view=full#reply";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
  sessionStorage.clear();
  localStorage.clear();
});

function convex() {
  const client = ConvexReactClient.prototype;
  const setAuth = vi.spyOn(client, "setAuth").mockImplementation(() => {});
  const clearAuth = vi.spyOn(client, "clearAuth").mockImplementation(() => {});
  const subscriptions = new Set<() => void>();
  const page = { page: [], isDone: true, continueCursor: "" };
  const thread = { stableId: "abc", title: "Markets" };
  const diary = { settings: {}, trades: [], lessons: [], orderDays: [] };
  const chatMessages: never[] = [];
  vi.spyOn(client, "watchQuery").mockImplementation((...[query]) => ({
    onUpdate(callback) {
      subscriptions.add(callback);
      return () => subscriptions.delete(callback);
    },
    localQueryResult() {
      if (query === publicApi.journal.getDiary) return diary;
      if (query === publicApi.journal.listChatMessages) return chatMessages;
      if (query === publicApi.threads.get) return thread;
      if (query === publicApi.runs.getActive) return null;
      if (
        query === publicApi.threads.list ||
        query === publicApi.messages.listPage
      )
        return page;
      throw new Error("Unexpected query");
    },
    localQueryLogs: () => undefined,
    journal: () => undefined,
  }));
  const connection = vi.spyOn(client, "connectionState").mockReturnValue({
    isWebSocketConnected: true,
    hasEverConnected: true,
    connectionCount: 1,
    hasInflightRequests: false,
    timeOfOldestInflightRequest: null,
    connectionRetries: 0,
    inflightActions: 0,
    inflightMutations: 0,
  });
  const subscribe = vi
    .spyOn(client, "subscribeToConnectionState")
    .mockReturnValue(() => {});
  function connect(isWebSocketConnected: boolean) {
    const state = { ...client.connectionState(), isWebSocketConnected };
    connection.mockReturnValue(state);
    act(() => subscribe.mock.lastCall?.[0](state));
  }
  function auth() {
    const latest = setAuth.mock.lastCall;
    if (!latest) throw new Error("Convex auth has not started");
    const [fetchToken, report, refresh] = latest;
    return {
      fetchToken,
      report: (verified: boolean) => act(() => report?.(verified)),
      refresh: (refreshing: boolean) => act(() => refresh?.(refreshing)),
    };
  }
  return { setAuth, clearAuth, auth, subscriptions, connect };
}

type Auth = ComponentProps<typeof ConvexSessionProvider>["auth"];

function TestSession({ auth }: { auth: Auth }) {
  const [sessionExpired, setExpired] = useState(false);
  const expireSession = useCallback(() => setExpired(true), []);
  return (
    <ConvexSessionProvider
      config={config}
      auth={auth}
      sessionExpired={sessionExpired}
      expireSession={expireSession}
    >
      <App config={config} />
    </ConvexSessionProvider>
  );
}

function renderSession(path = route) {
  window.history.replaceState(null, "", path);
  const client = convex();
  const getAccessToken = vi
    .fn<Auth["getAccessToken"]>()
    .mockResolvedValue("token");
  const signIn = vi.fn(async () => {});
  const signOut = vi.fn();
  const workos: Auth = {
    user,
    isLoading: false,
    signIn,
    signOut,
    getAccessToken,
  };
  const tree = (auth = workos) => (
    <StrictMode>
      <BrowserRouter>
        <TestSession auth={auth} />
      </BrowserRouter>
    </StrictMode>
  );
  const view = render(tree());
  function update(changes: Partial<typeof workos>) {
    view.rerender(tree({ ...workos, ...changes }));
  }
  return { ...client, getAccessToken, signIn, signOut, update };
}

describe("WorkOS and Convex session", () => {
  it("uses the latest token getter without restarting Convex auth on a provider render", async () => {
    const session = renderSession();
    const { fetchToken } = session.auth();
    await expect(fetchToken({ forceRefreshToken: false })).resolves.toBe(
      "token",
    );
    expect(session.getAccessToken).toHaveBeenCalledWith({
      forceRefresh: false,
    });
    session.setAuth.mockClear();
    session.clearAuth.mockClear();
    const latest = vi.fn(async () => "fresh");
    session.update({ user: { ...user }, getAccessToken: latest });
    expect(session.setAuth).not.toHaveBeenCalled();
    expect(session.clearAuth).not.toHaveBeenCalled();
    await expect(fetchToken({ forceRefreshToken: true })).resolves.toBe(
      "fresh",
    );
    expect(latest).toHaveBeenCalledWith({ forceRefresh: true });
  });

  it("retries one interrupted forced refresh without expiring the session", async () => {
    vi.useFakeTimers();
    const session = renderSession();
    session.getAccessToken.mockRejectedValueOnce(new TypeError("offline"));
    const result = session.auth().fetchToken({ forceRefreshToken: true });
    await act(() => vi.advanceTimersByTimeAsync(1000));
    await expect(result).resolves.toBe("token");
    expect(session.getAccessToken).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/session expired/i)).toBeNull();
    expect(session.signIn).not.toHaveBeenCalled();
  });

  it("stops retrying a persistent outage and offers manual recovery", async () => {
    vi.useFakeTimers();
    const session = renderSession();
    session.getAccessToken.mockRejectedValue(new TypeError("offline"));
    const result = session.auth().fetchToken({ forceRefreshToken: true });
    await act(() => vi.advanceTimersByTimeAsync(5000));
    await expect(result).resolves.toBeNull();
    expect(session.getAccessToken).toHaveBeenCalledTimes(2);
    session.auth().report(false);
    expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
    expect(session.signIn).not.toHaveBeenCalled();
  });

  it("distinguishes session checks, verification and signed-out sign-in", () => {
    const session = renderSession();
    expect(screen.getByText("Verifying your Trishula access…")).toBeVisible();
    session.update({ user: null, isLoading: true });
    expect(screen.getByText("Checking your WorkOS session…")).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
    session.update({ user: null });
    fireEvent.click(
      screen.getByRole("button", { name: "Sign in with WorkOS" }),
    );
    expect(session.signIn).toHaveBeenCalledWith({ state: { returnTo: route } });
  });

  it("restarts verification on Retry and switches accounts only on request", async () => {
    const session = renderSession();
    const first = session.auth();
    session.getAccessToken.mockRejectedValueOnce(new Error("network"));
    await expect(
      first.fetchToken({ forceRefreshToken: false }),
    ).resolves.toBeNull();
    first.report(false);
    expect(screen.getByRole("alert")).toHaveTextContent(/couldn’t verify/);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.getByText(/Verifying your Trishula access/)).toBeVisible();
    expect(session.signOut).not.toHaveBeenCalled();
    const second = session.auth();
    expect(second.fetchToken).not.toBe(first.fetchToken);
    await second.fetchToken({ forceRefreshToken: false });
    expect(session.getAccessToken).toHaveBeenLastCalledWith({
      forceRefresh: false,
    });
    second.report(false);
    session.signOut.mockImplementationOnce(() => {
      throw new Error("Session already gone");
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Use another account" }),
    );
    expect(session.signOut).toHaveBeenCalledWith({
      returnTo: window.location.origin,
    });
    expect(session.signIn).toHaveBeenCalledWith({ state: { returnTo: route } });
  });

  it("shows an expired notice on initial LoginRequiredError without navigating", async () => {
    const session = renderSession();
    session.getAccessToken.mockRejectedValue(new WorkOS.LoginRequiredError());
    await act(async () => {
      await expect(
        session.auth().fetchToken({ forceRefreshToken: false }),
      ).resolves.toBeNull();
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Your session expired.",
    );
    expect(session.signIn).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "Sign in with WorkOS" }),
    );
    expect(session.signIn).toHaveBeenCalledWith({ state: { returnTo: route } });
  });

  it("keeps the same thread draft through reconnect, failed verification, retry and expiry", async () => {
    const session = renderSession();
    session.auth().report(true);
    const input = await screen.findByRole("textbox", { name: "Ask Trishula" });
    fireEvent.change(input, { target: { value: "unfinished research" } });
    expect(session.subscriptions.size).toBeGreaterThan(0);
    session.connect(false);
    expect(screen.getByText(/Connection interrupted/)).toBeVisible();
    session.connect(true);
    expect(screen.queryByText(/Connection interrupted/)).toBeNull();
    expect(screen.getByRole("textbox")).toBe(input);
    session.auth().refresh(true);
    expect(screen.getByText(/Connection interrupted/)).toBeVisible();
    session.auth().refresh(false);
    session.auth().report(false);
    expect(session.subscriptions.size).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.getByText(/Connection interrupted/)).toBeVisible();
    expect(screen.getByRole("textbox")).toBe(input);
    session.auth().report(true);
    expect(session.subscriptions.size).toBeGreaterThan(0);
    expect(screen.queryByText(/Connection interrupted/)).toBeNull();
    session.getAccessToken.mockRejectedValue(new WorkOS.LoginRequiredError());
    await act(async () => {
      await session.auth().fetchToken({ forceRefreshToken: true });
    });
    session.update({ user: null });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Your session expired. Sign in again to reconnect.",
    );
    expect(session.signIn).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toBe(input);
    expect(input).toHaveValue("unfinished research");
    expect(session.subscriptions.size).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Sign in again" }));
    expect(session.signIn).toHaveBeenCalledWith({ state: { returnTo: route } });
  });

  it("keeps Journal Chat mounted across journal routes while queries are paused", async () => {
    vi.stubGlobal("scrollTo", vi.fn());
    vi.stubGlobal("innerWidth", 1280);
    const session = renderSession("/lessons");
    session.auth().report(true);
    const input = await screen.findByLabelText("Message Journal Chat");
    fireEvent.change(input, { target: { value: "unfinished review" } });
    expect(session.subscriptions.size).toBeGreaterThan(0);

    session.auth().report(false);
    fireEvent.click(screen.getAllByRole("link", { name: "Trade Reviews" })[0]);
    expect(
      screen.getByRole("heading", { name: "Trade Reviews" }),
    ).toHaveFocus();
    expect(session.subscriptions.size).toBe(0);
    expect(screen.getByLabelText("Message Journal Chat")).toBe(input);

    session.auth().report(true);
    expect(session.subscriptions.size).toBeGreaterThan(0);
    expect(screen.getByLabelText("Message Journal Chat")).toHaveValue(
      "unfinished review",
    );
    expect(session.signIn).not.toHaveBeenCalled();
  });

  it("discards previous verification and drafts when accounts change or sign out", async () => {
    const session = renderSession();
    session.auth().report(true);
    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "private draft" } });
    session.getAccessToken.mockResolvedValueOnce("old-user-token");
    const oldFetch = session.auth().fetchToken({ forceRefreshToken: true });
    session.update({ user: { ...user, id: "user_b" } });
    await expect(oldFetch).resolves.toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByText(/Verifying your Trishula access/)).toBeVisible();
    session.auth().report(true);
    expect(screen.getByRole("textbox")).toHaveValue("");
    session.update({ user: null });
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Sign in with WorkOS" }),
    ).toBeVisible();
  });

  it.each([
    ["/login", "/trade-reviews"],
    ["/login?returnTo=%2Flessons", "/lessons"],
    ["/login?returnTo=%2Fask%3Fx%3D1%23draft", "/ask?x=1#draft"],
    ["/login?returnTo=//evil.test", "/trade-reviews"],
  ])("starts %s only once", (path, destination) => {
    const session = renderSession(path);
    expect(session.signIn).toHaveBeenCalledExactlyOnceWith({
      state: { returnTo: destination },
    });
  });
});

describe("AuthKit SDK callback", () => {
  it.each([
    {
      returnTo: "/threads/abc?state=open&filter=day#reply",
      destination: "/threads/abc?state=open&filter=day#reply",
      apiHostname: undefined,
      cookie: false,
    },
    {
      returnTo: "//evil.example",
      destination: "/trade-reviews",
      apiHostname: "api.workos.com",
      cookie: false,
    },
    {
      returnTo: undefined,
      destination: "/trade-reviews",
      apiHostname: "auth.nasdaquistan.app",
      cookie: true,
    },
  ])(
    "replaces the callback and rotates tokens on $apiHostname before handling expiry",
    async ({ returnTo, destination, apiHostname, cookie }) => {
      const client = convex();
      const state = encodeURIComponent(JSON.stringify({ returnTo }));
      window.history.replaceState(
        null,
        "",
        "/callback?code=abc&state=" + state,
      );
      const initialLength = window.history.length;
      sessionStorage.setItem("workos:code-verifier", "test-verifier");
      const accessToken = (iat: number) =>
        "e30." +
        btoa(JSON.stringify({ iat, exp: iat + 300, sub: user.id })) +
        ".test";
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          Response.json({
            user,
            access_token: accessToken(1),
            refresh_token: "rotating-token",
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            user,
            access_token: accessToken(291),
            refresh_token: "next-token",
          }),
        )
        .mockResolvedValueOnce(
          Response.json({ error: "invalid_grant" }, { status: 400 }),
        );
      vi.stubGlobal("fetch", request);
      const { result } = renderHook(
        () => ({ session: useSession(), location: useLocation() }),
        {
          wrapper: ({ children }) => (
            <BrowserRouter>
              <SessionProvider
                config={{ ...config, workosApiHostname: apiHostname }}
              >
                {children}
              </SessionProvider>
            </BrowserRouter>
          ),
        },
      );
      await waitFor(() => expect(client.setAuth).toHaveBeenCalled());
      const { pathname, search, hash } = result.current.location;
      expect(pathname + search + hash).toBe(destination);
      expect(
        window.location.pathname +
          window.location.search +
          window.location.hash,
      ).toBe(destination);
      expect(window.history.length).toBe(initialLength);
      const key = "workos:refresh-token:" + config.workosClientId;
      expect(localStorage.getItem(key)).toBe(cookie ? null : "rotating-token");
      await act(async () => {
        await expect(
          client.auth().fetchToken({ forceRefreshToken: false }),
        ).resolves.toBe(accessToken(1));
        expect(request).toHaveBeenCalledTimes(1);
        await expect(
          client.auth().fetchToken({ forceRefreshToken: true }),
        ).resolves.toBe(accessToken(291));
      });
      expect(localStorage.getItem(key)).toBe(cookie ? null : "next-token");
      expect(String(request.mock.lastCall?.[0])).toBe(
        "https://" +
          (apiHostname ?? "api.workos.com") +
          "/user_management/authenticate",
      );
      expect(request.mock.lastCall?.[1]?.credentials).toBe(
        cookie ? "include" : undefined,
      );
      await act(async () => {
        // Call AuthKit directly so only its onRefreshFailure can expire the session.
        await expect(
          result.current.session.getAccessToken({ forceRefresh: true }),
        ).rejects.toBeInstanceOf(WorkOS.LoginRequiredError);
      });
      expect(request).toHaveBeenCalledTimes(3);
      if (cookie)
        expect(request.mock.lastCall?.[1]?.body).not.toContain(
          '"refresh_token":',
        );
      else
        expect(request.mock.lastCall?.[1]?.body).toContain(
          '"refresh_token":"next-token"',
        );
      expect(localStorage.getItem(key)).toBeNull();
      expect(result.current.session.sessionExpired).toBe(true);
      expect(sessionStorage.getItem("workos:code-verifier")).toBeNull();
      expect(window.location.pathname).toBe(pathname);
    },
  );
});
