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
  let webhookUrl = "";
  let account = null;
  let warning = null;
  let loaded = false;
  let legacyPlaintextPending = false;
  let opaqueEncryptedToken = "";
  let opaqueEncryptedWebhookUrl = "";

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
    if (webhookUrl) output.encryptedWebhookUrl = encrypt(webhookUrl);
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
        ...(allowLegacyRemoval && legacyPlaintextPending && webhookUrl ? { webhookUrl } : {}),
        ...(opaqueEncryptedToken ? { encryptedToken: opaqueEncryptedToken } : {}),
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
    if (plaintextToken || plaintextWebhook) {
      token = plaintextToken;
      webhookUrl = plaintextWebhook;
      registerSecrets(token, webhookUrl);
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

    if (raw.encryptedToken || raw.encryptedWebhookUrl) {
      opaqueEncryptedToken = typeof raw.encryptedToken === "string" ? raw.encryptedToken : "";
      opaqueEncryptedWebhookUrl = typeof raw.encryptedWebhookUrl === "string" ? raw.encryptedWebhookUrl : "";
      registerSecrets(opaqueEncryptedToken, opaqueEncryptedWebhookUrl);
      if (!encryptionAvailable()) {
        warning = "Saved credentials could not be unlocked because secure credential storage is unavailable.";
      } else {
        try {
          if (raw.encryptedToken) token = decrypt(raw.encryptedToken);
          if (raw.encryptedWebhookUrl) webhookUrl = decrypt(raw.encryptedWebhookUrl);
          registerSecrets(token, webhookUrl);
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
      tokenSaved: Boolean(opaqueEncryptedToken || (token && secure)),
      webhookSaved: Boolean(opaqueEncryptedWebhookUrl || (webhookUrl && secure)),
      tokenAvailable: Boolean(token),
      webhookAvailable: Boolean(webhookUrl),
      tokenSessionOnly: Boolean(token && !secure),
      webhookSessionOnly: Boolean(webhookUrl && !secure),
      account,
      warning,
    };
  }

  function getFullConfig() {
    return { ...settings, token, webhookUrl };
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
      webhookUrl = input.webhookUrl.trim();
      if (encryptionAvailable()) opaqueEncryptedWebhookUrl = "";
      registerSecrets(webhookUrl);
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
    webhookUrl = String(value || "").trim();
    if (encryptionAvailable()) opaqueEncryptedWebhookUrl = "";
    registerSecrets(webhookUrl);
    await persist();
    return getPublicConfig();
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
    forgetAccount,
    getPublicConfig,
    getFullConfig,
  };
}
