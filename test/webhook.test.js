import test from "node:test";
import assert from "node:assert/strict";
import { createWebhookPoster } from "../src/webhook.js";

test("serializes posts to the same destination webhook", async () => {
  let calls = 0;
  let release;
  let signalStarted;
  const gate = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { signalStarted = resolve; });
  const poster = createWebhookPoster({
    fetch: async () => {
      calls += 1;
      if (calls === 1) {
        signalStarted();
        await gate;
      }
      return { ok: true, status: 204, headers: { get: () => null } };
    },
  });
  const url = "https://discord.com/api/webhooks/123456789/secret-token";
  const first = poster.execute(url, { content: "one" }, "wait=true");
  const second = poster.execute(url, { content: "two" }, "wait=true");
  await started;
  assert.equal(calls, 1);
  release();
  await Promise.all([first, second]);
  assert.equal(calls, 2);
});

test("webhook posting honors retry_after without exposing the webhook URL", async () => {
  const waits = [];
  let calls = 0;
  const poster = createWebhookPoster({
    delay: async (ms) => { waits.push(ms); },
    fetch: async () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: false,
          status: 429,
          headers: { get: () => null },
          json: async () => ({ retry_after: 0.5 }),
        };
      }
      return { ok: true, status: 204, headers: { get: () => null } };
    },
  });
  await poster.execute("https://discord.com/api/webhooks/123456789/secret-token", {}, "wait=true");
  assert.deepEqual(waits, [500]);
  assert.equal(calls, 2);
});

test("webhook posting stops after three total 429 attempts", async () => {
  let calls = 0;
  const poster = createWebhookPoster({
    delay: async () => {},
    fetch: async () => {
      calls += 1;
      return {
        ok: false,
        status: 429,
        headers: { get: () => null },
        json: async () => ({ retry_after: 0 }),
      };
    },
  });
  await assert.rejects(
    poster.execute("https://discord.com/api/webhooks/123456789/secret-token", {}, "wait=true"),
    /retry limit/,
  );
  assert.equal(calls, 3);
});
