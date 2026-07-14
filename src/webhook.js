/**
 * webhook.js — POST a relayed alert to a Discord channel webhook.
 *
 * Webhooks are ToS-clean: no bot token, no privileged intents, just an HTTP
 * POST that Discord supports natively. The webhook URL itself is the credential,
 * which is why config.json must stay private.
 *
 * Docs: https://discord.com/developers/docs/resources/webhook#execute-webhook
 */

/** Color for the embed sidebar (hex → int). */
const COLOR_IN_STOCK = 0x2ecc71; // green
const COLOR_OOS = 0xe74c3c; // red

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
 *   brand: string,
 * }} alert
 */
export async function postAlert(webhookUrl, alert) {
  const fields = [];
  if (alert.price) fields.push({ name: "Price", value: alert.price, inline: true });
  if (alert.stock) fields.push({ name: "Stock", value: alert.stock, inline: true });
  if (alert.sku) fields.push({ name: "SKU", value: `\`${alert.sku}\``, inline: true });
  fields.push({ name: "Source", value: alert.source, inline: false });

  const body = {
    username: alert.brand || "Restock Relay",
    embeds: [
      {
        title: alert.outOfStock ? `🔴 ${alert.title}` : `🟢 ${alert.title}`,
        url: alert.url,
        color: alert.outOfStock ? COLOR_OOS : COLOR_IN_STOCK,
        fields,
        timestamp: new Date().toISOString(),
      },
    ],
  };

  const res = await fetch(webhookUrl + "?wait=true", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`webhook ${res.status}: ${text.slice(0, 200)}`);
  }
}
