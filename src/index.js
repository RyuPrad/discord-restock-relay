/**
 * index.js — entry point.
 *
 * Loads config, wires the gateway → parse → dedup → webhook pipeline, and
 * keeps the process alive. Designed to be run on kazx's own machine:
 *
 *   node src/index.js
 *
 * Everything reads from ./config.json next to the project. The token never
 * leaves this machine.
 */
import { readFile } from "node:fs/promises";
import { connectGateway } from "./gateway.js";
import { parseMessage } from "./parse.js";
import { initDedup, isDuplicate, flushNow } from "./dedup.js";
import { postAlert } from "./webhook.js";

const CONFIG_PATH = new URL("../config.json", import.meta.url);

async function loadConfig() {
  let raw;
  try {
    raw = await readFile(CONFIG_PATH, "utf8");
  } catch {
    console.error("ERROR: config.json not found.");
    console.error("Copy config.example.json to config.json and fill in your values.");
    process.exit(1);
  }

  const cfg = JSON.parse(raw);

  // Strip the "//..." comment keys so they don't confuse anything downstream.
  const clean = {};
  for (const [k, v] of Object.entries(cfg)) {
    if (!k.startsWith("//")) clean[k] = v;
  }

  const required = ["token", "webhookUrl", "channels"];
  for (const key of required) {
    const val = clean[key];
    const missing =
      !val ||
      (typeof val === "string" && val.includes("PASTE_")) ||
      (key === "channels" && Object.keys(val).length === 0);
    if (missing) {
      console.error(`ERROR: config.json is missing a real value for "${key}".`);
      process.exit(1);
    }
  }

  return clean;
}

async function handleAlert(cfg, channelId, msg) {
  const alert = parseMessage(msg);
  if (!alert) return; // no link / nothing to relay

  // In-stock filter
  if (cfg.inStockOnly && alert.outOfStock) {
    console.log(`[relay] skip (OOS): ${alert.title}`);
    return;
  }

  // Dedup
  if (isDuplicate(alert.url)) {
    console.log(`[relay] skip (dup): ${alert.title}`);
    return;
  }

  const source = cfg.channels[channelId] || "Unknown channel";
  console.log(`[relay] forward → ${source}: ${alert.title} (${alert.url})`);

  try {
    await postAlert(cfg.webhookUrl, {
      ...alert,
      source,
      brand: cfg.brand || "Restock Relay",
    });
  } catch (err) {
    console.error(`[relay] webhook failed: ${err.message}`);
    // Note: we already marked the URL as seen, so a transient webhook failure
    // won't retry. Acceptable trade-off — restocks repeat and re-post often.
  }
}

async function main() {
  const cfg = await loadConfig();
  await initDedup(cfg.dedupSeconds ?? 3600);

  const watchedIds = new Set(Object.keys(cfg.channels));
  console.log(`[relay] watching ${watchedIds.size} channel(s)`);

  const gateway = connectGateway({ token: cfg.token });

  gateway.on("ready", () => {
    console.log("[relay] connected — listening for restock alerts");
  });

  gateway.on("message", (msg) => {
    if (!watchedIds.has(msg.channel_id)) return;
    handleAlert(cfg, msg.channel_id, msg).catch((err) => {
      console.error(`[relay] handler error: ${err.message}`);
    });
  });

  gateway.on("drop", (reason) => console.warn(`[relay] gateway dropped: ${reason}`));
  gateway.on("error", (err) => console.error(`[relay] gateway error: ${err.message}`));

  // Graceful shutdown: flush dedup state so we don't re-send on next start.
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, async () => {
      console.log(`\n[relay] ${sig} received, shutting down...`);
      await flushNow();
      if (typeof gateway.shutdown === "function") gateway.shutdown();
      process.exit(0);
    });
  }
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
