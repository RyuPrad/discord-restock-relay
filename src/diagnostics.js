import { redact } from "./redact.js";

export const DIAGNOSTICS_SCHEMA_VERSION = 1;

function scrub(value) {
  try {
    const serialized = JSON.stringify(value, (_key, item) => typeof item === "bigint" ? item.toString() : item);
    return JSON.parse(redact(serialized));
  } catch {
    return { error: "Diagnostic data could not be serialized safely." };
  }
}

export function createDiagnosticsRecorder(metadata = {}, options = {}) {
  const maxLogs = Math.max(10, Number(options.maxLogs) || 500);
  const maxEvents = Math.max(10, Number(options.maxEvents) || 500);
  const logs = [];
  const events = [];

  function pushBounded(target, value, limit) {
    target.push(scrub(value));
    if (target.length > limit) target.splice(0, target.length - limit);
  }

  return {
    addLog(entry = {}) {
      pushBounded(logs, {
        timestamp: entry.timestamp || new Date().toISOString(),
        level: entry.level || "info",
        text: String(entry.text || ""),
      }, maxLogs);
    },

    addEvent(event = {}) {
      pushBounded(events, {
        timestamp: event.timestamp || new Date().toISOString(),
        ...event,
      }, maxEvents);
    },

    snapshot(details = {}) {
      return scrub({
        schemaVersion: DIAGNOSTICS_SCHEMA_VERSION,
        exportedAt: new Date().toISOString(),
        app: metadata,
        ...details,
        logs: [...logs],
        events: [...events],
        privacy: {
          messageContentIncluded: false,
          webhookUrlsIncluded: false,
          discordTokensIncluded: false,
          fullChannelIdsIncluded: false,
        },
      });
    },
  };
}
