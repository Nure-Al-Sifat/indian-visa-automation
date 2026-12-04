import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "patchright";
import { classifySignInFailure, detectPortalPage, runGuidedBookingFlow, selectCalendarDateAndContinue, setOtpProvider, waitForAuthenticationOutcome } from "../src/booking.js";
import { detectServerTrouble } from "../src/resilience.js";

// Stand-ins for what the live portal did on 3 Dec 2026.
const PORTAL = "https://appointment.ivacbd.com";

async function withPage(run) {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    await run(await browser.newPage());
  } finally {
    setOtpProvider(null);
    await browser.close();
  }
}

// A sign-in page whose API gives each of `answers` in turn.
async function openSignIn(page, answers) {
  const calls = [];
  await page.route(`${PORTAL}/**`, (route) => {
    const url = route.request().url();
    if (/auth\/sign_in/.test(url)) {
      const answer = answers[Math.min(calls.length, answers.length - 1)];
      calls.push(Date.now());
      return route.fulfill({ status: answer.status, contentType: "application/json", body: JSON.stringify({ message: answer.message }) });
    }
    const body = /verify-login-phone-otp/.test(url)
      ? '<h2>OTP Verification</h2><input id="otp-0" maxlength="1"><button>Verify OTP</button>'
      : `<title>Sign in</title><h1>Sign In</h1><label>Your Contact Number <input type="tel"></label><label>Password <input type="password"></label><button id="go">Sign In Now</button>
        <script>document.getElementById("go").onclick = async () => {
          const answer = await fetch("/iams/api/v1/auth/sign_in-v4", { method: "POST", body: "{}" });
          if (answer.ok) location.href = "/verify-login-phone-otp";
        };</script>`;
    return route.fulfill({ status: 200, contentType: "text/html", body });
  });
  await page.goto(`${PORTAL}/signin`);
  return calls;
}

function fakeOtpProvider(smsLinked) {
  return { smsLinked, code: null, requests: 0, peek() { return this.code; }, put(code) { this.code = code; }, take() { const { code } = this; this.code = null; return code; }, request() { this.requests += 1; } };
}

test("sign-in failures are told apart", () => {
  assert.deepEqual(classifySignInFailure("You can log in after 1 minute(s) and 3 second(s)", 429), { kind: "wait", waitMs: 63_000 });
  assert.deepEqual(classifySignInFailure("Sign in failed You can log in after 45 second(s)."), { kind: "wait", waitMs: 45_000 });
  assert.deepEqual(classifySignInFailure("Sign in failed You can log in after 2 minutes"), { kind: "wait", waitMs: 120_000 });
  assert.equal(classifySignInFailure("Invalid credentials Please try again", 401).kind, "credentials");
  assert.equal(classifySignInFailure("Too many OTP requests.", 429).kind, "limit");
  assert.equal(classifySignInFailure("Sign in failed Internal Server Error").kind, "server");
  assert.equal(classifySignInFailure("net::ERR_FAILED", 0).kind, "server");
  assert.equal(classifySignInFailure("OTP sent successfully!"), null);
});

test("Invalid credentials: one more try, then it stops", { timeout: 60_000 }, () => withPage(async (page) => {
  const calls = await openSignIn(page, [{ status: 401, message: "Invalid credentials" }]);
  const outcome = waitForAuthenticationOutcome(page);
  await page.click("#go");
  assert.equal(await outcome, "bad-credentials");
  assert.equal(calls.length, 2);
}));

test("'You can log in after…' waits that long and no longer", { timeout: 60_000 }, () => withPage(async (page) => {
  const calls = await openSignIn(page, [{ status: 429, message: "You can log in after 0 minute(s) and 6 second(s)" }, { status: 200, message: "ok" }]);
  const outcome = waitForAuthenticationOutcome(page);
  await page.click("#go");
  assert.equal(await outcome, "otp");
  const gap = calls[1] - calls[0];
  assert.ok(gap >= 6_000 && gap < 13_000, `waited ${gap}ms`);
}));

test("an OTP that came despite a sign-in error is used; Sign In is not pressed again", { timeout: 60_000 }, () => withPage(async (page) => {
  const calls = await openSignIn(page, [{ status: 500, message: "Internal Server Error" }]);
  const provider = fakeOtpProvider(true);
  setOtpProvider(provider);
  const outcome = waitForAuthenticationOutcome(page);
  await page.click("#go");
  setTimeout(() => provider.put("123456"), 3_000);
  assert.equal(await outcome, "otp");
  assert.match(page.url(), /verify-login-phone-otp/);
  assert.equal(provider.peek(), "123456", "kept for the OTP page");
  assert.equal(calls.length, 1);
}));

test("a phone without the SMS app: the panel asks, and 'no' lets Sign In be pressed again", { timeout: 90_000 }, () => withPage(async (page) => {
  const calls = await openSignIn(page, [{ status: 500, message: "Internal Server Error" }, { status: 200, message: "ok" }]);
  setOtpProvider(fakeOtpProvider(false));
  let answer;
  const asked = new Promise((resolve) => {
    answer = (text) => { resolve(text); return new Promise((done) => setTimeout(() => done("no"), 30_000)); };
  });
  const outcome = waitForAuthenticationOutcome(page, false, undefined, { prompts: { question: answer } });
  await page.click("#go");
  assert.match(await asked, /OTP SMS may still have come/);
  await page.waitForTimeout(27_000);
  assert.equal(calls.length, 1, "not pressed while the question is open");
  assert.equal(await outcome, "otp");
  assert.equal(calls.length, 2);
}));

test("the booking guide with opening hours and Next Step is not 'portal closed'", { timeout: 30_000 }, () => withPage(async (page) => {
  await page.setContent("<button>Logout</button><h1>To book your visa appointment</h1><p>Appointment booking shall remain open from 12:00 Noon to 05:00 PM</p><button>Next Step</button>");
  assert.equal(await detectServerTrouble(page), null);
  assert.equal((await detectPortalPage(page)).key, "booking-guide");
  await page.setContent("<h1>IMPORTANT NOTICE</h1><p>Appointment booking shall remain open from 12:00 Noon to 05:00 PM</p>");
  assert.equal((await detectServerTrouble(page)).key, "portal-closed");
}));

// A calendar whose dates come from a slow request; `opensAfter` month switches
// later the given month has an open day.
const calendar = (script) => `<h3 id="m">December 2026</h3>
  <button type="button" aria-label="Previous month">‹</button><button type="button" aria-label="Next month">›</button>
  <div id="days"><button type="button" disabled>6</button></div><button id="c" disabled>Continue Booking</button>
  <script>
    const seen = []; window.seen = seen; let month = 0;
    const open = () => { days.innerHTML = '<button type="button">6</button>'; days.firstChild.onclick = () => { c.disabled = false; }; };
    const close = () => { days.innerHTML = '<button type="button" disabled>6</button>'; };
    const go = (step) => { month += step; seen.push(month); m.textContent = month ? "January 2027" : "December 2026"; close(); if (window.afterMove) afterMove(); };
    document.querySelector('[aria-label="Next month"]').onclick = () => go(1);
    document.querySelector('[aria-label="Previous month"]').onclick = () => go(-1);
    c.onclick = async () => { await fetch("/iams/api/v1/slots/1/reserve_booking_slot", { method: "POST" }); window.reserved = (window.reserved || 0) + 1; history.pushState({}, "", "/appointment/continue-payment"); document.body.innerHTML = "<h1>Payment Details</h1>"; };
    ${script}
  </script>`;

async function openCalendar(page, script, reserveMs = 0) {
  let reservations = 0;
  await page.route(`${PORTAL}/**`, async (route) => {
    const url = route.request().url();
    if (/reserve_booking_slot/.test(url)) { reservations += 1; await new Promise((r) => setTimeout(r, reserveMs)); }
    if (/get-booking-config/.test(url)) await new Promise((r) => setTimeout(r, 8_000));
    return route.fulfill({ status: 200, contentType: /api/.test(url) ? "application/json" : "text/html", body: /api/.test(url) ? "{}" : calendar(script) });
  });
  // Follows the page's requests from before it opens, as the booking flow does.
  await selectCalendarDateAndContinue(page, { retryFor: 1 });
  await page.goto(`${PORTAL}/appointment/time-slot`);
  return () => reservations;
}

test("the calendar waits for its dates, and a slow reservation is clicked only once", { timeout: 90_000 }, () => withPage(async (page) => {
  const reservations = await openCalendar(page, 'fetch("/iams/api/v1/appointment/get-booking-config").then(open);', 20_000);
  assert.match(await selectCalendarDateAndContinue(page, { retryEvery: 1_000 }), /^6 December 2026$/);
  assert.equal(reservations(), 1);
}));

test("no open date: only this month and the next are tried, in turn, until one opens", { timeout: 90_000 }, () => withPage(async (page) => {
  await openCalendar(page, "window.afterMove = () => { document.documentElement.dataset.seen = seen; if (seen.length === 4) open(); };");
  assert.match(await selectCalendarDateAndContinue(page), /^6 December 2026$/);
  const seen = await page.evaluate(() => document.documentElement.dataset.seen);
  assert.deepEqual(seen, "1,0,1,0");
}));

test("a date that opens later is found without reloading the page", { timeout: 150_000 }, () => withPage(async (page) => {
  await openCalendar(page, `
    window.load = () => fetch("/iams/api/v1/appointment/get-booking-config").then(() => { window.asked = (window.asked || 0) + 1; if (asked > 1) open(); });
    addEventListener("popstate", () => { if (location.pathname === "/appointment/time-slot") load(); });
    load();`);
  await page.evaluate(() => { window.samePage = true; });
  assert.match(await selectCalendarDateAndContinue(page), /^6 /);
  assert.equal(await page.evaluate(() => window.samePage), true);
}));

test("the portal moving past the upload page stops the upload and continues from there", { timeout: 60_000 }, () => withPage(async (page) => {
  let uploads = 0;
  await page.route(`${PORTAL}/**`, async (route) => {
    const url = route.request().url();
    if (/upload_file/.test(url)) uploads += 1;
    if (/slot-status/.test(url)) await new Promise((r) => setTimeout(r, 5_000));
    if (/\/api\//.test(url)) return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    return route.fulfill({ status: 200, contentType: "text/html", body: `<button>Logout</button><h1>To book your visa appointment</h1><button id="n">Next Step</button><script>
      n.onclick = () => { history.pushState({}, "", "/appointment/file-upload");
        document.body.innerHTML = '<p>Upload Primary Applicant\\'s Webfile</p><div class="border-dashed"></div><input type="file">';
        document.querySelector("input").onchange = () => fetch("/iams/api/v1/file/upload_file-v2", { method: "POST" });
        fetch("/iams/api/v1/file/file_confirmation-and-slot-status").then(() => { history.pushState({}, "", "/appointment/confirm-payment"); document.body.innerHTML = "<h1>Payment Details</h1>"; }); };
    </script>` });
  });
  await page.goto(`${PORTAL}/appointment/notice`);
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { default: os } = await import("node:os");
  const { default: path } = await import("node:path");
  const folder = await mkdtemp(path.join(os.tmpdir(), "ivac-moved-"));
  try {
    await writeFile(path.join(folder, "01 PRIMARY.pdf"), "%PDF-1.4\n");
    await runGuidedBookingFlow(page, { question: async () => "" }, null, { autoUseDocFolder: true, autoConfirmApplicants: true, docFolder: folder, buttonTimeout: 500 });
    assert.equal(uploads, 0, "nothing was uploaded again");
    assert.match(page.url(), /confirm-payment/);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}));
