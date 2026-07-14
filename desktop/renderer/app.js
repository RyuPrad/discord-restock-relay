const $ = (id) => document.getElementById(id);
const fields = {
  token: $("token"), webhookUrl: $("webhookUrl"), brand: $("brand"),
  dedupSeconds: $("dedupSeconds"), channels: $("channels"), inStockOnly: $("inStockOnly"),
};

function channelsToText(channels = {}) {
  return Object.entries(channels).map(([id, label]) => `${id} | ${label || "Channel"}`).join("\n");
}

function textToChannels(text) {
  const channels = {};
  const bad = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const [idPart, ...labelParts] = line.split("|");
    const id = idPart.trim();
    if (!/^\d{10,25}$/.test(id)) { bad.push(line); continue; }
    channels[id] = labelParts.join("|").trim() || `Channel ${id.slice(-4)}`;
  }
  if (bad.length) throw new Error(`Invalid channel line(s):\n${bad.join("\n")}`);
  return channels;
}

function formConfig() {
  return {
    token: fields.token.value.trim(),
    webhookUrl: fields.webhookUrl.value.trim(),
    brand: fields.brand.value.trim() || "Restock Relay",
    dedupSeconds: Number(fields.dedupSeconds.value || 3600),
    channels: textToChannels(fields.channels.value),
    inStockOnly: fields.inStockOnly.checked,
  };
}

function fillForm(config) {
  fields.token.value = config.token || "";
  fields.webhookUrl.value = config.webhookUrl || "";
  fields.brand.value = config.brand || "Restock Relay";
  fields.dedupSeconds.value = config.dedupSeconds ?? 3600;
  fields.channels.value = channelsToText(config.channels);
  fields.inStockOnly.checked = config.inStockOnly !== false;
}

function showMessage(text, type = "success") {
  const el = $("message");
  el.textContent = text;
  el.className = `message ${type}`;
  el.hidden = false;
}

function setRunning(running) {
  $("statusPill").className = `status ${running ? "running" : "stopped"}`;
  $("statusPill").querySelector("strong").textContent = running ? "Running" : "Stopped";
  $("start").disabled = running;
  $("stop").disabled = !running;
  $("save").disabled = running;
  for (const input of Object.values(fields)) input.disabled = running;
}

function appendLog(entry) {
  const logs = $("logs");
  logs.querySelector(".empty")?.remove();
  const row = document.createElement("div");
  row.className = `log-line ${entry.level || "info"}`;
  const time = document.createElement("time");
  time.textContent = new Date(entry.timestamp).toLocaleTimeString([], { hour12: false });
  const text = document.createElement("span");
  text.className = "log-text";
  text.textContent = entry.text;
  row.append(time, text);
  logs.append(row);
  logs.scrollTop = logs.scrollHeight;
}

async function guarded(action) {
  try { await action(); }
  catch (err) { showMessage(err.message || String(err), "error"); }
}

$("toggleToken").addEventListener("click", () => {
  const visible = fields.token.type === "text";
  fields.token.type = visible ? "password" : "text";
  $("toggleToken").textContent = visible ? "Show" : "Hide";
});

$("save").addEventListener("click", () => guarded(async () => {
  await window.relayApp.saveConfig(formConfig());
  showMessage("Settings saved on this computer.");
}));

$("start").addEventListener("click", () => guarded(async () => {
  await window.relayApp.start(formConfig());
  setRunning(true);
  showMessage("Relay started. Keep this app running while you want alerts.");
}));

$("stop").addEventListener("click", () => guarded(async () => {
  await window.relayApp.stop();
  setRunning(false);
  showMessage("Relay stopped.");
}));

$("openFolder").addEventListener("click", () => window.relayApp.openConfigFolder());
$("clearLogs").addEventListener("click", () => { $("logs").innerHTML = '<div class="empty">No activity yet.</div>'; });
window.relayApp.onLog(appendLog);
window.relayApp.onStatus(({ running }) => setRunning(running));

guarded(async () => {
  const [{ config }, status] = await Promise.all([window.relayApp.loadConfig(), window.relayApp.getStatus()]);
  fillForm(config);
  setRunning(status.running);
});
