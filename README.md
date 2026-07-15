# discord-restock-relay

Reads restock alerts from a set of Discord channels and forwards them to a webhook in your own server. Runs entirely on your machine. **Your token never leaves your computer.**

## How it works

```
[Your Discord account]                  [Your friends' server]
  gateway.js ──listen──►  7 channels       webhook.js ──POST──►  #restock-alerts
      │                   (read-only)              │
      ▼                                            ▼
  parse.js → dedup.js → webhook.js           clean embed per alert
```

The reader connects to the Discord **gateway** over WebSocket, listens for new messages in the channels you list, pulls the product link + price + stock out of each alert embed, skips duplicates and out-of-stock posts, and forwards the rest to a **webhook** in your friends' server.

It can only read. There is no code to send messages *as your account* — by construction.

## ⚠️ Read this first

Automating a user account (a "selfbot") is against Discord's Terms of Service and can get the account banned. This tool is designed to minimize that risk:

- **Read-only** — it never sends messages as you, only listens.
- **One connection, no spam** — single gateway socket, normal heartbeat, no API hammering.
- **Your token stays local** — it's read from `config.json` on your machine and never transmitted anywhere except Discord's own gateway.

You accept the risk by running it.

## Setup (Windows)

### Desktop app (recommended)

The project now includes a Windows desktop control panel. After dependencies are installed, launch it during development with:

```bash
npm run desktop
```

To build normal double-clickable Windows apps:

```bash
npm run dist:win
```

The finished files are placed in `dist/`:

- `Restock Relay Setup ... .exe` installs the app and creates Desktop/Start Menu shortcuts.
- `Restock Relay ... .exe` is the portable version and can be opened directly without installation.

The desktop app stores its private settings in your Windows application-data folder rather than inside the project directory.

### Command-line setup

### 1. Install Node.js
Download the LTS installer from <https://nodejs.org> and install it (just click Next through the defaults). Verify it works:
```bash
node --version
```

### 2. Get the code and install dependencies
Put this folder somewhere permanent (e.g. `C:\Users\you\restock-relay`), then in that folder:
```bash
npm install
```

### 3. Create your webhook (in your friends' server)
1. In your friends' server, make a channel (e.g. `#restock-alerts`).
2. **Channel Settings → Integrations → Webhooks → New Webhook**.
3. Name it whatever, **Copy Webhook URL**.

### 4. Get your Discord user token
> Never share this. Anyone with it can log in as you.

1. Open Discord in your browser (Chrome/Edge), press **F12** to open DevTools.
2. Go to the **Network** tab.
3. Click any channel / send any message to generate network traffic.
4. Find any request to `discord.com` (filter by `discord`).
5. Look at **Request Headers → authorization**. That long string is your token.

### 5. Fill in `config.json`
Copy the example file:
```bash
cp config.example.json config.json
```
Then open `config.json` and set:
- `token` → your user token (from step 4)
- `webhookUrl` → your webhook URL (from step 3)
- `channels` → already filled with the 7 channel IDs. Edit labels if you want.

### 6. Run it
```bash
npm start
```
You should see:
```
[relay] watching 7 channel(s)
[gateway] opening socket...
[gateway] READY — session ...
[relay] connected — listening for restock alerts
```

Leave the window open. When a restock drops in any of the 7 channels, it'll appear in your friends' server within ~1 second.

## Keeping it running

- **Don't let your PC sleep** during drops. Use a "Keep Awake" browser extension or change power settings so the screen lock doesn't kill Node.
- If it crashes or loses connection, it **auto-reconnects** with backoff. You don't need to babysit it.
- To stop it: press **Ctrl+C**. It'll flush the dedup list cleanly so it doesn't re-send old alerts next time.

## Config reference (`config.json`)

| Key | What it does |
|---|---|
| `token` | Your Discord user token. **Secret.** |
| `webhookUrl` | Where alerts get posted. |
| `channels` | Map of channel ID → friendly label (shown in the alert). |
| `inStockOnly` | `true` = skip "out of stock" / "sold out" alerts. |
| `dedupSeconds` | Don't re-relay the same URL within this window (default 3600 = 1 hour). |
| `brand` | Editable destination sender name. A fixed attribution suffix is appended in the webhook output. |

## Troubleshooting

**`ERROR: config.json is missing a real value for "token"`**
You didn't fill in `config.json`. Re-read step 5.

**`gateway closed: code=4004`**
Wrong token. Re-grab it from DevTools — tokens expire.

**`gateway closed: code=4014`**
Shouldn't happen (we only request message intents, which user accounts have by default). If it does, Discord changed something — tell me.

**It connects but no alerts come through**
Make sure the channel IDs in `config.json` are right (Dev Mode → right-click channel → Copy ID). And remember: it only relays *new* messages from the moment it starts — it won't backfill history.

**Webhook posts fail with 429**
Rate limited. Discord allows ~30 webhook messages per minute. The dedup filter keeps this well under that for normal restock volume.

## Files

| File | Purpose |
|---|---|
| `src/gateway.js` | WebSocket gateway client (connect, identify, resume, heartbeat). |
| `src/parse.js` | Extracts link/price/stock from a message embed. |
| `src/dedup.js` | Time-windowed "already seen this link?" store, persisted to `data/seen.json`. |
| `src/webhook.js` | POSTs a clean embed to your webhook. |
| `src/index.js` | Wires it all together. |
| `config.json` | Your secrets + settings (gitignored). |
| `data/seen.json` | Dedup state (auto-generated, gitignored). |
