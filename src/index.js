import { access, readFile } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { chromium } from "patchright";
import { fileURLToPath } from "node:url";
import { watch as watchSourceFolder } from "node:fs";
import * as initialBooking from "./booking.js";

// The booking code can be reloaded while the browser (and its login) stays
// open: the portal logs out when the browser restarts and limits new sign-ins.
let booking = initialBooking;
const BOOKING_MODULE_URL = new URL("./booking.js", import.meta.url);
async function reloadBookingCode() {
  booking = await import(`${BOOKING_MODULE_URL.href}?v=${Date.now()}`);
}
import { log } from "./logger.js";
import { CREDENTIALS_PATH, DATA_DIR, DOC_ROOT, SESSIONS_ROOT, USER_DATA_ROOT } from "./data-paths.js";
import { captureErrorSnapshot, recordPage, startPageJournal } from "./journal.js";
import {
  BLOCKED_BUTTON_PATTERN,
  UnknownTracker,
  apiKey,
  contentKeyInPage,
  createRuleReader,
  findMatchingRule,
  identifyPage,
  popupsInPage,
} from "./unknown-events.js";
import { LOGS_ROOT, DATA_DIR as RULES_DIR } from "./data-paths.js";
import { mkdir as makeDir, writeFile as saveFile } from "node:fs/promises";
import { detectServerTrouble, gotoWithRecovery } from "./resilience.js";
import { parseAccounts, planAccountRuns, safeAccountName } from "./accounts.js";
import { checkRoute, decideOnFailure, describeProxy, resolveProxy, toPlaywrightProxy } from "./proxy.js";
import { startCaptchaWatch } from "./captcha-watch.js";
import { AutoResume, createNetworkTracker, readSituation } from "./situation.js";
import {
  buildChromeArgs,
  discoverExtensions,
  installLightweightRouting,
  loadExistingSessionPath,
  reconcileAccountSession,
  resolveChromeChannel,
  saveAccountFingerprint,
  saveContextSession,
} from "./browser-pool.js";
import { spawn } from "node:child_process";
import {
  PANEL_MODE,
  createPanelPrompts,
  forwardConsoleToPanel,
  nextPanelCommand,
  onPanelFocus,
  onPanelInteraction,
  onPanelOcr,
  onPanelPeek,
  onPanelStop,
  panelOtp,
  sendToPanel,
  waitForGoLive,
} from "./panel-bridge.js";
import {
  fillLabeledFields,
  getAvailabilityState,
  getPortalIssues,
  getPortalStep,
} from "./assistant.js";

const PORTAL_URL = "https://appointment.ivacbd.com/";
const PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const PROFILE_PATH = path.join(PROJECT_ROOT, "profile.json");
// Set by the multi-account launcher for each account's own window.
const ACTIVE_USER = (process.env.IVAC_USER || "").trim() || null;
// Every account gets its own browser profile, so logins never mix.
const BROWSER_DATA_PATH = ACTIVE_USER
  ? path.join(USER_DATA_ROOT, safeAccountName(ACTIVE_USER))
  : USER_DATA_ROOT;
const CHECK_INTERVAL_MS = 15_000;
// Seconds between account windows, so the portal does not see many sign-ins
// at once (it answers too many sign-ins with HTTP 429).
const STAGGER_MS =
  Math.max(0, Number(process.env.IVAC_STAGGER_SECONDS ?? 20)) * 1000;

async function loadProfile() {
  try {
    await access(PROFILE_PATH);
  } catch (error) {
    if (error.code === "ENOENT") {
      console.log(
        "No profile.json found. Copy profile.example.json to profile.json to enable optional autofill.",
      );
      return null;
    }
    throw error;
  }

  const profile = JSON.parse(await readFile(PROFILE_PATH, "utf8"));
  if (!profile || Array.isArray(profile) || typeof profile !== "object") {
    throw new Error(
      "profile.json must contain a JSON object mapping visible field labels to string values.",
    );
  }
  return profile;
}

async function loadAccountConfig() {
  try {
    await access(CREDENTIALS_PATH);
  } catch (error) {
    if (error.code === "ENOENT") {
      console.log(
        "No credentials.json found. Add contactNumber and password to enable automatic sign-in.",
      );
      return { mode: "none", accounts: [], problems: [] };
    }
    throw error;
  }
  return parseAccounts(JSON.parse(await readFile(CREDENTIALS_PATH, "utf8")));
}

// Opens one independent window (own console, own browser, own login) per
// account, a few seconds apart.
function openAccountWindow(account, startDelayMs) {
  const env = {
    ...process.env,
    IVAC_USER: account.name,
    IVAC_START_DELAY_MS: String(startDelayMs),
  };
  if (process.env.IVAC_LAUNCH_DRY_RUN) {
    log.info(`[dry run] would open a window for ${account.name}`);
    return;
  }
  if (process.platform === "win32") {
    const title = `IVAC ${safeAccountName(account.name)}`.replace(
      /["^&|<>]/g,
      "",
    );
    const command = `start "${title}" /D "${PROJECT_ROOT}" cmd /k node src\\index.js`;
    spawn("cmd.exe", ["/d", "/s", "/c", `"${command}"`], {
      env,
      cwd: PROJECT_ROOT,
      detached: true,
      stdio: "ignore",
      windowsVerbatimArguments: true,
    }).unref();
    return;
  }
  // Other systems: run in the background and prefix each line with the account.
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
    env,
    cwd: PROJECT_ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const prefix = (stream) =>
    stream.on("data", (chunk) => {
      for (const line of String(chunk).split(/\r?\n/))
        if (line.trim()) console.log(`[${account.name}] ${line}`);
    });
  prefix(child.stdout);
  prefix(child.stderr);
}

async function launchAccounts(accounts) {
  log.banner("IVAC VISA BOOKING AUTOMATION", "Multi-account launcher");
  const { ready, notes } = await planAccountRuns(accounts, DOC_ROOT);
  for (const note of notes) log.warn(note);
  if (ready.length === 0) {
    log.error(
      "No account is ready. Put each account's PDFs in doc_file/<name>/ using the names from credentials.json.",
    );
    return;
  }
  log.info(
    `${ready.length} account(s) ready; opening one independent browser window for each.`,
  );
  ready.forEach((account, index) => {
    const delay = index * STAGGER_MS;
    log.item(
      account.name,
      `${account.pdfs.length} PDF(s) in doc_file/${safeAccountName(account.name)} • number ending ${account.contactNumber.slice(-2)} • starts ${delay ? `after ${delay / 1000}s` : "now"}`,
    );
    openAccountWindow(account, delay);
  });
  log.success(
    "All account windows were opened. Each one signs in on its own; enter each OTP in that account's browser.",
  );
}

async function readPageText(page) {
  if (page.isClosed()) {
    return "";
  }
  return page.locator("body").innerText({ timeout: 5_000 });
}

function redactSensitiveText(value, credentials) {
  let text = String(value ?? "");
  for (const secret of [credentials?.password, credentials?.contactNumber]) {
    if (typeof secret === "string" && secret.length > 0) {
      text = text.split(secret).join("[redacted]");
    }
  }
  text = text.replace(/https?:\/\/[^\s"'<>]+/g, (value) => {
    try {
      return new URL(value).origin;
    } catch {
      return "[redacted URL]";
    }
  });
  return text;
}

function safeUrlForLog(value, credentials) {
  try {
    const cleanValue = String(value || "").replace(/:\d+:\d+$/, "");
    const url = new URL(cleanValue);
    return redactSensitiveText(url.origin, credentials);
  } catch {
    return "unknown location";
  }
}

function safePathForLog(value, credentials) {
  try {
    const url = new URL(String(value || ""));
    const cleanPath = (url.pathname || "/").replace(/\d{6,}/g, "[digits]");
    return redactSensitiveText(cleanPath, credentials);
  } catch {
    return "/";
  }
}

const API_MONITOR_IGNORED_TYPES = new Set(["image", "font", "stylesheet", "media"]);
const API_MONITOR_IGNORED_URLS = /analytics|gtag|doubleclick|clarity|hotjar|google|challenges\.cloudflare\.com|cloudflareinsights/i;
const SLOW_API_MS = 4_000;

function extractSafeErrorSnippet(rawText, credentials) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed);
    const msg = parsed?.message || parsed?.error || parsed?.detail || parsed?.msg || "";
    if (typeof msg === "string" && msg.trim()) {
      return redactSensitiveText(msg.replace(/\s+/g, " ").trim().slice(0, 140), credentials);
    }
  } catch {}
  if (/^<!doctype|^<html/i.test(trimmed)) {
    const title = trimmed.match(/<title[^>]*>([^<]{1,100})<\/title>/i)?.[1]?.trim();
    return title ? redactSensitiveText(title, credentials) : "";
  }
  return redactSensitiveText(trimmed.replace(/\s+/g, " ").slice(0, 140), credentials);
}

function installBrowserErrorReporting(page, credentials) {
  const requestStartTimes = new WeakMap();
  let lastSnapshotAt = 0;
  const maybeSnapshot = (reason) => {
    const now = Date.now();
    if (now - lastSnapshotAt < 15_000) return;
    lastSnapshotAt = now;
    void captureErrorSnapshot(page, reason);
  };

  page.on("request", (request) => {
    const type = request.resourceType();
    if (API_MONITOR_IGNORED_TYPES.has(type)) return;
    requestStartTimes.set(request, Date.now());
  });

  page.on("console", (message) => {
    if (message.type() !== "error") {
      return;
    }
    const text = message.text();
    // Filter non-essential tracking / font / analytics errors
    // Also skip the Cloudflare challenge widget's own Content Security Policy noise.
    if (
      /analytics|gtag|doubleclick|clarity|hotjar|favicon|fonts\.gstatic|Content Security Policy|cannot load data:,|challenges\.cloudflare/i.test(
        text,
      )
    ) {
      return;
    }
    log.warn(`Browser console: ${redactSensitiveText(text, credentials)}`);
  });

  page.on("pageerror", (error) => {
    const msg = error.message || "";
    if (/ResizeObserver|Non-Error promise rejection/i.test(msg)) {
      return;
    }
    log.error(`Browser script error: ${redactSensitiveText(msg, credentials)}`);
  });

  page.on("response", async (response) => {
    const request = response.request();
    const url = response.url();
    const resourceType = request.resourceType();
    if (API_MONITOR_IGNORED_TYPES.has(resourceType)) return;
    if (API_MONITOR_IGNORED_URLS.test(url)) return;
    if (!["xhr", "fetch", "document"].includes(resourceType)) return;

    const status = response.status();
    const started = requestStartTimes.get(request);
    const durationMs = started ? Math.max(0, Date.now() - started) : 0;
    const reqPath = safePathForLog(url, credentials);
    const method = request.method();

    if (status >= 400) {
      let snippet = "";
      try {
        const ct = response.headers()["content-type"] || "";
        if (/json|text|html/i.test(ct)) {
          snippet = extractSafeErrorSnippet(await response.text(), credentials);
        }
      } catch {}
      const msg = `API Error: ${method} ${reqPath} → HTTP ${status} (${durationMs}ms)${snippet ? ` — "${snippet}"` : ""}`;
      if (status === 429 || status >= 500) {
        log.error(msg);
        maybeSnapshot(`http-${status}`);
      } else {
        log.warn(msg);
      }
      sendToPanel({
        type: "api-metric",
        method,
        path: reqPath,
        status,
        durationMs,
        errorText: snippet,
      });
      return;
    }

    const slow = durationMs >= SLOW_API_MS;
    if (slow) {
      log.warn(`Slow API: ${method} ${reqPath} → HTTP ${status} (${durationMs}ms)`);
    }
    sendToPanel({
      type: "api-metric",
      method,
      path: reqPath,
      status,
      durationMs,
      slow,
    });
  });

  page.on("requestfailed", (request) => {
    const url = request.url();
    const resourceType = request.resourceType();
    if (API_MONITOR_IGNORED_TYPES.has(resourceType)) {
      return;
    }
    if (API_MONITOR_IGNORED_URLS.test(url)) {
      return;
    }
    const failure = request.failure();
    if (failure?.errorText === "net::ERR_ABORTED") {
      return;
    }
    const started = requestStartTimes.get(request);
    const durationMs = started ? Math.max(0, Date.now() - started) : 0;
    const reqPath = safePathForLog(url, credentials);
    log.warn(
      `Request failed: ${request.method()} ${safeUrlForLog(url, credentials)}${reqPath} (${failure?.errorText || "unknown"}, ${durationMs}ms)`,
    );
    sendToPanel({
      type: "api-metric",
      failed: true,
      method: request.method(),
      path: reqPath,
      durationMs,
      errorText: failure?.errorText || "unknown",
    });
    maybeSnapshot("net-fail");
  });
}

function printPageStatus(pageText, current, previous) {
  const availability = getAvailabilityState(pageText);

  if (current.key !== previous.step) {
    const guidance =
      current.key === "unknown" ? getPortalStep(pageText).guidance : "";
    log.step(`Current Page: ${current.label}`, guidance);
    previous.step = current.key;
  }

  if (availability === "possible" && previous.availability !== "possible") {
    log.success("Possible appointment availability detected on page.");
  } else if (
    availability === "unavailable" &&
    previous.availability !== "unavailable"
  ) {
    log.info("Page indicates no slot is currently available.");
  }
  previous.availability = availability;
}

// Watches every tab of the browser. Calls onEnterBookingPage(page, current) when
// a tab moves onto a page where the booking can continue (mission, waiting
// room, date picker, declaration). The page a tab was on when watching started
// (initialKeys) does not count, so a flow that stopped on the date picker is
// not restarted in a loop.
function startPortalWatcher(
  context,
  { initialKeys = new Map(), onEnterBookingPage = () => {} } = {},
) {
  const states = new Map();
  const stateFor = (page) => {
    if (!states.has(page)) {
      states.set(page, {
        step: initialKeys.get(page) ?? null,
        availability: null,
        checking: false,
        timer: null,
      });
    }
    return states.get(page);
  };
  const tabName = (page) => {
    const pages = context.pages();
    return pages.length > 1 ? ` (tab ${pages.indexOf(page) + 1})` : "";
  };

  const checkPage = async (page) => {
    const previous = stateFor(page);
    if (previous.checking || page.isClosed()) {
      return;
    }
    previous.checking = true;
    let timeoutId;
    try {
      // A page check must never block the watcher for good (for example while
      // the page is mid-navigation), so each check gets a time limit.
      const current = await Promise.race([
        (async () => {
          await booking.dismissPortalNotices(page);
          return booking.detectPortalPage(page);
        })(),
        new Promise((_, reject) => {
          timeoutId = setTimeout(
            () => reject(new Error("page check timed out; retrying")),
            20_000,
          );
        }),
      ]);
      const changed = current.key !== previous.step;
      // Seen live: the OTP can take longer than the flow's sign-in wait. When a
      // tab moves from Sign in / OTP to a logged-in page, continue from there.
      const cameFromLogin =
        previous.step === "login" || previous.step === "otp";
      const loggedInNow =
        cameFromLogin &&
        changed &&
        (["booking-guide", "webfile"].includes(current.key) ||
          (current.key === "dashboard" &&
            (await booking.isAlreadyLoggedIn(page).catch(() => false))));
      // The portal's login can expire mid-booking (the browser lands on Sign
      // in). Start the flow again: it signs in and continues from the step the
      // portal saved. At most once every 3 minutes, so a failing sign-in is
      // not repeated in a loop.
      const wasLoggedIn = [
        "dashboard",
        "booking-guide",
        "webfile",
        "mission",
        "waiting",
        "time-slot",
        "declaration",
        "payment",
      ].includes(previous.step);
      const sessionExpired =
        changed &&
        wasLoggedIn &&
        current.key === "login" &&
        Date.now() - (previous.lastRelogin || 0) >= 3 * 60_000;
      printPageStatus(
        await readPageText(page).catch(() => ""),
        { ...current, label: `${current.label}${tabName(page)}` },
        previous,
      );
      previous.step = current.key;
      if (
        (changed && booking.isAutoResumePage(current.key)) ||
        loggedInNow ||
        sessionExpired
      ) {
        if (loggedInNow)
          log.success(
            "Sign-in completed in the browser; continuing the booking.",
          );
        if (sessionExpired) {
          // Each sign-in uses one of the day's 3 OTPs, so the account is not
          // signed in again by itself: the panel asks the operator.
          previous.lastRelogin = Date.now();
          log.error("The portal logged this account out. It is not signed in again automatically (each sign-in uses an OTP); restart it from the panel.");
          sendToPanel({ type: "problem", reason: "The portal logged this account out", page: current.label });
          return;
        }
        onEnterBookingPage(page, current);
      }
    } catch (error) {
      if (!page.isClosed()) {
        log.warn(`Portal page check failed: ${error.message}`);
      }
    } finally {
      clearTimeout(timeoutId);
      previous.checking = false;
    }
  };
  const checkAll = () => {
    for (const page of context.pages()) {
      void checkPage(page);
    }
  };

  // The portal is a single-page app: check soon after every route change
  // instead of waiting for the next 15-second tick.
  const listeners = new Map();
  const attach = (page) => {
    if (listeners.has(page)) return;
    const onNavigated = (frame) => {
      if (frame !== page.mainFrame()) return;
      const state = stateFor(page);
      clearTimeout(state.timer);
      state.timer = setTimeout(() => checkPage(page), 1_500);
    };
    listeners.set(page, onNavigated);
    page.on("framenavigated", onNavigated);
  };
  context.pages().forEach(attach);
  context.on("page", attach);

  log.info(
    "Watching all browser tabs: the booking continues automatically when a tab opens the Mission, waiting room, date picker or declaration page.",
  );
  checkAll();
  const timer = setInterval(checkAll, CHECK_INTERVAL_MS);
  return () => {
    clearInterval(timer);
    for (const state of states.values()) clearTimeout(state.timer);
    for (const [page, onNavigated] of listeners)
      page.off("framenavigated", onNavigated);
    context.off("page", attach);
  };
}

const FLOW_OPTIONS = {
  autoUseDocFolder: true,
  autoConfirmApplicants: true,
  // A named account uploads its own folder: doc_file/<name>/.
  ...(ACTIVE_USER
    ? { docFolder: path.join(DOC_ROOT, safeAccountName(ACTIVE_USER)) }
    : {}),
};

async function runFlowSafely(page, prompts, credentials) {
  try {
    await booking.runGuidedBookingFlow(
      page,
      prompts,
      credentials,
      FLOW_OPTIONS,
    );
  } catch (error) {
    log.error("Guided booking stopped: " + error.message);
  }
}

async function main() {
  // Started from the control panel: send every line and status there.
  forwardConsoleToPanel();
  sendToPanel({ type: "state", state: "starting" });
  const config = await loadAccountConfig();
  for (const problem of config.problems) log.warn(problem);

  // Several accounts and no account chosen: open one window per account.
  if (config.mode === "multi" && !ACTIVE_USER) {
    await launchAccounts(config.accounts);
    return;
  }

  let credentials = null;
  if (config.mode === "single") {
    credentials = config.accounts[0];
  } else if (config.mode === "multi") {
    credentials =
      config.accounts.find((account) => account.name === ACTIVE_USER) || null;
    if (!credentials) {
      throw new Error(`No login for "${ACTIVE_USER}" in credentials.json.`);
    }
  }
  if (ACTIVE_USER) {
    process.stdout.write(`\x1b]0;IVAC ${safeAccountName(ACTIVE_USER)}\x07`);
    const startDelay = Math.max(
      0,
      Number(process.env.IVAC_START_DELAY_MS || 0),
    );
    if (startDelay) {
      log.info(
        `${ACTIVE_USER}: starting in ${Math.round(startDelay / 1000)}s so the accounts do not all sign in at once.`,
      );
      await new Promise((resolve) => setTimeout(resolve, startDelay));
    }

    const docFolder = path.join(DOC_ROOT, safeAccountName(ACTIVE_USER));
    const reconciliation = await reconcileAccountSession(ACTIVE_USER, credentials, docFolder, {
      sessionsRoot: SESSIONS_ROOT,
      userDataRoot: USER_DATA_ROOT,
      projectRoot: DATA_DIR,
    });
    if (reconciliation.cleaned) {
      log.warn(
        `[${ACTIVE_USER}] Credentials or documents changed since previous run. Cleaned cached session/storage for a fresh start.`,
      );
    }
    await saveAccountFingerprint(SESSIONS_ROOT, ACTIVE_USER, reconciliation.fingerprint);
  }

  const pooledWs = (process.env.IVAC_BROWSER_WS || "").trim();
  const blockAssets = process.env.IVAC_BLOCK_ASSETS === "1";
  const journalMode = process.env.IVAC_JOURNAL_MODE || "on-demand";
  let pooledBrowser = null;
  let context;

  // Optional proxy: the account's own, else the panel's default, else direct.
  const proxyOnFail = process.env.IVAC_PROXY_ON_FAIL === "direct" ? "direct" : "stop";
  const proxyChoice = resolveProxy({
    accountProxy: credentials?.proxy || "",
    defaultProxy: process.env.IVAC_DEFAULT_PROXY || "",
  });
  const reportProxy = (status, extra = {}) => sendToPanel({ type: "proxy", status, source: proxyChoice.source, ...extra });
  let proxy = proxyChoice.proxy;
  if (proxyChoice.error) {
    log.error(`The ${proxyChoice.source === "account" ? "account's" : "default"} proxy cannot be used: ${proxyChoice.error}`);
    reportProxy("failed", { route: "invalid proxy", error: proxyChoice.error });
    if (proxyOnFail === "stop") {
      throw new Error("Stopped before opening the portal because the proxy is invalid. Fix it in the panel, or set 'if the proxy fails' to use a direct connection.");
    }
    log.warn("Continuing without a proxy (setting: if the proxy fails, use a direct connection).");
  }

  const openContext = async (withProxy) => {
    const proxyOption = toPlaywrightProxy(withProxy);
    if (pooledWs) {
      pooledBrowser = pooledBrowser || (await chromium.connect(pooledWs));
      const sessionPath = ACTIVE_USER
        ? await loadExistingSessionPath(SESSIONS_ROOT, ACTIVE_USER)
        : undefined;
      const pooledContext = await pooledBrowser.newContext({
        viewport: null,
        ...(proxyOption ? { proxy: proxyOption } : {}),
        ...(sessionPath ? { storageState: sessionPath } : {}),
      });
      log.info(
        `Connected to shared browser pool (isolated context${sessionPath ? ", restored saved session" : ""}).`,
      );
      return pooledContext;
    }
    const hasNoDisplay = process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
    const headless = process.env.IVAC_HEADLESS === "1" || (process.env.IVAC_HEADLESS !== "0" && hasNoDisplay);
    const channel = resolveChromeChannel();
    const extensionsEnabled = process.env.IVAC_EXTENSIONS_ENABLED === "1";
    const extensionsRoot = process.env.IVAC_EXTENSIONS_ROOT
      ? path.resolve(process.env.IVAC_EXTENSIONS_ROOT)
      : path.join(PROJECT_ROOT, "extensions");
    const loadedExtensions = extensionsEnabled ? await discoverExtensions(extensionsRoot) : [];
    const extensionPaths = loadedExtensions.map((ext) => ext.path);
    if (extensionsEnabled) {
      log.info(
        loadedExtensions.length
          ? `Extensions enabled (${loadedExtensions.length}): ${loadedExtensions.map((e) => e.name).join(", ")}`
          : `Extensions enabled (place unpacked extension folders in ${extensionsRoot}).`,
      );
    }
    return chromium.launchPersistentContext(BROWSER_DATA_PATH, {
      ...(channel ? { channel } : {}),
      headless,
      viewport: null,
      ...(proxyOption ? { proxy: proxyOption } : {}),
      args: [
        ...buildChromeArgs({ allowExtensions: extensionsEnabled, extensionPaths }),
        ...(headless ? ["--window-size=1280,800"] : []),
      ],
    });
  };

  context = await openContext(proxy);
  if (proxy) {
    // Check the route before any portal page opens; the proxy then stays the
    // same for the whole run.
    log.info(`Network: proxy ${describeProxy(proxy)} (${proxyChoice.source === "account" ? "this account's proxy" : "default proxy"}). Checking it...`);
    const check = await checkRoute(context, PORTAL_URL);
    if (check.ok) {
      log.success(`Proxy works (${check.ms} ms).`);
      reportProxy("ok", { route: describeProxy(proxy), ms: check.ms });
    } else {
      reportProxy("failed", { route: describeProxy(proxy), error: check.error });
      const next = decideOnFailure(proxyOnFail, check, proxy);
      await context.close().catch(() => {});
      if (next === "stop") {
        // Disconnects from the shared pool (the pool's browser keeps running).
        if (pooledBrowser) await pooledBrowser.close().catch(() => {});
        throw new Error("Stopped before opening the portal because the proxy is not working. Fix the proxy in the panel, or set 'if the proxy fails' to use a direct connection.");
      }
      proxy = null;
      context = await openContext(null);
      reportProxy("direct", { route: "Direct (proxy failed)", fallback: true });
    }
  } else {
    log.info("Network: direct connection (no proxy).");
    if (!proxyChoice.error) reportProxy("direct", { route: "Direct (no proxy)" });
  }

  const assetRouter = await installLightweightRouting(context, { blockAssets });
  if (blockAssets) {
    log.info("Lightweight asset blocking enabled (images, fonts, media & trackers skipped).");
  }

  // Label every portal page with the account it belongs to and the number the
  // OTP SMS goes to, so with several browsers open it is clear which phone to
  // check. The label ignores the mouse and never covers the portal's controls.
  if (credentials) {
    const number = String(credentials.contactNumber || "");
    await context.addInitScript(({ account, maskedNumber }) => {
      // Never inject labels or observers inside third-party iframes (e.g. Cloudflare Turnstile)
      if (window.top !== window.self) return;
      const prefix = `[${account}] `;
      const keepTitle = () => {
        if (document.title && !document.title.startsWith(prefix)) document.title = prefix + document.title.replace(/^\[[^\]]*\]\s*/, "");
      };
      const addLabel = () => {
        if (!document.documentElement || document.getElementById("ivac-account-label")) return;
        const label = document.createElement("div");
        label.id = "ivac-account-label";
        label.textContent = `${account} • OTP goes to ${maskedNumber}`;
        label.setAttribute("aria-hidden", "true");
        label.style.cssText = [
          "position:fixed", "left:12px", "bottom:12px", "z-index:2147483647", "pointer-events:none",
          "background:#14202b", "color:#fff", "font:600 15px/1.2 system-ui,Segoe UI,sans-serif",
          "padding:8px 14px", "border-radius:999px", "box-shadow:0 2px 10px rgba(0,0,0,.35)",
          "border:2px solid #ff671f", "letter-spacing:.01em",
        ].join(";");
        document.documentElement.appendChild(label);
      };
      const refresh = () => { keepTitle(); addLabel(); };
      new MutationObserver(refresh).observe(document, { childList: true, subtree: true, characterData: true });
      if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", refresh);
      refresh();
    }, {
      account: ACTIVE_USER || "account",
      maskedNumber: number.length >= 5 ? `${number.slice(0, 3)}${"•".repeat(number.length - 5)}${number.slice(-2)}` : "•••",
    });
  }

  await context.addInitScript(() => {
    if (window.top !== window.self) return;
    const unblock = () => {
      const allow = (e) => e.stopImmediatePropagation();
      ["copy", "cut", "paste", "contextmenu"].forEach((eventType) => {
        document.addEventListener(eventType, allow, true);
        window.addEventListener(eventType, allow, true);
      });
      document.oncontextmenu = null;
      document.onpaste = null;
      document.oncopy = null;
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", unblock);
    } else {
      unblock();
    }
  });

  const page = context.pages()[0] || (await context.newPage());
  let lastSessionSaveAt = 0;
  const persistSessionIfPooled = () => {
    if (!pooledBrowser || !ACTIVE_USER) return;
    const now = Date.now();
    if (now - lastSessionSaveAt < 10_000) return;
    lastSessionSaveAt = now;
    void saveContextSession(context, SESSIONS_ROOT, ACTIVE_USER);
  };
  const stopJournal = startPageJournal(context, {
    mode: journalMode,
    onPage: (entry) => {
      persistSessionIfPooled();
      sendToPanel({
        type: "page",
        tab: entry.tab,
        path: entry.path,
        key: entry.page.key,
        label: entry.page.label,
        turnstile: entry.turnstile,
        buttons: entry.buttons
          .filter((button) => button.visible && !button.disabled)
          .map((button) => button.text)
          .slice(0, 8),
        alerts: entry.alerts,
      });
    },
  });
  installBrowserErrorReporting(page, credentials);
  context.on("page", (newPage) => {
    installBrowserErrorReporting(newPage, credentials);
  });

  const getLatestOpenPage = () => {
    const open = context.pages().filter((candidate) => !candidate.isClosed());
    return open[open.length - 1] || page;
  };

  // CAPTCHA watch: tells the panel within a second when a CAPTCHA appears or
  // clears, so its Done button shows at the right time.
  const stopCaptchaWatch = startCaptchaWatch({
    getPage: getLatestOpenPage,
    send: ({ waiting, path: pagePath }) => sendToPanel({ type: "captcha", waiting, path: pagePath }),
  });
  context.on("close", stopCaptchaWatch);

  // Situation: what this browser is doing right now (loading, ready on a
  // page, CAPTCHA, server trouble, stalled). A slow portal shows as
  // "loading" for as long as it takes; it is never treated as stuck. Sent to
  // the panel every 3 seconds and used by the auto-resume below.
  const network = createNetworkTracker(context);
  const blankSince = new Map();
  const situationHistory = []; // what came before, for unknown-event reports
  // The portal allows 15 minutes from a successful sign-in to finish the booking.
  const BOOKING_WINDOW_MS = Math.max(5, Number(process.env.IVAC_BOOKING_WINDOW_MINUTES || 15)) * 60_000;
  const LOGGED_IN_PAGES = new Set(["dashboard", "booking-guide", "webfile", "mission", "waiting", "time-slot", "declaration"]);
  const bookingWindow = { startedAt: null, finished: false, expiredReported: false, sawSignIn: false };
  let problemReported = null;
  const reportProblem = (reason, pageLabel) => {
    if (problemReported === reason) return;
    problemReported = reason;
    log.error(`Problem: ${reason}${pageLabel ? ` (on ${pageLabel})` : ""}. Not signing in again by itself; the panel asks whether to restart this account.`);
    sendToPanel({ type: "problem", reason, page: pageLabel || "" });
  };
  const trackBookingWindow = (situation) => {
    const key = situation.key;
    if (key === "login" || key === "otp") bookingWindow.sawSignIn = true;
    if (key === "payment" || key === "confirmed") {
      bookingWindow.finished = true;
      return;
    }
    // The dashboard also shows before sign-in, so it starts the clock only
    // after a sign-in was seen; a restored login starts it on the first
    // booking page.
    const loggedInNow = key === "dashboard" ? bookingWindow.sawSignIn : LOGGED_IN_PAGES.has(key);
    if (bookingWindow.startedAt === null && !bookingWindow.finished && loggedInNow && situation.state === "ready") {
      // Right after the OTP (or the first booking page of a restored login).
      bookingWindow.startedAt = Date.now();
      log.info(`Booking time started: ${Math.round(BOOKING_WINDOW_MS / 60_000)} minutes to finish (from the successful sign-in).`);
    }
    if (bookingWindow.startedAt !== null && !bookingWindow.finished && !bookingWindow.expiredReported && Date.now() - bookingWindow.startedAt > BOOKING_WINDOW_MS) {
      bookingWindow.expiredReported = true;
      reportProblem(`The ${Math.round(BOOKING_WINDOW_MS / 60_000)}-minute booking time ran out before payment`, situation.label);
    }
  };
  // Seen live (19 Nov and 3 Dec 2026): the portal's login ends 15 minutes after
  // its answer to Sign In, not after the OTP, so the clock starts there.
  const isSignInCall = (request) => request.method() === "POST" && /\/auth\/sign[-_]in/i.test(request.url());
  context.on("request", (request) => {
    if (isSignInCall(request)) panelOtp.signInSent();
  });
  context.on("response", (response) => {
    if (!isSignInCall(response.request()) || !response.ok()) return;
    Object.assign(bookingWindow, { startedAt: Date.now(), finished: false, expiredReported: false });
    problemReported = null;
    log.info(`Sign-in accepted: ${Math.round(BOOKING_WINDOW_MS / 60_000)} minutes to finish the booking, counted from now.`);
  });
  const windowInfo = () => (bookingWindow.startedAt !== null && !bookingWindow.finished
    ? { startedAt: bookingWindow.startedAt, limitMs: BOOKING_WINDOW_MS }
    : null);
  let lastSurePage = null;
  let flowRunning = false;
  const withinCheckLimit = (promise) => Promise.race([
    Promise.resolve(promise).catch(() => null),
    new Promise((resolve) => setTimeout(() => resolve(null), 4_000)),
  ]);

  // Unknown pages / popups / messages: reported to the panel with the page's
  // structure, HTML, a screenshot and what came before, so the operator can
  // act from there. Rules taught from the panel handle known-to-them popups.
  const unknownTracker = new UnknownTracker();
  const readRules = createRuleReader(path.join(RULES_DIR, "custom-rules.json"));
  const ruleLastUsed = new Map();
  const unknownDir = path.join(LOGS_ROOT, safeAccountName(ACTIVE_USER || "default"), "unknown");
  const clickVisibleButton = async (scope, label) => {
    const wanted = String(label || "").trim().toLowerCase();
    if (!wanted || BLOCKED_BUTTON_PATTERN.test(wanted)) return false;
    const candidates = scope.locator('button, a, [role="button"]');
    const count = await candidates.count().catch(() => 0);
    for (let index = 0; index < count; index += 1) {
      const candidate = candidates.nth(index);
      const textNow = ((await candidate.innerText().catch(() => "")) || (await candidate.getAttribute("aria-label").catch(() => "")) || "").replace(/\s+/g, " ").trim().toLowerCase();
      if (textNow === wanted && await candidate.isVisible().catch(() => false)) {
        await candidate.click({ timeout: 5_000 });
        return true;
      }
    }
    return false;
  };
  const applyTaughtRule = async (target, popups, situation) => {
    const rules = await readRules();
    if (!rules.length) return { ignored: [] };
    const pageText = situation.state === "ready" && !flowRunning
      ? await withinCheckLimit(target.evaluate(() => (document.body?.innerText || "").replace(/\s+/g, " ").slice(0, 5000)))
      : "";
    const ignored = rules.filter((rule) => rule.enabled !== false && rule.action?.type === "ignore").map((rule) => rule.match.toLowerCase());
    const match = findMatchingRule(rules.filter((rule) => rule.action?.type !== "ignore"), { popups, pageText: pageText || "" });
    if (!match) return { ignored };
    // Page rules only act while the booking flow is not running.
    if (match.rule.scope === "page" && flowRunning) return { ignored };
    if (Date.now() - (ruleLastUsed.get(match.rule.id) || 0) < 15_000) return { ignored };
    ruleLastUsed.set(match.rule.id, Date.now());
    const name = match.rule.label || match.rule.match.slice(0, 40);
    try {
      if (match.rule.action.type === "escape") {
        await target.keyboard.press("Escape");
        log.info(`Taught rule "${name}": pressed Escape.`);
      } else if (match.rule.action.type === "click") {
        const scope = match.popup ? target.locator('[role="dialog"], [aria-modal="true"], .modal, [class*="modal" i]').filter({ hasText: match.popup.text.slice(0, 40) }).first() : target;
        const done = await clickVisibleButton(scope, match.rule.action.text) || await clickVisibleButton(target, match.rule.action.text);
        log.info(done ? `Taught rule "${name}": clicked "${match.rule.action.text}".` : `Taught rule "${name}": the button "${match.rule.action.text}" was not found.`);
      }
    } catch (error) {
      log.warn(`Taught rule "${name}" could not run: ${error.message.split("\n")[0]}`);
    }
    return { ignored };
  };
  const reportUnknown = async (target, event, situation, popups, messages) => {
    const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 6)}`;
    const entry = await withinCheckLimit(recordPage(target, { reason: "unknown", includeHtml: true }));
    let pathName = "";
    try {
      pathName = new URL(target.url()).pathname;
    } catch {}
    const summary = {
      id,
      time: Date.now(),
      kind: event.kind,
      title: event.title,
      detail: event.detail,
      path: pathName,
      pageTitle: entry?.title || "",
      detectedAs: situation.identity ? { ...situation.identity } : { key: situation.key || "unknown" },
      headings: entry?.headings || [],
      buttons: (entry?.buttons || []).filter((button) => button.visible !== false).map((button) => ({ text: button.text, disabled: Boolean(button.disabled) })).filter((button) => button.text).slice(0, 25),
      fields: (entry?.fields || []).map((field) => field.label || field.name || field.placeholder || field.type).filter(Boolean).slice(0, 20),
      popups,
      messages,
      after: situationHistory.slice(-6),
      apiCalls: network.recentCalls().slice(-6),
      hasHtml: Boolean(entry?.html),
      hasScreenshot: false,
    };
    try {
      await makeDir(unknownDir, { recursive: true });
      if (entry?.html) await saveFile(path.join(unknownDir, `${id}.html`), entry.html, "utf8");
      const shot = await withinCheckLimit(target.screenshot({ type: "jpeg", quality: 60, timeout: 8_000 }));
      if (shot) {
        await saveFile(path.join(unknownDir, `${id}.jpg`), shot);
        summary.hasScreenshot = true;
      }
      await saveFile(path.join(unknownDir, `${id}.json`), JSON.stringify(summary, null, 2), "utf8");
    } catch (error) {
      log.warn(`Could not save the unknown-event details: ${error.message}`);
    }
    log.warn(`Unknown ${event.kind.replace("unknown-", "")}: ${event.title}. Details and actions are on the panel.`);
    sendToPanel({ type: "unknown-event", event: summary });
  };
  const watchForUnknown = async (target, situation) => {
    if (!target || target.isClosed() || ["loading", "closed", "stalled"].includes(situation.state)) return;
    const found = await withinCheckLimit(target.evaluate(popupsInPage));
    if (!found) return;
    const { ignored } = await applyTaughtRule(target, found.popups, situation);
    const notIgnored = (text) => !ignored.some((match) => text.toLowerCase().includes(match));
    const popups = found.popups.filter((popup) => notIgnored(popup.text));
    const messages = found.messages.filter(notIgnored);
    const events = unknownTracker.check({
      identity: situation.identity,
      ready: situation.state === "ready" || situation.state === "uncertain",
      popups,
      messages,
      path: (() => { try { return new URL(target.url()).pathname; } catch { return ""; } })(),
    });
    for (const event of events) await reportUnknown(target, event, situation, popups, messages);
  };
  let latestSituation = null;
  let healStatus = null;
  let situationKey = "";
  let situationSince = Date.now();
  let situationBusy = false;
  const situationTimer = setInterval(async () => {
    if (situationBusy) return;
    situationBusy = true;
    try {
      const target = getLatestOpenPage();
      const situation = await readSituation(target, {
        network,
        detectPage: (candidate) => booking.detectPortalPage(candidate),
        blankSince: blankSince.get(target) ?? null,
      });
      if (situation.blank) {
        if (!blankSince.has(target)) blankSince.set(target, Date.now());
      } else {
        blankSince.delete(target);
      }
      // Cross-check which page this is (address, content, last portal call,
      // the page before). A disagreement is "uncertain": never acted on.
      if (situation.state === "ready") {
        const content = await withinCheckLimit(target.evaluate(contentKeyInPage));
        const identity = identifyPage({
          detected: situation.key,
          url: target.url(),
          content: typeof content === "string" ? content : null,
          api: apiKey(network.recentCalls()),
          previous: lastSurePage,
        });
        situation.identity = identity;
        if (identity.confidence === "high") lastSurePage = identity.key;
        if (identity.confidence === "conflict") {
          situation.state = "uncertain";
          situation.label = `Page unclear: ${identity.note}`;
        }
      }
      const key = `${situation.state}|${situation.key || ""}|${situation.label}`;
      if (key !== situationKey) {
        situationKey = key;
        situationSince = Date.now();
        situationHistory.push({ at: situationSince, state: situation.state, key: situation.key || null, label: situation.label });
        if (situationHistory.length > 12) situationHistory.shift();
      }
      trackBookingWindow(situation);
      latestSituation = { ...situation, since: situationSince };
      sendToPanel({ type: "situation", ...latestSituation, heal: healStatus, window: windowInfo() });
      await watchForUnknown(target, situation);
    } catch {
      // A check that fails (page closing, navigation) is simply retried.
    } finally {
      situationBusy = false;
    }
  }, 3_000);
  situationTimer.unref?.();
  context.on("close", () => {
    clearInterval(situationTimer);
    network.stop();
  });

  const findCaptchaBoxes = async (target, viewport) => {
    const providerPattern = /challenges\.cloudflare\.com|recaptcha|hcaptcha/i;
    const checkboxSelectors = [
      "input[type='checkbox']",
      "[role='checkbox']",
      "#recaptcha-anchor",
      ".ctp-checkbox-label",
      ".rc-anchor-checkbox",
    ];
    const clampPoint = (box) => {
      const x = Math.max(0, Math.min(viewport.width - 1, box.x));
      const y = Math.max(0, Math.min(viewport.height - 1, box.y));
      return {
        x,
        y,
        width: Math.max(1, Math.min(viewport.width - x, box.width)),
        height: Math.max(1, Math.min(viewport.height - y, box.height)),
      };
    };

    for (const frame of target.frames()) {
      if (frame === target.mainFrame() || !providerPattern.test(frame.url())) continue;
      for (const selector of checkboxSelectors) {
        const locator = frame.locator(selector);
        const count = Math.min(await locator.count().catch(() => 0), 8);
        for (let i = 0; i < count; i++) {
          const item = locator.nth(i);
          if (!(await item.isVisible().catch(() => false))) continue;
          const box = await item.boundingBox().catch(() => null);
          if (!box || box.width < 12 || box.height < 12 || box.width > 64 || box.height > 64) continue;
          return [clampPoint(box)];
        }
      }

      // Some challenge frames expose the instruction text but not the checkbox node.
      // For the standard left-checkbox layout, mark only the small square beside that text.
      const verifyText = frame.getByText(/verify you are human/i).first();
      if (await verifyText.isVisible().catch(() => false)) {
        const textBox = await verifyText.boundingBox().catch(() => null);
        if (textBox && textBox.x >= 20 && textBox.y >= 0) {
          return [clampPoint({ x: textBox.x - 26, y: textBox.y - 4, width: 20, height: 20 })];
        }
      }
    }
    return [];
  };

  onPanelPeek(async () => {
    const target = getLatestOpenPage();
    if (!target || target.isClosed()) {
      throw new Error("No open browser page available.");
    }
    const viewport = await target.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    const captchaBoxes = await findCaptchaBoxes(target, viewport);
    const buf = await target.screenshot({ type: "jpeg", quality: 65, scale: "css", timeout: 6_000 });
    return {
      image: `data:image/jpeg;base64,${buf.toString("base64")}`,
      path: safePathForLog(target.url(), credentials),
      title: await target.title().catch(() => ""),
      viewport,
      captchaBoxes,
      time: Date.now(),
    };
  });

  let activeOcr = null;
  onPanelOcr(() => {
    if (activeOcr) return activeOcr;
    activeOcr = (async () => {
      const target = getLatestOpenPage();
      if (!target || target.isClosed()) {
        throw new Error("No open browser page available.");
      }
      const viewport = await target.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
      const captchaBoxes = await findCaptchaBoxes(target, viewport);
      const screenshot = await target.screenshot({ type: "jpeg", quality: 80, scale: "css", timeout: 6_000 });
      const { createWorker } = await import("tesseract.js").then((module) => ({
        createWorker: module.createWorker || module.default?.createWorker,
      }));
      if (!createWorker) {
        throw new Error("The OCR worker could not be loaded.");
      }
      const worker = await createWorker("eng", 1, { logger: () => {} });
      try {
        const { data } = await worker.recognize(screenshot);
        const lines = (data.lines || [])
          .filter((line) => line.text?.trim() && line.confidence >= 25)
          .slice(0, 120)
          .map((line) => ({
            text: line.text.trim(),
            confidence: Math.round(line.confidence),
            x: line.bbox.x0,
            y: line.bbox.y0,
            width: line.bbox.x1 - line.bbox.x0,
            height: line.bbox.y1 - line.bbox.y0,
          }));
        return {
          image: `data:image/jpeg;base64,${screenshot.toString("base64")}`,
          path: safePathForLog(target.url(), credentials),
          title: await target.title().catch(() => ""),
          viewport,
          captchaBoxes,
          lines,
          time: Date.now(),
          coordinateSpace: "screenshot pixels; read-only, no click or typing performed",
        };
      } finally {
        await worker.terminate().catch(() => {});
      }
    })().finally(() => {
      activeOcr = null;
    });
    return activeOcr;
  });

  const manualKeys = new Set([
    "Tab", "Enter", "Backspace", "Delete", "Escape", "Space",
    "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End",
  ]);
  onPanelInteraction(async ({ action, x, y, text, key } = {}) => {
    const target = getLatestOpenPage();
    if (!target || target.isClosed()) {
      throw new Error("No open browser page available.");
    }

    if (action === "click") {
      const pointX = Number(x);
      const pointY = Number(y);
      const viewport = await target.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
      if (!Number.isFinite(pointX) || !Number.isFinite(pointY) || pointX < 0 || pointY < 0 || pointX >= viewport.width || pointY >= viewport.height) {
        throw new Error("Click coordinates are outside the current browser viewport.");
      }
      await target.mouse.click(pointX, pointY);
      return { action, x: pointX, y: pointY };
    }

    // From an unknown-event card: press a visible button by its text (never
    // payment, logout or delete buttons), go back, or open the portal home.
    if (action === "click-text") {
      const label = String(text ?? "").trim();
      if (!label) throw new Error("No button text given.");
      if (BLOCKED_BUTTON_PATTERN.test(label)) throw new Error(`"${label}" stays manual (payment, logout and delete buttons).`);
      const dialogs = target.locator('[role="dialog"], [aria-modal="true"], .modal, [class*="modal" i]');
      const inDialog = (await dialogs.count().catch(() => 0)) > 0 && await clickVisibleButton(dialogs.first(), label);
      if (!inDialog && !await clickVisibleButton(target, label)) throw new Error(`No visible button "${label}" on the page now.`);
      log.info(`Clicked "${label}" from the control panel.`);
      return { action, text: label };
    }
    if (action === "back") {
      await target.goBack({ waitUntil: "commit", timeout: 120_000 }).catch(() => {});
      log.info("Went back one page from the control panel.");
      return { action };
    }
    if (action === "home") {
      await target.goto(PORTAL_URL, { waitUntil: "commit", timeout: 120_000 }).catch(() => {});
      log.info("Opened the portal home from the control panel.");
      return { action };
    }

    if (action === "type") {
      const value = String(text ?? "");
      if (!value || value.length > 1000) throw new Error("Enter 1–1000 characters to type into the browser.");
      await target.keyboard.type(value);
      return { action, characterCount: value.length };
    }

    if (action === "key") {
      const value = String(key || "");
      if (!manualKeys.has(value)) throw new Error("That key is not enabled for manual browser input.");
      await target.keyboard.press(value);
      return { action, key: value };
    }

    throw new Error("Unsupported manual browser action.");
  });

  onPanelFocus(async () => {
    const target = getLatestOpenPage();
    if (target && !target.isClosed()) {
      await target.bringToFront();
    }
  });

  let stopWatching = () => {};
  let stopSourceWatch = () => {};
  const stopController = new AbortController();
  // In the panel, questions are answered there and the OTP typed there is
  // filled into the portal; in a terminal they use the keyboard as before.
  const prompts = PANEL_MODE
    ? createPanelPrompts()
    : readline.createInterface({ input: stdin, output: stdout });
  booking.setOtpProvider?.(PANEL_MODE ? panelOtp : null);
  onPanelStop(() => {
    log.warn(
      "Stop requested from the control panel; closing this account's browser.",
    );
    stopController.abort();
    context.close().catch(() => {});
  });

  const runMode = (process.env.IVAC_RUN_MODE || "normal").trim().toLowerCase();
  const radarIntervalMs = Math.max(3_000, Number(process.env.IVAC_RADAR_INTERVAL_MS || 10_000));

  async function checkPortalOpenForLogin(targetPage) {
    if (targetPage.isClosed()) return { open: false, reason: "Page closed" };
    const trouble = await detectServerTrouble(targetPage);
    if (trouble) return { open: false, reason: `${trouble.label}${trouble.text ? `: ${trouble.text}` : ""}` };

    await booking.dismissPortalNotices(targetPage).catch(() => {});
    const detected = await booking.detectPortalPage(targetPage).catch(() => ({ key: "unknown", label: "Unknown" }));
    if (["otp", "booking-guide", "webfile", "mission", "waiting", "time-slot", "declaration", "payment"].includes(detected.key)) {
      return { open: true, detail: `Portal live on ${detected.label}` };
    }
    const passwordInput = targetPage.locator('input[type="password"]').first();
    if (await passwordInput.isVisible().catch(() => false)) {
      return { open: true, detail: "Sign-in form is open and live" };
    }

    // If on the landing page, try clicking "Take Your Appointment" / "Book Your Appointment"
    // to verify whether the portal actually opens the Sign-In or Booking page.
    const entryBtn = targetPage
      .locator('a, button, [role="button"]')
      .filter({ hasText: /take your appointment|book your appointment|sign in/i })
      .first();
    if (await entryBtn.isVisible().catch(() => false) && await entryBtn.isEnabled().catch(() => false)) {
      await entryBtn.click({ timeout: 5_000 }).catch(() => {});
      await targetPage.waitForTimeout(1_800).catch(() => {});
      await booking.dismissPortalNotices(targetPage).catch(() => {});
      const afterTrouble = await detectServerTrouble(targetPage);
      if (afterTrouble) {
        return { open: false, reason: afterTrouble.label };
      }
      if (await targetPage.locator('input[type="password"]').first().isVisible().catch(() => false)) {
        return { open: true, detail: "Sign-in option opened after clicking Take Your Appointment" };
      }
      const afterDetected = await booking.detectPortalPage(targetPage).catch(() => ({ key: "unknown", label: "Unknown" }));
      if (["login", "otp", "booking-guide", "webfile", "mission", "waiting", "time-slot", "declaration", "payment"].includes(afterDetected.key)) {
        return { open: true, detail: `Booking entry opened (${afterDetected.label})` };
      }
      const text = await readPageText(targetPage).catch(() => "");
      if (/closed|not available|maintenance|try again later|no slot|unavailable/i.test(text)) {
        return { open: false, reason: "Portal shows closed / unavailable notice" };
      }
    }
    return { open: false, reason: "Sign-in / appointment entry not open yet" };
  }

  sendToPanel({ type: "state", state: runMode === "radar" ? "radar" : "running" });

  try {
    log.banner(
      "IVAC VISA BOOKING AUTOMATION",
      ACTIVE_USER
        ? `Account: ${ACTIVE_USER} (${runMode.toUpperCase()}) • Stops Safely at Payment Step`
        : "Guided Flow • Stops Safely at Payment Step",
    );
    if (ACTIVE_USER) {
      log.info(
        `Account ${ACTIVE_USER}: mode=${runMode}, documents from doc_file/${safeAccountName(ACTIVE_USER)}.`,
      );
    }
    log.info(`Connecting to IVAC portal (${PORTAL_URL})...`);
    // Under heavy load the first page may time out or show an error page.
    if (!(await gotoWithRecovery(page, PORTAL_URL))) {
      log.warn(
        "The portal did not open properly; continuing with whatever the browser shows.",
      );
    }
    await page.waitForTimeout(500);
    await booking.dismissPortalNotices(page);

    if (credentials) {
      log.success("Sign-in credentials loaded from credentials.json");
    } else {
      log.info("Manual sign-in mode (credentials.json not found)");
    }

    if (runMode === "standby") {
      sendToPanel({ type: "state", state: "standby" });
      log.step("Standby", "Browser is open on portal — waiting quietly for Radar signal (no login attempts yet)");
      try {
        await waitForGoLive(stopController.signal);
      } catch (err) {
        if (err.name === "AbortError") return;
        throw err;
      }
      if (page.isClosed()) return;
      sendToPanel({ type: "state", state: "running" });
      log.success("Go-Live signal received! Starting login & booking flow now...");
      if (await detectServerTrouble(page)) {
        await gotoWithRecovery(page, PORTAL_URL);
        await booking.dismissPortalNotices(page);
      }
    } else if (runMode === "radar") {
      sendToPanel({ type: "state", state: "radar" });
      log.step("Radar", `Monitoring portal every ${Math.round(radarIntervalMs / 1000)}s for login/booking opening...`);
      let attempt = 0;
      while (!page.isClosed() && !stopController.signal.aborted) {
        attempt += 1;
        const check = await checkPortalOpenForLogin(page);
        if (check.open) {
          log.success(`RADAR ALERT: ${check.detail}! Triggering all Standby accounts...`);
          sendToPanel({ type: "portal-open", detail: check.detail });
          sendToPanel({ type: "state", state: "running" });
          break;
        }
        log.waiting(`Radar check #${attempt}: ${check.reason}. Checking again in ${Math.round(radarIntervalMs / 1000)}s...`);
        await new Promise((resolve) => {
          const t = setTimeout(resolve, radarIntervalMs);
          stopController.signal.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
        });
        if (page.isClosed() || stopController.signal.aborted) return;
        await page.goto(PORTAL_URL, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => {});
        await page.waitForTimeout(800).catch(() => {});
      }
      if (page.isClosed() || stopController.signal.aborted) return;
    }

    flowRunning = true;
    await runFlowSafely(page, prompts, credentials);
    flowRunning = false;

    // When the browser later lands on a booking page (for example the user
    // opens /appointment/time-slot), cancel the menu prompt and resume there.
    let resumeRequest = null;
    let menuAbort = null;
    let activePage = page;
    const currentPage = () => {
      if (!activePage.isClosed()) return activePage;
      const open = context.pages().filter((candidate) => !candidate.isClosed());
      activePage = open[open.length - 1] || activePage;
      return activePage;
    };
    // Auto-resume: when the booking flow has stopped but the browser sits on a
    // booking page that has finished loading and stays idle, continue from
    // that page by itself (the same as pressing Resume). It never acts while
    // a page is still loading, however long the portal takes, nor on the
    // payment page; it waits longer after each try and gives up after 5 tries
    // in 10 minutes (sign-in at most twice), then says so on the panel.
    const autoResume = new AutoResume();
    let healBusy = false;
    const startHealer = () => {
      autoResume.reset();
      const timer = setInterval(async () => {
        if (resumeRequest || !latestSituation) return;
        const situation = latestSituation;
        if (bookingWindow.expiredReported || healBusy) return;
        const decision = autoResume.decide(situation);
        healStatus = decision.status;
        if (decision.action === "limit" && decision.first) {
          log.error(`Auto-resume stopped: the booking could not get past "${situation.label}" after several tries in 10 minutes. Check the browser (Live Peek) and press Resume.`);
          reportProblem(`The booking could not get past "${situation.label}"`, situation.label);
        }
        if (decision.action !== "resume") return;
        // From the dashboard the flow would sign in if the login is gone:
        // that uses an OTP, so check first and ask the operator instead.
        if (situation.key === "dashboard") {
          healBusy = true;
          const loggedIn = await booking.isAlreadyLoggedIn(currentPage()).catch(() => false);
          healBusy = false;
          if (!loggedIn) {
            reportProblem("The account is no longer signed in", situation.label);
            return;
          }
        }
        log.warn(`Auto-resume (try ${decision.attempt} of ${autoResume.limit}): the booking had stopped while "${situation.label}" is loaded and idle for ${Math.round(decision.delay / 1000)}s; continuing from this page.`);
        const target = currentPage();
        resumeRequest = { page: target, current: { key: situation.key || "unknown", label: situation.label } };
        menuAbort?.abort();
      }, 1_000);
      return () => {
        clearInterval(timer);
        healStatus = null;
      };
    };

    const watch = async () => {
      const initialKeys = new Map();
      for (const openPage of context.pages()) {
        initialKeys.set(
          openPage,
          (await booking.detectPortalPage(openPage)).key,
        );
      }
      const stopPortalWatch = startPortalWatcher(context, {
        initialKeys,
        onEnterBookingPage: (targetPage, current) => {
          if (resumeRequest) return;
          resumeRequest = { page: targetPage, current };
          menuAbort?.abort();
        },
      });
      const stopHealer = startHealer();
      stopWatching = () => {
        stopPortalWatch();
        stopHealer();
      };
    };
    await watch();

    // Reload the booking code when src/booking.js is changed, keeping the
    // browser and its login (the portal logs out on a browser restart and
    // limits new sign-ins). Then continue from the page that is open.
    const reloadAndContinue = async (reason) => {
      try {
        await reloadBookingCode();
        booking.setOtpProvider?.(PANEL_MODE ? panelOtp : null);
        log.success(
          `Booking code reloaded (${reason}); the browser and login stay as they are.`,
        );
      } catch (error) {
        log.error(
          `Could not load the changed booking code: ${error.message}. Still using the previous code.`,
        );
        return;
      }
      if (resumeRequest) return;
      const target = currentPage();
      resumeRequest = {
        page: target,
        current: await booking.detectPortalPage(target),
      };
      menuAbort?.abort();
    };
    let reloadTimer = null;
    const sourceWatcher = watchSourceFolder(
      fileURLToPath(new URL(".", import.meta.url)),
      (event, file) => {
        if (file !== "booking.js") return;
        clearTimeout(reloadTimer);
        reloadTimer = setTimeout(() => {
          void reloadAndContinue("src/booking.js changed");
        }, 1_500);
      },
    );
    stopSourceWatch = () => {
      clearTimeout(reloadTimer);
      sourceWatcher.close();
    };

    while (context.pages().some((openPage) => !openPage.isClosed())) {
      if (resumeRequest) {
        const { page: targetPage, current } = resumeRequest;
        stopWatching();
        activePage = targetPage;
        await targetPage.bringToFront().catch(() => {});
        log.info(
          `${current.label} is open; continuing the booking from this page.`,
        );
        flowRunning = true;
        await runFlowSafely(targetPage, prompts, credentials);
        flowRunning = false;
        resumeRequest = null;
        await watch();
        continue;
      }

      let answer;
      menuAbort = new AbortController();
      try {
        if (PANEL_MODE) {
          // The panel's Resume / Reload / Stop buttons replace the keyboard menu.
          sendToPanel({ type: "state", state: "idle" });
          const command = await nextPanelCommand(menuAbort.signal);
          answer = { resume: "b", reload: "r", stop: "q" }[command] || "";
          sendToPanel({ type: "state", state: "running" });
        } else {
          answer = await prompts.question(
            "\n[b] continue booking from this page  [r] reload code and continue  [f] fill labeled fields  [c] inspect flow/errors  [q] quit: ",
            { signal: menuAbort.signal },
          );
        }
      } catch (error) {
        if (error.name === "AbortError") {
          process.stdout.write("\n");
          continue;
        }
        if (prompts.closed) {
          break;
        }
        throw error;
      } finally {
        menuAbort = null;
      }
      const command = answer.trim().toLowerCase();

      if (command === "q") {
        break;
      }
      if (command === "r") {
        await reloadAndContinue("r pressed");
        continue;
      }
      if (command === "b") {
        // Prefer a tab that is on a booking page; otherwise the active tab.
        let target = currentPage();
        let targetInfo = await booking.detectPortalPage(target);
        for (const openPage of context.pages().slice().reverse()) {
          const info = await booking.detectPortalPage(openPage);
          if (booking.isAutoResumePage(info.key)) {
            target = openPage;
            targetInfo = info;
            break;
          }
        }
        resumeRequest = { page: target, current: targetInfo };
        continue;
      }
      if (command === "c") {
        const page = currentPage();
        const pageText = await readPageText(page);
        const current = await booking.detectPortalPage(page);
        const availability = getAvailabilityState(pageText);
        const issues = getPortalIssues(pageText);
        console.log(`Current page: ${current.label}.`);
        console.log(
          `Availability text check: ${availability}. Treat this as a hint and verify the live calendar manually.`,
        );
        if (issues.length === 0) {
          console.log(
            "No recognized booking error is visible in the page text.",
          );
        } else {
          for (const issue of issues) {
            console.warn(`Portal issue: ${issue.label}. ${issue.guidance}`);
          }
        }
        continue;
      }
      if (command === "f") {
        const profile = await loadProfile();
        if (!profile) {
          continue;
        }
        const confirm = (
          await prompts.question(
            "Fill matching, non-sensitive labeled fields from local profile.json? [y/N]: ",
          )
        )
          .trim()
          .toLowerCase();
        if (confirm === "y" || confirm === "yes") {
          const filled = await fillLabeledFields(currentPage(), profile);
          console.log(
            `Filled ${filled} field(s). Review every value before proceeding.`,
          );
        }
        continue;
      }
      console.log("Choose b, r, f, c, or q.");
    }
  } finally {
    if (!context.pages().some((openPage) => !openPage.isClosed())) {
      log.warn("The browser window was closed, so the helper is exiting.");
    }
    if (blockAssets) {
      log.info(`Lightweight asset blocker skipped ${assetRouter.blockedCount()} heavy resource request(s).`);
    }
    if (pooledBrowser && ACTIVE_USER) {
      await saveContextSession(context, SESSIONS_ROOT, ACTIVE_USER);
    }
    stopWatching();
    stopSourceWatch();
    stopJournal();
    prompts.close();
    await context.close().catch(() => {});
    if (pooledBrowser) {
      await pooledBrowser.close().catch(() => {});
    }
  }
}

main().catch((error) => {
  console.error(`Automation stopped: ${error.message}`);
  process.exitCode = 1;
});
