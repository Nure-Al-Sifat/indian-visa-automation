// Accepts SMS from the account phones:
//   POST /api/sms/incoming              body has "to" (the phone's number)
//   POST /api/sms/incoming/01XXXXXXXXX  the number in the address instead
//   GET  /api/sms/ping/01XXXXXXXXX      lets the phone app test the link
// The phone number decides which account an SMS belongs to; no token is
// needed. A token (Authorization: Bearer <token>) is optional, or required
// when the panel setting "Require token" is on. Used both on the panel's own
// address and on the separate receiver port.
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

function clientAddress(req) {
  return String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "").split(",")[0].trim();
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

export const isSmsPath = (pathname) => /^\/api\/sms\/(?:incoming|ping)(?:\/[^/]*)?$/.test(pathname);

// The request handler, shared by the separate receiver port and the panel's
// own address (a hosted panel has only one public address).
// tokens: SmsTokens; onSms(payload, entry) -> result for the reply (entry is the
// token, or { anonymous: true } without one); accountFor(number) -> account
// name or null; requireToken() -> boolean.
export function createSmsHandler({ tokens, onSms, accountFor = async () => null, requireToken = () => false, now = () => Date.now() }) {
  const hits = new Map(); // token id or client address -> recent request times
  const limited = (id) => {
    const cutoff = now() - 60_000;
    const list = (hits.get(id) || []).filter((time) => time > cutoff);
    list.push(now());
    hits.set(id, list);
    return list.length > PER_TOKEN_PER_MINUTE;
  };

  return async (req, res) => {
    const pathname = new URL(req.url, "http://sms.local").pathname;
    if (!isSmsPath(pathname)) return send(res, 404, { ok: false, error: "Not found." });
    const [, , , kind, numberInPath = ""] = pathname.split("/");
    const incoming = kind === "incoming";
    if ((incoming && req.method !== "POST") || (!incoming && req.method !== "GET")) {
      return send(res, 405, { ok: false, error: incoming ? "Use POST." : "Use GET." });
    }
    const rawToken = tokenFrom(req);
    let entry;
    if (rawToken) {
      entry = tokens.find(rawToken);
      if (!entry) return send(res, 401, { ok: false, error: "Wrong token." });
    } else if (requireToken()) {
      return send(res, 401, { ok: false, error: "A token is required (Authorization: Bearer <token>)." });
    } else {
      entry = { id: null, account: null, anonymous: true };
    }
    if (limited(entry.id || `ip:${clientAddress(req)}`)) return send(res, 429, { ok: false, error: "Too many SMS; wait a minute." });
    const number = decodeURIComponent(numberInPath);
    if (!incoming) {
      const account = number ? await accountFor(number) : entry.account;
      if (!account) return send(res, 404, { ok: false, error: number ? "No account uses this number." : "Add the phone number: /api/sms/ping/01XXXXXXXXX" });
      return send(res, 200, { ok: true, account });
    }
    try {
      const payload = readSmsPayload(await readBody(req));
      if (!payload.to && number) payload.to = number;
      if (!payload.message) return send(res, 400, { ok: false, error: "The SMS text is missing (field \"message\")." });
      const result = await onSms(payload, entry);
      return send(res, result.status || (result.ok === false ? 422 : 200), result);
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
