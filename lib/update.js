// The updater: a signed release from a fixed place, checked with the keys pinned in this copy, installed
// only after the person says yes. Nothing here runs code; it only writes a new version folder beside this one.
//
// The source is fixed in code and is never taken from the street, an environment variable or a release. Redirects are
// followed by hand, at most three, and only to hosts on a short list, so a hijacked answer cannot send this copy
// somewhere else. The signature is checked before anything is written; the written folder is checked again with
// verifyRelease, then renamed into place, and nothing but the staging folder is ever removed.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { verifyBundle, verifyRelease, loadKeys, compareVersions, VERSION } = require("./release");
const { versionsDir } = require("./handoff");

const SOURCE = "https://api.github.com/repos/LeoBodian/bodian-reporter/releases/latest";
const HOSTS = new Set(["api.github.com", "github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"]);
const MAX_REDIRECTS = 3;
const RELEASE_BYTES = 256 * 1024;
const BUNDLE_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 20000;
const ASSET = /^bodian-reporter-(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)\.json$/;

// A refusal is expected: update() turns it into { refused } and never throws it at the caller.
class Refusal extends Error {}
const refuse = (why) => { throw new Refusal(why); };

// Only https, and only the hosts GitHub uses for a release and its files.
function allowedAddress(address) {
  let url;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  return url.protocol === "https:" && HOSTS.has(url.hostname.toLowerCase());
}

// Read an answer only up to a cap, so a huge body costs no more than the cap. Works with a real fetch Response and
// with the plain ones tests inject. A body that times out or fails part-way says so in plain words, never an error code.
async function readText(res, limit) {
  try {
    if (res.body && typeof res.body[Symbol.asyncIterator] === "function") {
      const parts = [];
      let size = 0;
      let tooLarge = false;
      for await (const chunk of res.body) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += bytes.length;
        if (size > limit) {
          tooLarge = true;
          break; // leaving the loop closes the stream, so the rest is never read
        }
        parts.push(bytes);
      }
      if (tooLarge) refuse("the answer from GitHub is too large");
      return Buffer.concat(parts).toString("utf8");
    }
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > limit) refuse("the answer from GitHub is too large");
    return text;
  } catch (error) {
    if (error instanceof Refusal) throw error;
    refuse("the download did not finish");
  }
}

// GET an address, following a redirect by hand only to the fixed hosts, at most three times.
async function fetchFollowing(address, fetchImpl, userAgent, limit, accept = "application/vnd.github+json") {
  let current = address;
  let redirects = 0;
  for (;;) {
    if (!allowedAddress(current)) refuse("GitHub sent this copy somewhere it does not trust");
    let res;
    try {
      res = await fetchImpl(current, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { "User-Agent": userAgent, Accept: accept },
      });
    } catch {
      throw new Refusal("GitHub could not be reached");
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get("location");
      if (!location) refuse("GitHub sent a redirect with no address");
      try { await res.body?.cancel?.(); } catch { /* already closed */ }
      redirects += 1;
      if (redirects > MAX_REDIRECTS) refuse("GitHub sent too many redirects");
      current = new URL(location, current).toString();
      continue;
    }
    if (!res.ok) {
      try { await res.body?.cancel?.(); } catch { /* already closed */ }
      refuse(`GitHub answered ${res.status}`);
    }
    return readText(res, limit);
  }
}

// Ask on the person's own terminal. A pipe or a script is not a person, so anything but a TTY is a "no"; only "y" or
// "yes" (either case) says yes.
function askYes(question) {
  return new Promise((done) => {
    const input = process.stdin;
    if (!input.isTTY) return done(false);
    process.stdout.write(question);
    let text = "";
    const onData = (chunk) => {
      text += chunk;
      if (!/[\r\n]/.test(text)) return;
      input.off("data", onData);
      input.pause();
      process.stdout.write("\n");
      const answer = text.split(/[\r\n]/)[0].trim().toLowerCase();
      done(answer === "y" || answer === "yes");
    };
    input.resume();
    input.setEncoding("utf8");
    input.on("data", onData);
  });
}

// A note is written by the owner, but it travels through GitHub before anyone sees it. Escape the same characters
// reporter.js's shown() escapes: every control, formatting and line-separator character, written out so a note cannot
// move the cursor, hide text or change the direction of what is shown (U+009B and U+2028 included). A quote and a
// backslash are escaped too, so the note reads as text and never as an escape of its own. Then clip it.
const NOTE_UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u0080-\u009f]/u;

function showNote(value) {
  if (typeof value !== "string" || !value) return "";
  let escaped = "";
  for (const ch of value) {
    if (ch === "\\") escaped += "\\\\";
    else if (ch === '"') escaped += '\\"';
    else if (NOTE_UNSAFE.test(ch)) escaped += `\\u{${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}}`;
    else escaped += ch;
  }
  const chars = [...escaped];
  return chars.length > 500 ? `${chars.slice(0, 499).join("")}…` : escaped;
}

// The newest folder in `dir` that verifies with these keys and whose name matches its signed version; null otherwise.
// The updater compares against it before asking, so a release can never go back behind a copy already installed.
function newestVerified(dir, keys) {
  let names;
  try {
    names = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const candidates = names
    .filter((entry) => entry.isDirectory() && VERSION.test(entry.name))
    .map((entry) => entry.name)
    .sort(compareVersions);
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const name = candidates[index];
    const checked = verifyRelease(path.join(dir, name), keys);
    if (checked.ok && checked.version === name) return name;
  }
  return null;
}

function removeStaging(folder) {
  if (!folder) return;
  try { fs.rmSync(folder, { recursive: true, force: true }); } catch { /* nothing else to do */ }
}

// Download, check, ask, write, check again, rename. Resolves to { installed: "<ver>" } or { refused: "<why>" }.
async function update({ version, keys, dir = versionsDir(), fetch = globalThis.fetch, ask = askYes, log = console.log } = {}) {
  let staging = "";
  try {
    const pinned = loadKeys(keys);
    if (!pinned.ok) return { refused: pinned.why };
    if (typeof fetch !== "function") return { refused: "this copy cannot reach GitHub" };
    if (typeof version !== "string" || !VERSION.test(version)) return { refused: "this copy's version is not known" };
    const userAgent = `bodian-reporter/${version}`;

    const releaseText = await fetchFollowing(SOURCE, fetch, userAgent, RELEASE_BYTES);
    let release;
    try {
      release = JSON.parse(releaseText);
    } catch {
      return { refused: "GitHub's release information is not readable" };
    }

    // The release has one bundle asset, named for its version; the version inside the signed manifest is what counts.
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const asset = assets.find((one) => one && ASSET.test(String(one.name ?? "")));
    if (!asset) return { refused: "the latest release has no reporter bundle" };
    // Prefer the plain download URL; the API asset URL works too and is on the same fixed host.
    const address = typeof asset.browser_download_url === "string" ? asset.browser_download_url
      : typeof asset.url === "string" ? asset.url : "";
    if (!address || !allowedAddress(address)) return { refused: "the release bundle is not where GitHub says it should be" };

    const bundleText = await fetchFollowing(address, fetch, userAgent, BUNDLE_BYTES, "application/octet-stream");
    let bundle;
    try {
      bundle = JSON.parse(bundleText);
    } catch {
      return { refused: "the release bundle is not readable" };
    }

    const checked = verifyBundle(bundle, keys, version);
    if (!checked.ok) return { refused: checked.why };

    // A newer copy may already be on disk (a hand-off that has not happened yet): never install something behind it.
    const installed = newestVerified(dir, keys);
    if (installed && compareVersions(checked.version, installed) <= 0) {
      return { refused: `this update is not newer than ${installed}, which is already installed` };
    }

    const signer = pinned.entries.find((entry) => entry.name === checked.signedBy);
    const fingerprint = signer ? signer.fingerprint : "";
    let manifest = {};
    try { manifest = JSON.parse(bundle.manifest); } catch { /* already parsed by verifyBundle */ }
    const note = showNote(manifest.notes);
    const question = [
      `bodian-reporter ${checked.version} is available, signed by ${checked.signedBy} (${fingerprint}):`,
      ...(note ? [`  notes: ${note}`] : []),
      ...Object.keys(bundle.files).sort().map((rel) => `  ${rel}`),
      `Install bodian-reporter ${checked.version}? [y/N]`,
    ].join("\n");
    if (!(await ask(question))) return { refused: "the update was not installed" };

    const target = path.join(dir, checked.version);
    if (fs.existsSync(target)) return { refused: `bodian-reporter ${checked.version} is already installed` };

    fs.mkdirSync(dir, { recursive: true });
    staging = fs.mkdtempSync(path.join(dir, ".staging-"));
    for (const rel of Object.keys(bundle.files).sort()) {
      const full = path.join(staging, ...rel.split("/"));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, Buffer.from(bundle.files[rel], "base64"), { flag: "wx" });
    }
    fs.writeFileSync(path.join(staging, "manifest.json"), bundle.manifest, { flag: "wx" });
    fs.writeFileSync(path.join(staging, "manifest.sig"), `${bundle.signature}\n`, { flag: "wx" });

    // The same check that would run on the next start, now that the bytes are on disk: it refuses links and anything
    // the manifest did not name.
    const written = verifyRelease(staging, keys);
    if (!written.ok) {
      removeStaging(staging);
      staging = "";
      return { refused: written.why };
    }
    if (written.version !== checked.version) {
      removeStaging(staging);
      staging = "";
      return { refused: "the written release is not the one that was checked" };
    }
    if (fs.existsSync(target)) {
      removeStaging(staging);
      staging = "";
      return { refused: `bodian-reporter ${checked.version} is already installed` };
    }

    fs.renameSync(staging, target);
    staging = ""; // the folder is now the version, not staging: a failure after this removes nothing
    log(`Installed ${checked.version}. Start the reporter again to use it.`);
    return { installed: checked.version };
  } catch (error) {
    removeStaging(staging);
    return { refused: error instanceof Refusal ? error.message : `the update failed (${error.code || error.message})` };
  }
}

module.exports = { update, askYes };
