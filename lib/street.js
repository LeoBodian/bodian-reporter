// The floors a street offers this PC, and the folders this PC has been allowed to read for them. A floor is read only
// when every one of its folders was approved here, so a floor that is malformed, or one that names folders this PC
// never approved, is dropped before anything is read.
//
// The reporter does not use the hub's registry.js: it checks the street's own answer here. The folder rule and the
// allow-list are kept in step with the hub's registry, so the two agree on a PC that runs both.
//
// Each entry is one folder of one floor of one building of one street (its origin), so an OK given for a floor is not an
// OK for another floor, building or street. A folder is compared the way this PC's filesystem compares paths: without
// its final slash, and without regard to case only on Windows.
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const MAX_FOLDERS = 4; // the same limit as the hub's registry
const MAX_FOLDER = 250;
const MAX_FLOORS = 24; // the same limit as the hub's registry
const ID = /^[a-z0-9-]{1,40}$/;
// A folder is the full path of a project on this PC, with nothing in it that could not be part of one.
const FOLDER = /^([a-z]:)?\/[^\u0000-\u001f"<>|?*]{1,250}$/i;
// A control, formatting or line-separator character is never part of a real path; it is also not shown raw.
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const FOLDER_REASON = "a folder is not a full path on this PC";
const FOLDER_LIMIT_REASON = "a floor can name at most 4 folders";

// Text that came from the street or from a file, made safe for a terminal: a quote and a backslash are escaped so the
// quoted whole cannot be broken, every control, formatting and line-separator character is written out, and the whole is
// quoted so a path's ends are never in doubt.
function shown(value) {
  let out = "";
  for (const char of String(value ?? "")) {
    if (char === "\\") out += "\\\\";
    else if (char === "\"") out += "\\\"";
    else out += UNSAFE.test(char) ? `\\u{${char.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}}` : char;
  }
  return `"${out}"`;
}

const foldersFileFor = () => path.join(os.homedir(), ".bodian-folders.json");

const folderKey = (value, platform = process.platform) => {
  const text = String(value ?? "").trim().replaceAll("\\", "/").replace(/\/+$/, "");
  return platform === "win32" ? text.toLowerCase() : text;
};
const approvalKey = (street, building, floor, folder, platform = process.platform) => JSON.stringify([street, building, floor, folderKey(folder, platform)]);

// The one form a street is named in here: its https origin, lower case.
const originOf = (value) => {
  try { return new URL(value).origin.toLowerCase(); } catch { return ""; }
};

// A floor's folders, or the plain reason it cannot be used. Folders are kept as the registry keeps them: forward slashes,
// no final slash, no duplicate (whatever its case), and at most four of them. Anything else makes the whole floor
// unusable, and it is dropped rather than half-read.
function cleanFoldersWithReason(value) {
  if (!Array.isArray(value)) return { reason: FOLDER_REASON };
  const out = [];
  for (const one of value) {
    // Checked before trimming: trim() also removes U+0085 and U+2028, which must refuse the folder, not vanish.
    if (typeof one !== "string" || one.length > 300 || UNSAFE.test(one)) return { reason: FOLDER_REASON };
    const text = one.trim().replaceAll("\\", "/").replace(/\/+$/, "");
    if (!FOLDER.test(text) || UNSAFE.test(text)) return { reason: FOLDER_REASON };
    if (!out.some((kept) => kept.toLowerCase() === text.toLowerCase())) out.push(text);
  }
  // Counted after duplicates are dropped, so the same folder nine times is still one folder.
  if (out.length > MAX_FOLDERS) return { reason: FOLDER_LIMIT_REASON };
  return { folders: out };
}

// The cleaned folders alone, or null when the floor is not usable; kept for callers that only need the list.
const cleanFolders = (value) => cleanFoldersWithReason(value).folders ?? null;

// The street's answer to /api/registry, as this PC will use it. A building and a floor id must look like one; the same
// floor named twice in one answer is kept once; a building keeps the first 24 floors it lists, as the hub's registry
// does. A floor whose folders break the rule is not lost silently: it comes back in `refused` with a short reason.
function readFloors(list) {
  const floors = [];
  const refused = [];
  const seen = new Set();
  const perBuilding = new Map();
  for (const raw of Array.isArray(list) ? list : []) {
    if (!raw || typeof raw !== "object") continue;
    const building = typeof raw.building === "string" ? raw.building : "";
    const id = typeof raw.id === "string" ? raw.id : "";
    if (!ID.test(building)) continue;
    // The hub's registry takes the first 24 entries of a building before it checks them; count them the same way.
    const count = perBuilding.get(building) ?? 0;
    perBuilding.set(building, count + 1);
    if (!ID.test(id)) continue;
    if (count >= MAX_FLOORS) {
      refused.push({ building, id, reason: "this building lists more floors than it may" });
      continue;
    }
    if (seen.has(`${building}/${id}`)) continue;
    seen.add(`${building}/${id}`);
    const cleaned = cleanFoldersWithReason(raw.folders ?? []);
    if (cleaned.reason) {
      refused.push({ building, id, reason: cleaned.reason });
      continue;
    }
    floors.push({ building, id, folders: cleaned.folders });
  }
  return { floors, refused };
}

const cleanFloors = (list) => readFloors(list).floors;

const entryKey = (entry) => `${entry.building}/${entry.id}`;

function readFoldersFile(file) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { return []; }
  try {
    const data = JSON.parse(text);
    const list = Array.isArray(data?.allowed) ? data.allowed : [];
    return list.filter((one) => one && ["street", "building", "floor", "folder"].every((key) => typeof one[key] === "string" && one[key].trim()))
      .map((one) => ({ street: one.street, building: one.building, floor: one.floor, folder: one.folder.trim() }));
  } catch { return []; }
}

function writeFoldersFile(file, allowed) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify({ allowed }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
  try { fs.chmodSync(file, 0o600); } catch { /* Windows has no mode */ }
}

const approvedSet = (allowed) => new Set(allowed.map((one) => approvalKey(one.street, one.building, one.floor, one.folder)));

// A floor is read and reported only when it names at least one folder and every one of them was approved on this PC for
// this very floor of this very building of this street.
const isEntryApproved = (entry, street, set) => entry.folders.length >= 1
  && entry.folders.every((folder) => set.has(approvalKey(street, entry.building, entry.id, folder)));

function dedupe(list) {
  const seen = new Set();
  const out = [];
  for (const one of list) {
    const key = approvalKey(one.street, one.building, one.floor, one.folder);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(one);
  }
  return out;
}

// Approve exactly the folders of this one floor; everything already allowed stays.
const approveFolders = (allowed, street, entry) => dedupe([...allowed,
  ...entry.folders.map((folder) => ({ street, building: entry.building, floor: entry.id, folder }))]);

// Forget every folder approved for this one floor of this one building of this street.
const forgetFloor = (allowed, street, building, floor) => allowed
  .filter((one) => !(one.street === street && one.building === building && one.floor === floor));

module.exports = {
  MAX_FOLDERS, MAX_FOLDER, MAX_FLOORS, ID, foldersFileFor, folderKey, approvalKey, originOf, shown, cleanFolders,
  cleanFloors, readFloors, entryKey, readFoldersFile, writeFoldersFile, approvedSet, isEntryApproved, approveFolders,
  forgetFloor,
};
