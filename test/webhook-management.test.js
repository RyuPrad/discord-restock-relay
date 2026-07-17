import test from "node:test";
import assert from "node:assert/strict";
import { createDiscordApi } from "../src/discord-api.js";

function response(status, data = null) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => {
      if (data == null) throw new Error("No JSON body");
      return data;
    },
  };
}

test("lists guild webhooks without exposing webhook tokens and deletes by ID", async () => {
  const calls = [];
  const api = createDiscordApi({
    delay: async () => {},
    fetch: async (url, options = {}) => {
      calls.push({ url, method: options.method || "GET" });
      if (options.method === "DELETE") return response(204);
      return response(200, [{
        id: "123456789012345678",
        token: "must-not-leak",
        name: "Restock Relay",
        guild_id: "223456789012345678",
        channel_id: "323456789012345678",
        type: 1,
        user: { id: "423456789012345678", username: "Owner" },
      }]);
    },
  });

  const webhooks = await api.listGuildWebhooks("user-token", "223456789012345678");
  assert.deepEqual(webhooks, [{
    id: "123456789012345678",
    name: "Restock Relay",
    guildId: "223456789012345678",
    channelId: "323456789012345678",
    type: 1,
    applicationId: null,
    createdBy: { id: "423456789012345678", username: "Owner" },
  }]);
  assert.doesNotMatch(JSON.stringify(webhooks), /must-not-leak/);

  assert.equal(await api.deleteWebhook("user-token", "123456789012345678"), true);
  assert.deepEqual(calls.map(({ method }) => method), ["GET", "DELETE"]);
  assert.match(calls[1].url, /\/webhooks\/123456789012345678$/);
});
