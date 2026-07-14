/**
 * dedup.js — a tiny time-windowed "have I seen this URL recently?" store,
 * persisted to disk so restarts don't re-blast old alerts.
 *
 * Shape on disk (data/seen.json):
 *   { "https://example.com/product": 1720700000000, ... }
 *
 * Pruning happens lazily on every check: entries older than the TTL are
 * dropped both from memory and from the next flush.
 */
import { readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";

const PATH = new URL("../data/seen.json", import.meta.url);

/** @type {Map<string, number>} url → timestamp first seen (ms) */
const seen = new Map();
let ttlMs = 3600_000; // default 1h; overridden by init()
let dirty = false;
let flushTimer = null;

async function load() {
  if (!existsSync(new URL(PATH, "file:"))) return;
  try {
    const raw = await readFile(PATH, "utf8");
    const obj = JSON.parse(raw || "{}");
    const now = Date.now();
    for (const [k, ts] of Object.entries(obj)) {
      if (typeof ts === "number" && now - ts < ttlMs) seen.set(k, ts);
    }
    console.log(`[dedup] loaded ${seen.size} recent link(s) from disk`);
  } catch (err) {
    console.warn(`[dedup] could not load seen.json: ${err.message}`);
  }
}

function scheduleFlush() {
  if (flushTimer) return;
  // Coalesce writes — flush at most every 5s.
  flushTimer = setTimeout(async () => {
    flushTimer = null;
    if (!dirty) return;
    dirty = false;
    try {
      const obj = Object.fromEntries(seen);
      await writeFile(PATH, JSON.stringify(obj, null, 2), "utf8");
    } catch (err) {
      console.warn(`[dedup] flush failed: ${err.message}`);
    }
  }, 5000);
}

/**
 * @param {number} windowSeconds  how long a URL is considered "seen"
 */
export async function initDedup(windowSeconds = 3600) {
  seen.clear();
  dirty = false;
  ttlMs = windowSeconds * 1000;
  await load();
}

function prune() {
  const now = Date.now();
  let removed = 0;
  for (const [k, ts] of seen) {
    if (now - ts >= ttlMs) {
      seen.delete(k);
      removed += 1;
    }
  }
  if (removed > 0) dirty = true;
}

/**
 * Mark a URL as seen and report whether it was already seen within the TTL.
 * @param {string} url
 * @returns {boolean} true if this is a DUPLICATE (should skip), false if new
 */
export function isDuplicate(url) {
  if (!url) return false;
  prune();
  if (seen.has(url)) return true;
  seen.set(url, Date.now());
  dirty = true;
  scheduleFlush();
  return false;
}

/** Flush pending writes immediately (e.g. on shutdown). */
export async function flushNow() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (!dirty) return;
  dirty = false;
  try {
    await writeFile(PATH, JSON.stringify(Object.fromEntries(seen), null, 2), "utf8");
  } catch (err) {
    console.warn(`[dedup] flushNow failed: ${err.message}`);
  }
}
