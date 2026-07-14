/**
 * parse.js — turn a raw MESSAGE_CREATE payload from a watched channel
 * into a normalized alert, or null if the message isn't worth relaying.
 *
 * The source channels are commonly posted by restock/RSS apps using embeds:
 *   embed.title        → product name
 *   embed.url          → product page link
 *   embed.fields[]     → { name, value } pairs: Price, SKU, Stock, etc.
 *   embed.description  → freeform text (sometimes holds the link)
 *   components[]       → action rows/buttons (link buttons can hold the URL)
 *
 * Non-embed messages (plain text, user chatter) are ignored unless they
 * contain an obvious URL, in which case we relay the bare URL.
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

/**
 * Find the first URL exposed by a Discord message component, including
 * link buttons nested inside action rows.
 * @param {object[]|undefined} components
 * @returns {string|null}
 */
function firstComponentUrl(components) {
  if (!Array.isArray(components)) return null;

  for (const component of components) {
    const direct = firstUrl(component?.url);
    if (direct) return direct;

    const nested = firstComponentUrl(component?.components);
    if (nested) return nested;
  }

  return null;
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
  if (!msg || msg.author?.bot === false && !msg.author?.bot) {
    // allow bot messages through; only drop if it's clearly a human and has no embed/link
  }

  const embeds = Array.isArray(msg.embeds) ? msg.embeds : [];
  const content = msg.content || "";

  // Prefer the first embed with a URL or title link.
  const embed = embeds.find((e) => e?.url || e?.title) || embeds[0];

  let url = null;
  let title = "Restock Alert";
  let price = null;
  let sku = null;
  let stock = null;

  if (embed) {
    url = embed.url || firstUrl(embed.description) || firstUrl(embed.title);
    title = (embed.title || title).replace(/\[.*?\]\(.*?\)/g, "").trim() || title;
    price = fieldValue(embed.fields, "price");
    sku = fieldValue(embed.fields, "sku");
    stock = fieldValue(embed.fields, "stock") || fieldValue(embed.fields, "status");
  }

  // RSS/notification apps sometimes put the destination only in a link button.
  if (!url) url = firstComponentUrl(msg.components);

  // Fallback: plain message with a bare URL and no embed.
  if (!url) {
    url = firstUrl(content);
    if (!url) return null; // nothing to relay
  }

  // If we still don't have a title, try to craft one from content around the URL.
  if ((!embed || title === "Restock Alert") && content) {
    const around = content.replace(url, "").trim();
    if (around.length > 0 && around.length <= 120) title = around;
  }

  const outOfStock = looksOutOfStock(embed, content);

  return { url, title, price, sku, stock, outOfStock };
}
