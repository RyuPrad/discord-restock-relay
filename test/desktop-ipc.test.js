import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("renderer REST bridge is token-free and recent history is explicit-only", async () => {
  const preload = await readFile(new URL("../desktop/preload.cjs", import.meta.url), "utf8");
  const renderer = await readFile(new URL("../desktop/renderer/app.js", import.meta.url), "utf8");
  assert.doesNotMatch(preload, /listGuilds:\s*\(token\)|listChannels:\s*\(token|listTestMessages:\s*\(token/);
  assert.match(preload, /listGuilds:\s*\(\)\s*=>/);
  assert.match(preload, /listTestMessages:\s*\(channelId, limit\)\s*=>/);
  assert.doesNotMatch(renderer, /setTimeout\([^)]*checkToken|await\s+loadTestMessages\(\)\s*;\s*\}\)\);/s);
  assert.match(renderer, /testLoadBtn.*loadTestMessages/s);
  assert.match(renderer, /testChannelSelect.*clearTestMessages/s);
});
