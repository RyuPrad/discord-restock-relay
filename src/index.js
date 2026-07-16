import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { cleanConfig, startRelay } from "./relay.js";
import { redact, registerSecrets } from "./redact.js";

let activeRelay = null;
let crashing = false;

async function crashExit(label, error) {
  if (crashing) return;
  crashing = true;
  console.error(`[fatal] ${label}:`, redact(error?.message || error));
  await activeRelay?.stop().catch(() => undefined);
  process.exit(1);
}

process.on("uncaughtException", (error) => { void crashExit("uncaught exception", error); });
process.on("unhandledRejection", (reason) => { void crashExit("unhandled rejection", reason); });

const defaultConfigPath = new URL("../config.json", import.meta.url);

async function loadConfig() {
  const configPath = process.env.RELAY_CONFIG_PATH
    ? pathToFileURL(resolve(process.env.RELAY_CONFIG_PATH))
    : defaultConfigPath;

  let raw;
  try {
    raw = await readFile(configPath, "utf8");
  } catch {
    console.error(`ERROR: config file not found: ${configPath.pathname}`);
    console.error("Copy config.example.json to config.json and fill in your values.");
    process.exit(1);
  }

  const config = cleanConfig(JSON.parse(raw));
  if (process.env.RELAY_TOKEN) config.token = process.env.RELAY_TOKEN;
  if (process.env.RELAY_WEBHOOK_URL) config.webhookUrl = process.env.RELAY_WEBHOOK_URL;
  registerSecrets(config.token, config.webhookUrl);
  return config;
}

async function main() {
  const relay = await startRelay(await loadConfig(), console);
  activeRelay = relay;
  let shuttingDown = false;

  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`\n[relay] ${sig} received`);
      await relay.stop();
      activeRelay = null;
      process.exit(0);
    });
  }
}

main().catch((err) => {
  console.error("Fatal:", redact(err?.message || err));
  process.exit(1);
});
