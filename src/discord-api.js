import { RequestScheduler, defaultDelay } from "./request-scheduler.js";
import { redact, registerSecrets, safeError } from "./redact.js";

const API_BASE = "https://discord.com/api/v10";
const PERMISSION_ADMINISTRATOR = 1n << 3n;
const PERMISSION_MANAGE_WEBHOOKS = 1n << 29n;
const MAX_429_ATTEMPTS = 3;

export class DiscordApiError extends Error {
  constructor(message, fields = {}) {
    super(redact(message));
    this.name = "DiscordApiError";
    if (Number.isInteger(fields.status)) this.status = fields.status;
    if (typeof fields.code === "string") this.code = redact(fields.code);
    if (Number.isFinite(fields.retryAfterMs)) this.retryAfterMs = Math.max(0, Math.round(fields.retryAfterMs));
  }
}

export function normalizeDiscordRoute(method, path) {
  const pathname = String(path).split("?")[0];
  return `${String(method || "GET").toUpperCase()} ${pathname
    .replace(/\/channels\/\d+/g, "/channels/:channel")
    .replace(/\/guilds\/\d+/g, "/guilds/:guild")
    .replace(/\/webhooks\/\d+(?:\/[^/]+)?/g, "/webhooks/:webhook")}`;
}

function retryAfterMs(response, data) {
  const bodyValue = Number(data?.retry_after);
  if (Number.isFinite(bodyValue)) return Math.max(0, Math.ceil(bodyValue * 1_000));
  const headerValue = Number(response.headers?.get?.("retry-after"));
  if (Number.isFinite(headerValue)) return Math.max(0, Math.ceil(headerValue * 1_000));
  return 1_000;
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function sanitizedHttpMessage(status, data) {
  if (status === 401) return "Invalid or expired token.";
  if (status === 403) return "Discord rejected this request due to missing permission.";
  if (status === 404) return "The requested Discord resource was not found.";
  const code = typeof data?.code === "number" || typeof data?.code === "string" ? ` (${data.code})` : "";
  return `Discord request failed with HTTP ${status}${code}.`;
}

export function createDiscordApi(dependencies = {}) {
  const fetchImpl = dependencies.fetch || globalThis.fetch;
  const now = dependencies.now || Date.now;
  const delay = dependencies.delay || ((ms) => defaultDelay(ms, dependencies.timers || globalThis));
  const scheduler = dependencies.scheduler || new RequestScheduler({ now, delay });

  async function apiCall(token, path, { method = "GET", body } = {}) {
    if (!token || typeof token !== "string") {
      throw new DiscordApiError("No Discord token is available.", { status: 401, code: "TOKEN_MISSING" });
    }
    registerSecrets(token);
    const route = normalizeDiscordRoute(method, path);

    return scheduler.schedule(route, async (queue) => {
      for (let attempt = 1; ; attempt += 1) {
        await queue.waitForGlobalLimit();
        let response;
        try {
          response = await fetchImpl(`${API_BASE}${path}`, {
            method,
            headers: {
              Authorization: token,
              ...(body ? { "Content-Type": "application/json" } : {}),
            },
            body: body ? JSON.stringify(body) : undefined,
          });
        } catch (error) {
          throw new DiscordApiError(`Discord network request failed: ${redact(error?.message || "network error")}`, {
            code: "NETWORK_ERROR",
          });
        }

        const data = await readJson(response);
        if (response.status === 429) {
          const waitMs = retryAfterMs(response, data);
          if (data?.global === true) queue.pauseGlobal(waitMs);
          if (attempt >= MAX_429_ATTEMPTS) {
            throw new DiscordApiError("Discord rate limit retry limit was reached.", {
              status: 429,
              code: "RATE_LIMITED",
              retryAfterMs: waitMs,
            });
          }
          await delay(waitMs);
          continue;
        }

        if (!response.ok) {
          throw new DiscordApiError(sanitizedHttpMessage(response.status, data), {
            status: response.status,
            code: data?.code == null ? "HTTP_ERROR" : String(data.code),
          });
        }
        return data;
      }
    });
  }

  async function verifyToken(token) {
    if (!token || typeof token !== "string") return { valid: false, reason: "No token provided." };
    try {
      const body = await apiCall(token, "/users/@me");
      return {
        valid: true,
        user: {
          id: body.id,
          username: body.username,
          globalName: body.global_name,
          discriminator: body.discriminator,
        },
      };
    } catch (error) {
      const safe = safeError(error, "Token verification failed.");
      return { valid: false, reason: safe.message, ...safe };
    }
  }

  async function listGuilds(token) {
    const data = await apiCall(token, "/users/@me/guilds");
    return (data || []).map((guild) => ({ id: guild.id, name: guild.name, icon: guild.icon }));
  }

  async function listWebhookGuilds(token) {
    const data = await apiCall(token, "/users/@me/guilds");
    return (data || [])
      .filter((guild) => {
        if (guild.owner) return true;
        try {
          const permissions = BigInt(guild.permissions || "0");
          return Boolean(permissions & PERMISSION_ADMINISTRATOR || permissions & PERMISSION_MANAGE_WEBHOOKS);
        } catch {
          return false;
        }
      })
      .map((guild) => ({ id: guild.id, name: guild.name, icon: guild.icon, owner: Boolean(guild.owner) }));
  }

  async function listChannels(token, guildId) {
    const data = await apiCall(token, `/guilds/${guildId}/channels`);
    return (data || []).map((channel) => ({ id: channel.id, name: channel.name, type: channel.type }));
  }

  async function listRecentMessages(token, channelId, limit = 25) {
    const safeLimit = Math.max(1, Math.min(25, Number(limit) || 25));
    return apiCall(token, `/channels/${channelId}/messages?limit=${safeLimit}`);
  }

  async function createWebhook(token, channelId, name = "Restock Relay") {
    const data = await apiCall(token, `/channels/${channelId}/webhooks`, {
      method: "POST",
      body: { name },
    });
    const url = `https://discord.com/api/webhooks/${data.id}/${data.token}`;
    registerSecrets(url, data.token);
    return { id: data.id, name: data.name, url };
  }

  async function listWebhooks(token, channelId) {
    const data = await apiCall(token, `/channels/${channelId}/webhooks`);
    return (data || []).map((webhook) => {
      const url = webhook.token ? `https://discord.com/api/webhooks/${webhook.id}/${webhook.token}` : null;
      if (url) registerSecrets(url, webhook.token);
      return { id: webhook.id, name: webhook.name, url };
    });
  }

  async function listGuildWebhooks(token, guildId) {
    const data = await apiCall(token, `/guilds/${guildId}/webhooks`);
    return (data || []).map((webhook) => ({
      id: webhook.id,
      name: webhook.name || "Unnamed webhook",
      guildId: webhook.guild_id || guildId,
      channelId: webhook.channel_id || null,
      type: webhook.type,
      applicationId: webhook.application_id || null,
      createdBy: webhook.user ? {
        id: webhook.user.id,
        username: webhook.user.global_name || webhook.user.username || "Unknown",
      } : null,
    }));
  }

  async function deleteWebhook(token, webhookId) {
    await apiCall(token, `/webhooks/${webhookId}`, { method: "DELETE" });
    return true;
  }

  return {
    apiCall,
    verifyToken,
    listGuilds,
    listWebhookGuilds,
    listChannels,
    listRecentMessages,
    createWebhook,
    listWebhooks,
    listGuildWebhooks,
    deleteWebhook,
  };
}

const defaultApi = createDiscordApi();

export const verifyToken = defaultApi.verifyToken;
export const listGuilds = defaultApi.listGuilds;
export const listWebhookGuilds = defaultApi.listWebhookGuilds;
export const listChannels = defaultApi.listChannels;
export const listRecentMessages = defaultApi.listRecentMessages;
export const createWebhook = defaultApi.createWebhook;
export const listWebhooks = defaultApi.listWebhooks;
export const listGuildWebhooks = defaultApi.listGuildWebhooks;
export const deleteWebhook = defaultApi.deleteWebhook;
