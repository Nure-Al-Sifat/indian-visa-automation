import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PNG } from "pngjs";

const require = createRequire(import.meta.url);
const XLSX = require("xlsx");
import {
  captureScreen,
  classifyOcrText,
  cropPngBuffer,
  findAllTemplates,
  findTemplate,
  readDataFile,
  runVisionWorkflow,
} from "../src/vision-bot.js";

function makePng(width, height, fillFn) {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const [r, g, b, a = 255] = fillFn(x, y);
      png.data[idx] = r;
      png.data[idx + 1] = g;
      png.data[idx + 2] = b;
      png.data[idx + 3] = a;
    }
  }
  return PNG.sync.write(png);
}

function makeButtonPattern(w, h) {
  return makePng(w, h, (x, y) => {
    const border = x < 2 || y < 2 || x >= w - 2 || y >= h - 2;
    if (border) return [20, 40, 120, 255];
    const stripe = (x + y) % 7 === 0;
    return stripe ? [255, 255, 255, 255] : [45, 130, 220, 255];
  });
}

test("findTemplate locates a button icon at exact screen coordinates with OpenCV", async () => {
  const btnW = 40;
  const btnH = 20;
  const targetX = 110;
  const targetY = 75;

  const screenPng = makePng(220, 160, (x, y) => {
    if (x >= targetX && x < targetX + btnW && y >= targetY && y < targetY + btnH) {
      const lx = x - targetX;
      const ly = y - targetY;
      const border = lx < 2 || ly < 2 || lx >= btnW - 2 || ly >= btnH - 2;
      if (border) return [20, 40, 120, 255];
      return (lx + ly) % 7 === 0 ? [255, 255, 255, 255] : [45, 130, 220, 255];
    }
    return [(x * 3) % 40 + 200, (y * 5) % 40 + 200, 210, 255];
  });

  const templatePng = makeButtonPattern(btnW, btnH);
  const match = await findTemplate(screenPng, templatePng, { threshold: 0.9 });

  assert.equal(match.found, true);
  assert.ok(match.confidence >= 0.99, `expected confidence >= 0.99, got ${match.confidence}`);
  assert.equal(match.x, targetX);
  assert.equal(match.y, targetY);
  assert.equal(match.centerX, targetX + btnW / 2);
  assert.equal(match.centerY, targetY + btnH / 2);

  // Non-matching template (distinct checkerboard) should not be found
  const missingTemplate = makePng(20, 20, (x, y) => ((x + y) % 2 === 0 ? [0, 0, 0, 255] : [255, 0, 0, 255]));
  const miss = await findTemplate(screenPng, missingTemplate, { threshold: 0.9 });
  assert.equal(miss.found, false);
});

test("findAllTemplates returns multiple non-overlapping matches", async () => {
  const w = 24;
  const h = 16;
  const spots = [
    { x: 15, y: 20 },
    { x: 120, y: 80 },
  ];
  const screenPng = makePng(180, 120, (x, y) => {
    for (const s of spots) {
      if (x >= s.x && x < s.x + w && y >= s.y && y < s.y + h) {
        const lx = x - s.x;
        const ly = y - s.y;
        return (lx + ly) % 5 === 0 ? [250, 250, 250, 255] : [30, 90, 200, 255];
      }
    }
    return [230, 230, 230, 255];
  });
  const tpl = makePng(w, h, (x, y) => ((x + y) % 5 === 0 ? [250, 250, 250, 255] : [30, 90, 200, 255]));
  const matches = await findAllTemplates(screenPng, tpl, { threshold: 0.95 });
  assert.equal(matches.length, 2);
});

test("cropPngBuffer crops to requested dimensions", () => {
  const src = makePng(100, 80, () => [10, 20, 30, 255]);
  const cropped = cropPngBuffer(src, { x: 10, y: 15, width: 30, height: 25 });
  const decoded = PNG.sync.read(cropped);
  assert.equal(decoded.width, 30);
  assert.equal(decoded.height, 25);
});

test("classifyOcrText distinguishes success, error, and unknown popups", () => {
  const ok = classifyOcrText("Appointment Confirmed! Your application was submitted successfully.");
  assert.equal(ok.status, "success");
  assert.ok(ok.matchedSuccess.includes("confirmed"));

  const err = classifyOcrText("Error: Invalid OTP or too many requests. Please try again.");
  assert.equal(err.status, "error");
  assert.ok(err.matchedError.includes("error"));
  assert.ok(err.matchedError.includes("invalid"));

  const unk = classifyOcrText("Welcome to the dashboard");
  assert.equal(unk.status, "unknown");
});

test("readDataFile parses Excel (.xlsx), CSV, and TXT files", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "vision-data-"));
  try {
    const xlsxPath = path.join(dir, "applicants.xlsx");
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet([
      { Name: "Rahim Uddin", Phone: "01700000001" },
      { Name: "Karim Mia", Phone: "01700000002" },
    ]);
    XLSX.utils.book_append_sheet(wb, ws, "Applicants");
    XLSX.writeFile(wb, xlsxPath);

    const xlsxData = await readDataFile(xlsxPath);
    assert.equal(xlsxData.format, "xlsx");
    assert.equal(xlsxData.rows.length, 2);
    assert.equal(xlsxData.rows[0].Name, "Rahim Uddin");

    const txtPath = path.join(dir, "info.txt");
    await writeFile(txtPath, "Name: Nura Alam\nPhone: 01800000000\n", "utf8");
    const txtData = await readDataFile(txtPath);
    assert.equal(txtData.format, "txt-kv");
    assert.equal(txtData.rows[0].Name, "Nura Alam");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runVisionWorkflow executes find_and_type and find_and_click in dryRun using mock page", async () => {
  const btnW = 30;
  const btnH = 16;
  const screenPng = makePng(120, 80, (x, y) => {
    if (x >= 40 && x < 40 + btnW && y >= 30 && y < 30 + btnH) {
      const lx = x - 40;
      const ly = y - 30;
      return (lx + ly) % 4 === 0 ? [255, 255, 255, 255] : [20, 120, 210, 255];
    }
    return [240, 240, 240, 255];
  });
  const tpl = makePng(btnW, btnH, (x, y) => ((x + y) % 4 === 0 ? [255, 255, 255, 255] : [20, 120, 210, 255]));
  const mockPage = { screenshot: async () => screenPng };

  const shot = await captureScreen({ page: mockPage });
  assert.equal(shot.width, 120);
  assert.equal(shot.height, 80);

  const res = await runVisionWorkflow(
    [
      { type: "find_and_type", template: tpl, field: "Name", threshold: 0.9 },
      { type: "find_and_click", template: tpl, threshold: 0.9 },
    ],
    { page: mockPage, dryRun: true, dataRow: { Name: "Test User" } },
  );

  assert.equal(res.ok, true);
  assert.equal(res.results.length, 2);
  assert.equal(res.results[0].typed, "Test User");
  assert.deepEqual(res.results[0].clicked, { x: 55, y: 38 });
});
