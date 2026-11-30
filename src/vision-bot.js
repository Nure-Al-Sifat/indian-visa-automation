import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { PNG } from "pngjs";

const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);

let cvPromise = null;
let tesseractPromise = null;
let xlsxLib = null;

function getXlsx() {
  if (!xlsxLib) {
    xlsxLib = require("xlsx");
  }
  return xlsxLib;
}

async function getTesseract() {
  if (!tesseractPromise) {
    tesseractPromise = import("tesseract.js").then((m) => m.default || m);
  }
  return tesseractPromise;
}

/**
 * Lazily load and cache the @techstark/opencv-js WASM/JS runtime.
 */
export async function getOpenCv() {
  if (!cvPromise) {
    cvPromise = import("@techstark/opencv-js").then(async (mod) => {
      const cv = mod.default || mod;
      if (typeof cv.then === "function") {
        return await cv;
      }
      return cv;
    });
  }
  return cvPromise;
}

/**
 * Resolve an image input (Buffer, file path string, or { buffer }) into a PNG Buffer.
 */
export async function loadImageBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (typeof input === "string") return await readFile(input);
  if (input && Buffer.isBuffer(input.buffer)) return input.buffer;
  throw new TypeError("Expected an image Buffer, file path string, or { buffer } object.");
}

/**
 * Crop a PNG buffer to { x, y, width, height }, clamped to image bounds.
 */
export function cropPngBuffer(pngBuffer, region) {
  if (!region) return pngBuffer;
  const src = PNG.sync.read(pngBuffer);
  const x = Math.max(0, Math.min(src.width - 1, Math.round(region.x || 0)));
  const y = Math.max(0, Math.min(src.height - 1, Math.round(region.y || 0)));
  const width = Math.max(1, Math.min(src.width - x, Math.round(region.width || src.width - x)));
  const height = Math.max(1, Math.min(src.height - y, Math.round(region.height || src.height - y)));

  const dst = new PNG({ width, height });
  PNG.bitblt(src, dst, x, y, width, height, 0, 0);
  return PNG.sync.write(dst);
}

/**
 * Run a PowerShell script encoded in UTF-16LE base64 to avoid quoting issues.
 */
async function runPowerShell(script, timeoutMs = 15_000) {
  if (process.platform !== "win32") {
    throw new Error(`OS-level Windows control is only supported on win32 (current: ${process.platform}).`);
  }
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    { timeout: timeoutMs, windowsHide: true },
  );
  return stdout.trim();
}

/**
 * 1. Screen Reading (Computer Vision):
 * Capture a screenshot of the OS desktop (or a Patchright Page if options.page is provided).
 * Returns { buffer, width, height, path }.
 */
export async function captureScreen(options = {}) {
  const { page = null, fullPage = false, region = null, outputPath = null } = options;

  let buffer;
  if (page && typeof page.screenshot === "function") {
    buffer = await page.screenshot({ type: "png", fullPage: Boolean(fullPage) });
    if (region) {
      buffer = cropPngBuffer(buffer, region);
    }
    if (outputPath) {
      await mkdir(path.dirname(outputPath), { recursive: true });
      await writeFile(outputPath, buffer);
    }
  } else {
    const targetPath =
      outputPath || path.join(os.tmpdir(), `ivac-screen-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`);
    await mkdir(path.dirname(targetPath), { recursive: true });

    const escapedPath = targetPath.replace(/'/g, "''");
    const regionBlock = region
      ? `
$x = ${Math.round(region.x || 0)}
$y = ${Math.round(region.y || 0)}
$w = ${Math.max(1, Math.round(region.width || 1))}
$h = ${Math.max(1, Math.round(region.height || 1))}
`
      : `
$bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
$x = $bounds.X
$y = $bounds.Y
$w = $bounds.Width
$h = $bounds.Height
`;

    const ps = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
${regionBlock}
$bmp = New-Object System.Drawing.Bitmap($w, $h)
$gfx = [System.Drawing.Graphics]::FromImage($bmp)
$gfx.CopyFromScreen($x, $y, 0, 0, $bmp.Size)
$bmp.Save('${escapedPath}', [System.Drawing.Imaging.ImageFormat]::Png)
$gfx.Dispose()
$bmp.Dispose()
`;
    await runPowerShell(ps);
    buffer = await readFile(targetPath);
    if (!outputPath) {
      await unlink(targetPath).catch(() => {});
    }
  }

  const decoded = PNG.sync.read(buffer);
  return {
    buffer,
    width: decoded.width,
    height: decoded.height,
    path: outputPath || null,
  };
}

function pngBufferToGrayMat(cv, pngBuffer) {
  const png = PNG.sync.read(pngBuffer);
  const rgba = cv.matFromArray(png.height, png.width, cv.CV_8UC4, png.data);
  const gray = new cv.Mat();
  try {
    cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
  } finally {
    rgba.delete();
  }
  return { gray, width: png.width, height: png.height };
}

/**
 * 2. Element Finding (OpenCV):
 * Locate a template image (e.g. "Submit" button or "Name" input icon) inside a screenshot.
 * Returns { found, confidence, x, y, width, height, centerX, centerY, threshold }.
 */
export async function findTemplate(screenInput, templateInput, options = {}) {
  const threshold = options.threshold ?? 0.8;
  const region = options.region || null;
  const cv = await getOpenCv();

  let screenBuf = await loadImageBuffer(screenInput);
  let offsetX = 0;
  let offsetY = 0;
  if (region) {
    offsetX = Math.max(0, Math.round(region.x || 0));
    offsetY = Math.max(0, Math.round(region.y || 0));
    screenBuf = cropPngBuffer(screenBuf, region);
  }

  const templateBuf = await loadImageBuffer(templateInput);
  const { gray: screenGray, width: sW, height: sH } = pngBufferToGrayMat(cv, screenBuf);
  const { gray: templateGray, width: tW, height: tH } = pngBufferToGrayMat(cv, templateBuf);

  if (tW > sW || tH > sH) {
    screenGray.delete();
    templateGray.delete();
    return {
      found: false,
      confidence: 0,
      x: 0,
      y: 0,
      width: tW,
      height: tH,
      centerX: 0,
      centerY: 0,
      threshold,
      reason: `Template (${tW}x${tH}) is larger than search image (${sW}x${sH}).`,
    };
  }

  const result = new cv.Mat();
  try {
    const method = options.method ?? cv.TM_CCOEFF_NORMED;
    cv.matchTemplate(screenGray, templateGray, result, method);
    const minMax = cv.minMaxLoc(result);
    const isSqDiff = method === cv.TM_SQDIFF || method === cv.TM_SQDIFF_NORMED;
    const confidence = isSqDiff ? 1 - minMax.minVal : minMax.maxVal;
    const loc = isSqDiff ? minMax.minLoc : minMax.maxLoc;

    const x = loc.x + offsetX;
    const y = loc.y + offsetY;
    const centerX = Math.round(x + tW / 2);
    const centerY = Math.round(y + tH / 2);

    return {
      found: confidence >= threshold,
      confidence: Number(confidence.toFixed(4)),
      x,
      y,
      width: tW,
      height: tH,
      centerX,
      centerY,
      threshold,
    };
  } finally {
    screenGray.delete();
    templateGray.delete();
    result.delete();
  }
}

/**
 * Find all non-overlapping occurrences of a template above threshold, sorted by confidence descending.
 */
export async function findAllTemplates(screenInput, templateInput, options = {}) {
  const threshold = options.threshold ?? 0.8;
  const maxMatches = options.maxMatches ?? 10;
  const region = options.region || null;
  const cv = await getOpenCv();

  let screenBuf = await loadImageBuffer(screenInput);
  let offsetX = 0;
  let offsetY = 0;
  if (region) {
    offsetX = Math.max(0, Math.round(region.x || 0));
    offsetY = Math.max(0, Math.round(region.y || 0));
    screenBuf = cropPngBuffer(screenBuf, region);
  }

  const templateBuf = await loadImageBuffer(templateInput);
  const { gray: screenGray, width: sW, height: sH } = pngBufferToGrayMat(cv, screenBuf);
  const { gray: templateGray, width: tW, height: tH } = pngBufferToGrayMat(cv, templateBuf);

  if (tW > sW || tH > sH) {
    screenGray.delete();
    templateGray.delete();
    return [];
  }

  const result = new cv.Mat();
  try {
    cv.matchTemplate(screenGray, templateGray, result, cv.TM_CCOEFF_NORMED);
    const rows = result.rows;
    const cols = result.cols;
    const data = result.data32F;

    const candidates = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const score = data[r * cols + c];
        if (score >= threshold) {
          candidates.push({ x: c, y: r, confidence: score });
        }
      }
    }

    candidates.sort((a, b) => b.confidence - a.confidence);
    const minDistX = Math.max(1, Math.floor(tW * 0.6));
    const minDistY = Math.max(1, Math.floor(tH * 0.6));
    const matches = [];

    for (const cand of candidates) {
      const overlaps = matches.some(
        (m) => Math.abs(m.rawX - cand.x) < minDistX && Math.abs(m.rawY - cand.y) < minDistY,
      );
      if (overlaps) continue;
      const x = cand.x + offsetX;
      const y = cand.y + offsetY;
      matches.push({
        rawX: cand.x,
        rawY: cand.y,
        found: true,
        confidence: Number(cand.confidence.toFixed(4)),
        x,
        y,
        width: tW,
        height: tH,
        centerX: Math.round(x + tW / 2),
        centerY: Math.round(y + tH / 2),
      });
      if (matches.length >= maxMatches) break;
    }

    return matches.map(({ rawX, rawY, ...rest }) => rest);
  } finally {
    screenGray.delete();
    templateGray.delete();
    result.delete();
  }
}

export const DEFAULT_SUCCESS_KEYWORDS = [
  "success",
  "successfully",
  "submitted",
  "confirmed",
  "saved",
  "thank you",
  "completed",
  "approved",
  "booked",
  "otp sent",
  "verified",
];

export const DEFAULT_ERROR_KEYWORDS = [
  "error",
  "failed",
  "invalid",
  "required",
  "too many requests",
  "try again",
  "session expired",
  "blocked",
  "not found",
  "unable to",
  "denied",
  "timeout",
  "wrong",
];

/**
 * 3. Text Recognition (OCR):
 * Extract text from an image (or cropped region) using Tesseract.js.
 */
export async function recognizeText(imageInput, options = {}) {
  const { region = null, lang = "eng" } = options;
  let buffer = await loadImageBuffer(imageInput);
  if (region) {
    buffer = cropPngBuffer(buffer, region);
  }
  const result = await (await getTesseract()).recognize(buffer, lang);
  const text = (result?.data?.text || "").trim();
  const confidence = result?.data?.confidence ?? 0;
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return { text, confidence, lines };
}

/**
 * Classify OCR text to determine whether a popup/message indicates success or an error.
 */
export function classifyOcrText(text, options = {}) {
  const normalized = String(text || "").toLowerCase();
  const successKeywords = (options.successKeywords || DEFAULT_SUCCESS_KEYWORDS).map((k) => k.toLowerCase());
  const errorKeywords = (options.errorKeywords || DEFAULT_ERROR_KEYWORDS).map((k) => k.toLowerCase());

  const matchedSuccess = successKeywords.filter((kw) => normalized.includes(kw));
  const matchedError = errorKeywords.filter((kw) => normalized.includes(kw));

  let status = "unknown";
  if (matchedError.length > 0 && (matchedSuccess.length === 0 || !options.preferSuccess)) {
    status = "error";
  } else if (matchedSuccess.length > 0) {
    status = "success";
  }

  return {
    status,
    matchedSuccess,
    matchedError,
    text: String(text || "").trim(),
  };
}

/**
 * Run OCR on a screenshot (or region) and classify whether the operation succeeded or failed.
 */
export async function analyzeScreenStatus(imageInput, options = {}) {
  const ocr = await recognizeText(imageInput, options);
  const classification = classifyOcrText(ocr.text, options);
  return {
    ...classification,
    confidence: ocr.confidence,
    lines: ocr.lines,
  };
}

/**
 * 4. OS-level Control (Mouse & Keyboard):
 * Move the OS mouse cursor to (x, y).
 */
export async function moveMouse(x, y) {
  const tx = Math.round(x);
  const ty = Math.round(y);
  const ps = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class WinMouse {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
}
"@
[WinMouse]::SetCursorPos(${tx}, ${ty}) | Out-Null
`;
  await runPowerShell(ps);
  return { x: tx, y: ty };
}

/**
 * Move the OS mouse cursor to (x, y) and click (left/right, single/double).
 */
export async function clickAt(x, y, options = {}) {
  const tx = Math.round(x);
  const ty = Math.round(y);
  const button = options.button === "right" ? "right" : "left";
  const doubleClick = Boolean(options.doubleClick);
  const delayMs = Math.max(0, Math.round(options.delayMs ?? 50));

  const downFlag = button === "right" ? "0x0008" : "0x0002";
  const upFlag = button === "right" ? "0x0010" : "0x0004";
  const clicks = doubleClick ? 2 : 1;

  const ps = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class WinClick {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, int dwExtraInfo);
}
"@
[WinClick]::SetCursorPos(${tx}, ${ty}) | Out-Null
Start-Sleep -Milliseconds ${delayMs}
for ($i = 0; $i -lt ${clicks}; $i++) {
  [WinClick]::mouse_event(${downFlag}, 0, 0, 0, 0)
  [WinClick]::mouse_event(${upFlag}, 0, 0, 0, 0)
  if ($i -lt ${clicks - 1}) { Start-Sleep -Milliseconds 60 }
}
`;
  await runPowerShell(ps);
  return { x: tx, y: ty, button, doubleClick };
}

const VIRTUAL_KEYS = {
  BACKSPACE: 0x08,
  TAB: 0x09,
  ENTER: 0x0d,
  RETURN: 0x0d,
  SHIFT: 0x10,
  CTRL: 0x11,
  ALT: 0x12,
  ESCAPE: 0x1b,
  ESC: 0x1b,
  SPACE: 0x20,
  LEFT: 0x25,
  UP: 0x26,
  RIGHT: 0x27,
  DOWN: 0x28,
  DELETE: 0x2e,
};

/**
 * Press a special key or Ctrl+Key combo (e.g. "ENTER", "TAB", "CTRL+A").
 */
export async function pressKey(keySpec) {
  const parts = String(keySpec || "")
    .toUpperCase()
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) throw new Error("Empty key specification.");

  const hasCtrl = parts.includes("CTRL") || parts.includes("CONTROL");
  const mainKey = parts.find((p) => p !== "CTRL" && p !== "CONTROL");
  if (!mainKey) throw new Error(`Invalid key specification: ${keySpec}`);

  let vk = VIRTUAL_KEYS[mainKey];
  if (!vk && mainKey.length === 1) {
    vk = mainKey.charCodeAt(0);
  }
  if (!vk) {
    throw new Error(`Unsupported key: ${keySpec}`);
  }

  const ps = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class WinKey {
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, int dwExtraInfo);
}
"@
${hasCtrl ? "[WinKey]::keybd_event(0x11, 0, 0, 0)" : ""}
[WinKey]::keybd_event(${vk}, 0, 0, 0)
Start-Sleep -Milliseconds 25
[WinKey]::keybd_event(${vk}, 0, 2, 0)
${hasCtrl ? "[WinKey]::keybd_event(0x11, 0, 2, 0)" : ""}
`;
  await runPowerShell(ps);
  return { key: keySpec };
}

/**
 * Type text at OS level using Win32 SendInput (KEYEVENTF_UNICODE) so any characters work reliably.
 */
export async function typeText(text, options = {}) {
  const value = String(text ?? "");
  if (options.clearFirst) {
    await pressKey("CTRL+A");
    await pressKey("BACKSPACE");
  }
  if (!value) return { typed: "" };

  const b64 = Buffer.from(value, "utf8").toString("base64");
  const delayMs = Math.max(0, Math.round(options.charDelayMs ?? 10));

  const ps = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class WinTyper {
  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public InputUnion u;
  }
  [StructLayout(LayoutKind.Explicit)]
  public struct InputUnion {
    [FieldOffset(0)] public KEYBDINPUT ki;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }
  [DllImport("user32.dll", SetLastError = true)]
  public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

  public static void TypeUnicodeChar(char c) {
    INPUT[] inputs = new INPUT[2];
    inputs[0].type = 1;
    inputs[0].u.ki.wScan = (ushort)c;
    inputs[0].u.ki.dwFlags = 0x0004; // KEYEVENTF_UNICODE
    inputs[1].type = 1;
    inputs[1].u.ki.wScan = (ushort)c;
    inputs[1].u.ki.dwFlags = 0x0004 | 0x0002; // KEYEVENTF_UNICODE | KEYEVENTF_KEYUP
    SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
  }
}
"@
$text = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}'))
foreach ($ch in $text.ToCharArray()) {
  [WinTyper]::TypeUnicodeChar($ch)
  if (${delayMs} -gt 0) { Start-Sleep -Milliseconds ${delayMs} }
}
`;
  await runPowerShell(ps, Math.max(15_000, value.length * (delayMs + 20) + 5000));
  return { typed: value };
}

/**
 * Read structured data from an Excel (.xlsx/.xls/.csv), JSON (.json), or text (.txt) file.
 * Returns { format, rows }.
 */
export async function readDataFile(filePath, options = {}) {
  if (!existsSync(filePath)) {
    throw new Error(`Data file not found: ${filePath}`);
  }
  const ext = path.extname(filePath).toLowerCase();

  if (ext === ".xlsx" || ext === ".xls" || ext === ".csv") {
    const XLSX = getXlsx();
    const workbook = XLSX.readFile(filePath);
    const sheetName = options.sheetName || workbook.SheetNames[0];
    if (!sheetName || !workbook.Sheets[sheetName]) {
      throw new Error(`Sheet "${sheetName}" not found in ${filePath}`);
    }
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: "" });
    return { format: ext.slice(1), sheetName, rows };
  }

  const raw = await readFile(filePath, "utf8");
  if (ext === ".json") {
    const parsed = JSON.parse(raw);
    return { format: "json", rows: Array.isArray(parsed) ? parsed : [parsed] };
  }

  // .txt or other plain text: support key=value / key: value blocks separated by "---" or blank lines, or line-by-line
  const lines = raw.split(/\r?\n/);
  const hasKv = lines.some((l) => /^\s*[^:=#\s][^:=]*\s*[:=]\s*.+$/.test(l));
  if (hasKv) {
    const rows = [];
    let current = {};
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed === "---") {
        if (Object.keys(current).length > 0) {
          rows.push(current);
          current = {};
        }
        continue;
      }
      if (trimmed.startsWith("#")) continue;
      const match = trimmed.match(/^([^:=]+?)\s*[:=]\s*(.*)$/);
      if (match) {
        current[match[1].trim()] = match[2].trim();
      }
    }
    if (Object.keys(current).length > 0) rows.push(current);
    return { format: "txt-kv", rows };
  }

  const rows = lines
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((text, idx) => ({ line: idx + 1, text }));
  return { format: "txt", rows };
}

/**
 * Execute a multi-step Vision + OpenCV + OCR + OS-level Control workflow.
 */
export async function runVisionWorkflow(steps = [], options = {}) {
  const { page = null, dryRun = false, dataRow = {} } = options;
  const results = [];
  let lastScreenshot = null;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const type = step.type;

    if (type === "capture") {
      lastScreenshot = await captureScreen({ page, region: step.region, outputPath: step.outputPath });
      results.push({ step: i, type, ok: true, width: lastScreenshot.width, height: lastScreenshot.height });
      continue;
    }

    if (type === "find_and_click" || type === "find_and_type") {
      const screen = step.refresh !== false || !lastScreenshot
        ? await captureScreen({ page, region: step.region })
        : lastScreenshot;
      lastScreenshot = screen;

      const match = await findTemplate(screen.buffer, step.template, {
        threshold: step.threshold ?? 0.8,
        region: step.region,
      });
      if (!match.found) {
        const entry = { step: i, type, ok: false, match };
        results.push(entry);
        if (step.stopOnMissing !== false) {
          return { ok: false, failedAt: i, results };
        }
        continue;
      }

      const targetX = match.centerX + (step.offsetX || 0);
      const targetY = match.centerY + (step.offsetY || 0);
      if (!dryRun) {
        await clickAt(targetX, targetY, { button: step.button, doubleClick: step.doubleClick });
      }

      let typed = null;
      if (type === "find_and_type") {
        const value = step.field ? (dataRow[step.field] ?? "") : (step.text ?? "");
        typed = String(value);
        if (!dryRun) {
          await typeText(typed, { clearFirst: Boolean(step.clearFirst) });
        }
      }

      results.push({ step: i, type, ok: true, match, clicked: { x: targetX, y: targetY }, typed, dryRun });
      continue;
    }

    if (type === "type") {
      const value = String(step.field ? (dataRow[step.field] ?? "") : (step.text ?? ""));
      if (!dryRun) {
        await typeText(value, { clearFirst: Boolean(step.clearFirst) });
      }
      results.push({ step: i, type, ok: true, typed: value, dryRun });
      continue;
    }

    if (type === "press_key") {
      if (!dryRun) {
        await pressKey(step.key);
      }
      results.push({ step: i, type, ok: true, key: step.key, dryRun });
      continue;
    }

    if (type === "wait") {
      const ms = Math.max(0, Number(step.ms || 500));
      if (!dryRun) {
        await new Promise((r) => setTimeout(r, ms));
      }
      results.push({ step: i, type, ok: true, ms });
      continue;
    }

    if (type === "ocr_check") {
      const screen = step.refresh !== false || !lastScreenshot
        ? await captureScreen({ page, region: step.region })
        : lastScreenshot;
      lastScreenshot = screen;

      const status = await analyzeScreenStatus(screen.buffer, {
        region: step.ocrRegion,
        lang: step.lang,
        successKeywords: step.successKeywords,
        errorKeywords: step.errorKeywords,
      });
      const ok = status.status !== "error";
      results.push({ step: i, type, ok, ...status });
      if (!ok && step.stopOnError !== false) {
        return { ok: false, failedAt: i, results };
      }
      continue;
    }

    results.push({ step: i, type, ok: false, error: `Unknown step type: ${type}` });
    return { ok: false, failedAt: i, results };
  }

  return { ok: true, results };
}
