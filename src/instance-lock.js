import { createHash } from "node:crypto";
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

export const DEFAULT_LOCK_DIRECTORY = join(tmpdir(), "discord-restock-relay-locks");

export function tokenDigest(token) {
  return createHash("sha256").update(String(token)).digest("hex");
}

export function accountLockPath(token, directory = DEFAULT_LOCK_DIRECTORY) {
  return join(directory, `${tokenDigest(token)}.lock`);
}

export function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    return true;
  }
}

export async function acquireAccountLock(token, options = {}) {
  const directory = options.directory || DEFAULT_LOCK_DIRECTORY;
  const pid = options.pid ?? process.pid;
  const now = options.now || Date.now;
  const isAlive = options.isProcessAlive || processIsAlive;
  const path = accountLockPath(token, directory);
  const record = { pid, createdAt: new Date(now()).toISOString() };

  await mkdir(directory, { recursive: true });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let handle;
    try {
      handle = await open(path, "wx", 0o600);
      await handle.writeFile(JSON.stringify(record), "utf8");
      await handle.close();
      handle = null;

      let released = false;
      return {
        path,
        async release() {
          if (released) return;
          released = true;
          try {
            const current = JSON.parse(await readFile(path, "utf8"));
            if (current.pid === record.pid && current.createdAt === record.createdAt) {
              await unlink(path);
            }
          } catch (error) {
            if (error?.code !== "ENOENT") throw error;
          }
        },
      };
    } catch (error) {
      if (handle) await handle.close().catch(() => undefined);
      if (error?.code !== "EEXIST") throw error;

      let existing;
      try {
        existing = JSON.parse(await readFile(path, "utf8"));
      } catch (readError) {
        if (readError?.code === "ENOENT") continue;
        throw new Error("Account lock exists but could not be verified safely.");
      }

      const alive = isAlive(existing?.pid);
      if (alive === false) {
        await unlink(path).catch((unlinkError) => {
          if (unlinkError?.code !== "ENOENT") throw unlinkError;
        });
        continue;
      }

      throw new Error("This Discord account is already connected by another Restock Relay process.");
    }
  }

  throw new Error("Could not acquire the account lock safely.");
}
