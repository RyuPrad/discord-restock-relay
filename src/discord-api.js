/**
 * discord-api.js — thin REST helpers used by the desktop app to validate a
 * Discord user token and resolve the account identity *before* the relay
 * starts. The gateway client (gateway.js) only listens; these functions are
 * the minimal REST surface we need for the UI.
 *
 * Nothing here can send messages as the user. /users/@me is a read-only
 * endpoint that returns the account behind the token.
 */

const API_BASE = "https://discord.com/api/v10";
const PERMISSION_ADMINISTRATOR = 1n << 3n;
const PERMISSION_MANAGE_WEBHOOKS = 1n << 29n;

/**
 * Verify a Discord user token by calling /users/@me.
 *
 * @param {string} token
 * @returns {Promise<{ valid: true, user: { id, username, globalName, discriminator } } | { valid: false, reason: string }>}
 */
export async function verifyToken(token) {
  if (!token || typeof token !== "string") {
    return { valid: false, reason: "No token provided." };
  }

  let res;
  try {
    res = await fetch(`${API_BASE}/users/@me`, {
      headers: { Authorization: token },
    });
  } catch (err) {
    return { valid: false, reason: `Network error: ${err.message}` };
  }

  if (res.status === 401) return { valid: false, reason: "Invalid or expired token." };
  if (res.status === 403) return { valid: false, reason: "Token rejected by Discord (403)." };
  if (res.status === 429) return { valid: false, reason: "Rate limited. Try again in a moment." };

  if (!res.ok) {
    return { valid: false, reason: `Discord returned ${res.status}.` };
  }

  let body;
  try {
    body = await res.json();
  } catch {
    return { valid: false, reason: "Unexpected response from Discord." };
  }

  return {
    valid: true,
    user: {
      id: body.id,
      username: body.username,
      globalName: body.global_name,
      discriminator: body.discriminator,
    },
  };
}

/**
 * Minimal fetch wrapper that injects the Authorization header and turns
 * non-2xx into thrown errors with the response body snippet. Used by the
 * webhook-setup helpers below.
 */
async function apiCall(token, path, { method = "GET", body } = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      Authorization: token,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  let data = null;
  const text = await res.text();
  try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }

  if (!res.ok) {
    const reason = data?.message || text || `HTTP ${res.status}`;
    const err = new Error(reason);
    err.status = res.status;
    err.body = data;
    throw err;
  }
  return data;
}

/**
 * List guilds the token's account is a member of.
 * @returns {Promise<Array<{ id, name, icon }>>}
 */
export async function listGuilds(token) {
  const data = await apiCall(token, "/users/@me/guilds");
  return (data || []).map((g) => ({ id: g.id, name: g.name, icon: g.icon }));
}

/**
 * List only servers where Discord reports that the account can manage
 * webhooks. Owners are always eligible; otherwise Administrator or
 * Manage Webhooks must be present in the account's server permissions.
 */
export async function listWebhookGuilds(token) {
  const data = await apiCall(token, "/users/@me/guilds");
  return (data || [])
    .filter((guild) => {
      if (guild.owner) return true;
      try {
        const permissions = BigInt(guild.permissions || "0");
        return Boolean(
          permissions & PERMISSION_ADMINISTRATOR
          || permissions & PERMISSION_MANAGE_WEBHOOKS
        );
      } catch {
        return false;
      }
    })
    .map((guild) => ({
      id: guild.id,
      name: guild.name,
      icon: guild.icon,
      owner: Boolean(guild.owner),
    }));
}

/**
 * List channels in a guild the account can see.
 * @returns {Promise<Array<{ id, name, type }>>}
 */
export async function listChannels(token, guildId) {
  const data = await apiCall(token, `/guilds/${guildId}/channels`);
  // type 0 = text channel (GUILD_TEXT). We return all but flag types so the UI
  // can filter; full type list: https://discord.com/developers/docs/resources/channel#channel-object-channel-types
  return (data || []).map((c) => ({ id: c.id, name: c.name, type: c.type }));
}

/** Read recent messages from a channel for the desktop relay test tool. */
export async function listRecentMessages(token, channelId, limit = 25) {
  const safeLimit = Math.max(1, Math.min(50, Number(limit) || 25));
  return apiCall(token, `/channels/${channelId}/messages?limit=${safeLimit}`);
}

/**
 * Create a webhook in a channel.
 * @param {string} token
 * @param {string} channelId
 * @param {string} name  webhook display name (e.g. "Restock Relay")
 * @returns {Promise<{ id, name, url }>}  url is the usable webhook URL
 */
export async function createWebhook(token, channelId, name = "Restock Relay") {
  const data = await apiCall(token, `/channels/${channelId}/webhooks`, {
    method: "POST",
    body: { name },
  });
  // Discord returns id + token. The usable URL is:
  //   /api/webhooks/{id}/{token}
  const url = `https://discord.com/api/webhooks/${data.id}/${data.token}`;
  return { id: data.id, name: data.name, url };
}

/**
 * List existing webhooks in a channel (in case kazx wants to reuse one).
 * @returns {Promise<Array<{ id, name, url }>>}
 */
export async function listWebhooks(token, channelId) {
  const data = await apiCall(token, `/channels/${channelId}/webhooks`);
  return (data || []).map((w) => ({
    id: w.id,
    name: w.name,
    url: w.token ? `https://discord.com/api/webhooks/${w.id}/${w.token}` : null,
  }));
}
