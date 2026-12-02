import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "patchright";
import { FILE_ALREADY_UPLOADED, uploadApplicantPdfs } from "../src/booking.js";

// A stand-in for the portal's upload page, served at the real address so the
// upload code treats it as the portal. Like the live portal, it drops a
// Webfile chosen before its Cloudflare check has passed.
//   tokenAfter: ms until the Cloudflare check passes (0 = already passed)
//   mode: "ok" (HTTP 200) | "exists" (HTTP 409) | "nosend" (never sends)
//   showAfter: ms between the server's 200 and the page showing the count
function uploadPage({ tokenAfter = 0, mode = "ok", showAfter = 300 } = {}) {
  return `<!doctype html><title>Upload</title>
<h2>Total number of applicants: <span id="c">0</span></h2>
<input type="hidden" name="cf-turnstile-response" id="tok" value="${tokenAfter ? "" : "passed"}">
<label for="primary">Upload Primary Applicant's Webfile</label><input id="primary" type="file">
<script>
  ${tokenAfter ? `setTimeout(() => { document.getElementById("tok").value = "passed"; }, ${tokenAfter});` : ""}
  document.getElementById("primary").addEventListener("change", async () => {
    if (!document.getElementById("tok").value) return; // dropped, as the portal does
    if (${JSON.stringify(mode)} === "nosend") return;
    const answer = await fetch("/iams/api/v1/file/upload_file-v2", { method: "POST", body: "pdf" });
    if (answer.status === 200) setTimeout(() => { const c = document.getElementById("c"); c.textContent = String(Number(c.textContent) + 1); }, ${showAfter});
    if (answer.status === 409) document.body.insertAdjacentHTML("beforeend", '<div role="alert">File already exists.. Try again</div>');
  });
</script>`;
}

async function withPortal(options, run) {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const dir = await mkdtemp(path.join(os.tmpdir(), "ivac-upload-test-"));
  const pdf = path.join(dir, "01 primary.pdf");
  await writeFile(pdf, "%PDF-1.4\nmock\n");
  const calls = [];
  try {
    const page = await browser.newPage();
    await page.route("https://appointment.ivacbd.com/**", async (route) => {
      const url = route.request().url();
      if (/upload_file/.test(url)) {
        calls.push(Date.now());
        return route.fulfill({ status: options.mode === "exists" ? 409 : 200, contentType: "application/json", body: "{}" });
      }
      return route.fulfill({ status: 200, contentType: "text/html", body: uploadPage(options) });
    });
    await page.goto("https://appointment.ivacbd.com/appointment/file-upload");
    const applicants = [{ label: "Primary Applicant", path: pdf }];
    await run({ page, applicants, calls });
  } finally {
    await browser.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const prompts = { async question() { return ""; } };

test("ANKAN case: a Cloudflare check slower than 35s is waited for; the Webfile goes once and is accepted", { timeout: 120_000 }, async () => {
  await withPortal({ tokenAfter: 40_000 }, async ({ page, applicants, calls }) => {
    const started = Date.now();
    await uploadApplicantPdfs(page, prompts, applicants, { autoConfirmApplicants: true });
    assert.equal(calls.length, 1, "uploaded exactly once");
    assert.ok(calls[0] - started >= 39_000, "not sent before the check passed");
    assert.equal(await page.locator("#c").innerText(), "1");
    assert.ok(calls[0] - started < 46_000, `sent within seconds of the check passing (${calls[0] - started}ms)`);
  });
});

test("a Webfile the portal accepted (HTTP 200) but shows late is not uploaded again", { timeout: 60_000 }, async () => {
  await withPortal({ showAfter: 8_000 }, async ({ page, applicants, calls }) => {
    await uploadApplicantPdfs(page, prompts, applicants, { autoConfirmApplicants: true });
    assert.equal(calls.length, 1);
    assert.equal(await page.locator("#c").innerText(), "1");
  });
});

test("an upload the portal never sends is noticed in about 30s, not 75s", { timeout: 90_000 }, async () => {
  await withPortal({ mode: "nosend" }, async ({ page, applicants, calls }) => {
    const started = Date.now();
    const result = await uploadApplicantPdfs(page, prompts, applicants, { autoConfirmApplicants: true });
    assert.equal(result, false);
    assert.equal(calls.length, 0);
    const took = Date.now() - started;
    assert.ok(took >= 29_000 && took < 45_000, `noticed after ${took}ms`);
  });
});

test("the portal's 409 'File already exists' answer is still treated as already uploaded", { timeout: 90_000 }, async () => {
  await withPortal({ mode: "exists" }, async ({ page, applicants, calls }) => {
    const result = await uploadApplicantPdfs(page, prompts, applicants, { autoConfirmApplicants: true, uploadRecheckTimeoutMs: 1_000 });
    assert.equal(calls.length, 1);
    assert.equal(result, FILE_ALREADY_UPLOADED);
  });
});
