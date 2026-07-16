/**
 * Minimal read-only Discord Gateway client.
 *
 * IDENTIFY properties are intentionally preserved. This module does not add
 * client fingerprints, build numbers, official-client headers, or other
 * impersonation behavior.
 */
import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { redact, registerSecrets } from "./redact.js";

const GATEWAY_URL = "wss://gateway.discord.gg/?v=10&encoding=json";
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 120_000;
const MAX_CONSECUTIVE_RECONNECTS = 10;
const LOSS_WINDOW_MS = 10 * 60_000;
const MAX_LOSSES_IN_WINDOW = 10;
const INVALID_SESSION_WINDOW_MS = 5 * 60_000;
const MAX_INVALID_SESSIONS_IN_WINDOW = 3;

export const GATEWAY_OP = Object.freeze({
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
});

const INTENTS = Object.freeze({
  GUILDS: 1 << 0,
  GUILD_MESSAGES: 1 << 9,
  MESSAGE_CONTENT: 1 << 15,
});

const FATAL_CLOSE_CODES = new Set([4004, 4013, 4014]);

export function normalizeGatewayUrl(value) {
  try {
    const url = new URL(value || GATEWAY_URL);
    url.searchParams.set("v", "10");
    url.searchParams.set("encoding", "json");
    return url.toString();
  } catch {
    return GATEWAY_URL;
  }
}

function trimWindow(values, cutoff) {
  while (values.length && values[0] <= cutoff) values.shift();
}

export function connectGateway({ token }, dependencies = {}) {
  registerSecrets(token);
  const bus = new EventEmitter();
  bus.on("error", () => {});
  const WebSocketClass = dependencies.WebSocketClass || WebSocket;
  const timers = dependencies.timers || globalThis;
  const random = dependencies.random || Math.random;
  const now = dependencies.now || Date.now;
  const logger = dependencies.logger || console;

  let socket = null;
  let sequence = null;
  let sessionId = null;
  let resumeUrl = null;
  let firstHeartbeatTimer = null;
  let heartbeatInterval = null;
  let reconnectTimer = null;
  let heartbeatAcknowledged = true;
  let stopped = false;
  let reconnectPending = false;
  let consecutiveReconnectAttempts = 0;
  const intentionalClosures = new WeakSet();
  const lossTimes = [];
  const invalidSessionTimes = [];

  let status = {
    state: "connecting",
    reconnectAttempt: 0,
    nextRetryMs: null,
    reason: null,
  };

  function emitStatus(next) {
    status = {
      state: next.state,
      reconnectAttempt: Number(next.reconnectAttempt || 0),
      nextRetryMs: next.nextRetryMs == null ? null : Math.max(0, Math.round(next.nextRetryMs)),
      reason: next.reason == null ? null : redact(next.reason),
    };
    bus.emit("status", { ...status });
  }

  function clearHeartbeatTimers() {
    if (firstHeartbeatTimer) {
      timers.clearTimeout(firstHeartbeatTimer);
      firstHeartbeatTimer = null;
    }
    if (heartbeatInterval) {
      timers.clearInterval(heartbeatInterval);
      heartbeatInterval = null;
    }
  }

  function clearReconnectTimer() {
    if (reconnectTimer) {
      timers.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function closeSocket(code, reason) {
    const current = socket;
    socket = null;
    if (!current) return;
    intentionalClosures.add(current);
    if (current.readyState === WebSocketClass.OPEN || current.readyState === WebSocketClass.CONNECTING) {
      try {
        current.close(code, reason);
      } catch {
        try { current.terminate?.(); } catch { /* ignored */ }
      }
    }
  }

  function fatal(reason, error = null) {
    if (stopped) return;
    stopped = true;
    reconnectPending = false;
    clearReconnectTimer();
    clearHeartbeatTimers();
    closeSocket(4000, "fatal");
    emitStatus({
      state: "fatal",
      reconnectAttempt: consecutiveReconnectAttempts,
      nextRetryMs: null,
      reason,
    });
    const safe = error instanceof Error ? error : new Error(redact(reason));
    bus.emit("fatal", safe);
  }

  function send(target, payload) {
    if (target !== socket || target?.readyState !== WebSocketClass.OPEN) return false;
    target.send(JSON.stringify(payload));
    return true;
  }

  function sendHeartbeat(target) {
    if (target !== socket || stopped || reconnectPending) return;
    if (!heartbeatAcknowledged) {
      logger.warn("[gateway] missed HEARTBEAT_ACK, reconnecting");
      scheduleReconnect("heartbeat_timeout");
      return;
    }
    heartbeatAcknowledged = false;
    send(target, { op: GATEWAY_OP.HEARTBEAT, d: sequence });
  }

  function startHeartbeat(target, intervalMs) {
    clearHeartbeatTimers();
    heartbeatAcknowledged = true;
    const firstDelay = Math.max(0, Math.floor(random() * intervalMs));
    firstHeartbeatTimer = timers.setTimeout(() => {
      firstHeartbeatTimer = null;
      if (target !== socket || stopped || reconnectPending) return;
      sendHeartbeat(target);
      heartbeatInterval = timers.setInterval(() => sendHeartbeat(target), intervalMs);
    }, firstDelay);
  }

  function identify(target) {
    send(target, {
      op: GATEWAY_OP.IDENTIFY,
      d: {
        token,
        intents: INTENTS.GUILDS | INTENTS.GUILD_MESSAGES | INTENTS.MESSAGE_CONTENT,
        properties: {
          os: "windows",
          browser: "Chrome",
          device: "Chrome",
        },
      },
    });
  }

  function resume(target) {
    send(target, {
      op: GATEWAY_OP.RESUME,
      d: { token, session_id: sessionId, seq: sequence },
    });
  }

  function calculateBackoff(attempt) {
    const exponential = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * (2 ** Math.max(0, attempt - 1)));
    const jitter = Math.floor(random() * Math.min(1_000, Math.max(1, exponential * 0.25)));
    return Math.min(BACKOFF_MAX_MS, exponential + jitter);
  }

  function recordConnectionLoss() {
    const timestamp = now();
    lossTimes.push(timestamp);
    trimWindow(lossTimes, timestamp - LOSS_WINDOW_MS);
    return lossTimes.length;
  }

  function recordInvalidSession() {
    const timestamp = now();
    invalidSessionTimes.push(timestamp);
    trimWindow(invalidSessionTimes, timestamp - INVALID_SESSION_WINDOW_MS);
    return invalidSessionTimes.length;
  }

  function scheduleReconnect(reason, options = {}) {
    if (stopped || reconnectPending) return;

    const losses = recordConnectionLoss();
    if (losses >= MAX_LOSSES_IN_WINDOW) {
      fatal("Gateway connection was lost 10 times within 10 minutes. Manual restart required.");
      return;
    }

    if (consecutiveReconnectAttempts >= MAX_CONSECUTIVE_RECONNECTS) {
      fatal("Gateway failed to reach READY or RESUMED after 10 reconnect attempts. Manual restart required.");
      return;
    }

    reconnectPending = true;
    clearHeartbeatTimers();
    clearReconnectTimer();
    closeSocket(4000, "reconnecting");

    consecutiveReconnectAttempts += 1;
    const delay = options.delayMs == null
      ? calculateBackoff(consecutiveReconnectAttempts)
      : Math.max(0, Math.round(options.delayMs));

    bus.emit("drop", redact(reason));
    emitStatus({
      state: "reconnecting",
      reconnectAttempt: consecutiveReconnectAttempts,
      nextRetryMs: delay,
      reason,
    });

    reconnectTimer = timers.setTimeout(() => {
      reconnectTimer = null;
      reconnectPending = false;
      open(true);
    }, delay);
  }

  function markReady(state) {
    consecutiveReconnectAttempts = 0;
    reconnectPending = false;
    clearReconnectTimer();
    emitStatus({ state: "connected", reconnectAttempt: 0, nextRetryMs: null, reason: null });
    bus.emit("ready", state);
  }

  function handleDispatch(target, payload) {
    const { t, s, d } = payload;
    sequence = s ?? sequence;

    if (t === "READY") {
      sessionId = d.session_id;
      resumeUrl = normalizeGatewayUrl(d.resume_gateway_url || GATEWAY_URL);
      logger.log("[gateway] READY");
      markReady("READY");
    } else if (t === "RESUMED") {
      logger.log("[gateway] RESUMED");
      markReady("RESUMED");
    } else if (t === "MESSAGE_CREATE") {
      bus.emit("message", d);
    }
  }

  function handleMessage(target, raw) {
    if (target !== socket || stopped) return;
    let payload;
    try {
      payload = JSON.parse(raw.toString());
    } catch {
      logger.warn("[gateway] dropped non-JSON frame");
      return;
    }

    switch (payload.op) {
      case GATEWAY_OP.DISPATCH:
        handleDispatch(target, payload);
        break;
      case GATEWAY_OP.HELLO:
        startHeartbeat(target, payload.d.heartbeat_interval);
        if (sessionId && sequence !== null) resume(target);
        else identify(target);
        break;
      case GATEWAY_OP.HEARTBEAT_ACK:
        heartbeatAcknowledged = true;
        break;
      case GATEWAY_OP.HEARTBEAT:
        heartbeatAcknowledged = false;
        send(target, { op: GATEWAY_OP.HEARTBEAT, d: sequence });
        break;
      case GATEWAY_OP.RECONNECT:
        scheduleReconnect("server_requested");
        break;
      case GATEWAY_OP.INVALID_SESSION: {
        const count = recordInvalidSession();
        if (count >= MAX_INVALID_SESSIONS_IN_WINDOW) {
          fatal("Discord returned 3 invalid-session responses within 5 minutes. Manual restart required.");
          break;
        }
        if (!payload.d) {
          sessionId = null;
          sequence = null;
          resumeUrl = null;
        }
        const delayMs = 1_000 + Math.floor(random() * 4_001);
        scheduleReconnect(payload.d ? "invalid_session_resumable" : "invalid_session_non_resumable", { delayMs });
        break;
      }
      default:
        break;
    }
  }

  function handleClose(target, code, reasonBuffer) {
    if (target !== socket) {
      intentionalClosures.delete(target);
      return;
    }
    clearHeartbeatTimers();
    const intentional = intentionalClosures.has(target);
    intentionalClosures.delete(target);
    if (target === socket) socket = null;
    if (stopped || intentional || reconnectPending) return;

    const reason = reasonBuffer?.toString() || "no reason";
    logger.warn(`[gateway] closed: code=${code} reason=${redact(reason)}`);
    if (FATAL_CLOSE_CODES.has(code)) {
      fatal(`Discord closed the Gateway with fatal code ${code}. Manual restart required.`);
      return;
    }
    scheduleReconnect(`unexpected_close_${code}`);
  }

  function handleError(target, error) {
    if (target !== socket || stopped) return;
    bus.emit("error", new Error(redact(error?.message || "Gateway socket error.")));
  }

  function open(isReconnect = false) {
    if (stopped) return;
    clearReconnectTimer();
    if (socket) closeSocket(4000, "superseded");

    emitStatus({
      state: isReconnect ? "reconnecting" : "connecting",
      reconnectAttempt: isReconnect ? consecutiveReconnectAttempts : 0,
      nextRetryMs: null,
      reason: isReconnect ? "opening_socket" : null,
    });

    const target = new WebSocketClass(normalizeGatewayUrl(resumeUrl || GATEWAY_URL));
    socket = target;

    target.on("open", () => {
      if (target !== socket || stopped) return;
      logger.log("[gateway] socket open, awaiting HELLO");
    });
    target.on("message", (raw) => handleMessage(target, raw));
    target.on("close", (code, reason) => handleClose(target, code, reason));
    target.on("error", (error) => handleError(target, error));
  }

  bus.getStatus = () => ({ ...status });
  bus.shutdown = () => {
    if (stopped && status.state !== "fatal") return;
    stopped = true;
    reconnectPending = false;
    clearReconnectTimer();
    clearHeartbeatTimers();
    closeSocket(1000, "shutdown");
    if (status.state !== "fatal") {
      emitStatus({ state: "stopped", reconnectAttempt: 0, nextRetryMs: null, reason: null });
    }
  };

  open(false);
  return bus;
}
