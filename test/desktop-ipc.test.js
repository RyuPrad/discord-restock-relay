import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("renderer REST bridge is token-free and recent history is explicit-only", async () => {
  const preload = await readFile(new URL("../desktop/preload.cjs", import.meta.url), "utf8");
  const renderer = await readFile(new URL("../desktop/renderer/app.js", import.meta.url), "utf8");
  const html = await readFile(new URL("../desktop/renderer/index.html", import.meta.url), "utf8");
  assert.doesNotMatch(preload, /listGuilds:\s*\(token\)|listChannels:\s*\(token|listTestMessages:\s*\(token/);
  assert.match(preload, /listGuilds:\s*\(\)\s*=>/);
  assert.match(preload, /listTestMessages:\s*\(channelId, limit\)\s*=>/);
  assert.doesNotMatch(renderer, /setTimeout\([^)]*checkToken|await\s+loadTestMessages\(\)\s*;\s*\}\)\);/s);
  assert.match(renderer, /testLoadBtn.*loadTestMessages/s);
  assert.match(renderer, /testChannelSelect.*clearTestMessages/s);
  assert.match(preload, /saveDestination:.*destination:set/);
  assert.match(preload, /removeDestination:.*destination:remove/);
  assert.match(renderer, /watchChannelDestinations/);
  assert.match(renderer, /saveDestination\(name, url\)/);
  assert.match(renderer, /createWebhook\(channelId, fields\.brand\.value.*destinationName/s);
  assert.match(preload, /listAllWebhooks:.*webhook:list-all/);
  assert.match(preload, /deleteWebhook:.*webhook:delete/);
  assert.match(renderer, /Delete from Discord/);
  assert.match(preload, /exportDiagnostics:.*diagnostics:export/);
  assert.match(html, /Export diagnostics/);
  assert.match(renderer, /buildInfo/);
});
