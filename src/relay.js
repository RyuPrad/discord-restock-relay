import { connectGateway } from "./gateway.js";
import { parseMessage } from "./parse.js";
import { initDedup, isDuplicate, flushNow } from "./dedup.js";
import { postSourceMessage } from "./webhook.js";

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

export async function startRelay(input, logger = console) {
  const { config: cfg, errors } = validateConfig(input);
  if (errors.length) throw new Error(errors.join("\n"));

  await initDedup(Number(cfg.dedupSeconds ?? 3600));
  const watchedIds = new Set(Object.keys(cfg.channels));
  logger.log(`[relay] watching ${watchedIds.size} channel(s)`);

  const gateway = connectGateway({ token: cfg.token });
  let stopped = false;

  async function handleMessage(channelId, msg) {
    const source = cfg.channels[channelId] || "Unknown channel";
    const author = msg.author?.global_name || msg.author?.username || "Unknown author";
    logger.log(`[relay] received ← ${source} from ${author}`);

    // Avoid an accidental relay loop if the destination webhook channel is
    // also selected as a watched source channel.
    if (msg.webhook_id) {
      logger.log(`[relay] skip (webhook message): ${source}`);
      return;
    }

    const alert = parseMessage(msg);
    if (alert) {
      if (cfg.inStockOnly && alert.outOfStock) {
        logger.log(`[relay] skip (OOS): ${alert.title}`);
        return;
      }

      if (isDuplicate(alert.url)) {
        logger.log(`[relay] skip (dup): ${alert.title}`);
        return;
      }

      logger.log(`[relay] forward → ${source}: ${alert.title} (${alert.url})`);
    } else {
      // A watched channel is a mirror source, so plain text and other visible
      // messages should still be forwarded even when they are not recognized
      // as product/restock alerts.
      logger.log(`[relay] forward → ${source}: plain message`);
    }

    try {
      await postSourceMessage(cfg.webhookUrl, msg, {
        source,
        brand: cfg.brand || "Restock Relay",
      });
    } catch (err) {
      logger.error(`[relay] webhook failed: ${err.message}`);
    }
  }

  gateway.on("ready", () => logger.log("[relay] connected — listening for restock alerts"));
  gateway.on("message", (msg) => {
    if (stopped || !watchedIds.has(msg.channel_id)) return;
    handleMessage(msg.channel_id, msg).catch((err) => logger.error(`[relay] handler error: ${err.message}`));
  });
  gateway.on("drop", (reason) => logger.warn(`[relay] gateway dropped: ${reason}`));
  gateway.on("error", (err) => logger.error(`[relay] gateway error: ${err.message}`));

  return {
    async stop() {
      if (stopped) return;
      stopped = true;
      logger.log("[relay] shutting down...");
      await flushNow();
      if (typeof gateway.shutdown === "function") gateway.shutdown();
      logger.log("[relay] stopped");
    },
  };
}
