import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { startRelay, validateConfig } from "../src/relay.js";

const FIRST_CHANNEL = "123456789012345678";
const SECOND_CHANNEL = "223456789012345678";
const PRIMARY = "https://discord.com/api/webhooks/123456789/primary-secret";
const SECONDARY = "https://discord.com/api/webhooks/987654321/secondary-secret";

function relayDependencies(gateway, sent, expected) {
  let resolveDelivered;
  const delivered = new Promise((resolve) => { resolveDelivered = resolve; });
  return {
    delivered,
    dependencies: {
      acquireAccountLock: async () => ({ release: async () => {} }),
      initDedup: async () => {},
      flushNow: async () => {},
      connectGateway: () => gateway,
      postSourceMessage: async (url, message, options) => {
        sent.push({ url, message, options });
        if (sent.length === expected) resolveDelivered();
      },
    },
  };
}

test("accepts webhook-origin messages and routes a channel to its selected destination", async () => {
  const gateway = new EventEmitter();
  gateway.shutdown = () => {};
  const sent = [];
  const { delivered, dependencies } = relayDependencies(gateway, sent, 1);
  const relay = await startRelay({
    token: "token-secret-value",
    destinations: { primary: PRIMARY, secondary: SECONDARY },
    channels: {
      [FIRST_CHANNEL]: { label: "Webhook Alerts", destinations: ["secondary"] },
    },
  }, { log() {}, warn() {}, error() {} }, dependencies);

  gateway.emit("message", {
    id: "1",
    channel_id: FIRST_CHANNEL,
    webhook_id: "source-webhook-id",
    author: { username: "Source Webhook", bot: true },
    content: "Webhook-created source message",
    embeds: [],
    components: [],
  });
  await delivered;

  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, SECONDARY);
  assert.equal(sent[0].options.source, "Webhook Alerts");
  await relay.stop();
});

test("channels without an explicit route fan out once to every unique destination", async () => {
  const gateway = new EventEmitter();
  gateway.shutdown = () => {};
  const sent = [];
  const { delivered, dependencies } = relayDependencies(gateway, sent, 2);
  const relay = await startRelay({
    token: "token-secret-value",
    webhookUrl: PRIMARY,
    destinations: { duplicatePrimary: PRIMARY, secondary: SECONDARY },
    channels: { [SECOND_CHANNEL]: "General Alerts" },
  }, { log() {}, warn() {}, error() {} }, dependencies);

  gateway.emit("message", {
    id: "2",
    channel_id: SECOND_CHANNEL,
    author: { username: "Alert Bot", bot: true },
    content: "Plain relay message",
    embeds: [],
    components: [],
  });
  await delivered;

  assert.deepEqual(sent.map((entry) => entry.url), [PRIMARY, SECONDARY]);
  await relay.stop();
});

test("validation rejects routes that name an unknown destination", () => {
  const { errors } = validateConfig({
    token: "token-secret-value",
    destinations: { primary: PRIMARY },
    channels: {
      [FIRST_CHANNEL]: { label: "Alerts", destinations: ["missing"] },
    },
  });
  assert.match(errors.join("\n"), /unknown destination 'missing'/);
});
