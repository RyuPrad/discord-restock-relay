# Discord Restock Relay

Reads new messages from selected Discord channels and forwards relayable alerts to one or more Discord webhooks. Source messages created by Discord webhooks are supported. The relay never sends messages as the Discord user account; destination posts are made only through configured destination webhooks.

> Discord user-account automation can violate Discord's Terms of Service and may lead to account action. This project does not impersonate an official client or add fingerprinting, build-number spoofing, official-client headers, or other detection-evasion behavior.

## Reliability and security behavior

- The Gateway client keeps the existing IDENTIFY properties and intents, uses Gateway v10, resumes with opcode `6`, answers heartbeat requests immediately, and keeps first-heartbeat and recurring-heartbeat timers separate.
- Reconnects use exponential backoff with jitter, capped at two minutes. Fatal close codes `4004`, `4013`, and `4014` stop immediately. Ten failed reconnects, ten connection losses in ten minutes, or three invalid sessions in five minutes also require a manual restart.
- Discord REST requests are serialized per normalized route. Global and route `429` responses honor `retry_after` and stop after three total attempts.
- Webhook posts are FIFO per destination webhook, so the same webhook is never posted to concurrently. Webhook `429` responses also honor `retry_after` and stop after three total attempts.
- Only one process may use a given Discord account token at a time. The account lock filename is a SHA-256 digest, never the token, and stale locks are reclaimed only when the recorded process is no longer alive.
- Logs and user-facing errors redact registered credentials, webhook URLs, Authorization values, Gateway session and resume data, encrypted blobs, and raw HTTP response bodies.

## Desktop app

Run the Electron control panel during development:

```bash
npm install
npm run desktop
```

Build Windows installer and portable packages:

```bash
npm run dist:win
```

### Desktop credential storage

The desktop main process owns the Discord token and webhook URL. Renderer configuration and Discord REST IPC never contain stored secrets.

On supported systems, credentials are encrypted with Electron `safeStorage` and written atomically to the application-data `config.json`. Existing plaintext desktop credentials are migrated only after encryption and replacement succeed; a failed migration leaves the original file untouched.

When secure storage is unavailable, newly entered credentials remain in memory for the current app session only and the UI shows a warning. Existing encrypted blobs are preserved on disk rather than overwritten.

The desktop app verifies an available encrypted token once during startup. Typing a token does not trigger network traffic; use the explicit **Verify** button or the isolated Discord **Login** window.

**Forget account** stops the relay, removes the saved token and account identity, clears the isolated login session and recent-message cache, and keeps webhook, channel, filter, brand, and dedup settings.

### Previous-alert replay

Opening the replay dialog or changing its channel does not read message history. History is requested only after **Load recent alerts** is clicked. Requests are serialized per channel, limited to 25 messages, and cached in memory for at most five minutes with a 100-entry cap. Closing the dialog, changing channels, forgetting the account, or exiting clears the cache.

## Command-line use

Copy the example configuration and fill in the required values:

```bash
cp config.example.json config.json
npm start
```

The CLI `config.json` is plaintext and must be protected as a secret. As an alternative, leave placeholder values in the file and provide credentials through environment variables:

```bash
RELAY_TOKEN="your-token" \
RELAY_WEBHOOK_URL="https://discord.com/api/webhooks/..." \
npm start
```

Use `RELAY_CONFIG_PATH` to load a configuration file from another location.

## Configuration

| Key | Description |
|---|---|
| `token` | Discord user token used for Gateway and REST access. Required for CLI unless `RELAY_TOKEN` is set. |
| `webhookUrl` | Legacy single destination Discord webhook. `RELAY_WEBHOOK_URL` overrides this value. |
| `destinations` | Object mapping destination names to Discord webhook URLs (or objects containing a `url`). |
| `webhookUrls` | Optional array of destination URLs, or an object mapping destination names to URLs. |
| `channels` | Object mapping source channel IDs to labels or routing objects such as `{ "label": "Alerts", "destinations": ["main"] }`. Channels without an explicit route fan out to every configured destination. |
| `routes` | Optional object mapping source channel IDs to a destination name, URL, or array of either. This overrides routing embedded in `channels`. |
| `inStockOnly` | When `true`, skips alerts parsed as sold out, unavailable, or coming soon. |
| `dedupSeconds` | Time window during which a previously forwarded URL is treated as a duplicate. |
| `brand` | Editable destination sender name. The fixed attribution suffix remains appended. |

The CLI configuration file may contain comment-like keys beginning with `//`; those keys are ignored.

## Runtime lifecycle

The relay acquires the per-account lock before loading dedup state or opening the Gateway. On normal stop, fatal Gateway shutdown, startup failure, signal handling, or crash cleanup, it closes the socket, flushes dedup state, and releases the lock once.

Desktop Gateway status uses this shape:

```json
{
  "state": "connecting | connected | reconnecting | stopped | fatal",
  "reconnectAttempt": 0,
  "nextRetryMs": null,
  "reason": null
}
```

## Troubleshooting

**The app says secure storage is unavailable**
Credentials entered during that run are session-only. Existing encrypted credentials are not deleted. Restore the operating-system credential service and restart the app to unlock them.

**The app says another process is already connected**
Close the other desktop or CLI relay using the same Discord account. A stale lock is reclaimed automatically only after its process is confirmed dead.

**Gateway status becomes fatal**
Correct the token or intent problem when a fatal close code is shown, or investigate the repeated connection/session failure, then start the relay manually.

**Recent alerts do not load automatically**
This is intentional. Open the replay dialog, choose a channel, and click **Load recent alerts**.

## Tests

```bash
npm test
```

The tests cover parsing, Gateway identify/resume/heartbeat behavior, fatal and invalid-session handling, REST and webhook queues and rate limits, per-account locking, encrypted migration and fallback storage, token-free renderer IPC, replay loading behavior, redaction, and fatal relay cleanup.
