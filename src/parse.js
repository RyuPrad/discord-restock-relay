/**
 * parse.js — turn a raw MESSAGE_CREATE payload from a watched channel
 * into a normalized alert, or null if the message isn't worth relaying.
 *
 * Source channels commonly use rich embeds:
 *   embed.title        → product name (hyperlinked, embed.url holds the target)
 *   embed.url          → product page link
 *   embed.fields[]     → { name, value } pairs: Price, SKU, Stock, etc.
 *   embed.description  → freeform text (sometimes holds the link)
 *
 * Non-embed messages are ignored unless they contain an obvious URL. Discord
 * link buttons are also supported because some alert bots expose the target
 * only through a message component.
 */

const OOS_PATTERNS = [
  /\bout[- ]?of[- ]?stock\b/i,
  /\bsold[- ]?out\b/i,
  /\bunavailable\b/i,
  /\bnot\s+available\b/i,
  /\bcoming\s+soon\b/i,
  /\bnotify\s+me\b/i,
];

/**
 * Extract the first http(s) URL from a string.
 * @param {string} text
 * @returns {string|null}
 */
function firstUrl(text) {
  if (!text) return null;
  const m = String(text).match(/https?:\/\/[^\s<>"']+/i);
  return m ? m[0] : null;
}

function firstFieldUrl(fields) {
  if (!Array.isArray(fields)) return null;
  for (const field of fields) {
    const url = firstUrl(field?.value);
    if (url) return url;
  }
  return null;
}

function firstComponentUrl(components) {
  if (!Array.isArray(components)) return null;
  for (const component of components) {
    if (typeof component?.url === "string" && /^https?:\/\//i.test(component.url)) {
      return component.url;
    }
    const nested = firstComponentUrl(component?.components);
    if (nested) return nested;
  }
  return null;
}

function componentText(components) {
  if (!Array.isArray(components)) return "";
  const parts = [];
  for (const component of components) {
    if (component?.type === 10 && typeof component.content === "string") {
      parts.push(component.content);
    }
    const nested = componentText(component?.components);
    if (nested) parts.push(nested);
  }
  return parts.join("\n").trim();
}

/**
 * Pull a field value out of an embed's fields array by fuzzy name match.
 * @param {{name:string,value:string}[]} fields
 * @param {string} key  e.g. "price", "sku", "stock"
 * @returns {string|null}
 */
function fieldValue(fields, key) {
  if (!Array.isArray(fields)) return null;
  const re = new RegExp(key, "i");
  const hit = fields.find((f) => re.test(f.name));
  return hit ? String(hit.value).trim() : null;
}

/**
 * Does this embed/message look out of stock?
 * @returns {boolean}
 */
function looksOutOfStock(embed, content) {
  const haystacks = [
    fieldValue(embed?.fields, "stock"),
    fieldValue(embed?.fields, "status"),
    embed?.description,
    content,
  ].filter(Boolean);

  return haystacks.some((h) => OOS_PATTERNS.some((re) => re.test(h)));
}

/**
 * Normalize a single Discord message into an alert object.
 *
 * @param {object} msg  MESSAGE_CREATE payload `d`
 * @returns {{
 *   url: string,
 *   title: string,
 *   price: string|null,
 *   sku: string|null,
 *   stock: string|null,
 *   outOfStock: boolean,
 * }|null}  null = nothing to relay (no link, or empty)
 */
export function parseMessage(msg) {
  // Forwarded messages and some Discord message variants keep the visible
  // content inside a snapshot/reference rather than on the top-level object.
  const snapshot = Array.isArray(msg?.message_snapshots)
    ? msg.message_snapshots.find((item) => item?.message)?.message
    : null;
  const visible = [msg, snapshot, msg?.referenced_message].find((item) => (
    item
    && (
      item.content
      || item.embeds?.length
      || item.components?.length
      || item.attachments?.length
    )
  )) || msg;

  msg = visible;
  if (!msg || msg.author?.bot === false && !msg.author?.bot) {
    // allow bot messages through; only drop if it's clearly a human and has no embed/link
  }

  const embeds = Array.isArray(msg.embeds) ? msg.embeds : [];
  const content = msg.content || componentText(msg.components);

  // Prefer an embed that contains a usable product/article URL.
  const embed = embeds.find((e) => (
    e?.url
    || firstUrl(e?.description)
    || firstUrl(e?.title)
    || firstFieldUrl(e?.fields)
  )) || embeds.find((e) => e?.title) || embeds[0];

  let url = null;
  let title = "Restock Alert";
  let price = null;
  let sku = null;
  let stock = null;

  if (embed) {
    url = embed.url
      || firstUrl(embed.description)
      || firstUrl(embed.title)
      || firstFieldUrl(embed.fields);
    title = (embed.title || title).replace(/\[.*?\]\(.*?\)/g, "").trim() || title;
    price = fieldValue(embed.fields, "price");
    sku = fieldValue(embed.fields, "sku");
    stock = fieldValue(embed.fields, "stock") || fieldValue(embed.fields, "status");
  }

  // Fallback: plain message URL, then a Discord link button.
  if (!url) {
    url = firstUrl(content) || firstComponentUrl(msg.components);
    if (!url) return null; // nothing to relay
  }

  // If we still don't have a title, try to craft one from content around the URL.
  if ((!embed || title === "Restock Alert") && content) {
    const firstLine = content.split(/\r?\n/).find((line) => line.trim()) || "";
    const cleaned = firstLine
      .replace(/https?:\/\/\S+/g, "")
      .replace(/^\*\*(.*?)\*\*$/, "$1")
      .replace(/^#+\s*/, "")
      .trim();
    if (cleaned) title = cleaned.slice(0, 120);
  }

  const outOfStock = looksOutOfStock(embed, content);

  return { url, title, price, sku, stock, outOfStock };
}
