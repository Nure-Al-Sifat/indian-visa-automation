// Page identity cross-check, unknown pages / popups / messages, and rules
// the operator teaches from the panel.
//
// This module only observes and reports; the booking flow's own page
// detection (booking.detectPortalPage) is not changed.
import { readFile, stat } from "node:fs/promises";

// ---------------------------------------------------------------------------
// 1. Page identity from several independent signals
// ---------------------------------------------------------------------------

// The portal's routes (seen live).
const ROUTES = [
  [/^\/signin\b/, "login"],
  [/^\/verify-login-phone-otp\b/, "otp"],
  [/^\/appointment\/notice\b/, "booking-guide"],
  [/^\/to-book-visa-appointment\b/, "booking-guide"],
  [/^\/appointment\/file-upload\b/, "webfile"],
  [/^\/appointment\/mission\b/, "mission"],
  [/^\/appointment\/time-slot\b/, "time-slot"],
  [/^\/appointment\/waiting\b/, "waiting"],
  [/^\/appointment\/declaration\b/, "declaration"],
  [/^\/appointment\/(?:continue-payment|confirm-payment|payment)\b/, "payment"],
];

export function routeKey(url) {
  let pathname = "";
  try {
    pathname = new URL(url).pathname.toLowerCase();
  } catch {
    return null;
  }
  for (const [pattern, key] of ROUTES) if (pattern.test(pathname)) return key;
  return null;
}

// Runs inside the page: what the page's own content says it is, from text
// and controls only (no URL). Returns a key or null.
export function contentKeyInPage() {
  const visible = (element) => {
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const text = (document.body?.innerText || "").replace(/\s+/g, " ");
  const buttons = [...document.querySelectorAll('button, a, [role="button"]')].filter(visible).map((b) => (b.innerText || "").trim().toLowerCase());
  const has = (pattern) => buttons.some((label) => pattern.test(label));
  if (/time remaining/i.test(text) && (has(/continue payment|pay with/) || /pay with/i.test(text))) return "payment";
  if (has(/^continue booking$/) || /select an appointment date|pick up a date/i.test(text)) return "time-slot";
  if (has(/confirm mission/) || /select your ivac cent(?:er|re)/i.test(text)) return "mission";
  if (document.querySelector('input[type="file"]') && /total number of applicants|upload (?:primary|other) applicant/i.test(text)) return "webfile";
  if (has(/^next step$/) || /to book your visa appointment/i.test(text)) return "booking-guide";
  if (document.querySelectorAll('input[id^="otp-"]').length >= 4 || /verify otp/i.test(text) && has(/verify/)) return "otp";
  if ([...document.querySelectorAll('input[type="password"]')].some(visible) && has(/sign in/)) return "login";
  if (has(/take your appointment/)) return "dashboard";
  return null;
}

// The last portal API call says where the booking just was (a hint only).
const API_HINTS = [
  [/\/auth\/sign-in/i, "login"],
  [/\/otp\/verify/i, "otp"],
  [/\/appointment\/check-appointment/i, "booking-guide"],
  [/\/file\/(?:upload_file|over_view)/i, "webfile"],
  [/\/slots\/.*reserve-booking-slot/i, "time-slot"],
  [/\/payment\//i, "payment"],
];
export function apiKey(recentCalls = []) {
  for (let index = recentCalls.length - 1; index >= 0; index -= 1) {
    for (const [pattern, key] of API_HINTS) if (pattern.test(recentCalls[index].path)) return key;
  }
  return null;
}

// Pages that can follow each page (the portal's order).
const NEXT_PAGES = {
  dashboard: ["login", "booking-guide", "webfile", "mission", "time-slot", "payment"],
  login: ["otp", "dashboard", "booking-guide"],
  otp: ["dashboard", "booking-guide", "login"],
  "booking-guide": ["webfile", "mission", "time-slot", "dashboard"],
  webfile: ["mission", "booking-guide", "time-slot", "dashboard"],
  mission: ["time-slot", "waiting", "webfile", "dashboard"],
  waiting: ["time-slot", "mission"],
  "time-slot": ["payment", "declaration", "mission", "dashboard"],
  declaration: ["payment", "time-slot"],
};

// Combines the signals. detected: booking.detectPortalPage's key.
// Returns { key, confidence: "high"|"medium"|"low"|"conflict"|"unknown", signals, note }.
export function identifyPage({ detected = "unknown", url = "", content = null, api = null, previous = null } = {}) {
  const fromUrl = routeKey(url);
  const signals = { detected, url: fromUrl, content, api, previous };
  const known = (key) => key && key !== "unknown";
  const special = ["closed", "blocked", "portal-closed", "confirmed"];
  if (special.includes(detected)) return { key: detected, confidence: "high", signals, note: "" };
  const unexpected = known(previous) && known(detected) && NEXT_PAGES[previous] && previous !== detected && !NEXT_PAGES[previous].includes(detected);
  if (known(detected)) {
    if (known(fromUrl) && known(content) && fromUrl !== content) {
      return { key: detected, confidence: "conflict", signals, note: `the address says ${fromUrl} but the page content says ${content}` };
    }
    const agreeing = [fromUrl, content, api].filter((key) => key === detected).length;
    return {
      key: detected,
      confidence: agreeing >= 1 ? (unexpected ? "medium" : "high") : "medium",
      signals,
      note: unexpected ? `came after ${previous}, which is unusual` : "",
    };
  }
  // The flow's detection did not recognise it: what do the other signals say?
  if (known(fromUrl) && known(content) && fromUrl !== content) {
    return { key: "unknown", confidence: "conflict", signals, note: `the address says ${fromUrl} but the page content says ${content}` };
  }
  const guess = content || fromUrl;
  if (guess) return { key: guess, confidence: "low", signals, note: `probably ${guess} (${content ? "by its content" : "by its address"}); the page is not fully recognised` };
  return { key: "unknown", confidence: "unknown", signals, note: "no signal recognises this page" };
}

// ---------------------------------------------------------------------------
// 2. Popups and messages
// ---------------------------------------------------------------------------

// Popups and messages the booking already knows how to handle.
export const KNOWN_POPUP_PATTERN = /important notice|visa undertaking|fraudulent visa appointment|confirm to continue|confirm to proceed|please confirm your details|loading|do not refresh|terms and conditions|cookie/i;
export const KNOWN_MESSAGE_PATTERN = /otp sent|verification code has been sent|slot reserved|temporarily held|check back shortly|wait a little longer|before trying again|file already exists|uploaded successfully|upload(?:ed)? success|incident-id|we are fixing it|do not refresh|success|invalid|expired|too many|try again|session|logged out|please wait/i;

// Runs inside the page: visible popups and short messages.
export function popupsInPage() {
  const visible = (element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0";
  };
  const clean = (value, max) => String(value || "").replace(/\s+/g, " ").trim().slice(0, max);
  const popups = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], .modal, [class*="modal" i]')]
    .filter(visible)
    .map((element) => ({
      text: clean(element.innerText, 400),
      buttons: [...element.querySelectorAll('button, a, [role="button"]')].filter(visible).map((button) => clean(button.innerText || button.getAttribute("aria-label"), 60)).filter(Boolean).slice(0, 8),
    }))
    .filter((popup) => popup.text);
  const messages = [...document.querySelectorAll('[data-sonner-toast], [role="alert"], [role="status"], .toast')]
    .filter(visible)
    .map((element) => clean(element.innerText, 200))
    .filter(Boolean);
  return { popups, messages };
}

// ---------------------------------------------------------------------------
// 3. When to report: an unknown page that stays, an unknown popup, an unknown message
// ---------------------------------------------------------------------------

const PAGE_PERSIST_MS = 10_000;
const POPUP_PERSIST_MS = 3_000;

export class UnknownTracker {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.seen = new Map(); // signature -> first seen
    this.reported = new Set();
  }

  // observation: { identity, ready, popups, messages, path }
  // Returns the events to report now: [{ kind, signature, title, detail }].
  check({ identity, ready, popups = [], messages = [], path = "" }) {
    const now = this.now();
    const live = new Set();
    const events = [];
    const consider = (signature, persistMs, event) => {
      live.add(signature);
      if (!this.seen.has(signature)) this.seen.set(signature, now);
      if (this.reported.has(signature) || now - this.seen.get(signature) < persistMs) return;
      this.reported.add(signature);
      events.push({ signature, ...event });
    };
    if (ready && identity && (identity.confidence === "unknown" || identity.confidence === "conflict" || identity.confidence === "low")) {
      const kind = identity.confidence === "conflict" ? "page-conflict" : "unknown-page";
      consider(`${kind}|${path}|${identity.signals?.content || ""}`, PAGE_PERSIST_MS, {
        kind,
        title: identity.confidence === "conflict" ? `Page identity unclear on ${path || "/"}` : `Unrecognised page on ${path || "/"}`,
        detail: identity.note,
      });
    }
    for (const popup of popups) {
      if (KNOWN_POPUP_PATTERN.test(popup.text)) continue;
      consider(`popup|${popup.text.slice(0, 120)}`, POPUP_PERSIST_MS, {
        kind: "unknown-popup",
        title: `Unknown popup: "${popup.text.slice(0, 80)}"`,
        detail: popup.buttons.length ? `buttons: ${popup.buttons.join(", ")}` : "no buttons",
      });
    }
    for (const text of messages) {
      if (KNOWN_MESSAGE_PATTERN.test(text)) continue;
      consider(`message|${text.slice(0, 120)}`, 0, {
        kind: "unknown-message",
        title: `Unknown portal message: "${text.slice(0, 80)}"`,
        detail: "",
      });
    }
    // Forget what is gone, so it is reported again if it comes back later.
    for (const signature of [...this.seen.keys()]) {
      if (!live.has(signature)) {
        this.seen.delete(signature);
        this.reported.delete(signature);
      }
    }
    return events;
  }
}

// ---------------------------------------------------------------------------
// 4. Rules taught from the panel
// ---------------------------------------------------------------------------
// A rule: { id, enabled, match, scope: "popup" | "page", action: { type, text? },
//           label, createdAt }. Actions: "click" (a visible button with this
// exact text), "escape" (press Escape), "ignore" (do nothing, stop reporting).

// Never pressed by a taught rule, whatever the operator types.
export const BLOCKED_BUTTON_PATTERN = /\bpay\b|payment|dgepay|bkash|nagad|rocket|card|checkout|pay now|logout|log out|delete|remove/i;

export function validateRule(input = {}) {
  const match = String(input.match || "").replace(/\s+/g, " ").trim();
  if (match.length < 4 || match.length > 200) return { error: "The text to match must be 4-200 characters." };
  const scope = input.scope === "page" ? "page" : "popup";
  const type = ["click", "escape", "ignore"].includes(input.action?.type) ? input.action.type : null;
  if (!type) return { error: "Choose what to do: click a button, press Escape, or ignore." };
  const text = String(input.action?.text || "").trim();
  if (type === "click") {
    if (!text || text.length > 60) return { error: "Give the exact text of the button to click (1-60 characters)." };
    if (BLOCKED_BUTTON_PATTERN.test(text)) return { error: `A taught rule may not press "${text}" (payment, logout and delete buttons stay manual).` };
  }
  return {
    rule: {
      match,
      scope,
      action: type === "click" ? { type, text } : { type },
      label: String(input.label || "").trim().slice(0, 60),
      enabled: input.enabled !== false,
    },
  };
}

// Finds the first enabled rule whose text appears in a visible popup (or, for
// page rules, in the page text). Returns { rule, popup } or null.
export function findMatchingRule(rules, { popups = [], pageText = "" } = {}) {
  for (const rule of rules) {
    if (!rule || rule.enabled === false) continue;
    const wanted = rule.match.toLowerCase();
    if (rule.scope === "page") {
      if (pageText.toLowerCase().includes(wanted)) return { rule, popup: null };
      continue;
    }
    const popup = popups.find((candidate) => candidate.text.toLowerCase().includes(wanted));
    if (popup) return { rule, popup };
  }
  return null;
}

// Reads the rules file again only when it changed.
export function createRuleReader(file) {
  let cache = [];
  let mtime = 0;
  return async () => {
    try {
      const info = await stat(file);
      if (info.mtimeMs !== mtime) {
        mtime = info.mtimeMs;
        const json = JSON.parse(await readFile(file, "utf8"));
        cache = Array.isArray(json.rules) ? json.rules : [];
      }
    } catch {
      cache = [];
      mtime = 0;
    }
    return cache;
  };
}
