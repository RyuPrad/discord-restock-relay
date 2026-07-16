import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { connectGateway, GATEWAY_OP } from "../src/gateway.js";

class FakeWebSocket extends EventEmitter {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  static instances = [];

  constructor(url) {
    super();
    this.url = url;
    this.readyState = FakeWebSocket.CONNECTING;
    this.sent = [];
    FakeWebSocket.instances.push(this);
  }

  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.emit("open");
  }

  frame(payload) {
    this.emit("message", Buffer.from(JSON.stringify(payload)));
  }

  send(value) {
    this.sent.push(JSON.parse(value));
  }

  close(code, reason) {
    this.readyState = FakeWebSocket.CLOSED;
    this.emit("close", code, Buffer.from(reason || ""));
  }
}

function fakeTimers() {
  let nextId = 1;
  const timeouts = new Map();
  const intervals = new Map();
  return {
    timeouts,
    intervals,
    setTimeout(fn, ms) {
      const id = nextId++;
      timeouts.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) { timeouts.delete(id); },
    setInterval(fn, ms) {
      const id = nextId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) { intervals.delete(id); },
    runNextTimeout() {
      const [id, timer] = timeouts.entries().next().value || [];
      assert.ok(timer, "expected a pending timeout");
      timeouts.delete(id);
      timer.fn();
      return timer.ms;
    },
  };
}

function quietLogger() {
  return { log() {}, warn() {}, error() {} };
}

test.beforeEach(() => {
  FakeWebSocket.instances = [];
});

test("preserves IDENTIFY properties and uses opcode 6 for RESUME", () => {
  const timers = fakeTimers();
  const gateway = connectGateway(
    { token: "token-secret-value" },
    { WebSocketClass: FakeWebSocket, timers, random: () => 0, logger: quietLogger() },
  );

  const first = FakeWebSocket.instances[0];
  first.open();
  first.frame({ op: GATEWAY_OP.HELLO, d: { heartbeat_interval: 45_000 } });
  assert.deepEqual(first.sent[0], {
    op: GATEWAY_OP.IDENTIFY,
    d: {
      token: "token-secret-value",
      intents: (1 << 0) | (1 << 9) | (1 << 15),
      properties: { os: "windows", browser: "Chrome", device: "Chrome" },
    },
  });

  first.frame({
    op: GATEWAY_OP.DISPATCH,
    t: "READY",
    s: 42,
    d: { session_id: "session-secret", resume_gateway_url: "wss://resume.example" },
  });
  first.emit("close", 1006, Buffer.from("network"));
  timers.runNextTimeout();

  const second = FakeWebSocket.instances[1];
  second.open();
  second.frame({ op: GATEWAY_OP.HELLO, d: { heartbeat_interval: 45_000 } });
  assert.equal(second.sent[0].op, 6);
  assert.deepEqual(second.sent[0].d, {
    token: "token-secret-value",
    session_id: "session-secret",
    seq: 42,
  });
  gateway.shutdown();
});

test("answers a server heartbeat request immediately", () => {
  const gateway = connectGateway(
    { token: "token-secret-value" },
    { WebSocketClass: FakeWebSocket, timers: fakeTimers(), random: () => 0.5, logger: quietLogger() },
  );
  const socket = FakeWebSocket.instances[0];
  socket.open();
  socket.frame({ op: GATEWAY_OP.HELLO, d: { heartbeat_interval: 10_000 } });
  socket.frame({ op: GATEWAY_OP.HEARTBEAT, d: null });
  assert.equal(socket.sent.at(-1).op, GATEWAY_OP.HEARTBEAT);
  gateway.shutdown();
});

test("fatal close codes stop reconnecting and expose the exact status shape", async () => {
  const gateway = connectGateway(
    { token: "token-secret-value" },
    { WebSocketClass: FakeWebSocket, timers: fakeTimers(), logger: quietLogger() },
  );
  const fatalEvent = once(gateway, "fatal");
  FakeWebSocket.instances[0].emit("close", 4004, Buffer.from("bad token"));
  await fatalEvent;
  assert.deepEqual(Object.keys(gateway.getStatus()).sort(), ["nextRetryMs", "reason", "reconnectAttempt", "state"]);
  assert.equal(gateway.getStatus().state, "fatal");
  assert.equal(FakeWebSocket.instances.length, 1);
});

test("three invalid sessions in five minutes trip the circuit breaker", async () => {
  const timers = fakeTimers();
  const gateway = connectGateway(
    { token: "token-secret-value" },
    { WebSocketClass: FakeWebSocket, timers, random: () => 0, now: () => 1_000, logger: quietLogger() },
  );

  for (let index = 0; index < 2; index += 1) {
    const socket = FakeWebSocket.instances[index];
    socket.open();
    socket.frame({ op: GATEWAY_OP.INVALID_SESSION, d: false });
    assert.equal(timers.runNextTimeout(), 1_000);
  }

  const fatalEvent = once(gateway, "fatal");
  const third = FakeWebSocket.instances[2];
  third.open();
  third.frame({ op: GATEWAY_OP.INVALID_SESSION, d: false });
  await fatalEvent;
  assert.equal(gateway.getStatus().state, "fatal");
});
