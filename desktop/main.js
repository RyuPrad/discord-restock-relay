import { app, BrowserWindow, ipcMain, shell, session } from "electron";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startRelay, validateConfig } from "../src/relay.js";
import { parseMessage } from "../src/parse.js";
import { postSourceMessage } from "../src/webhook.js";
import {
  verifyToken,
  listGuilds,
  listWebhookGuilds,
  listChannels,
  createWebhook,
  listWebhooks,
  listRecentMessages,
} from "../src/discord-api.js";

const here = dirname(fileURLToPath(import.meta.url));
let windowRef = null;
let runningRelay = null;
let quitting = false;

function configPath() {
  return join(app.getPath("userData"), "config.json");
}

function defaultConfig() {
  return {
    token: "",
    webhookUrl: "",
    channels: {},
    inStockOnly: true,
    dedupSeconds: 3600,
    brand: "Restock Relay",
  };
}

async function readConfig() {
  const path = configPath();
  if (!existsSync(path)) return defaultConfig();
  try {
    return { ...defaultConfig(), ...JSON.parse(await readFile(path, "utf8")) };
  } catch (err) {
    throw new Error(`Could not read settings: ${err.message}`);
  }
}

async function saveConfig(config) {
  const { config: clean, errors } = validateConfig(config);
  if (errors.length) throw new Error(errors.join("\n"));
  await mkdir(dirname(configPath()), { recursive: true });
  await writeFile(configPath(), JSON.stringify(clean, null, 2), "utf8");
  return clean;
}

function send(channel, payload) {
  if (windowRef && !windowRef.isDestroyed()) windowRef.webContents.send(channel, payload);
}

function logger() {
  const emit = (level) => (...parts) => {
    const text = parts.map((part) => part instanceof Error ? part.message : String(part)).join(" ");
    send("relay:log", { level, text, timestamp: new Date().toISOString() });
    console[level === "warn" ? "warn" : level === "error" ? "error" : "log"](text);
  };
  return { log: emit("info"), warn: emit("warn"), error: emit("error") };
}

async function stopRelay() {
  if (!runningRelay) return;
  const relay = runningRelay;
  runningRelay = null;
  await relay.stop();
  send("relay:status", { running: false });
}

function createWindow() {
  windowRef = new BrowserWindow({
    width: 940,
    height: 760,
    minWidth: 760,
    minHeight: 620,
    title: "Restock Relay",
    backgroundColor: "#111827",
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(here, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  windowRef.loadFile(join(here, "renderer", "index.html"));
  windowRef.on("close", (event) => {
    if (!quitting && runningRelay) {
      event.preventDefault();
      windowRef.hide();
    }
  });
}

ipcMain.handle("config:load", async () => ({ config: await readConfig(), path: configPath() }));
ipcMain.handle("config:save", async (_event, config) => ({ config: await saveConfig(config), path: configPath() }));
ipcMain.handle("config:open-folder", async () => shell.openPath(dirname(configPath())));
ipcMain.handle("relay:status", async () => ({ running: Boolean(runningRelay) }));
ipcMain.handle("relay:stop", async () => {
  await stopRelay();
  return { running: false };
});

// ── Discord login window ───────────────────────────────────────────
// Opens a real discord.com/login page inside our app, watches the window's
// own outgoing requests for an Authorization header, and returns the token
// + resolved account identity to the renderer. No foreign-app decryption.
let loginWindow = null;

function openDiscordLogin() {
  return new Promise((resolve) => {
    if (loginWindow) {
      loginWindow.focus();
      resolve({ cancelled: true });
      return;
    }

    const ses = session.fromPartition("discord-login");

    // Capture the Authorization header the moment Discord's web client makes
    // its first authenticated API call after login.
    let resolved = false;
    const finish = (result) => {
      if (resolved) return;
      resolved = true;
      ses.webRequest.onBeforeSendHeaders(null);
      if (loginWindow && !loginWindow.isDestroyed()) loginWindow.close();
      resolve(result);
    };

    ses.webRequest.onBeforeSendHeaders(
      { urls: ["https://discord.com/api/*", "https://canary.discord.com/api/*"] },
      async (details, callback) => {
        const auth = details.requestHeaders["Authorization"];
        if (auth && auth.length > 20 && !resolved) {
          const result = await verifyToken(auth);
          finish({ ...result, token: auth });
        }
        callback({ requestHeaders: details.requestHeaders });
      },
    );

    loginWindow = new BrowserWindow({
      width: 480,
      height: 720,
      parent: windowRef || undefined,
      modal: Boolean(windowRef),
      title: "Log in to Discord",
      backgroundColor: "#313338",
      autoHideMenuBar: true,
      webPreferences: {
        session: ses,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    loginWindow.loadURL("https://discord.com/login");

    loginWindow.on("closed", () => {
      loginWindow = null;
      finish({ cancelled: true });
    });
  });
}

ipcMain.handle("auth:login", async () => {
  const result = await openDiscordLogin();
  if (result.cancelled) return { ok: false, reason: "Login window closed." };
  if (!result.valid) return { ok: false, reason: result.reason };
  const user = result.user;
  const name = user.globalName || user.username || "account";
  return {
    ok: true,
    token: result.token,
    username: name,
    userId: user.id,
  };
});

ipcMain.handle("auth:verify", async (_event, token) => {
  const result = await verifyToken(token);
  if (!result.valid) return { ok: false, reason: result.reason };
  const user = result.user;
  return {
    ok: true,
    username: user.globalName || user.username || "account",
    userId: user.id,
  };
});

// ── Webhook setup helpers ──────────────────────────────────────────
// Lets the desktop UI browse servers/channels and create a webhook using the
// token already captured via login. Requires "Manage Webhooks" permission in
// the destination server.
ipcMain.handle("webhook:list-guilds", async (_event, token) => {
  try {
    const guilds = await listGuilds(token);
    return { ok: true, guilds };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
});

ipcMain.handle("webhook:list-eligible-guilds", async (_event, token) => {
  try {
    const guilds = await listWebhookGuilds(token);
    return { ok: true, guilds };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
});

ipcMain.handle("webhook:list-channels", async (_event, token, guildId) => {
  try {
    const channels = await listChannels(token, guildId);
    return { ok: true, channels };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
});

ipcMain.handle("webhook:create", async (_event, token, channelId, name) => {
  try {
    const webhook = await createWebhook(token, channelId, name || "Restock Relay");
    return { ok: true, webhook };
  } catch (err) {
    // 403 = missing "Manage Webhooks" permission in that server
    return { ok: false, reason: err.status === 403 ? "You need 'Manage Webhooks' permission in that server." : err.message };
  }
});

ipcMain.handle("webhook:list-existing", async (_event, token, channelId) => {
  try {
    const webhooks = await listWebhooks(token, channelId);
    return { ok: true, webhooks };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
});

// ── Relay test helpers ─────────────────────────────────────────────
// Reads recent source-channel messages and lets the user replay one through
// the configured webhook. This bypasses deduplication and never posts as the
// Discord user account.
const recentTestMessages = new Map();

ipcMain.handle("test:list-messages", async (_event, token, channelId, limit = 25) => {
  if (!token || !channelId) return { ok: false, reason: "Token and channel are required." };
  try {
    const messages = await listRecentMessages(token, channelId, limit);
    for (const message of messages) {
      recentTestMessages.set(`${channelId}:${message.id}`, message);
    }
    const parsed = messages.map((message) => {
      const alert = parseMessage(message);
      if (!alert) return null;
      return {
        id: message.id,
        title: alert.title,
        url: alert.url,
        outOfStock: alert.outOfStock,
        timestamp: message.timestamp || null,
        author: message.author?.global_name || message.author?.username || "Unknown",
      };
    }).filter(Boolean);
    return { ok: true, messages: parsed };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
});

ipcMain.handle("test:replay-message", async (_event, config, channelId, messageId) => {
  try {
    const { config: clean, errors } = validateConfig(config);
    if (errors.length) return { ok: false, reason: errors.join("\n") };
    if (!channelId || !messageId) return { ok: false, reason: "Choose a channel and message first." };

    const message = recentTestMessages.get(`${channelId}:${messageId}`);
    if (!message) {
      return { ok: false, reason: "That message is no longer cached. Load recent alerts again and retry." };
    }
    const alert = parseMessage(message);
    if (!alert) return { ok: false, reason: "That message does not contain a relayable link or embed." };

    const source = clean.channels[channelId] || `Channel ${channelId.slice(-4)}`;
    await postSourceMessage(clean.webhookUrl, message, {
      source,
      brand: clean.brand || "Restock Relay",
      test: true,
    });

    logger().log(`[test] replayed previous alert from ${source}: ${alert.title}`);
    return { ok: true, alert: { title: alert.title, url: alert.url } };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
});

// Verify the token via REST before opening the gateway, so the UI gets
// immediate, specific feedback instead of a 4004 from the gateway.
ipcMain.handle("relay:start", async (_event, config) => {
  if (runningRelay) return { running: true };

  const saved = await saveConfig(config);
  const check = await verifyToken(saved.token);
  if (!check.valid) {
    return { running: false, error: `Token check failed: ${check.reason}` };
  }

  runningRelay = await startRelay(saved, logger());
  send("relay:status", { running: true });
  return { running: true };
});

app.whenReady().then(() => {
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else windowRef?.show();
  });
});

app.on("before-quit", async (event) => {
  if (quitting) return;
  quitting = true;
  if (runningRelay) {
    event.preventDefault();
    await stopRelay();
    app.quit();
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin" && !runningRelay) app.quit();
});
