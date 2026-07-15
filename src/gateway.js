/**
 * gateway.js — minimal read-only Discord gateway client.
 *
 * Opens a WebSocket to wss://gateway.discord.gg/?v=10&encoding=json, performs the
 * HELLO / IDENTIFY / RESUME / HEARTBEAT dance, and emits raw MESSAGE_CREATE payloads
 * for the caller to filter on.
 *
 * No REST client, no send capability. By construction this can only *listen*.
 */
import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import WebSocket from "ws";

const GATEWAY_URL = "wss://gateway.discord.gg/?v=10&encoding=json";

// Opcodes (Discord gateway)
const OP = {
  DISPATCH: 0, // server → us: events
  HEARTBEAT: 1, // bidirectional
  IDENTIFY: 2, // us → server
  RESUME: 3, // us → server
  RECONNECT: 7, // server → us: drop & reconnect
  INVALID_SESSION: 9, // server → us
  HELLO: 10, // server → us
  HEARTBEAT_ACK: 11, // server → us
};

// Backoff for reconnects (ms). Caps at ~2 min.
const BACKOFF_BASE = 1000;
const BACKOFF_MAX = 120000;

// Gateway intent bits needed to receive guild channel messages and their
// visible content. The previous implementation only requested bit 15, which
// is MESSAGE_CONTENT, but omitted GUILD_MESSAGES (bit 9).
const INTENTS = {
  GUILDS: 1 << 0,
  GUILD_MESSAGES: 1 << 9,
  MESSAGE_CONTENT: 1 << 15,
};

/**
 * @param {{ token: string }} opts
 * @returns {EventEmitter} emits:
 *   - "message"  (payload)  raw MESSAGE_CREATE dispatch payload
 *   - "ready"    ()         connected & identified (or resumed)
 *   - "drop"     (reason)   connection lost / told to reconnect
 *   - "error"    (err)      non-fatal errors (caller decides what to do)
 */
export function connectGateway({ token }) {
  const bus = new EventEmitter();

  let ws = null;
  let seq = null; // last seen sequence number (s)
  let sessionId = null; // for resume
  let resumeUrl = null; // Discord may hand us a faster gateway URL on RESUMED
  let heartbeatTimer = null;
  let ackReceived = true; // gate: don't double-send heartbeats
  let closedByUs = false;
  let stopped = false;
  let reconnectTimer = null;
  let attempt = 0;

  function clearHeartbeat() {
    if (heartbeatTimer) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function backoffMs() {
    const jitter = Math.random() * 500;
    return Math.min(BACKOFF_MAX, BACKOFF_BASE * 2 ** attempt) + jitter;
  }

  function teardown(code, reason) {
    clearHeartbeat();
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      closedByUs = true;
      ws.close(code, reason);
    }
  }

  function reconnect(reason) {
    if (stopped) return;
    bus.emit("drop", reason);
    teardown(4000, "reconnecting");
    attempt += 1;
    const delay = backoffMs();
    console.log(`[gateway] reconnecting in ${Math.round(delay)}ms (attempt ${attempt + 1})`);
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(open, delay);
  }

  function send(payload) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  function startHeartbeat(intervalMs) {
    clearHeartbeat();
    ackReceived = true;
    heartbeatTimer = setInterval(() => {
      if (!ackReceived) {
        // Server didn't ACK our last heartbeat — connection is zombie. Reconnect.
        console.warn("[gateway] missed HEARTBEAT_ACK, forcing reconnect");
        reconnect("heartbeat_timeout");
        return;
      }
      ackReceived = false;
      send({ op: OP.HEARTBEAT, d: seq });
    }, intervalMs);
  }

  function identify() {
    send({
      op: OP.IDENTIFY,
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

  function resume() {
    send({
      op: OP.RESUME,
      d: { token, session_id: sessionId, seq },
    });
  }

  function handleDispatch(payload) {
    const { t, s, d } = payload;
    seq = s ?? seq; // remember last sequence for resume/heartbeat

    switch (t) {
      case "READY":
        sessionId = d.session_id;
        resumeUrl = d.resume_gateway_url || GATEWAY_URL;
        console.log(`[gateway] READY — session ${sessionId}`);
        bus.emit("ready");
        break;
      case "RESUMED":
        console.log("[gateway] RESUMED — caught up on missed events");
        bus.emit("ready");
        break;
      case "MESSAGE_CREATE":
        bus.emit("message", d);
        break;
      default:
        // We don't care about other dispatches.
        break;
    }
  }

  function onMessage(raw) {
    let payload;
    try {
      payload = JSON.parse(raw.toString());
    } catch {
      console.warn("[gateway] dropped non-JSON frame");
      return;
    }

    switch (payload.op) {
      case OP.DISPATCH:
        handleDispatch(payload);
        break;
      case OP.HELLO:
        startHeartbeat(payload.d.heartbeat_interval);
        if (sessionId && seq !== null) {
          // We have a session to resume.
          resume();
        } else {
          identify();
        }
        break;
      case OP.HEARTBEAT_ACK:
        ackReceived = true;
        break;
      case OP.HEARTBEAT:
        // Server wants an immediate heartbeat.
        send({ op: OP.HEARTBEAT, d: seq });
        break;
      case OP.RECONNECT:
        console.log("[gateway] server requested RECONNECT");
        reconnect("server_requested");
        break;
      case OP.INVALID_SESSION:
        // d === true → we may resume; d === false → fresh identify.
        if (payload.d) {
          resume();
        } else {
          sessionId = null;
          seq = null;
          reconnect("invalid_session");
        }
        break;
    }
  }

  function onClose(code, reasonBuf) {
    clearHeartbeat();
    const reason = reasonBuf?.toString() || "(no reason)";
    closedByUs = closedByUs; // keep flag from teardown
    console.warn(`[gateway] closed: code=${code} reason=${reason}`);

    // 4004 = auth failed — do NOT reconnect in a loop.
    // 4014 = disallowed intent(s).
    if (code === 4004 || code === 4014) {
      bus.emit("error", new Error(`fatal close code ${code} — check token/intents`));
      return;
    }

    if (!closedByUs) {
      // Unexpected close → reconnect with backoff.
      reconnect(`unexpected_close_${code}`);
    }
    closedByUs = false; // reset
  }

  function onError(err) {
    bus.emit("error", err);
    // 'ws' emits an 'error' then 'close'; reconnect is handled in onClose.
  }

  function open() {
    if (stopped) return;
    const url = resumeUrl || GATEWAY_URL;
    console.log(`[gateway] opening socket to ${url.replace(/token=.*/, "")}`);
    ws = new WebSocket(url);

    ws.on("open", () => {
      console.log("[gateway] socket open, awaiting HELLO");
    });
    ws.on("message", onMessage);
    ws.on("close", onClose);
    ws.on("error", onError);
    ws.on("ping", () => {
      // respond so the connection isn't dropped; ws auto-pongs, but be explicit.
      if (ws.readyState === WebSocket.OPEN) ws.pong(randomBytes(0));
    });
  }

  open();

  // Return both the event bus and a handle to close cleanly.
  bus.shutdown = () => {
    stopped = true;
    closedByUs = true;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    teardown(1000, "shutdown");
  };
  return bus;
}
