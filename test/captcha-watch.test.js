import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "patchright";
import { startCaptchaWatch } from "../src/captcha-watch.js";

// Waits until fn() is true; returns the time taken.
async function until(fn, timeout = 15_000) {
  const started = Date.now();
  while (!fn()) {
    if (Date.now() - started > timeout) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return Date.now() - started;
}

// A portal page with a Cloudflare Turnstile frame served locally. The frame
// shows "Verifying..." first; after verifyMs it either passes by itself
// (token filled) or shows the "Verify you are human" checkbox.
async function openChallenge(browser, { verifyMs, outcome }) {
  const page = await browser.newPage();
  await page.route("https://challenges.cloudflare.com/**", (route) => route.fulfill({
    status: 200,
    contentType: "text/html",
    body: `<body><span id="s">Verifying...</span><script>
      setTimeout(() => {
        ${outcome === "checkbox"
          ? `document.body.innerHTML = '<label><input type="checkbox"> Verify you are human</label>';`
          : `document.body.innerHTML = '<span>Success!</span>'; parent.postMessage("solved", "*");`}
      }, ${verifyMs});
    </script></body>`,
  }));
  await page.route("https://appointment.ivacbd.com/**", (route) => route.fulfill({
    status: 200,
    contentType: "text/html",
    body: `<title>Sign in</title><p>Sign in to continue</p>
      <div class="cf-turnstile" style="width:300px;height:65px">
        <iframe src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/test" style="width:300px;height:65px;border:0"></iframe>
        <input type="hidden" name="cf-turnstile-response" value="">
      </div>
      <script>addEventListener("message", (e) => { if (e.data === "solved") document.querySelector("[name=cf-turnstile-response]").value = "token"; });</script>`,
  }));
  await page.goto("https://appointment.ivacbd.com/signin");
  return page;
}

test("Done is not shown while Cloudflare is verifying; shown at once when it asks for the click", { timeout: 60_000 }, async () => {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await openChallenge(browser, { verifyMs: 4_000, outcome: "checkbox" });
    const events = [];
    const startedAt = Date.now();
    const stop = startCaptchaWatch({ getPage: () => page, send: (event) => events.push({ ...event, at: Date.now() }) });
    try {
      await new Promise((resolve) => setTimeout(resolve, 3_500));
      assert.deepEqual(events.map((event) => event.waiting), [false], "only the first state (no click needed) while it shows Verifying...");
      events.shift();
      await until(() => events.length === 1);
      assert.equal(events[0].waiting, true);
      const after = events[0].at - startedAt;
      assert.ok(after >= 4_000 && after <= 6_000, `Done shown ${after}ms after the page opened (checkbox at ~4000ms)`);
      // The operator passes it: the token is filled in.
      await page.evaluate(() => { document.querySelector("[name=cf-turnstile-response]").value = "token"; });
      await until(() => events.length === 2);
      assert.equal(events[1].waiting, false);
    } finally {
      stop();
    }
  } finally {
    await browser.close();
  }
});

test("a check that passes by itself never shows Done", { timeout: 60_000 }, async () => {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await openChallenge(browser, { verifyMs: 3_000, outcome: "pass" });
    const events = [];
    const stop = startCaptchaWatch({ getPage: () => page, send: (event) => events.push(event) });
    await new Promise((resolve) => setTimeout(resolve, 6_000));
    stop();
    assert.equal(await page.evaluate(() => document.querySelector("[name=cf-turnstile-response]").value), "token");
    assert.deepEqual(events.map((event) => event.waiting), [false], "never asked for a click");
  } finally {
    await browser.close();
  }
});

test("without a readable challenge frame, Done comes after 8 seconds; hidden or solved widgets never", { timeout: 60_000 }, async () => {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent("<title>Sign in</title><div class='cf-turnstile' style='width:300px;height:65px'><input type='hidden' name='cf-turnstile-response' value=''></div>");
    const events = [];
    const started = Date.now();
    const stop = startCaptchaWatch({ getPage: () => page, send: (event) => events.push({ ...event, at: Date.now() }) });
    await until(() => events.length === 2);
    stop();
    assert.deepEqual(events.map((event) => event.waiting), [false, true]);
    const after = events[1].at - started;
    assert.ok(after >= 7_500 && after <= 10_500, `shown after ${after}ms`);

    const quiet = [];
    await page.setContent("<div class='cf-turnstile' style='width:300px;height:65px'><input type='hidden' name='cf-turnstile-response' value='ok'></div><div data-sitekey='x' style='display:none'></div>");
    const stopQuiet = startCaptchaWatch({ getPage: () => page, send: (event) => quiet.push(event) });
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    stopQuiet();
    assert.deepEqual(quiet.map((event) => event.waiting), [false]);
  } finally {
    await browser.close();
  }
});
