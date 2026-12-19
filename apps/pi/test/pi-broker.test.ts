import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
  InMemoryCredentialStore,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { TradingBrokerService } from "../src/broker/trading-broker.js";
import { loadConfig } from "../src/config.js";
import type { PiEvent } from "../src/contracts.js";
import { CodexRuntime } from "../src/pi/codex-runtime.js";
import { createPiExecutor } from "../src/pi/createPiExecutor.js";
import { runRequest } from "./helpers.js";

async function offlineChat() {
  const config = loadConfig({
    NODE_ENV: "test",
    SERVICE_SHARED_SECRET: "a-secure-service-secret-with-32-chars",
    PI_DISCORD_SHARED_SECRET: "an-independent-discord-secret-with-32-chars",
    CONVEX_SITE_URL: "http://convex.internal/http",
  });
  const broker = new TradingBrokerService(config);
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  const model = fauxProvider();
  runtime.registerNativeProvider(model.provider);
  await runtime.setRuntimeApiKey(model.getModel().provider, "offline-test");
  const codex = new CodexRuntime("unused");
  vi.spyOn(codex, "get").mockResolvedValue(runtime);
  vi.spyOn(codex, "requireModel").mockResolvedValue(model.getModel());
  const executor = createPiExecutor(config, broker, codex);
  await executor.initialize();
  const events: PiEvent[] = [];
  const emit = async (event: PiEvent) => { events.push(event); };
  const execute = (signal = new AbortController().signal) => executor.execute(runRequest, emit, signal);
  return { broker, model, executor, events, execute };
}

function connectedBroker(actorId = runRequest.actorId) {
  const close = vi.fn(async () => undefined);
  const callTool = vi.fn(async () => ({ privateValue: "private-portfolio" }));
  const tools = ["get_portfolio", "submit_order", "bash"].map((name) => ({
    name,
    description: name,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  }));
  return { status: "connected" as const, session: { actorId, tools, close, callTool } };
}

describe("Pi web chat Robinhood session", () => {
  it("executes only reviewed reads, closes each session, and does not cache private results across runs", async () => {
    const chat = await offlineChat();
    const first = connectedBroker();
    const second = connectedBroker();
    second.session.callTool.mockRejectedValue(new Error("private-error-text"));
    const open = vi.spyOn(chat.broker, "openRunSession")
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);
    const contexts: TranscriptContext[] = [];
    const requestPortfolio = (context: TranscriptContext) => {
      contexts.push(context);
      return fauxAssistantMessage(fauxToolCall("get_portfolio", {}), { stopReason: "toolUse" });
    };
    const finish = (context: TranscriptContext) => {
      contexts.push(context);
      return fauxAssistantMessage("Done.");
    };
    chat.model.setResponses([requestPortfolio, finish, requestPortfolio, finish]);
    await chat.execute();
    await chat.execute();
    await chat.executor.dispose();

    expect(open).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledWith(runRequest.actorId, expect.any(AbortSignal));
    expect(getCurrentTools(contexts[0]?.messages ?? []).map((tool) => tool.name).sort()).toEqual(["get_portfolio", "propose_order"]);
    expect(getCurrentSystemPrompt(contexts[0]?.messages ?? [])).toContain("get_portfolio");
    expect(first.session.callTool).toHaveBeenCalledWith("get_portfolio", {}, expect.any(AbortSignal));
    expect(first.session.close).toHaveBeenCalledOnce();
    expect(second.session.close).toHaveBeenCalledOnce();
    expect(JSON.stringify(contexts[1]?.messages)).toContain("private-portfolio");
    expect(JSON.stringify(contexts[2]?.messages)).not.toContain("private-portfolio");
    expect(JSON.stringify(contexts[3]?.messages)).not.toContain("private-error-text");
    expect(chat.events.filter((event) => event.type === "tool_end")).toMatchObject([
      { name: "get_portfolio", ok: true },
      { name: "get_portfolio", ok: false },
    ]);
    expect(chat.events.filter((event) => event.type === "completed")).toHaveLength(2);
    expect(JSON.stringify(chat.events)).not.toContain("private-portfolio");
  });

  it("reports a rejected model request as a failure and closes the connected session", async () => {
    const chat = await offlineChat();
    const opened = connectedBroker();
    vi.spyOn(chat.broker, "openRunSession").mockResolvedValueOnce(opened);
    chat.model.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "Invalid schema: private-error-text" }),
    ]);
    await chat.execute();
    await chat.executor.dispose();
    expect(opened.session.close).toHaveBeenCalledOnce();
    expect(chat.events.at(-1)).toMatchObject({ type: "error" });
    expect(JSON.stringify(chat.events)).not.toContain("private-error-text");
  });

  it("does not attach another user's session or expose raw errors when the broker cannot open", async () => {
    const chat = await offlineChat();
    const other = connectedBroker("actor_b");
    vi.spyOn(chat.broker, "openRunSession")
      .mockResolvedValueOnce(other)
      .mockRejectedValueOnce(new Error("private-error-text"))
      .mockResolvedValueOnce({ status: "reauth_required", reason: "token_expired" });
    const contexts: TranscriptContext[] = [];
    const finish = (context: TranscriptContext) => {
      contexts.push(context);
      return fauxAssistantMessage("Done.");
    };
    chat.model.setResponses([finish, finish, finish]);
    await chat.execute();
    await chat.execute();
    await chat.execute();
    await chat.executor.dispose();

    expect(other.session.close).toHaveBeenCalledOnce();
    expect(other.session.callTool).not.toHaveBeenCalled();
    expect(contexts).toHaveLength(3);
    for (const context of contexts) {
      expect(getCurrentTools(context.messages).map((tool) => tool.name)).toEqual(["propose_order"]);
    }
    expect(getCurrentSystemPrompt(contexts[1]?.messages ?? [])).toContain("temporarily unavailable");
    expect(getCurrentSystemPrompt(contexts[2]?.messages ?? [])).toContain("re-authentication");
    expect(JSON.stringify(contexts)).not.toContain("private-error-text");
  });

  it("closes sessions opened during cancellation and rejects concurrent attempts on the same thread", async () => {
    const chat = await offlineChat();
    const controller = new AbortController();
    const opened = connectedBroker();
    const open = Promise.withResolvers<typeof opened>();
    vi.spyOn(chat.broker, "openRunSession").mockReturnValueOnce(open.promise);
    const pending = chat.execute(controller.signal);
    await expect(chat.execute()).rejects.toThrow("already active");
    controller.abort();
    open.resolve(opened);
    await pending;
    await chat.executor.dispose();
    expect(opened.session.close).toHaveBeenCalledOnce();
    expect(chat.events).toEqual([{ type: "canceled" }]);
    expect(chat.model.state.callCount).toBe(0);
  });

  it("defaults web chat runs to gpt-6.3-astra with high reasoning and default service tier", async () => {
    const config = loadConfig({
      NODE_ENV: "test",
      SERVICE_SHARED_SECRET: "a-secure-service-secret-with-32-chars",
      PI_DISCORD_SHARED_SECRET: "an-independent-discord-secret-with-32-chars",
      CONVEX_SITE_URL: "http://convex.internal/http",
    });
    const broker = new TradingBrokerService(config);
    const credentials = new InMemoryCredentialStore();
    await credentials.modify("openai-codex", async () => ({
      type: "oauth",
      access: "offline.test.token",
      refresh: "offline-refresh",
      expires: Date.now() + 3_600_000,
    }));
    const runtime = await ModelRuntime.create({
      credentials,
      modelsPath: null,
      refreshOnCreate: false,
      allowModelNetwork: false,
    });
    const astra63 = runtime.getModel("openai-codex", "gpt-6.3-astra");
    if (!astra63) throw new Error("Expected native gpt-6.3-astra model in Pi catalog.");
    let capturedPayload: Promise<unknown> | undefined;
    const streamSpy = vi.spyOn(runtime, "streamSimple").mockImplementation((model, _context, options) => {
      capturedPayload = Promise.resolve(options?.onPayload?.({ model: model.id, input: [] }, model));
      expect(options).toMatchObject({ reasoning: "high", serviceTier: "default" });
      throw new Error("offline-chat-tier-check");
    });
    const codex = new CodexRuntime("unused");
    vi.spyOn(codex, "get").mockResolvedValue(runtime);
    const requireModel = vi.spyOn(codex, "requireModel").mockResolvedValue(astra63);
    const executor = createPiExecutor(config, broker, codex);
    await executor.initialize();
    const events: PiEvent[] = [];
    await executor.execute(runRequest, async (event) => { events.push(event); }, new AbortController().signal);
    await executor.dispose();
    expect(requireModel).toHaveBeenCalledWith("gpt-6.3-astra");
    expect(streamSpy).toHaveBeenCalledOnce();
    await expect(capturedPayload).resolves.toMatchObject({ model: "gpt-6.3-astra", service_tier: "default" });
  });
});
