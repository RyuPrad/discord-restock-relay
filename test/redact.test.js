import test from "node:test";
import assert from "node:assert/strict";
import { redact, registerSecrets } from "../src/redact.js";

test("redacts registered credentials, webhook URLs, sessions, and encrypted blobs", () => {
  registerSecrets("token-secret-value");
  const output = redact([
    "token-secret-value",
    "https://discord.com/api/webhooks/123456789/webhook-secret",
    "session_id=secret-session",
    "resume_url=wss://resume.example",
    "safeStorage:v1:QUJDREVGR0hJSktMTU5PUA==",
  ].join(" "));
  assert.doesNotMatch(output, /token-secret-value|webhook-secret|secret-session|resume\.example|QUJDREV/);
});
