const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("relayApp", {
  loadConfig: () => ipcRenderer.invoke("config:load"),
  saveConfig: (config) => ipcRenderer.invoke("config:save", config),
  openConfigFolder: () => ipcRenderer.invoke("config:open-folder"),
  getStatus: () => ipcRenderer.invoke("relay:status"),
  start: (config) => ipcRenderer.invoke("relay:start", config),
  stop: () => ipcRenderer.invoke("relay:stop"),
  loginDiscord: () => ipcRenderer.invoke("auth:login"),
  verifyToken: (token) => ipcRenderer.invoke("auth:verify", token),
  listGuilds: (token) => ipcRenderer.invoke("webhook:list-guilds", token),
  listWebhookGuilds: (token) => ipcRenderer.invoke("webhook:list-eligible-guilds", token),
  listChannels: (token, guildId) => ipcRenderer.invoke("webhook:list-channels", token, guildId),
  createWebhook: (token, channelId, name) => ipcRenderer.invoke("webhook:create", token, channelId, name),
  listExistingWebhooks: (token, channelId) => ipcRenderer.invoke("webhook:list-existing", token, channelId),
  listTestMessages: (token, channelId, limit) => ipcRenderer.invoke("test:list-messages", token, channelId, limit),
  replayTestMessage: (config, channelId, messageId) => ipcRenderer.invoke("test:replay-message", config, channelId, messageId),
  onLog: (callback) => ipcRenderer.on("relay:log", (_event, entry) => callback(entry)),
  onStatus: (callback) => ipcRenderer.on("relay:status", (_event, status) => callback(status)),
});
