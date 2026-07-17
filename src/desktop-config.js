import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { registerSecrets } from "./redact.js";

export const DESKTOP_DEFAULTS = Object.freeze({
  channels: {},
  inStockOnly: true,
  dedupSeconds: 3600,
  brand: "Restock Relay",
});

function cleanSettings(input = {}, current = DESKTOP_DEFAULTS) {
  return {
    channels: input.channels && typeof input.channels === "object" && !Array.isArray(input.channels)
      ? input.channels
      : current.channels,
    inStockOnly: input.inStockOnly == null ? current.inStockOnly : input.inStockOnly !== false,
    dedupSeconds: input.dedupSeconds == null ? current.dedupSeconds : Number(input.dedupSeconds),
    brand: input.brand == null ? current.brand : String(input.brand || "Restock Relay"),
  };
}

function cleanAccount(account) {
  if (!account?.userId) return null;
  return { userId: String(account.userId), username: String(account.username || "account") };
}

export function createDesktopConfigStore({ filePath, safeStorage, fs = {} }) {
  const io = {
    mkdir: fs.mkdir || mkdir,
    readFile: fs.readFile || readFile,
    rename: fs.rename || rename,
    unlink: fs.unlink || unlink,
    writeFile: fs.writeFile || writeFile,
  };
  let settings = { ...DESKTOP_DEFAULTS };
  let token = "";
  let destinations = {};
  let account = null;
  let warning = null;
  let loaded = false;
  let legacyPlaintextPending = false;
  let opaqueEncryptedToken = "";
  let opaqueEncryptedWebhookUrl = "";
  let opaqueEncryptedDestinations = "";

  function cleanDestinations(input = {}) {
    if (!input || typeof input !== "object" || Array.isArray(input)) return {};
    const clean = {};
    for (const [name, value] of Object.entries(input)) {
      const url = typeof value === "string" ? value : value?.url;
      const key = String(name || "").trim();
      if (key && String(url || "").trim()) clean[key] = String(url).trim();
    }
    return clean;
  }

  function encryptionAvailable() {
    try {
      return Boolean(safeStorage?.isEncryptionAvailable());
    } catch {
      return false;
    }
  }

  function encrypt(value) {
    const blob = `safeStorage:v1:${safeStorage.encryptString(value).toString("base64")}`;
    registerSecrets(blob);
    return blob;
  }

  function decrypt(blob) {
    registerSecrets(blob);
    const encoded = String(blob || "").replace(/^safeStorage:v1:/, "");
    return safeStorage.decryptString(Buffer.from(encoded, "base64"));
  }

  async function atomicWrite(data) {
    await io.mkdir(dirname(filePath), { recursive: true });
    const temp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      await io.writeFile(temp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
      await io.rename(temp, filePath);
    } catch (error) {
      await io.unlink(temp).catch(() => undefined);
      throw error;
    }
  }

  function diskConfig() {
    const output = { ...settings, ...(account ? { account } : {}) };
    if (token) output.encryptedToken = encrypt(token);
    else if (opaqueEncryptedToken) output.encryptedToken = opaqueEncryptedToken;
    if (Object.keys(destinations).length) output.encryptedDestinations = encrypt(JSON.stringify(destinations));
    else if (opaqueEncryptedDestinations) output.encryptedDestinations = opaqueEncryptedDestinations;
    else if (opaqueEncryptedWebhookUrl) output.encryptedWebhookUrl = opaqueEncryptedWebhookUrl;
    return output;
  }

  async function persist({ allowLegacyRemoval = false } = {}) {
    if (!encryptionAvailable()) {
      warning = "Secure credential storage is unavailable. Credentials will remain in memory for this session only.";
      if (legacyPlaintextPending && !allowLegacyRemoval) return { warning };
      await atomicWrite({
        ...settings,
        ...(account ? { account } : {}),
        ...(opaqueEncryptedToken ? { encryptedToken: opaqueEncryptedToken } : {}),
        ...(opaqueEncryptedDestinations ? { encryptedDestinations: opaqueEncryptedDestinations } : {}),
        ...(opaqueEncryptedWebhookUrl ? { encryptedWebhookUrl: opaqueEncryptedWebhookUrl } : {}),
      });
      legacyPlaintextPending = false;
      return { warning };
    }

    await atomicWrite(diskConfig());
    legacyPlaintextPending = false;
    warning = null;
    return { warning: null };
  }

  async function load() {
    if (loaded) return getPublicConfig();
    loaded = true;
    let raw = {};
    try {
      raw = JSON.parse(await io.readFile(filePath, "utf8"));
    } catch (error) {
      if (error?.code !== "ENOENT") throw new Error("Could not read settings.");
    }

    settings = cleanSettings(raw, DESKTOP_DEFAULTS);
    account = cleanAccount(raw.account);

    const plaintextToken = typeof raw.token === "string" ? raw.token : "";
    const plaintextWebhook = typeof raw.webhookUrl === "string" ? raw.webhookUrl : "";
    const plaintextDestinations = cleanDestinations(raw.destinations);
    if (plaintextToken || plaintextWebhook || Object.keys(plaintextDestinations).length) {
      token = plaintextToken;
      destinations = plaintextDestinations;
      if (plaintextWebhook && !destinations.default) destinations.default = plaintextWebhook;
      registerSecrets(token, ...Object.values(destinations));
      legacyPlaintextPending = true;
      if (encryptionAvailable()) {
        try {
          await persist();
        } catch {
          throw new Error("Could not migrate existing credentials to secure storage. The original settings file was left unchanged.");
        }
      } else {
        warning = "Secure credential storage is unavailable. Existing plaintext credentials were not rewritten and are available only for this session.";
      }
      return getPublicConfig();
    }

    if (raw.encryptedToken || raw.encryptedWebhookUrl || raw.encryptedDestinations) {
      opaqueEncryptedToken = typeof raw.encryptedToken === "string" ? raw.encryptedToken : "";
      opaqueEncryptedWebhookUrl = typeof raw.encryptedWebhookUrl === "string" ? raw.encryptedWebhookUrl : "";
      opaqueEncryptedDestinations = typeof raw.encryptedDestinations === "string" ? raw.encryptedDestinations : "";
      registerSecrets(opaqueEncryptedToken, opaqueEncryptedWebhookUrl, opaqueEncryptedDestinations);
      if (!encryptionAvailable()) {
        warning = "Saved credentials could not be unlocked because secure credential storage is unavailable.";
      } else {
        try {
          if (raw.encryptedToken) token = decrypt(raw.encryptedToken);
          if (raw.encryptedDestinations) destinations = cleanDestinations(JSON.parse(decrypt(raw.encryptedDestinations)));
          if (raw.encryptedWebhookUrl && !destinations.default) destinations.default = decrypt(raw.encryptedWebhookUrl);
          registerSecrets(token, ...Object.values(destinations));
        } catch {
          throw new Error("Saved credentials could not be decrypted.");
        }
      }
    }

    return getPublicConfig();
  }

  function getPublicConfig() {
    const secure = encryptionAvailable();
    return {
      config: { ...settings },
      destinationNames: Object.keys(destinations),
      tokenSaved: Boolean(opaqueEncryptedToken || (token && secure)),
      webhookSaved: Boolean(opaqueEncryptedWebhookUrl || opaqueEncryptedDestinations || (Object.keys(destinations).length && secure)),
      tokenAvailable: Boolean(token),
      webhookAvailable: Object.keys(destinations).length > 0,
      tokenSessionOnly: Boolean(token && !secure),
      webhookSessionOnly: Boolean(Object.keys(destinations).length && !secure),
      account,
      warning,
    };
  }

  function getFullConfig() {
    return { ...settings, token, destinations: { ...destinations } };
  }

  async function saveSettings(input = {}) {
    settings = cleanSettings(input, settings);
    if (typeof input.token === "string" && input.token.trim()) {
      if (token !== input.token.trim()) account = null;
      token = input.token.trim();
      if (encryptionAvailable()) opaqueEncryptedToken = "";
      registerSecrets(token);
    }
    if (typeof input.webhookUrl === "string" && input.webhookUrl.trim()) {
      destinations.default = input.webhookUrl.trim();
      if (encryptionAvailable()) opaqueEncryptedWebhookUrl = "";
      registerSecrets(destinations.default);
    }
    const result = await persist();
    return { ...getPublicConfig(), warning: result.warning };
  }

  async function setToken(value, identity = account) {
    token = String(value || "").trim();
    if (encryptionAvailable()) opaqueEncryptedToken = "";
    account = cleanAccount(identity);
    registerSecrets(token);
    await persist();
    return getPublicConfig();
  }

  async function setWebhookUrl(value) {
    destinations.default = String(value || "").trim();
    if (encryptionAvailable()) opaqueEncryptedWebhookUrl = "";
    registerSecrets(destinations.default);
    await persist();
    return getPublicConfig();
  }

  async function setDestination(name, value) {
    const key = String(name || "").trim();
    const url = String(value || "").trim();
    if (!key) throw new Error("Destination name is required.");
    if (!url) throw new Error("Destination webhook URL is required.");
    destinations[key] = url;
    if (encryptionAvailable()) {
      opaqueEncryptedDestinations = "";
      opaqueEncryptedWebhookUrl = "";
    }
    registerSecrets(url);
    await persist();
    return getPublicConfig();
  }

  async function removeDestination(name) {
    const key = String(name || "").trim();
    delete destinations[key];
    const removedNames = [key];
    settings = {
      ...settings,
      channels: Object.fromEntries(Object.entries(settings.channels || {}).map(([id, value]) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) return [id, value];
        const routed = Array.isArray(value.destinations)
          ? value.destinations.filter((destination) => !removedNames.includes(destination))
          : [];
        const next = { ...value };
        if (routed.length) next.destinations = routed;
        else delete next.destinations;
        return [id, next];
      })),
    };
    if (encryptionAvailable()) {
      opaqueEncryptedDestinations = "";
      opaqueEncryptedWebhookUrl = "";
    }
    await persist();
    return getPublicConfig();
  }

  async function removeDestinationsByWebhookId(webhookId) {
    const id = String(webhookId || "").trim();
    const removedNames = Object.entries(destinations)
      .filter(([, url]) => new RegExp(`/webhooks/${id}(?:/|$)`).test(String(url)))
      .map(([name]) => name);
    if (!removedNames.length) return { ...getPublicConfig(), removedDestinationNames: [] };
    for (const name of removedNames) delete destinations[name];
    settings = {
      ...settings,
      channels: Object.fromEntries(Object.entries(settings.channels || {}).map(([id, value]) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) return [id, value];
        const routed = Array.isArray(value.destinations)
          ? value.destinations.filter((destination) => !removedNames.includes(destination))
          : [];
        const next = { ...value };
        if (routed.length) next.destinations = routed;
        else delete next.destinations;
        return [id, next];
      })),
    };
    if (encryptionAvailable()) {
      opaqueEncryptedDestinations = "";
      opaqueEncryptedWebhookUrl = "";
    }
    await persist();
    return { ...getPublicConfig(), removedDestinationNames: removedNames };
  }

  async function forgetAccount() {
    token = "";
    opaqueEncryptedToken = "";
    account = null;
    await persist({ allowLegacyRemoval: true });
    return getPublicConfig();
  }

  return {
    load,
    saveSettings,
    setToken,
    setWebhookUrl,
    setDestination,
    removeDestination,
    removeDestinationsByWebhookId,
    forgetAccount,
    getPublicConfig,
    getFullConfig,
  };
}
