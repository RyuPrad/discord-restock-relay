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

export function validateConfig(input) {
  const cfg = cleanConfig(input);
  const errors = [];

  if (!cfg.token || String(cfg.token).includes("PASTE_")) {
    errors.push("Discord token is required.");
  }
  if (!cfg.webhookUrl || String(cfg.webhookUrl).includes("PASTE_")) {
    errors.push("Webhook URL is required.");
  } else if (!/^https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\//i.test(cfg.webhookUrl)) {
    errors.push("Webhook URL must be a Discord webhook URL.");
  }
  if (!cfg.channels || typeof cfg.channels !== "object" || Array.isArray(cfg.channels)) {
    errors.push("Channels must be an object mapping channel IDs to labels.");
  } else if (Object.keys(cfg.channels).length === 0) {
    errors.push("Add at least one channel ID.");
  } else {
    for (const id of Object.keys(cfg.channels)) {
      if (!/^\d{10,25}$/.test(id)) errors.push(`Invalid Discord channel ID: ${id}`);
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

  registerSecrets(cfg.token, cfg.webhookUrl);
  const safeLogger = createRedactingLogger(logger, [cfg.token, cfg.webhookUrl]);
  const acquireLock = dependencies.acquireAccountLock || acquireAccountLock;
  const initializeDedup = dependencies.initDedup || initDedup;
  const flushDedup = dependencies.flushNow || flushNow;
  const gatewayFactory = dependencies.connectGateway || connectGateway;
  const sendWebhook = dependencies.postSourceMessage || postSourceMessage;
  const relayEvents = new EventEmitter();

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
    gateway = gatewayFactory(
      { token: cfg.token },
      { logger: safeLogger, ...(dependencies.gatewayDependencies || {}) },
    );

    async function handleMessage(channelId, msg) {
      const source = cfg.channels[channelId] || "Unknown channel";
      const author = msg.author?.global_name || msg.author?.username || "Unknown author";
      safeLogger.log(`[relay] received ← ${source} from ${author}`);

      if (msg.webhook_id) {
        safeLogger.log(`[relay] skip (webhook message): ${source}`);
        return;
      }

      const alert = parseMessage(msg);
      if (alert) {
        if (cfg.inStockOnly && alert.outOfStock) {
          safeLogger.log(`[relay] skip (OOS): ${alert.title}`);
          return;
        }
        if (isDuplicate(alert.url)) {
          safeLogger.log(`[relay] skip (dup): ${alert.title}`);
          return;
        }
        safeLogger.log(`[relay] forward → ${source}: ${alert.title} (${alert.url})`);
      } else {
        safeLogger.log(`[relay] forward → ${source}: plain message`);
      }

      try {
        await sendWebhook(cfg.webhookUrl, msg, {
          source,
          brand: cfg.brand || "Restock Relay",
        });
      } catch (error) {
        safeLogger.error(`[relay] webhook failed: ${redact(error?.message || error)}`);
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
