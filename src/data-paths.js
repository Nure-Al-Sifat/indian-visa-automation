// Where account data lives.
//
// By default everything sits in the project folder (as before). On a server,
// set IVAC_DATA_DIR (for example /data) to a persistent volume so accounts,
// Webfile PDFs, SMS, saved sessions and logs survive a redeploy:
//   <data>/credentials.json, <data>/doc_file/, <data>/sms/, <data>/sms-tokens.json,
//   <data>/panel-settings.json, <data>/sessions/, <data>/logs/, <data>/user-data/
// The older single-path variables (IVAC_CREDENTIALS, IVAC_DOC_ROOT,
// IVAC_SESSIONS_ROOT, IVAC_LOGS_ROOT) still work and win over IVAC_DATA_DIR.
import { existsSync, readFileSync } from "node:fs";
import { cp, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const fromEnv = (name) => (process.env[name] || "").trim();

// True only when IVAC_DATA_DIR is set (the one case where accounts are copied over).
export const DATA_DIR_FROM_ENV = Boolean(fromEnv("IVAC_DATA_DIR"));
export const DATA_DIR = fromEnv("IVAC_DATA_DIR")
  ? path.resolve(fromEnv("IVAC_DATA_DIR"))
  : fromEnv("IVAC_CREDENTIALS")
    ? path.dirname(path.resolve(fromEnv("IVAC_CREDENTIALS")))
    : PROJECT_ROOT;
export const CREDENTIALS_PATH = fromEnv("IVAC_CREDENTIALS") ? path.resolve(fromEnv("IVAC_CREDENTIALS")) : path.join(DATA_DIR, "credentials.json");
export const DOC_ROOT = fromEnv("IVAC_DOC_ROOT") ? path.resolve(fromEnv("IVAC_DOC_ROOT")) : path.join(DATA_DIR, "doc_file");
export const SESSIONS_ROOT = fromEnv("IVAC_SESSIONS_ROOT") ? path.resolve(fromEnv("IVAC_SESSIONS_ROOT")) : path.join(DATA_DIR, "sessions");
export const LOGS_ROOT = fromEnv("IVAC_LOGS_ROOT") ? path.resolve(fromEnv("IVAC_LOGS_ROOT")) : path.join(DATA_DIR, "logs");
export const USER_DATA_ROOT = path.join(DATA_DIR, "user-data");

export const IS_CONTAINER = existsSync("/.dockerenv") || Boolean(process.env.DOCKER_CONTAINER || process.env.KUBERNETES_SERVICE_HOST);

// What is copied from the project folder the first time IVAC_DATA_DIR is used
// (logs and browser profiles are left behind: large and not needed).
const CARRY_OVER = ["credentials.json", "doc_file", "sms", "sms-tokens.json", "panel-settings.json", "custom-rules.json", "sessions"];

async function hasAccounts(file) {
  try {
    const json = JSON.parse(await readFile(file, "utf8"));
    return Boolean(json && typeof json === "object" && Object.keys(json).length);
  } catch {
    return false;
  }
}

// First start with IVAC_DATA_DIR: if the data folder has no accounts yet but
// the project folder does, copy them across (nothing is moved or deleted).
// Returns the list of copied items.
export async function carryOverIntoDataDir({ from = PROJECT_ROOT, to = DATA_DIR } = {}) {
  if (path.resolve(from) === path.resolve(to)) return [];
  if (await hasAccounts(path.join(to, "credentials.json"))) return [];
  if (!(await hasAccounts(path.join(from, "credentials.json")))) return [];
  const copied = [];
  for (const item of CARRY_OVER) {
    const source = path.join(from, item);
    if (!(await stat(source).catch(() => null))) continue;
    await cp(source, path.join(to, item), { recursive: true, force: item === "credentials.json", errorOnExist: false });
    copied.push(item);
  }
  return copied;
}

// Whether account data survives a redeploy. Outside a container it is the
// computer's own disk (true). In a container, the accounts file and the PDF
// folder must each sit on a mounted volume (a volume on the whole data
// folder, or one per path); /proc/self/mountinfo lists the mount points.
export function storageInfo({
  dataDir = DATA_DIR,
  paths = [CREDENTIALS_PATH, DOC_ROOT],
  container = IS_CONTAINER,
  mountInfo = null,
} = {}) {
  if (!container) return { dataDir, container: false, persistent: true, mounts: [] };
  let text = mountInfo;
  if (text === null) {
    try {
      text = readFileSync("/proc/self/mountinfo", "utf8");
    } catch {
      return { dataDir, container: true, persistent: null, mounts: [] };
    }
  }
  const points = text.split("\n").map((line) => line.split(" ")[4]).filter((point) => point && point !== "/");
  const mountFor = (target) => {
    const wanted = path.posix.resolve(String(target).replace(/\\/g, "/"));
    let best = null;
    for (const point of points) {
      if ((wanted === point || wanted.startsWith(`${point}/`)) && (!best || point.length > best.length)) best = point;
    }
    return best;
  };
  const mounts = paths.map(mountFor);
  return { dataDir, container: true, persistent: mounts.every(Boolean), mounts: [...new Set(mounts.filter(Boolean))] };
}
