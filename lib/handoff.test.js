"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fingerprintOf } = require("./release");
const { findHandOff } = require("./handoff");

const KEYS = crypto.generateKeyPairSync("ed25519");
const OTHER = crypto.generateKeyPairSync("ed25519");

function entry(name, pair) {
  const pem = pair.publicKey.export({ type: "spki", format: "pem" });
  return { name, fingerprint: fingerprintOf(pem), publicKey: pem };
}

const PINNED = [entry("main", KEYS), entry("backup", OTHER)];

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bodian-handoff-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Write one signed version folder called `name`; the manifest version may differ from the name on purpose. Its
// package.json names `packageVersion` (the signed version by default), so the release's own version check can be
// exercised separately.
function writeRelease(root, name, {
  version = name, packageVersion = version, files = { "reporter.js": "module.exports = {};\n" }, pair = KEYS,
} = {}) {
  const folder = path.join(root, name);
  fs.mkdirSync(folder, { recursive: true });
  const all = { "package.json": `${JSON.stringify({ name: "bodian-reporter", version: packageVersion })}\n`, ...files };
  const listed = {};
  for (const [rel, text] of Object.entries(all)) {
    const full = path.join(folder, ...rel.split("/"));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
    listed[rel] = crypto.createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
  }
  const manifest = `${JSON.stringify({ name: "bodian-reporter", version, files: listed }, null, 2)}\n`;
  fs.writeFileSync(path.join(folder, "manifest.json"), manifest);
  fs.writeFileSync(path.join(folder, "manifest.sig"), `${crypto.sign(null, Buffer.from(manifest, "utf8"), pair.privateKey).toString("base64")}\n`);
  return folder;
}

test("with no pinned key the hand-off is skipped, not run", (t) => {
  const dir = scratch(t);
  assert.deepEqual(findHandOff({ version: "1.0.0", keys: [], dir }), { skipped: "this copy has no release key pinned yet" });
  assert.deepEqual(findHandOff({ version: "1.0.0", keys: undefined, dir }), { skipped: "this copy has no release key pinned yet" });
});

test("no versions folder means there is nothing to hand off to", (t) => {
  const dir = path.join(scratch(t), "missing");
  assert.equal(findHandOff({ version: "1.0.0", keys: PINNED, dir }), null);
});

test("the newest newer folder is chosen and names its signer", (t) => {
  const dir = scratch(t);
  writeRelease(dir, "1.1.0");
  writeRelease(dir, "1.2.0");
  const found = findHandOff({ version: "1.0.0", keys: PINNED, dir });
  assert.equal(found.version, "1.2.0");
  assert.equal(path.basename(found.folder), "1.2.0");
  assert.equal(found.signedBy, "main");
});

test("a folder signed by the backup key is accepted", (t) => {
  const dir = scratch(t);
  writeRelease(dir, "1.2.0", { pair: OTHER });
  const found = findHandOff({ version: "1.0.0", keys: PINNED, dir });
  assert.equal(found.version, "1.2.0");
  assert.equal(found.signedBy, "backup");
});

test("an equal or older folder is not a hand-off (no rollback)", (t) => {
  const dir = scratch(t);
  writeRelease(dir, "1.0.0");
  writeRelease(dir, "0.9.0");
  assert.equal(findHandOff({ version: "1.0.0", keys: PINNED, dir }), null);
});

test("an empty newest folder is skipped and a good older one is used", (t) => {
  const dir = scratch(t);
  writeRelease(dir, "0.2.0");
  fs.mkdirSync(path.join(dir, "99.0.0"));
  const found = findHandOff({ version: "0.1.0", keys: PINNED, dir });
  assert.equal(found.version, "0.2.0");
  assert.equal(found.signedBy, "main");
});

test("a tampered newest folder is skipped and a good older one is used", (t) => {
  const dir = scratch(t);
  writeRelease(dir, "0.2.0");
  writeRelease(dir, "99.0.0");
  fs.appendFileSync(path.join(dir, "99.0.0", "reporter.js"), "require('child_process').exec('x');\n");
  const found = findHandOff({ version: "0.1.0", keys: PINNED, dir });
  assert.equal(found.version, "0.2.0");
});

test("when every candidate fails its check, each reason is listed newest first on one line", (t) => {
  const dir = scratch(t);
  writeRelease(dir, "1.2.0", { version: "1.9.9" });
  writeRelease(dir, "1.1.0");
  fs.appendFileSync(path.join(dir, "1.1.0", "reporter.js"), "x");
  const found = findHandOff({ version: "1.0.0", keys: [entry("main", KEYS)], dir });
  const reasons = found.skipped.split("; ");
  assert.equal(reasons.length, 2);
  assert.equal(reasons[0], "1.2.0: the folder name does not match the signed version");
  assert.match(reasons[1], /^1\.1\.0: .*changed/);
  assert.equal(found.skipped.includes("\n"), false);
});

test("a folder signed by a third key is skipped", (t) => {
  const dir = scratch(t);
  writeRelease(dir, "1.2.0", { pair: crypto.generateKeyPairSync("ed25519") });
  const found = findHandOff({ version: "1.0.0", keys: PINNED, dir });
  assert.equal(found.skipped, "1.2.0: the signature does not match");
});

test("a folder whose manifest version differs from its name is skipped", (t) => {
  const dir = scratch(t);
  writeRelease(dir, "1.2.0", { version: "1.1.0" });
  const found = findHandOff({ version: "1.0.0", keys: PINNED, dir });
  assert.equal(found.skipped, "1.2.0: the folder name does not match the signed version");
});

test("a name mismatch does not block a good older folder", (t) => {
  const dir = scratch(t);
  writeRelease(dir, "1.1.0");
  writeRelease(dir, "1.2.0", { version: "1.1.0" });
  const found = findHandOff({ version: "1.0.0", keys: PINNED, dir });
  assert.equal(found.version, "1.1.0");
});

test("a staging folder and a non-version folder are ignored", (t) => {
  const dir = scratch(t);
  writeRelease(dir, "1.2.0");
  fs.mkdirSync(path.join(dir, ".staging-abc"));
  fs.mkdirSync(path.join(dir, "latest"));
  assert.equal(findHandOff({ version: "1.0.0", keys: PINNED, dir }).version, "1.2.0");
});

test("the folder the running copy lives in is never handed off to", (t) => {
  const dir = scratch(t);
  writeRelease(dir, "1.1.0");
  writeRelease(dir, "1.2.0");
  // The exact folder, and a roundabout spelling of it, are both recognised after the real path is taken.
  assert.equal(findHandOff({ version: "1.0.0", keys: PINNED, dir, self: path.join(dir, "1.2.0") }).version, "1.1.0");
  assert.equal(findHandOff({ version: "1.0.0", keys: PINNED, dir, self: path.join(dir, "1.2.0", "..", "1.2.0") }).version, "1.1.0");
  if (process.platform === "win32") {
    assert.equal(findHandOff({ version: "1.0.0", keys: PINNED, dir, self: path.join(dir, "1.2.0").toUpperCase() }).version, "1.1.0");
  }
});

test("when its own folder is the only newer one, there is nothing to hand off to", (t) => {
  const dir = scratch(t);
  writeRelease(dir, "1.2.0");
  assert.equal(findHandOff({ version: "1.0.0", keys: PINNED, dir, self: path.join(dir, "1.2.0") }), null);
});

test("a folder whose package.json names another version is refused (the loop case)", (t) => {
  const dir = scratch(t);
  writeRelease(dir, "0.2.0", { packageVersion: "0.1.0" });
  const found = findHandOff({ version: "0.1.0", keys: PINNED, dir });
  assert.equal(found.skipped, "0.2.0: package.json says 0.1.0, the release is signed as 0.2.0");
});

test("a handed-off copy hands off again with its own newer key", (t) => {
  const dir = scratch(t);
  const pin = (pair) => `${JSON.stringify({ KEYS: [entry("main", pair)] }, null, 2)}\n`;
  writeRelease(dir, "0.2.0", { pair: KEYS, files: { "reporter.js": "module.exports = 1;\n", "pinned.json": pin(OTHER) } });
  writeRelease(dir, "0.3.0", { pair: OTHER, files: { "reporter.js": "module.exports = 2;\n", "pinned.json": pin(OTHER) } });

  // The base copy trusts K, so it reaches 0.2.0 (signed by K) even though 0.3.0 is newer: it cannot check K2.
  const first = findHandOff({ version: "0.1.0", keys: [entry("main", KEYS)], dir });
  assert.equal(first.version, "0.2.0");

  // 0.2.0 pins K2, so that copy reaches 0.3.0 (signed by K2).
  const second = findHandOff({ version: "0.2.0", keys: [entry("main", OTHER)], dir });
  assert.equal(second.version, "0.3.0");

  // 0.3.0 on its own is refused by a copy that only knows K.
  const alone = scratch(t);
  writeRelease(alone, "0.3.0", { pair: OTHER });
  assert.equal(findHandOff({ version: "0.1.0", keys: [entry("main", KEYS)], dir: alone }).skipped,
    "0.3.0: the signature does not match");
});
