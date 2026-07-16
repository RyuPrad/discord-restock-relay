/**
 * webhook.js — POST a relayed alert to a Discord channel webhook.
 *
 * Webhooks are ToS-clean: no bot token, no privileged intents, just an HTTP
 * POST that Discord supports natively. The webhook URL itself is the credential,
 * which is why config.json must stay private.
 *
 * Docs: https://discord.com/developers/docs/resources/webhook#execute-webhook
 */
import { RequestScheduler, defaultDelay } from "./request-scheduler.js";
import { redact, registerSecrets } from "./redact.js";

/** Color for the embed sidebar (hex → int). */
const COLOR_IN_STOCK = 0x2ecc71; // green
const COLOR_OOS = 0xe74c3c; // red
const FIXED_SENDER_SUFFIX = "Ryu-Chan";
const MAX_429_ATTEMPTS = 3;

function webhookQueueKey(webhookUrl) {
  try {
    const url = new URL(webhookUrl);
    const parts = url.pathname.split("/").filter(Boolean);
    const webhookIndex = parts.indexOf("webhooks");
    return webhookIndex >= 0 && parts[webhookIndex + 1]
      ? `${url.origin}/api/webhooks/${parts[webhookIndex + 1]}`
      : url.origin;
  } catch {
    return "invalid-webhook";
  }
}

async function readRetryAfter(response) {
  let body = null;
  try { body = await response.json(); } catch { /* ignored */ }
  const fromBody = Number(body?.retry_after);
  if (Number.isFinite(fromBody)) return Math.max(0, Math.ceil(fromBody * 1_000));
  const fromHeader = Number(response.headers?.get?.("retry-after"));
  if (Number.isFinite(fromHeader)) return Math.max(0, Math.ceil(fromHeader * 1_000));
  return 1_000;
}

export function createWebhookPoster(dependencies = {}) {
  const fetchImpl = dependencies.fetch || globalThis.fetch;
  const now = dependencies.now || Date.now;
  const delay = dependencies.delay || ((ms) => defaultDelay(ms, dependencies.timers || globalThis));
  const scheduler = dependencies.scheduler || new RequestScheduler({ now, delay });

  async function execute(webhookUrl, body, query) {
    registerSecrets(webhookUrl);
    const separator = webhookUrl.includes("?") ? "&" : "?";
    const target = `${webhookUrl}${separator}${query}`;
    return scheduler.schedule(webhookQueueKey(webhookUrl), async () => {
      for (let attempt = 1; ; attempt += 1) {
        let response;
        try {
          response = await fetchImpl(target, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          });
        } catch (error) {
          throw new Error(`Webhook network request failed: ${redact(error?.message || "network error")}`);
        }

        if (response.status === 429) {
          const retryAfterMs = await readRetryAfter(response);
          if (attempt >= MAX_429_ATTEMPTS) {
            const error = new Error("Webhook rate limit retry limit was reached.");
            error.status = 429;
            error.retryAfterMs = retryAfterMs;
            throw error;
          }
          await delay(retryAfterMs);
          continue;
        }

        if (!response.ok) {
          const error = new Error(`Webhook request failed with HTTP ${response.status}.`);
          error.status = response.status;
          throw error;
        }
        return response;
      }
    });
  }

  return { execute };
}

const defaultPoster = createWebhookPoster();

function destinationSenderName(name) {
  const suffix = ` • ${FIXED_SENDER_SUFFIX}`;
  const raw = String(name || "Restock Relay").trim();
  const withoutExistingSuffix = raw
    .replace(/(?:\s*[|•—-]\s*)?Ryu-Chan\s*$/i, "")
    .trim();

  if (!withoutExistingSuffix) return FIXED_SENDER_SUFFIX;

  // Discord limits webhook usernames to 80 characters. Truncate only the
  // editable portion so the required suffix always remains intact.
  const maxBaseLength = Math.max(1, 80 - suffix.length);
  return `${withoutExistingSuffix.slice(0, maxBaseLength).trim()}${suffix}`;
}

/**
 * @param {string} webhookUrl
 * @param {{
 *   url: string,
 *   title: string,
 *   price: string|null,
 *   sku: string|null,
 *   stock: string|null,
 *   outOfStock: boolean,
 *   source: string,
 *   brand?: string,
 *   test?: boolean,
 * }} alert
 */
export async function postAlert(webhookUrl, alert) {
  const fields = [];
  if (alert.price) fields.push({ name: "Price", value: alert.price, inline: true });
  if (alert.stock) fields.push({ name: "Stock", value: alert.stock, inline: true });
  if (alert.sku) fields.push({ name: "SKU", value: `\`${alert.sku}\``, inline: true });
  fields.push({ name: "Source", value: alert.source, inline: false });

  const body = {
    username: destinationSenderName(alert.brand),
    embeds: [
      {
        title: `${alert.test ? "🧪 TEST • " : alert.outOfStock ? "🔴 " : "🟢 "}${alert.title}`,
        url: alert.url,
        color: alert.outOfStock ? COLOR_OOS : COLOR_IN_STOCK,
        fields,
        ...(alert.test ? { footer: { text: "Replayed from a previous source-channel message" } } : {}),
        timestamp: new Date().toISOString(),
      },
    ],
  };

  await defaultPoster.execute(webhookUrl, body, "wait=true");
}

function cleanEmbed(embed = {}) {
  const clean = {};
  if (embed.title) clean.title = embed.title;
  if (embed.description) clean.description = embed.description;
  if (embed.url) clean.url = embed.url;
  if (embed.timestamp) clean.timestamp = embed.timestamp;
  if (Number.isInteger(embed.color)) clean.color = embed.color;

  if (embed.footer?.text) {
    clean.footer = {
      text: embed.footer.text,
      ...(embed.footer.icon_url ? { icon_url: embed.footer.icon_url } : {}),
    };
  }
  if (embed.image?.url) clean.image = { url: embed.image.url };
  if (embed.thumbnail?.url) clean.thumbnail = { url: embed.thumbnail.url };
  if (embed.author?.name) {
    clean.author = {
      name: embed.author.name,
      ...(embed.author.url ? { url: embed.author.url } : {}),
      ...(embed.author.icon_url ? { icon_url: embed.author.icon_url } : {}),
    };
  }
  if (Array.isArray(embed.fields)) {
    clean.fields = embed.fields.slice(0, 25).map((field) => ({
      name: String(field.name || "\u200b"),
      value: String(field.value || "\u200b"),
      inline: Boolean(field.inline),
    }));
  }
  return clean;
}

function cleanLinkComponents(components = []) {
  if (!Array.isArray(components)) return [];
  return components.slice(0, 5).map((row) => {
    const buttons = (Array.isArray(row?.components) ? row.components : [])
      .filter((component) => component?.type === 2 && component?.style === 5 && component?.url)
      .slice(0, 5)
      .map((component) => ({
        type: 2,
        style: 5,
        url: component.url,
        ...(component.label ? { label: component.label } : {}),
        ...(component.emoji ? { emoji: component.emoji } : {}),
        ...(component.disabled ? { disabled: true } : {}),
      }));
    return buttons.length ? { type: 1, components: buttons } : null;
  }).filter(Boolean);
}

function cleanComponentsV2(components = []) {
  if (!Array.isArray(components)) return [];

  const cleanComponent = (component) => {
    if (!component || typeof component !== "object") return null;

    if (component.type === 10 && typeof component.content === "string") {
      return { type: 10, content: component.content };
    }

    if (component.type === 2 && component.style === 5 && component.url) {
      return {
        type: 2,
        style: 5,
        url: component.url,
        ...(component.label ? { label: component.label } : {}),
        ...(component.emoji ? { emoji: component.emoji } : {}),
        ...(component.disabled ? { disabled: true } : {}),
      };
    }

    if (component.type === 1 || component.type === 17) {
      const nested = (Array.isArray(component.components) ? component.components : [])
        .map(cleanComponent)
        .filter(Boolean);
      if (!nested.length) return null;

      if (component.type === 1) {
        return { type: 1, components: nested.slice(0, 5) };
      }

      return {
        type: 17,
        components: nested,
        ...(Number.isInteger(component.accent_color) ? { accent_color: component.accent_color } : {}),
        ...(component.spoiler ? { spoiler: true } : {}),
      };
    }

    return null;
  };

  return components.map(cleanComponent).filter(Boolean);
}

function authorAvatarUrl(author) {
  if (!author?.id || !author?.avatar) return null;
  const extension = String(author.avatar).startsWith("a_") ? "gif" : "png";
  return `https://cdn.discordapp.com/avatars/${author.id}/${author.avatar}.${extension}?size=128`;
}

function visibleMessagePayload(message) {
  const snapshots = Array.isArray(message?.message_snapshots)
    ? message.message_snapshots.map((item) => item?.message).filter(Boolean)
    : [];
  const candidates = [message, ...snapshots, message?.referenced_message].filter(Boolean);
  return candidates.find((item) => (
    item.content
    || item.embeds?.length
    || item.components?.length
    || item.attachments?.length
  )) || message;
}

/**
 * Mirror the original Discord message through a webhook while preserving its
 * content, embeds, fields, images, author appearance, and URL buttons.
 */
export async function postSourceMessage(webhookUrl, message, options = {}) {
  const source = visibleMessagePayload(message);
  const attachmentUrls = (Array.isArray(source?.attachments) ? source.attachments : [])
    .map((attachment) => attachment?.url)
    .filter(Boolean);
  const contentParts = [source?.content || "", ...attachmentUrls].filter(Boolean);
  const embeds = (Array.isArray(source?.embeds) ? source.embeds : []).slice(0, 10).map(cleanEmbed);
  const sourceComponents = Array.isArray(source?.components) ? source.components : [];
  const isComponentsV2 = sourceComponents.some((component) => component?.type === 17 || component?.type === 10);
  const components = isComponentsV2
    ? cleanComponentsV2(sourceComponents)
    : cleanLinkComponents(sourceComponents);
  const body = {
    // The editable sender is used, but every destination output is guaranteed
    // to end with the required Ryu-Chan suffix.
    username: destinationSenderName(options.brand),
    ...(contentParts.length ? { content: contentParts.join("\n").slice(0, 2000) } : {}),
    ...(embeds.length ? { embeds } : {}),
    ...(components.length ? { components } : {}),
    ...(isComponentsV2 && components.length ? { flags: 32768 } : {}),
    allowed_mentions: { parse: [] },
  };

  if (!body.content && !body.embeds?.length && !body.components?.length) {
    throw new Error("Discord returned this message without its visible payload. Reload recent alerts and try again.");
  }

  await defaultPoster.execute(webhookUrl, body, "wait=true&with_components=true");
}
