import { app, BrowserWindow, ipcMain, shell } from "electron";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startRelay, validateConfig } from "../src/relay.js";

const here = dirname(fileURLToPath(import.meta.url));
let windowRef = null;
let runningRelay = null;
let quitting = false;

function configPath() {
  return join(app.getPath("userData"), "config.json");
}

function defaultConfig() {
  return {
    token: "",
    webhookUrl: "",
    channels: {},
    inStockOnly: true,
    dedupSeconds: 3600,
    brand: "Restock Relay",
  };
}

async function readConfig() {
  const path = configPath();
  if (!existsSync(path)) return defaultConfig();
  try {
    return { ...defaultConfig(), ...JSON.parse(await readFile(path, "utf8")) };
  } catch (err) {
    throw new Error(`Could not read settings: ${err.message}`);
  }
}

async function saveConfig(config) {
  const { config: clean, errors } = validateConfig(config);
  if (errors.length) throw new Error(errors.join("\n"));
  await mkdir(dirname(configPath()), { recursive: true });
  await writeFile(configPath(), JSON.stringify(clean, null, 2), "utf8");
  return clean;
}

function send(channel, payload) {
  if (windowRef && !windowRef.isDestroyed()) windowRef.webContents.send(channel, payload);
}

function logger() {
  const emit = (level) => (...parts) => {
    const text = parts.map((part) => part instanceof Error ? part.message : String(part)).join(" ");
    send("relay:log", { level, text, timestamp: new Date().toISOString() });
    console[level === "warn" ? "warn" : level === "error" ? "error" : "log"](text);
  };
  return { log: emit("info"), warn: emit("warn"), error: emit("error") };
}

async function stopRelay() {
  if (!runningRelay) return;
  const relay = runningRelay;
  runningRelay = null;
  await relay.stop();
  send("relay:status", { running: false });
}

function createWindow() {
  windowRef = new BrowserWindow({
    width: 940,
    height: 760,
    minWidth: 760,
    minHeight: 620,
    title: "Restock Relay",
    backgroundColor: "#111827",
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(here, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  windowRef.loadFile(join(here, "renderer", "index.html"));
  windowRef.on("close", (event) => {
    if (!quitting && runningRelay) {
      event.preventDefault();
      windowRef.hide();
    }
  });
}

ipcMain.handle("config:load", async () => ({ config: await readConfig(), path: configPath() }));
ipcMain.handle("config:save", async (_event, config) => ({ config: await saveConfig(config), path: configPath() }));
ipcMain.handle("config:open-folder", async () => shell.openPath(dirname(configPath())));
ipcMain.handle("relay:status", async () => ({ running: Boolean(runningRelay) }));
ipcMain.handle("relay:start", async (_event, config) => {
  if (runningRelay) return { running: true };
  const saved = await saveConfig(config);
  runningRelay = await startRelay(saved, logger());
  send("relay:status", { running: true });
  return { running: true };
});
ipcMain.handle("relay:stop", async () => {
  await stopRelay();
  return { running: false };
});

app.whenReady().then(() => {
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else windowRef?.show();
  });
});

app.on("before-quit", async (event) => {
  if (quitting) return;
  quitting = true;
  if (runningRelay) {
    event.preventDefault();
    await stopRelay();
    app.quit();
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin" && !runningRelay) app.quit();
});
