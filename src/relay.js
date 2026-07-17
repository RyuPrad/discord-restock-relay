import { EventEmitter } from "node:events";
import { connectGateway } from "./gateway.js";
import { parseMessage } from "./parse.js";
import { initDedup, isDuplicate, flushNow } from "./dedup.js";
import { postSourceMessage } from "./webhook.js";
import { acquireAccountLock } from "./instance-lock.js";
import { createRedactingLogger, redact, registerSecrets } from "./redact.js";

export function cleanConfig(input = {}) {
  const clean = {};
  for (const [key, value] of Object.entries(input)) {
    if (!key.startsWith("//")) clean[key] = value;
  }
  return clean;
}

const DISCORD_WEBHOOK_URL = /^https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/[^\s/?#]+/i;

export function channelSourceLabel(value, channelId) {
  if (typeof value === "string") return value || `Channel ${channelId.slice(-4)}`;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return String(value.label || value.name || value.source || `Channel ${channelId.slice(-4)}`);
  }
  return `Channel ${channelId.slice(-4)}`;
}

function routeReferences(value, explicitRoute) {
  const raw = explicitRoute ?? (value && typeof value === "object" && !Array.isArray(value)
    ? value.destinations ?? value.destination ?? value.webhooks ?? value.webhook
    : null);
  if (raw == null || raw === "") return [];
  return (Array.isArray(raw) ? raw : [raw]).map((item) => String(item).trim()).filter(Boolean);
}

export function destinationWebhooks(config = {}) {
  const destinations = new Map();
  const add = (name, value) => {
    const url = typeof value === "string" ? value : value?.url;
    if (!url) return;
    const key = String(name || `destination-${destinations.size + 1}`).trim();
    if (![...destinations.values()].includes(String(url).trim())) {
      destinations.set(key, String(url).trim());
    }
  };

  if (config.webhookUrl) add("default", config.webhookUrl);
  if (Array.isArray(config.webhookUrls)) {
    config.webhookUrls.forEach((url, index) => add(`destination-${index + 1}`, url));
  } else if (config.webhookUrls && typeof config.webhookUrls === "object") {
    Object.entries(config.webhookUrls).forEach(([name, value]) => add(name, value));
  }
  if (config.destinations && typeof config.destinations === "object" && !Array.isArray(config.destinations)) {
    Object.entries(config.destinations).forEach(([name, value]) => add(name, value));
  }

  return destinations;
}

export function resolveChannelDestinations(cfg, channelId, channelValue = cfg.channels?.[channelId]) {
  const destinations = destinationWebhooks(cfg);
  const references = routeReferences(channelValue, cfg.routes?.[channelId]);
  if (!references.length) return [...destinations.entries()];

  const selected = new Map();
  for (const reference of references) {
    if (destinations.has(reference)) {
      selected.set(reference, destinations.get(reference));
    } else if (DISCORD_WEBHOOK_URL.test(reference)) {
      selected.set(`channel-${channelId}-${selected.size + 1}`, reference);
    }
  }
  return [...selected.entries()];
}

export function validateConfig(input) {
  const cfg = cleanConfig(input);
  const errors = [];
  const destinations = destinationWebhooks(cfg);

  if (!cfg.token || String(cfg.token).includes("PASTE_")) {
    errors.push("Discord token is required.");
  }
  if (!destinations.size) {
    errors.push("At least one destination webhook URL is required.");
  } else {
    for (const [name, url] of destinations) {
      if (url.includes("PASTE_") || !DISCORD_WEBHOOK_URL.test(url)) {
        errors.push(`Destination '${name}' must be a Discord webhook URL.`);
      }
    }
  }
  if (!cfg.channels || typeof cfg.channels !== "object" || Array.isArray(cfg.channels)) {
    errors.push("Channels must be an object mapping channel IDs to labels.");
  } else if (Object.keys(cfg.channels).length === 0) {
    errors.push("Add at least one channel ID.");
  } else {
    for (const [id, value] of Object.entries(cfg.channels)) {
      if (!/^\d{10,25}$/.test(id)) errors.push(`Invalid Discord channel ID: ${id}`);
      if (typeof value !== "string" && (!value || typeof value !== "object" || Array.isArray(value))) {
        errors.push(`Channel ${id} must be a label string or a routing object.`);
        continue;
      }
      for (const reference of routeReferences(value, cfg.routes?.[id])) {
        if (!destinations.has(reference) && !DISCORD_WEBHOOK_URL.test(reference)) {
          errors.push(`Channel ${id} references unknown destination '${reference}'.`);
        }
      }
    }
  }
  if (cfg.dedupSeconds != null && (!Number.isFinite(Number(cfg.dedupSeconds)) || Number(cfg.dedupSeconds) < 0)) {
    errors.push("Duplicate window must be zero or a positive number.");
  }

  return { config: cfg, errors };
}

export async function startRelay(input, logger = console, dependencies = {}) {
  const { config: cfg, errors } = validateConfig(input);
  if (errors.length) throw new Error(errors.join("\n"));

  const destinations = destinationWebhooks(cfg);
  const destinationUrls = [...destinations.values()];
  registerSecrets(cfg.token, ...destinationUrls);
  const safeLogger = createRedactingLogger(logger, [cfg.token, ...destinationUrls]);
  const acquireLock = dependencies.acquireAccountLock || acquireAccountLock;
  const initializeDedup = dependencies.initDedup || initDedup;
  const flushDedup = dependencies.flushNow || flushNow;
  const gatewayFactory = dependencies.connectGateway || connectGateway;
  const sendWebhook = dependencies.postSourceMessage || postSourceMessage;
  const onDiagnostic = typeof dependencies.onDiagnostic === "function" ? dependencies.onDiagnostic : () => {};
  const relayEvents = new EventEmitter();

  function diagnostic(type, fields = {}) {
    try {
      onDiagnostic({ timestamp: new Date().toISOString(), type, ...fields });
    } catch {
      // Diagnostics must never interrupt relay delivery.
    }
  }

  let lock = null;
  let gateway = null;
  let stopped = false;
  let stopping = null;
  let fatalReason = null;

  async function finalize(reason = "stopped", { shutdownGateway = true } = {}) {
    if (stopping) return stopping;
    stopping = (async () => {
      stopped = true;
      if (reason === "fatal") safeLogger.error(`[relay] fatal stop: ${fatalReason || "Gateway stopped."}`);
      else safeLogger.log("[relay] shutting down...");

      if (shutdownGateway && typeof gateway?.shutdown === "function") gateway.shutdown();
      await flushDedup();
      if (lock) {
        const currentLock = lock;
        lock = null;
        await currentLock.release();
      }

      const status = reason === "fatal"
        ? { state: "fatal", reconnectAttempt: 0, nextRetryMs: null, reason: fatalReason || "Gateway stopped." }
        : { state: "stopped", reconnectAttempt: 0, nextRetryMs: null, reason: null };
      relayEvents.emit("status", status);
      relayEvents.emit("stopped", { fatal: reason === "fatal", reason: status.reason });
      if (reason !== "fatal") safeLogger.log("[relay] stopped");
    })();
    return stopping;
  }

  try {
    lock = await acquireLock(cfg.token, dependencies.lockOptions);
    await initializeDedup(Number(cfg.dedupSeconds ?? 3600));

    const watchedIds = new Set(Object.keys(cfg.channels));
    safeLogger.log(`[relay] watching ${watchedIds.size} channel(s)`);
    diagnostic("relay-start", {
      watchedChannelCount: watchedIds.size,
      destinationCount: destinations.size,
      inStockOnly: cfg.inStockOnly !== false,
      dedupSeconds: Number(cfg.dedupSeconds ?? 3600),
    });
    gateway = gatewayFactory(
      { token: cfg.token },
      { logger: safeLogger, ...(dependencies.gatewayDependencies || {}) },
    );

    async function handleMessage(channelId, msg) {
      const channel = cfg.channels[channelId];
      const source = channelSourceLabel(channel, channelId);
      const author = msg.author?.global_name || msg.author?.username || "Unknown author";
      safeLogger.log(`[relay] received ← ${source} from ${author}`);

      const messageFacts = {
        sourceLabel: source,
        channelIdSuffix: String(channelId).slice(-4),
        sourceMessageWebhook: Boolean(msg.webhook_id),
        authorIsBot: Boolean(msg.author?.bot),
        contentLength: typeof msg.content === "string" ? msg.content.length : 0,
        embedCount: Array.isArray(msg.embeds) ? msg.embeds.length : 0,
        componentCount: Array.isArray(msg.components) ? msg.components.length : 0,
        attachmentCount: Array.isArray(msg.attachments) ? msg.attachments.length : 0,
      };
      diagnostic("message-received", messageFacts);

      const alert = parseMessage(msg);
      if (alert) {
        if (cfg.inStockOnly && alert.outOfStock) {
          safeLogger.log(`[relay] skip (OOS): ${alert.title}`);
          diagnostic("message-skipped", { ...messageFacts, reason: "out-of-stock", parsedAlert: true });
          return;
        }
        if (isDuplicate(alert.url)) {
          safeLogger.log(`[relay] skip (dup): ${alert.title}`);
          diagnostic("message-skipped", { ...messageFacts, reason: "duplicate", parsedAlert: true });
          return;
        }
        safeLogger.log(`[relay] forward → ${source}: ${alert.title} (${alert.url})`);
      } else {
        safeLogger.log(`[relay] forward → ${source}: plain message`);
      }

      const routedDestinations = resolveChannelDestinations(cfg, channelId, channel);
      diagnostic("message-forwarding", {
        ...messageFacts,
        parsedAlert: Boolean(alert),
        destinationNames: routedDestinations.map(([name]) => name),
      });
      for (const [destinationName, webhookUrl] of routedDestinations) {
        try {
          await sendWebhook(webhookUrl, msg, {
            source,
            brand: cfg.brand || "Restock Relay",
          });
          safeLogger.log(`[relay] delivered → ${destinationName}`);
          diagnostic("message-delivered", { ...messageFacts, destinationName });
        } catch (error) {
          safeLogger.error(`[relay] webhook '${destinationName}' failed: ${redact(error?.message || error)}`);
          diagnostic("message-delivery-failed", {
            ...messageFacts,
            destinationName,
            error: redact(error?.message || error),
          });
        }
      }
    }

    gateway.on("ready", () => safeLogger.log("[relay] connected — listening for restock alerts"));
    gateway.on("message", (msg) => {
      if (stopped || !watchedIds.has(msg.channel_id)) return;
      handleMessage(msg.channel_id, msg)
        .catch((error) => safeLogger.error(`[relay] handler error: ${redact(error?.message || error)}`));
    });
    gateway.on("drop", (reason) => safeLogger.warn(`[relay] gateway dropped: ${redact(reason)}`));
    gateway.on("error", (error) => safeLogger.error(`[relay] gateway error: ${redact(error?.message || error)}`));
    gateway.on("status", (status) => relayEvents.emit("status", status));
    gateway.on("fatal", (error) => {
      fatalReason = redact(error?.message || "Gateway stopped after a fatal condition.");
      relayEvents.emit("fatal", new Error(fatalReason));
      finalize("fatal", { shutdownGateway: false }).catch((finalizeError) => {
        safeLogger.error(`[relay] fatal cleanup failed: ${redact(finalizeError?.message || finalizeError)}`);
      });
    });

    return Object.assign(relayEvents, {
      async stop() {
        await finalize("stopped");
      },
      get stopped() {
        return stopped;
      },
    });
  } catch (error) {
    stopped = true;
    if (typeof gateway?.shutdown === "function") gateway.shutdown();
    await flushDedup().catch(() => undefined);
    if (lock) await lock.release().catch(() => undefined);
    throw new Error(redact(error?.message || error));
  }
}
