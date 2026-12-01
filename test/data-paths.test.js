import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { carryOverIntoDataDir, storageInfo } from "../src/data-paths.js";

const mountInfo = (...points) => points.map((p, i) => `${i + 20} 1 0:${i} / ${p} rw - overlay x rw`).join("\n");

test("storageInfo: a volume on the data folder, or on each path, survives a redeploy", () => {
  const onData = { container: true, dataDir: "/data", paths: ["/data/credentials.json", "/data/doc_file"] };
  assert.equal(storageInfo({ ...onData, mountInfo: mountInfo("/", "/etc/hosts", "/data") }).persistent, true);
  assert.equal(storageInfo({ ...onData, mountInfo: mountInfo("/", "/etc/hosts") }).persistent, false);
  const inApp = { container: true, dataDir: "/app", paths: ["/app/credentials.json", "/app/doc_file"] };
  assert.equal(storageInfo({ ...inApp, mountInfo: mountInfo("/", "/app/credentials.json", "/app/doc_file") }).persistent, true);
  assert.equal(storageInfo({ ...inApp, mountInfo: mountInfo("/", "/app/doc_file") }).persistent, false);
  assert.equal(storageInfo({ ...inApp, mountInfo: mountInfo("/", "/application") }).persistent, false);
  assert.equal(storageInfo({ container: false }).persistent, true);
});

test("carryOverIntoDataDir copies accounts once, never overwrites or deletes", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "data-dir-"));
  try {
    const from = path.join(root, "app");
    const to = path.join(root, "data");
    mkdirSync(path.join(from, "doc_file", "user1"), { recursive: true });
    writeFileSync(path.join(from, "credentials.json"), JSON.stringify({ user1: { contactNumber: "01700000001", password: "p" } }));
    writeFileSync(path.join(from, "doc_file", "user1", "01 a.pdf"), "%PDF-1.4");
    writeFileSync(path.join(from, "sms-tokens.json"), "{}");

    assert.deepEqual(await carryOverIntoDataDir({ from, to }), ["credentials.json", "doc_file", "sms-tokens.json"]);
    assert.ok(existsSync(path.join(to, "doc_file", "user1", "01 a.pdf")));
    assert.ok(existsSync(path.join(from, "credentials.json")), "the original stays");

    // The data folder now has accounts: a later start copies nothing.
    writeFileSync(path.join(to, "credentials.json"), JSON.stringify({ user2: { contactNumber: "01700000002", password: "q" } }));
    assert.deepEqual(await carryOverIntoDataDir({ from, to }), []);
    assert.ok(readFileSync(path.join(to, "credentials.json"), "utf8").includes("user2"));

    // Nothing to carry: an empty project credentials file.
    const empty = path.join(root, "empty");
    mkdirSync(empty);
    writeFileSync(path.join(empty, "credentials.json"), "{}");
    assert.deepEqual(await carryOverIntoDataDir({ from: empty, to: path.join(root, "data2") }), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
