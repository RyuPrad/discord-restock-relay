import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createDesktopConfigStore } from "../src/desktop-config.js";

function fakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(`encrypted:${value}`, "utf8"),
    decryptString: (buffer) => buffer.toString("utf8").replace(/^encrypted:/, ""),
  };
}

test("migrates plaintext credentials atomically and never returns them publicly", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "relay-config-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filePath = join(directory, "config.json");
  await writeFile(filePath, JSON.stringify({
    token: "token-secret-value",
    webhookUrl: "https://discord.com/api/webhooks/123456789/webhook-secret",
    channels: { "123456789012345678": "Alerts" },
  }), "utf8");

  const store = createDesktopConfigStore({ filePath, safeStorage: fakeSafeStorage() });
  const publicConfig = await store.load();
  assert.equal(publicConfig.tokenSaved, true);
  assert.equal(publicConfig.webhookSaved, true);
  assert.equal("token" in publicConfig.config, false);
  assert.equal("webhookUrl" in publicConfig.config, false);

  const disk = await readFile(filePath, "utf8");
  assert.doesNotMatch(disk, /token-secret-value|webhook-secret/);
  assert.match(disk, /safeStorage:v1:/);
});

test("leaves the original plaintext file untouched when migration encryption fails", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "relay-config-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filePath = join(directory, "config.json");
  const original = JSON.stringify({ token: "token-secret-value", webhookUrl: "webhook-secret" }, null, 2);
  await writeFile(filePath, original, "utf8");
  const store = createDesktopConfigStore({
    filePath,
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: () => { throw new Error("encryption failed"); },
      decryptString: () => "",
    },
  });
  await assert.rejects(store.load(), /original settings file was left unchanged/);
  assert.equal(await readFile(filePath, "utf8"), original);
});

test("Forget account removes only the token and account identity", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "relay-config-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filePath = join(directory, "config.json");
  const store = createDesktopConfigStore({ filePath, safeStorage: fakeSafeStorage() });
  await store.load();
  await store.saveSettings({
    token: "token-secret-value",
    webhookUrl: "https://discord.com/api/webhooks/123456789/webhook-secret",
    channels: { "123456789012345678": "Alerts" },
  });
  await store.setToken("token-secret-value", { userId: "1", username: "Relay User" });
  const result = await store.forgetAccount();
  assert.equal(result.tokenSaved, false);
  assert.equal(result.webhookSaved, true);
  assert.deepEqual(result.config.channels, { "123456789012345678": "Alerts" });
  assert.equal(result.account, null);
});

test("secure-storage fallback keeps new credentials in memory only and preserves locked encrypted blobs", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "relay-config-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filePath = join(directory, "config.json");
  const lockedToken = "safeStorage:v1:TE9DS0VEX1RPS0VO";
  const lockedWebhook = "safeStorage:v1:TE9DS0VEX1dFQkhPT0s=";
  await writeFile(filePath, JSON.stringify({
    encryptedToken: lockedToken,
    encryptedWebhookUrl: lockedWebhook,
    channels: { "123456789012345678": "Alerts" },
  }), "utf8");

  const store = createDesktopConfigStore({
    filePath,
    safeStorage: { isEncryptionAvailable: () => false },
  });
  const loaded = await store.load();
  assert.equal(loaded.tokenSaved, true);
  assert.equal(loaded.tokenAvailable, false);

  const saved = await store.saveSettings({
    token: "session-token-value",
    webhookUrl: "https://discord.com/api/webhooks/123456789/session-webhook",
  });
  assert.equal(saved.tokenSessionOnly, true);
  assert.equal(saved.webhookSessionOnly, true);
  assert.equal(store.getFullConfig().token, "session-token-value");

  const disk = JSON.parse(await readFile(filePath, "utf8"));
  assert.equal(disk.encryptedToken, lockedToken);
  assert.equal(disk.encryptedWebhookUrl, lockedWebhook);
  assert.doesNotMatch(JSON.stringify(disk), /session-token-value|session-webhook/);
});

test("stores multiple named destinations encrypted and exposes only their names", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "relay-config-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filePath = join(directory, "config.json");
  const store = createDesktopConfigStore({ filePath, safeStorage: fakeSafeStorage() });
  await store.load();
  await store.setDestination("Pokemon", "https://discord.com/api/webhooks/111111111/pokemon-secret");
  await store.setDestination("One Piece", "https://discord.com/api/webhooks/222222222/one-piece-secret");

  const publicConfig = store.getPublicConfig();
  assert.deepEqual(publicConfig.destinationNames, ["Pokemon", "One Piece"]);
  assert.equal(publicConfig.webhookAvailable, true);
  assert.equal("destinations" in publicConfig.config, false);
  assert.deepEqual(store.getFullConfig().destinations, {
    Pokemon: "https://discord.com/api/webhooks/111111111/pokemon-secret",
    "One Piece": "https://discord.com/api/webhooks/222222222/one-piece-secret",
  });
  assert.equal("webhookUrl" in store.getFullConfig(), false);

  const disk = await readFile(filePath, "utf8");
  assert.doesNotMatch(disk, /pokemon-secret|one-piece-secret/);
  assert.match(disk, /encryptedDestinations/);

  await store.removeDestination("Pokemon");
  assert.deepEqual(store.getPublicConfig().destinationNames, ["One Piece"]);
});

test("deleting a Discord webhook removes matching local destinations and channel routes", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "relay-config-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filePath = join(directory, "config.json");
  const store = createDesktopConfigStore({ filePath, safeStorage: fakeSafeStorage() });
  await store.load();
  await store.setDestination("Pokemon", "https://discord.com/api/webhooks/111111111/pokemon-secret");
  await store.setDestination("Other", "https://discord.com/api/webhooks/222222222/other-secret");
  await store.saveSettings({
    channels: {
      "123456789012345678": { label: "Pokemon alerts", destinations: ["Pokemon", "Other"] },
    },
  });

  const result = await store.removeDestinationsByWebhookId("111111111");
  assert.deepEqual(result.removedDestinationNames, ["Pokemon"]);
  assert.deepEqual(result.destinationNames, ["Other"]);
  assert.deepEqual(result.config.channels, {
    "123456789012345678": { label: "Pokemon alerts", destinations: ["Other"] },
  });
});
