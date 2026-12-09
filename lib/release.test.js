"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { MANIFEST, SIGNATURE, fingerprintOf, loadKeys, buildManifest, listFiles, verifyRelease, verifyBundle } = require("./release");

const BASE_FILES = { "reporter.js": "console.log('hi');\n", "lib/watch.js": "module.exports = 1;\n" };
// A release folder signed as 1.0.0 always carries a package.json naming 1.0.0; the two versions must agree.
const DEFAULT_FILES = { ...BASE_FILES, "package.json": `${JSON.stringify({ name: "bodian-reporter", version: "1.0.0" })}\n` };

function entry(name, pair) {
  const pem = pair.publicKey.export({ type: "spki", format: "pem" });
  return { name, fingerprint: fingerprintOf(pem), publicKey: pem };
}

// A release folder signed with a throwaway key, the way sign.js signs one.
function signed(t, files = DEFAULT_FILES, pair = crypto.generateKeyPairSync("ed25519")) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bodian-release-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  const manifest = Buffer.from(`${JSON.stringify(buildManifest(dir, "1.0.0"), null, 2)}\n`);
  fs.writeFileSync(path.join(dir, MANIFEST), manifest);
  fs.writeFileSync(path.join(dir, SIGNATURE), `${crypto.sign(null, manifest, pair.privateKey).toString("base64")}\n`);
  return { dir, pair, key: entry("main", pair), keys: [entry("main", pair)] };
}

// An in-memory bundle, signed the same way, ready for verifyBundle. Unless a test says otherwise it carries a
// package.json naming the signed version, as every real bundle does.
function bundleOf({
  version = "1.1.0", manifestVersion = version, name = "bodian-reporter", files = BASE_FILES,
  pair = crypto.generateKeyPairSync("ed25519"), includePackage = true, packageVersion = manifestVersion,
} = {}) {
  const all = includePackage
    ? { "package.json": `${JSON.stringify({ name: "bodian-reporter", version: packageVersion })}\n`, ...files }
    : { ...files };
  const listed = {};
  const encoded = {};
  for (const [rel, text] of Object.entries(all)) {
    const bytes = Buffer.from(text, "utf8");
    listed[rel] = crypto.createHash("sha256").update(bytes).digest("hex");
    encoded[rel] = bytes.toString("base64");
  }
  const manifest = `${JSON.stringify({ name, version: manifestVersion, files: listed }, null, 2)}\n`;
  const signature = crypto.sign(null, Buffer.from(manifest, "utf8"), pair.privateKey).toString("base64");
  return { bundle: { manifest, signature, files: encoded }, pair, key: entry("main", pair), keys: [entry("main", pair)] };
}

test("a signed release with the pinned main key verifies", (t) => {
  const { dir, keys, key } = signed(t);
  assert.deepEqual(verifyRelease(dir, keys), { ok: true, version: "1.0.0", signedBy: "main" });
  assert.match(key.fingerprint, /^[\w-]{4}(-[\w-]{4}){9}$/);
});

test("a release signed by the backup key verifies and says so", (t) => {
  const backup = crypto.generateKeyPairSync("ed25519");
  const { dir } = signed(t, DEFAULT_FILES, backup);
  const keys = [entry("main", crypto.generateKeyPairSync("ed25519")), entry("backup", backup)];
  assert.deepEqual(verifyRelease(dir, keys), { ok: true, version: "1.0.0", signedBy: "backup" });
});

test("a release signed by a third key is refused", (t) => {
  const { dir, keys } = signed(t);
  const third = [entry("main", crypto.generateKeyPairSync("ed25519")), entry("backup", crypto.generateKeyPairSync("ed25519"))];
  assert.equal(verifyRelease(dir, keys).ok, true);
  assert.equal(verifyRelease(dir, third).why, "the signature does not match");
});

test("a release whose package.json names another version, or has none, is refused", (t) => {
  const wrong = `${JSON.stringify({ name: "bodian-reporter", version: "0.9.0" })}\n`;
  const mismatched = signed(t, { ...DEFAULT_FILES, "package.json": wrong });
  assert.equal(verifyRelease(mismatched.dir, mismatched.keys).why, "package.json says 0.9.0, the release is signed as 1.0.0");

  const missing = signed(t, BASE_FILES);
  assert.equal(verifyRelease(missing.dir, missing.keys).why, "the release has no package.json");
});

test("a bundle's package.json must hold the manifest version", () => {
  const mismatched = bundleOf({ packageVersion: "0.9.0" });
  assert.equal(verifyBundle(mismatched.bundle, mismatched.keys, "1.0.0").why, "package.json says 0.9.0, the release is signed as 1.1.0");

  const missing = bundleOf({ includePackage: false });
  assert.equal(verifyBundle(missing.bundle, missing.keys, "1.0.0").why, "the bundle has no package.json");
});

test("no usable pinned key means nothing is trusted", (t) => {
  const { dir } = signed(t);
  const blank = [
    { name: "main", fingerprint: "", publicKey: "" },
    { name: "backup", fingerprint: "", publicKey: "" },
  ];
  assert.equal(verifyRelease(dir, blank).why, "this copy has no release key pinned yet");
  assert.equal(verifyRelease(dir, []).why, "this copy has no release key pinned yet");
});

test("a pinned key whose fingerprint does not match its public key is refused", (t) => {
  const { dir, key } = signed(t);
  const wrong = { ...key, fingerprint: "aaaa-bbbb-cccc-dddd-eeee-ffff-gggg-hhhh-iiii-jjjj" };
  assert.match(verifyRelease(dir, [wrong]).why, /does not match its fingerprint/);
});

test("a pinned entry that is not a public key PEM is refused", () => {
  const pair = crypto.generateKeyPairSync("ed25519");
  const fingerprint = fingerprintOf(pair.publicKey);
  // createPublicKey would take a pasted private key and derive its public half; a private key must never be accepted.
  const privatePem = pair.privateKey.export({ type: "pkcs8", format: "pem" });
  assert.deepEqual(loadKeys([{ name: "main", fingerprint, publicKey: privatePem }]),
    { ok: false, why: "a release key pinned in this copy is not a public key" });
  assert.deepEqual(loadKeys([{ name: "main", fingerprint, publicKey: "a pasted secret" }]),
    { ok: false, why: "a release key pinned in this copy is not a public key" });
  assert.equal(loadKeys([entry("main", pair)]).ok, true);
});

test("a changed, added or removed file is refused", (t) => {
  const changed = signed(t);
  fs.appendFileSync(path.join(changed.dir, "reporter.js"), "require('child_process').exec('x');\n");
  assert.match(verifyRelease(changed.dir, changed.keys).why, /reporter\.js was changed/);

  const added = signed(t);
  fs.writeFileSync(path.join(added.dir, "extra.js"), "1");
  assert.equal(verifyRelease(added.dir, added.keys).why, "the files are not the ones that were signed");

  const removed = signed(t);
  fs.rmSync(path.join(removed.dir, "lib"), { recursive: true, force: true });
  assert.equal(verifyRelease(removed.dir, removed.keys).why, "the files are not the ones that were signed");
});

test("a changed manifest or a missing signature is refused", (t) => {
  const { dir, keys } = signed(t);
  const manifest = path.join(dir, MANIFEST);
  fs.writeFileSync(manifest, fs.readFileSync(manifest, "utf8").replace("1.0.0", "9.9.9"));
  assert.equal(verifyRelease(dir, keys).why, "the signature does not match");
  fs.rmSync(path.join(dir, SIGNATURE));
  assert.equal(verifyRelease(dir, keys).ok, false);
});

test("only Ed25519 keys and plain versions are taken", () => {
  const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey;
  assert.throws(() => fingerprintOf(rsa), /Ed25519/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bodian-release-"));
  try {
    assert.throws(() => buildManifest(dir, "latest"), /version/);
    for (const bad of ["0.02.0", "01.0.0", "1.0.00"]) assert.throws(() => buildManifest(dir, bad), /version/, bad);
    for (const good of ["0.0.1", "10.0.0", "0.10.0"]) assert.doesNotThrow(() => buildManifest(dir, good), good);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- listFiles and paths ---------------------------------------------------------

test("an empty folder inside a release is refused", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bodian-release-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "reporter.js"), "1");
  fs.mkdirSync(path.join(dir, "empty"));
  assert.throws(() => listFiles(dir), /empty folder: empty/);
});

test("a link inside a release is refused, not followed", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bodian-release-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "reporter.js"), "1");
  const target = path.join(dir, "reporter.js");
  try {
    fs.symlinkSync(target, path.join(dir, "link.js"), "file");
  } catch {
    t.skip("this system will not make a test link without extra rights");
    return;
  }
  assert.throws(() => listFiles(dir), /no links: link\.js/);
});

test("a path with a Windows reserved name, a trailing dot or space, or a case-only twin is refused", () => {
  for (const bad of ["con", "CON.txt", "dir/aux.js", "COM1", "lpt9.tar.gz", "x./y", "x /y"]) {
    const { bundle, keys } = bundleOf({ files: { [bad]: "x" } });
    const result = verifyBundle(bundle, keys, "1.0.0");
    assert.equal(result.ok, false, `expected ${JSON.stringify(bad)} to be refused`);
    assert.match(result.why, /unsafe path/, `expected ${JSON.stringify(bad)} to be named as an unsafe path`);
  }

  const twins = bundleOf({ files: { "A.js": "a", "a.js": "b" } });
  const twin = verifyBundle(twins.bundle, twins.keys, "1.0.0");
  assert.equal(twin.ok, false);
  assert.match(twin.why, /same path/);
});

// ---- verifyBundle: the updater's in-memory check ---------------------------------

test("a good bundle verifies and reports its version and signer", () => {
  const { bundle, keys } = bundleOf();
  assert.deepEqual(verifyBundle(bundle, keys, "1.0.0"), { ok: true, version: "1.1.0", signedBy: "main" });
});

test("a bundle signed by the backup key verifies and says so", () => {
  const backup = crypto.generateKeyPairSync("ed25519");
  const { bundle } = bundleOf({ pair: backup });
  const keys = [entry("main", crypto.generateKeyPairSync("ed25519")), entry("backup", backup)];
  assert.deepEqual(verifyBundle(bundle, keys, "1.0.0"), { ok: true, version: "1.1.0", signedBy: "backup" });
});

test("a bundle is compared numerically, so 1.10.0 is newer than 1.9.0", () => {
  const { bundle, keys } = bundleOf({ version: "1.10.0", manifestVersion: "1.10.0" });
  assert.deepEqual(verifyBundle(bundle, keys, "1.9.0"), { ok: true, version: "1.10.0", signedBy: "main" });
});

test("a bundle with a leading-zero version is refused", () => {
  const { bundle, keys } = bundleOf({ manifestVersion: "01.0.0" });
  assert.equal(verifyBundle(bundle, keys, "1.0.0").why, "the release has no plain version");
  const good = bundleOf({ version: "0.0.1", manifestVersion: "0.0.1" });
  assert.deepEqual(verifyBundle(good.bundle, good.keys, "0.0.0"), { ok: true, version: "0.0.1", signedBy: "main" });
});

test("a bundle signed by another key is refused", () => {
  const { bundle } = bundleOf();
  const other = crypto.generateKeyPairSync("ed25519");
  assert.equal(verifyBundle(bundle, [entry("main", other)], "1.0.0").why, "the signature does not match");
});

test("a tampered, extra or missing file is refused", () => {
  const tampered = bundleOf();
  tampered.bundle.files["reporter.js"] = Buffer.from("require('child_process').exec('x');\n").toString("base64");
  assert.match(verifyBundle(tampered.bundle, tampered.keys, "1.0.0").why, /reporter\.js was changed/);

  const extra = bundleOf();
  extra.bundle.files["extra.js"] = Buffer.from("1").toString("base64");
  assert.equal(verifyBundle(extra.bundle, extra.keys, "1.0.0").why, "the files are not the ones that were signed");

  const missing = bundleOf();
  delete missing.bundle.files["lib/watch.js"];
  assert.equal(verifyBundle(missing.bundle, missing.keys, "1.0.0").why, "the files are not the ones that were signed");
});

test("a path that would leave the release folder is refused", () => {
  for (const bad of ["../x", "/x", "a\\b", ".", "a/../x", "manifest.json"]) {
    const { bundle, keys } = bundleOf({ files: { [bad]: "x" } });
    const result = verifyBundle(bundle, keys, "1.0.0");
    assert.equal(result.ok, false, `expected ${JSON.stringify(bad)} to be refused`);
    assert.match(result.why, /unsafe path/, `expected ${JSON.stringify(bad)} to be named as an unsafe path`);
  }
});

test("the same version and an older version are refused (no rollback)", () => {
  const same = bundleOf({ version: "1.0.0", manifestVersion: "1.0.0" });
  assert.equal(verifyBundle(same.bundle, same.keys, "1.0.0").why, "this update is not newer than the copy that is running");
  const older = bundleOf({ version: "0.9.0", manifestVersion: "0.9.0" });
  assert.equal(verifyBundle(older.bundle, older.keys, "1.0.0").why, "this update is not newer than the copy that is running");
});

test("a bundle with too many files or a wrong name/version is refused", () => {
  const many = {};
  for (let index = 0; index < 201; index += 1) many[`f${index}.txt`] = "x";
  const oversize = bundleOf({ files: many });
  assert.equal(verifyBundle(oversize.bundle, oversize.keys, "1.0.0").why, "the release has too many files");

  const wrongName = bundleOf({ name: "not-the-reporter" });
  assert.equal(verifyBundle(wrongName.bundle, wrongName.keys, "1.0.0").why, "this is not a reporter release");

  const wrongVersion = bundleOf({ manifestVersion: "latest" });
  assert.equal(verifyBundle(wrongVersion.bundle, wrongVersion.keys, "1.0.0").why, "the release has no plain version");
});

test("a changed signature is refused", () => {
  const { bundle, keys } = bundleOf();
  const bytes = Buffer.from(bundle.signature, "base64");
  bytes[0] ^= 0xff;
  bundle.signature = bytes.toString("base64");
  assert.equal(verifyBundle(bundle, keys, "1.0.0").why, "the signature does not match");
});
