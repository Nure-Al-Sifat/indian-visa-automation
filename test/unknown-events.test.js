import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "patchright";
import {
  UnknownTracker,
  apiKey,
  contentKeyInPage,
  createRuleReader,
  findMatchingRule,
  identifyPage,
  popupsInPage,
  routeKey,
  validateRule,
} from "../src/unknown-events.js";

const PORTAL = "https://appointment.ivacbd.com";

test("routeKey knows the portal's addresses", () => {
  assert.equal(routeKey(`${PORTAL}/appointment/time-slot`), "time-slot");
  assert.equal(routeKey(`${PORTAL}/appointment/file-upload?x=1`), "webfile");
  assert.equal(routeKey(`${PORTAL}/verify-login-phone-otp`), "otp");
  assert.equal(routeKey(`${PORTAL}/something-new`), null);
});

test("identifyPage cross-checks address, content, last portal call and order", () => {
  // All agree.
  assert.equal(identifyPage({ detected: "time-slot", url: `${PORTAL}/appointment/time-slot`, content: "time-slot" }).confidence, "high");
  // The address changed but content still says what it is.
  assert.equal(identifyPage({ detected: "time-slot", url: `${PORTAL}/appointment/new-slots`, content: "time-slot" }).confidence, "high");
  // Address and content disagree: unclear, never acted on.
  const conflict = identifyPage({ detected: "webfile", url: `${PORTAL}/appointment/file-upload`, content: "time-slot" });
  assert.equal(conflict.confidence, "conflict");
  assert.match(conflict.note, /address says webfile but the page content says time-slot/);
  // The flow did not recognise it, but the address does.
  const guess = identifyPage({ detected: "unknown", url: `${PORTAL}/appointment/mission`, content: null });
  assert.deepEqual([guess.key, guess.confidence], ["mission", "low"]);
  // Nothing recognises it.
  assert.equal(identifyPage({ detected: "unknown", url: `${PORTAL}/x`, content: null }).confidence, "unknown");
  // An unusual order is noted.
  const odd = identifyPage({ detected: "payment", url: `${PORTAL}/appointment/continue-payment`, content: "payment", previous: "otp" });
  assert.equal(odd.confidence, "medium");
  assert.equal(apiKey([{ path: "/iams/api/v1/file/upload_file-v2" }, { path: "/iams/api/v1/slots/abc/reserve-booking-slot" }]), "time-slot");
});

test("content and popups are read from a real page", { timeout: 60_000 }, async () => {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent("<p>Select an appointment date</p><button>Continue Booking</button>");
    assert.equal(await page.evaluate(contentKeyInPage), "time-slot");
    await page.setContent(`
      <div role="dialog"><h2>Server maintenance</h2><p>Bookings pause for 5 minutes.</p><button>Got it</button></div>
      <div role="dialog"><h2>Important Notice</h2><button aria-label="Close">×</button></div>
      <div role="alert">Your session will expire soon</div>`);
    const found = await page.evaluate(popupsInPage);
    assert.equal(found.popups.length, 2);
    assert.deepEqual(found.popups[0].buttons, ["Got it"]);
    assert.deepEqual(found.messages, ["Your session will expire soon"]);

    // Only the unknown popup is reported (after it stays 3s), once.
    let now = 0;
    const tracker = new UnknownTracker({ now: () => now });
    const observe = () => tracker.check({ ready: true, identity: { confidence: "high", key: "time-slot" }, popups: found.popups, messages: [], path: "/appointment/time-slot" });
    assert.equal(observe().length, 0);
    now += 3_000;
    const events = observe();
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, "unknown-popup");
    assert.match(events[0].title, /Server maintenance/);
    now += 3_000;
    assert.equal(observe().length, 0, "reported once");
  } finally {
    await browser.close();
  }
});

test("an unrecognised page is reported after 10s; a known message is not", () => {
  let now = 0;
  const tracker = new UnknownTracker({ now: () => now });
  const look = () => tracker.check({
    ready: true,
    identity: { confidence: "unknown", key: "unknown", note: "no signal recognises this page", signals: {} },
    messages: ["All slots for this date are temporarily held by users completing payment."],
    path: "/appointment/new",
  });
  assert.equal(look().length, 0);
  now += 10_000;
  const events = look();
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "unknown-page");
  // While loading, nothing is reported.
  const quiet = new UnknownTracker({ now: () => 50_000 });
  assert.equal(quiet.check({ ready: false, identity: { confidence: "unknown" }, path: "/" }).length, 0);
});

test("taught rules: validated, payment/logout buttons refused, matched, re-read on change", async () => {
  assert.match(validateRule({ match: "Server maintenance", action: { type: "click", text: "Pay Now" } }).error, /may not press/);
  assert.match(validateRule({ match: "Ma", action: { type: "escape" } }).error, /4-200/);
  const ok = validateRule({ match: "Server maintenance", action: { type: "click", text: "Got it" }, label: "maintenance" });
  assert.equal(ok.rule.action.text, "Got it");

  const rules = [{ id: "a", enabled: true, ...ok.rule }, { id: "b", enabled: false, match: "session will expire", scope: "popup", action: { type: "escape" } }];
  const popups = [{ text: "Server maintenance Bookings pause", buttons: ["Got it"] }, { text: "Your session will expire soon", buttons: [] }];
  assert.equal(findMatchingRule(rules, { popups }).rule.id, "a");
  assert.equal(findMatchingRule(rules.slice(1), { popups }), null, "a disabled rule does nothing");

  const dir = await mkdtemp(path.join(os.tmpdir(), "rules-"));
  try {
    const file = path.join(dir, "custom-rules.json");
    const read = createRuleReader(file);
    assert.deepEqual(await read(), []);
    await writeFile(file, JSON.stringify({ rules }));
    assert.equal((await read()).length, 2);
    await writeFile(file, JSON.stringify({ rules: rules.slice(0, 1) }));
    await utimes(file, new Date(), new Date(Date.now() + 5_000));
    assert.equal((await read()).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
