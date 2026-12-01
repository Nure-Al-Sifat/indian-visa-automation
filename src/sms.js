// SMS from the account phones (sent by an Android "SMS to webhook" app):
// phone-number matching, OTP extraction, access tokens and a small store.
//
// Store: SQLite (node:sqlite, Node 22+) at <dir>/sms.sqlite, or a JSON-lines
// file <dir>/sms.jsonl on older Node versions. Same interface for both.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

// ---------------------------------------------------------------------------
// Numbers and OTPs
// ---------------------------------------------------------------------------

// "+8801712345678", "8801712345678", "01712345678", "1712345678" -> "01712345678".
// Returns "" when it is not a Bangladeshi mobile number.
export function normalizeBdNumber(raw) {
  let digits = String(raw ?? "").replace(/\D/g, "");
  if (digits.startsWith("880")) digits = digits.slice(2);
  else if (digits.startsWith("88") && digits.length === 13) digits = digits.slice(2);
  if (digits.length === 10 && digits.startsWith("1")) digits = `0${digits}`;
  return /^01[3-9]\d{8}$/.test(digits) ? digits : "";
}

const OTP_WORDS = /\b(?:otp|one[- ]time|code|pin|verification|verify|password)\b/i;

// The OTP in an SMS: a 4-8 digit number, preferring one next to a word like
// "OTP"/"code" and 6 digits (the portal's length). Phone numbers, years and
// amounts with separators are skipped. Returns null when there is none.
const DIGIT_WORDS = { zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9" };
const WORD = "(?:zero|one|two|three|four|five|six|seven|eight|nine)";
// Seen live: the IVAC SMS spells the OTP out, for example
// "(IVACBD) For security, type the following sequence when prompted
//  Zero_Seven_Zero_Nine_Zero_Six ." -> "070906".
const SPELLED_OTP = new RegExp(`(?<![a-z])${WORD}(?:[\\s_\\-,.]+${WORD}){3,7}(?![a-z])`, "gi");

export function extractOtp(text) {
  const message = String(text ?? "");
  const spelled = [...message.matchAll(SPELLED_OTP)].map((match) =>
    match[0].toLowerCase().split(/[^a-z]+/).filter(Boolean).map((word) => DIGIT_WORDS[word]).join(""));
  if (spelled.length) return spelled.find((code) => code.length === 6) || spelled[0];
  const candidates = [];
  for (const match of message.matchAll(/(?<![\d+.,:/-])\d{4,8}(?![\d.,:/-]?\d)/g)) {
    const value = match[0];
    const index = match.index;
    const around = message.slice(Math.max(0, index - 40), index + value.length + 25);
    let score = 0;
    if (OTP_WORDS.test(around)) score += 4;
    if (value.length === 6) score += 3;
    if (/^(?:19|20)\d{2}$/.test(value)) score -= 3; // a year
    if (/(?:tk|bdt|taka|৳)\s*$/i.test(message.slice(Math.max(0, index - 6), index))) score -= 5; // an amount
    candidates.push({ value, score, index });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.score - a.score || a.index - b.index);
  return candidates[0].score >= 3 ? candidates[0].value : null;
}

export const maskOtp = (otp) => (otp ? `${otp.slice(0, 2)}${"•".repeat(Math.max(0, otp.length - 4))}${otp.slice(-2)}` : "");

// Accepts the field names used by the common forwarder apps.
export function readSmsPayload(body = {}) {
  const pick = (...keys) => {
    for (const key of keys) {
      if (body[key] !== undefined && body[key] !== null && String(body[key]).trim() !== "") return String(body[key]).trim();
    }
    return "";
  };
  const message = pick("message", "text", "body", "msg", "content", "sms");
  const from = pick("from", "sender", "phone", "address", "originatingAddress");
  const to = pick("to", "receiver", "recipient", "sim", "simNumber", "number", "msisdn");
  const stamp = pick("receivedAt", "received_at", "timestamp", "receivedStamp", "sentStamp", "time", "date");
  let receivedAt = null;
  if (stamp) {
    const numeric = Number(stamp);
    const time = Number.isFinite(numeric) ? (numeric < 1e12 ? numeric * 1000 : numeric) : Date.parse(stamp);
    if (Number.isFinite(time)) receivedAt = time;
  }
  return { message: message.slice(0, 2000), from: from.slice(0, 64), to: to.slice(0, 32), receivedAt };
}

// ---------------------------------------------------------------------------
// Tokens: stored only as SHA-256 hashes; the token itself is shown once.
// ---------------------------------------------------------------------------

const hashToken = (token) => createHash("sha256").update(String(token)).digest("hex");

export class SmsTokens {
  constructor(file) {
    this.file = file;
    this.tokens = [];
  }

  async load() {
    try {
      const json = JSON.parse(await readFile(this.file, "utf8"));
      this.tokens = Array.isArray(json.tokens) ? json.tokens : [];
    } catch {
      this.tokens = [];
    }
    return this;
  }

  async save() {
    await mkdir(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.tmp`;
    await writeFile(temp, `${JSON.stringify({ tokens: this.tokens }, null, 2)}\n`, "utf8");
    await rename(temp, this.file);
  }

  // account: an account name (SMS from that phone belong to it), or null for a
  // shared token (the SMS must then say which number it was sent to).
  async create(account = null, label = "") {
    const token = `sms_${randomBytes(24).toString("base64url")}`;
    const entry = {
      id: randomUUID().slice(0, 8),
      hash: hashToken(token),
      account: account || null,
      label: String(label || "").slice(0, 40),
      createdAt: Date.now(),
      lastUsedAt: null,
    };
    this.tokens.push(entry);
    await this.save();
    return { token, entry: this.describe(entry) };
  }

  async revoke(id) {
    const before = this.tokens.length;
    this.tokens = this.tokens.filter((entry) => entry.id !== id);
    if (this.tokens.length !== before) await this.save();
    return before !== this.tokens.length;
  }

  // Tokens of a removed or renamed account stop working.
  async revokeAccount(account) {
    const before = this.tokens.length;
    this.tokens = this.tokens.filter((entry) => entry.account !== account);
    if (this.tokens.length !== before) await this.save();
  }

  find(token) {
    if (!token) return null;
    const wanted = Buffer.from(hashToken(token), "hex");
    for (const entry of this.tokens) {
      const stored = Buffer.from(entry.hash, "hex");
      if (stored.length === wanted.length && timingSafeEqual(stored, wanted)) return entry;
    }
    return null;
  }

  async touch(entry) {
    entry.lastUsedAt = Date.now();
    await this.save().catch(() => {});
  }

  describe(entry) {
    return { id: entry.id, account: entry.account, label: entry.label, createdAt: entry.createdAt, lastUsedAt: entry.lastUsedAt };
  }

  list() {
    return this.tokens.map((entry) => this.describe(entry));
  }
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

// Record: { id, arrivedAt, receivedAt, to, from, message, otp, account,
//           tokenId, deliveredAt, note }
export async function openSmsStore(dir, { prefer = "sqlite" } = {}) {
  await mkdir(dir, { recursive: true });
  if (prefer === "sqlite") {
    try {
      const { DatabaseSync } = await import("node:sqlite");
      return new SqliteSmsStore(DatabaseSync, path.join(dir, "sms.sqlite"));
    } catch {}
  }
  return new JsonlSmsStore(path.join(dir, "sms.jsonl")).load();
}

class SqliteSmsStore {
  // The database is opened for each operation and closed again, so the file
  // is never held open (Windows locks open files, which blocks clean-up).
  constructor(DatabaseSync, file) {
    this.kind = "sqlite";
    this.DatabaseSync = DatabaseSync;
    this.file = file;
    this.use((db) => db.exec(`CREATE TABLE IF NOT EXISTS sms (
      id TEXT PRIMARY KEY,
      arrived_at INTEGER NOT NULL,
      received_at INTEGER,
      to_number TEXT,
      from_number TEXT,
      message TEXT,
      otp TEXT,
      account TEXT,
      token_id TEXT,
      delivered_at INTEGER,
      note TEXT
    );
    CREATE INDEX IF NOT EXISTS sms_account_time ON sms (account, arrived_at);
    CREATE INDEX IF NOT EXISTS sms_to_time ON sms (to_number, arrived_at);`));
  }

  use(fn) {
    const db = new this.DatabaseSync(this.file);
    try {
      return fn(db);
    } finally {
      db.close();
    }
  }

  static row(row) {
    return row && {
      id: row.id,
      arrivedAt: row.arrived_at,
      receivedAt: row.received_at ?? null,
      to: row.to_number || "",
      from: row.from_number || "",
      message: row.message || "",
      otp: row.otp || null,
      account: row.account || null,
      tokenId: row.token_id || null,
      deliveredAt: row.delivered_at ?? null,
      note: row.note || "",
    };
  }

  async add(record) {
    const full = { id: randomUUID(), deliveredAt: null, note: "", ...record };
    this.use((db) => db.prepare(`INSERT INTO sms (id, arrived_at, received_at, to_number, from_number, message, otp, account, token_id, delivered_at, note)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      full.id, full.arrivedAt, full.receivedAt ?? null, full.to || null, full.from || null, full.message || null,
      full.otp || null, full.account || null, full.tokenId || null, full.deliveredAt ?? null, full.note || null,
    ));
    return full;
  }

  async update(id, patch) {
    const current = SqliteSmsStore.row(this.use((db) => db.prepare("SELECT * FROM sms WHERE id = ?").get(id)));
    if (!current) return null;
    const next = { ...current, ...patch };
    this.use((db) => db.prepare("UPDATE sms SET delivered_at = ?, note = ?, account = ? WHERE id = ?")
      .run(next.deliveredAt ?? null, next.note || null, next.account || null, id));
    return next;
  }

  async recent({ account = null, limit = 50 } = {}) {
    const rows = this.use((db) => (account
      ? db.prepare("SELECT * FROM sms WHERE account = ? ORDER BY arrived_at DESC LIMIT ?").all(account, limit)
      : db.prepare("SELECT * FROM sms ORDER BY arrived_at DESC LIMIT ?").all(limit)));
    return rows.map(SqliteSmsStore.row);
  }

  async prune(olderThanMs) {
    this.use((db) => db.prepare("DELETE FROM sms WHERE arrived_at < ?").run(Date.now() - olderThanMs));
  }

  close() {
    // Nothing stays open.
  }
}

class JsonlSmsStore {
  constructor(file) {
    this.kind = "jsonl";
    this.file = file;
    this.records = [];
  }

  async load() {
    try {
      const byId = new Map();
      for (const line of (await readFile(this.file, "utf8")).split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const record = JSON.parse(line);
          byId.set(record.id, { ...(byId.get(record.id) || {}), ...record });
        } catch {}
      }
      this.records = [...byId.values()].sort((a, b) => a.arrivedAt - b.arrivedAt);
    } catch {}
    return this;
  }

  async rewrite() {
    const temp = `${this.file}.tmp`;
    await writeFile(temp, this.records.map((record) => JSON.stringify(record)).join("\n") + (this.records.length ? "\n" : ""), "utf8");
    await rename(temp, this.file);
  }

  async add(record) {
    const full = { id: randomUUID(), deliveredAt: null, note: "", ...record };
    this.records.push(full);
    await appendFile(this.file, `${JSON.stringify(full)}\n`, "utf8");
    return full;
  }

  async update(id, patch) {
    const record = this.records.find((item) => item.id === id);
    if (!record) return null;
    Object.assign(record, patch);
    await appendFile(this.file, `${JSON.stringify({ id, ...patch })}\n`, "utf8");
    return record;
  }

  async recent({ account = null, limit = 50 } = {}) {
    const list = account ? this.records.filter((record) => record.account === account) : this.records;
    return list.slice(-limit).reverse();
  }

  async prune(olderThanMs) {
    const cutoff = Date.now() - olderThanMs;
    const before = this.records.length;
    this.records = this.records.filter((record) => record.arrivedAt >= cutoff);
    if (before !== this.records.length) await this.rewrite();
  }

  close() {}
}

// The newest unused OTP for an account that arrived at or after `since`.
export async function latestUnusedOtp(store, account, since) {
  for (const record of await store.recent({ account, limit: 20 })) {
    if (record.arrivedAt < since) break;
    if (record.otp && !record.deliveredAt) return record;
  }
  return null;
}
