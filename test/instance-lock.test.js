import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { acquireAccountLock, accountLockPath } from "../src/instance-lock.js";

test("allows only one process per Discord account and releases cleanly", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "relay-lock-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const first = await acquireAccountLock("token-secret-value", { directory, pid: 111, isProcessAlive: () => true });
  await assert.rejects(
    acquireAccountLock("token-secret-value", { directory, pid: 222, isProcessAlive: () => true }),
    /already connected/,
  );
  await first.release();
  const second = await acquireAccountLock("token-secret-value", { directory, pid: 222, isProcessAlive: () => true });
  await second.release();
});

test("reclaims a stale account lock without writing the token to disk", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "relay-lock-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(directory, { recursive: true });
  const path = accountLockPath("token-secret-value", directory);
  await writeFile(path, JSON.stringify({ pid: 999, createdAt: "old" }), "utf8");
  const lock = await acquireAccountLock("token-secret-value", {
    directory,
    pid: 333,
    isProcessAlive: () => false,
  });
  assert.doesNotMatch(path, /token-secret-value/);
  await lock.release();
});
