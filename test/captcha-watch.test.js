import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "patchright";
import { startCaptchaWatch } from "../src/captcha-watch.js";

// Waits until fn() is true; returns the time taken.
async function until(fn, timeout = 5_000) {
  const started = Date.now();
  while (!fn()) {
    if (Date.now() - started > timeout) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return Date.now() - started;
}

test("CAPTCHA watch reports a check within about a second of it appearing and clearing", { timeout: 60_000 }, async () => {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent("<title>Sign in</title><form><input name='phone'></form>");
    const events = [];
    const stop = startCaptchaWatch({ getPage: () => page, send: (event) => events.push({ ...event, at: Date.now() }) });
    try {
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      assert.equal(events.length, 0, "nothing to report on a page without a CAPTCHA");

      // The Turnstile widget appears (token still empty).
      const shownAt = Date.now();
      await page.evaluate(() => {
        const box = document.createElement("div");
        box.className = "cf-turnstile";
        box.style.cssText = "width:300px;height:65px";
        box.innerHTML = "<input type='hidden' name='cf-turnstile-response' value=''>";
        document.body.appendChild(box);
      });
      await until(() => events.length === 1);
      assert.equal(events[0].waiting, true);
      assert.ok(events[0].at - shownAt <= 1_500, `reported after ${events[0].at - shownAt}ms`);

      // The check passes: the token is filled in.
      const passedAt = Date.now();
      await page.evaluate(() => { document.querySelector("[name=cf-turnstile-response]").value = "token"; });
      await until(() => events.length === 2);
      assert.equal(events[1].waiting, false);
      assert.ok(events[1].at - passedAt <= 1_500, `cleared after ${events[1].at - passedAt}ms`);

      // A whole-page Cloudflare check counts too.
      await page.setContent("<title>Just a moment...</title><div id='challenge-stage'></div>");
      await until(() => events.length === 3);
      assert.equal(events[2].waiting, true);
    } finally {
      stop();
    }

    // A widget that is already solved, or hidden, is not reported.
    const quiet = [];
    await page.setContent("<div class='cf-turnstile' style='width:300px;height:65px'><input type='hidden' name='cf-turnstile-response' value='ok'></div><div data-sitekey='x' style='display:none'></div>");
    const stopQuiet = startCaptchaWatch({ getPage: () => page, send: (event) => quiet.push(event) });
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    stopQuiet();
    assert.equal(quiet.length, 0);
  } finally {
    await browser.close();
  }
});
