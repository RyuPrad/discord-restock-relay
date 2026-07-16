const registeredSecrets = new Set();

function flatten(values) {
  return values.flatMap((value) => Array.isArray(value) ? flatten(value) : [value]);
}

export function registerSecrets(...values) {
  for (const value of flatten(values)) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed.length >= 6) registeredSecrets.add(trimmed);
  }
}

export function redact(value, extraSecrets = []) {
  let text = value instanceof Error ? value.message : String(value ?? "");
  const secrets = new Set(registeredSecrets);
  for (const secret of flatten([extraSecrets])) {
    if (typeof secret === "string" && secret.trim().length >= 6) secrets.add(secret.trim());
  }

  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    text = text.split(secret).join("[REDACTED]");
  }

  return text
    .replace(/https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/[^\s?#]+(?:\?[^\s]*)?/gi, "[REDACTED_WEBHOOK_URL]")
    .replace(/\bAuthorization\s*[:=]\s*[^\s,;]+/gi, "Authorization: [REDACTED]")
    .replace(/\b(session[_ -]?id|resume[_ -]?url)\s*[:=]\s*[^\s,;]+/gi, "$1: [REDACTED]")
    .replace(/\b(?:safeStorage|encrypted)(?::v\d+)?:[A-Za-z0-9+/_=-]{12,}/gi, "[REDACTED_ENCRYPTED]");
}

export function safeError(error, fallback = "Operation failed.") {
  const message = redact(error?.message || error || fallback) || fallback;
  return {
    message,
    ...(Number.isInteger(error?.status) ? { status: error.status } : {}),
    ...(typeof error?.code === "string" ? { code: redact(error.code) } : {}),
    ...(Number.isFinite(error?.retryAfterMs) ? { retryAfterMs: Math.max(0, Math.round(error.retryAfterMs)) } : {}),
  };
}

export function createRedactingLogger(logger = console, extraSecrets = []) {
  const call = (level) => (...parts) => {
    const text = redact(parts.map((part) => part instanceof Error ? part.message : String(part)).join(" "), extraSecrets);
    const fn = level === "error" ? logger.error : level === "warn" ? logger.warn : logger.log;
    fn.call(logger, text);
  };
  return { log: call("log"), warn: call("warn"), error: call("error") };
}
