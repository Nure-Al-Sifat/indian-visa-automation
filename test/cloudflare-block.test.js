// The Cloudflare block seen live on 19 Nov 2026 ("Attention Required! |
// Cloudflare", "Sorry, you have been blocked", HTTP 403).
import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "patchright";
import { detectPortalPage } from "../src/booking.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { detectServerTrouble } from "../src/resilience.js";

const BLOCK_PAGE = `<!doctype html><html><head><title>Attention Required! | Cloudflare</title></head><body>
  <h1>Sorry, you have been blocked</h1><h2>You are unable to access ivacbd.com</h2>
  <h2>Why have I been blocked?</h2><p>${"This website is using a security service to protect itself from online attacks. The action you just performed triggered the security solution. There are several actions that could trigger this block including submitting a certain word or phrase, a SQL command or malformed data. ".repeat(3)}</p>
  <p>Cloudflare Ray ID: 8f2a1b3c4d5e6f70</p></body></html>`;

test("the Cloudflare block page is recognised as a block, even though it has a lot of text", async () => {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage();
    await page.route("https://ivac.test/**", (route) => route.fulfill({ status: 403, contentType: "text/html", body: BLOCK_PAGE }));
    await page.goto("https://ivac.test/");
    assert.equal((await detectPortalPage(page)).key, "blocked");
    assert.equal((await detectServerTrouble(page))?.key, "cloudflare-block");
  } finally {
    await browser.close();
  }
});

test("a 403 only slows launches (the portal also answers 403 when closed)", () => {
  const breaker = new CircuitBreaker({});
  breaker.record({ status: 403 });
  breaker.record({ status: 403 });
  breaker.record({ status: 403 });
  assert.equal(breaker.status().state, "degraded");
});

// The page the portal served before booking opened (live, 19 Nov 2026).
const CLOSED_PAGE = `<html><head></head><body><div><div>IMPORTANT NOTICE</div><h1> </h1><ul><li>Appointment booking shall remain open from 12:00 Noon to 05:00 PM on Sunday to Thursday, and Saturday 10:00 AM to 12:00 PM.</li><br><li>Uploaded webfiles must be original visa application PDFs and not older than 30 days. Altered, edited, or tampered files will be rejected.</li></ul><p>We thank you for your attention and co-operation</p></div></body></html>`;

test("the portal-closed page is recognised and reloaded until booking opens", { timeout: 120_000 }, async () => {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage();
    let requests = 0;
    await page.route("https://ivac.test/**", (route) => {
      requests += 1;
      return requests <= 2
        ? route.fulfill({ status: 403, contentType: "text/html", body: CLOSED_PAGE })
        : route.fulfill({ status: 200, contentType: "text/html", body: `<header><button>Sign In</button></header><h1>Welcome to Indian Visa Application Center</h1><button>Take Your Appointment</button><p>${"Notes. ".repeat(150)}</p>` });
    });
    await page.goto("https://ivac.test/");
    assert.equal((await detectPortalPage(page)).key, "portal-closed");
    assert.equal((await detectServerTrouble(page))?.key, "portal-closed");
    const { waitOutServerTrouble } = await import("../src/resilience.js");
    assert.equal(await waitOutServerTrouble(page), true, "continues once the portal opens");
    assert.equal((await detectPortalPage(page)).key, "dashboard");
  } finally {
    await browser.close();
  }
});
