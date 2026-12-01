import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeBdNumber, extractOtp, maskOtp, readSmsPayload, SmsTokens, openSmsStore, latestUnusedOtp } from "../src/sms.js";
import { createSmsReceiver } from "../src/sms-receiver.js";

const tempDir = () => mkdtempSync(path.join(os.tmpdir(), "sms-test-"));

test("normalizeBdNumber accepts every common way of writing the number", () => {
  for (const raw of ["+8801712345678", "8801712345678", "01712345678", "1712345678", "+880 1712-345678"]) {
    assert.equal(normalizeBdNumber(raw), "01712345678", raw);
  }
  for (const raw of ["", "IVAC", "0171234567", "02712345678", "16216"]) assert.equal(normalizeBdNumber(raw), "", raw);
});

test("extractOtp reads the IVAC SMS, which spells the OTP out in words", () => {
  const ivac = (words) => `(IVACBD) For security, type the following sequence when prompted ${words} .`;
  assert.equal(extractOtp(ivac("Zero_Seven_Zero_Nine_Zero_Six")), "070906");
  assert.equal(extractOtp(ivac("Zero_Zero_Four_Two_Five_Eight")), "004258");
  assert.equal(extractOtp(ivac("Nine_Three_Four_Four_Four_Four")), "934444");
  assert.equal(extractOtp(ivac("Three-Eight-Six-Three-Zero-One")), "386301");
  assert.equal(extractOtp(ivac("three eight six three zero one")), "386301");
  assert.equal(extractOtp("Someone was done at nine"), null);
  assert.equal(extractOtp("One more thing to do"), null);
});

test("extractOtp finds the code and ignores amounts, years and phone numbers", () => {
  assert.equal(extractOtp("Your IVAC OTP is 482913. Do not share it."), "482913");
  assert.equal(extractOtp("482913 is your verification code"), "482913");
  assert.equal(extractOtp("Use code 4829 to sign in"), "4829");
  assert.equal(extractOtp("Paid Tk 1250 on 2026. Call 01712345678 for help"), null);
  assert.equal(extractOtp("Your OTP for payment of Tk 800 is 731905"), "731905");
  assert.equal(extractOtp("Hello, see you at 2026"), null);
  assert.equal(extractOtp(""), null);
  assert.equal(maskOtp("482913"), "48••13");
});

test("readSmsPayload understands the field names of common forwarder apps", () => {
  assert.deepEqual(readSmsPayload({ from: "IVAC", to: "01712345678", message: "OTP 123456", receivedAt: "2026-12-01T06:22:05Z" }),
    { from: "IVAC", to: "01712345678", message: "OTP 123456", receivedAt: Date.parse("2026-12-01T06:22:05Z") });
  const other = readSmsPayload({ sender: "IVAC", text: "code 654321", timestamp: 1764570000 });
  assert.equal(other.message, "code 654321");
  assert.equal(other.from, "IVAC");
  assert.equal(other.receivedAt, 1764570000 * 1000);
});

test("tokens are stored hashed, found by value and revocable", async () => {
  const dir = tempDir();
  try {
    const tokens = await new SmsTokens(path.join(dir, "t.json")).load();
    const { token, entry } = await tokens.create("user3");
    assert.match(token, /^sms_/);
    assert.equal(tokens.find(token).account, "user3");
    assert.equal(tokens.find("sms_wrong"), null);
    const reloaded = await new SmsTokens(path.join(dir, "t.json")).load();
    assert.equal(reloaded.find(token).id, entry.id);
    assert.ok(!JSON.stringify(reloaded.tokens).includes(token));
    assert.equal(await reloaded.revoke(entry.id), true);
    assert.equal(reloaded.find(token), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const prefer of ["sqlite", "jsonl"]) {
  test(`store (${prefer}) keeps SMS by account and finds the newest unused OTP`, async () => {
    const dir = tempDir();
    try {
      let store = await openSmsStore(dir, { prefer });
      const t0 = Date.now();
      const old = await store.add({ arrivedAt: t0 - 600_000, to: "01712345678", from: "IVAC", message: "OTP 111111", otp: "111111", account: "user3" });
      const fresh = await store.add({ arrivedAt: t0, to: "01712345678", from: "IVAC", message: "OTP 222222", otp: "222222", account: "user3" });
      await store.add({ arrivedAt: t0, to: "01800000000", from: "IVAC", message: "OTP 333333", otp: "333333", account: "user4" });
      assert.equal((await latestUnusedOtp(store, "user3", t0 - 180_000)).otp, "222222");
      await store.update(fresh.id, { deliveredAt: t0 + 1, note: "filled in" });
      assert.equal(await latestUnusedOtp(store, "user3", t0 - 180_000), null);
      store.close();
      store = await openSmsStore(dir, { prefer });
      const list = await store.recent({ account: "user3" });
      assert.deepEqual(list.map((r) => r.otp), ["222222", "111111"]);
      assert.equal(list[0].deliveredAt, t0 + 1);
      await store.prune(300_000);
      assert.deepEqual((await store.recent({ account: "user3" })).map((r) => r.id), [fresh.id]);
      assert.ok(old.id);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("receiver without a token: the number decides, and unknown numbers are refused", async () => {
  const dir = tempDir();
  const tokens = await new SmsTokens(path.join(dir, "t.json")).load();
  let requireToken = false;
  const seen = [];
  const server = createSmsReceiver({
    tokens,
    requireToken: () => requireToken,
    accountFor: async (n) => (n === "01712345678" ? "user3" : null),
    onSms: async (payload, entry) => { seen.push({ payload, entry }); return { ok: true }; },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const post = (url, body, headers = {}) => fetch(`${base}${url}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    assert.equal((await post("/api/sms/incoming/01712345678", { message: "OTP 123456" })).status, 200);
    assert.equal(seen[0].payload.to, "01712345678");
    assert.equal(seen[0].entry.anonymous, true);
    assert.equal((await post("/api/sms/incoming", { to: "+8801712345678", message: "OTP 123456" })).status, 200);
    assert.equal((await post("/api/sms/incoming", { message: "x" }, { authorization: "Bearer wrong" })).status, 401);
    assert.equal((await fetch(`${base}/api/sms/ping/01712345678`)).status, 200);
    assert.equal((await fetch(`${base}/api/sms/ping/01899999999`)).status, 404);
    requireToken = true;
    assert.equal((await post("/api/sms/incoming/01712345678", { message: "OTP 123456" })).status, 401);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("receiver checks the token, rate-limits and passes the SMS on", async () => {
  const dir = tempDir();
  const tokens = await new SmsTokens(path.join(dir, "t.json")).load();
  const { token } = await tokens.create("user3");
  const seen = [];
  const server = createSmsReceiver({ tokens, onSms: async (payload, entry) => { seen.push({ payload, entry }); return { ok: true, account: entry.account }; } });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const post = (headers, body) => fetch(`${base}/api/sms/incoming`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    assert.equal((await post({ authorization: "Bearer nope" }, { message: "OTP 123456" })).status, 401);
    assert.equal((await post({ authorization: `Bearer ${token}` }, {})).status, 400);
    const ok = await post({ authorization: `Bearer ${token}` }, { from: "IVAC", message: "OTP 123456" });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, account: "user3" });
    assert.equal(seen[0].payload.message, "OTP 123456");
    const ping = await fetch(`${base}/api/sms/ping`, { headers: { "x-sms-token": token } });
    assert.equal(ping.status, 200);
    assert.equal((await fetch(`${base}/api/state`)).status, 404);
    let last;
    for (let i = 0; i < 31; i += 1) last = await post({ authorization: `Bearer ${token}` }, { message: "hi" });
    assert.equal(last.status, 429);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
