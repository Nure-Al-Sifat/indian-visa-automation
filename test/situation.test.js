import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chromium } from "patchright";
import { AutoResume, STALLED_AFTER_MS, createNetworkTracker, readSituation } from "../src/situation.js";

const detectPage = async (page) => {
  const title = await page.title();
  return /dashboard/i.test(title) ? { key: "dashboard", label: "Dashboard (Take Your Appointment)" } : { key: "unknown", label: "Unrecognized page" };
};

test("readSituation tells a slow or loading portal apart from a page that is ready", { timeout: 90_000 }, async () => {
  // A local "portal" whose /slow page takes 6 seconds to answer.
  const server = http.createServer((req, res) => {
    const send = () => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<title>Dashboard</title><main>Take Your Appointment. Welcome to the IVAC portal, plenty of text here.</main>");
    };
    if (req.url === "/slow") setTimeout(send, 6_000);
    else send();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const context = await browser.newContext();
    const network = createNetworkTracker(context, { hostPattern: /^127\.0\.0\.1$/ });
    const page = await context.newPage();

    // A navigation that takes long: blank page, request open -> loading, never "stuck".
    const going = page.goto(`${base}/slow`).catch(() => {});
    await page.waitForTimeout(1_500);
    const during = await readSituation(page, { network, detectPage, blankSince: Date.now() - 10 * 60_000 });
    assert.equal(during.state, "loading", JSON.stringify(during));
    assert.equal(network.pending(), 1);
    await going;
    const after = await readSituation(page, { network, detectPage });
    assert.deepEqual([after.state, after.key], ["ready", "dashboard"]);

    // Loading indicators on a loaded page still count as loading.
    await page.setContent("<title>Notice</title><p>Loading your appointment status…</p><p>" + "x".repeat(80) + "</p>");
    assert.equal((await readSituation(page, { network, detectPage })).state, "loading");
    await page.setContent("<title>Notice</title><p>" + "x".repeat(80) + "</p><button><span class='animate-spin' style='display:inline-block;width:16px;height:16px'></span>Confirm</button>");
    assert.equal((await readSituation(page, { network, detectPage })).state, "loading");

    // A CAPTCHA waiting, and an overloaded-server page.
    await page.setContent("<title>Sign in</title><p>" + "x".repeat(80) + "</p><div class='cf-turnstile' style='width:300px;height:65px'><input type='hidden' name='cf-turnstile-response' value=''></div>");
    assert.equal((await readSituation(page, { network, detectPage })).state, "captcha");
    await page.setContent("<title>502 Bad Gateway</title><h1>502 Bad Gateway</h1>");
    assert.equal((await readSituation(page, { network, detectPage })).state, "server-trouble");

    // Blank: loading while recent; stalled only after minutes with no traffic.
    await page.setContent("<title></title>");
    const quiet = { idleFor: () => STALLED_AFTER_MS + 1, pending: () => 0 };
    assert.equal((await readSituation(page, { network: quiet, detectPage, blankSince: Date.now() - 5_000 })).state, "loading");
    assert.equal((await readSituation(page, { network: quiet, detectPage, blankSince: Date.now() - STALLED_AFTER_MS - 1 })).state, "stalled");
    const busy = { idleFor: () => 500, pending: () => 2 };
    assert.equal((await readSituation(page, { network: busy, detectPage, blankSince: Date.now() - STALLED_AFTER_MS - 1 })).state, "loading", "a slow reload with traffic is not stalled");
    network.stop();
  } finally {
    await browser.close();
    server.close();
  }
});

// A controllable clock for the auto-resume rules.
function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

test("auto-resume: the Shorip case (stopped on a loaded dashboard) continues after 10 seconds", () => {
  const c = clock();
  const ar = new AutoResume({ now: c.now });
  const dashboard = { state: "ready", key: "dashboard", label: "Dashboard", since: c.now() };
  assert.equal(ar.decide(dashboard).action, "wait");
  c.advance(6_000);
  const waiting = ar.decide(dashboard);
  assert.equal(waiting.action, "wait");
  assert.ok(waiting.status.inMs > 0 && waiting.status.inMs <= 10_000);
  c.advance(5_000);
  const go = ar.decide(dashboard);
  assert.equal(go.action, "resume");
  assert.equal(go.attempt, 1);
});

test("auto-resume never acts while the portal is loading, however long it takes", () => {
  const c = clock();
  const ar = new AutoResume({ now: c.now });
  for (let i = 0; i < 120; i += 1) {
    assert.equal(ar.decide({ state: "loading", label: "Page is loading", since: 0 }).action, "none");
    c.advance(5_000); // 10 minutes of slow loading
  }
  // A page that keeps flipping between loading and loaded restarts the wait.
  const ready = () => ({ state: "ready", key: "time-slot", label: "Date picker", since: c.now() });
  ar.decide(ready());
  c.advance(8_000);
  ar.decide({ state: "loading", label: "Portal is still working" });
  c.advance(3_000);
  assert.equal(ar.decide(ready()).action, "wait", "the 10s count starts again after loading");
});

test("auto-resume skips payment, OTP waits longer each try and stops at the limit", () => {
  const c = clock();
  const ar = new AutoResume({ now: c.now });
  assert.equal(ar.decide({ state: "ready", key: "payment", label: "Payment" }).action, "none");
  assert.equal(ar.decide({ state: "captcha", label: "CAPTCHA" }).action, "none");
  const page = () => ({ state: "ready", key: "webfile", label: "Webfile upload", since: c.now() });
  const waits = [];
  for (let attempt = 0; attempt < 5; attempt += 1) {
    ar.reset();
    const started = c.now();
    let decision = ar.decide(page());
    while (decision.action === "wait") {
      c.advance(1_000);
      decision = ar.decide({ ...page(), since: started });
    }
    assert.equal(decision.action, "resume");
    waits.push(c.now() - started);
  }
  assert.deepEqual(waits.map((ms) => Math.round(ms / 10_000) * 10), [10, 20, 40, 60, 60]);
  ar.reset();
  const limited = ar.decide(page());
  assert.equal(limited.action, "limit");
  assert.equal(limited.first, true);
  assert.equal(ar.decide(page()).first, false);
  // After 10 minutes the tries are counted again.
  c.advance(11 * 60_000);
  ar.reset();
  assert.equal(ar.decide(page()).action, "wait");
});

test("auto-resume signs in again at most twice in 10 minutes", () => {
  const c = clock();
  const ar = new AutoResume({ now: c.now });
  const login = () => ({ state: "ready", key: "login", label: "Sign in", since: c.now() });
  const runUntilDecided = () => {
    ar.reset();
    let decision = ar.decide(login());
    while (decision.action === "wait") {
      c.advance(1_000);
      decision = ar.decide(login());
    }
    return decision.action;
  };
  assert.equal(runUntilDecided(), "resume");
  assert.equal(runUntilDecided(), "resume");
  ar.reset();
  assert.equal(ar.decide(login()).action, "limit");
});
