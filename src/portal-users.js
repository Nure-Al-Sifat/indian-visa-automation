// Portal user accounts, password hashing, signed session cookies, and
// per-account ownership mapping for the separate User Portal (/user).
// Stored in DATA_DIR/portal-users.json so existing credentials.json and
// booking automation remain 100% untouched.
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

const USERNAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{1,31}$/;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export function hashPassword(password) {
  const raw = String(password ?? "");
  if (raw.length < 4) throw new Error("Password must be at least 4 characters.");
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(raw, salt, 64).toString("hex");
  return `scrypt:${salt}:${derived}`;
}

export function verifyPassword(password, stored) {
  const raw = String(password ?? "");
  const parts = String(stored ?? "").split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, hex] = parts;
  if (!salt || !hex) return false;
  try {
    const expected = Buffer.from(hex, "hex");
    const actual = scryptSync(raw, salt, 64);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

export function parseCookies(cookieHeader) {
  const out = {};
  const raw = String(cookieHeader || "");
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function signSessionToken(payload, secret, ttlMs = SESSION_TTL_MS) {
  const body = { ...payload, exp: Date.now() + ttlMs };
  const data = Buffer.from(JSON.stringify(body), "utf8").toString("base64url");
  const sig = createHmac("sha256", secret).update(data).digest("base64url");
  return `${data}.${sig}`;
}

export function verifySessionToken(token, secret) {
  if (!token || !secret || typeof token !== "string") return null;
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const data = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expectedSig = createHmac("sha256", secret).update(data).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.exp !== "number" || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

export class PortalUserStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = {
      sessionSecret: process.env.IVAC_SESSION_SECRET || randomBytes(32).toString("hex"),
      users: {},
      accountOwners: {},
      paymentMethods: {},
      archives: {},
      auditLogs: {},
    };
    this.loaded = false;
  }

  async load() {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        this.data = {
          sessionSecret:
            process.env.IVAC_SESSION_SECRET ||
            (typeof parsed.sessionSecret === "string" && parsed.sessionSecret.length >= 16
              ? parsed.sessionSecret
              : randomBytes(32).toString("hex")),
          users: parsed.users && typeof parsed.users === "object" ? parsed.users : {},
          accountOwners:
            parsed.accountOwners && typeof parsed.accountOwners === "object" ? parsed.accountOwners : {},
          paymentMethods:
            parsed.paymentMethods && typeof parsed.paymentMethods === "object" ? parsed.paymentMethods : {},
          archives: parsed.archives && typeof parsed.archives === "object" ? parsed.archives : {},
          auditLogs: parsed.auditLogs && typeof parsed.auditLogs === "object" ? parsed.auditLogs : {},
        };
      }
    } catch (error) {
      if (error.code !== "ENOENT") {
        console.warn(`portal-users.json could not be read: ${error.message}`);
      }
    }
    this.loaded = true;
    return this.data;
  }

  async save() {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const temp = `${this.filePath}.tmp`;
    await writeFile(temp, `${JSON.stringify(this.data, null, 2)}\n`, "utf8");
    await rename(temp, this.filePath);
  }

  get secret() {
    return this.data.sessionSecret;
  }

  validateUsername(username) {
    const clean = String(username ?? "").trim();
    if (!USERNAME_PATTERN.test(clean)) {
      throw new Error("Username must be 2-32 characters (letters, numbers, ., _, -).");
    }
    return clean;
  }

  listUsers() {
    return Object.values(this.data.users)
      .map((u) => ({
        username: u.username,
        disabled: Boolean(u.disabled),
        createdAt: u.createdAt || null,
        accounts: Object.entries(this.data.accountOwners)
          .filter(([, owner]) => owner === u.username)
          .map(([acct]) => acct),
      }))
      .sort((a, b) => a.username.localeCompare(b.username));
  }

  getUser(username) {
    const clean = String(username ?? "").trim();
    return this.data.users[clean] || null;
  }

  async createUser({ username, password }) {
    const clean = this.validateUsername(username);
    if (this.data.users[clean]) {
      throw new Error(`User "${clean}" already exists.`);
    }
    this.data.users[clean] = {
      username: clean,
      passwordHash: hashPassword(password),
      disabled: false,
      createdAt: new Date().toISOString(),
    };
    await this.save();
    return { username: clean, disabled: false, createdAt: this.data.users[clean].createdAt, accounts: [] };
  }

  async updateUser(username, { password, disabled } = {}) {
    const user = this.getUser(username);
    if (!user) throw new Error(`User "${username}" not found.`);
    if (password !== undefined && String(password).length > 0) {
      user.passwordHash = hashPassword(password);
    }
    if (disabled !== undefined) {
      user.disabled = Boolean(disabled);
    }
    await this.save();
    return { username: user.username, disabled: Boolean(user.disabled), createdAt: user.createdAt };
  }

  async deleteUser(username) {
    const clean = String(username ?? "").trim();
    if (!this.data.users[clean]) throw new Error(`User "${clean}" not found.`);
    delete this.data.users[clean];
    for (const [acct, owner] of Object.entries(this.data.accountOwners)) {
      if (owner === clean) delete this.data.accountOwners[acct];
    }
    await this.save();
  }

  authenticateUser(username, password) {
    const user = this.getUser(username);
    if (!user || user.disabled) return null;
    if (!verifyPassword(password, user.passwordHash)) return null;
    return { username: user.username };
  }

  getAccountOwner(accountName) {
    return this.data.accountOwners[accountName] || null;
  }

  async setAccountOwner(accountName, username) {
    if (!username) {
      delete this.data.accountOwners[accountName];
    } else {
      this.data.accountOwners[accountName] = username;
    }
    await this.save();
  }

  async clearAccountOwner(accountName) {
    if (this.data.accountOwners[accountName]) {
      delete this.data.accountOwners[accountName];
      await this.save();
    }
  }

  listPaymentMethods(username) {
    const list = this.data.paymentMethods?.[username];
    return Array.isArray(list) ? list : [];
  }

  async addPaymentMethod(username, { type = "MFS", provider = "Rocket", accountNumber, pin }) {
    const cleanNum = String(accountNumber ?? "").trim();
    const cleanPin = String(pin ?? "").trim();
    if (!cleanNum) throw new Error("Account number is required.");
    if (!cleanPin) throw new Error("PIN is required.");
    this.data.paymentMethods ||= {};
    this.data.paymentMethods[username] ||= [];
    const entry = {
      id: randomBytes(6).toString("hex"),
      type: String(type || "MFS"),
      provider: String(provider || "Rocket"),
      accountNumber: cleanNum,
      pin: cleanPin,
      active: false,
      usedCount: 0,
      createdAt: new Date().toISOString(),
    };
    this.data.paymentMethods[username].unshift(entry);
    await this.save();
    return entry;
  }

  async togglePaymentMethod(username, id, active) {
    const list = this.listPaymentMethods(username);
    const item = list.find((m) => m.id === id);
    if (!item) throw new Error("Payment method not found.");
    item.active = active !== undefined ? Boolean(active) : !item.active;
    await this.save();
    return item;
  }

  async deletePaymentMethod(username, id) {
    const list = this.listPaymentMethods(username);
    const idx = list.findIndex((m) => m.id === id);
    if (idx === -1) throw new Error("Payment method not found.");
    list.splice(idx, 1);
    await this.save();
  }

  listArchives(username) {
    const list = this.data.archives?.[username];
    return Array.isArray(list) ? list : [];
  }

  async addArchive(username, entry) {
    if (!username || !entry) return;
    this.data.archives ||= {};
    this.data.archives[username] ||= [];
    this.data.archives[username].unshift({
      ...entry,
      archivedAt: new Date().toISOString(),
    });
    if (this.data.archives[username].length > 200) {
      this.data.archives[username].length = 200;
    }
    await this.save();
  }

  listAuditLogs(username) {
    const list = this.data.auditLogs?.[username];
    return Array.isArray(list) ? list : [];
  }

  async addAuditLog(username, action, detail = "") {
    if (!username) return;
    this.data.auditLogs ||= {};
    this.data.auditLogs[username] ||= [];
    this.data.auditLogs[username].unshift({
      id: randomBytes(4).toString("hex"),
      action,
      detail,
      at: new Date().toISOString(),
    });
    if (this.data.auditLogs[username].length > 100) {
      this.data.auditLogs[username].length = 100;
    }
    await this.save();
  }
}
