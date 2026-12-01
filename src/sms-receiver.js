// A separate, small web server that only accepts SMS from the phones:
//   POST /api/sms/incoming   (Authorization: Bearer <token>, JSON or form body)
//   GET  /api/sms/ping       (same token; lets the phone app test the link)
// The control panel itself stays reachable only from this computer; this
// server is the one door the phones (same Wi-Fi, or a tunnel) can use.
import http from "node:http";
import os from "node:os";
import { readSmsPayload } from "./sms.js";

const MAX_BODY = 16 * 1024;
const PER_TOKEN_PER_MINUTE = 30;

function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function tokenFrom(req) {
  const auth = String(req.headers.authorization || "");
  const bearer = auth.match(/^Bearer\s+(\S+)$/i);
  return bearer ? bearer[1] : String(req.headers["x-sms-token"] || "").trim();
}

async function readBody(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > MAX_BODY) throw Object.assign(new Error("Request too large."), { status: 413 });
  }
  const type = String(req.headers["content-type"] || "");
  if (!raw.trim()) return {};
  if (/application\/x-www-form-urlencoded/i.test(type)) return Object.fromEntries(new URLSearchParams(raw));
  try {
    const json = JSON.parse(raw);
    return json && typeof json === "object" && !Array.isArray(json) ? json : {};
  } catch {
    // Some apps send the bare SMS text.
    if (/^text\/plain/i.test(type)) return { message: raw };
    throw Object.assign(new Error("Body must be JSON (or form fields)."), { status: 400 });
  }
}

export const SMS_PATHS = new Set(["/api/sms/incoming", "/api/sms/ping"]);

// The request handler, shared by the separate receiver port and the panel's
// own address (a hosted panel has only one public address).
// tokens: SmsTokens; onSms(payload, tokenEntry) -> result object for the reply.
export function createSmsHandler({ tokens, onSms, now = () => Date.now() }) {
  const hits = new Map(); // token id -> recent request times
  const limited = (id) => {
    const cutoff = now() - 60_000;
    const list = (hits.get(id) || []).filter((time) => time > cutoff);
    list.push(now());
    hits.set(id, list);
    return list.length > PER_TOKEN_PER_MINUTE;
  };

  return async (req, res) => {
    const pathname = new URL(req.url, "http://sms.local").pathname;
    const incoming = pathname === "/api/sms/incoming";
    const ping = pathname === "/api/sms/ping";
    if (!incoming && !ping) return send(res, 404, { ok: false, error: "Not found." });
    if ((incoming && req.method !== "POST") || (ping && req.method !== "GET")) {
      return send(res, 405, { ok: false, error: incoming ? "Use POST." : "Use GET." });
    }
    const entry = tokens.find(tokenFrom(req));
    if (!entry) return send(res, 401, { ok: false, error: "Missing or wrong token (Authorization: Bearer <token>)." });
    if (limited(entry.id)) return send(res, 429, { ok: false, error: "Too many SMS from this token; wait a minute." });
    if (ping) return send(res, 200, { ok: true, account: entry.account || null });
    try {
      const payload = readSmsPayload(await readBody(req));
      if (!payload.message) return send(res, 400, { ok: false, error: "The SMS text is missing (field \"message\")." });
      const result = await onSms(payload, entry);
      return send(res, result.ok === false ? 422 : 200, result);
    } catch (error) {
      return send(res, error.status || 500, { ok: false, error: error.message });
    }
  };
}

export function createSmsReceiver(options) {
  return http.createServer(createSmsHandler(options));
}

// Addresses on this computer a phone on the same Wi-Fi can use.
export function lanAddresses() {
  const found = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list || []) {
      if (item.family === "IPv4" && !item.internal && !item.address.startsWith("169.254.")) found.push(item.address);
    }
  }
  return found;
}
