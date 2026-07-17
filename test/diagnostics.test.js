import test from "node:test";
import assert from "node:assert/strict";
import { createDiagnosticsRecorder } from "../src/diagnostics.js";
import { registerSecrets } from "../src/redact.js";

test("diagnostics are bounded and redact credentials and webhook URLs", () => {
  const token = "diagnostic-user-token-secret";
  const webhook = "https://discord.com/api/webhooks/123456789012345678/diagnostic-webhook-secret";
  registerSecrets(token, webhook);
  const recorder = createDiagnosticsRecorder({ version: "1.1.0", buildId: "test" }, { maxLogs: 10, maxEvents: 10 });

  for (let index = 0; index < 15; index += 1) {
    recorder.addLog({ text: `${token} ${webhook} log-${index}` });
    recorder.addEvent({ type: "message-received", index, sourceMessageWebhook: true });
  }

  const bundle = recorder.snapshot({ configuration: { watchedChannelCount: 1 } });
  const serialized = JSON.stringify(bundle);
  assert.equal(bundle.logs.length, 10);
  assert.equal(bundle.events.length, 10);
  assert.doesNotMatch(serialized, /diagnostic-user-token-secret|diagnostic-webhook-secret/);
  assert.equal(bundle.privacy.messageContentIncluded, false);
  assert.equal(bundle.events.at(-1).sourceMessageWebhook, true);
});
