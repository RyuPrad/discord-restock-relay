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
  refreshChannelSummary();
}

function currentChannels() {
  return textToChannels(fields.channels.value);
}

function setChannels(channels) {
  fields.channels.value = channelsToText(channels);
  refreshChannelSummary();
}

function renderChannelRows(container, channels, removable = false) {
  container.innerHTML = "";
  const entries = Object.entries(channels);
  if (!entries.length) {
    container.innerHTML = '<div class="empty channel-empty">No channels selected yet.</div>';
    return;
  }

  for (const [id, label] of entries) {
    const row = document.createElement("div");
    row.className = "channel-row";

    const text = document.createElement("div");
    const name = document.createElement("strong");
    name.textContent = label || `Channel ${id.slice(-4)}`;
    const channelId = document.createElement("small");
    channelId.textContent = id;
    text.append(name, channelId);
    row.append(text);

    if (removable) {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "button ghost compact channel-remove";
      remove.textContent = "Remove";
      remove.addEventListener("click", () => {
        const next = currentChannels();
        delete next[id];
        setChannels(next);
        renderChannelRows($("watchChannelList"), next, true);
        $("selectedChannelCount").textContent = `${Object.keys(next).length} selected`;
      });
      row.append(remove);
    }

    container.append(row);
  }
}

function refreshChannelSummary() {
  try {
    renderChannelRows($("channelSummary"), currentChannels());
  } catch (err) {
    $("channelSummary").innerHTML = `<div class="channel-parse-error">${err.message}</div>`;
  }
}

function setTokenStatus(text, type = "info") {
  const el = $("tokenStatus");
  if (!text) { el.hidden = true; return; }
  el.textContent = text;
  el.className = `token-status ${type}`;
  el.hidden = false;
}

async function checkToken(token) {
  if (!token) { setTokenStatus("", ""); return null; }
  setTokenStatus("Checking token…", "info");
  const result = await window.relayApp.verifyToken(token);
  if (result.ok) {
    setTokenStatus(`✓ Logged in as ${result.username}`, "success");
    return result;
  }
  setTokenStatus(`✗ ${result.reason}`, "error");
  return null;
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
  $("loginDiscord").disabled = running;
  $("setupWebhook").disabled = running;
  $("manageChannels").disabled = running;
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

let tokenCheckTimer = null;
fields.token.addEventListener("input", () => {
  clearTimeout(tokenCheckTimer);
  setTokenStatus("", "");
  tokenCheckTimer = setTimeout(() => {
    const v = fields.token.value.trim();
    if (v.length > 20) checkToken(v);
  }, 700);
});

$("loginDiscord").addEventListener("click", () => guarded(async () => {
  setTokenStatus("Waiting for Discord login…", "info");
  const result = await window.relayApp.loginDiscord();
  if (result.ok) {
    fields.token.value = result.token;
    setTokenStatus(`✓ Logged in as ${result.username}`, "success");
    showMessage(`Discord login successful — ${result.username}.`);
  } else {
    setTokenStatus(`✗ ${result.reason}`, "error");
    showMessage(result.reason || "Discord login failed.", "error");
  }
}));

$("save").addEventListener("click", () => guarded(async () => {
  await window.relayApp.saveConfig(formConfig());
  showMessage("Settings saved on this computer.");
}));

$("start").addEventListener("click", () => guarded(async () => {
  const result = await window.relayApp.start(formConfig());
  if (result.error) { showMessage(result.error, "error"); return; }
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
fields.channels.addEventListener("input", refreshChannelSummary);

// ── Watched-channel picker ─────────────────────────────────────────
function closeChannelModal() { $("channelModal").hidden = true; }

async function openChannelModal() {
  const token = fields.token.value.trim();
  if (!token) throw new Error("Log in to Discord or enter a token first.");

  const channels = currentChannels();
  renderChannelRows($("watchChannelList"), channels, true);
  $("selectedChannelCount").textContent = `${Object.keys(channels).length} selected`;
  $("watchGuildSelect").innerHTML = '<option value="">Loading servers…</option>';
  $("watchChannelSelect").innerHTML = '<option value="">Select a server first…</option>';
  $("watchChannelSelect").disabled = true;
  $("watchChannelLabel").value = "";
  $("addWatchChannel").disabled = true;
  $("channelModal").hidden = false;

  const result = await window.relayApp.listGuilds(token);
  if (!result.ok) throw new Error(result.reason || "Could not load Discord servers.");
  fillSelect($("watchGuildSelect"), result.guilds, "Select a server…");
}

$("manageChannels").addEventListener("click", () => guarded(openChannelModal));
$("channelClose").addEventListener("click", closeChannelModal);
$("channelDone").addEventListener("click", closeChannelModal);
$("channelModal").addEventListener("click", (event) => { if (event.target === $("channelModal")) closeChannelModal(); });

$("watchGuildSelect").addEventListener("change", () => guarded(async () => {
  const token = fields.token.value.trim();
  const guildId = $("watchGuildSelect").value;
  $("watchChannelLabel").value = "";
  $("addWatchChannel").disabled = true;
  if (!guildId) {
    $("watchChannelSelect").disabled = true;
    fillSelect($("watchChannelSelect"), [], "Select a server first…");
    return;
  }

  $("watchChannelSelect").disabled = true;
  fillSelect($("watchChannelSelect"), [], "Loading channels…");
  const result = await window.relayApp.listChannels(token, guildId);
  if (!result.ok) throw new Error(result.reason || "Could not load server channels.");
  const textChannels = result.channels.filter((channel) => channel.type === 0 || channel.type === 5);
  fillSelect($("watchChannelSelect"), textChannels, "Select a channel…");
  $("watchChannelSelect").disabled = false;
}));

$("watchChannelSelect").addEventListener("change", () => {
  const option = $("watchChannelSelect").selectedOptions[0];
  $("watchChannelLabel").value = option?.value ? option.textContent : "";
  $("addWatchChannel").disabled = !option?.value;
});

$("addWatchChannel").addEventListener("click", () => guarded(async () => {
  const channelId = $("watchChannelSelect").value;
  if (!channelId) throw new Error("Choose a channel first.");
  const label = $("watchChannelLabel").value.trim()
    || $("watchChannelSelect").selectedOptions[0]?.textContent
    || `Channel ${channelId.slice(-4)}`;

  const channels = currentChannels();
  channels[channelId] = label;
  setChannels(channels);
  renderChannelRows($("watchChannelList"), channels, true);
  $("selectedChannelCount").textContent = `${Object.keys(channels).length} selected`;
  $("addWatchChannel").textContent = "Added ✓";
  setTimeout(() => { $("addWatchChannel").textContent = "Add channel"; }, 900);
}));

// ── Previous-message relay test ────────────────────────────────────
let selectedTestMessageId = null;

function closeTestModal() {
  $("testModal").hidden = true;
  selectedTestMessageId = null;
}

function populateTestChannels() {
  const channels = textToChannels(fields.channels.value);
  const select = $("testChannelSelect");
  select.innerHTML = "";
  for (const [id, label] of Object.entries(channels)) {
    const option = document.createElement("option");
    option.value = id;
    option.textContent = `${label} (${id})`;
    select.append(option);
  }
  return Object.keys(channels).length;
}

function renderTestMessages(messages) {
  const container = $("testMessages");
  container.innerHTML = "";
  selectedTestMessageId = null;
  $("testSendBtn").disabled = true;
  $("testCount").textContent = `${messages.length} relayable message${messages.length === 1 ? "" : "s"}`;

  if (!messages.length) {
    container.innerHTML = '<div class="empty">No relayable links or embeds were found in the recent messages.</div>';
    return;
  }

  for (const message of messages) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "test-message";
    button.dataset.messageId = message.id;

    const title = document.createElement("strong");
    title.textContent = message.title;

    const meta = document.createElement("span");
    const when = message.timestamp ? new Date(message.timestamp).toLocaleString() : "Unknown time";
    meta.textContent = `${message.outOfStock ? "Out of stock • " : ""}${message.author} • ${when}`;

    const url = document.createElement("small");
    url.textContent = message.url;

    button.append(title, meta, url);
    button.addEventListener("click", () => {
      container.querySelectorAll(".test-message.selected").forEach((item) => item.classList.remove("selected"));
      button.classList.add("selected");
      selectedTestMessageId = message.id;
      $("testSendBtn").disabled = false;
    });
    container.append(button);
  }
}

async function loadTestMessages() {
  const token = fields.token.value.trim();
  const channelId = $("testChannelSelect").value;
  if (!token) throw new Error("Log in to Discord or enter a token first.");
  if (!channelId) throw new Error("Add at least one watched channel first.");

  $("testLoadBtn").disabled = true;
  $("testLoadBtn").textContent = "Loading…";
  $("testMessages").innerHTML = '<div class="empty">Loading recent channel messages…</div>';
  $("testCount").textContent = "";
  try {
    const result = await window.relayApp.listTestMessages(token, channelId, 25);
    if (!result.ok) throw new Error(result.reason || "Could not load recent messages.");
    renderTestMessages(result.messages);
  } finally {
    $("testLoadBtn").disabled = false;
    $("testLoadBtn").textContent = "Load recent alerts";
  }
}

$("testRelay").addEventListener("click", () => guarded(async () => {
  const count = populateTestChannels();
  if (!count) throw new Error("Add at least one watched channel before testing.");
  $("testMessages").innerHTML = '<div class="empty">Loading recent channel messages…</div>';
  $("testCount").textContent = "";
  $("testSendBtn").disabled = true;
  $("testModal").hidden = false;
  await loadTestMessages();
}));

$("testLoadBtn").addEventListener("click", () => guarded(loadTestMessages));
$("testChannelSelect").addEventListener("change", () => guarded(loadTestMessages));
$("testClose").addEventListener("click", closeTestModal);
$("testCancel").addEventListener("click", closeTestModal);
$("testModal").addEventListener("click", (event) => { if (event.target === $("testModal")) closeTestModal(); });

$("testSendBtn").addEventListener("click", () => guarded(async () => {
  const channelId = $("testChannelSelect").value;
  if (!selectedTestMessageId) throw new Error("Choose a previous message first.");
  $("testSendBtn").disabled = true;
  $("testSendBtn").textContent = "Sending…";
  try {
    const result = await window.relayApp.replayTestMessage(formConfig(), channelId, selectedTestMessageId);
    if (!result.ok) throw new Error(result.reason || "The test alert could not be sent.");
    closeTestModal();
    showMessage(`Test alert sent: ${result.alert.title}`);
  } finally {
    $("testSendBtn").textContent = "Send selected test";
    if (!$("testModal").hidden) $("testSendBtn").disabled = !selectedTestMessageId;
  }
}));

// ── Webhook setup modal ────────────────────────────────────────────
async function openWebhookModal() {
  $("webhookModal").hidden = false;
  $("webhookHelpPanel").hidden = true;
  $("webhookHelp").setAttribute("aria-expanded", "false");
  $("webhookStep1").hidden = false;
  $("webhookStep2").hidden = true;
  $("webhookResult").hidden = true;
  $("guildSelect").innerHTML = '<option value="">Loading servers…</option>';
  $("channelSelect").innerHTML = '<option value="">Select a channel…</option>';
  $("webhookCreateBtn").disabled = true;
  await loadGuilds();
}

function closeWebhookModal() { $("webhookModal").hidden = true; }

$("webhookHelp").addEventListener("click", () => {
  const panel = $("webhookHelpPanel");
  panel.hidden = !panel.hidden;
  $("webhookHelp").setAttribute("aria-expanded", String(!panel.hidden));
});

function fillSelect(el, items, placeholder) {
  el.innerHTML = `<option value="">${placeholder}</option>`;
  for (const item of items) {
    const opt = document.createElement("option");
    opt.value = item.id;
    opt.textContent = item.name || item.id;
    el.append(opt);
  }
}

async function loadGuilds() {
  const token = fields.token.value.trim();
  if (!token) {
    fillSelect($("guildSelect"), [], "Log in to Discord first");
    $("eligibleGuildCount").textContent = "";
    return;
  }
  const res = await window.relayApp.listWebhookGuilds(token);
  if (!res.ok) {
    fillSelect($("guildSelect"), [], `Error: ${res.reason}`);
    $("eligibleGuildCount").textContent = "";
    return;
  }
  if (!res.guilds.length) {
    fillSelect($("guildSelect"), [], "No eligible servers found");
    $("eligibleGuildCount").textContent = "You need server ownership, Administrator, or Manage Webhooks permission.";
    return;
  }
  fillSelect($("guildSelect"), res.guilds, "Select an eligible server…");
  $("eligibleGuildCount").textContent = `${res.guilds.length} eligible server${res.guilds.length === 1 ? "" : "s"}`;
}

async function loadChannels(guildId) {
  const token = fields.token.value.trim();
  const res = await window.relayApp.listChannels(token, guildId);
  if (!res.ok) {
    fillSelect($("channelSelect"), [], `Error: ${res.reason}`);
    return;
  }
  // Only show text channels (type 0) and announcement channels (type 5) where
  // webhooks can be created.
  const textChannels = res.channels.filter((c) => c.type === 0 || c.type === 5);
  fillSelect($("channelSelect"), textChannels, "Select a channel…");
}

$("setupWebhook").addEventListener("click", () => guarded(openWebhookModal));
$("webhookClose").addEventListener("click", closeWebhookModal);
$("webhookModal").addEventListener("click", (e) => { if (e.target === $("webhookModal")) closeWebhookModal(); });
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("channelModal").hidden) closeChannelModal();
  else if (!$("testModal").hidden) closeTestModal();
  else if (!$("webhookModal").hidden) closeWebhookModal();
});
$("webhookBack").addEventListener("click", () => {
  $("webhookStep1").hidden = false;
  $("webhookStep2").hidden = true;
});

$("guildSelect").addEventListener("change", () => guarded(async () => {
  const guildId = $("guildSelect").value;
  if (!guildId) { $("webhookStep2").hidden = true; return; }
  $("webhookStep2").hidden = false;
  $("channelSelect").innerHTML = '<option value="">Loading channels…</option>';
  $("webhookCreateBtn").disabled = true;
  await loadChannels(guildId);
}));

$("channelSelect").addEventListener("change", () => {
  $("webhookCreateBtn").disabled = !$("channelSelect").value;
});

$("webhookCreateBtn").addEventListener("click", () => guarded(async () => {
  const token = fields.token.value.trim();
  const channelId = $("channelSelect").value;
  if (!token || !channelId) return;
  $("webhookCreateBtn").disabled = true;
  $("webhookCreateBtn").textContent = "Creating…";
  try {
    const res = await window.relayApp.createWebhook(token, channelId, fields.brand.value.trim() || "Restock Relay");
    if (!res.ok) { showMessage(res.reason, "error"); return; }
    fields.webhookUrl.value = res.webhook.url;
    closeWebhookModal();
    showMessage(`Webhook created in #${$("channelSelect").selectedOptions[0]?.textContent || "channel"}.`);
  } finally {
    $("webhookCreateBtn").textContent = "Create webhook";
    $("webhookCreateBtn").disabled = !$("channelSelect").value;
  }
}));
window.relayApp.onLog(appendLog);
window.relayApp.onStatus(({ running }) => setRunning(running));

guarded(async () => {
  const [{ config }, status] = await Promise.all([window.relayApp.loadConfig(), window.relayApp.getStatus()]);
  fillForm(config);
  setRunning(status.running);
  if (config.token) checkToken(config.token);
});
