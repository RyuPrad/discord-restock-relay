const $ = (id) => document.getElementById(id);
const fields = {
  token: $("token"), webhookUrl: $("webhookUrl"), destinationName: $("destinationName"), brand: $("brand"),
  dedupSeconds: $("dedupSeconds"), channels: $("channels"), inStockOnly: $("inStockOnly"),
};

let credentials = {
  tokenSaved: false,
  webhookSaved: false,
  tokenAvailable: false,
  webhookAvailable: false,
  tokenSessionOnly: false,
  webhookSessionOnly: false,
  destinationNames: [],
  account: null,
};
let selectedTestMessageId = null;

function channelDetails(value, id) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return {
      label: String(value.label || value.name || `Channel ${id.slice(-4)}`),
      destinations: Array.isArray(value.destinations) ? value.destinations.map(String) : [],
    };
  }
  return { label: String(value || `Channel ${id.slice(-4)}`), destinations: [] };
}

function channelsToText(channels = {}) {
  return Object.entries(channels).map(([id, value]) => {
    const channel = channelDetails(value, id);
    return `${id} | ${channel.label}${channel.destinations.length ? ` | ${channel.destinations.join(", ")}` : ""}`;
  }).join("\n");
}

function textToChannels(text) {
  const channels = {};
  const bad = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const [idPart, labelPart = "", ...destinationParts] = line.split("|");
    const id = idPart.trim();
    if (!/^\d{10,25}$/.test(id)) { bad.push(line); continue; }
    const label = labelPart.trim() || `Channel ${id.slice(-4)}`;
    const destinations = destinationParts.join("|").split(",").map((item) => item.trim()).filter(Boolean);
    const unknown = destinations.filter((name) => !credentials.destinationNames.includes(name));
    if (unknown.length) { bad.push(`${line} (unknown: ${unknown.join(", ")})`); continue; }
    channels[id] = destinations.length ? { label, destinations } : label;
  }
  if (bad.length) throw new Error(`Invalid channel line(s):\n${bad.join("\n")}`);
  return channels;
}

function formSettings() {
  const token = fields.token.value.trim();
  return {
    brand: fields.brand.value.trim() || "Restock Relay",
    dedupSeconds: Number(fields.dedupSeconds.value || 3600),
    channels: textToChannels(fields.channels.value),
    inStockOnly: fields.inStockOnly.checked,
    ...(token ? { token } : {}),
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
    destinationNames: Array.isArray(result.destinationNames)
      ? result.destinationNames.map(String)
      : credentials.destinationNames,
    account: result.account || null,
  };
  fields.token.value = "";
  fields.webhookUrl.value = "";
  fields.destinationName.value = "";
  fields.token.placeholder = credentials.tokenSessionOnly
    ? "Available for this session"
    : credentials.tokenSaved ? "Saved securely" : "Paste token or click Login";
  fields.webhookUrl.placeholder = "https://discord.com/api/webhooks/...";
  renderDestinations();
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
  $("buildInfo").textContent = `Version ${result.appVersion || "unknown"} • Build ${result.buildId || "unknown"}`;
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

function renderDestinations() {
  const container = $("destinationSummary");
  container.innerHTML = "";
  if (!credentials.destinationNames.length) {
    container.innerHTML = '<div class="empty channel-empty">No destinations added yet.</div>';
    return;
  }
  for (const destination of credentials.destinationNames) {
    const row = document.createElement("div");
    row.className = "destination-row";
    const name = document.createElement("strong");
    name.textContent = destination;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "button ghost compact destination-remove";
    remove.textContent = "Remove";
    remove.addEventListener("click", () => guarded(async () => {
      const result = await window.relayApp.removeDestination(destination);
      if (!result.ok) throw new Error(result.reason || "Could not remove destination.");
      if (result.config?.channels) fields.channels.value = channelsToText(result.config.channels);
      applyCredentialState(result);
      refreshChannelSummary();
      showMessage(`Destination '${destination}' removed.`);
    }));
    row.append(name, remove);
    container.append(row);
  }
}

function fillDestinationSelect(selected = []) {
  const select = $("watchChannelDestinations");
  select.innerHTML = "";
  for (const name of credentials.destinationNames) {
    const option = document.createElement("option");
    option.value = name;
    option.textContent = name;
    option.selected = selected.includes(name);
    select.append(option);
  }
}

function renderChannelRows(container, channels, removable = false) {
  container.innerHTML = "";
  const entries = Object.entries(channels);
  if (!entries.length) {
    container.innerHTML = '<div class="empty channel-empty">No channels selected yet.</div>';
    return;
  }
  for (const [id, value] of entries) {
    const channel = channelDetails(value, id);
    const row = document.createElement("div");
    row.className = "channel-row";
    const text = document.createElement("div");
    const name = document.createElement("strong");
    name.textContent = channel.label;
    const channelId = document.createElement("small");
    channelId.textContent = `${id} • ${channel.destinations.length ? channel.destinations.join(", ") : "all destinations"}`;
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
  $("saveDestination").disabled = active;
  document.querySelectorAll(".destination-remove").forEach((button) => { button.disabled = active; });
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
$("exportDiagnostics").addEventListener("click", () => guarded(async () => {
  const result = await window.relayApp.exportDiagnostics();
  if (!result.ok) throw new Error(result.reason || "Could not export diagnostics.");
  if (!result.cancelled) showMessage(`Diagnostics exported to:\n${result.path}`);
}));
$("clearLogs").addEventListener("click", () => { $("logs").innerHTML = '<div class="empty">No activity yet.</div>'; });
fields.channels.addEventListener("input", refreshChannelSummary);

$("saveDestination").addEventListener("click", () => guarded(async () => {
  const name = fields.destinationName.value.trim();
  const url = fields.webhookUrl.value.trim();
  if (!name) throw new Error("Enter a destination name, such as Pokemon or One Piece.");
  if (!url) throw new Error("Paste a Discord destination webhook URL.");
  const result = await window.relayApp.saveDestination(name, url);
  if (!result.ok) throw new Error(result.reason || "Could not save destination.");
  applyCredentialState(result);
  showMessage(`Destination '${name}' saved securely.`);
}));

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
  fillDestinationSelect();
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
  const existing = option?.value ? currentChannels()[option.value] : null;
  const channel = channelDetails(existing, option?.value || "0000");
  $("watchChannelLabel").value = option?.value ? (existing ? channel.label : option.textContent) : "";
  fillDestinationSelect(existing ? channel.destinations : []);
  $("addWatchChannel").disabled = !option?.value;
});

$("addWatchChannel").addEventListener("click", () => guarded(async () => {
  const channelId = $("watchChannelSelect").value;
  if (!channelId) throw new Error("Choose a channel first.");
  const label = $("watchChannelLabel").value.trim() || $("watchChannelSelect").selectedOptions[0]?.textContent || `Channel ${channelId.slice(-4)}`;
  const destinations = [...$("watchChannelDestinations").selectedOptions].map((option) => option.value);
  const channels = currentChannels();
  channels[channelId] = destinations.length ? { label, destinations } : label;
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
  for (const [id, value] of Object.entries(channels)) {
    const channel = channelDetails(value, id);
    const option = document.createElement("option");
    option.value = id;
    option.textContent = `${channel.label} (${id})`;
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
  $("webhookDestinationName").value = "";
  fillSelect($("guildSelect"), [], "Loading servers…");
  $("existingWebhookList").innerHTML = '<div class="empty">Loading webhooks from Discord…</div>';
  const [result] = await Promise.all([
    window.relayApp.listWebhookGuilds(),
    loadAllWebhooks(),
  ]);
  if (!result.ok) throw new Error(result.reason || "Could not load eligible Discord servers.");
  fillSelect($("guildSelect"), result.guilds, result.guilds.length ? "Select an eligible server…" : "No eligible servers found");
  $("eligibleGuildCount").textContent = result.guilds.length
    ? `${result.guilds.length} eligible server${result.guilds.length === 1 ? "" : "s"}`
    : "You need server ownership, Administrator, or Manage Webhooks permission.";
}

function webhookTypeLabel(type) {
  return ({ 1: "Incoming", 2: "Channel follower", 3: "Application" })[type] || "Webhook";
}

function renderExistingWebhooks(webhooks = [], warnings = []) {
  const container = $("existingWebhookList");
  container.innerHTML = "";
  if (!webhooks.length) {
    container.innerHTML = `<div class="empty">${warnings.length ? warnings.join(" ") : "No manageable webhooks were found in eligible servers."}</div>`;
    return;
  }
  for (const webhook of webhooks) {
    const row = document.createElement("div");
    row.className = "existing-webhook-row";
    const meta = document.createElement("div");
    meta.className = "existing-webhook-meta";
    const name = document.createElement("strong");
    name.textContent = webhook.name || "Unnamed webhook";
    const location = document.createElement("small");
    const channel = webhook.channelName ? `#${webhook.channelName}` : `channel ${webhook.channelId || "unknown"}`;
    location.textContent = `${webhook.guildName} • ${channel} • ${webhookTypeLabel(webhook.type)}`;
    const id = document.createElement("small");
    id.textContent = `Webhook ID: ${webhook.id}`;
    meta.append(name, location, id);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "button danger compact";
    remove.textContent = "Delete from Discord";
    remove.addEventListener("click", () => guarded(async () => {
      const confirmed = window.confirm(`Permanently delete '${webhook.name || "this webhook"}' from ${webhook.guildName}? This cannot be undone.`);
      if (!confirmed) return;
      remove.disabled = true;
      remove.textContent = "Deleting…";
      const result = await window.relayApp.deleteWebhook(webhook.id);
      if (!result.ok) throw new Error(result.reason || "Could not delete webhook.");
      if (result.config?.channels) fields.channels.value = channelsToText(result.config.channels);
      applyCredentialState(result);
      refreshChannelSummary();
      await loadAllWebhooks();
      const local = result.removedDestinationNames?.length
        ? ` Local destination${result.removedDestinationNames.length === 1 ? "" : "s"} removed: ${result.removedDestinationNames.join(", ")}.`
        : "";
      showMessage(`Webhook deleted from Discord.${local}`);
    }));
    row.append(meta, remove);
    container.append(row);
  }
  if (warnings.length) {
    const warning = document.createElement("div");
    warning.className = "channel-parse-error";
    warning.textContent = warnings.join("\n");
    container.prepend(warning);
  }
}

async function loadAllWebhooks() {
  $("refreshWebhooks").disabled = true;
  try {
    const result = await window.relayApp.listAllWebhooks();
    if (!result.ok) throw new Error(result.reason || "Could not list available webhooks.");
    renderExistingWebhooks(result.webhooks, result.warnings);
  } finally {
    $("refreshWebhooks").disabled = false;
  }
}

function closeWebhookModal() { $("webhookModal").hidden = true; }

$("webhookHelp").addEventListener("click", () => {
  const panel = $("webhookHelpPanel");
  panel.hidden = !panel.hidden;
  $("webhookHelp").setAttribute("aria-expanded", String(!panel.hidden));
});
$("setupWebhook").addEventListener("click", () => guarded(openWebhookModal));
$("refreshWebhooks").addEventListener("click", () => guarded(loadAllWebhooks));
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
  const destinationName = $("webhookDestinationName").value.trim();
  if (!destinationName) throw new Error("Enter a destination name before creating the webhook.");
  $("webhookCreateBtn").disabled = true;
  $("webhookCreateBtn").textContent = "Creating…";
  try {
    const result = await window.relayApp.createWebhook(channelId, fields.brand.value.trim() || "Restock Relay", destinationName);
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
