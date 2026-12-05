import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { LightNodeClient, buildBangladeshTimezoneUserData, isBangladeshRegion } from "../src/lightnode.js";

test("buildBangladeshTimezoneUserData sets Asia/Dhaka on Linux and Bangladesh Standard Time on Windows", () => {
  const linux = buildBangladeshTimezoneUserData({ isWindows: false });
  assert.match(linux, /timedatectl set-timezone Asia\/Dhaka/);
  assert.match(linux, /TZ=Asia\/Dhaka/);

  const win = buildBangladeshTimezoneUserData({ isWindows: true });
  assert.match(win, /Bangladesh Standard Time/);
});

test("isBangladeshRegion matches Dhaka / BD regions and rejects others", () => {
  assert.equal(isBangladeshRegion({ regionCode: "bd-dhaka", regionName: "Bangladesh - Dhaka" }), true);
  assert.equal(isBangladeshRegion({ regionCode: "us-east-1", regionName: "Virginia" }), false);
});

test("LightNodeClient tests connection, enforces Bangladesh region, and creates multiple VPS with Asia/Dhaka timezone", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "lightnode-test-"));
  const calls = [];
  let taskCounter = 0;

  const mockFetch = async (url, opts) => {
    calls.push({ url, method: opts.method, headers: opts.headers, body: opts.body ? JSON.parse(opts.body) : null });
    const parsed = new URL(url);
    assert.equal(opts.headers["x-open-token"], "ln-secret-token-12345");

    if (parsed.pathname === "/region/list") {
      return new Response(
        JSON.stringify({
          code: 0,
          data: [
            { regionCode: "sg-1", regionName: "Singapore" },
            { regionCode: "bd-dhaka", regionName: "Bangladesh - Dhaka", zones: [{ zoneCode: "bd-dhaka-a" }] },
          ],
        }),
        { status: 200 },
      );
    }
    if (parsed.pathname === "/package/list") {
      assert.equal(parsed.searchParams.get("regionCode"), "bd-dhaka");
      return new Response(
        JSON.stringify({ code: 0, data: [{ packageCode: "bd-2c4g", packageName: "2 vCPU / 4GB NVMe" }] }),
        { status: 200 },
      );
    }
    if (parsed.pathname === "/image/list") {
      assert.equal(parsed.searchParams.get("regionCode"), "bd-dhaka");
      return new Response(
        JSON.stringify({ code: 0, data: [{ imageResourceUUID: "img-ubuntu-24", imageName: "Ubuntu 24.04 LTS" }] }),
        { status: 200 },
      );
    }
    if (parsed.pathname === "/instance/list") {
      return new Response(JSON.stringify({ code: 0, data: [] }), { status: 200 });
    }
    if (parsed.pathname === "/instance/create") {
      taskCounter += 1;
      return new Response(
        JSON.stringify({ code: 0, data: { asyncTaskUUID: `task-${taskCounter}` } }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ code: 404, message: "Not found" }), { status: 404 });
  };

  try {
    const client = new LightNodeClient({
      configPath: path.join(dir, "lightnode.json"),
      baseUrl: "https://openapi.lightnode.com",
      fetchImpl: mockFetch,
    });

    const saved = await client.saveApiKey("ln-secret-token-12345");
    assert.equal(saved.configured, true);
    assert.equal(saved.maskedKey, "ln-s...2345");

    const testRes = await client.testConnection();
    assert.equal(testRes.ok, true);
    assert.equal(testRes.region.regionCode, "bd-dhaka");
    assert.equal(testRes.timezone, "Asia/Dhaka");
    assert.equal(testRes.packages.length, 1);
    assert.equal(testRes.images.length, 1);

    // Reject non-Bangladesh region
    await assert.rejects(
      () =>
        client.createMultipleVps({
          count: 1,
          regionCode: "sg-1",
          packageCode: "bd-2c4g",
          imageResourceUUID: "img-ubuntu-24",
          password: "StrongPass123@",
        }),
      /Only Bangladesh region/,
    );

    // Create 3 Bangladesh VPS instances
    const created = await client.createMultipleVps({
      count: 3,
      namePrefix: "ivac-bd",
      packageCode: "bd-2c4g",
      imageResourceUUID: "img-ubuntu-24",
      password: "StrongPass123@",
    });
    assert.equal(created.ok, true);
    assert.equal(created.requested, 3);
    assert.equal(created.succeeded, 3);
    assert.equal(created.failed, 0);
    assert.equal(created.results.length, 3);

    const createCalls = calls.filter((c) => c.url.endsWith("/instance/create"));
    assert.equal(createCalls.length, 3);
    for (const c of createCalls) {
      assert.equal(c.body.packageConfig.regionCode, "bd-dhaka");
      assert.equal(c.body.packageConfig.zoneCode, "bd-dhaka-a");
      assert.equal(c.body.packageConfig.timezone, "Asia/Dhaka");
      const decodedUserData = Buffer.from(c.body.packageConfig.userData, "base64").toString("utf8");
      assert.match(decodedUserData, /Asia\/Dhaka/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
