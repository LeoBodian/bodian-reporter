// Checking a reporter release before it runs. Standard library only, small enough to read in one go.
//
// A release is a folder with the reporter's files, a `manifest.json` that lists every file with its SHA-256, and a
// `manifest.sig` with the owner's Ed25519 signature over the manifest's exact bytes. The owner signs on their own PC
// (sign.js); the key never goes to the street or to GitHub. Each PC pins the owner's keys when it is installed, and an
// update is used only if the signature verifies with one of them and every file matches.
//
// There are two pinned keys, the main one and an offline backup; a release signed by either is accepted. `verifyRelease`
// checks a folder already on this disk. `verifyBundle` checks the bundle the updater downloads, in memory and before
// anything is written: the same rules, plus a plain absolute-free path for every file.
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const MANIFEST = "manifest.json";
const SIGNATURE = "manifest.sig";
// Three numbers, no leading zeros: 0.0.1 and 10.0.0 are plain, 0.02.0 and 01.0.0 are not.
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
// One part of a relative path: letters, digits, dot, dash and underscore, and never `.` or `..` on its own.
const SEGMENT = /^[A-Za-z0-9._-]+$/;
// Names Windows cannot write, with or without an extension: a file named CON or con.txt is the console, not a file.
const RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
// A release holds the reporter, its tests and its docs; a thousand files means it is not one.
const MAX_FILES = 200;

// A release that breaks the rules below says why in plain words; verifyRelease passes that straight to the caller.
class BadRelease extends Error {}

// The fingerprint people compare by eye: SHA-256 of the public key's DER bytes, in base64url, shown in groups of 4.
function fingerprintOf(publicKey) {
  const key = typeof publicKey === "string" || Buffer.isBuffer(publicKey) ? crypto.createPublicKey(publicKey) : publicKey;
  if (key.asymmetricKeyType !== "ed25519") throw new Error("the release key must be Ed25519");
  const digest = crypto.createHash("sha256").update(key.export({ type: "spki", format: "der" })).digest("base64url");
  return digest.slice(0, 40).match(/.{1,4}/g).join("-");
}

const sha256File = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

// A pinned key must be the public half, written as a PEM public key. createPublicKey would also take a pasted private
// key and derive its public half, so the header is checked first: a private key must never be accepted here.
function isPublicKeyPem(text) {
  const pem = String(text).trim();
  return pem.startsWith("-----BEGIN PUBLIC KEY-----") && pem.endsWith("-----END PUBLIC KEY-----");
}

// The keys this copy will trust. Empty entries are ignored; a populated entry whose fingerprint is not the one its
// public key really has was changed by someone, so it is refused instead of quietly skipped.
function loadKeys(keys) {
  const list = Array.isArray(keys) ? keys : [];
  const entries = [];
  for (const entry of list) {
    if (!entry || typeof entry.fingerprint !== "string" || typeof entry.publicKey !== "string") continue;
    const fingerprint = entry.fingerprint.trim();
    if (!fingerprint || !entry.publicKey.trim()) continue;
    if (!isPublicKeyPem(entry.publicKey)) return { ok: false, why: "a release key pinned in this copy is not a public key" };
    let key;
    let actual;
    try {
      key = crypto.createPublicKey(entry.publicKey);
      actual = fingerprintOf(key);
    } catch (error) {
      return { ok: false, why: error.message === "the release key must be Ed25519" ? error.message : "a release key pinned in this copy cannot be read" };
    }
    if (actual !== fingerprint) return { ok: false, why: "a release key pinned in this copy does not match its fingerprint" };
    entries.push({ name: typeof entry.name === "string" && entry.name ? entry.name : "unknown", fingerprint, key });
  }
  if (!entries.length) return { ok: false, why: "this copy has no release key pinned yet" };
  return { ok: true, entries };
}

// Why a relative path may not be written, in plain words; "" when it may. Windows names are refused even on another
// system, because an update written here has to work on every PC that runs the reporter.
function pathProblem(rel) {
  if (typeof rel !== "string" || !rel || rel.includes("\\") || rel.startsWith("/")) return "an unsafe path";
  if (rel === MANIFEST || rel === SIGNATURE) return "an unsafe path";
  for (const part of rel.split("/")) {
    if (part === "." || part === ".." || !SEGMENT.test(part)) return "an unsafe path";
    if (part.endsWith(".") || part.endsWith(" ")) return "a name ending in a dot or a space";
    if (RESERVED.test(part.split(".")[0])) return "a Windows reserved name";
  }
  return "";
}

// Every listed path must be safe, and two paths must not be the same after lower-casing (Windows would merge them).
function checkListedPaths(listed) {
  const seen = new Set();
  for (const rel of listed) {
    const problem = pathProblem(rel);
    if (problem) return { ok: false, why: `the release names an unsafe path (${rel}: ${problem})` };
    const lower = rel.toLowerCase();
    if (seen.has(lower)) return { ok: false, why: `the release names the same path in two ways (${rel})` };
    seen.add(lower);
  }
  return null;
}

// Every file in the folder except the manifest and its signature, as forward-slash paths, sorted. Only regular files
// and folders are allowed: a link, FIFO, socket or device is not something the updater can write, and an empty folder
// has no file to check.
function listFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(base, full).split(path.sep).join("/");
    if (entry.isDirectory()) {
      const nested = listFiles(full, base);
      if (!nested.length) throw new BadRelease(`a release holds no empty folder: ${rel}`);
      out.push(...nested);
    } else if (entry.isFile()) {
      if (dir === base && (entry.name === MANIFEST || entry.name === SIGNATURE)) continue;
      const problem = pathProblem(rel);
      if (problem) throw new BadRelease(`a release holds a name that is not safe to write (${rel}: ${problem})`);
      out.push(rel);
    } else if (entry.isSymbolicLink()) {
      throw new BadRelease(`a release holds no links: ${rel}`);
    } else {
      throw new BadRelease(`a release holds only regular files and folders: ${rel} (not a regular file or folder)`);
    }
  }
  out.sort();
  const seen = new Set();
  for (const rel of out) {
    const lower = rel.toLowerCase();
    if (seen.has(lower)) throw new BadRelease(`a release names the same path in two ways: ${rel}`);
    seen.add(lower);
  }
  return out;
}

function buildManifest(dir, version) {
  if (typeof version !== "string" || !VERSION.test(version)) throw new Error("version must look like 1.2.3");
  const files = {};
  for (const rel of listFiles(dir)) files[rel] = sha256File(path.join(dir, rel));
  return { name: "bodian-reporter", version, files };
}

// Numeric compare of "1.2.3" parts, so 1.10.0 is newer than 1.9.0 (string compare would say the opposite).
function compareVersions(a, b) {
  const left = String(a).split(".").map(Number);
  const right = String(b).split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  return 0;
}

// The running copy reads its own version from package.json, so the release's package.json must name the same version
// the manifest was signed as. Otherwise a copy could call itself by one number and be signed as another, and a hand-off
// could loop or skip. The caller passes the package.json text it has already read.
function packageVersionProblem(manifestVersion, text) {
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    return "package.json is not readable";
  }
  if (!record || typeof record.version !== "string") return "package.json has no version";
  if (record.version !== manifestVersion) return `package.json says ${record.version}, the release is signed as ${manifestVersion}`;
  return "";
}

// The answer is { ok: true, version, signedBy } or { ok: false, why }. Nothing in the release runs before this says ok.
function verifyRelease(dir, keys) {
  try {
    const pinned = loadKeys(keys);
    if (!pinned.ok) return { ok: false, why: pinned.why };
    const manifestBytes = fs.readFileSync(path.join(dir, MANIFEST));
    const signature = Buffer.from(fs.readFileSync(path.join(dir, SIGNATURE), "utf8").trim(), "base64");
    const signer = pinned.entries.find((entry) => crypto.verify(null, manifestBytes, entry.key, signature));
    if (!signer) return { ok: false, why: "the signature does not match" };

    let manifest;
    try {
      manifest = JSON.parse(manifestBytes.toString("utf8"));
    } catch {
      return { ok: false, why: "the release information is not readable" };
    }
    if (manifest?.name !== "bodian-reporter" || typeof manifest.files !== "object" || !manifest.files || Array.isArray(manifest.files)) {
      return { ok: false, why: "this is not a reporter release" };
    }
    if (typeof manifest.version !== "string" || !VERSION.test(manifest.version)) return { ok: false, why: "the release has no plain version" };

    const listed = Object.keys(manifest.files).sort();
    if (listed.length > MAX_FILES) return { ok: false, why: "the release has too many files" };
    const unsafe = checkListedPaths(listed);
    if (unsafe) return unsafe;
    const present = listFiles(dir);
    if (JSON.stringify(listed) !== JSON.stringify(present)) return { ok: false, why: "the files are not the ones that were signed" };
    for (const rel of listed) {
      if (typeof manifest.files[rel] !== "string") return { ok: false, why: "the files are not the ones that were signed" };
      if (sha256File(path.join(dir, rel)) !== manifest.files[rel]) return { ok: false, why: `${rel} was changed after signing` };
    }
    // A release signed with the new sign tool always lists package.json. A folder that does not is not a release this
    // copy will hand off to or install.
    if (!Object.prototype.hasOwnProperty.call(manifest.files, "package.json")) return { ok: false, why: "the release has no package.json" };
    const packageProblem = packageVersionProblem(manifest.version, fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    if (packageProblem) return { ok: false, why: packageProblem };
    return { ok: true, version: manifest.version, signedBy: signer.name };
  } catch (error) {
    if (error instanceof BadRelease) return { ok: false, why: error.message };
    return { ok: false, why: `the release could not be checked (${error.code || error.message})` };
  }
}

// The one place an update is judged. The bundle GitHub holds is
// { manifest: "<exact manifest text>", signature: "<base64>", files: { "<relative path>": "<base64>" } }.
// Everything is checked in memory and with this PC's pinned keys: the source of the key never changes. A version equal
// to (or older than) the running copy is refused, so an update can never be a rollback. The manifest's file set must
// be exactly the bundle's, every path must be safe to write, and every decoded file must match its signed SHA-256.
function verifyBundle(bundle, keys, installedVersion) {
  if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) return { ok: false, why: "this is not a reporter bundle" };
  if (typeof bundle.manifest !== "string" || typeof bundle.signature !== "string") return { ok: false, why: "this is not a reporter bundle" };
  if (!bundle.files || typeof bundle.files !== "object" || Array.isArray(bundle.files)) return { ok: false, why: "this is not a reporter bundle" };

  const pinned = loadKeys(keys);
  if (!pinned.ok) return { ok: false, why: pinned.why };

  const manifestBytes = Buffer.from(bundle.manifest, "utf8");
  const signature = Buffer.from(bundle.signature, "base64");
  const signer = pinned.entries.find((entry) => crypto.verify(null, manifestBytes, entry.key, signature));
  if (!signer) return { ok: false, why: "the signature does not match" };

  let manifest;
  try {
    manifest = JSON.parse(bundle.manifest);
  } catch {
    return { ok: false, why: "the release information is not readable" };
  }
  if (manifest?.name !== "bodian-reporter") return { ok: false, why: "this is not a reporter release" };
  if (typeof manifest.version !== "string" || !VERSION.test(manifest.version)) return { ok: false, why: "the release has no plain version" };
  if (typeof installedVersion !== "string" || !VERSION.test(installedVersion)) return { ok: false, why: "this copy's version is not known" };
  if (compareVersions(manifest.version, installedVersion) <= 0) return { ok: false, why: "this update is not newer than the copy that is running" };
  if (!manifest.files || typeof manifest.files !== "object" || Array.isArray(manifest.files)) return { ok: false, why: "the release lists no files" };

  const listed = Object.keys(manifest.files).sort();
  const provided = Object.keys(bundle.files).sort();
  if (listed.length > MAX_FILES) return { ok: false, why: "the release has too many files" };
  const unsafe = checkListedPaths(listed);
  if (unsafe) return unsafe;
  if (JSON.stringify(listed) !== JSON.stringify(provided)) return { ok: false, why: "the files are not the ones that were signed" };

  for (const rel of listed) {
    if (typeof manifest.files[rel] !== "string" || typeof bundle.files[rel] !== "string") return { ok: false, why: "the files are not the ones that were signed" };
    const bytes = Buffer.from(bundle.files[rel], "base64");
    const digest = crypto.createHash("sha256").update(bytes).digest("hex");
    if (digest !== manifest.files[rel]) return { ok: false, why: `${rel} was changed after signing` };
  }

  // The bundle's own package.json must hold the manifest version, or the installed copy would call itself by one number
  // and be signed as another.
  if (!Object.prototype.hasOwnProperty.call(manifest.files, "package.json")) return { ok: false, why: "the bundle has no package.json" };
  const packageProblem = packageVersionProblem(manifest.version, Buffer.from(bundle.files["package.json"], "base64").toString("utf8"));
  if (packageProblem) return { ok: false, why: packageProblem };

  return { ok: true, version: manifest.version, signedBy: signer.name };
}

module.exports = {
  MANIFEST, SIGNATURE, VERSION, fingerprintOf, loadKeys, buildManifest, listFiles, verifyRelease, verifyBundle, compareVersions,
};
