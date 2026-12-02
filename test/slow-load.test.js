import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chromium } from "patchright";
import { gotoWithRecovery, waitWhileLoading } from "../src/resilience.js";

// A portal page that takes 75 seconds to answer (seen live: 1.5-2 minutes).
function slowServer(delayMs) {
  const hits = [];
  const server = http.createServer((req, res) => {
    if (req.url === "/favicon.ico") return res.end();
    hits.push(Date.now());
    setTimeout(() => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<title>Dashboard</title><main>Take Your Appointment. The IVAC portal home page, with enough text to count as loaded.</main>");
    }, delayMs);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, hits, base: `http://127.0.0.1:${server.address().port}` })));
}

test("a page that takes longer than a minute is waited for, not opened again", { timeout: 240_000 }, async () => {
  const { server, hits, base } = await slowServer(75_000);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage();
    const started = Date.now();
    const ok = await gotoWithRecovery(page, `${base}/`);
    assert.equal(ok, true);
    assert.equal(hits.length, 1, "the page was requested once, never restarted");
    assert.match(await page.title(), /Dashboard/);
    const took = Date.now() - started;
    assert.ok(took >= 74_000 && took < 110_000, `opened after ${took}ms`);
  } finally {
    await browser.close();
    server.close();
  }
});

test("waitWhileLoading: loaded at once, or quiet when nothing is coming", { timeout: 60_000 }, async () => {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent("<p>A page that already has plenty of text on it.</p>");
    assert.equal(await waitWhileLoading(page), "loaded");
    await page.setContent("<p></p>");
    const started = Date.now();
    assert.equal(await waitWhileLoading(page, { quietMs: 3_000 }), "quiet");
    assert.ok(Date.now() - started < 10_000);
  } finally {
    await browser.close();
  }
});
