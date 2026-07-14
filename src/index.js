import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { cleanConfig, startRelay } from "./relay.js";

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

  return cleanConfig(JSON.parse(raw));
}

async function main() {
  const relay = await startRelay(await loadConfig(), console);

  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, async () => {
      console.log(`\n[relay] ${sig} received`);
      await relay.stop();
      process.exit(0);
    });
  }
}

main().catch((err) => {
  console.error("Fatal:", err.message || err);
  process.exit(1);
});
