const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("relayApp", {
  loadConfig: () => ipcRenderer.invoke("config:load"),
  saveConfig: (config) => ipcRenderer.invoke("config:save", config),
  openConfigFolder: () => ipcRenderer.invoke("config:open-folder"),
  getStatus: () => ipcRenderer.invoke("relay:status"),
  start: (settings) => ipcRenderer.invoke("relay:start", settings),
  stop: () => ipcRenderer.invoke("relay:stop"),
  loginDiscord: () => ipcRenderer.invoke("auth:login"),
  verifyToken: (token) => ipcRenderer.invoke("auth:verify", token),
  forgetAccount: () => ipcRenderer.invoke("auth:forget"),
  listGuilds: () => ipcRenderer.invoke("webhook:list-guilds"),
  listWebhookGuilds: () => ipcRenderer.invoke("webhook:list-eligible-guilds"),
  listChannels: (guildId) => ipcRenderer.invoke("webhook:list-channels", guildId),
  createWebhook: (channelId, name) => ipcRenderer.invoke("webhook:create", channelId, name),
  listExistingWebhooks: (channelId) => ipcRenderer.invoke("webhook:list-existing", channelId),
  listTestMessages: (channelId, limit) => ipcRenderer.invoke("test:list-messages", channelId, limit),
  clearTestMessages: () => ipcRenderer.invoke("test:clear-cache"),
  replayTestMessage: (settings, channelId, messageId) => ipcRenderer.invoke("test:replay-message", settings, channelId, messageId),
  onLog: (callback) => ipcRenderer.on("relay:log", (_event, entry) => callback(entry)),
  onStatus: (callback) => ipcRenderer.on("relay:status", (_event, status) => callback(status)),
});
