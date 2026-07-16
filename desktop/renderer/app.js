const $ = (id) => document.getElementById(id);
const fields = {
  token: $("token"), webhookUrl: $("webhookUrl"), brand: $("brand"),
  dedupSeconds: $("dedupSeconds"), channels: $("channels"), inStockOnly: $("inStockOnly"),
};

let credentials = {
  tokenSaved: false,
  webhookSaved: false,
  tokenAvailable: false,
  webhookAvailable: false,
  tokenSessionOnly: false,
  webhookSessionOnly: false,
  account: null,
};
let selectedTestMessageId = null;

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

function formSettings() {
  const token = fields.token.value.trim();
  const webhookUrl = fields.webhookUrl.value.trim();
  return {
    brand: fields.brand.value.trim() || "Restock Relay",
    dedupSeconds: Number(fields.dedupSeconds.value || 3600),
    channels: textToChannels(fields.channels.value),
    inStockOnly: fields.inStockOnly.checked,
    ...(token ? { token } : {}),
    ...(webhookUrl ? { webhookUrl } : {}),
  };
}

function showMessage(text, type = "success") {
  const el = $("message");
  el.textContent = text;
  el.className = `message ${type}`;
  el.hidden = false;
}

function setTokenStatus(text, type = "info") {
  const el = $("tokenStatus");
  if (!text) { el.hidden = true; return; }
  el.textContent = text;
  el.className = `token-status ${type}`;
  el.hidden = false;
}

function applyCredentialState(result = {}) {
  credentials = {
    tokenSaved: Boolean(result.tokenSaved),
    webhookSaved: Boolean(result.webhookSaved),
    tokenAvailable: Boolean(result.tokenAvailable),
    webhookAvailable: Boolean(result.webhookAvailable),
    tokenSessionOnly: Boolean(result.tokenSessionOnly),
    webhookSessionOnly: Boolean(result.webhookSessionOnly),
    account: result.account || null,
  };
  fields.token.value = "";
  fields.webhookUrl.value = "";
  fields.token.placeholder = credentials.tokenSessionOnly
    ? "Available for this session"
    : credentials.tokenSaved ? "Saved securely" : "Paste token or click Login";
  fields.webhookUrl.placeholder = credentials.webhookSessionOnly
    ? "Available for this session"
    : credentials.webhookSaved ? "Saved securely" : "https://discord.com/api/webhooks/...";
  $("forgetAccount").disabled = !credentials.tokenSaved && !credentials.tokenAvailable;
  if (credentials.account?.username && credentials.tokenAvailable) {
    setTokenStatus(`✓ Account available: ${credentials.account.username}`, "success");
  } else if (credentials.tokenSessionOnly) {
    setTokenStatus("Discord token is available for this session only.", "info");
  } else if (credentials.tokenSaved && !credentials.tokenAvailable) {
    setTokenStatus("A saved token exists but secure storage could not unlock it.", "error");
  } else if (credentials.tokenSaved) setTokenStatus("Discord token saved securely. Use Verify to check it.", "info");
  else setTokenStatus("", "");
}

function fillForm(result) {
  const config = result.config || {};
  fields.brand.value = config.brand || "Restock Relay";
  fields.dedupSeconds.value = config.dedupSeconds ?? 3600;
  fields.channels.value = channelsToText(config.channels);
  fields.inStockOnly.checked = config.inStockOnly !== false;
  applyCredentialState(result);
  refreshChannelSummary();
  if (result.warning) showMessage(result.warning, "error");
}

function currentChannels() { return textToChannels(fields.channels.value); }
function setChannels(channels) { fields.channels.value = channelsToText(channels); refreshChannelSummary(); }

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
    $("channelSummary").className = "channel-summary";
    renderChannelRows($("channelSummary"), currentChannels());
  } catch (err) {
    $("channelSummary").className = "channel-summary channel-parse-error";
    $("channelSummary").textContent = err.message;
  }
}

function setRunning(running, gateway = null) {
  const state = gateway?.state || (running ? "connected" : "stopped");
  const active = running && state !== "fatal" && state !== "stopped";
  const label = { connecting: "Connecting", connected: "Running", reconnecting: "Reconnecting", stopped: "Stopped", fatal: "Stopped" }[state] || "Stopped";
  $("statusPill").className = `status ${active ? "running" : "stopped"}`;
  $("statusPill").querySelector("strong").textContent = label;
  $("start").disabled = active;
  $("stop").disabled = !active;
  $("save").disabled = active;
  $("loginDiscord").disabled = active;
  $("verifyToken").disabled = active;
  $("setupWebhook").disabled = active;
  $("manageChannels").disabled = active;
  for (const input of Object.values(fields)) input.disabled = active;
  if (state === "fatal" && gateway?.reason) showMessage(gateway.reason, "error");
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

function requireSavedToken() {
  if (!credentials.tokenAvailable) throw new Error("Log in to Discord or enter a token and click Verify first.");
}

function fillSelect(el, items, placeholder) {
  el.innerHTML = "";
  const first = document.createElement("option");
  first.value = "";
  first.textContent = placeholder;
  el.append(first);
  for (const item of items) {
    const opt = document.createElement("option");
    opt.value = item.id;
    opt.textContent = item.name || item.id;
    el.append(opt);
  }
}

$("toggleToken").addEventListener("click", () => {
  const visible = fields.token.type === "text";
  fields.token.type = visible ? "password" : "text";
  $("toggleToken").textContent = visible ? "Show" : "Hide";
});

fields.token.addEventListener("input", () => {
  if (fields.token.value.trim()) setTokenStatus("Token entered. Click Verify to validate and save it.", "info");
  else if (credentials.account?.username && credentials.tokenAvailable) setTokenStatus(`✓ Account available: ${credentials.account.username}`, "success");
  else if (credentials.tokenSessionOnly) setTokenStatus("Discord token is available for this session only.", "info");
  else if (credentials.tokenSaved && !credentials.tokenAvailable) setTokenStatus("A saved token exists but secure storage could not unlock it.", "error");
  else if (credentials.tokenSaved) setTokenStatus("Discord token saved securely. Use Verify to check it.", "info");
  else setTokenStatus("", "");
});

$("verifyToken").addEventListener("click", () => guarded(async () => {
  const entered = fields.token.value.trim();
  if (!entered && !credentials.tokenAvailable) throw new Error("Enter a Discord token or use Login first.");
  setTokenStatus("Checking token…", "info");
  const result = await window.relayApp.verifyToken(entered || undefined);
  if (!result.ok) { setTokenStatus(`✗ ${result.reason}`, "error"); return; }
  applyCredentialState(result);
  if (result.warning) showMessage(result.warning, "error");
  showMessage(`Discord token verified for ${result.username}.`);
}));

$("loginDiscord").addEventListener("click", () => guarded(async () => {
  setTokenStatus("Waiting for Discord login…", "info");
  const result = await window.relayApp.loginDiscord();
  if (!result.ok) {
    setTokenStatus(`✗ ${result.reason}`, "error");
    showMessage(result.reason || "Discord login failed.", "error");
    return;
  }
  applyCredentialState(result);
  if (result.warning) showMessage(result.warning, "error");
  showMessage(`Discord login successful — ${result.username}.`);
}));

$("forgetAccount").addEventListener("click", () => guarded(async () => {
  const result = await window.relayApp.forgetAccount();
  if (!result.ok) throw new Error(result.reason || "Could not forget the account.");
  applyCredentialState(result);
  closeChannelModal();
  closeTestModal();
  closeWebhookModal();
  setRunning(false, { state: "stopped" });
  showMessage("Discord account forgotten. Webhook and relay settings were kept.");
}));

$("save").addEventListener("click", () => guarded(async () => {
  const result = await window.relayApp.saveConfig(formSettings());
  if (!result.ok) throw new Error(result.reason || "Could not save settings.");
  applyCredentialState(result);
  showMessage(result.warning || "Settings saved securely on this computer.", result.warning ? "error" : "success");
}));

$("start").addEventListener("click", () => guarded(async () => {
  const result = await window.relayApp.start(formSettings());
  if (result.error) { showMessage(result.error, "error"); return; }
  applyCredentialState({
    tokenSaved: result.tokenSaved,
    webhookSaved: result.webhookSaved,
    tokenAvailable: result.tokenAvailable,
    webhookAvailable: result.webhookAvailable,
    tokenSessionOnly: result.tokenSessionOnly,
    webhookSessionOnly: result.webhookSessionOnly,
    account: result.account || credentials.account,
  });
  setRunning(true, { state: "connecting" });
  showMessage(result.warning || "Relay started. Keep this app running while you want alerts.", result.warning ? "error" : "success");
}));

$("stop").addEventListener("click", () => guarded(async () => {
  await window.relayApp.stop();
  setRunning(false, { state: "stopped" });
  showMessage("Relay stopped.");
}));

$("openFolder").addEventListener("click", () => window.relayApp.openConfigFolder());
$("clearLogs").addEventListener("click", () => { $("logs").innerHTML = '<div class="empty">No activity yet.</div>'; });
fields.channels.addEventListener("input", refreshChannelSummary);

function closeChannelModal() { $("channelModal").hidden = true; }

async function openChannelModal() {
  requireSavedToken();
  const channels = currentChannels();
  renderChannelRows($("watchChannelList"), channels, true);
  $("selectedChannelCount").textContent = `${Object.keys(channels).length} selected`;
  fillSelect($("watchGuildSelect"), [], "Loading servers…");
  fillSelect($("watchChannelSelect"), [], "Select a server first…");
  $("watchChannelSelect").disabled = true;
  $("watchChannelLabel").value = "";
  $("addWatchChannel").disabled = true;
  $("channelModal").hidden = false;
  const result = await window.relayApp.listGuilds();
  if (!result.ok) throw new Error(result.reason || "Could not load Discord servers.");
  fillSelect($("watchGuildSelect"), result.guilds, "Select a server…");
}

$("manageChannels").addEventListener("click", () => guarded(openChannelModal));
$("channelClose").addEventListener("click", closeChannelModal);
$("channelDone").addEventListener("click", closeChannelModal);
$("channelModal").addEventListener("click", (event) => { if (event.target === $("channelModal")) closeChannelModal(); });

$("watchGuildSelect").addEventListener("change", () => guarded(async () => {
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
  const result = await window.relayApp.listChannels(guildId);
  if (!result.ok) throw new Error(result.reason || "Could not load server channels.");
  fillSelect($("watchChannelSelect"), result.channels.filter((channel) => channel.type === 0 || channel.type === 5), "Select a channel…");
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
  const label = $("watchChannelLabel").value.trim() || $("watchChannelSelect").selectedOptions[0]?.textContent || `Channel ${channelId.slice(-4)}`;
  const channels = currentChannels();
  channels[channelId] = label;
  setChannels(channels);
  renderChannelRows($("watchChannelList"), channels, true);
  $("selectedChannelCount").textContent = `${Object.keys(channels).length} selected`;
}));

function clearTestUi() {
  selectedTestMessageId = null;
  $("testMessages").innerHTML = '<div class="empty">Choose a channel and click Load recent alerts.</div>';
  $("testCount").textContent = "";
  $("testSendBtn").disabled = true;
}

function closeTestModal() {
  $("testModal").hidden = true;
  clearTestUi();
  void window.relayApp.clearTestMessages();
}

function populateTestChannels() {
  const channels = currentChannels();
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
  requireSavedToken();
  const channelId = $("testChannelSelect").value;
  if (!channelId) throw new Error("Add at least one watched channel first.");
  $("testLoadBtn").disabled = true;
  $("testLoadBtn").textContent = "Loading…";
  $("testMessages").innerHTML = '<div class="empty">Loading recent channel messages…</div>';
  try {
    const result = await window.relayApp.listTestMessages(channelId, 25);
    if (!result.ok) throw new Error(result.reason || "Could not load recent messages.");
    renderTestMessages(result.messages);
  } finally {
    $("testLoadBtn").disabled = false;
    $("testLoadBtn").textContent = "Load recent alerts";
  }
}

$("testRelay").addEventListener("click", () => guarded(async () => {
  requireSavedToken();
  if (!populateTestChannels()) throw new Error("Add at least one watched channel before testing.");
  clearTestUi();
  $("testModal").hidden = false;
}));
$("testLoadBtn").addEventListener("click", () => guarded(loadTestMessages));
$("testChannelSelect").addEventListener("change", () => {
  clearTestUi();
  void window.relayApp.clearTestMessages();
});
$("testClose").addEventListener("click", closeTestModal);
$("testCancel").addEventListener("click", closeTestModal);
$("testModal").addEventListener("click", (event) => { if (event.target === $("testModal")) closeTestModal(); });

$("testSendBtn").addEventListener("click", () => guarded(async () => {
  const channelId = $("testChannelSelect").value;
  if (!selectedTestMessageId) throw new Error("Choose a previous message first.");
  $("testSendBtn").disabled = true;
  $("testSendBtn").textContent = "Sending…";
  try {
    const result = await window.relayApp.replayTestMessage(formSettings(), channelId, selectedTestMessageId);
    if (!result.ok) throw new Error(result.reason || "The test alert could not be sent.");
    closeTestModal();
    showMessage(`Test alert sent: ${result.alert.title}`);
  } finally {
    $("testSendBtn").textContent = "Send selected test";
  }
}));

async function openWebhookModal() {
  requireSavedToken();
  $("webhookModal").hidden = false;
  $("webhookHelpPanel").hidden = true;
  $("webhookHelp").setAttribute("aria-expanded", "false");
  $("webhookStep1").hidden = false;
  $("webhookStep2").hidden = true;
  fillSelect($("guildSelect"), [], "Loading servers…");
  const result = await window.relayApp.listWebhookGuilds();
  if (!result.ok) throw new Error(result.reason || "Could not load eligible Discord servers.");
  fillSelect($("guildSelect"), result.guilds, result.guilds.length ? "Select an eligible server…" : "No eligible servers found");
  $("eligibleGuildCount").textContent = result.guilds.length
    ? `${result.guilds.length} eligible server${result.guilds.length === 1 ? "" : "s"}`
    : "You need server ownership, Administrator, or Manage Webhooks permission.";
}

function closeWebhookModal() { $("webhookModal").hidden = true; }

$("webhookHelp").addEventListener("click", () => {
  const panel = $("webhookHelpPanel");
  panel.hidden = !panel.hidden;
  $("webhookHelp").setAttribute("aria-expanded", String(!panel.hidden));
});
$("setupWebhook").addEventListener("click", () => guarded(openWebhookModal));
$("webhookClose").addEventListener("click", closeWebhookModal);
$("webhookModal").addEventListener("click", (event) => { if (event.target === $("webhookModal")) closeWebhookModal(); });
$("webhookBack").addEventListener("click", () => { $("webhookStep1").hidden = false; $("webhookStep2").hidden = true; });

$("guildSelect").addEventListener("change", () => guarded(async () => {
  const guildId = $("guildSelect").value;
  if (!guildId) { $("webhookStep2").hidden = true; return; }
  $("webhookStep2").hidden = false;
  fillSelect($("channelSelect"), [], "Loading channels…");
  const result = await window.relayApp.listChannels(guildId);
  if (!result.ok) throw new Error(result.reason || "Could not load server channels.");
  fillSelect($("channelSelect"), result.channels.filter((channel) => channel.type === 0 || channel.type === 5), "Select a channel…");
}));

$("channelSelect").addEventListener("change", () => { $("webhookCreateBtn").disabled = !$("channelSelect").value; });
$("webhookCreateBtn").addEventListener("click", () => guarded(async () => {
  const channelId = $("channelSelect").value;
  if (!channelId) return;
  $("webhookCreateBtn").disabled = true;
  $("webhookCreateBtn").textContent = "Creating…";
  try {
    const result = await window.relayApp.createWebhook(channelId, fields.brand.value.trim() || "Restock Relay");
    if (!result.ok) throw new Error(result.reason || "Could not create webhook.");
    applyCredentialState(result);
    closeWebhookModal();
    showMessage(result.warning || `Webhook created in #${$("channelSelect").selectedOptions[0]?.textContent || "channel"}.`, result.warning ? "error" : "success");
  } finally {
    $("webhookCreateBtn").textContent = "Create webhook";
    $("webhookCreateBtn").disabled = !$("channelSelect").value;
  }
}));

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if (!$("channelModal").hidden) closeChannelModal();
  else if (!$("testModal").hidden) closeTestModal();
  else if (!$("webhookModal").hidden) closeWebhookModal();
});

window.relayApp.onLog(appendLog);
window.relayApp.onStatus(({ running, gateway }) => setRunning(running, gateway));

guarded(async () => {
  const [configResult, status] = await Promise.all([window.relayApp.loadConfig(), window.relayApp.getStatus()]);
  fillForm(configResult);
  setRunning(status.running);
});
