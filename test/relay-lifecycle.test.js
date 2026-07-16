import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { startRelay } from "../src/relay.js";

test("fatal Gateway outcomes flush dedup and release the account lock exactly once", async () => {
  const gateway = new EventEmitter();
  gateway.shutdown = () => {};
  let releases = 0;
  let flushes = 0;
  const relay = await startRelay({
    token: "token-secret-value",
    webhookUrl: "https://discord.com/api/webhooks/123456789/webhook-secret",
    channels: { "123456789012345678": "Alerts" },
  }, { log() {}, warn() {}, error() {} }, {
    acquireAccountLock: async () => ({ release: async () => { releases += 1; } }),
    initDedup: async () => {},
    flushNow: async () => { flushes += 1; },
    connectGateway: () => gateway,
  });

  const stopped = once(relay, "stopped");
  gateway.emit("fatal", new Error("fatal gateway"));
  const [event] = await stopped;
  assert.deepEqual(event, { fatal: true, reason: "fatal gateway" });
  assert.equal(releases, 1);
  assert.equal(flushes, 1);
  await relay.stop();
  assert.equal(releases, 1);
  assert.equal(flushes, 1);
});
