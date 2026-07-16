import test from "node:test";
import assert from "node:assert/strict";
import { RequestScheduler } from "../src/request-scheduler.js";
import { createDiscordApi } from "../src/discord-api.js";

test("serializes requests on the same normalized route", async () => {
  const scheduler = new RequestScheduler();
  let active = 0;
  let maximum = 0;
  let releaseFirst;
  let signalStarted;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const started = new Promise((resolve) => { signalStarted = resolve; });

  const first = scheduler.schedule("GET /channels/:channel/messages", async () => {
    active += 1;
    maximum = Math.max(maximum, active);
    signalStarted();
    await firstGate;
    active -= 1;
  });
  const second = scheduler.schedule("GET /channels/:channel/messages", async () => {
    active += 1;
    maximum = Math.max(maximum, active);
    active -= 1;
  });

  await started;
  assert.equal(active, 1);
  releaseFirst();
  await Promise.all([first, second]);
  assert.equal(maximum, 1);
});

test("Discord REST honors retry_after and retries a 429 at most as configured", async () => {
  const waits = [];
  let calls = 0;
  const api = createDiscordApi({
    delay: async (ms) => { waits.push(ms); },
    fetch: async () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: false,
          status: 429,
          headers: { get: () => null },
          json: async () => ({ retry_after: 0.25, global: false }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({ id: "1", username: "relay" }),
      };
    },
  });

  const result = await api.verifyToken("token-secret-value");
  assert.equal(result.valid, true);
  assert.equal(calls, 2);
  assert.deepEqual(waits, [250]);
});

test("Discord REST errors never include response bodies or credentials", async () => {
  const api = createDiscordApi({
    fetch: async () => ({
      ok: false,
      status: 400,
      headers: { get: () => null },
      json: async () => ({ code: 50035, message: "raw body token-secret-value" }),
    }),
  });
  const result = await api.verifyToken("token-secret-value");
  assert.equal(result.valid, false);
  assert.doesNotMatch(result.reason, /raw body|token-secret-value/);
  assert.equal(result.status, 400);
});

test("Discord REST stops after three total 429 attempts", async () => {
  let calls = 0;
  const api = createDiscordApi({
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
  const result = await api.verifyToken("token-secret-value");
  assert.equal(result.valid, false);
  assert.equal(result.status, 429);
  assert.equal(calls, 3);
});
