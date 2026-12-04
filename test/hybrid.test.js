import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BrowserPool,
  buildChromeArgs,
  calculateAccountFingerprint,
  cleanAccountSession,
  discoverExtensions,
  fingerprintFilePath,
  reconcileAccountSession,
  saveAccountFingerprint,
  sessionFilePath,
  shouldBlockRequest,
} from "../src/browser-pool.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { SessionLogger } from "../src/session-logger.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

test("BrowserPool shares browsers up to maxContextsPerBrowser and closes idle ones", async () => {
  let launched = 0;
  let closed = 0;
  const pool = new BrowserPool({
    maxContextsPerBrowser: 2,
    idleCloseMs: 0,
    launcher: async () => {
      launched += 1;
      const id = launched;
      return {
        wsEndpoint: () => `ws://mock-browser-${id}`,
        close: async () => { closed += 1; },
      };
    },
  });

  const s1 = await pool.acquire("user1");
  const s2 = await pool.acquire("user2");
  assert.equal(s1.wsEndpoint, s2.wsEndpoint, "user1 and user2 share browser #1");
  assert.equal(pool.stats().browsers, 1);
  assert.equal(pool.stats().activeContexts, 2);

  const s3 = await pool.acquire("user3");
  assert.notEqual(s3.wsEndpoint, s1.wsEndpoint, "user3 opens browser #2 when #1 is full");
  assert.equal(pool.stats().browsers, 2);
  assert.equal(pool.stats().activeContexts, 3);

  pool.release("user3");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(pool.stats().browsers, 1, "idle browser #2 closed automatically");
  assert.equal(closed, 1);

  await pool.closeAll();
  assert.equal(pool.stats().browsers, 0);
  assert.equal(closed, 2);
});

test("asset blocker skips images/fonts/media/trackers while protecting IVAC API, Turnstile, and payment gateways", () => {
  assert.equal(shouldBlockRequest("image", "https://appointment.ivacbd.com/assets/bg.jpg"), true);
  assert.equal(shouldBlockRequest("font", "https://fonts.gstatic.com/s/inter.woff2"), true);
  assert.equal(shouldBlockRequest("media", "https://appointment.ivacbd.com/video.mp4"), true);
  assert.equal(shouldBlockRequest("script", "https://static.cloudflareinsights.com/beacon.min.js"), true);
  assert.equal(shouldBlockRequest("xhr", "https://www.google-analytics.com/g/collect"), true);

  // Must NEVER block portal docs/API, Cloudflare Turnstile, or payment gateways
  assert.equal(shouldBlockRequest("document", "https://appointment.ivacbd.com/appointment/file-upload"), false);
  assert.equal(shouldBlockRequest("xhr", "https://appointment.ivacbd.com/api/v1/login"), false);
  assert.equal(shouldBlockRequest("fetch", "https://appointment.ivacbd.com/api/v1/slots"), false);
  assert.equal(shouldBlockRequest("image", "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/img.png"), false);
  assert.equal(shouldBlockRequest("image", "https://securepay.sslcommerz.com/gwprocess/logo.png"), false);
  assert.equal(shouldBlockRequest("image", "https://tokenized.pay.bka.sh/qr.png"), false);
});

test("SessionLogger persists unlimited log lines, API metrics, and session summary to disk", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ivac-slog-"));
  try {
    const logger = new SessionLogger(dir);
    logger.startSession("user1", { poolMode: true, blockAssets: true });
    logger.writeLine("user1", "step", "Sign In • Filling credentials");
    logger.recordApiMetric("user1", { method: "POST", path: "/api/login", status: 200, durationMs: 300 });
    logger.recordApiMetric("user1", { method: "POST", path: "/api/upload", status: 429, durationMs: 1200, errorText: "Too many requests" });
    logger.recordApiMetric("user1", { method: "GET", path: "/api/slots", status: 503, durationMs: 5100, slow: true, errorText: "Service unavailable" });
    logger.recordApiMetric("user1", { method: "GET", path: "/api/check", failed: true, durationMs: 800, errorText: "net::ERR_TIMED_OUT" });

    const metrics = logger.getMetrics("user1");
    assert.equal(metrics.totalApiCalls, 4);
    assert.equal(metrics.http429, 1);
    assert.equal(metrics.http5xx, 1);
    assert.equal(metrics.netErrors, 1);
    assert.equal(metrics.slowCalls, 1);
    assert.equal(metrics.maxLatencyMs, 5100);

    logger.endSession("user1", { state: "stopped", exitCode: 0, pages: [{ label: "Sign in" }, { label: "OTP" }] });
    await logger.flush("user1");

    const latest = await logger.readLatestLog("user1");
    assert.ok(latest, "latest session log exists on disk");
    assert.match(latest.content, /IVAC Session Log \| Account: user1/);
    assert.match(latest.content, /HTTP 429 POST \/api\/upload/);
    assert.match(latest.content, /HTTP 503 GET \/api\/slots/);
    assert.match(latest.content, /NET_FAIL GET \/api\/check/);
    assert.match(latest.content, /Session Summary \| Account: user1/);
    assert.match(latest.content, /429=1, 5xx=1/);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("CircuitBreaker adapts stagger on degradation, opens on severe traffic spikes, and recovers", () => {
  let fakeNow = 1_000_000;
  const cb = new CircuitBreaker({
    enabled: true,
    windowMs: 60_000,
    baseCooldownMs: 30_000,
    now: () => fakeNow,
  });

  assert.equal(cb.status().state, "healthy");
  assert.equal(cb.canLaunch(), true);
  assert.equal(cb.effectiveStaggerMs(10_000), 10_000);

  // Single 429 -> degraded (2x stagger)
  cb.record({ status: 429, account: "u1" });
  assert.equal(cb.status().state, "degraded");
  assert.equal(cb.canLaunch(), true);
  assert.equal(cb.effectiveStaggerMs(10_000), 20_000);

  // Second 429 inside 60s -> circuit trips open (blocks new launches)
  fakeNow += 5_000;
  cb.record({ status: 429, account: "u2" });
  assert.equal(cb.status().state, "open");
  assert.equal(cb.canLaunch(), false);

  // After cooldown passes -> recovers to degraded
  fakeNow += 31_000;
  assert.equal(cb.canLaunch(), true);
  assert.equal(cb.status().state, "degraded");

  // Manual pause & reset
  cb.pause("testing pause");
  assert.equal(cb.canLaunch(), false);
  assert.equal(cb.status().manualPause, true);
  cb.reset();
  assert.equal(cb.canLaunch(), true);
  assert.equal(cb.status().state, "healthy");
  cb.destroy();
});

test("panel server: live settings, concurrency queue, circuit breaker pause/reset, and persistent log download", { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ivac-hybrid-srv-"));
  const port = 4500 + Math.floor(Math.random() * 400);
  const base = `http://127.0.0.1:${port}`;
  const credentials = path.join(dir, "credentials.json");
  const docs = path.join(dir, "doc_file");
  await writeFile(credentials, "{}\n");

  const child = spawn(process.execPath, [path.join(ROOT, "src", "server.js")], {
    env: {
      ...process.env,
      IVAC_CREDENTIALS: credentials,
      IVAC_DOC_ROOT: docs,
      IVAC_PANEL_PORT: String(port),
      IVAC_PANEL_NO_OPEN: "1",
      IVAC_RUNNER: path.join(ROOT, "test", "fixtures", "fake-runner.js"),
      IVAC_STAGGER_SECONDS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const call = (method, url, body) =>
    fetch(`${base}${url}`, {
      method,
      headers: {
        "x-ivac-panel": "1",
        ...(body && !(body instanceof FormData) ? { "content-type": "application/json" } : {}),
      },
      body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
    }).then(async (r) => ({ status: r.status, body: await r.json() }));

  const waitFor = async (fn, ms = 15_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const val = await fn();
      if (val) return val;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("Timed out");
  };

  try {
    await waitFor(() => fetch(`${base}/api/state`).then((r) => r.ok).catch(() => false));

    // Create 2 accounts
    for (const [idx, name] of ["u1", "u2"].entries()) {
      const form = new FormData();
      form.append("name", name);
      form.append("contactNumber", `0170000000${idx + 1}`);
      form.append("password", "pw123");
      form.append("files", new Blob(["%PDF-1.4 test"]), `${name}.pdf`);
      assert.equal((await call("POST", "/api/accounts", form)).status, 200);
    }

    // Configure concurrency = 1, stagger = 0
    const setRes = await call("POST", "/api/settings", {
      maxConcurrent: 1,
      staggerSeconds: 0,
      blockAssets: true,
      journalMode: "on-demand",
      circuitBreakerEnabled: true,
    });
    assert.equal(setRes.status, 200);
    assert.equal(setRes.body.settings.maxConcurrent, 1);

    // Start all -> u1 runs, u2 stays queued because maxConcurrent = 1!
    const startAll = await call("POST", "/api/start-all");
    assert.equal(startAll.status, 200);
    assert.deepEqual(startAll.body.started, ["u1", "u2"]);

    await waitFor(async () => {
      const st = await fetch(`${base}/api/state`).then((r) => r.json());
      const u1 = st.accounts.find((a) => a.name === "u1");
      const u2 = st.accounts.find((a) => a.name === "u2");
      return u1?.state === "needs-otp" && u2?.queued === true;
    });

    // Pause circuit breaker -> stopping u1 must NOT launch u2 while paused
    assert.equal((await call("POST", "/api/circuit-breaker/pause", { reason: "test hold" })).status, 200);
    assert.equal((await call("POST", "/api/accounts/u1/stop")).status, 200);
    await waitFor(async () => {
      const st = await fetch(`${base}/api/state`).then((r) => r.json());
      return !st.accounts.find((a) => a.name === "u1")?.active;
    });
    await new Promise((r) => setTimeout(r, 300));
    const whilePaused = await fetch(`${base}/api/state`).then((r) => r.json());
    assert.equal(whilePaused.circuitBreaker.state, "open");
    assert.equal(whilePaused.accounts.find((a) => a.name === "u2").queued, true, "u2 remains paused while circuit is open");

    // Reset circuit breaker -> u2 launches immediately!
    assert.equal((await call("POST", "/api/circuit-breaker/reset")).status, 200);
    await waitFor(async () => {
      const st = await fetch(`${base}/api/state`).then((r) => r.json());
      return st.accounts.find((a) => a.name === "u2")?.state === "needs-otp";
    });

    // Download persistent disk log for u1!
    const logRes = await fetch(`${base}/api/accounts/u1/logs/download`);
    assert.equal(logRes.status, 200);
    const logText = await logRes.text();
    assert.match(logText, /IVAC Session Log \| Account: u1/);
    assert.match(logText, /Session Summary \| Account: u1/);

    await call("POST", "/api/stop-all");
  } finally {
    child.kill();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("Radar detects portal open -> auto-wakes Standby accounts, plus Live Peek & Focus IPC", { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ivac-radar-peek-"));
  const port = 4500 + Math.floor(Math.random() * 400);
  const base = `http://127.0.0.1:${port}`;
  const credentials = path.join(dir, "credentials.json");
  const docs = path.join(dir, "doc_file");
  const fakeRadarRunner = path.join(dir, "radar-runner.mjs");
  await writeFile(credentials, "{}\n");
  await writeFile(fakeRadarRunner, `
    const mode = process.env.IVAC_RUN_MODE || "normal";
    const send = (m) => process.send && process.send({ ...m, time: Date.now() });
    process.on("message", (msg) => {
      if (msg.type === "peek") {
        send({ type: "peek-result", id: msg.id, ok: true, image: "data:image/jpeg;base64,/9j/mock", path: "/signin", title: "IVAC Test" });
      } else if (msg.type === "focus") {
        send({ type: "log", level: "info", text: "FOCUS_RECEIVED" });
      } else if (msg.type === "go-live") {
        send({ type: "state", state: "running" });
        send({ type: "log", level: "success", text: "STANDBY_WOKE_UP" });
      } else if (msg.type === "stop") {
        process.exit(0);
      }
    });
    if (mode === "standby") {
      send({ type: "state", state: "standby" });
      send({ type: "log", level: "info", text: "STANDBY_READY" });
    } else if (mode === "radar") {
      send({ type: "state", state: "radar" });
      setTimeout(() => {
        send({ type: "portal-open", detail: "Sign-in form is open and live" });
        send({ type: "state", state: "running" });
      }, 600);
    }
    setInterval(() => {}, 10_000);
  `);

  const child = spawn(process.execPath, [path.join(ROOT, "src", "server.js")], {
    env: {
      ...process.env,
      IVAC_CREDENTIALS: credentials,
      IVAC_DOC_ROOT: docs,
      IVAC_PANEL_PORT: String(port),
      IVAC_PANEL_NO_OPEN: "1",
      IVAC_RUNNER: fakeRadarRunner,
      IVAC_STAGGER_SECONDS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const call = (method, url, body) =>
    fetch(`${base}${url}`, {
      method,
      headers: {
        "x-ivac-panel": "1",
        ...(body && !(body instanceof FormData) ? { "content-type": "application/json" } : {}),
      },
      body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
    }).then(async (r) => ({ status: r.status, body: await r.json() }));

  const waitFor = async (fn, ms = 15_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const val = await fn();
      if (val) return val;
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error("Timed out");
  };

  try {
    await waitFor(() => fetch(`${base}/api/state`).then((r) => r.ok).catch(() => false));

    for (const [idx, name] of ["radar1", "sb1", "sb2"].entries()) {
      const form = new FormData();
      form.append("name", name);
      form.append("contactNumber", `0180000000${idx + 1}`);
      form.append("password", "pw123");
      form.append("files", new Blob(["%PDF-1.4 test"]), `${name}.pdf`);
      assert.equal((await call("POST", "/api/accounts", form)).status, 200);
    }

    // Assign radar1 -> radar, and click Set Others -> Standby
    assert.equal((await call("POST", "/api/accounts/radar1/role", { role: "radar" })).status, 200);
    const setStandby = await call("POST", "/api/radar/set-others-standby");
    assert.equal(setStandby.status, 200);
    assert.deepEqual(setStandby.body.updated.sort(), ["sb1", "sb2"]);

    // Start standby accounts first so we can verify Peek & Focus while in Standby!
    assert.equal((await call("POST", "/api/accounts/sb1/start")).status, 200);
    assert.equal((await call("POST", "/api/accounts/sb2/start")).status, 200);
    await waitFor(async () => {
      const st = await fetch(`${base}/api/state`).then((r) => r.json());
      return st.radar.activeStandby === 2;
    });

    // Test Live Peek screenshot on sb1
    const peek = await call("POST", "/api/accounts/sb1/peek");
    assert.equal(peek.status, 200);
    assert.equal(peek.body.image, "data:image/jpeg;base64,/9j/mock");
    assert.equal(peek.body.path, "/signin");

    // Test Focus Window on sb1
    assert.equal((await call("POST", "/api/accounts/sb1/focus")).status, 200);
    await waitFor(async () => {
      const st = await fetch(`${base}/api/state`).then((r) => r.json());
      return st.accounts.find((a) => a.name === "sb1")?.logs?.some((l) => l.text.includes("FOCUS_RECEIVED"));
    });

    // Now start radar1 -> it detects portal open after 600ms and auto-wakes sb1 & sb2!
    assert.equal((await call("POST", "/api/accounts/radar1/start")).status, 200);
    await waitFor(async () => {
      const st = await fetch(`${base}/api/state`).then((r) => r.json());
      const sb1 = st.accounts.find((a) => a.name === "sb1");
      const sb2 = st.accounts.find((a) => a.name === "sb2");
      return st.radar.status === "open"
        && st.radar.detectedBy === "radar1"
        && sb1?.logs?.some((l) => l.text.includes("STANDBY_WOKE_UP"))
        && sb2?.logs?.some((l) => l.text.includes("STANDBY_WOKE_UP"));
    });

    await call("POST", "/api/stop-all");
  } finally {
    child.kill();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("Session Reconciliation: automatically invalidates old session when credentials or documents change, preserves identical runs, and supports manual clean", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ivac-session-reconcile-"));
  const sessionsRoot = path.join(dir, "sessions");
  const userDataRoot = path.join(dir, "user-data");
  const projectRoot = dir;
  const docFolder = path.join(dir, "doc_file", "user5");

  await mkdir(sessionsRoot, { recursive: true });
  await mkdir(userDataRoot, { recursive: true });
  await mkdir(docFolder, { recursive: true });

  const credsA = { contactNumber: "01954433122", password: "SecretPassword1" };
  const pdf1 = path.join(docFolder, "01 ApplicantA.pdf");
  await writeFile(pdf1, "%PDF-1.4 applicant A");

  try {
    // 1. Initial run: no session exists yet
    const r1 = await reconcileAccountSession("user5", credsA, docFolder, {
      sessionsRoot,
      userDataRoot,
      projectRoot,
    });
    assert.equal(r1.neededClean, false, "no clean needed when no session exists");
    assert.equal(r1.cleaned, false);
    assert.ok(r1.fingerprint, "fingerprint is generated");

    // Save session and fingerprint as if user5 completed login
    await saveAccountFingerprint(sessionsRoot, "user5", r1.fingerprint);
    const sessionFile = sessionFilePath(sessionsRoot, "user5");
    await writeFile(sessionFile, JSON.stringify({ cookies: [{ name: "token", value: "jwt-for-applicant-a" }] }));

    // Also write mock booking-preferences, payment link, and user-data
    const prefFile = path.join(projectRoot, "booking-preferences.user5.json");
    await writeFile(prefFile, JSON.stringify({ centre: "Dhaka" }));
    const logDir = path.join(projectRoot, "logs", "user5");
    await mkdir(logDir, { recursive: true });
    const payLinkFile = path.join(logDir, "payment-link.txt");
    await writeFile(payLinkFile, "https://checkout.dgepay.net/mock-a");
    const uDir = path.join(userDataRoot, "user5");
    await mkdir(uDir, { recursive: true });

    // 2. Second run with IDENTICAL documents and credentials: session should be preserved!
    const r2 = await reconcileAccountSession("user5", credsA, docFolder, {
      sessionsRoot,
      userDataRoot,
      projectRoot,
    });
    assert.equal(r2.neededClean, false, "identical run preserves existing session");
    assert.equal(r2.matched, true);
    assert.equal(r2.cleaned, false);
    assert.equal(await access(sessionFile).then(() => true).catch(() => false), true, "session file kept intact");
    assert.equal(await access(prefFile).then(() => true).catch(() => false), true, "preferences kept intact");

    // 3. User replaces the applicant's PDF with a new applicant's PDF!
    await rm(pdf1);
    const pdf2 = path.join(docFolder, "01 ApplicantB.pdf");
    await writeFile(pdf2, "%PDF-1.4 applicant B (different content and size)");

    const r3 = await reconcileAccountSession("user5", credsA, docFolder, {
      sessionsRoot,
      userDataRoot,
      projectRoot,
    });
    assert.equal(r3.neededClean, true, "detected changed documents");
    assert.equal(r3.cleaned, true, "old session automatically cleaned");
    assert.notEqual(r3.fingerprint, r1.fingerprint, "fingerprint changed for new document");

    // Verify all old session traces were completely wiped
    assert.equal(await access(sessionFile).then(() => true).catch(() => false), false, "old session file deleted");
    assert.equal(await access(prefFile).then(() => true).catch(() => false), false, "old preferences deleted");
    assert.equal(await access(payLinkFile).then(() => true).catch(() => false), false, "old payment link deleted");
    assert.equal(await access(uDir).then(() => true).catch(() => false), false, "old user-data deleted");

    // Save session for Applicant B
    await saveAccountFingerprint(sessionsRoot, "user5", r3.fingerprint);
    await writeFile(sessionFile, JSON.stringify({ cookies: [{ name: "token", value: "jwt-for-applicant-b" }] }));

    // 4. User changes mobile number or password in credentials
    const credsB = { contactNumber: "01711223344", password: "SecretPassword2" };
    const r4 = await reconcileAccountSession("user5", credsB, docFolder, {
      sessionsRoot,
      userDataRoot,
      projectRoot,
    });
    assert.equal(r4.neededClean, true, "detected changed credentials");
    assert.equal(r4.cleaned, true, "old session automatically cleaned on credential change");
    assert.equal(await access(sessionFile).then(() => true).catch(() => false), false, "session file deleted");

    // 5. Manual cleanAccountSession
    await writeFile(sessionFile, "mock");
    await writeFile(prefFile, "mock");
    const manualClean = await cleanAccountSession("user5", {
      sessionsRoot,
      userDataRoot,
      projectRoot,
    });
    assert.equal(manualClean.cleaned, true);
    assert.equal(await access(sessionFile).then(() => true).catch(() => false), false);
    assert.equal(await access(prefFile).then(() => true).catch(() => false), false);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

function httpCall(port, method, reqPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path: reqPath, method, headers }, (res) => {
      let data = "";
      res.on("data", (c) => { data += c; });
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(data) });
        } catch {
          resolve({ status: res.statusCode, body: data });
        }
      });
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

test("panel server supports custom domains, PORT env, X-Forwarded-Host, and CSRF origin protection", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ivac-domain-"));
  const port = 4392 + Math.floor(Math.random() * 100);
  const credentials = path.join(dir, "credentials.json");
  const docs = path.join(dir, "doc_file");
  await writeFile(credentials, "{}\n");

  const child = spawn(process.execPath, [path.join(ROOT, "src", "server.js")], {
    env: {
      ...process.env,
      PORT: String(port),
      IVAC_PANEL_HOST: "0.0.0.0",
      IVAC_CREDENTIALS: credentials,
      IVAC_DOC_ROOT: docs,
      IVAC_PANEL_NO_OPEN: "1",
      IVAC_STAGGER_SECONDS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const ok = await httpCall(port, "GET", "/api/state", { Host: "visa.example.com" }).then((r) => r.status === 200).catch(() => false);
      if (ok) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    // 1. GET / serves panel HTML via custom domain
    const home = await httpCall(port, "GET", "/", { Host: "visa.example.com" });
    assert.equal(home.status, 200);
    assert.match(String(home.body), /IVAC Booking Panel/);

    // 2. Same-origin POST via custom domain (with X-Forwarded-Host) succeeds
    const okPost = await httpCall(
      port,
      "POST",
      "/api/settings",
      {
        Host: "internal-container:4370",
        "X-Forwarded-Host": "visa.example.com",
        Origin: "https://visa.example.com",
        "x-ivac-panel": "1",
        "content-type": "application/json",
      },
      JSON.stringify({ staggerSeconds: 5 }),
    );
    assert.equal(okPost.status, 200);
    assert.equal(okPost.body.ok, true);

    // 3. Cross-origin POST from untrusted site is still blocked (403)
    const evilPost = await httpCall(
      port,
      "POST",
      "/api/settings",
      {
        Host: "visa.example.com",
        Origin: "https://evil.example.net",
        "x-ivac-panel": "1",
        "content-type": "application/json",
      },
      JSON.stringify({ staggerSeconds: 10 }),
    );
    assert.equal(evilPost.status, 403);
  } finally {
    child.kill("SIGTERM");
    await new Promise((r) => child.once("exit", r));
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("panel server serves noVNC static files and proxies /websockify binary frames to VNC TCP", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ivac-vnc-"));
  const novncDir = path.join(dir, "novnc");
  await mkdir(novncDir, { recursive: true });
  await writeFile(path.join(novncDir, "vnc.html"), "<html><title>noVNC Mock</title></html>");

  const credentials = path.join(dir, "credentials.json");
  await writeFile(credentials, "{}\n");

  // Mock VNC TCP server
  const mockVnc = net.createServer((sock) => {
    sock.on("error", () => {});
    sock.write(Buffer.from("RFB 003.008\n"));
    sock.on("data", (d) => sock.write(Buffer.concat([Buffer.from("ECHO:"), d])));
  });
  await new Promise((r) => mockVnc.listen(0, "127.0.0.1", r));
  const vncPort = mockVnc.address().port;
  const port = 4592 + Math.floor(Math.random() * 100);

  const child = spawn(process.execPath, [path.join(ROOT, "src", "server.js")], {
    env: {
      ...process.env,
      IVAC_PANEL_PORT: String(port),
      IVAC_VNC_PORT: String(vncPort),
      IVAC_NOVNC_DIR: novncDir,
      IVAC_CREDENTIALS: credentials,
      IVAC_DOC_ROOT: path.join(dir, "doc_file"),
      IVAC_PANEL_NO_OPEN: "1",
      IVAC_STAGGER_SECONDS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const ok = await httpCall(port, "GET", "/api/state", { Host: `127.0.0.1:${port}` }).then((r) => r.status === 200).catch(() => false);
      if (ok) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    const vncHtml = await httpCall(port, "GET", "/novnc/vnc.html", { Host: `127.0.0.1:${port}` });
    assert.equal(vncHtml.status, 200);
    assert.match(String(vncHtml.body), /noVNC Mock/);

    // Test WebSocket upgrade + binary relay over /websockify
    const ws = new WebSocket(`ws://127.0.0.1:${port}/websockify`, ["binary"]);
    const messages = [];
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("WebSocket relay timeout")), 5_000);
      ws.onmessage = async (evt) => {
        const text = Buffer.from(await evt.data.arrayBuffer()).toString("utf8");
        messages.push(text);
        if (messages.length === 1) ws.send(Buffer.from("HELLO"));
        if (messages.length >= 2) {
          clearTimeout(t);
          resolve();
        }
      };
      ws.onerror = (err) => { clearTimeout(t); reject(err); };
    });
    ws.close();
    assert.equal(messages[0], "RFB 003.008\n");
    assert.equal(messages[1], "ECHO:HELLO");
  } finally {
    child.kill("SIGTERM");
    await new Promise((r) => child.once("exit", r));
    await new Promise((r) => mockVnc.close(r));
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("discoverExtensions finds unpacked extensions and buildChromeArgs enables/loads them", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ivac-ext-"));
  try {
    const extA = path.join(dir, "ext-alpha");
    const extB = path.join(dir, "not-an-ext");
    await mkdir(extA, { recursive: true });
    await mkdir(extB, { recursive: true });
    await writeFile(path.join(extA, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Alpha", version: "1.0" }));

    const found = await discoverExtensions(dir);
    assert.deepEqual(found, [{ name: "ext-alpha", path: extA }]);

    const defaultArgs = buildChromeArgs();
    assert.equal(defaultArgs.includes("--disable-extensions"), true);

    const enabledNoPaths = buildChromeArgs({ allowExtensions: true, extensionPaths: [] });
    assert.equal(enabledNoPaths.includes("--disable-extensions"), false);

    const enabledWithPaths = buildChromeArgs({ allowExtensions: true, extensionPaths: [extA] });
    assert.equal(enabledWithPaths.includes("--disable-extensions"), false);
    assert.equal(enabledWithPaths.includes("--disable-features=DisableLoadExtensionCommandLineSwitch"), true);
    assert.equal(enabledWithPaths.includes(`--load-extension=${extA}`), true);
    assert.equal(enabledWithPaths.includes(`--disable-extensions-except=${extA}`), true);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
