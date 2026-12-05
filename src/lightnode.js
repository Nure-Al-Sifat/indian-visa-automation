import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

const DEFAULT_BASE_URL = "https://openapi.lightnode.com";

export function buildBangladeshTimezoneUserData({ isWindows = false } = {}) {
  if (isWindows) {
    return [
      "<powershell>",
      'tzutil /s "Bangladesh Standard Time"',
      "[Environment]::SetEnvironmentVariable('TZ', 'Asia/Dhaka', 'Machine')",
      "</powershell>",
    ].join("\n");
  }
  return [
    "#!/bin/bash",
    "set -e",
    "if command -v timedatectl >/dev/null 2>&1; then",
    "  timedatectl set-timezone Asia/Dhaka || true",
    "fi",
    "if [ -f /usr/share/zoneinfo/Asia/Dhaka ]; then",
    "  ln -sf /usr/share/zoneinfo/Asia/Dhaka /etc/localtime || true",
    '  echo "Asia/Dhaka" > /etc/timezone || true',
    "fi",
    'grep -q "^TZ=" /etc/environment 2>/dev/null || echo "TZ=Asia/Dhaka" >> /etc/environment',
  ].join("\n");
}

export function isBangladeshRegion(region) {
  if (!region || typeof region !== "object") return false;
  const hay = [
    region.regionCode,
    region.regionName,
    region.name,
    region.country,
    region.countryCode,
    region.city,
    region.location,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return /\b(bd|bgd|dac)\b/.test(hay) || hay.includes("bangladesh") || hay.includes("dhaka") || hay.startsWith("bd-");
}

export function maskApiKey(key) {
  const s = String(key || "").trim();
  if (!s) return "";
  if (s.length <= 8) return "*".repeat(s.length);
  return `${s.slice(0, 4)}...${s.slice(-4)}`;
}

export class LightNodeClient {
  constructor({ configPath, baseUrl = process.env.LIGHTNODE_API_BASE || DEFAULT_BASE_URL, fetchImpl = fetch } = {}) {
    this.configPath = configPath;
    this.baseUrl = String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.fetchImpl = fetchImpl;
    this.apiKey = process.env.LIGHTNODE_API_KEY || "";
  }

  async load() {
    if (!this.configPath) return;
    try {
      const raw = await readFile(this.configPath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.apiKey === "string" && parsed.apiKey.trim()) {
        this.apiKey = parsed.apiKey.trim();
      }
    } catch (err) {
      if (err.code !== "ENOENT") {
        console.warn(`lightnode.json could not be read: ${err.message}`);
      }
    }
  }

  async saveApiKey(apiKey) {
    const clean = String(apiKey || "").trim();
    if (!clean) throw new Error("LightNode API Key is required.");
    this.apiKey = clean;
    if (this.configPath) {
      await mkdir(path.dirname(this.configPath), { recursive: true });
      const tmp = `${this.configPath}.tmp`;
      await writeFile(tmp, `${JSON.stringify({ apiKey: clean, updatedAt: new Date().toISOString() }, null, 2)}\n`, "utf8");
      await rename(tmp, this.configPath);
    }
    return { configured: true, maskedKey: maskApiKey(clean) };
  }

  status() {
    return {
      configured: Boolean(this.apiKey),
      maskedKey: maskApiKey(this.apiKey),
      baseUrl: this.baseUrl,
      requiredRegion: "Bangladesh (Dhaka)",
      requiredTimezone: "Asia/Dhaka",
    };
  }

  async request(method, endpoint, { query, body, apiKeyOverride } = {}) {
    const token = String(apiKeyOverride || this.apiKey || "").trim();
    if (!token) {
      throw new Error("LightNode API Key is not configured. Save or enter your API Key first.");
    }
    const url = new URL(`${this.baseUrl}${endpoint}`);
    if (query && typeof query === "object") {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
      }
    }
    const res = await this.fetchImpl(url.toString(), {
      method,
      headers: {
        "x-open-token": token,
        "content-type": "application/json",
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`LightNode API returned invalid JSON (HTTP ${res.status}): ${text.slice(0, 160)}`);
    }
    const errCode = json?.code;
    const isErrCode = errCode !== undefined && errCode !== 0 && errCode !== 200 && errCode !== "0" && errCode !== "200" && errCode !== "SUCCESS";
    if (!res.ok || json?.success === false || isErrCode) {
      const msg = json?.message || json?.msg || json?.error || `LightNode API HTTP ${res.status}`;
      throw new Error(msg);
    }
    return json?.data !== undefined ? json.data : json;
  }

  async listRegions(apiKeyOverride) {
    const data = await this.request("GET", "/region/list", { apiKeyOverride });
    const list = Array.isArray(data) ? data : Array.isArray(data?.list) ? data.list : Array.isArray(data?.regions) ? data.regions : [];
    return list;
  }

  async findBangladeshRegion(apiKeyOverride) {
    const regions = await this.listRegions(apiKeyOverride);
    const bd = regions.find(isBangladeshRegion);
    if (!bd) {
      throw new Error("Bangladesh (Dhaka) region was not found in your LightNode region list.");
    }
    const regionCode = bd.regionCode || bd.code || bd.id;
    const zones = Array.isArray(bd.zones) ? bd.zones : Array.isArray(bd.zoneList) ? bd.zoneList : [];
    const firstZone = zones[0];
    const zoneCode =
      bd.zoneCode ||
      (typeof firstZone === "string" ? firstZone : firstZone?.zoneCode || firstZone?.code) ||
      `${regionCode}-a`;
    return {
      ...bd,
      regionCode,
      zoneCode,
      label: bd.regionName || bd.name || "Bangladesh (Dhaka)",
    };
  }

  async listPackages(regionCode, apiKeyOverride) {
    const data = await this.request("GET", "/package/list", { query: { regionCode }, apiKeyOverride });
    return Array.isArray(data) ? data : Array.isArray(data?.list) ? data.list : Array.isArray(data?.packages) ? data.packages : [];
  }

  async listImages(regionCode, apiKeyOverride) {
    const data = await this.request("GET", "/image/list", { query: { regionCode }, apiKeyOverride });
    return Array.isArray(data) ? data : Array.isArray(data?.list) ? data.list : Array.isArray(data?.images) ? data.images : [];
  }

  async listInstances(apiKeyOverride) {
    const data = await this.request("GET", "/instance/list", { apiKeyOverride });
    return Array.isArray(data) ? data : Array.isArray(data?.list) ? data.list : Array.isArray(data?.instances) ? data.instances : [];
  }

  async getAsyncTask(asyncTaskUUID, apiKeyOverride) {
    return this.request("GET", "/asynctask/getResult", { query: { asyncTaskUUID }, apiKeyOverride });
  }

  async testConnection(apiKeyOverride) {
    const bdRegion = await this.findBangladeshRegion(apiKeyOverride);
    const [packages, images, instances] = await Promise.all([
      this.listPackages(bdRegion.regionCode, apiKeyOverride),
      this.listImages(bdRegion.regionCode, apiKeyOverride),
      this.listInstances(apiKeyOverride).catch(() => []),
    ]);
    return {
      ok: true,
      region: bdRegion,
      timezone: "Asia/Dhaka",
      packages,
      images,
      instances,
    };
  }

  async createMultipleVps({
    count = 1,
    namePrefix = "ivac-bd",
    packageCode,
    imageResourceUUID,
    password,
    regionCode,
    zoneCode,
    sshKeyUUID = null,
    firewallUUID = undefined,
    isWindows = false,
    apiKeyOverride,
  }) {
    const qty = Math.max(1, Math.min(20, Math.floor(Number(count) || 1)));
    const bdRegion = await this.findBangladeshRegion(apiKeyOverride);
    if (regionCode && regionCode !== bdRegion.regionCode) {
      throw new Error(`Only Bangladesh region (${bdRegion.regionCode}) is permitted.`);
    }
    const targetRegion = bdRegion.regionCode;
    const targetZone = zoneCode || bdRegion.zoneCode;
    if (!packageCode) throw new Error("Package / plan is required.");
    if (!imageResourceUUID) throw new Error("OS Image is required.");
    if (!password || String(password).length < 8) {
      throw new Error("Root/Admin password must be at least 8 characters (uppercase, lowercase, number, special char).");
    }

    const userData = Buffer.from(buildBangladeshTimezoneUserData({ isWindows }), "utf8").toString("base64");
    const cleanPrefix = String(namePrefix || "ivac-bd").trim().replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 32) || "ivac-bd";
    const stamp = Date.now().toString(36).slice(-4);

    const results = [];
    for (let i = 1; i <= qty; i += 1) {
      const instanceName = qty === 1 ? `${cleanPrefix}-${stamp}` : `${cleanPrefix}-${stamp}-${i}`;
      const packageConfig = {
        packageCode,
        regionCode: targetRegion,
        zoneCode: targetZone,
        instanceName,
        imageResourceUUID,
        sshKeyUUID: sshKeyUUID || null,
        password,
        userData,
        timezone: "Asia/Dhaka",
        ...(firewallUUID ? { firewallUUID } : {}),
      };
      try {
        const res = await this.request("POST", "/instance/create", {
          body: { packageConfig },
          apiKeyOverride,
        });
        results.push({
          ok: true,
          index: i,
          instanceName,
          regionCode: targetRegion,
          zoneCode: targetZone,
          timezone: "Asia/Dhaka",
          asyncTaskUUID: res?.asyncTaskUUID || res?.taskId || null,
          raw: res,
        });
      } catch (err) {
        results.push({
          ok: false,
          index: i,
          instanceName,
          regionCode: targetRegion,
          timezone: "Asia/Dhaka",
          error: err.message,
        });
      }
    }

    return {
      ok: results.some((r) => r.ok),
      requested: qty,
      succeeded: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      region: bdRegion,
      timezone: "Asia/Dhaka",
      results,
    };
  }
}
