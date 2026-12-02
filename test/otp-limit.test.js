import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "patchright";
import { waitForAuthenticationOutcome } from "../src/booking.js";

// A stand-in for the portal's sign-in page whose sign-in API answers like the
// live portal did for an exhausted number (2 Dec 2026).
async function signInPage(browser, { toast }) {
  const page = await browser.newPage();
  const calls = [];
  await page.route("https://appointment.ivacbd.com/**", async (route) => {
    const url = route.request().url();
    if (/auth\/sign-in/.test(url)) {
      calls.push(Date.now());
      return route.fulfill({ status: 429, contentType: "application/json", body: JSON.stringify({ message: "Too many OTP requests. Please try again after the current time window." }) });
    }
    return route.fulfill({
      status: 200,
      contentType: "text/html",
      body: `<title>Sign in</title><h1>Sign In</h1>
        <label for="p">Your Contact Number</label><input id="p" type="tel">
        <label for="w">Password</label><input id="w" type="password">
        <button id="go">Sign In Now</button>
        <section aria-label="Notifications"><ol id="t"></ol></section>
        <script>
          document.getElementById("go").addEventListener("click", async () => {
            const answer = await fetch("/iams/api/v1/auth/sign-in_v2", { method: "POST", body: "{}" });
            ${toast ? `if (answer.status === 429) document.getElementById("t").innerHTML = '<li data-sonner-toast>Sign in failed Too many OTP requests. Please try again after the current time window.</li>';` : ""}
          });
        </script>`,
    });
  });
  await page.goto("https://appointment.ivacbd.com/signin");
  return { page, calls };
}

for (const toast of [true, false]) {
  test(`"Too many OTP requests" stops sign-in at once (${toast ? "message on the page" : "only the API answer"})`, { timeout: 60_000 }, async () => {
    const browser = await chromium.launch({ channel: "chrome", headless: true });
    try {
      const { page, calls } = await signInPage(browser, { toast });
      // The flow's first Sign In click, then the wait that used to retry.
      const watching = waitForAuthenticationOutcome(page);
      await page.click("#go");
      const started = Date.now();
      const outcome = await watching;
      assert.equal(outcome, "otp-limit");
      assert.ok(Date.now() - started < 10_000, "stops within seconds");
      await page.waitForTimeout(2_000);
      assert.equal(calls.length, 1, "Sign In was not pressed again (no new OTP requested)");
    } finally {
      await browser.close();
    }
  });
}
