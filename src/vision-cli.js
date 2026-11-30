import { readFile } from "node:fs/promises";
import {
  analyzeScreenStatus,
  captureScreen,
  clickAt,
  findTemplate,
  pressKey,
  readDataFile,
  runVisionWorkflow,
  typeText,
} from "./vision-bot.js";

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];

  if (!cmd || cmd === "help" || flags.help) {
    console.log(`Usage:
  npm run vision -- screenshot <out.png>
  npm run vision -- find <screen.png> <template.png> [--threshold 0.8]
  npm run vision -- ocr <image.png> [--x N --y N --w N --h N]
  npm run vision -- click <x> <y> [--right] [--double]
  npm run vision -- type "<text>" [--clear]
  npm run vision -- key <ENTER|TAB|CTRL+A|...>
  npm run vision -- read-data <file.xlsx|csv|txt|json>
  npm run vision -- run <workflow.json> [--data <file>] [--row 0] [--dry-run]`);
    return;
  }

  if (cmd === "screenshot") {
    const out = positional[1] || "screenshot.png";
    const res = await captureScreen({ outputPath: out });
    console.log(JSON.stringify({ ok: true, width: res.width, height: res.height, path: res.path }, null, 2));
    return;
  }

  if (cmd === "find") {
    const [screen, template] = positional.slice(1);
    if (!screen || !template) throw new Error("Usage: find <screen.png> <template.png>");
    const threshold = flags.threshold ? Number(flags.threshold) : 0.8;
    const res = await findTemplate(screen, template, { threshold });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "ocr") {
    const image = positional[1];
    if (!image) throw new Error("Usage: ocr <image.png>");
    const region =
      flags.w && flags.h
        ? { x: Number(flags.x || 0), y: Number(flags.y || 0), width: Number(flags.w), height: Number(flags.h) }
        : null;
    const res = await analyzeScreenStatus(image, { region });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "click") {
    const x = Number(positional[1]);
    const y = Number(positional[2]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("Usage: click <x> <y>");
    const res = await clickAt(x, y, { button: flags.right ? "right" : "left", doubleClick: Boolean(flags.double) });
    console.log(JSON.stringify({ ok: true, ...res }, null, 2));
    return;
  }

  if (cmd === "type") {
    const text = positional.slice(1).join(" ");
    const res = await typeText(text, { clearFirst: Boolean(flags.clear) });
    console.log(JSON.stringify({ ok: true, ...res }, null, 2));
    return;
  }

  if (cmd === "key") {
    const key = positional[1];
    if (!key) throw new Error("Usage: key <ENTER|TAB|CTRL+A|...>");
    const res = await pressKey(key);
    console.log(JSON.stringify({ ok: true, ...res }, null, 2));
    return;
  }

  if (cmd === "read-data") {
    const file = positional[1];
    if (!file) throw new Error("Usage: read-data <file.xlsx|csv|txt|json>");
    const res = await readDataFile(file, { sheetName: flags.sheet });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "run") {
    const wfPath = positional[1];
    if (!wfPath) throw new Error("Usage: run <workflow.json> [--data <file>] [--row 0] [--dry-run]");
    const wf = JSON.parse(await readFile(wfPath, "utf8"));
    const steps = Array.isArray(wf) ? wf : wf.steps || [];
    let dataRow = {};
    if (flags.data) {
      const data = await readDataFile(flags.data, { sheetName: flags.sheet });
      const idx = Number(flags.row || 0);
      dataRow = data.rows[idx] || {};
    }
    const res = await runVisionWorkflow(steps, { dryRun: Boolean(flags["dry-run"]), dataRow });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exitCode = 1;
});
