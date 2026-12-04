import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function waitFor(check, label, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await Promise.resolve(check()).catch(() => null);
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

// Signs in, signs in again when told to, then asks for its OTP when told to.
const runner = (bridge) => `
import { createPanelPrompts, panelOtp, sendToPanel } from ${JSON.stringify(bridge)};
const prompts = createPanelPrompts();
panelOtp.signInSent();
await prompts.question("second sign-in?");
panelOtp.signInSent();
await prompts.question("ask for the OTP?");
panelOtp.request({});
setInterval(() => { const code = panelOtp.take(); if (code) sendToPanel({ type: "log", level: "info", text: "got " + code }); }, 100);
`;

test("only an OTP that arrived after the latest Sign In is filled in, and Stop is warned about it", { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ivac-latest-otp-"));
  const port = 4910 + Math.floor(Math.random() * 80);
  const base = `http://127.0.0.1:${port}`;
  await writeFile(path.join(dir, "runner.mjs"), runner(pathToFileURL(path.join(ROOT, "src", "panel-bridge.js")).href));
  await writeFile(path.join(dir, "credentials.json"), JSON.stringify({ user1: { contactNumber: "01700000001", password: "test-pw" } }));
  await mkdir(path.join(dir, "doc_file", "user1"), { recursive: true });
  await writeFile(path.join(dir, "doc_file", "user1", "01 PRIMARY.pdf"), "%PDF-1.4");
  const server = spawn(process.execPath, [path.join(ROOT, "src", "server.js")], {
    env: {
      ...process.env, IVAC_DATA_DIR: "", IVAC_CREDENTIALS: path.join(dir, "credentials.json"), IVAC_DOC_ROOT: path.join(dir, "doc_file"),
      IVAC_PANEL_PORT: String(port), IVAC_PANEL_NO_OPEN: "1", IVAC_RUNNER: path.join(dir, "runner.mjs"), IVAC_STAGGER_SECONDS: "0",
    },
    stdio: "ignore",
  });
  const post = (url, body = {}) => fetch(`${base}${url}`, { method: "POST", headers: { "content-type": "application/json", "x-ivac-panel": "1" }, body: JSON.stringify(body) }).then((r) => r.json());
  const account = async () => (await fetch(`${base}/api/state`).then((r) => r.json())).accounts.find((a) => a.name === "user1");
  const sms = (message, extra = {}) => post("/api/sms/incoming", { to: "01700000001", message, ...extra });
  const answer = async (text) => {
    const { question } = await waitFor(async () => { const a = await account(); return a.question?.text === text && a; }, text);
    await post("/api/accounts/user1/answer", { id: question.id, text: "yes" });
  };
  const got = async () => (await account()).logs.filter((entry) => /^got /.test(entry.text)).map((entry) => entry.text);
  try {
    await waitFor(() => fetch(`${base}/api/state`).then((r) => r.ok), "server");
    await post("/api/accounts/user1/start");
    await waitFor(async () => (await account()).question, "first sign-in");
    assert.equal((await account()).unusedOtp, false);
    await sms("Your OTP is 111111");
    assert.equal((await account()).unusedOtp, true, "Stop would waste this OTP");

    await answer("second sign-in?");
    await waitFor(async () => (await account()).question?.text === "ask for the OTP?", "second sign-in");
    assert.equal((await account()).unusedOtp, false, "the new sign-in made the old OTP useless");
    await answer("ask for the OTP?");
    await waitFor(async () => (await account()).needsOtp, "OTP request");
    // Forwarded late: the phone received it long before this sign-in.
    await sms("Your OTP is 222222", { receivedAt: Date.now() - 5 * 60_000 });
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.deepEqual(await got(), [], "no OTP of the earlier sign-in is used");

    await sms("Your OTP is 333333");
    await waitFor(async () => (await got()).length, "the new OTP");
    assert.deepEqual(await got(), ["got 333333"]);
  } finally {
    server.kill();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
