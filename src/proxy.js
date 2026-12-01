// Optional proxy per account.
//
// An account can name its own proxy; otherwise the panel's default proxy is
// used; with neither, the browser connects directly. Two common ways of
// writing a proxy are accepted:
//   http://user:pass@host:8080      (URL form; also https://, socks5://)
//   host:8080:user:pass             (provider form; host:8080 without login)
// The proxy is fixed for the whole run: the portal can sign an account out
// when its address changes mid-session, so it is never switched once a page
// of the portal has been opened.
import { log } from "./logger.js";

export const PROXY_PROTOCOLS = new Set(["http", "https", "socks5"]);
export const PROXY_ON_FAIL = new Set(["stop", "direct"]);

function checkPort(port, original) {
  const number = Number(port);
  if (!/^\d{1,5}$/.test(String(port)) || number < 1 || number > 65535) {
    throw new Error(`Proxy "${maskProxy(original)}" has an invalid port; use a number from 1 to 65535.`);
  }
  return number;
}

function checkHost(host, original) {
  if (!host || !/^[a-z0-9.-]+$/i.test(host) || host.startsWith(".") || host.endsWith(".")) {
    throw new Error(`Proxy "${maskProxy(original)}" has an invalid host.`);
  }
  return host.toLowerCase();
}

// Returns null for an empty value, otherwise
// { protocol, host, port, server, username?, password? }. Throws on a value
// that is not a usable proxy.
export function parseProxy(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;

  if (/^[a-z0-9]+:\/\//i.test(raw)) {
    let url;
    try {
      url = new URL(raw);
    } catch {
      throw new Error(`Proxy "${maskProxy(raw)}" could not be read. Example: http://user:pass@host:8080`);
    }
    const protocol = url.protocol.replace(/:$/, "").toLowerCase();
    if (!PROXY_PROTOCOLS.has(protocol)) {
      throw new Error(`Proxy protocol "${protocol}" is not supported; use http, https or socks5.`);
    }
    if (!url.port) throw new Error(`Proxy "${maskProxy(raw)}" needs a port, for example host:8080.`);
    if (url.pathname && url.pathname !== "/") throw new Error(`Proxy "${maskProxy(raw)}" should not have a path.`);
    const host = checkHost(url.hostname, raw);
    const port = checkPort(url.port, raw);
    const username = decodeURIComponent(url.username || "");
    const password = decodeURIComponent(url.password || "");
    if (password && !username) throw new Error(`Proxy "${maskProxy(raw)}" has a password but no username.`);
    if (protocol === "socks5" && username) {
      // Chromium cannot sign in to a SOCKS5 proxy with a username and password.
      throw new Error("A SOCKS5 proxy with a username and password is not supported by Chrome; use the provider's HTTP address or an IP-allowlisted SOCKS5 proxy.");
    }
    return {
      protocol,
      host,
      port,
      server: `${protocol}://${host}:${port}`,
      ...(username ? { username } : {}),
      ...(password ? { password } : {}),
    };
  }

  // host:port or host:port:user:pass (the password may itself contain ':').
  const parts = raw.split(":");
  if (parts.length !== 2 && parts.length < 4) {
    throw new Error(`Proxy "${maskProxy(raw)}" could not be read. Use host:port, host:port:user:pass or http://user:pass@host:port.`);
  }
  const host = checkHost(parts[0], raw);
  const port = checkPort(parts[1], raw);
  const username = parts.length >= 4 ? parts[2] : "";
  const password = parts.length >= 4 ? parts.slice(3).join(":") : "";
  if (parts.length >= 4 && (!username || !password)) {
    throw new Error(`Proxy "${maskProxy(raw)}" has an empty username or password.`);
  }
  return {
    protocol: "http",
    host,
    port,
    server: `http://${host}:${port}`,
    ...(username ? { username, password } : {}),
  };
}

// Never shows the password: "http://user:***@host:8080". Works on text that
// does not parse too, so it is safe in error messages.
export function maskProxy(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  if (/^[a-z0-9]+:\/\//i.test(raw)) {
    return raw.replace(/^([a-z0-9]+:\/\/)([^@/]*)@/i, (whole, scheme, login) => {
      const user = login.split(":")[0];
      return `${scheme}${user ? `${user}:***` : "***"}@`;
    });
  }
  const parts = raw.split(":");
  if (parts.length >= 4) return `${parts[0]}:${parts[1]}:${parts[2]}:***`;
  return raw;
}

// A short, password-free description for logs and the panel.
export function describeProxy(proxy) {
  if (!proxy) return "Direct (no proxy)";
  return `${proxy.protocol}://${proxy.username ? `${proxy.username}:***@` : ""}${proxy.host}:${proxy.port}`;
}

// The proxy an account uses: its own, else the default, else none.
// Returns { source: "account" | "default" | "direct", proxy, error? }. A value
// that cannot be read is reported, never silently replaced.
export function resolveProxy({ accountProxy = "", defaultProxy = "" } = {}) {
  for (const [source, value] of [["account", accountProxy], ["default", defaultProxy]]) {
    if (!String(value ?? "").trim()) continue;
    try {
      return { source, proxy: parseProxy(value) };
    } catch (error) {
      return { source, proxy: null, error: error.message };
    }
  }
  return { source: "direct", proxy: null };
}

// Playwright's `proxy` launch/context option.
export function toPlaywrightProxy(proxy) {
  if (!proxy) return undefined;
  return {
    server: proxy.server,
    ...(proxy.username ? { username: proxy.username } : {}),
    ...(proxy.password ? { password: proxy.password } : {}),
  };
}

// Checks the route before any portal page is opened, using the browser
// context's own network (so it goes through the proxy exactly as the pages
// will). Returns { ok, ms, status?, error? }.
export async function checkRoute(context, url, { timeout = 20_000 } = {}) {
  const started = Date.now();
  try {
    const response = await context.request.get(url, { timeout, maxRedirects: 3, failOnStatusCode: false });
    const status = response.status();
    await response.dispose().catch(() => {});
    // 407: the proxy refused the username/password.
    if (status === 407) return { ok: false, ms: Date.now() - started, status, error: "the proxy refused the username or password (HTTP 407)" };
    // Any other answer means the route works, even if the portal itself is
    // closed (403) or busy (5xx); those are handled by the booking flow.
    return { ok: true, ms: Date.now() - started, status };
  } catch (error) {
    const message = String(error.message || error).split("\n")[0];
    return { ok: false, ms: Date.now() - started, error: message.replace(/https?:\/\/[^\s]*@/g, "***@") };
  }
}

// Logs and returns what to do after a failed check: "stop" or "direct".
export function decideOnFailure(onFail, check, proxy) {
  const mode = PROXY_ON_FAIL.has(onFail) ? onFail : "stop";
  log.error(`Proxy ${describeProxy(proxy)} is not working: ${check.error}.`);
  if (mode === "direct") {
    log.warn("Continuing without a proxy (setting: if the proxy fails, use a direct connection). This happens only before the portal is opened.");
  }
  return mode;
}
