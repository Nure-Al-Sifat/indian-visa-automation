// What an account's browser is doing right now, so a slow portal is never
// mistaken for a stuck booking.
//
// Under heavy load the portal takes very long to load a page, to move from
// one page to the next, to pass the CAPTCHA and to reload. None of that is
// "stuck": the page is still loading. Only a page that has fully loaded and
// then sits idle (or a blank page with no network activity for minutes) is.
//
// Situations:
//   loading        the page or the portal's server is still working
//   server-trouble an error / overloaded / blocked page (handled by resilience.js)
//   captcha        a CAPTCHA check is waiting
//   ready          loaded and idle; key/label say which portal page
//   stalled        blank for a long time with no network activity at all
//   closed         no open page
import { captchaStateInPage } from "./captcha-watch.js";
import { detectServerTrouble } from "./resilience.js";

export const PORTAL_HOST_PATTERN = /(^|\.)ivacbd\.com$/i;
export const STALLED_AFTER_MS = 2 * 60_000;

// Follows the portal's network traffic for one browser context.
export function createNetworkTracker(context, { hostPattern = PORTAL_HOST_PATTERN, now = () => Date.now() } = {}) {
  const inflight = new Map(); // request -> start time
  const recent = []; // last portal API calls: { method, path, status, at }
  let lastActivity = 0;
  const isPortal = (request) => {
    try {
      return hostPattern.test(new URL(request.url()).hostname);
    } catch {
      return false;
    }
  };
  const onRequest = (request) => {
    if (!isPortal(request)) return;
    inflight.set(request, now());
    lastActivity = now();
  };
  const onDone = (request) => {
    if (inflight.delete(request)) lastActivity = now();
  };
  const onResponse = (response) => {
    const request = response.request();
    if (!isPortal(request) || !["xhr", "fetch"].includes(request.resourceType())) return;
    let pathname = "";
    try {
      pathname = new URL(request.url()).pathname;
    } catch {}
    recent.push({ method: request.method(), path: pathname, status: response.status(), at: now() });
    if (recent.length > 15) recent.shift();
  };
  context.on("request", onRequest);
  context.on("requestfinished", onDone);
  context.on("requestfailed", onDone);
  context.on("response", onResponse);
  return {
    // Requests still open (ignoring ones open for over 2 minutes: long polls).
    pending() {
      const cutoff = now() - 2 * 60_000;
      let count = 0;
      for (const started of inflight.values()) if (started >= cutoff) count += 1;
      return count;
    },
    recentCalls() {
      return recent.slice();
    },
    idleFor() {
      return lastActivity ? now() - lastActivity : Number.POSITIVE_INFINITY;
    },
    stop() {
      context.off("request", onRequest);
      context.off("requestfinished", onDone);
      context.off("requestfailed", onDone);
      context.off("response", onResponse);
    },
  };
}

// Runs inside the page.
function domStateInPage() {
  const visible = (element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0";
  };
  const text = (document.body?.innerText || "").replace(/\s+/g, " ").trim();
  const spinner = [...document.querySelectorAll('[aria-busy="true"], .animate-spin, [class*="spinner" i], [class*="loader" i]')]
    .some((element) => visible(element) && element.getBoundingClientRect().width >= 12);
  return {
    readyState: document.readyState,
    textLength: text.length,
    loadingText: /loading your appointment status|loading\s*(?:\.\.\.|…)|please wait|processing your request|redirecting/i.test(text.slice(0, 3000)),
    spinner,
  };
}

// Seen in testing: while a navigation is waiting for the portal's answer, a
// page check itself waits until the new page arrives (which can be minutes
// under load). So every check has a time limit, and a check that runs out of
// time means the portal is still answering: "loading".
const CHECK_LIMIT_MS = 4_000;
const TIMED_OUT = Symbol("timed out");
function withinLimit(promise) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).catch(() => null),
    new Promise((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), CHECK_LIMIT_MS); }),
  ]).finally(() => clearTimeout(timer));
}
const WAITING_FOR_PORTAL = { state: "loading", label: "Waiting for the portal to answer" };

// detectPage(page) -> { key, label } (booking.detectPortalPage).
// blankSince: when this page was first seen blank (kept by the caller).
export async function readSituation(page, { network = null, detectPage, blankSince = null, now = Date.now() } = {}) {
  if (!page || page.isClosed()) return { state: "closed", label: "No open page" };
  const trouble = await withinLimit(detectServerTrouble(page));
  if (trouble === TIMED_OUT) return WAITING_FOR_PORTAL;
  if (trouble && trouble.scope === "page" && trouble.key !== "blank") {
    return { state: "server-trouble", label: trouble.label, detail: trouble.text || "" };
  }
  const dom = await withinLimit(page.evaluate(domStateInPage));
  if (dom === TIMED_OUT) return WAITING_FOR_PORTAL;
  if (!dom) return { state: "loading", label: "Page is changing" };
  const blank = (trouble && trouble.key === "blank") || dom.textLength < 20;
  if (blank) {
    // A blank page with network traffic is still loading, however long it
    // takes. Only a blank page with no traffic for minutes is stalled.
    const quietFor = network ? network.idleFor() : 0;
    const blankFor = blankSince ? now - blankSince : 0;
    if (blankFor >= STALLED_AFTER_MS && quietFor >= STALLED_AFTER_MS && (!network || network.pending() === 0)) {
      return { state: "stalled", label: "Blank page, no response from the portal", blank: true };
    }
    return { state: "loading", label: "Page is loading (blank so far)", blank: true };
  }
  if (dom.readyState !== "complete") return { state: "loading", label: "Page is loading" };
  if (dom.loadingText || dom.spinner) return { state: "loading", label: "Portal is still working (loading indicator)" };
  const captcha = await withinLimit(page.evaluate(captchaStateInPage));
  if (captcha === TIMED_OUT) return WAITING_FOR_PORTAL;
  if (captcha?.waiting) return { state: "captcha", label: "Cloudflare check on the page" };
  const info = await withinLimit(detectPage(page));
  if (info === TIMED_OUT) return WAITING_FOR_PORTAL;
  if (!info) return { state: "loading", label: "Page is changing" };
  return { state: "ready", key: info.key, label: info.label };
}

// Auto-resume rules: given the latest situation, decide whether the stopped
// booking should continue from the current page now.
//   decide(situation) -> { action: "none" | "wait" | "resume" | "limit", status }
// It acts only on a booking page that has finished loading and stayed idle
// (or a page stalled for minutes), never while loading or on payment. Each
// try waits longer; at most 5 tries (2 for sign-in) in 10 minutes.
// Not "login": signing in again uses one of the day's 3 OTPs, so that is
// left to the operator (the panel asks).
export const HEALABLE_PAGES = new Set(["dashboard", "otp", "booking-guide", "webfile", "mission", "waiting", "time-slot", "declaration"]);

export class AutoResume {
  constructor({ delays = [10_000, 20_000, 40_000, 60_000, 60_000], limit = 5, loginLimit = 2, windowMs = 10 * 60_000, now = () => Date.now() } = {}) {
    this.delays = delays;
    this.limit = limit;
    this.loginLimit = loginLimit;
    this.windowMs = windowMs;
    this.now = now;
    this.history = []; // { at, key } — kept across flow runs
    this.reset();
  }

  // Called when watching starts again after a flow run.
  reset() {
    this.readyKey = null;
    this.readySince = 0;
    this.limitReported = false;
  }

  decide(situation) {
    const now = this.now();
    const healable = situation && (situation.state === "stalled" ||
      (situation.state === "ready" && HEALABLE_PAGES.has(situation.key)));
    if (!healable) {
      this.readyKey = null;
      return { action: "none", status: null };
    }
    const key = situation.state === "stalled" ? "stalled" : situation.key;
    if (this.readyKey !== key) {
      this.readyKey = key;
      // The situation's own start time, but at most a few seconds back.
      this.readySince = Math.max(situation.since || 0, now - 3_000);
    }
    while (this.history.length && now - this.history[0].at > this.windowMs) this.history.shift();
    const loginTries = this.history.filter((entry) => entry.key === "login").length;
    if (this.history.length >= this.limit || (key === "login" && loginTries >= this.loginLimit)) {
      const first = !this.limitReported;
      this.limitReported = true;
      return { action: "limit", first, status: { limit: true, page: situation.label } };
    }
    const delay = this.delays[Math.min(this.history.length, this.delays.length - 1)];
    const left = delay - (now - this.readySince);
    if (left > 0) {
      return { action: "wait", status: { inMs: left, attempt: this.history.length + 1, of: this.limit, page: situation.label } };
    }
    this.history.push({ at: now, key });
    this.readyKey = null;
    return { action: "resume", attempt: this.history.length, delay, status: null };
  }
}
