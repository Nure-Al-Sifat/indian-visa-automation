// Control panel server: a local web page to manage accounts (number,
// password, Webfile PDFs), start one or all bookings, pass OTPs to the
// running bookings and watch every account's live status.
//
// Only this computer can reach it (it listens on 127.0.0.1), and every
// change must come from the panel page itself (custom header + origin check),
// because the panel handles passwords.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { parseAccounts, safeAccountName } from "./accounts.js";
import { PortalUserStore, parseCookies, signSessionToken, verifySessionToken } from "./portal-users.js";
import { LightNodeClient } from "./lightnode.js";
import { maskProxy, parseProxy, resolveProxy, describeProxy } from "./proxy.js";
import { SmsTokens, extractOtp, latestUnusedOtp, maskOtp, normalizeBdNumber, openSmsStore } from "./sms.js";
import { createSmsHandler, createSmsReceiver, isSmsPath, lanAddresses } from "./sms-receiver.js";
import { BrowserPool, cleanAccountSession, discoverExtensionsSync } from "./browser-pool.js";
import { CircuitBreaker } from "./circuit-breaker.js";
import { BLOCKED_BUTTON_PATTERN, validateRule } from "./unknown-events.js";
import { CREDENTIALS_PATH, DATA_DIR, DOC_ROOT, LOGS_ROOT, SESSIONS_ROOT, USER_DATA_ROOT, DATA_DIR_FROM_ENV, carryOverIntoDataDir, storageInfo } from "./data-paths.js";
import { SessionLogger } from "./session-logger.js";
import {
  analyzeScreenStatus,
  captureScreen,
  clickAt,
  findTemplate,
  pressKey,
  readDataFile,
  runVisionWorkflow,
  typeText,
} from "./vision-bot.js";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Account data paths (IVAC_DATA_DIR puts them all on one persistent volume).
const SETTINGS_PATH = path.join(DATA_DIR, "panel-settings.json");
const CUSTOM_RUNNER = Boolean(process.env.IVAC_RUNNER);
const RUNNER_PATH = process.env.IVAC_RUNNER ? path.resolve(process.env.IVAC_RUNNER) : path.join(PROJECT_ROOT, "src", "index.js");
const EXTENSIONS_ROOT = process.env.IVAC_EXTENSIONS_ROOT ? path.resolve(process.env.IVAC_EXTENSIONS_ROOT) : path.join(PROJECT_ROOT, "extensions");
const PANEL_HTML = path.join(PROJECT_ROOT, "src", "panel", "index.html");
const USER_HTML = path.join(PROJECT_ROOT, "src", "panel", "user.html");
const lightnode = new LightNodeClient({ configPath: path.join(DATA_DIR, "lightnode.json") });
const ADMIN_PASSWORD = process.env.IVAC_ADMIN_PASSWORD || "";
const portalUsers = new PortalUserStore(path.join(DATA_DIR, "portal-users.json"));
const IS_CONTAINER = existsSync("/.dockerenv") || Boolean(process.env.DOCKER_CONTAINER || process.env.KUBERNETES_SERVICE_HOST);

const VNC_PORT = Number(process.env.IVAC_VNC_PORT || 5900);
const NOVNC_DIR = process.env.IVAC_NOVNC_DIR ? path.resolve(process.env.IVAC_NOVNC_DIR) : "/usr/share/novnc";
let xvfbProcess = null;
let fluxboxProcess = null;
let x11vncProcess = null;
let vncEnabled = false;
async function startVirtualDisplayIfNeeded() {
  if (process.platform !== "linux") return false;
  if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) return false;
  if (process.env.IVAC_HEADLESS === "1") return false;

  const which = spawnSync("which", ["Xvfb"], { encoding: "utf8" });
  const xvfbBin = which.status === 0 ? which.stdout.trim() : existsSync("/usr/bin/Xvfb") ? "/usr/bin/Xvfb" : "";
  if (!xvfbBin) return false;

  // Start system DBus if missing so Chrome doesn't log dbus socket errors
  if (!existsSync("/run/dbus/system_bus_socket")) {
    const dbusWhich = spawnSync("which", ["dbus-daemon"], { encoding: "utf8" });
    const dbusBin = dbusWhich.status === 0 ? dbusWhich.stdout.trim() : existsSync("/usr/bin/dbus-daemon") ? "/usr/bin/dbus-daemon" : "";
    if (dbusBin) {
      await mkdir("/run/dbus", { recursive: true }).catch(() => {});
      spawnSync(dbusBin, ["--system", "--fork"], { stdio: "ignore" });
    }
  }

  const display = ":99";
  if (!existsSync("/tmp/.X11-unix/X99")) {
    xvfbProcess = spawn(xvfbBin, [display, "-screen", "0", "1280x800x24", "-nolisten", "tcp", "-ac"], {
      stdio: "ignore",
      detached: false,
    });
    xvfbProcess.unref();
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && !existsSync("/tmp/.X11-unix/X99")) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  process.env.DISPLAY = display;
  console.log(`Virtual display active for VPS (${display}, 1280x800x24) — Chrome will run in headed mode.`);

  // Start lightweight window manager (fluxbox) so Chrome gets proper desktop window geometry & focus
  const wmWhich = spawnSync("which", ["fluxbox"], { encoding: "utf8" });
  const wmBin = wmWhich.status === 0 ? wmWhich.stdout.trim() : existsSync("/usr/bin/fluxbox") ? "/usr/bin/fluxbox" : "";
  if (wmBin) {
    fluxboxProcess = spawn(wmBin, [], {
      env: { ...process.env, DISPLAY: display },
      stdio: "ignore",
      detached: false,
    });
    fluxboxProcess.unref();
  }

  const vncWhich = spawnSync("which", ["x11vnc"], { encoding: "utf8" });
  const vncBin = vncWhich.status === 0 ? vncWhich.stdout.trim() : existsSync("/usr/bin/x11vnc") ? "/usr/bin/x11vnc" : "";
  if (vncBin) {
    x11vncProcess = spawn(
      vncBin,
      ["-display", display, "-forever", "-shared", "-nopw", "-rfbport", String(VNC_PORT), "-listen", "127.0.0.1", "-quiet"],
      { stdio: "ignore", detached: false },
    );
    x11vncProcess.unref();
    vncEnabled = existsSync(NOVNC_DIR);
    console.log(`Interactive VNC server active on 127.0.0.1:${VNC_PORT} (noVNC web UI: ${vncEnabled ? "ready" : "not found"}).`);
  }
  return true;
}

await startVirtualDisplayIfNeeded();
const HAS_NO_DISPLAY = process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
const PORT = Number(process.env.IVAC_PANEL_PORT || process.env.PORT || 4370);
const HOST = process.env.IVAC_PANEL_HOST || process.env.HOST || (IS_CONTAINER || process.env.PORT || process.env.IVAC_ALLOWED_HOSTS ? "0.0.0.0" : "127.0.0.1");
const DEFAULT_STAGGER_SECONDS = Math.max(0, Number(process.env.IVAC_STAGGER_SECONDS ?? 20));
const MAX_PDF_BYTES = 500 * 1024;
const MAX_LOGS = 400;
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$/;
const NUMBER_PATTERN = /^01\d{9}$/;

// ---------------------------------------------------------------------------
// Hybrid System Runtime Settings, Browser Pool, Circuit Breaker & Session Logs
// ---------------------------------------------------------------------------

const VALID_ROLES = new Set(["normal", "radar", "standby"]);

const settings = {
  maxConcurrent: Math.max(1, Number(process.env.IVAC_MAX_CONCURRENT || 10)),
  staggerSeconds: DEFAULT_STAGGER_SECONDS,
  poolMode: process.env.IVAC_POOL_MODE !== "0",
  maxContextsPerBrowser: Math.max(1, Number(process.env.IVAC_MAX_CONTEXTS_PER_BROWSER || 10)),
  blockAssets: process.env.IVAC_BLOCK_ASSETS === "1",
  journalMode: process.env.IVAC_JOURNAL_MODE === "full" ? "full" : "on-demand",
  circuitBreakerEnabled: process.env.IVAC_CIRCUIT_BREAKER !== "0",
  headless: process.env.IVAC_HEADLESS === "1" || (process.env.IVAC_HEADLESS !== "0" && HAS_NO_DISPLAY),
  extensionsEnabled: process.env.IVAC_EXTENSIONS_ENABLED === "1",
  radarIntervalSeconds: Math.max(3, Number(process.env.IVAC_RADAR_INTERVAL_SECONDS || 10)),
  accountRoles: {},
  // Used by accounts that have no proxy of their own; empty means direct.
  defaultProxy: process.env.IVAC_DEFAULT_PROXY || "",
  // When a proxy does not work before the portal is opened: "stop" the
  // account, or continue with a "direct" connection.
  proxyOnFail: process.env.IVAC_PROXY_ON_FAIL === "direct" ? "direct" : "stop",
  // SMS receiver: a separate port the account phones send their SMS to.
  smsReceiverEnabled: process.env.IVAC_SMS_RECEIVER === "1",
  smsPort: Math.max(1024, Math.min(65535, Number(process.env.IVAC_SMS_PORT || 4371))),
  // Off: the phone number alone decides (no token needed).
  smsRequireToken: process.env.IVAC_SMS_REQUIRE_TOKEN === "1",
};

// Checks a proxy value from the panel. The panel shows the saved value with
// the password hidden; sending that masked text back keeps the saved value.
// Returns { value } or { error }.
function acceptProxyInput(input, current = "") {
  const typed = String(input ?? "").trim();
  if (typed && current && typed === maskProxy(current)) return { value: current };
  try {
    parseProxy(typed);
  } catch (error) {
    return { error: error.message };
  }
  return { value: typed };
}

const radarState = {
  status: "idle", // "idle" | "watching" | "open"
  detectedBy: null,
  detectedAt: null,
  detail: "",
};
const standbyWakeTimers = new Map();
let nextPeekId = 1;
const pendingPeeks = new Map();
let nextOcrId = 1;
const pendingOcr = new Map();
let nextInteractionId = 1;
const pendingInteractions = new Map();

function getAccountRole(name) {
  const role = settings.accountRoles?.[name];
  return VALID_ROLES.has(role) ? role : "normal";
}

function setAccountRole(name, role, { persist = true } = {}) {
  if (!VALID_ROLES.has(role)) return { ok: false, error: "Role must be normal, radar, or standby." };
  if (role === "normal") delete settings.accountRoles[name];
  else settings.accountRoles[name] = role;
  if (persist) void savePanelSettings();
  scheduleAccountBroadcast(name);
  broadcastSystemStatus();
  return { ok: true, role };
}

async function loadPanelSettings() {
  try {
    const raw = JSON.parse(await readFile(SETTINGS_PATH, "utf8"));
    if (raw.defaultProxy && acceptProxyInput(raw.defaultProxy).error) {
      console.warn("panel-settings.json: the saved default proxy cannot be read; it is ignored.");
      delete raw.defaultProxy;
    }
    applySettingsUpdate(raw, { persist: false });
  } catch {}
}

async function savePanelSettings() {
  try {
    const temp = `${SETTINGS_PATH}.tmp`;
    await writeFile(temp, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
    await rename(temp, SETTINGS_PATH);
  } catch {}
}

function applySettingsUpdate(patch = {}, { persist = true } = {}) {
  if (patch.maxConcurrent !== undefined) {
    settings.maxConcurrent = Math.max(1, Math.min(100, Math.round(Number(patch.maxConcurrent) || 10)));
  }
  if (patch.staggerSeconds !== undefined && !Number.isNaN(Number(patch.staggerSeconds))) {
    settings.staggerSeconds = Math.max(0, Math.min(180, Math.round(Number(patch.staggerSeconds))));
  }
  if (patch.poolMode !== undefined) settings.poolMode = Boolean(patch.poolMode);
  if (patch.maxContextsPerBrowser !== undefined) {
    settings.maxContextsPerBrowser = Math.max(1, Math.min(25, Math.round(Number(patch.maxContextsPerBrowser) || 10)));
  }
  if (patch.blockAssets !== undefined) settings.blockAssets = Boolean(patch.blockAssets);
  if (patch.journalMode === "full" || patch.journalMode === "on-demand") settings.journalMode = patch.journalMode;
  if (patch.circuitBreakerEnabled !== undefined) settings.circuitBreakerEnabled = Boolean(patch.circuitBreakerEnabled);
  if (patch.headless !== undefined) settings.headless = Boolean(patch.headless);
  if (patch.extensionsEnabled !== undefined) settings.extensionsEnabled = Boolean(patch.extensionsEnabled);
  if (patch.radarIntervalSeconds !== undefined && !Number.isNaN(Number(patch.radarIntervalSeconds))) {
    settings.radarIntervalSeconds = Math.max(3, Math.min(60, Math.round(Number(patch.radarIntervalSeconds))));
  }
  if (patch.defaultProxy !== undefined) {
    const accepted = acceptProxyInput(patch.defaultProxy, settings.defaultProxy);
    if (accepted.error) throw new Error(`Default proxy: ${accepted.error}`);
    settings.defaultProxy = accepted.value;
  }
  if (patch.proxyOnFail === "stop" || patch.proxyOnFail === "direct") settings.proxyOnFail = patch.proxyOnFail;
  if (patch.smsReceiverEnabled !== undefined) settings.smsReceiverEnabled = Boolean(patch.smsReceiverEnabled);
  if (patch.smsRequireToken !== undefined) settings.smsRequireToken = Boolean(patch.smsRequireToken);
  if (patch.smsPort !== undefined && Number.isInteger(Number(patch.smsPort))) {
    const port = Number(patch.smsPort);
    if (port < 1024 || port > 65535 || port === PORT) throw new Error(`SMS port: use a number from 1024 to 65535 other than the panel's ${PORT}.`);
    settings.smsPort = port;
  }
  if (patch.accountRoles && typeof patch.accountRoles === "object" && !Array.isArray(patch.accountRoles)) {
    const clean = {};
    for (const [k, v] of Object.entries(patch.accountRoles)) {
      if (VALID_ROLES.has(v) && v !== "normal") clean[k] = v;
    }
    settings.accountRoles = clean;
  }

  browserPool.configure({
    maxContextsPerBrowser: settings.maxContextsPerBrowser,
    headless: settings.headless,
  });
  circuitBreaker.configure({ enabled: settings.circuitBreakerEnabled });
  void syncSmsReceiver();
  if (persist) void savePanelSettings();
  broadcastSystemStatus();
  pumpQueue();
  return { ...settings };
}

const sessionLogger = new SessionLogger(LOGS_ROOT);
const browserPool = new BrowserPool({
  maxContextsPerBrowser: settings.maxContextsPerBrowser,
  headless: settings.headless,
  onChange: () => broadcastSystemStatus(),
});
const circuitBreaker = new CircuitBreaker({
  enabled: settings.circuitBreakerEnabled,
  onChange: () => {
    broadcastSystemStatus();
    pumpQueue();
  },
});

// ---------------------------------------------------------------------------
// Accounts on disk: credentials.json + doc_file/<name>/
// ---------------------------------------------------------------------------

async function readCredentialsJson() {
  try {
    return JSON.parse(await readFile(CREDENTIALS_PATH, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw new Error(`credentials.json could not be read: ${error.message}`);
  }
}

// Rules taught from the panel (read by every account; see src/unknown-events.js).
const RULES_PATH = path.join(DATA_DIR, "custom-rules.json");
async function readRules() {
  try {
    const json = JSON.parse(await readFile(RULES_PATH, "utf8"));
    return Array.isArray(json.rules) ? json.rules : [];
  } catch {
    return [];
  }
}
async function writeRules(rules) {
  await mkdir(DATA_DIR, { recursive: true });
  const temp = `${RULES_PATH}.tmp`;
  await writeFile(temp, `${JSON.stringify({ rules }, null, 2)}\n`, "utf8");
  await rename(temp, RULES_PATH);
}

async function writeCredentialsJson(json) {
  const temp = `${CREDENTIALS_PATH}.tmp`;
  await writeFile(temp, `${JSON.stringify(json, null, 2)}\n`, "utf8");
  await rename(temp, CREDENTIALS_PATH);
}

// The original single-account file is turned into a named account the first
// time the panel saves, and its PDFs move to that account's folder.
async function loadNamedAccounts() {
  const json = await readCredentialsJson();
  const parsed = parseAccounts(json);
  if (parsed.mode !== "single") {
    const named = {};
    for (const account of parsed.accounts) {
      named[account.name] = {
        contactNumber: account.contactNumber,
        password: account.password,
        ...(account.proxy ? { proxy: account.proxy } : {}),
      };
    }
    return { named, legacy: null };
  }
  return { named: {}, legacy: parsed.accounts[0] };
}

async function migrateLegacyIfNeeded() {
  const { named, legacy } = await loadNamedAccounts();
  if (!legacy) return named;
  const name = "account1";
  await writeFile(path.join(path.dirname(CREDENTIALS_PATH), "credentials.single-backup.json"), await readFile(CREDENTIALS_PATH, "utf8"), "utf8");
  const folder = path.join(DOC_ROOT, name);
  await mkdir(folder, { recursive: true });
  for (const entry of await readdir(DOC_ROOT, { withFileTypes: true }).catch(() => [])) {
    if (entry.isFile() && /\.pdf$/i.test(entry.name)) {
      await rename(path.join(DOC_ROOT, entry.name), path.join(folder, entry.name));
    }
  }
  const migrated = { [name]: { contactNumber: legacy.contactNumber, password: legacy.password } };
  await writeCredentialsJson(migrated);
  return migrated;
}

async function listDocs(name) {
  const folder = path.join(DOC_ROOT, safeAccountName(name));
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  const pdfs = entries.filter((entry) => entry.isFile() && /\.pdf$/i.test(entry.name)).map((entry) => entry.name).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const docs = [];
  for (const [index, file] of pdfs.entries()) {
    const info = await stat(path.join(folder, file)).catch(() => null);
    docs.push({ file, sizeKB: info ? Math.ceil(info.size / 1024) : 0, primary: index === 0 });
  }
  return docs;
}

const maskNumber = (number) => (number && number.length >= 5 ? `${number.slice(0, 3)}${"•".repeat(number.length - 5)}${number.slice(-2)}` : "•••");

// ---------------------------------------------------------------------------
// Running bookings: Hybrid Pool + Concurrency Queue + Adaptive Circuit Breaker
// ---------------------------------------------------------------------------

const runners = new Map();
const launchQueue = []; // array of account names waiting to launch
let queueTimer = null;
let nextAllowedLaunchAt = 0;

function runnerFor(name) {
  if (!runners.has(name)) {
    runners.set(name, {
      name,
      child: null,
      launching: false,
      queued: false,
      browserId: null,
      state: "ready",
      startsAt: null,
      startedAt: null,
      page: null,
      pages: [],
      step: null,
      detail: "",
      lastMessage: "",
      needsOtp: false,
      otpStatus: "",
      question: null,
      logs: [],
      exitCode: null,
      paymentUrl: null,
    });
  }
  return runners.get(name);
}

function isRunningProcess(runner) {
  return Boolean(runner.child) || Boolean(runner.launching);
}

function isActive(runner) {
  return isRunningProcess(runner) || Boolean(runner.queued);
}

function runningCount() {
  let count = 0;
  for (const r of runners.values()) if (isRunningProcess(r)) count += 1;
  return count;
}

function addLog(runner, level, text) {
  const entry = { time: Date.now(), level, text };
  runner.logs.push(entry);
  if (runner.logs.length > MAX_LOGS) runner.logs.splice(0, runner.logs.length - MAX_LOGS);
  sessionLogger.writeLine(runner.name, level, text, entry.time);
  broadcast({ type: "log", name: runner.name, entry });
  return entry;
}

function handleRunnerMessage(runner, message) {
  switch (message.type) {
    case "state":
      if (!["needs-otp", "payment", "done"].includes(runner.state) || message.state === "starting") {
        runner.state = message.state;
      }
      if (message.state === "radar" && radarState.status === "idle") {
        radarState.status = "watching";
      }
      broadcastSystemStatus();
      break;
    case "proxy":
      // How this run connects: { status: "ok" | "failed" | "direct", route, ms?, error? }.
      runner.proxy = {
        status: message.status,
        source: message.source,
        route: message.route || "",
        ms: message.ms ?? null,
        error: message.error || "",
        fallback: Boolean(message.fallback),
      };
      break;
    case "log":
      addLog(runner, message.level, message.text);
      if (message.step) {
        runner.step = message.step;
        runner.detail = message.detail || "";
      }
      if (message.level !== "journal") runner.lastMessage = message.text;
      break;
    case "peek-result": {
      const pending = pendingPeeks.get(message.id);
      if (pending) {
        clearTimeout(pending.timer);
        pendingPeeks.delete(message.id);
        pending.resolve(message);
      }
      return;
    }
    case "ocr-result": {
      const pending = pendingOcr.get(message.id);
      if (pending) {
        clearTimeout(pending.timer);
        pendingOcr.delete(message.id);
        pending.resolve(message);
      }
      return;
    }
    case "interaction-result": {
      const pending = pendingInteractions.get(message.id);
      if (pending) {
        clearTimeout(pending.timer);
        pendingInteractions.delete(message.id);
        pending.resolve(message);
      }
      return;
    }
    case "portal-open":
      triggerAllStandby({ source: runner.name, detail: message.detail || "Portal login/booking is open" });
      return;
    case "api-metric":
      sessionLogger.recordApiMetric(runner.name, message);
      circuitBreaker.record({
        status: message.status,
        failed: message.failed,
        slow: message.slow,
        durationMs: message.durationMs,
        account: runner.name,
        detail: `${message.method || "GET"} ${message.path || "/"}`,
      });
      break;
    case "problem":
      // The account hit a problem it does not fix by itself (a new sign-in
      // would use an OTP); the panel lists it and offers a restart.
      runner.problem = { reason: String(message.reason || "Problem"), page: String(message.page || ""), at: Date.now() };
      broadcast({ type: "problem", name: runner.name, problem: runner.problem });
      broadcastSystemStatus();
      break;
    case "unknown-event":
      // An unknown page / popup / message, with details (see src/unknown-events.js).
      if (message.event && typeof message.event === "object") {
        runner.unknownEvents = [message.event, ...(runner.unknownEvents || []).filter((event) => event.id !== message.event.id)].slice(0, 20);
        broadcast({ type: "unknown-event", name: runner.name, event: message.event });
      }
      break;
    case "situation":
      // What the account's browser is doing right now (see src/situation.js).
      runner.situation = {
        state: message.state,
        key: message.key || null,
        label: message.label || "",
        detail: message.detail || "",
        since: message.since || Date.now(),
        heal: message.heal || null,
        window: message.window || null,
        receivedAt: Date.now(),
      };
      break;
    case "captcha":
      // Sent by the account the moment a CAPTCHA appears or clears.
      runner.captcha = { waiting: Boolean(message.waiting), since: message.time || Date.now(), path: message.path || "" };
      break;
    case "page": {
      const previousKey = runner.page?.key;
      runner.page = { key: message.key, label: message.label, path: message.path, tab: message.tab, turnstile: message.turnstile, buttons: message.buttons, alerts: message.alerts, time: message.time };
      if (previousKey !== message.key) {
        runner.pages.push({ key: message.key, label: message.label, path: message.path, time: message.time });
        if (runner.pages.length > 30) runner.pages.shift();
      }
      if (message.key === "otp") {
        if (!runner.otpStatus || runner.otpStatus === "verified") runner.otpStatus = "waiting";
      } else if (previousKey === "otp") {
        runner.needsOtp = false;
        runner.otpArrivedAt = null;
        runner.otpStatus = "verified";
      }
      if (message.key === "payment") runner.state = "payment";
      else if (message.key === "confirmed") runner.state = "done";
      else if (runner.state === "needs-otp" && message.key !== "otp" && message.key !== "login") runner.state = "running";
      break;
    }
    case "sign-in":
      // Every Sign In makes the earlier OTPs useless.
      runner.signInAt = Date.now();
      runner.otpArrivedAt = null;
      runner.needsOtp = false;
      if (runner.state === "needs-otp") runner.state = "running";
      break;
    case "need-otp":
      if (!runner.needsOtp) runner.otpSince = Date.now();
      runner.needsOtp = true;
      runner.otpStatus = message.rejected ? `rejected: ${message.rejected}` : "waiting";
      runner.state = "needs-otp";
      // The SMS often arrives before the OTP page is shown.
      void deliverPendingSms(runner.name).catch(() => {});
      break;
    case "payment-link":
      runner.paymentUrl = message.paymentUrl;
      runner.state = "payment";
      break;
    case "otp-received":
      runner.otpStatus = "received; filling it in";
      break;
    case "question":
      runner.question = { id: message.id, text: message.text };
      break;
    case "question-cancelled":
      if (runner.question?.id === message.id) runner.question = null;
      break;
    default:
      break;
  }
  scheduleAccountBroadcast(runner.name);
}

async function launchRunnerProcess(name) {
  const runner = runnerFor(name);
  if (isRunningProcess(runner)) return;
  runner.queued = false;
  runner.launching = true;
  runner.startsAt = null;
  runner.state = "starting";
  runner.startedAt = Date.now();
  runner.exitCode = null;
  runner.needsOtp = false;
  runner.otpStatus = "";
  runner.question = null;
  runner.pages = [];
  runner.page = null;
  runner.step = null;
  runner.detail = "";
  runner.browserId = null;
  runner.proxy = null;
  runner.captcha = null;
  runner.situation = null;
  runner.problem = null;

  const runRole = getAccountRole(name);
  const usePool = settings.poolMode && !CUSTOM_RUNNER && !settings.extensionsEnabled;
  sessionLogger.startSession(name, {
    role: runRole,
    poolMode: usePool,
    blockAssets: settings.blockAssets,
    journalMode: settings.journalMode,
    headless: settings.headless,
  });

  let wsEndpoint = "";
  if (usePool) {
    addLog(runner, "info", "Acquiring isolated context from shared browser pool...");
    try {
      const slot = await browserPool.acquire(name);
      // If stop was requested while Chrome was starting, release immediately
      if (!runner.launching) {
        browserPool.release(name);
        return;
      }
      wsEndpoint = slot.wsEndpoint;
      runner.browserId = slot.browserId;
      addLog(runner, "info", `Assigned to Shared Browser #${slot.browserId} (asset blocking: ${settings.blockAssets ? "ON" : "OFF"}, journal: ${settings.journalMode}).`);
    } catch (error) {
      runner.launching = false;
      runner.state = "error";
      addLog(runner, "error", `Shared browser pool launch failed: ${error.message}`);
      sessionLogger.endSession(name, { state: "error", pages: runner.pages });
      scheduleAccountBroadcast(name);
      broadcastSystemStatus();
      pumpQueue();
      return;
    }
  } else {
    addLog(
      runner,
      "info",
      settings.extensionsEnabled
        ? "Extensions enabled: starting dedicated persistent browser profile..."
        : "Starting dedicated browser process...",
    );
  }

  const smsLinked = await phoneForwardsSms(name);
  if (!runner.launching) return; // stopped meanwhile
  const child = spawn(process.execPath, [RUNNER_PATH], {
    cwd: PROJECT_ROOT,
    env: {
      ...process.env,
      IVAC_USER: name,
      IVAC_DASHBOARD: "1",
      IVAC_START_DELAY_MS: "0",
      IVAC_BLOCK_ASSETS: settings.blockAssets ? "1" : "0",
      IVAC_JOURNAL_MODE: settings.journalMode,
      IVAC_HEADLESS: settings.headless ? "1" : "0",
      IVAC_EXTENSIONS_ENABLED: settings.extensionsEnabled ? "1" : "0",
      IVAC_EXTENSIONS_ROOT: EXTENSIONS_ROOT,
      IVAC_RUN_MODE: runRole,
      IVAC_RADAR_INTERVAL_MS: String(settings.radarIntervalSeconds * 1000),
      IVAC_DEFAULT_PROXY: settings.defaultProxy,
      IVAC_PROXY_ON_FAIL: settings.proxyOnFail,
      IVAC_SMS_LINKED: smsLinked ? "1" : "0",
      ...(wsEndpoint ? { IVAC_BROWSER_WS: wsEndpoint } : {}),
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  runner.child = child;
  runner.launching = false;
  child.stdout.resume();
  child.stderr.on("data", (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (line.trim()) addLog(runner, "error", line.trim());
    }
  });
  child.on("message", (message) => handleRunnerMessage(runner, message));
  child.on("exit", (code) => {
    runner.child = null;
    runner.launching = false;
    runner.exitCode = code;
    runner.question = null;
    runner.needsOtp = false;
    if (runner.browserId !== null) {
      browserPool.release(name);
      runner.browserId = null;
    }
    if (!["payment", "done"].includes(runner.state)) {
      runner.state = code === 0 || code === null ? "stopped" : "error";
    }
    addLog(runner, code ? "error" : "info", code ? `The booking process ended with code ${code}.` : "The booking process ended.");
    if (runner.restartAfterExit) {
      runner.restartAfterExit = false;
      setTimeout(() => {
        addLog(runner, "info", "Restarting from the panel (Restart problem accounts).");
        startRunner(runner.name);
      }, 1_500);
    }
    sessionLogger.endSession(name, { state: runner.state, exitCode: code, pages: runner.pages });
    scheduleAccountBroadcast(name);
    broadcastSystemStatus();
    pumpQueue();
  });
  scheduleAccountBroadcast(name);
  broadcastSystemStatus();
}

function scheduleQueuePump(delayMs) {
  if (queueTimer) clearTimeout(queueTimer);
  queueTimer = setTimeout(() => {
    queueTimer = null;
    pumpQueue();
  }, Math.max(50, delayMs));
}

function updateQueuedEstimates() {
  const cb = circuitBreaker.status();
  const baseMs = settings.staggerSeconds * 1000;
  const effStaggerMs = circuitBreaker.effectiveStaggerMs(baseMs);
  const now = Date.now();
  const earliest = Math.max(now, nextAllowedLaunchAt, cb.cooldownUntil || 0);
  launchQueue.forEach((name, idx) => {
    const runner = runnerFor(name);
    if (!runner.queued) return;
    if (cb.state === "open" && cb.manualPause) {
      runner.startsAt = null;
    } else if (runningCount() + idx >= settings.maxConcurrent && idx >= Math.max(0, settings.maxConcurrent - runningCount())) {
      runner.startsAt = null; // waiting on concurrency slot
    } else {
      runner.startsAt = earliest + idx * effStaggerMs;
    }
    scheduleAccountBroadcast(name);
  });
}

function pumpQueue() {
  if (!launchQueue.length) {
    if (queueTimer) {
      clearTimeout(queueTimer);
      queueTimer = null;
    }
    return;
  }

  const cb = circuitBreaker.status();
  if (!circuitBreaker.canLaunch()) {
    updateQueuedEstimates();
    if (cb.cooldownUntil && cb.cooldownUntil > Date.now()) {
      scheduleQueuePump(cb.cooldownUntil - Date.now() + 100);
    }
    return;
  }

  while (launchQueue.length > 0 && runningCount() < settings.maxConcurrent) {
    const now = Date.now();
    if (now < nextAllowedLaunchAt) {
      updateQueuedEstimates();
      scheduleQueuePump(nextAllowedLaunchAt - now + 50);
      return;
    }
    const nextName = launchQueue.shift();
    const runner = runnerFor(nextName);
    if (!runner.queued) continue;
    const effStaggerMs = circuitBreaker.effectiveStaggerMs(settings.staggerSeconds * 1000);
    nextAllowedLaunchAt = now + effStaggerMs;
    void launchRunnerProcess(nextName);
  }

  updateQueuedEstimates();
  broadcastSystemStatus();
}

function enqueueRunner(name) {
  const runner = runnerFor(name);
  if (isActive(runner)) return { ok: false, error: `${name} is already running or queued.` };
  runner.queued = true;
  runner.state = "scheduled";
  launchQueue.push(name);
  addLog(runner, "info", `Added to launch queue (max concurrent: ${settings.maxConcurrent}, base stagger: ${settings.staggerSeconds}s).`);
  scheduleAccountBroadcast(name);
  pumpQueue();
  broadcastSystemStatus();
  return { ok: true };
}

function startRunner(name, { queued = false } = {}) {
  const runner = runnerFor(name);
  if (isActive(runner)) return { ok: false, error: `${name} is already running.` };
  if (queued) return enqueueRunner(name);
  void launchRunnerProcess(name);
  return { ok: true };
}

function stopRunner(name) {
  const runner = runnerFor(name);
  if (standbyWakeTimers.has(name)) {
    clearTimeout(standbyWakeTimers.get(name));
    standbyWakeTimers.delete(name);
  }
  if (runner.queued) {
    runner.queued = false;
    runner.startsAt = null;
    runner.state = "stopped";
    const idx = launchQueue.indexOf(name);
    if (idx !== -1) launchQueue.splice(idx, 1);
    addLog(runner, "info", "Queued start cancelled.");
    scheduleAccountBroadcast(name);
    broadcastSystemStatus();
    return { ok: true };
  }
  if (runner.launching && !runner.child) {
    runner.launching = false;
    runner.state = "stopped";
    browserPool.release(name);
    addLog(runner, "warn", "Start cancelled while acquiring browser.");
    scheduleAccountBroadcast(name);
    broadcastSystemStatus();
    pumpQueue();
    return { ok: true };
  }
  if (!runner.child) return { ok: false, error: `${name} is not running.` };
  const child = runner.child;
  addLog(runner, "warn", "Stopping: closing this account's browser.");
  try {
    child.send({ type: "stop" });
  } catch {}
  setTimeout(() => {
    if (runner.child === child) child.kill();
  }, 8_000);
  return { ok: true };
}

function sendToRunner(name, message) {
  const runner = runnerFor(name);
  if (!runner.child) return { ok: false, error: `${name} is not running.` };
  try {
    runner.child.send(message);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

function requestPeek(name) {
  const runner = runnerFor(name);
  if (!runner.child) return Promise.resolve({ ok: false, error: `${name} is not running.` });
  const id = nextPeekId++;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingPeeks.delete(id);
      resolve({ ok: false, error: `Timed out capturing screenshot for ${name}.` });
    }, 8_000);
    pendingPeeks.set(id, { resolve, timer });
    try {
      runner.child.send({ type: "peek", id });
    } catch (error) {
      clearTimeout(timer);
      pendingPeeks.delete(id);
      resolve({ ok: false, error: error.message });
    }
  });
}

function requestOcr(name) {
  const runner = runnerFor(name);
  if (!runner.child) return Promise.resolve({ ok: false, error: `${name} is not running.` });
  const id = nextOcrId++;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingOcr.delete(id);
      resolve({ ok: false, error: `Timed out reading the screen for ${name}. Try again after the browser is ready.` });
    }, 60_000);
    pendingOcr.set(id, { resolve, timer });
    try {
      runner.child.send({ type: "ocr", id });
    } catch (error) {
      clearTimeout(timer);
      pendingOcr.delete(id);
      resolve({ ok: false, error: error.message });
    }
  });
}

function requestInteraction(name, action) {
  const runner = runnerFor(name);
  if (!runner.child) return Promise.resolve({ ok: false, error: `${name} is not running.` });
  const id = nextInteractionId++;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingInteractions.delete(id);
      resolve({ ok: false, error: `Timed out sending the manual browser input to ${name}.` });
    }, 10_000);
    pendingInteractions.set(id, { resolve, timer });
    try {
      runner.child.send({ type: "interaction", id, ...action });
    } catch (error) {
      clearTimeout(timer);
      pendingInteractions.delete(id);
      resolve({ ok: false, error: error.message });
    }
  });
}

function wakeStandbyRunner(name, source = "operator") {
  const runner = runnerFor(name);
  if (standbyWakeTimers.has(name)) {
    clearTimeout(standbyWakeTimers.get(name));
    standbyWakeTimers.delete(name);
  }
  if (!runner.child) return { ok: false, error: `${name} is not running.` };
  const res = sendToRunner(name, { type: "go-live", source });
  if (res.ok) {
    runner.state = "running";
    addLog(runner, "success", `Go-Live triggered by ${source} — proceeding to sign in!`);
    scheduleAccountBroadcast(name);
    broadcastSystemStatus();
  }
  return res;
}

function triggerAllStandby({ source = "operator", detail = "" } = {}) {
  radarState.status = "open";
  radarState.detectedBy = source;
  radarState.detectedAt = Date.now();
  radarState.detail = detail || `Triggered by ${source}`;

  const standbyList = [];
  for (const [name, runner] of runners.entries()) {
    if (runner.child && runner.state === "standby") {
      standbyList.push(name);
    }
  }

  const gapMs = circuitBreaker.effectiveStaggerMs(settings.staggerSeconds * 1000);
  standbyList.forEach((name, idx) => {
    const delayMs = idx * gapMs;
    if (delayMs === 0) {
      wakeStandbyRunner(name, source);
    } else {
      const runner = runnerFor(name);
      addLog(runner, "info", `Portal open detected (${source})! Waking from Standby in ${Math.round(delayMs / 1000)}s...`);
      const t = setTimeout(() => {
        standbyWakeTimers.delete(name);
        wakeStandbyRunner(name, source);
      }, delayMs);
      standbyWakeTimers.set(name, t);
    }
  });

  broadcast({ type: "portal-open", source, detail: radarState.detail, triggeredCount: standbyList.length });
  broadcastSystemStatus();
  return { ok: true, triggered: standbyList };
}

function resetRadar() {
  for (const timer of standbyWakeTimers.values()) clearTimeout(timer);
  standbyWakeTimers.clear();
  let watching = false;
  for (const runner of runners.values()) {
    if (runner.child && runner.state === "radar") watching = true;
  }
  radarState.status = watching ? "watching" : "idle";
  radarState.detectedBy = null;
  radarState.detectedAt = null;
  radarState.detail = "";
  broadcastSystemStatus();
  return getRadarSummary();
}

function getRadarSummary() {
  let activeRadar = 0;
  let activeStandby = 0;
  for (const runner of runners.values()) {
    if (runner.child && runner.state === "radar") activeRadar += 1;
    if (runner.child && runner.state === "standby") activeStandby += 1;
  }
  const status = radarState.status === "open"
    ? "open"
    : activeRadar > 0
      ? "watching"
      : "idle";
  return {
    status,
    detectedBy: radarState.detectedBy,
    detectedAt: radarState.detectedAt,
    detail: radarState.detail,
    activeRadar,
    activeStandby,
  };
}

// ---------------------------------------------------------------------------
// Live updates (Server-Sent Events)
// ---------------------------------------------------------------------------

const eventClients = new Set();
const userEventClients = new Map(); // res -> username
const pendingBroadcasts = new Map();
let systemBroadcastTimer = null;

function toUserAccountView(view) {
  if (!view) return null;
  return {
    name: view.name,
    owner: view.owner || null,
    contact: view.contact,
    docs: view.docs || [],
    state: view.state,
    active: view.active,
    queued: view.queued,
    page: view.page || null,
    step: view.step,
    detail: view.detail,
    startedAt: view.startedAt || null,
    needsOtp: view.needsOtp,
    otpStatus: view.otpStatus || "",
    lastSms: view.lastSms ? { otp: view.lastSms.otp || null, receivedAt: view.lastSms.receivedAt || null } : null,
    paymentUrl: view.paymentUrl || null,
    exitCode: view.exitCode,
  };
}

function broadcast(event) {
  const data = `data: ${JSON.stringify(event)}\n\n`;
  for (const client of eventClients) client.write(data);

  if (userEventClients.size === 0) return;
  if (event.type === "account" && event.account?.name) {
    const owner = portalUsers.getAccountOwner(event.account.name);
    if (!owner) return;
    const payload = `data: ${JSON.stringify({ type: "account", account: toUserAccountView(event.account) })}\n\n`;
    for (const [res, username] of userEventClients) {
      if (username === owner) res.write(payload);
    }
  } else if (event.type === "removed" && event.name) {
    const owner = portalUsers.getAccountOwner(event.name);
    if (!owner) return;
    const payload = `data: ${JSON.stringify({ type: "account-deleted", name: event.name })}\n\n`;
    for (const [res, username] of userEventClients) {
      if (username === owner) res.write(payload);
    }
  }
}

function systemStatus() {
  return {
    settings: { ...settings, defaultProxy: maskProxy(settings.defaultProxy) },
    sms: smsStatus(),
    storage: storageInfo(),
    circuitBreaker: circuitBreaker.status(),
    pool: browserPool.stats(),
    radar: getRadarSummary(),
    runningCount: runningCount(),
    queuedCount: launchQueue.length,
    vncAvailable: Boolean(vncEnabled),
    extensions: discoverExtensionsSync(EXTENSIONS_ROOT).map((ext) => ext.name),
  };
}

function broadcastSystemStatus() {
  if (systemBroadcastTimer) return;
  systemBroadcastTimer = setTimeout(() => {
    systemBroadcastTimer = null;
    broadcast({ type: "system", ...systemStatus() });
  }, 80);
}

function scheduleAccountBroadcast(name) {
  if (pendingBroadcasts.has(name)) return;
  pendingBroadcasts.set(name, setTimeout(async () => {
    pendingBroadcasts.delete(name);
    const view = await accountView(name).catch(() => null);
    if (view) broadcast({ type: "account", account: view });
  }, 120));
}

function plannedRoute(accountProxy = "") {
  const choice = resolveProxy({ accountProxy, defaultProxy: settings.defaultProxy });
  if (choice.error) return { source: choice.source, route: "Invalid proxy", error: choice.error };
  return { source: choice.source, route: describeProxy(choice.proxy) };
}

async function accountView(name, { includeLogs = false } = {}) {
  const { named } = await loadNamedAccounts();
  const login = named[name];
  const runner = runnerFor(name);
  return {
    name,
    owner: portalUsers.getAccountOwner(name),
    role: getAccountRole(name),
    contact: login ? maskNumber(login.contactNumber) : "(no login)",
    // The account's own proxy (password hidden), and the route it will use.
    proxy: login?.proxy ? maskProxy(login.proxy) : "",
    plannedRoute: plannedRoute(login?.proxy),
    proxyRun: runner.proxy || null,
    captcha: runner.child ? runner.captcha || null : null,
    situation: runner.child ? runner.situation || null : null,
    unknownEvents: runner.unknownEvents || [],
    problem: runner.problem || null,
    hasLogin: Boolean(login),
    docs: await listDocs(name),
    state: runner.state,
    active: isActive(runner),
    queued: runner.queued,
    browserId: runner.browserId,
    startsAt: runner.startsAt,
    startedAt: runner.startedAt,
    page: runner.page,
    pages: runner.pages,
    step: runner.step,
    detail: runner.detail,
    lastMessage: runner.lastMessage,
    needsOtp: runner.needsOtp,
    // When this account started waiting for its OTP (for the panel's OTP bar).
    otpSince: runner.needsOtp ? runner.otpSince || null : null,
    otpStatus: runner.otpStatus,
    // An OTP of the latest sign-in that has not been used yet (Stop warns).
    unusedOtp: Boolean(runner.child && (runner.page?.key === "otp" || (runner.otpArrivedAt && Date.now() - runner.otpArrivedAt < 10 * 60_000))),
    question: runner.question,
    paymentUrl: runner.paymentUrl || null,
    // The latest SMS that carried an OTP.
    lastSms: smsStore ? smsView((await smsStore.recent({ account: name, limit: 10 })).find((record) => record.otp)) : null,
    exitCode: runner.exitCode,
    metrics: sessionLogger.getMetrics(name),
    ...(includeLogs ? { logs: runner.logs.slice(-200) } : {}),
  };
}

async function allAccountViews(options) {
  const { named, legacy } = await loadNamedAccounts();
  const names = Object.keys(named);
  return {
    accounts: await Promise.all(names.map((name) => accountView(name, options))),
    legacy: legacy ? { contact: maskNumber(legacy.contactNumber) } : null,
  };
}

// ---------------------------------------------------------------------------
// Saving an account from the panel form
// ---------------------------------------------------------------------------

function cleanPdfName(original, index) {
  const base = path.basename(String(original || `webfile-${index + 1}.pdf`))
    .replace(/\.pdf$/i, "")
    .replace(/^\s*\d{1,2}[\s._-]+/, "")
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, "_")
    .trim()
    .slice(0, 80) || `webfile-${index + 1}`;
  return `${String(index + 1).padStart(2, "0")} ${base}.pdf`;
}

async function saveAccount(form) {
  const name = String(form.get("name") || "").trim();
  const typedNumber = String(form.get("contactNumber") || "").replace(/\s+/g, "");
  const password = String(form.get("password") || "");
  const files = form.getAll("files").filter((file) => file && typeof file === "object" && file.size > 0);
  // Absent: keep the saved proxy. Empty: no proxy (direct).
  const proxyField = form.has("proxy") ? String(form.get("proxy") || "") : null;
  const docOrderRaw = form.get("docOrder");

  if (!NAME_PATTERN.test(name)) {
    return { ok: false, error: "Account name: 1-40 letters, numbers, spaces, - or _ (for example user1)." };
  }
  const named = await migrateLegacyIfNeeded();
  const existing = named[name];
  // Editing: an empty number keeps the current one.
  const contactNumber = typedNumber || existing?.contactNumber || "";
  if (!NUMBER_PATTERN.test(contactNumber)) {
    return { ok: false, error: "Contact number must be 11 digits starting with 01." };
  }
  if (!existing && !password.trim()) {
    return { ok: false, error: "Password is required for a new account." };
  }
  for (const [otherName, other] of Object.entries(named)) {
    if (otherName !== name && other.contactNumber === contactNumber) {
      return { ok: false, error: `This number is already used by ${otherName}. One portal account cannot run twice.` };
    }
  }

  let proxy = existing?.proxy || "";
  if (proxyField !== null) {
    const accepted = acceptProxyInput(proxyField, existing?.proxy || "");
    if (accepted.error) return { ok: false, error: `Proxy: ${accepted.error}` };
    proxy = accepted.value;
  }

  const folder = path.join(DOC_ROOT, safeAccountName(name));
  const buffers = [];
  let shouldWriteDocs = false;

  if (docOrderRaw !== null && String(docOrderRaw).trim() !== "") {
    let docOrder;
    try {
      docOrder = JSON.parse(String(docOrderRaw));
    } catch {
      return { ok: false, error: "Invalid document order payload." };
    }
    if (!Array.isArray(docOrder) || docOrder.length === 0) {
      return { ok: false, error: "Add at least one Webfile PDF (the first one is the Primary applicant)." };
    }
    if (docOrder.length > 4) {
      return { ok: false, error: "At most 4 Webfiles per account (1 Primary + 3 others)." };
    }
    const previous = (await readdir(folder).catch(() => []))
      .filter((file) => /\.pdf$/i.test(file))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const unchanged = previous.length === docOrder.length && docOrder.every(
      (item, idx) => item && item.kind === "existing" && item.file === previous[idx],
    );
    if (!unchanged) {
      if (runnerFor(name).child) {
        return { ok: false, error: `${name} is running. Stop it before changing its documents.` };
      }
      for (const [index, item] of docOrder.entries()) {
        if (!item || (item.kind !== "existing" && item.kind !== "new")) {
          return { ok: false, error: "Invalid document item in upload list." };
        }
        if (item.kind === "existing") {
          const safeFile = path.basename(String(item.file || ""));
          if (!safeFile || safeFile !== item.file || !previous.includes(safeFile)) {
            return { ok: false, error: `Saved PDF "${item.file}" could not be found.` };
          }
          const buffer = await readFile(path.join(folder, safeFile));
          buffers.push({ name: cleanPdfName(safeFile, index), buffer });
        } else {
          const file = files[item.index];
          if (!file) {
            return { ok: false, error: `Uploaded file #${index + 1} is missing.` };
          }
          const buffer = Buffer.from(await file.arrayBuffer());
          if (buffer.subarray(0, 5).toString("ascii") !== "%PDF-") {
            return { ok: false, error: `${file.name || `File ${index + 1}`} is not a PDF.` };
          }
          if (buffer.length > MAX_PDF_BYTES) {
            return { ok: false, error: `${file.name} is ${Math.ceil(buffer.length / 1024)} KB; the portal accepts at most 500 KB.` };
          }
          buffers.push({ name: cleanPdfName(file.name, index), buffer });
        }
      }
      shouldWriteDocs = true;
    }
  } else {
    if (!existing && files.length === 0) {
      return { ok: false, error: "Add at least one Webfile PDF (the first one is the Primary applicant)." };
    }
    if (files.length > 4) {
      return { ok: false, error: "At most 4 Webfiles per account (1 Primary + 3 others)." };
    }
    for (const [index, file] of files.entries()) {
      const buffer = Buffer.from(await file.arrayBuffer());
      if (buffer.subarray(0, 5).toString("ascii") !== "%PDF-") {
        return { ok: false, error: `${file.name || `File ${index + 1}`} is not a PDF.` };
      }
      if (buffer.length > MAX_PDF_BYTES) {
        return { ok: false, error: `${file.name} is ${Math.ceil(buffer.length / 1024)} KB; the portal accepts at most 500 KB.` };
      }
      buffers.push({ name: cleanPdfName(file.name, index), buffer });
    }
    if (runnerFor(name).child && files.length) {
      return { ok: false, error: `${name} is running. Stop it before replacing its documents.` };
    }
    shouldWriteDocs = buffers.length > 0;
  }

  named[name] = {
    contactNumber,
    password: password.trim() ? password : existing.password,
    ...(proxy ? { proxy } : {}),
  };
  await writeCredentialsJson(named);

  if (shouldWriteDocs && buffers.length) {
    await mkdir(folder, { recursive: true });
    // Earlier documents are kept aside, not deleted.
    const previous = (await readdir(folder).catch(() => [])).filter((file) => /\.pdf$/i.test(file));
    if (previous.length) {
      const archive = path.join(DOC_ROOT, "_replaced", `${safeAccountName(name)}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
      await mkdir(archive, { recursive: true });
      for (const file of previous) await rename(path.join(folder, file), path.join(archive, file));
    }
    for (const { name: fileName, buffer } of buffers) await writeFile(path.join(folder, fileName), buffer);
  }
  if (shouldWriteDocs || contactNumber !== existing.contactNumber || (password.trim() && password !== existing.password)) {
    await cleanAccountSession(name, {
      sessionsRoot: SESSIONS_ROOT,
      userDataRoot: USER_DATA_ROOT,
      projectRoot: DATA_DIR,
    }).catch(() => {});
  }
  scheduleAccountBroadcast(name);
  return { ok: true, account: await accountView(name) };
}

async function removeAccount(name) {
  const named = await migrateLegacyIfNeeded();
  if (!named[name]) return { ok: false, error: `${name} does not exist.` };
  if (isActive(runnerFor(name))) return { ok: false, error: `${name} is running. Stop it first.` };
  delete named[name];
  await writeCredentialsJson(named);
  await ensureSmsStore().then(() => smsTokens.revokeAccount(name)).catch(() => {});
  await cleanAccountSession(name, {
    sessionsRoot: SESSIONS_ROOT,
    userDataRoot: USER_DATA_ROOT,
    projectRoot: DATA_DIR,
  }).catch(() => {});
  const folder = path.join(DOC_ROOT, safeAccountName(name));
  const archive = path.join(DOC_ROOT, "_removed", `${safeAccountName(name)}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  await mkdir(path.dirname(archive), { recursive: true });
  await rename(folder, archive).catch(() => {});
  runners.delete(name);
  broadcast({ type: "removed", name });
  await portalUsers.clearAccountOwner(name).catch(() => {});
  return { ok: true };
}

// ---------------------------------------------------------------------------
// SMS from the account phones -> OTP filled in automatically
// ---------------------------------------------------------------------------

const SMS_DIR = path.join(DATA_DIR, "sms");
const SMS_HOST = process.env.IVAC_SMS_HOST || "0.0.0.0";
// The OTP SMS can arrive a little before the OTP page is shown.
const SMS_EARLY_MS = 3 * 60_000;
const SMS_KEEP_MS = 7 * 24 * 60 * 60_000;
const smsTokens = new SmsTokens(path.join(DATA_DIR, "sms-tokens.json"));
let smsStore = null;
let smsStorePromise = null;
let smsReceiver = null;
let smsReceiverPort = null;
let smsReceiverError = "";
let smsSyncChain = Promise.resolve();
// The same endpoint on the panel's own address (for a hosted panel).
let panelSmsHandler = null;
async function handlePanelSms(req, res) {
  await ensureSmsStore();
  if (!panelSmsHandler) panelSmsHandler = createSmsHandler(smsHandlerOptions());
  return panelSmsHandler(req, res);
}

function ensureSmsStore() {
  if (!smsStorePromise) {
    smsStorePromise = (async () => {
      await smsTokens.load();
      const store = await openSmsStore(SMS_DIR);
      await store.prune(SMS_KEEP_MS).catch(() => {});
      smsStore = store;
      return store;
    })();
  }
  return smsStorePromise;
}

function smsHandlerOptions() {
  return {
    tokens: smsTokens,
    onSms: handleIncomingSms,
    accountFor: accountForNumber,
    requireToken: () => settings.smsRequireToken,
  };
}

async function accountForNumber(raw) {
  const number = normalizeBdNumber(raw);
  if (!number) return null;
  const { named } = await loadNamedAccounts();
  return Object.keys(named).find((name) => normalizeBdNumber(named[name].contactNumber) === number) || null;
}

function smsView(record) {
  if (!record) return null;
  return {
    id: record.id,
    arrivedAt: record.arrivedAt,
    receivedAt: record.receivedAt ?? null,
    to: record.to ? maskNumber(record.to) : "",
    from: record.from || "",
    message: record.message || "",
    otp: record.otp || null,
    account: record.account || null,
    delivered: Boolean(record.deliveredAt) && record.note !== "skipped",
    note: record.note || "",
  };
}

function smsStatus() {
  const port = settings.smsPort;
  return {
    enabled: settings.smsReceiverEnabled,
    listening: Boolean(smsReceiver),
    port,
    error: smsReceiverError,
    store: smsStore?.kind || null,
    urls: SMS_HOST === "0.0.0.0" ? lanAddresses().map((ip) => `http://${ip}:${port}/api/sms/incoming`) : [`http://${SMS_HOST}:${port}/api/sms/incoming`],
    localUrl: `http://127.0.0.1:${port}/api/sms/incoming`,
    // Always available on the panel's own address too.
    panelPath: "/api/sms/incoming",
    requireToken: settings.smsRequireToken,
    tokens: smsTokens.list(),
  };
}

// Starts, moves or stops the receiver to match the settings (one at a time).
function syncSmsReceiver() {
  smsSyncChain = smsSyncChain.then(async () => {
    const wanted = settings.smsReceiverEnabled ? settings.smsPort : null;
    if (smsReceiver && smsReceiverPort === wanted) return;
    if (smsReceiver) {
      const old = smsReceiver;
      smsReceiver = null;
      smsReceiverPort = null;
      old.closeAllConnections?.();
      await new Promise((resolve) => old.close(() => resolve()));
    }
    smsReceiverError = "";
    if (wanted) {
      await ensureSmsStore();
      const server = createSmsReceiver(smsHandlerOptions());
      await new Promise((resolve) => {
        server.once("error", (error) => {
          smsReceiverError = error.code === "EADDRINUSE" ? `Port ${wanted} is already in use; choose another SMS port.` : error.message;
          resolve();
        });
        server.listen(wanted, SMS_HOST, () => {
          smsReceiver = server;
          smsReceiverPort = wanted;
          resolve();
        });
      });
      if (smsReceiver) console.log(`SMS receiver: listening on ${SMS_HOST}:${wanted} (POST /api/sms/incoming with a token).`);
      else console.warn(`SMS receiver could not start: ${smsReceiverError}`);
    }
    broadcastSystemStatus();
  }).catch((error) => {
    smsReceiverError = error.message;
    broadcastSystemStatus();
  });
  return smsSyncChain;
}

// Only OTPs that arrived after the latest Sign In are used. When this panel did
// not see the sign-in, the OTP may be a little older than the OTP page.
function otpValidSince(runner) {
  const waitingSince = runner.otpSince || Date.now();
  return runner.signInAt ? Math.max(runner.signInAt, waitingSince - 10 * 60_000) : waitingSince - SMS_EARLY_MS;
}

// A phone held back by a bad connection can forward an old SMS late; the
// phone's own time shows it (30s allowed for a clock that is off).
function isOtpForLatestSignIn(runner, record) {
  if (record.arrivedAt < otpValidSince(runner)) return false;
  return !(runner.signInAt && record.receivedAt && record.receivedAt < runner.signInAt - 30_000);
}

// True when this account's phone has sent an SMS to the panel lately.
async function phoneForwardsSms(name) {
  try {
    await ensureSmsStore();
    return (await smsStore.recent({ account: name, limit: 1 })).length > 0;
  } catch {
    return false;
  }
}

// Gives an SMS OTP to an account that is waiting for one. Returns true when sent.
async function deliverSmsOtp(name, record) {
  const runner = runnerFor(name);
  if (!record?.otp || record.deliveredAt || !runner.child || !runner.needsOtp || runner.smsDelivering) return false;
  if (!isOtpForLatestSignIn(runner, record)) return false;
  runner.smsDelivering = true;
  try {
    const result = sendToRunner(name, { type: "otp", code: record.otp });
    if (!result.ok) return false;
    const deliveredAt = Date.now();
    await smsStore.update(record.id, { deliveredAt, note: "filled in automatically" });
    record.deliveredAt = deliveredAt;
    record.note = "filled in automatically";
    runner.otpStatus = "sent from SMS";
    addLog(runner, "info", `OTP ${maskOtp(record.otp)} arrived by SMS${record.from ? ` from ${record.from}` : ""}; filled in automatically.`);
    scheduleAccountBroadcast(name);
    return true;
  } finally {
    runner.smsDelivering = false;
  }
}

async function deliverPendingSms(name) {
  await ensureSmsStore();
  const runner = runnerFor(name);
  const record = await latestUnusedOtp(smsStore, name, otpValidSince(runner));
  if (record) await deliverSmsOtp(name, record);
}

// An OTP typed in the panel makes the waiting SMS OTPs of that account stale.
async function skipWaitingSms(name) {
  await ensureSmsStore();
  for (const record of await smsStore.recent({ account: name, limit: 10 })) {
    if (record.otp && !record.deliveredAt && record.arrivedAt >= Date.now() - SMS_EARLY_MS * 2) {
      await smsStore.update(record.id, { deliveredAt: Date.now(), note: "skipped" });
    }
  }
}

// Called by the receiver for every SMS with a valid token.
async function handleIncomingSms(payload, tokenEntry) {
  await ensureSmsStore();
  const { named } = await loadNamedAccounts();
  const to = normalizeBdNumber(payload.to);
  if (tokenEntry.anonymous) {
    // Without a token the number must be one of the accounts; anything else
    // is refused and not stored.
    if (!to) return { ok: false, status: 400, error: "Send the phone number the SMS arrived on: \"to\" in the body, or /api/sms/incoming/01XXXXXXXXX." };
    if (!Object.values(named).some((login) => normalizeBdNumber(login.contactNumber) === to)) {
      return { ok: false, status: 404, error: "No account uses this number." };
    }
  } else {
    void smsTokens.touch(tokenEntry);
  }
  // The number the SMS was sent to decides; otherwise the token's account.
  let account = to ? Object.keys(named).find((name) => normalizeBdNumber(named[name].contactNumber) === to) || null : null;
  let note = "";
  if (!account && tokenEntry.account) {
    if (named[tokenEntry.account]) account = tokenEntry.account;
    else note = `the token's account "${tokenEntry.account}" no longer exists`;
  }
  if (!account && !note) note = to ? "no account uses this number" : "shared token: the SMS must include the \"to\" number";
  const otp = extractOtp(payload.message);
  const record = await smsStore.add({
    arrivedAt: Date.now(),
    receivedAt: payload.receivedAt,
    to: to || payload.to,
    from: payload.from,
    message: payload.message,
    otp,
    account,
    tokenId: tokenEntry.id || null,
    note,
  });
  if (account && otp && isOtpForLatestSignIn(runnerFor(account), record)) runnerFor(account).otpArrivedAt = record.arrivedAt;
  const delivered = account && otp ? await deliverSmsOtp(account, record) : false;
  broadcast({ type: "sms", sms: smsView(record) });
  if (account) scheduleAccountBroadcast(account);
  return {
    ok: true,
    stored: true,
    account,
    otp: otp ? maskOtp(otp) : null,
    delivered,
    note: note || (delivered ? "OTP filled in" : otp ? "stored; the account is not waiting for an OTP right now" : "stored; no OTP found in the text"),
  };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

const EXPLICIT_ALLOWED_HOSTS = (process.env.IVAC_ALLOWED_HOSTS || "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

function extractOriginHost(origin) {
  if (!origin) return "";
  try {
    return new URL(origin).host.toLowerCase();
  } catch {
    return "";
  }
}

function getRequestHost(req) {
  return String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim().toLowerCase();
}

function isHostAllowed(hostHeader) {
  if (!hostHeader) return false;
  const normalized = hostHeader.toLowerCase();
  if (EXPLICIT_ALLOWED_HOSTS.length === 0) return true;
  return (
    normalized === `127.0.0.1:${PORT}` ||
    normalized === `localhost:${PORT}` ||
    EXPLICIT_ALLOWED_HOSTS.includes(normalized) ||
    EXPLICIT_ALLOWED_HOSTS.includes(normalized.split(":")[0])
  );
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 10_000) throw new Error("Request too large.");
  }
  return raw ? JSON.parse(raw) : {};
}

async function readFormBody(req) {
  const length = Number(req.headers["content-length"] || 0);
  if (length > 4 * 1024 * 1024) throw new Error("Upload too large (4 PDFs of up to 500 KB each).");
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(", ") : value);
  }
  const reqHost = getRequestHost(req) || `127.0.0.1:${PORT}`;
  const request = new Request(`http://${reqHost}${req.url}`, { method: req.method, headers, body: Readable.toWeb(req), duplex: "half" });
  return request.formData();
}

function getAuthenticatedUser(req) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies.ivac_user_session;
  const payload = verifySessionToken(token, portalUsers.secret);
  if (!payload || payload.role !== "user" || !payload.username) return null;
  const user = portalUsers.getUser(payload.username);
  if (!user || user.disabled) return null;
  return { username: user.username };
}

function isAdminAuthenticated(req) {
  if (!ADMIN_PASSWORD) return true;
  const cookies = parseCookies(req.headers.cookie);
  const payload = verifySessionToken(cookies.ivac_admin_session, portalUsers.secret);
  return Boolean(payload && payload.role === "admin");
}

function cookieFlags(req) {
  const proto = String(req.headers["x-forwarded-proto"] || "").toLowerCase();
  return `HttpOnly; Path=/; SameSite=Lax${proto === "https" ? "; Secure" : ""}`;
}

async function handle(req, res) {
  // Phones send SMS here with their token (no panel page involved).
  if (isSmsPath(new URL(req.url, "http://panel.local").pathname)) return handlePanelSms(req, res);
  const reqHost = getRequestHost(req);
  if (!isHostAllowed(reqHost)) {
    return sendJson(res, 403, { ok: false, error: `Open the panel via an allowed host or http://127.0.0.1:${PORT}` });
  }
  const url = new URL(req.url, `http://${reqHost || `127.0.0.1:${PORT}`}`);
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    return createReadStream(PANEL_HTML).pipe(res);
  }
  if (req.method === "GET" && (url.pathname === "/user" || url.pathname === "/user/" || url.pathname === "/user/index.html")) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    return createReadStream(USER_HTML).pipe(res);
  }
  if (req.method === "GET" && url.pathname === "/api/admin/auth") {
    return sendJson(res, 200, {
      ok: true,
      required: Boolean(ADMIN_PASSWORD),
      authenticated: isAdminAuthenticated(req),
    });
  }
  if (req.method === "GET" && url.pathname === "/api/user/state") {
    const user = getAuthenticatedUser(req);
    if (!user) return sendJson(res, 401, { ok: false, error: "Please sign in first." });
    const { named } = await loadNamedAccounts();
    const ownedNames = Object.keys(named).filter((name) => portalUsers.getAccountOwner(name) === user.username);
    const accounts = await Promise.all(ownedNames.map((name) => accountView(name).then(toUserAccountView)));
    return sendJson(res, 200, {
      ok: true,
      user,
      accounts,
      paymentMethods: portalUsers.listPaymentMethods(user.username),
      archives: portalUsers.listArchives(user.username),
      auditLogs: portalUsers.listAuditLogs(user.username),
    });
  }
  if (req.method === "GET" && url.pathname === "/api/user/events") {
    const user = getAuthenticatedUser(req);
    if (!user) return sendJson(res, 401, { ok: false, error: "Please sign in first." });
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    res.write(": connected\n\n");
    userEventClients.set(res, user.username);
    const keepAlive = setInterval(() => res.write(": ping\n\n"), 20_000);
    req.on("close", () => {
      clearInterval(keepAlive);
      userEventClients.delete(res);
    });
    return undefined;
  }
  if (req.method === "GET" && !isAdminAuthenticated(req)) {
    return sendJson(res, 401, { ok: false, error: "Admin sign-in required." });
  }
  if (req.method === "GET" && (url.pathname === "/novnc" || url.pathname.startsWith("/novnc/"))) {
    if (!existsSync(NOVNC_DIR)) {
      return sendJson(res, 404, { ok: false, error: "noVNC is not installed on this machine." });
    }
    const rel = url.pathname === "/novnc" || url.pathname === "/novnc/" ? "vnc.html" : url.pathname.slice("/novnc/".length);
    const target = path.resolve(NOVNC_DIR, rel);
    if (!target.startsWith(path.resolve(NOVNC_DIR))) {
      return sendJson(res, 403, { ok: false, error: "Forbidden." });
    }
    const info = await stat(target).catch(() => null);
    if (!info || !info.isFile()) return sendJson(res, 404, { ok: false, error: "Not found." });
    const ext = path.extname(target).toLowerCase();
    const mime =
      ext === ".html" ? "text/html; charset=utf-8" :
      ext === ".js" || ext === ".mjs" ? "application/javascript; charset=utf-8" :
      ext === ".css" ? "text/css; charset=utf-8" :
      ext === ".svg" ? "image/svg+xml" :
      ext === ".png" ? "image/png" :
      ext === ".ico" ? "image/x-icon" :
      "application/octet-stream";
    res.writeHead(200, { "content-type": mime, "cache-control": "no-cache" });
    return createReadStream(target).pipe(res);
  }
  if (req.method === "GET" && url.pathname === "/api/state") {
    return sendJson(res, 200, {
      ok: true,
      staggerSeconds: settings.staggerSeconds,
      ...systemStatus(),
      ...(await allAccountViews({ includeLogs: true })),
    });
  }
  if (req.method === "GET" && url.pathname === "/api/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    res.write(": connected\n\n");
    eventClients.add(res);
    const keepAlive = setInterval(() => res.write(": ping\n\n"), 20_000);
    req.on("close", () => {
      clearInterval(keepAlive);
      eventClients.delete(res);
    });
    return undefined;
  }
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "accounts" && parts[2] && parts[3] === "logs" && parts[4] === "download") {
    const name = parts[2];
    const logData = await sessionLogger.readLatestLog(name);
    if (!logData) return sendJson(res, 404, { ok: false, error: `No saved session log found for ${name} yet.` });
    res.writeHead(200, {
      "content-type": "text/plain; charset=utf-8",
      "content-disposition": `attachment; filename="${safeAccountName(name)}-${logData.fileName}"`,
      "cache-control": "no-store",
    });
    return res.end(logData.content);
  }
  if (req.method === "GET" && url.pathname === "/api/sms") {
    await ensureSmsStore();
    const account = url.searchParams.get("account") || null;
    const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit")) || 50));
    return sendJson(res, 200, { ok: true, sms: (await smsStore.recent({ account, limit })).map(smsView), status: smsStatus() });
  }
  if (req.method === "GET" && url.pathname === "/api/rules") {
    return sendJson(res, 200, { ok: true, rules: await readRules() });
  }
  if (req.method === "GET" && url.pathname === "/api/admin/lightnode/status") {
    return sendJson(res, 200, { ok: true, ...lightnode.status() });
  }
  if (req.method === "GET" && url.pathname === "/api/admin/lightnode/instances") {
    try {
      const instances = await lightnode.listInstances();
      return sendJson(res, 200, { ok: true, instances });
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: error.message });
    }
  }
  if (req.method === "GET" && url.pathname === "/api/admin/lightnode/task") {
    const uuid = url.searchParams.get("uuid") || "";
    if (!uuid) return sendJson(res, 400, { ok: false, error: "uuid query parameter is required." });
    try {
      const task = await lightnode.getAsyncTask(uuid);
      return sendJson(res, 200, { ok: true, task });
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: error.message });
    }
  }
  if (req.method === "GET" && parts[0] === "api" && parts[1] === "accounts" && parts[2] && parts[3] === "sessions") {
    const name = parts[2];
    return sendJson(res, 200, { ok: true, sessions: await sessionLogger.listSessions(name) });
  }

  // Every change must come from the panel page (blocks other websites).
  if (req.method !== "GET") {
    const originHost = extractOriginHost(req.headers.origin);
    const originAllowed = !originHost || originHost === reqHost || (EXPLICIT_ALLOWED_HOSTS.length > 0 && isHostAllowed(originHost));
    if (req.headers["x-ivac-panel"] !== "1" || !originAllowed) {
      return sendJson(res, 403, { ok: false, error: "Changes are only accepted from the control panel page." });
    }
  }

  // --- Admin Login / Logout ---
  if (req.method === "POST" && url.pathname === "/api/admin/login") {
    const body = await readJsonBody(req);
    if (!ADMIN_PASSWORD || String(body.password || "") === ADMIN_PASSWORD) {
      const token = signSessionToken({ role: "admin" }, portalUsers.secret);
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "set-cookie": `ivac_admin_session=${encodeURIComponent(token)}; ${cookieFlags(req)}; Max-Age=604800`,
      });
      return res.end(JSON.stringify({ ok: true }));
    }
    return sendJson(res, 401, { ok: false, error: "Invalid admin password." });
  }
  if (req.method === "POST" && url.pathname === "/api/admin/logout") {
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "set-cookie": `ivac_admin_session=; ${cookieFlags(req)}; Max-Age=0`,
    });
    return res.end(JSON.stringify({ ok: true }));
  }

  // --- User Portal Auth & Self-Service Routes (/api/user/*) ---
  if (req.method === "POST" && url.pathname === "/api/user/login") {
    const body = await readJsonBody(req);
    const auth = portalUsers.authenticateUser(body.username, body.password);
    if (!auth) return sendJson(res, 401, { ok: false, error: "Invalid username or password." });
    const token = signSessionToken({ role: "user", username: auth.username }, portalUsers.secret);
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "set-cookie": `ivac_user_session=${encodeURIComponent(token)}; ${cookieFlags(req)}; Max-Age=604800`,
    });
    return res.end(JSON.stringify({ ok: true, user: auth }));
  }
  if (req.method === "POST" && url.pathname === "/api/user/logout") {
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "set-cookie": `ivac_user_session=; ${cookieFlags(req)}; Max-Age=0`,
    });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (url.pathname.startsWith("/api/user/")) {
    const user = getAuthenticatedUser(req);
    if (!user) return sendJson(res, 401, { ok: false, error: "Please sign in first." });
    if (req.method === "POST" && url.pathname === "/api/user/accounts") {
      const form = await readFormBody(req);
      const rawName = String(form.get("name") || "").trim();
      const { named } = await loadNamedAccounts();
      if (rawName && named[rawName]) {
        return sendJson(res, 409, { ok: false, error: `Profile "${rawName}" already exists. Please choose another name.` });
      }
      const result = await saveAccount(form);
      if (!result.ok) return sendJson(res, 400, result);
      await portalUsers.setAccountOwner(result.account.name, user.username);
      await portalUsers.addAuditLog(user.username, "Added web file", result.account.name);
      const fullView = await accountView(result.account.name);
      broadcast({ type: "account", account: fullView });
      return sendJson(res, 200, { ok: true, account: toUserAccountView(fullView) });
    }
    if (url.pathname === "/api/user/payment-methods") {
      if (req.method === "POST") {
        const body = await readJsonBody(req);
        try {
          const method = await portalUsers.addPaymentMethod(user.username, body);
          await portalUsers.addAuditLog(user.username, "Added payment method", `${method.provider} ${method.accountNumber}`);
          return sendJson(res, 200, { ok: true, method });
        } catch (error) {
          return sendJson(res, 400, { ok: false, error: error.message });
        }
      }
    }
    if (parts[0] === "api" && parts[1] === "user" && parts[2] === "payment-methods" && parts[3]) {
      const id = parts[3];
      if (req.method === "PATCH") {
        const body = await readJsonBody(req);
        try {
          const method = await portalUsers.togglePaymentMethod(user.username, id, body.active);
          return sendJson(res, 200, { ok: true, method });
        } catch (error) {
          return sendJson(res, 404, { ok: false, error: error.message });
        }
      }
      if (req.method === "DELETE") {
        try {
          await portalUsers.deletePaymentMethod(user.username, id);
          await portalUsers.addAuditLog(user.username, "Deleted payment method", id);
          return sendJson(res, 200, { ok: true });
        } catch (error) {
          return sendJson(res, 404, { ok: false, error: error.message });
        }
      }
    }
    if (parts[0] === "api" && parts[1] === "user" && parts[2] === "accounts" && parts[3]) {
      const name = parts[3];
      const action = parts[4];
      const owner = portalUsers.getAccountOwner(name);
      if (owner !== user.username) {
        return sendJson(res, 404, { ok: false, error: `${name} was not found in your account.` });
      }
      if (req.method === "PUT" && !action) {
        const form = await readFormBody(req);
        form.set("name", name);
        const result = await saveAccount(form);
        if (result.ok) {
          await portalUsers.addAuditLog(user.username, "Updated web file", name);
        }
        return sendJson(res, result.ok ? 200 : 400, result.ok ? { ok: true, account: toUserAccountView(result.account) } : result);
      }
      if (req.method === "DELETE" && !action) {
        const snap = await accountView(name).catch(() => null);
        if (snap) {
          await portalUsers.addArchive(user.username, {
            name: snap.name,
            contact: snap.contact,
            docs: snap.docs || [],
            state: snap.state,
            step: snap.step,
            detail: snap.detail,
            paymentUrl: snap.paymentUrl || null,
          });
        }
        await portalUsers.addAuditLog(user.username, "Archived web file", name);
        return sendJson(res, 200, await removeAccount(name));
      }
      if (req.method === "POST" && action === "otp") {
        const body = await readJsonBody(req);
        const code = String(body.code || "").replace(/\D/g, "");
        if (code.length < 4 || code.length > 8) return sendJson(res, 400, { ok: false, error: "Enter the 4–8 digit OTP from the SMS." });
        const result = sendToRunner(name, { type: "otp", code });
        if (result.ok) {
          const runner = runnerFor(name);
          runner.needsOtp = false;
          runner.otpStatus = "OTP submitted by user";
          addLog(runner, "info", `User @${user.username} submitted the OTP from User Portal.`);
          scheduleAccountBroadcast(name);
        }
        return sendJson(res, result.ok ? 200 : 400, result);
      }
    }
    return sendJson(res, 404, { ok: false, error: "Not found." });
  }

  // --- Admin Auth Gate (active when IVAC_ADMIN_PASSWORD is configured) ---
  if (!isAdminAuthenticated(req)) {
    return sendJson(res, 401, { ok: false, error: "Admin sign-in required." });
  }

  // --- Admin Portal User Management (/api/admin/users) ---
  if (req.method === "GET" && url.pathname === "/api/admin/users") {
    return sendJson(res, 200, { ok: true, users: portalUsers.listUsers() });
  }
  if (req.method === "POST" && url.pathname === "/api/admin/users") {
    const body = await readJsonBody(req);
    try {
      const created = await portalUsers.createUser({ username: body.username, password: body.password });
      return sendJson(res, 200, { ok: true, user: created });
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: error.message });
    }
  }
  if (parts[0] === "api" && parts[1] === "admin" && parts[2] === "users" && parts[3]) {
    const targetUsername = parts[3];
    if (req.method === "PATCH") {
      const body = await readJsonBody(req);
      try {
        const updated = await portalUsers.updateUser(targetUsername, {
          password: body.password,
          disabled: body.disabled,
        });
        return sendJson(res, 200, { ok: true, user: updated });
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: error.message });
      }
    }
    if (req.method === "DELETE") {
      try {
        await portalUsers.deleteUser(targetUsername);
        return sendJson(res, 200, { ok: true });
      } catch (error) {
        return sendJson(res, 404, { ok: false, error: error.message });
      }
    }
  }

  // --- Admin LightNode Bangladesh VPS Provisioning (/api/admin/lightnode/*) ---
  if (req.method === "POST" && url.pathname === "/api/admin/lightnode/key") {
    const body = await readJsonBody(req);
    try {
      const saved = await lightnode.saveApiKey(body.apiKey);
      return sendJson(res, 200, { ok: true, ...saved });
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: error.message });
    }
  }
  if (req.method === "POST" && url.pathname === "/api/admin/lightnode/test") {
    const body = await readJsonBody(req).catch(() => ({}));
    try {
      const result = await lightnode.testConnection(body.apiKey || undefined);
      return sendJson(res, 200, result);
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: error.message });
    }
  }
  if (req.method === "POST" && url.pathname === "/api/admin/lightnode/create") {
    const body = await readJsonBody(req);
    try {
      const result = await lightnode.createMultipleVps({
        count: body.count,
        namePrefix: body.namePrefix,
        packageCode: body.packageCode,
        imageResourceUUID: body.imageResourceUUID,
        password: body.password,
        regionCode: body.regionCode,
        zoneCode: body.zoneCode,
        isWindows: Boolean(body.isWindows),
        apiKeyOverride: body.apiKey || undefined,
      });
      return sendJson(res, result.ok ? 200 : 400, result);
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: error.message });
    }
  }

  if (req.method === "POST" && url.pathname === "/api/vision/screenshot") {
    const body = await readJsonBody(req).catch(() => ({}));
    const shot = await captureScreen({ region: body.region || null });
    return sendJson(res, 200, {
      ok: true,
      width: shot.width,
      height: shot.height,
      imageBase64: shot.buffer.toString("base64"),
    });
  }
  if (req.method === "POST" && url.pathname === "/api/vision/find-template") {
    const body = await readJsonBody(req);
    const screenInput = body.screenBase64
      ? Buffer.from(body.screenBase64, "base64")
      : (await captureScreen({ region: body.region || null })).buffer;
    const templateInput = body.templateBase64
      ? Buffer.from(body.templateBase64, "base64")
      : path.resolve(PROJECT_ROOT, String(body.templatePath || ""));
    const match = await findTemplate(screenInput, templateInput, {
      threshold: body.threshold ?? 0.8,
      region: body.screenBase64 ? (body.region || null) : null,
    });
    return sendJson(res, 200, { ok: true, ...match });
  }
  if (req.method === "POST" && url.pathname === "/api/vision/ocr") {
    const body = await readJsonBody(req).catch(() => ({}));
    const imageInput = body.imageBase64
      ? Buffer.from(body.imageBase64, "base64")
      : (await captureScreen({ region: body.region || null })).buffer;
    const status = await analyzeScreenStatus(imageInput, {
      region: body.imageBase64 ? (body.region || null) : null,
      lang: body.lang || "eng",
      successKeywords: body.successKeywords,
      errorKeywords: body.errorKeywords,
    });
    return sendJson(res, 200, { ok: true, ...status });
  }
  if (req.method === "POST" && url.pathname === "/api/vision/action") {
    const body = await readJsonBody(req);
    if (body.action === "click") {
      const result = await clickAt(Number(body.x), Number(body.y), {
        button: body.button,
        doubleClick: Boolean(body.doubleClick),
      });
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (body.action === "type") {
      const result = await typeText(String(body.text ?? ""), { clearFirst: Boolean(body.clearFirst) });
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (body.action === "key") {
      const result = await pressKey(String(body.key || ""));
      return sendJson(res, 200, { ok: true, ...result });
    }
    return sendJson(res, 400, { ok: false, error: "Unsupported vision action." });
  }
  if (req.method === "POST" && url.pathname === "/api/vision/read-data") {
    const body = await readJsonBody(req);
    const targetPath = path.resolve(PROJECT_ROOT, String(body.filePath || ""));
    const data = await readDataFile(targetPath, { sheetName: body.sheetName });
    return sendJson(res, 200, { ok: true, count: data.rows.length, ...data });
  }
  if (req.method === "POST" && url.pathname === "/api/vision/run") {
    const body = await readJsonBody(req);
    let dataRow = body.dataRow || {};
    if (body.dataPath) {
      const targetPath = path.resolve(PROJECT_ROOT, String(body.dataPath));
      const data = await readDataFile(targetPath, { sheetName: body.sheetName });
      dataRow = data.rows[Number(body.rowIndex || 0)] || {};
    }
    const result = await runVisionWorkflow(Array.isArray(body.steps) ? body.steps : [], {
      dryRun: Boolean(body.dryRun),
      dataRow,
    });
    return sendJson(res, result.ok ? 200 : 400, result);
  }
  // Restart every account that reported a problem (asked on the panel first:
  // each restart signs in again and uses one OTP).
  if (req.method === "POST" && url.pathname === "/api/restart-problems") {
    const restarted = [];
    for (const [name, runner] of runners) {
      if (!runner.problem) continue;
      runner.problem = null;
      if (runner.child) {
        runner.restartAfterExit = true;
        stopRunner(name);
      } else {
        startRunner(name);
      }
      restarted.push(name);
      scheduleAccountBroadcast(name);
    }
    broadcastSystemStatus();
    return sendJson(res, 200, { ok: true, restarted });
  }
  if (req.method === "POST" && url.pathname === "/api/dismiss-problems") {
    for (const [name, runner] of runners) {
      if (runner.problem) {
        runner.problem = null;
        scheduleAccountBroadcast(name);
      }
    }
    broadcastSystemStatus();
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/api/rules") {
    const body = await readJsonBody(req).catch(() => ({}));
    const checked = validateRule(body);
    if (checked.error) return sendJson(res, 400, { ok: false, error: checked.error });
    const rules = await readRules();
    rules.push({ id: `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, createdAt: Date.now(), ...checked.rule });
    await writeRules(rules);
    broadcast({ type: "rules", rules });
    return sendJson(res, 200, { ok: true, rules });
  }
  if (req.method === "POST" && parts[0] === "api" && parts[1] === "rules" && parts[2] && ["toggle", "delete"].includes(parts[3])) {
    let rules = await readRules();
    if (!rules.some((rule) => rule.id === parts[2])) return sendJson(res, 404, { ok: false, error: "Rule not found." });
    rules = parts[3] === "delete"
      ? rules.filter((rule) => rule.id !== parts[2])
      : rules.map((rule) => (rule.id === parts[2] ? { ...rule, enabled: rule.enabled === false } : rule));
    await writeRules(rules);
    broadcast({ type: "rules", rules });
    return sendJson(res, 200, { ok: true, rules });
  }
  if (req.method === "POST" && url.pathname === "/api/sms/tokens") {
    await ensureSmsStore();
    const body = await readJsonBody(req).catch(() => ({}));
    const account = body.account ? String(body.account) : null;
    if (account && !(await loadNamedAccounts()).named[account]) return sendJson(res, 400, { ok: false, error: `${account} does not exist.` });
    const { token, entry } = await smsTokens.create(account, body.label);
    broadcastSystemStatus();
    // The token is returned this once; only its hash is kept.
    return sendJson(res, 200, { ok: true, token, entry, status: smsStatus() });
  }
  if (req.method === "POST" && parts[0] === "api" && parts[1] === "sms" && parts[2] === "tokens" && parts[3] && parts[4] === "revoke") {
    await ensureSmsStore();
    const removed = await smsTokens.revoke(parts[3]);
    broadcastSystemStatus();
    return sendJson(res, removed ? 200 : 404, removed ? { ok: true, status: smsStatus() } : { ok: false, error: "Token not found." });
  }
  if (req.method === "POST" && url.pathname === "/api/settings") {
    const body = await readJsonBody(req);
    try {
      applySettingsUpdate(body, { persist: true });
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: error.message });
    }
    return sendJson(res, 200, { ok: true, ...systemStatus() });
  }
  if (req.method === "POST" && url.pathname === "/api/circuit-breaker/pause") {
    const body = await readJsonBody(req).catch(() => ({}));
    circuitBreaker.pause(body.reason || "Manually paused from control panel");
    return sendJson(res, 200, { ok: true, ...systemStatus() });
  }
  if (req.method === "POST" && url.pathname === "/api/circuit-breaker/reset") {
    circuitBreaker.reset();
    nextAllowedLaunchAt = 0;
    pumpQueue();
    return sendJson(res, 200, { ok: true, ...systemStatus() });
  }
  if (req.method === "POST" && url.pathname === "/api/radar/trigger") {
    const body = await readJsonBody(req).catch(() => ({}));
    const result = triggerAllStandby({ source: "operator", detail: body.detail || "Manually triggered from control panel" });
    return sendJson(res, 200, { ...result, ...systemStatus() });
  }
  if (req.method === "POST" && url.pathname === "/api/radar/reset") {
    resetRadar();
    return sendJson(res, 200, { ok: true, ...systemStatus() });
  }
  if (req.method === "POST" && url.pathname === "/api/radar/set-others-standby") {
    const { named } = await loadNamedAccounts();
    const updated = [];
    for (const name of Object.keys(named)) {
      if (getAccountRole(name) !== "radar") {
        setAccountRole(name, "standby", { persist: false });
        updated.push(name);
      }
    }
    await savePanelSettings();
    broadcastSystemStatus();
    return sendJson(res, 200, { ok: true, updated, ...systemStatus() });
  }
  if (req.method === "POST" && url.pathname === "/api/accounts") {
    const result = await saveAccount(await readFormBody(req));
    return sendJson(res, result.ok ? 200 : 400, result);
  }
  if (req.method === "POST" && url.pathname === "/api/start-all") {
    const { named } = await loadNamedAccounts();
    const started = [];
    const skipped = [];
    const rolePriority = { radar: 0, standby: 1, normal: 2 };
    const orderedNames = Object.keys(named).sort((a, b) => rolePriority[getAccountRole(a)] - rolePriority[getAccountRole(b)]);
    for (const name of orderedNames) {
      if (isActive(runnerFor(name))) {
        skipped.push(`${name} (already running)`);
        continue;
      }
      if ((await listDocs(name)).length === 0) {
        skipped.push(`${name} (no PDFs)`);
        continue;
      }
      startRunner(name, { queued: true });
      started.push(name);
    }
    return sendJson(res, 200, { ok: true, started, skipped, ...systemStatus() });
  }
  if (req.method === "POST" && url.pathname === "/api/stop-all") {
    for (const [name, runner] of runners) if (isActive(runner)) stopRunner(name);
    return sendJson(res, 200, { ok: true, ...systemStatus() });
  }
  if (parts[0] === "api" && parts[1] === "accounts" && parts[2]) {
    const name = parts[2];
    const { named } = await loadNamedAccounts();
    if (!named[name]) return sendJson(res, 404, { ok: false, error: `${name} does not exist.` });
    const action = parts[3];
    if (action === "unknown" && parts[4] && /^[\w-]{6,80}$/.test(parts[4])) {
      const eventId = parts[4];
      const base = path.join(LOGS_ROOT, safeAccountName(name), "unknown", eventId);
      if (req.method === "GET" && parts[5] === "html") {
        const html = await readFile(`${base}.html`, "utf8").catch(() => null);
        if (html === null) return sendJson(res, 404, { ok: false, error: "No saved HTML for this event." });
        // Shown as text so the saved page never runs in the panel.
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "content-disposition": `inline; filename="${eventId}.html.txt"` });
        return res.end(html);
      }
      if (req.method === "GET" && parts[5] === "screenshot") {
        const image = await readFile(`${base}.jpg`).catch(() => null);
        if (!image) return sendJson(res, 404, { ok: false, error: "No screenshot for this event." });
        res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "no-store" });
        return res.end(image);
      }
      if (req.method === "POST" && parts[5] === "dismiss") {
        const runner = runnerFor(name);
        runner.unknownEvents = (runner.unknownEvents || []).filter((event) => event.id !== eventId);
        scheduleAccountBroadcast(name);
        return sendJson(res, 200, { ok: true });
      }
    }
    if (req.method === "DELETE" && !action) return sendJson(res, 200, await removeAccount(name));
    if (req.method === "POST" && action === "start") {
      if ((await listDocs(name)).length === 0) return sendJson(res, 400, { ok: false, error: `${name} has no Webfile PDFs.` });
      return sendJson(res, 200, startRunner(name));
    }
    if (req.method === "POST" && action === "stop") return sendJson(res, 200, stopRunner(name));
    if (req.method === "POST" && action === "clear-session") {
      const runner = runnerFor(name);
      if (isActive(runner)) {
        return sendJson(res, 400, { ok: false, error: `${name} is running. Stop it before clearing its session.` });
      }
      const result = await cleanAccountSession(name, {
        sessionsRoot: SESSIONS_ROOT,
        userDataRoot: USER_DATA_ROOT,
        projectRoot: DATA_DIR,
      });
      addLog(runner, "info", "Cleared cached browser session, cookies, and booking preferences.");
      scheduleAccountBroadcast(name);
      return sendJson(res, 200, { ok: true, cleaned: result.cleaned, filesRemoved: result.filesRemoved });
    }
    if (req.method === "POST" && (action === "resume" || action === "reload")) return sendJson(res, 200, sendToRunner(name, { type: action }));
    if (req.method === "POST" && action === "focus") return sendJson(res, 200, sendToRunner(name, { type: "focus" }));
    if (req.method === "POST" && action === "peek") {
      const result = await requestPeek(name);
      return sendJson(res, result.ok ? 200 : 400, result);
    }
    if (req.method === "POST" && action === "ocr") {
      const result = await requestOcr(name);
      return sendJson(res, result.ok ? 200 : 400, result);
    }
    if (req.method === "POST" && action === "interaction") {
      const body = await readJsonBody(req);
      let input;
      if (body.action === "click") {
        const x = Number(body.x);
        const y = Number(body.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return sendJson(res, 400, { ok: false, error: "Click coordinates must be finite numbers." });
        input = { action: "click", x, y };
      } else if (body.action === "type") {
        const text = String(body.text ?? "");
        if (!text || text.length > 1000) return sendJson(res, 400, { ok: false, error: "Enter 1–1000 characters to type into the browser." });
        input = { action: "type", text };
      } else if (body.action === "key") {
        input = { action: "key", key: String(body.key || "") };
      } else if (body.action === "click-text") {
        const label = String(body.text ?? "").trim();
        if (!label || label.length > 80) return sendJson(res, 400, { ok: false, error: "Give the button's text (1-80 characters)." });
        if (BLOCKED_BUTTON_PATTERN.test(label)) return sendJson(res, 400, { ok: false, error: `"${label}" stays manual (payment, logout and delete buttons).` });
        input = { action: "click-text", text: label };
      } else if (body.action === "back" || body.action === "home") {
        input = { action: body.action };
      } else {
        return sendJson(res, 400, { ok: false, error: "Unsupported manual browser action." });
      }
      const result = await requestInteraction(name, input);
      return sendJson(res, result.ok ? 200 : 400, result);
    }
    if (req.method === "POST" && action === "go-live") {
      const result = wakeStandbyRunner(name, "operator");
      return sendJson(res, result.ok ? 200 : 400, result);
    }
    if (req.method === "POST" && action === "role") {
      const { role } = await readJsonBody(req);
      const result = setAccountRole(name, String(role || "normal").trim().toLowerCase());
      return sendJson(res, result.ok ? 200 : 400, result);
    }
    if (req.method === "POST" && action === "otp") {
      const { code } = await readJsonBody(req);
      const digits = String(code || "").replace(/\D/g, "");
      if (digits.length < 4 || digits.length > 8) return sendJson(res, 400, { ok: false, error: "Enter the OTP digits (usually 6)." });
      const result = sendToRunner(name, { type: "otp", code: digits });
      if (result.ok) {
        void skipWaitingSms(name).catch(() => {});
        const runner = runnerFor(name);
        runner.otpStatus = "sent from panel";
        addLog(runner, "info", "OTP sent from the control panel.");
        scheduleAccountBroadcast(name);
      }
      return sendJson(res, result.ok ? 200 : 400, result);
    }
    if (req.method === "POST" && action === "answer") {
      const { id, text } = await readJsonBody(req);
      const runner = runnerFor(name);
      const result = sendToRunner(name, { type: "answer", id, text: String(text ?? "") });
      if (result.ok && runner.question?.id === id) {
        addLog(runner, "info", `Answered "${runner.question.text}" with "${String(text ?? "")}".`);
        runner.question = null;
        scheduleAccountBroadcast(name);
      }
      return sendJson(res, result.ok ? 200 : 400, result);
    }
  }
  return sendJson(res, 404, { ok: false, error: "Not found." });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((error) => {
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: error.message });
    else res.end();
  });
});

function encodeWsFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

server.on("upgrade", (req, socket, head) => {
  const reqHost = getRequestHost(req);
  const urlPath = (req.url || "").split("?")[0];
  if (urlPath !== "/websockify" || !isHostAllowed(reqHost) || !isAdminAuthenticated(req)) {
    socket.destroy();
    return;
  }
  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.destroy();
    return;
  }
  const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  const protoHeader = req.headers["sec-websocket-protocol"] || "";
  const protocols = protoHeader.split(",").map((p) => p.trim()).filter(Boolean);
  const selectedProto = protocols.includes("binary") ? "binary" : protocols[0] || "";

  const tcp = net.createConnection({ host: "127.0.0.1", port: VNC_PORT });
  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (!socket.destroyed) socket.destroy();
    if (!tcp.destroyed) tcp.destroy();
  };

  tcp.on("connect", () => {
    const headers = [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      ...(selectedProto ? [`Sec-WebSocket-Protocol: ${selectedProto}`] : []),
      "",
      "",
    ];
    socket.write(headers.join("\r\n"));
    if (head && head.length) onWsData(head);
  });

  tcp.on("data", (chunk) => {
    if (!socket.destroyed) socket.write(encodeWsFrame(0x02, chunk));
  });
  tcp.on("error", cleanup);
  tcp.on("close", cleanup);

  let buf = Buffer.alloc(0);
  function onWsData(chunk) {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const opcode = b0 & 0x0f;
      const masked = Boolean(b1 & 0x80);
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + len) return;

      let payload = buf.subarray(offset + maskLen, offset + maskLen + len);
      if (masked) {
        const mask = buf.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i += 1) unmasked[i] = payload[i] ^ mask[i % 4];
        payload = unmasked;
      }
      buf = buf.subarray(offset + maskLen + len);

      if (opcode === 0x08) {
        cleanup();
        return;
      }
      if (opcode === 0x09) {
        if (!socket.destroyed) socket.write(encodeWsFrame(0x0a, payload));
        continue;
      }
      if ((opcode === 0x02 || opcode === 0x01 || opcode === 0x00) && !tcp.destroyed) {
        tcp.write(payload);
      }
    }
  }

  socket.on("data", onWsData);
  socket.on("error", cleanup);
  socket.on("close", cleanup);
});

// First start with IVAC_DATA_DIR: bring the existing accounts along (copied, not moved).
await mkdir(DATA_DIR, { recursive: true }).catch(() => {});
await (DATA_DIR_FROM_ENV ? carryOverIntoDataDir() : Promise.resolve([]))
  .then((copied) => { if (copied.length) console.log(`Copied existing account data into ${DATA_DIR}: ${copied.join(", ")}.`); })
  .catch((error) => console.warn(`Could not copy account data into ${DATA_DIR}: ${error.message}`));
{
  const storage = storageInfo();
  console.log(`Account data: ${DATA_DIR}${storage.persistent === false ? " (NOT on a persistent volume: a redeploy will delete it)" : ""}`);
}
await ensureSmsStore().catch((error) => console.warn(`SMS store could not open: ${error.message}`));
await portalUsers.load();
await lightnode.load();
await loadPanelSettings();
void syncSmsReceiver();

server.listen(PORT, HOST, () => {
  const browserHost = HOST === "0.0.0.0" ? "127.0.0.1" : HOST;
  const address = `http://${browserHost}:${PORT}`;
  const scopeNote = HOST === "0.0.0.0" ? `listening on 0.0.0.0:${PORT}` : "only reachable from this computer";
  console.log(`IVAC control panel (Hybrid System): ${address}  (${scopeNote})`);
  console.log("Keep this window open while bookings run. Press Ctrl+C to stop the panel and all bookings.");
  if (!process.env.IVAC_PANEL_NO_OPEN && !IS_CONTAINER) {
    if (process.platform === "win32") spawn("cmd.exe", ["/c", "start", "", address], { detached: true, stdio: "ignore" }).unref();
    else if (process.platform === "darwin") spawn("open", [address], { detached: true, stdio: "ignore" }).unref();
  }
});

function shutdown() {
  circuitBreaker.destroy();
  try { smsReceiver?.close(); } catch {}
  try { smsStore?.close(); } catch {}
  if (queueTimer) clearTimeout(queueTimer);
  for (const [name, runner] of runners) if (isActive(runner)) stopRunner(name);
  if (x11vncProcess && !x11vncProcess.killed) {
    try { x11vncProcess.kill("SIGTERM"); } catch {}
  }
  if (fluxboxProcess && !fluxboxProcess.killed) {
    try { fluxboxProcess.kill("SIGTERM"); } catch {}
  }
  if (xvfbProcess && !xvfbProcess.killed) {
    try { xvfbProcess.kill("SIGTERM"); } catch {}
  }
  void browserPool.closeAll().finally(() => {
    setTimeout(() => process.exit(0), 1_500);
  });
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
