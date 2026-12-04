import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PortalUserStore, hashPassword, verifyPassword } from "../src/portal-users.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("PortalUserStore hashes passwords, authenticates users, and tracks account ownership", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ivac-users-unit-"));
  try {
    const hash = hashPassword("secret123");
    assert.equal(verifyPassword("secret123", hash), true);
    assert.equal(verifyPassword("wrong", hash), false);

    const store = new PortalUserStore(path.join(dir, "portal-users.json"));
    await store.load();
    await store.createUser({ username: "alice", password: "pass-alice" });
    await store.setAccountOwner("visa-1", "alice");

    assert.ok(store.authenticateUser("alice", "pass-alice"));
    assert.equal(store.authenticateUser("alice", "bad"), null);
    assert.equal(store.getAccountOwner("visa-1"), "alice");

    const reloaded = new PortalUserStore(path.join(dir, "portal-users.json"));
    await reloaded.load();
    assert.ok(reloaded.authenticateUser("alice", "pass-alice"));
    assert.equal(reloaded.getAccountOwner("visa-1"), "alice");

    await reloaded.updateUser("alice", { disabled: true });
    assert.equal(reloaded.authenticateUser("alice", "pass-alice"), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("User Portal (/user) isolates user accounts while Admin Panel (/) sees all accounts and enforces IVAC_ADMIN_PASSWORD", { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ivac-users-srv-"));
  const port = 4690 + Math.floor(Math.random() * 100);
  const base = `http://127.0.0.1:${port}`;
  const credentials = path.join(dir, "credentials.json");
  await writeFile(credentials, "{}\n");

  const child = spawn(process.execPath, [path.join(ROOT, "src", "server.js")], {
    env: {
      ...process.env,
      IVAC_PANEL_PORT: String(port),
      IVAC_ADMIN_PASSWORD: "admin-secret-99",
      IVAC_CREDENTIALS: credentials,
      IVAC_DOC_ROOT: path.join(dir, "doc_file"),
      IVAC_PANEL_NO_OPEN: "1",
      IVAC_STAGGER_SECONDS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const apiCall = async (method, reqPath, body, cookie = "") => {
    const headers = { "x-ivac-panel": "1" };
    if (cookie) headers.cookie = cookie;
    let payload = body;
    if (body && !(body instanceof FormData)) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${base}${reqPath}`, { method, headers, body: payload });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, body: data, setCookie: res.headers.get("set-cookie") || "" };
  };

  try {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const ok = await fetch(`${base}/api/admin/auth`).then((r) => r.ok).catch(() => false);
      if (ok) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    // 1. User page is served at /user
    const userPage = await fetch(`${base}/user`).then((r) => r.text());
    assert.match(userPage, /IVAC User Portal/);

    // 2. Unauthenticated request to Admin /api/state is blocked (401)
    const unauthState = await apiCall("GET", "/api/state");
    assert.equal(unauthState.status, 401);

    // 3. Admin signs in and creates two portal users
    const adminLogin = await apiCall("POST", "/api/admin/login", { password: "admin-secret-99" });
    assert.equal(adminLogin.status, 200);
    const adminCookie = adminLogin.setCookie.split(";")[0];

    assert.equal((await apiCall("POST", "/api/admin/users", { username: "clientA", password: "passA" }, adminCookie)).status, 200);
    assert.equal((await apiCall("POST", "/api/admin/users", { username: "clientB", password: "passB" }, adminCookie)).status, 200);

    // 4. clientA logs in and uploads an account + PDF
    const loginA = await apiCall("POST", "/api/user/login", { username: "clientA", password: "passA" });
    assert.equal(loginA.status, 200);
    const cookieA = loginA.setCookie.split(";")[0];

    const form = new FormData();
    form.append("name", "clientA-visa1");
    form.append("contactNumber", "01711111111");
    form.append("password", "ivacPass1");
    form.append("files", new Blob(["%PDF-1.4 mock"], { type: "application/pdf" }), "applicant.pdf");

    const uploadRes = await apiCall("POST", "/api/user/accounts", form, cookieA);
    assert.equal(uploadRes.status, 200);
    assert.equal(uploadRes.body.account.name, "clientA-visa1");

    // 5. clientA sees their account, but CANNOT access Admin /api/state
    const stateA = await apiCall("GET", "/api/user/state", null, cookieA);
    assert.equal(stateA.status, 200);
    assert.equal(stateA.body.accounts.length, 1);
    assert.equal((await apiCall("GET", "/api/state", null, cookieA)).status, 401);

    // 6. clientB logs in: sees 0 accounts and cannot delete/modify clientA's account
    const loginB = await apiCall("POST", "/api/user/login", { username: "clientB", password: "passB" });
    const cookieB = loginB.setCookie.split(";")[0];
    const stateB = await apiCall("GET", "/api/user/state", null, cookieB);
    assert.equal(stateB.body.accounts.length, 0);
    assert.equal((await apiCall("DELETE", "/api/user/accounts/clientA-visa1", null, cookieB)).status, 404);

    // 7. Admin sees clientA-visa1 in the main Admin Panel with owner: "clientA"
    const adminState = await apiCall("GET", "/api/state", null, adminCookie);
    assert.equal(adminState.status, 200);
    const found = adminState.body.accounts.find((a) => a.name === "clientA-visa1");
    assert.ok(found);
    assert.equal(found.owner, "clientA");
  } finally {
    child.kill("SIGTERM");
    await new Promise((r) => child.once("exit", r));
    await rm(dir, { recursive: true, force: true });
  }
});
