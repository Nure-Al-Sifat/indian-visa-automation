// Shared Browser Pool, lightweight asset blocking, and per-account session storage.
// Runs multiple isolated BrowserContexts inside shared Chrome server processes
// to reduce RAM and disk overhead dramatically while keeping every account's
// cookies, localStorage, and navigation state 100% isolated.
import { existsSync, readdirSync } from "node:fs";
import { access, mkdir, readFile, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { chromium } from "patchright";
import { safeAccountName } from "./accounts.js";

const BLOCKED_RESOURCE_TYPES = new Set(["image", "media", "font"]);
const TRACKER_URL_PATTERN = /google-analytics\.com|googletagmanager\.com|doubleclick\.net|clarity\.ms|hotjar\.com|cloudflareinsights\.com|facebook\.net\/.*fbevents/i;
const PROTECTED_ASSET_PATTERN = /challenges\.cloudflare\.com|turnstile|captcha|sslcommerz|bka\.sh|bkash|nagad|amarpay|checkout|payment-?gateway/i;

const IS_CONTAINER = existsSync("/.dockerenv") || Boolean(process.env.DOCKER_CONTAINER || process.env.KUBERNETES_SERVICE_HOST);
const IS_ROOT_LINUX = process.platform === "linux" && typeof process.getuid === "function" && process.getuid() === 0;

export function resolveChromeChannel() {
  if (process.env.IVAC_CHROME_CHANNEL !== undefined) {
    return process.env.IVAC_CHROME_CHANNEL || undefined;
  }
  if (process.platform === "linux" && !existsSync("/opt/google/chrome/chrome")) {
    return undefined;
  }
  return "chrome";
}

export const LIGHTWEIGHT_CHROME_ARGS = [
  "--disable-quic",
  "--disable-extensions",
  "--disable-background-networking",
  "--disable-sync",
  "--disable-default-apps",
  "--disable-translate",
  "--mute-audio",
  ...(IS_CONTAINER || IS_ROOT_LINUX
    ? [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--use-gl=angle",
        "--use-angle=swiftshader",
        "--enable-webgl",
        "--ignore-gpu-blocklist",
      ]
    : []),
];

export function discoverExtensionsSync(extensionsRoot) {
  if (!extensionsRoot) return [];
  const root = path.resolve(extensionsRoot);
  if (!existsSync(root)) return [];

  if (existsSync(path.join(root, "manifest.json"))) {
    return [{ name: path.basename(root), path: root }];
  }

  let entries = [];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }

  const found = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const extDir = path.join(root, entry.name);
    if (existsSync(path.join(extDir, "manifest.json"))) {
      found.push({ name: entry.name, path: extDir });
    }
  }
  found.sort((a, b) => a.name.localeCompare(b.name));
  return found;
}

export async function discoverExtensions(extensionsRoot) {
  return discoverExtensionsSync(extensionsRoot);
}

export function buildChromeArgs({ allowExtensions = false, extensionPaths = [] } = {}) {
  const validPaths = (extensionPaths || []).map((p) => String(p || "").trim()).filter(Boolean);
  const enableExt = Boolean(allowExtensions || validPaths.length > 0);
  const baseArgs = enableExt
    ? LIGHTWEIGHT_CHROME_ARGS.filter((arg) => arg !== "--disable-extensions")
    : [...LIGHTWEIGHT_CHROME_ARGS];

  if (!enableExt || validPaths.length === 0) {
    return baseArgs;
  }

  const joined = validPaths.join(",");
  return [
    ...baseArgs,
    "--disable-features=DisableLoadExtensionCommandLineSwitch",
    `--disable-extensions-except=${joined}`,
    `--load-extension=${joined}`,
  ];
}

export function shouldBlockRequest(resourceType, url) {
  if (!url) return false;
  if (TRACKER_URL_PATTERN.test(url)) return true;
  if (PROTECTED_ASSET_PATTERN.test(url)) return false;
  if (BLOCKED_RESOURCE_TYPES.has(resourceType)) return true;
  return false;
}

// Installs lightweight request filtering on a BrowserContext so heavy images,
// fonts, media, and third-party trackers do not consume RAM or bandwidth,
// while preserving all HTML, JS, CSS, API calls, Turnstile, and payment pages.
export async function installLightweightRouting(context, { blockAssets = true } = {}) {
  if (!blockAssets) return { blockedCount: () => 0 };
  let blocked = 0;
  await context.route("**/*", (route) => {
    const request = route.request();
    if (shouldBlockRequest(request.resourceType(), request.url())) {
      blocked += 1;
      return route.abort("blockedbyclient").catch(() => {});
    }
    return route.continue().catch(() => {});
  });
  return { blockedCount: () => blocked };
}

export function sessionFilePath(sessionsRoot, accountName) {
  return path.join(sessionsRoot, `${safeAccountName(accountName)}.json`);
}

export async function loadExistingSessionPath(sessionsRoot, accountName) {
  const filePath = sessionFilePath(sessionsRoot, accountName);
  try {
    await access(filePath);
    return filePath;
  } catch {
    return undefined;
  }
}

export async function saveContextSession(context, sessionsRoot, accountName) {
  if (!accountName) return false;
  try {
    await mkdir(sessionsRoot, { recursive: true });
    await context.storageState({ path: sessionFilePath(sessionsRoot, accountName) });
    return true;
  } catch {
    return false;
  }
}

export function fingerprintFilePath(sessionsRoot, accountName) {
  return path.join(sessionsRoot, `${safeAccountName(accountName)}.fingerprint.json`);
}

export async function calculateAccountFingerprint(accountName, credentials = {}, docFolder = "") {
  const hash = createHash("sha256");
  hash.update(`account:${safeAccountName(accountName)}\n`);
  hash.update(`contact:${credentials?.contactNumber || ""}\n`);
  hash.update(`password:${credentials?.password || ""}\n`);

  if (docFolder) {
    try {
      const entries = await readdir(docFolder, { withFileTypes: true });
      const pdfs = entries
        .filter((entry) => entry.isFile() && /\.pdf$/i.test(entry.name))
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

      for (const pdfName of pdfs) {
        const fullPath = path.join(docFolder, pdfName);
        const fileStat = await stat(fullPath).catch(() => null);
        if (fileStat) {
          hash.update(`pdf:${pdfName}:${fileStat.size}:${fileStat.mtimeMs}\n`);
        }
      }
    } catch {}
  }

  return hash.digest("hex");
}

export async function cleanAccountSession(accountName, {
  sessionsRoot = "",
  userDataRoot = "",
  projectRoot = "",
} = {}) {
  const safeName = safeAccountName(accountName);
  const removed = [];

  // 1. StorageState session file and fingerprint
  if (sessionsRoot) {
    const sFile = sessionFilePath(sessionsRoot, safeName);
    try {
      await unlink(sFile);
      removed.push(sFile);
    } catch {}

    const fpFile = fingerprintFilePath(sessionsRoot, safeName);
    try {
      await unlink(fpFile);
      removed.push(fpFile);
    } catch {}
  }

  // 2. Booking preferences and payment link logs
  if (projectRoot) {
    const prefFiles = [
      path.join(projectRoot, `booking-preferences.${safeName}.json`),
      path.join(projectRoot, "logs", safeName, "payment-link.txt"),
    ];
    for (const f of prefFiles) {
      try {
        await unlink(f);
        removed.push(f);
      } catch {}
    }
  }

  // 3. Persistent Chromium profile (if standalone)
  if (userDataRoot) {
    const userDir = path.join(userDataRoot, safeName);
    try {
      await rm(userDir, { recursive: true, force: true });
      removed.push(userDir);
    } catch {}
  }

  return {
    cleaned: removed.length > 0,
    filesRemoved: removed,
  };
}

export async function reconcileAccountSession(
  accountName,
  credentials = {},
  docFolder = "",
  {
    sessionsRoot = "",
    userDataRoot = "",
    projectRoot = "",
  } = {},
) {
  const safeName = safeAccountName(accountName);
  const fingerprint = await calculateAccountFingerprint(safeName, credentials, docFolder);

  // Check if session file or user-data profile exists
  let hasExistingSession = false;
  if (sessionsRoot) {
    const sFile = sessionFilePath(sessionsRoot, safeName);
    hasExistingSession = await access(sFile).then(() => true).catch(() => false);
  }
  if (!hasExistingSession && userDataRoot) {
    const uDir = path.join(userDataRoot, safeName);
    hasExistingSession = await access(uDir).then(() => true).catch(() => false);
  }

  // If no session exists at all, there is nothing to clean
  if (!hasExistingSession) {
    return {
      neededClean: false,
      cleaned: false,
      fingerprint,
      reason: "no_existing_session",
    };
  }

  // Read saved fingerprint
  let savedFingerprint = "";
  if (sessionsRoot) {
    const fpFile = fingerprintFilePath(sessionsRoot, safeName);
    try {
      const data = JSON.parse(await readFile(fpFile, "utf8"));
      savedFingerprint = typeof data === "string" ? data : (data?.fingerprint || "");
    } catch {
      savedFingerprint = "";
    }
  }

  // If fingerprints match, credentials and documents are identical; safely reuse session!
  if (savedFingerprint && savedFingerprint === fingerprint) {
    return {
      neededClean: false,
      cleaned: false,
      fingerprint,
      matched: true,
      reason: "fingerprint_matched",
    };
  }

  // Fingerprint mismatch or missing: documents or credentials changed!
  const cleanResult = await cleanAccountSession(safeName, {
    sessionsRoot,
    userDataRoot,
    projectRoot,
  });

  return {
    neededClean: true,
    cleaned: cleanResult.cleaned,
    filesRemoved: cleanResult.filesRemoved,
    fingerprint,
    matched: false,
    reason: savedFingerprint ? "fingerprint_changed" : "fingerprint_unrecorded",
  };
}

export async function saveAccountFingerprint(sessionsRoot, accountName, fingerprint) {
  if (!sessionsRoot || !accountName || !fingerprint) return false;
  try {
    await mkdir(sessionsRoot, { recursive: true });
    const fpFile = fingerprintFilePath(sessionsRoot, accountName);
    await writeFile(
      fpFile,
      JSON.stringify(
        {
          account: safeAccountName(accountName),
          fingerprint,
          updatedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
      "utf8",
    );
    return true;
  } catch {
    return false;
  }
}

// Manages a pool of shared Chrome browser servers. Each pooled Chrome hosts up
// to `maxContextsPerBrowser` isolated accounts before a new Chrome is spawned.
export class BrowserPool {
  constructor({
    maxContextsPerBrowser = 10,
    idleCloseMs = 15_000,
    headless = false,
    launcher = null,
    onChange = null,
  } = {}) {
    this.maxContextsPerBrowser = Math.max(1, Number(maxContextsPerBrowser) || 10);
    this.idleCloseMs = Math.max(0, Number(idleCloseMs) || 0);
    const hasNoDisplay = process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
    this.headless = Boolean(headless || hasNoDisplay);
    this.launcher = launcher;
    this.onChange = onChange;
    this.slots = []; // { id, server, wsEndpoint, accounts: Set<string>, idleTimer, closing }
    this.nextId = 1;
    this.pendingLaunch = null;
  }

  configure({ maxContextsPerBrowser, headless } = {}) {
    if (maxContextsPerBrowser !== undefined) {
      this.maxContextsPerBrowser = Math.max(1, Math.min(25, Number(maxContextsPerBrowser) || 10));
    }
    if (headless !== undefined) {
      const hasNoDisplay = process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
      this.headless = Boolean(headless || hasNoDisplay);
    }
    this._notify();
  }

  _notify() {
    try {
      this.onChange?.(this.stats());
    } catch {}
  }

  async _launchServer() {
    if (this.launcher) return this.launcher({ headless: this.headless });
    const channel = resolveChromeChannel();
    return chromium.launchServer({
      ...(channel ? { channel } : {}),
      headless: this.headless,
      args: [
        ...LIGHTWEIGHT_CHROME_ARGS,
        ...(this.headless ? ["--window-size=1280,800"] : []),
      ],
    });
  }

  async acquire(accountName) {
    // Reuse existing assignment if account already mapped
    for (const slot of this.slots) {
      if (!slot.closing && slot.accounts.has(accountName)) {
        if (slot.idleTimer) {
          clearTimeout(slot.idleTimer);
          slot.idleTimer = null;
        }
        return { wsEndpoint: slot.wsEndpoint, browserId: slot.id };
      }
    }

    // Find an active slot with room
    let target = this.slots.find(
      (slot) => !slot.closing && slot.accounts.size < this.maxContextsPerBrowser,
    );

    if (!target) {
      // Serialize concurrent browser launches so two accounts starting at the
      // exact same millisecond share the newly launched browser instead of
      // accidentally spawning two browsers.
      if (this.pendingLaunch) {
        await this.pendingLaunch;
        return this.acquire(accountName);
      }
      let resolveLaunch;
      this.pendingLaunch = new Promise((resolve) => { resolveLaunch = resolve; });
      try {
        const server = await this._launchServer();
        const id = this.nextId++;
        target = {
          id,
          server,
          wsEndpoint: server.wsEndpoint(),
          accounts: new Set(),
          idleTimer: null,
          closing: false,
        };
        if (typeof server.on === "function") {
          server.on("close", () => {
            this.slots = this.slots.filter((s) => s !== target);
            this._notify();
          });
        }
        this.slots.push(target);
      } finally {
        this.pendingLaunch = null;
        resolveLaunch();
      }
    }

    if (target.idleTimer) {
      clearTimeout(target.idleTimer);
      target.idleTimer = null;
    }
    target.accounts.add(accountName);
    this._notify();
    return { wsEndpoint: target.wsEndpoint, browserId: target.id };
  }

  release(accountName) {
    let released = false;
    for (const slot of this.slots) {
      if (slot.accounts.delete(accountName)) {
        released = true;
        if (slot.accounts.size === 0 && !slot.closing) {
          if (this.idleCloseMs === 0) {
            void this._closeSlot(slot);
          } else {
            slot.idleTimer = setTimeout(() => {
              slot.idleTimer = null;
              if (slot.accounts.size === 0) void this._closeSlot(slot);
            }, this.idleCloseMs);
          }
        }
      }
    }
    if (released) this._notify();
    return released;
  }

  async _closeSlot(slot) {
    if (slot.closing) return;
    slot.closing = true;
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
    this.slots = this.slots.filter((s) => s !== slot);
    try {
      await slot.server.close();
    } catch {}
    this._notify();
  }

  async closeAll() {
    const current = [...this.slots];
    await Promise.all(current.map((slot) => this._closeSlot(slot)));
  }

  stats() {
    const activeSlots = this.slots.filter((s) => !s.closing);
    const activeContexts = activeSlots.reduce((sum, s) => sum + s.accounts.size, 0);
    return {
      browsers: activeSlots.length,
      activeContexts,
      maxContextsPerBrowser: this.maxContextsPerBrowser,
      capacity: activeSlots.length * this.maxContextsPerBrowser,
    };
  }
}
