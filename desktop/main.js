import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell, session } from "electron";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  channelSourceLabel,
  resolveChannelDestinations,
  startRelay,
  validateConfig,
} from "../src/relay.js";
import { parseMessage } from "../src/parse.js";
import { postSourceMessage } from "../src/webhook.js";
import { createDesktopConfigStore } from "../src/desktop-config.js";
import { createDiagnosticsRecorder } from "../src/diagnostics.js";
import { RecentMessageCache } from "../src/recent-message-cache.js";
import { redact, safeError } from "../src/redact.js";
import {
  verifyToken,
  listGuilds,
  listWebhookGuilds,
  listChannels,
  createWebhook,
  deleteWebhook,
  listGuildWebhooks,
  listWebhooks,
  listRecentMessages,
} from "../src/discord-api.js";

const here = dirname(fileURLToPath(import.meta.url));
const LOGIN_PARTITION = "discord-login";
const HISTORY_LIMIT = 25;
const BUILD_ID = "webhook-relay-v2-diagnostics";
const recentMessages = new RecentMessageCache({ maxEntries: 100, maxAgeMs: 5 * 60_000 });
const diagnostics = createDiagnosticsRecorder({
  name: "Restock Relay",
  version: app.getVersion(),
  buildId: BUILD_ID,
  platform: process.platform,
  arch: process.arch,
  packaged: app.isPackaged,
});

let windowRef = null;
let loginWindow = null;
let runningRelay = null;
let quitting = false;
let configStore = null;
let configLoaded = false;

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) app.quit();

function configPath() {
  return join(app.getPath("userData"), "config.json");
}

async function ensureConfigStore() {
  if (!configStore) {
    configStore = createDesktopConfigStore({ filePath: configPath(), safeStorage });
  }
  if (!configLoaded) {
    await configStore.load();
    configLoaded = true;
  }
  return configStore;
}

function send(channel, payload) {
  if (windowRef && !windowRef.isDestroyed()) windowRef.webContents.send(channel, payload);
}

function logger() {
  const emit = (level) => (...parts) => {
    const text = redact(parts.map((part) => part instanceof Error ? part.message : String(part)).join(" "));
    const entry = { level, text, timestamp: new Date().toISOString() };
    diagnostics.addLog(entry);
    send("relay:log", entry);
    const method = level === "warn" ? "warn" : level === "error" ? "error" : "log";
    console[method](text);
  };
  return { log: emit("info"), warn: emit("warn"), error: emit("error") };
}

function safeFailure(error, fallback = "Operation failed.") {
  const safe = safeError(error, fallback);
  return { ok: false, reason: safe.message, ...safe };
}

function currentToken() {
  return configStore?.getFullConfig().token || "";
}

function minimalReplayMessage(message) {
  const copyMessage = (value, depth = 0) => {
    if (!value || typeof value !== "object" || depth > 1) return null;
    return {
      id: value.id,
      channel_id: value.channel_id,
      content: typeof value.content === "string" ? value.content : "",
      timestamp: value.timestamp || null,
      author: value.author ? {
        id: value.author.id,
        username: value.author.username,
        global_name: value.author.global_name,
        avatar: value.author.avatar,
      } : null,
      embeds: Array.isArray(value.embeds) ? value.embeds : [],
      components: Array.isArray(value.components) ? value.components : [],
      attachments: Array.isArray(value.attachments)
        ? value.attachments.map((attachment) => ({ url: attachment?.url })).filter((attachment) => attachment.url)
        : [],
      referenced_message: depth === 0 ? copyMessage(value.referenced_message, depth + 1) : null,
      message_snapshots: depth === 0 && Array.isArray(value.message_snapshots)
        ? value.message_snapshots.slice(0, 3).map((item) => ({ message: copyMessage(item?.message, depth + 1) })).filter((item) => item.message)
        : [],
    };
  };
  return copyMessage(message);
}

async function stopRelay() {
  if (!runningRelay) return;
  const relay = runningRelay;
  runningRelay = null;
  await relay.stop();
  send("relay:status", {
    running: false,
    gateway: { state: "stopped", reconnectAttempt: 0, nextRetryMs: null, reason: null },
  });
}

function attachRelayLifecycle(relay) {
  relay.on("status", (gateway) => {
    const running = gateway.state !== "stopped" && gateway.state !== "fatal";
    send("relay:status", { running, gateway });
  });
  relay.on("stopped", ({ fatal, reason }) => {
    if (runningRelay === relay) runningRelay = null;
    send("relay:status", {
      running: false,
      gateway: {
        state: fatal ? "fatal" : "stopped",
        reconnectAttempt: 0,
        nextRetryMs: null,
        reason: reason ? redact(reason) : null,
      },
    });
  });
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
      devTools: !app.isPackaged,
    },
  });

  windowRef.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  windowRef.loadFile(join(here, "renderer", "index.html"));
  windowRef.on("close", (event) => {
    if (!quitting && runningRelay) {
      event.preventDefault();
      windowRef.hide();
    }
  });
  windowRef.on("closed", () => {
    windowRef = null;
  });
}

function isAllowedDiscordNavigation(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return url.protocol === "https:" && (url.hostname === "discord.com" || url.hostname.endsWith(".discord.com"));
  } catch {
    return false;
  }
}

function openDiscordLogin() {
  return new Promise((resolve) => {
    if (loginWindow) {
      loginWindow.focus();
      resolve({ cancelled: true });
      return;
    }

    const ses = session.fromPartition(LOGIN_PARTITION);
    let finished = false;
    let capturePending = false;
    const filter = { urls: ["https://discord.com/api/*", "https://canary.discord.com/api/*", "https://ptb.discord.com/api/*"] };

    const cleanup = () => {
      try { ses.webRequest.onBeforeSendHeaders(filter, null); } catch { /* ignored */ }
      ses.setPermissionRequestHandler(null);
      ses.setPermissionCheckHandler(null);
    };

    const finish = (result) => {
      if (finished) return;
      finished = true;
      cleanup();
      const current = loginWindow;
      loginWindow = null;
      if (current && !current.isDestroyed()) current.close();
      resolve(result);
    };

    ses.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
    ses.webRequest.onBeforeSendHeaders(filter, (details, callback) => {
      callback({ requestHeaders: details.requestHeaders });
      const authorization = details.requestHeaders.Authorization || details.requestHeaders.authorization;
      if (!authorization || authorization.length <= 20 || finished || capturePending) return;
      capturePending = true;
      void (async () => {
        const result = await verifyToken(authorization);
        if (finished) return;
        if (!result.valid) {
          finish({ ok: false, reason: result.reason });
          return;
        }
        const identity = {
          username: result.user.globalName || result.user.username || "account",
          userId: result.user.id,
        };
        const store = await ensureConfigStore();
        if (finished) return;
        const stored = await store.setToken(authorization, identity);
        finish({ ok: true, ...identity, ...stored });
      })().catch((error) => finish(safeFailure(error, "Discord login failed.")));
    });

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
        devTools: !app.isPackaged,
      },
    });

    loginWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    loginWindow.webContents.on("will-navigate", (event, url) => {
      if (!isAllowedDiscordNavigation(url)) event.preventDefault();
    });
    loginWindow.webContents.on("will-redirect", (event, url) => {
      if (!isAllowedDiscordNavigation(url)) event.preventDefault();
    });
    loginWindow.loadURL("https://discord.com/login");
    loginWindow.on("closed", () => {
      loginWindow = null;
      finish({ cancelled: true });
    });
  });
}

ipcMain.handle("config:load", async () => {
  const store = await ensureConfigStore();
  return {
    ...store.getPublicConfig(),
    path: configPath(),
    appVersion: app.getVersion(),
    buildId: BUILD_ID,
  };
});

ipcMain.handle("diagnostics:export", async () => {
  try {
    const store = await ensureConfigStore();
    const publicConfig = store.getPublicConfig();
    const channels = Object.entries(publicConfig.config?.channels || {}).map(([id, value]) => ({
      channelIdSuffix: String(id).slice(-4),
      sourceLabel: channelSourceLabel(value, id),
      destinationNames: value && typeof value === "object" && Array.isArray(value.destinations)
        ? value.destinations.map(String)
        : [],
    }));
    const bundle = diagnostics.snapshot({
      relay: { running: Boolean(runningRelay) },
      configuration: {
        watchedChannelCount: channels.length,
        channels,
        destinationNames: publicConfig.destinationNames || [],
        inStockOnly: publicConfig.config?.inStockOnly !== false,
        dedupSeconds: publicConfig.config?.dedupSeconds ?? 3600,
      },
    });
    const defaultName = `Restock Relay diagnostics v${app.getVersion()} ${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    const selection = await dialog.showSaveDialog(windowRef, {
      title: "Export Restock Relay diagnostics",
      defaultPath: join(app.getPath("desktop"), defaultName),
      filters: [{ name: "JSON diagnostics", extensions: ["json"] }],
    });
    if (selection.canceled || !selection.filePath) return { ok: true, cancelled: true };
    await writeFile(selection.filePath, JSON.stringify(bundle, null, 2), "utf8");
    return { ok: true, path: selection.filePath };
  } catch (error) {
    return safeFailure(error, "Could not export diagnostics.");
  }
});

ipcMain.handle("config:save", async (_event, input) => {
  try {
    const store = await ensureConfigStore();
    const candidate = {
      ...store.getFullConfig(),
      ...input,
      token: String(input?.token || "").trim() || store.getFullConfig().token,
    };
    const { config, errors } = validateConfig(candidate);
    if (errors.length) return { ok: false, reason: errors.join("\n") };
    const result = await store.saveSettings({
      channels: config.channels,
      inStockOnly: config.inStockOnly,
      dedupSeconds: config.dedupSeconds,
      brand: config.brand,
      ...(String(input?.token || "").trim() ? { token: String(input.token).trim() } : {}),
    });
    return { ok: true, ...result, path: configPath() };
  } catch (error) {
    return safeFailure(error, "Could not save settings.");
  }
});

ipcMain.handle("config:open-folder", async () => shell.openPath(dirname(configPath())));
ipcMain.handle("relay:status", async () => ({ running: Boolean(runningRelay) }));
ipcMain.handle("relay:stop", async () => {
  await stopRelay();
  return { running: false };
});

ipcMain.handle("auth:login", async () => {
  const result = await openDiscordLogin();
  if (result.cancelled) return { ok: false, reason: "Login window closed." };
  return result;
});

ipcMain.handle("auth:verify", async (_event, enteredToken) => {
  try {
    const store = await ensureConfigStore();
    const token = String(enteredToken || "").trim() || store.getFullConfig().token;
    const result = await verifyToken(token);
    if (!result.valid) return { ok: false, reason: result.reason };
    const identity = {
      username: result.user.globalName || result.user.username || "account",
      userId: result.user.id,
    };
    const stored = await store.setToken(token, identity);
    return { ok: true, ...identity, ...stored };
  } catch (error) {
    return safeFailure(error, "Token verification failed.");
  }
});

ipcMain.handle("auth:forget", async () => {
  try {
    await stopRelay();
    recentMessages.clear();
    if (loginWindow && !loginWindow.isDestroyed()) loginWindow.close();
    const store = await ensureConfigStore();
    await store.forgetAccount();
    const loginSession = session.fromPartition(LOGIN_PARTITION);
    await loginSession.clearStorageData();
    await loginSession.clearCache();
    return { ok: true, ...store.getPublicConfig() };
  } catch (error) {
    return safeFailure(error, "Could not forget the Discord account.");
  }
});

async function withToken(action) {
  await ensureConfigStore();
  const token = currentToken();
  if (!token) throw new Error("Log in to Discord or verify a token first.");
  return action(token);
}

ipcMain.handle("webhook:list-guilds", async () => {
  try { return { ok: true, guilds: await withToken((token) => listGuilds(token)) }; }
  catch (error) { return safeFailure(error, "Could not load Discord servers."); }
});

ipcMain.handle("webhook:list-eligible-guilds", async () => {
  try { return { ok: true, guilds: await withToken((token) => listWebhookGuilds(token)) }; }
  catch (error) { return safeFailure(error, "Could not load eligible Discord servers."); }
});

ipcMain.handle("webhook:list-channels", async (_event, guildId) => {
  try { return { ok: true, channels: await withToken((token) => listChannels(token, guildId)) }; }
  catch (error) { return safeFailure(error, "Could not load Discord channels."); }
});

ipcMain.handle("webhook:create", async (_event, channelId, name, destinationName) => {
  try {
    const webhook = await withToken((token) => createWebhook(token, channelId, name || "Restock Relay"));
    const store = await ensureConfigStore();
    const stored = await store.setDestination(destinationName || webhook.name || "destination", webhook.url);
    return { ok: true, webhook: { id: webhook.id, name: webhook.name }, ...stored };
  } catch (error) {
    if (error?.status === 403) return { ok: false, reason: "You need 'Manage Webhooks' permission in that server." };
    return safeFailure(error, "Could not create the webhook.");
  }
});

ipcMain.handle("destination:set", async (_event, name, url) => {
  try {
    const store = await ensureConfigStore();
    const candidate = { ...store.getFullConfig(), destinations: { ...store.getFullConfig().destinations, [String(name || "").trim()]: String(url || "").trim() } };
    const { errors } = validateConfig(candidate);
    const destinationError = errors.find((error) => error.startsWith("Destination"));
    if (destinationError) return { ok: false, reason: destinationError };
    return { ok: true, ...(await store.setDestination(name, url)) };
  } catch (error) {
    return safeFailure(error, "Could not save destination webhook.");
  }
});

ipcMain.handle("destination:remove", async (_event, name) => {
  try {
    const store = await ensureConfigStore();
    const next = await store.removeDestination(name);
    return { ok: true, ...next };
  } catch (error) {
    return safeFailure(error, "Could not remove destination webhook.");
  }
});

ipcMain.handle("webhook:list-existing", async (_event, channelId) => {
  try {
    const webhooks = await withToken((token) => listWebhooks(token, channelId));
    return { ok: true, webhooks: webhooks.map(({ id, name }) => ({ id, name })) };
  } catch (error) {
    return safeFailure(error, "Could not list webhooks.");
  }
});

ipcMain.handle("webhook:list-all", async () => {
  try {
    const result = await withToken(async (token) => {
      const guilds = await listWebhookGuilds(token);
      const webhooks = [];
      const warnings = [];
      for (const guild of guilds) {
        let guildWebhooks;
        try {
          guildWebhooks = await listGuildWebhooks(token, guild.id);
        } catch (error) {
          warnings.push(`Could not list webhooks in ${guild.name}.`);
          continue;
        }

        let channelNames = new Map();
        try {
          const channels = await listChannels(token, guild.id);
          channelNames = new Map(channels.map((channel) => [channel.id, channel.name]));
        } catch {
          // Channel IDs still make the webhook manageable when names cannot be loaded.
        }

        for (const webhook of guildWebhooks) {
          webhooks.push({
            ...webhook,
            guildName: guild.name,
            channelName: channelNames.get(webhook.channelId) || null,
          });
        }
      }
      webhooks.sort((a, b) => `${a.guildName}\n${a.channelName || ""}\n${a.name}`.localeCompare(`${b.guildName}\n${b.channelName || ""}\n${b.name}`));
      return { guilds, webhooks, warnings };
    });
    return { ok: true, ...result };
  } catch (error) {
    return safeFailure(error, "Could not list available webhooks.");
  }
});

ipcMain.handle("webhook:delete", async (_event, webhookId) => {
  try {
    const id = String(webhookId || "").trim();
    if (!/^\d{10,25}$/.test(id)) return { ok: false, reason: "Invalid webhook ID." };
    await withToken((token) => deleteWebhook(token, id));
    const store = await ensureConfigStore();
    const stored = await store.removeDestinationsByWebhookId(id);
    return { ok: true, ...stored };
  } catch (error) {
    if (error?.status === 403) return { ok: false, reason: "Discord denied deletion. Manage Webhooks permission may have been removed." };
    if (error?.status === 404) return { ok: false, reason: "That webhook no longer exists." };
    return safeFailure(error, "Could not delete the webhook.");
  }
});

ipcMain.handle("test:list-messages", async (_event, channelId, limit = HISTORY_LIMIT) => {
  if (!channelId) return { ok: false, reason: "Choose a channel first." };
  try {
    const safeLimit = Math.max(1, Math.min(HISTORY_LIMIT, Number(limit) || HISTORY_LIMIT));
    return await recentMessages.runOnce(channelId, async () => {
      const cacheGeneration = recentMessages.snapshot();
      const messages = await withToken((token) => listRecentMessages(token, channelId, safeLimit));
      if (!recentMessages.isCurrent(cacheGeneration)) {
        return { ok: false, reason: "Recent-message loading was cancelled because the replay window was closed." };
      }
      const parsed = [];
      for (const message of messages) {
        const minimal = minimalReplayMessage(message);
        const alert = parseMessage(minimal);
        if (!alert) continue;
        recentMessages.set(`${channelId}:${message.id}`, minimal);
        parsed.push({
          id: message.id,
          title: alert.title,
          url: alert.url,
          outOfStock: alert.outOfStock,
          timestamp: message.timestamp || null,
          author: message.author?.global_name || message.author?.username || "Unknown",
        });
      }
      return { ok: true, messages: parsed };
    });
  } catch (error) {
    return safeFailure(error, "Could not load recent messages.");
  }
});

ipcMain.handle("test:clear-cache", async () => {
  recentMessages.clear();
  return { ok: true };
});

ipcMain.handle("test:replay-message", async (_event, settings, channelId, messageId) => {
  try {
    const store = await ensureConfigStore();
    const candidate = { ...store.getFullConfig(), ...settings };
    const { config, errors } = validateConfig(candidate);
    if (errors.length) return { ok: false, reason: errors.join("\n") };
    if (!channelId || !messageId) return { ok: false, reason: "Choose a channel and message first." };

    const message = recentMessages.get(`${channelId}:${messageId}`);
    if (!message) return { ok: false, reason: "That message is no longer cached. Load recent alerts again and retry." };
    const alert = parseMessage(message);
    if (!alert) return { ok: false, reason: "That message does not contain a relayable link or embed." };

    const source = channelSourceLabel(config.channels[channelId], channelId);
    const destinations = resolveChannelDestinations(config, channelId);
    for (const [, webhookUrl] of destinations) {
      await postSourceMessage(webhookUrl, message, {
        source,
        brand: config.brand || "Restock Relay",
        test: true,
      });
    }
    logger().log(`[test] replayed previous alert from ${source}: ${alert.title}`);
    return { ok: true, alert: { title: alert.title, url: alert.url } };
  } catch (error) {
    return safeFailure(error, "The test alert could not be sent.");
  }
});

ipcMain.handle("relay:start", async (_event, settings) => {
  if (runningRelay) return { running: true };
  try {
    const store = await ensureConfigStore();
    const existing = store.getFullConfig();
    const candidate = {
      ...existing,
      ...(settings || {}),
      token: String(settings?.token || "").trim() || existing.token,
    };
    const { config, errors } = validateConfig(candidate);
    if (errors.length) return { running: false, error: errors.join("\n") };

    const check = await verifyToken(config.token);
    if (!check.valid) return { running: false, error: `Token check failed: ${check.reason}` };

    await store.saveSettings(settings || {});
    const identity = {
      username: check.user.globalName || check.user.username || "account",
      userId: check.user.id,
    };
    const saved = await store.setToken(config.token, identity);

    const relay = await startRelay(config, logger(), {
      onDiagnostic: (event) => diagnostics.addEvent(event),
    });
    runningRelay = relay;
    attachRelayLifecycle(relay);
    send("relay:status", {
      running: true,
      gateway: { state: "connecting", reconnectAttempt: 0, nextRetryMs: null, reason: null },
    });
    return {
      running: true,
      warning: saved.warning || null,
      tokenSaved: saved.tokenSaved,
      webhookSaved: saved.webhookSaved,
      webhookAvailable: saved.webhookAvailable,
      webhookSessionOnly: saved.webhookSessionOnly,
      destinationNames: saved.destinationNames,
      tokenAvailable: saved.tokenAvailable,
      tokenSessionOnly: saved.tokenSessionOnly,
      account: saved.account,
    };
  } catch (error) {
    return { running: false, error: safeError(error, "Could not start relay.").message };
  }
});

let crashing = false;
async function crashExit(label, error) {
  if (crashing) return;
  crashing = true;
  logger().error(`[fatal] ${label}: ${redact(error?.message || error)}`);
  recentMessages.clear();
  await stopRelay().catch(() => undefined);
  app.exit(1);
}
process.on("uncaughtException", (error) => { void crashExit("uncaught exception", error); });
process.on("unhandledRejection", (reason) => { void crashExit("unhandled rejection", reason); });

if (hasSingleInstanceLock) {
  app.on("second-instance", () => {
    if (!windowRef) return;
    if (windowRef.isMinimized()) windowRef.restore();
    windowRef.show();
    windowRef.focus();
  });

  app.whenReady().then(async () => {
    await ensureConfigStore();
    const publicConfig = configStore.getPublicConfig();
    if (publicConfig.tokenSaved) {
      const result = await verifyToken(configStore.getFullConfig().token);
      if (result.valid) {
        const identity = {
          username: result.user.globalName || result.user.username || "account",
          userId: result.user.id,
        };
        await configStore.setToken(configStore.getFullConfig().token, identity);
      } else if (configStore.getFullConfig().token) {
        await configStore.setToken(configStore.getFullConfig().token, null);
      }
    }
    createWindow();
    logger().log(`[desktop] Restock Relay v${app.getVersion()} (${BUILD_ID})`);

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
      else windowRef?.show();
    });
  }).catch((error) => {
    logger().error(`[desktop] startup failed: ${redact(error?.message || error)}`);
    app.quit();
  });
}

app.on("before-quit", async (event) => {
  if (quitting) return;
  quitting = true;
  event.preventDefault();
  recentMessages.clear();
  if (loginWindow && !loginWindow.isDestroyed()) loginWindow.destroy();
  await stopRelay().catch((error) => logger().error(`[relay] shutdown failed: ${redact(error?.message || error)}`));
  app.exit(0);
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin" && !runningRelay) app.quit();
});
