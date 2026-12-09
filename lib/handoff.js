// The hand-off: after an update is installed, the older copy that is running starts the newer one.
//
// It trusts only the keys pinned in this copy, never the newer copy's own pinned.json: a newer folder has not run yet, so
// its word about its own keys means nothing. A folder whose signed version differs from its name is skipped too, so the
// name on disk is always the version that was signed. Candidates are tried from the newest down, so one broken newest
// copy does not block a good older one.
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { verifyRelease, compareVersions, loadKeys, VERSION } = require("./release");

// Where installed versions live. Tests and the caller may pass another folder instead.
function versionsDir() {
  return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), ".local", "share"), "bodian-reporter", "versions");
}

// A folder as the disk really spells it, so `1.2.0`, `1.2.0/../1.2.0` and, on Windows, `1.2.0` in another case all
// compare equal. A folder that cannot be resolved falls back to its resolved spelling.
function realFolder(folder) {
  let real;
  try {
    real = fs.realpathSync.native ? fs.realpathSync.native(folder) : fs.realpathSync(folder);
  } catch {
    real = path.resolve(folder);
  }
  return process.platform === "win32" ? real.toLowerCase() : real;
}

// The newest installed folder strictly newer than this copy, as { folder, version, signedBy }; null when there is none;
// or { skipped } when there were candidates and none verified, listing each one and why, newest first, so the caller
// can say why and carry on. `self` is the folder the running copy lives in; it is never handed off to, so a check that
// sees its own folder cannot loop.
function findHandOff({ version, keys, dir = versionsDir(), self = "" }) {
  const pinned = loadKeys(keys);
  if (!pinned.ok) return { skipped: pinned.why };
  if (typeof version !== "string" || !VERSION.test(version)) return { skipped: "this copy's version is not known" };

  let names;
  try {
    names = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null; // no versions folder yet: this is the only copy
  }

  const selfReal = self ? realFolder(self) : "";
  const candidates = names
    .filter((entry) => entry.isDirectory() && VERSION.test(entry.name) && compareVersions(entry.name, version) > 0)
    .map((entry) => entry.name)
    .sort(compareVersions);
  if (!candidates.length) return null;

  // Newest first, so the reason shown for each candidate is in the order they were tried, on one line. A reason can
  // quote a file name, so a line break in one is folded to a space and cannot split the report.
  const oneLine = (text) => String(text).replace(/[\r\n]+/g, " ");
  const skipped = [];
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const name = candidates[index];
    const folder = path.join(dir, name);
    if (selfReal && realFolder(folder) === selfReal) continue;
    const checked = verifyRelease(folder, keys);
    if (!checked.ok) {
      skipped.push(`${name}: ${oneLine(checked.why)}`);
      continue;
    }
    if (checked.version !== name) {
      skipped.push(`${name}: the folder name does not match the signed version`);
      continue;
    }
    return { folder, version: name, signedBy: checked.signedBy };
  }
  return skipped.length ? { skipped: skipped.join("; ") } : null;
}

module.exports = { versionsDir, findHandOff };
