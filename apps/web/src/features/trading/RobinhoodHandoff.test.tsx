import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { ConvexProvider, ConvexReactClient } from "convex/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppShell } from "../../app/App";
import { publicApi } from "../../convex/functions";
import type {
  BrokerConnectionStatus,
  TradingDashboardReadModel,
} from "../../convex/types";
import { JournalPage } from "../journal/JournalPage";
import { AskPage } from "../threads/AskPage";
import { RobinhoodHandoff } from "./RobinhoodHandoff";
import { RobinhoodMcpPanel, RobinhoodMcpPanelView } from "./RobinhoodMcpPanel";
import { safeRobinhoodAuthorizationUrl } from "./robinhoodAuthorization";

function createTradingClient() {
  const client = new ConvexReactClient("https://test.invalid", {
    skipConvexDeploymentUrlCheck: true,
  });
  const listeners = new Set<() => void>();
  let dashboard: TradingDashboardReadModel = {
    connection: null,
    proposals: [],
    portfolio: null,
  };
  const diary = { settings: {}, trades: [], lessons: [], orderDays: [] };
  const messages: never[] = [];
  vi.spyOn(client, "watchQuery").mockImplementation((...[query]) => ({
    onUpdate(callback) {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    localQueryResult() {
      if (query === publicApi.trading.getDashboard) return dashboard;
      if (query === publicApi.journal.getDiary) return diary;
      if (query === publicApi.journal.listChatMessages) return messages;
      throw new Error("Unexpected query");
    },
    journal: () => undefined,
    localQueryLogs: () => undefined,
  }));
  const action = vi
    .spyOn(client, "action")
    .mockRejectedValue(new Error("Unexpected action"));
  const mutation = vi
    .spyOn(client, "mutation")
    .mockRejectedValue(new Error("Unexpected mutation"));
  function setStatus(status: BrokerConnectionStatus, errorCode = "") {
    dashboard = {
      ...dashboard,
      connection: {
        status,
        errorCode,
        grantedScopes: [],
        updatedAt: Date.now(),
      },
    };
    act(() => {
      for (const notify of listeners) notify();
    });
  }
  return { client, action, mutation, setStatus };
}

const link =
  "https://robinhood.com/oauth?state=s1&code_challenge=c1&redirect_uri=http%3A%2F%2F127.0.0.1%3A8787%2Fcallback";
const redirect = "http://127.0.0.1:8787/callback?code=code-1&state=s1";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Robinhood authorization URL validation", () => {
  it("accepts only an HTTPS URL on the exact Robinhood host", () => {
    expect(
      safeRobinhoodAuthorizationUrl(
        "https://robinhood.com/oauth?state=private-state&code_challenge=challenge",
      ),
    ).toBe(
      "https://robinhood.com/oauth?state=private-state&code_challenge=challenge",
    );

    for (const unsafeUrl of [
      "http://robinhood.com/oauth",
      "https://agent.robinhood.com/oauth",
      "https://robinhood.com.evil.example/oauth",
      "https://user:password@robinhood.com/oauth",
      "https://robinhood.com:8443/oauth",
      "https://robinhood.com/redirect",
      "https://robinhood.com/oauth#fragment",
      "javascript:alert(1)",
      "/oauth?state=relative",
    ]) {
      expect(safeRobinhoodAuthorizationUrl(unsafeUrl)).toBeNull();
    }
  });
});

describe("phone-first Robinhood handoff", () => {
  it("opens with no referrer and copies the private link without storage", async () => {
    const authorizationUrl =
      "https://robinhood.com/oauth?state=private-state&code_challenge=challenge";
    const writeText = vi.fn(async () => undefined);
    const storageWrite = vi.spyOn(Storage.prototype, "setItem");
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const onDismiss = vi.fn();

    render(
      <RobinhoodHandoff
        authorizationUrl={authorizationUrl}
        onDismiss={onDismiss}
      />,
    );

    const openLink = screen.getByRole("link", { name: "Open Robinhood" });
    expect(openLink).toHaveAttribute("href", authorizationUrl);
    expect(openLink).toHaveAttribute("target", "_blank");
    expect(openLink).toHaveAttribute("rel", "noopener noreferrer");
    expect(openLink).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(screen.getByText(/in a new tab and approve/)).toBeVisible();
    expect(screen.getByText(/expires in 20 minutes/)).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Copy private link" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(authorizationUrl),
    );
    expect(await screen.findByText("Private link copied.")).toBeVisible();
    expect(storageWrite).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it("submits pasted loopback callback URLs and renders reauth_required guidance", async () => {
    const onCompleteAuthorization = vi.fn(async () => undefined);
    const onToggleConnection = vi.fn();

    const { rerender } = render(
      <RobinhoodMcpPanelView
        status="reauth_required"
        label="Robinhood"
        isMock={false}
        isLoading={false}
        operation={null}
        authorizationUrl={null}
        error={null}
        onToggleConnection={onToggleConnection}
        onCompleteAuthorization={onCompleteAuthorization}
        onDismissAuthorization={vi.fn()}
      />,
    );

    expect(screen.getByText("Reconnect required")).toBeVisible();
    expect(screen.getByText(/session expired/i)).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Reconnect Robinhood" }),
    );
    expect(onToggleConnection).toHaveBeenCalledOnce();

    rerender(
      <RobinhoodMcpPanelView
        status="connecting"
        label="Robinhood"
        isMock={false}
        isLoading={false}
        operation={null}
        authorizationUrl={link}
        error={null}
        onToggleConnection={onToggleConnection}
        onCompleteAuthorization={onCompleteAuthorization}
        onDismissAuthorization={vi.fn()}
      />,
    );

    const input = screen.getByLabelText(/Paste the redirect URL/i);
    for (const invalid of [
      link,
      redirect.replace("s1", "other-state"),
      redirect.replace("8787", "8788"),
      redirect.replace("127.0.0.1", "example.com"),
    ]) {
      fireEvent.change(input, { target: { value: invalid } });
      fireEvent.click(
        screen.getByRole("button", { name: "Finish connection" }),
      );
      expect(onCompleteAuthorization).not.toHaveBeenCalled();
      expect(screen.getByRole("alert")).toHaveTextContent(/full address/);
      expect(input).toHaveValue("");
    }
    fireEvent.change(input, {
      target: { value: `  ${redirect}  ` },
    });
    fireEvent.click(screen.getByRole("button", { name: "Finish connection" }));

    await waitFor(() => {
      expect(onCompleteAuthorization).toHaveBeenCalledWith(redirect);
    });
    expect(input).toHaveValue("");
  });

  it("starts in Chat and completes in Journal Settings without sending either link to chat", async () => {
    vi.stubGlobal("scrollTo", vi.fn());
    const { client, action, mutation, setStatus } = createTradingClient();
    action.mockResolvedValueOnce({
      status: "authorization_required",
      authorizationUrl: link,
    });
    render(
      <ConvexProvider client={client}>
        <MemoryRouter initialEntries={["/ask"]}>
          <AppShell
            subtitle="Trading journal"
            userLabel="Trader"
            onSignOut={vi.fn()}
            renderThreadSidebar={() => null}
            Journal={JournalPage}
            askElement={<AskPage />}
            threadElement={null}
            discordElement={null}
          />
        </MemoryRouter>
      </ConvexProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Connect Robinhood" }));
    expect(action).toHaveBeenCalledWith(
      publicApi.trading.startRobinhoodConnection,
      {},
    );
    setStatus("connecting");
    expect(
      await screen.findByRole("link", { name: "Open Robinhood" }),
    ).toHaveAttribute("href", link);
    const chat = screen.getByLabelText("Ask Trishula");
    fireEvent.change(chat, { target: { value: redirect } });
    expect(chat).toHaveValue("");
    expect(
      screen.getByText(/Keep Robinhood sign-in links private/),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    fireEvent.change(chat, {
      target: { value: "Review https://robinhood.com/stocks/QQQ" },
    });
    expect(chat).toHaveValue("Review https://robinhood.com/stocks/QQQ");
    fireEvent.click(screen.getAllByRole("link", { name: "Trade Reviews" })[0]);
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByRole("button", { name: "Journal Chat" }));
    const journal = screen.getByLabelText("Message Journal Chat");
    for (const value of [link, `Here's the URL ${redirect}`]) {
      fireEvent.change(journal, { target: { value } });
      expect(journal).toHaveValue("");
      expect(screen.getByRole("alert")).toHaveTextContent(
        /Keep Robinhood sign-in links private/,
      );
    }
    expect(
      screen.getByRole("button", { name: "Send journal message" }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Journal Chat" }));
    const input = screen.getByLabelText(/Paste the redirect URL/i);
    fireEvent.change(input, { target: { value: redirect } });
    fireEvent.click(screen.getAllByRole("link", { name: "Lessons" })[0]);
    expect(screen.getByRole("heading", { name: "Lessons" })).toHaveFocus();
    expect(screen.getByLabelText(/Paste the redirect URL/i)).toHaveValue(
      redirect,
    );
    action.mockResolvedValueOnce({ status: "connected", grantedScopes: [] });
    fireEvent.click(screen.getByRole("button", { name: "Finish connection" }));
    expect(action).toHaveBeenCalledWith(
      publicApi.trading.completeRobinhoodConnection,
      { callbackUrl: redirect },
    );
    setStatus("connected");
    expect(
      await screen.findByRole("button", { name: "Disconnect Robinhood" }),
    ).toBeVisible();
    expect(mutation).not.toHaveBeenCalled();
  });

  it("resumes a pending sign-in after a reload without storing links or rendering raw errors", async () => {
    const storageWrite = vi.spyOn(Storage.prototype, "setItem");
    const { client, action, setStatus } = createTradingClient();
    setStatus("connecting");
    render(
      <ConvexProvider client={client}>
        <RobinhoodMcpPanel />
      </ConvexProvider>,
    );
    expect(screen.queryByRole("link", { name: "Open Robinhood" })).toBeNull();
    expect(screen.getByRole("button", { name: "Start over" })).toBeEnabled();
    const input = screen.getByLabelText(/Paste the redirect URL/i);
    action.mockRejectedValue(new Error(`Convex error: ${redirect}`));
    fireEvent.change(input, { target: { value: redirect } });
    fireEvent.click(screen.getByRole("button", { name: "Finish connection" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Could not finish/,
    );
    expect(action).toHaveBeenCalledWith(
      publicApi.trading.completeRobinhoodConnection,
      { callbackUrl: redirect },
    );
    expect(input).toHaveValue("");
    expect(document.body).not.toHaveTextContent("code-1");
    expect(storageWrite).not.toHaveBeenCalled();

    setStatus("error", "authorization_expired");
    expect(screen.getByRole("alert")).toHaveTextContent(/link expired/);
    expect(screen.queryByLabelText(/Paste the redirect URL/i)).toBeNull();
    expect(
      screen.getByRole("button", { name: "Connect Robinhood" }),
    ).toBeEnabled();
  });
});
