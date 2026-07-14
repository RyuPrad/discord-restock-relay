const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("relayApp", {
  loadConfig: () => ipcRenderer.invoke("config:load"),
  saveConfig: (config) => ipcRenderer.invoke("config:save", config),
  openConfigFolder: () => ipcRenderer.invoke("config:open-folder"),
  getStatus: () => ipcRenderer.invoke("relay:status"),
  start: (config) => ipcRenderer.invoke("relay:start", config),
  stop: () => ipcRenderer.invoke("relay:stop"),
  onLog: (callback) => ipcRenderer.on("relay:log", (_event, entry) => callback(entry)),
  onStatus: (callback) => ipcRenderer.on("relay:status", (_event, status) => callback(status)),
});
