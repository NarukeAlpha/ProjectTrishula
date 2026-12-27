# Discord gateway

This Railway service holds the Discord bot token and the live Gateway connection. It stores guild, channel, message, lease, and outbox state in Convex. It sends agent work to the private Pi service.

Pi agent calls use short, authenticated job requests. The gateway submits a stage, polls its job status, and retries transient poll failures. A minute-scale Astra research run does not depend on one long-lived HTTP response. Luna remains the frontman; the research model is `gpt-6-astra` at `max` reasoning with `priority` processing. Internal `sol` field names remain for stored-data compatibility.

The service never sends the Discord token, CHART-IMG key, or Pi Codex OAuth data to the browser or Convex. Convex records fixed activity events for the web control page, but it does not copy message text, model prompts, credentials, or hidden reasoning into that feed.

## Typing feedback

Luna shows typing in the conversation's reply channel while it reviews a new message or writes its reply. The indicator starts with the model call and refreshes about every eight seconds. It is not refreshed during Astra-only research or when replaying a saved result.

Typing is best-effort and does not delay or fail agent work. Refreshes stop on completion, silence, failure, lease cancellation, or service shutdown. In-flight typing requests are cancelled. Discord can keep the last indicator visible until its normal ten-second expiry; there is no separate stop-typing request. See [Discord's typing endpoint](https://docs.discord.com/developers/resources/channel#trigger-typing-indicator).

This uses the existing bot token and permissions. It adds no gateway intents, settings, stored messages, or model calls. Typing does not indicate that research succeeded.

## Required Railway variables

- `DISCORD_BOT_TOKEN`: Discord bot token. The health server can start without it. Add it to connect the bot.
- `CHART_IMG_API_KEY`: CHART-IMG API key for generated market-chart attachments. If it is absent or the provider fails, the gateway sends the text reply without an image.
- `DISCORD_OWNER_ID`: WorkOS user ID that owns the Discord channel configuration.
- `CONVEX_DISCORD_SHARED_SECRET`: Dedicated secret for the Convex Discord HTTP action.
- `PI_DISCORD_SHARED_SECRET`: Dedicated secret for the Pi Discord agent endpoint.
- `CONVEX_SITE_URL`: Private or public Convex HTTP action base ending in `/http`.
- `PI_SERVICE_URL`: Private Pi service base, such as `http://pi.railway.internal:8080`.

## Idle and active work

The gateway checks channel loops and the outbox together. New human messages and queued replies wake that check. Direct mentions still trigger the orchestrator immediately. The shorter of `LOOP_POLL_INTERVAL_MS` and `OUTBOX_POLL_INTERVAL_MS` sets the active interval. An empty queue doubles the wait until the gateway can use the shared 15-minute maintenance check. Failed checks retry within 30 seconds. Reconnecting wakes both queues.

The default channel sync runs every 15 minutes and updates gateway presence. A disconnect reports degraded status immediately. If the process stops without reporting a disconnect, Convex considers the gateway offline after 16 minutes. Active channel leases keep their separate 30-second heartbeat.

Convex sends an authenticated POST to `/internal/market-research/wake` when an edition is ready. The gateway claims one delivery at a time and waits `MARKET_RESEARCH_POLL_INTERVAL_MS` between active checks. The notification cannot authorize a delivery. Convex retries missed notifications in its existing recovery job. Keep the gateway private.

Enable the `MESSAGE CONTENT INTENT` on the Bot page in the Discord Developer Portal. Invite the bot with View Channels, Send Messages, and Read Message History permissions. The service also requests the Guilds and Guild Messages gateway intents.

The Gateway, bot REST calls, and callback-free bot install flow use the bot token. They do not use the Discord OAuth client secret. Add a client secret only if a future server-side feature exchanges Discord OAuth authorization codes. The application public key is needed only for a future HTTP Interactions endpoint; this service receives events through the Gateway.

## Checks

```sh
npm run typecheck
npm test
npm run build
```
