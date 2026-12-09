"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  cleanFloors, readFloors, cleanFolders, shown, folderKey, approvalKey, originOf, entryKey, readFoldersFile,
  writeFoldersFile, approvedSet, isEntryApproved, approveFolders, forgetFloor, MAX_FOLDERS, MAX_FOLDER, MAX_FLOORS,
} = require("./street");
// The hub's own registry is used here only to prove the two keep the same floors; the reporter never requires it. It is
// there only when the reporter sits inside the hub's repo, so the comparison is skipped in the reporter's own repo.
let Registry = null;
try { ({ Registry } = require("../../agent_office/registry.js")); } catch { /* the reporter's own repo */ }

const origin = "https://street.example";

// The street is not trusted to send sensible floors: a building, a floor id, and its folders are checked here, and
// anything else is dropped before this PC reads a single transcript.

test("a floor must name a plain building and floor and at most four short folder strings", () => {
  assert.deepEqual(cleanFloors([{ building: "b1", id: "f1", folders: ["/work/a/"] }]), [{ building: "b1", id: "f1", folders: ["/work/a"] }]);
  assert.deepEqual(cleanFloors([{ building: "b1", id: "f1", folders: ["W:\\proj\\"] }]), [{ building: "b1", id: "f1", folders: ["W:/proj"] }]);
  assert.deepEqual(cleanFloors([{ building: "b1", id: "f1", folders: [] }]), [{ building: "b1", id: "f1", folders: [] }], "a floor with no folders is kept, and waits");
  assert.deepEqual(cleanFloors([{ building: "b1", id: "f1" }]), [{ building: "b1", id: "f1", folders: [] }], "no folders field is an empty list");

  const forty = "a".repeat(40);
  assert.equal(cleanFloors([{ building: forty, id: forty, folders: [] }]).length, 1);
  for (const bad of ["", "B1", "a_b", "a b", "a".repeat(41), "../x", "-".repeat(40) + "a"]) {
    assert.deepEqual(cleanFloors([{ building: bad, id: "f1", folders: [] }]), [], `building ${JSON.stringify(bad)} is dropped`);
    assert.deepEqual(cleanFloors([{ building: "b1", id: bad, folders: [] }]), [], `floor ${JSON.stringify(bad)} is dropped`);
  }
  for (const raw of [null, 1, "floor", []]) assert.deepEqual(cleanFloors([raw]), [], `${JSON.stringify(raw)} is dropped`);

  assert.deepEqual(cleanFloors([{ building: "b1", id: "f1", folders: "W:/a" }]), [], "folders must be a list");
  assert.deepEqual(cleanFloors([{ building: "b1", id: "f1", folders: ["/a", "/b", "/c", "/d", "/e"] }]), [], "five folders are too many");
  assert.equal(cleanFloors([{ building: "b1", id: "f1", folders: Array(9).fill("/a") }]).length, 1, "the same folder is one folder however often it is listed");
  assert.deepEqual(cleanFloors([{ building: "b1", id: "f1", folders: ["/a", 7] }]), [], "a folder must be a string");
  assert.deepEqual(cleanFloors([{ building: "b1", id: "f1", folders: [`/${"a".repeat(MAX_FOLDER)}`] }]),
    [{ building: "b1", id: "f1", folders: [`/${"a".repeat(MAX_FOLDER)}`] }], "250 characters after the slash is a full path");
  assert.deepEqual(cleanFloors([{ building: "b1", id: "f1", folders: [`/${"a".repeat(MAX_FOLDER + 1)}`] }]), [], "251 characters after the slash is not");
  assert.deepEqual(cleanFloors([{ building: "b1", id: "f1", folders: [`/${"a".repeat(MAX_FOLDER)}${" ".repeat(60)}`] }]), [], "a raw string over 300 characters is not a path");
  assert.deepEqual(cleanFloors([{ building: "b1", id: "f1", folders: [""] }]), [], "an empty folder is not a folder");
  assert.deepEqual(cleanFloors([{ building: "b1", id: "f1", folders: ["   "] }]), [], "spaces are not a folder");

  assert.deepEqual(cleanFloors([{ building: "b1", id: "f1", folders: ["/work/A", "/work/a"] }]),
    [{ building: "b1", id: "f1", folders: ["/work/A"] }], "folders that differ only by case are one folder, as the registry keeps them");

  assert.deepEqual(cleanFloors([{ building: "b1", id: "f1", folders: ["/a"] }, { building: "b1", id: "f1", folders: ["/b"] }]),
    [{ building: "b1", id: "f1", folders: ["/a"] }], "the same floor twice is kept once");
  assert.deepEqual(cleanFloors([{ building: "b1", id: "f1", folders: ["/a"] }, { building: "b2", id: "f1", folders: ["/a"] }]).length, 2,
    "the same floor id in two buildings stays two floors");
  assert.deepEqual(cleanFloors("nope"), []);
  assert.deepEqual(cleanFolders(["/a", "/b"]), ["/a", "/b"]);
});

test("a folder with a control, formatting or line-separator character is refused, and the floor is named in refused", () => {
  for (const bad of ["/work/a\u001b", "/work/a\u007f", "/work/a\u009b", "/work/a\u0085", "/work/a\u202e", "/work/a\u200b", "/work/a\u2028", "/work/a\u2029"]) {
    assert.equal(cleanFolders([bad]), null, `${JSON.stringify(bad)} is not a folder`);
  }
  const { floors, refused } = readFloors([{ building: "b1", id: "f1", folders: ["/work/good", "/work/a\u202e"] }]);
  assert.deepEqual(floors, []);
  assert.deepEqual(refused, [{ building: "b1", id: "f1", reason: "a folder is not a full path on this PC" }]);
  assert.deepEqual(readFloors([{ building: "b1", id: "f1", folders: ["/a"] }]).refused, []);
});

test("a floor with more than four folders is refused for that reason, not for a bad path", () => {
  const many = readFloors([{ building: "b1", id: "f1", folders: ["/a", "/b", "/c", "/d", "/e"] }]);
  assert.deepEqual(many.floors, []);
  assert.deepEqual(many.refused, [{ building: "b1", id: "f1", reason: "a floor can name at most 4 folders" }]);
  assert.deepEqual(readFloors([{ building: "b1", id: "f1", folders: ["/a", "/b", "/c", "/d"] }]).refused, [], "four folders are allowed");
  assert.deepEqual(readFloors([{ building: "b1", id: "f1", folders: Array(9).fill("/a") }]).refused, [], "nine copies of one folder are one folder");
});

test("a building keeps at most 24 floors, as the hub's registry does", () => {
  const many = Array.from({ length: MAX_FLOORS + 1 }, (_, index) => ({ building: "b1", id: `f${index}`, folders: [`/work/${index}`] }));
  const { floors, refused } = readFloors(many);
  assert.equal(floors.length, MAX_FLOORS);
  assert.equal(refused.length, 1);
  assert.match(refused[0].reason, /more floors/);
});

test("the reporter keeps the same floors and folders as the hub's registry for a mixed list", { skip: !Registry && "the hub's code is not here" }, () => {
  const mixed = [
    { building: "b1", id: "one", folders: ["/work/a/", "W:\\work\\b\\"] },
    { building: "b1", id: "two", folders: ["/work/c", "/work/C/"] },
    { building: "b1", id: "three", folders: [] },
    { building: "b1", id: "four", folders: ["not-a-path"] },
    { building: "b1", id: "five", folders: ["/a", "/b", "/c", "/d", "/e"] },
    { building: "b1", id: "six", folders: ["/ok", 7] },
    { building: "b1", id: "seven" },
    null,
    "x",
  ];
  const ours = readFloors(mixed).floors.map((floor) => ({ id: floor.id, folders: floor.folders }));
  const hub = new Registry("", mixed).floors.map((floor) => ({ id: floor.id, folders: floor.folders }));
  assert.deepEqual(ours, hub);
});

test("shown quotes text and writes every character a terminal must not take raw", () => {
  const chars = ["\u001b", "\r", "\n", "\u009b", "\u0085", "\u202e", "\u202c", "\u200b", "\u2028", "\u2029"];
  for (const char of chars) {
    const code = char.codePointAt(0).toString(16).toUpperCase().padStart(4, "0");
    assert.equal(shown(`a${char}b`), `"a\\u{${code}}b"`, `${JSON.stringify(char)} is escaped`);
  }
  assert.equal(shown("/work/a"), "\"/work/a\"");
  assert.equal(shown(undefined), "\"\"");
});

test("shown escapes its own quote and backslash so the quoted text cannot be broken", () => {
  // An account name the street chose, with quotes in it: what a terminal shows is still one quoted name.
  assert.equal(shown('X". This PC is "Y'), '"X\\". This PC is \\"Y"');
  assert.equal(shown("W:\\work"), '"W:\\\\work"');
});

test("a floor is approved only for its own street, building, floor and folder", () => {
  const entry = { building: "b1", id: "f1", folders: ["/a", "/b"] };
  const one = [{ street: origin, building: "b1", floor: "f1", folder: "/a" }];
  assert.equal(isEntryApproved(entry, origin, approvedSet(one)), false, "one folder of two is not enough");
  const both = [{ street: origin, building: "b1", floor: "f1", folder: "/a" }, { street: origin, building: "b1", floor: "f1", folder: "/b" }];
  assert.equal(isEntryApproved(entry, origin, approvedSet(both)), true);
  assert.equal(isEntryApproved(entry, "https://another.example", approvedSet(both)), false, "an OK for one street is not an OK for another");
  assert.equal(isEntryApproved({ ...entry, building: "b2" }, origin, approvedSet(both)), false, "not for another building");
  assert.equal(isEntryApproved({ ...entry, id: "f2" }, origin, approvedSet(both)), false, "not for another floor");
  assert.equal(isEntryApproved({ ...entry, folders: [...entry.folders, "/c"] }, origin, approvedSet(both)), false, "not when a new folder appears");
  assert.equal(isEntryApproved({ ...entry, folders: [] }, origin, approvedSet([])), false, "a floor with no folders waits");
  assert.equal(entryKey(entry), "b1/f1");
});

test("a folder is compared the way this PC's filesystem is: no final slash, case only on Windows", () => {
  assert.equal(folderKey("W:\\X\\", "win32"), "w:/x");
  assert.equal(folderKey("W:\\X\\", "linux"), "W:/X");
  assert.equal(folderKey("/a/b///", "linux"), "/a/b");
  assert.equal(approvalKey("s", "b", "f", "/A", "win32"), approvalKey("s", "b", "f", "/a", "win32"));
  assert.notEqual(approvalKey("s", "b", "f", "/A", "linux"), approvalKey("s", "b", "f", "/a", "linux"));
  assert.notEqual(approvalKey("s1", "b", "f", "/a"), approvalKey("s2", "b", "f", "/a"));
  assert.notEqual(approvalKey("s", "b1", "f", "/a"), approvalKey("s", "b2", "f", "/a"));
  assert.notEqual(approvalKey("s", "b", "f1", "/a"), approvalKey("s", "b", "f2", "/a"));
  assert.equal(originOf("https://Street.Example/x"), "https://street.example");
  assert.equal(originOf("not a url"), "");
});

test("approving one floor adds exactly its folders; forgetting it leaves the others", () => {
  const entry = { building: "b1", id: "f1", folders: ["/a", "/b"] };
  const list = approveFolders([], origin, entry);
  assert.equal(list.length, 2);
  assert.equal(approveFolders(list, origin, entry).length, 2, "the same folders are not added twice");
  const other = approveFolders(list, origin, { building: "b2", id: "f1", folders: ["/a"] });
  assert.equal(other.length, 3);
  assert.deepEqual(forgetFloor(other, origin, "b1", "f1"), [{ street: origin, building: "b2", floor: "f1", folder: "/a" }]);
  assert.deepEqual(forgetFloor(other, "https://another.example", "b1", "f1"), other, "another street's entries are not touched");
});

test("the allow-list is a mode-600 JSON file written whole, and only sensible entries are read back", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bodian-folders-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, ".bodian-folders.json");
  const allowed = [
    { street: origin, building: "b1", floor: "f1", folder: "/a" },
    { street: origin, building: "b1", floor: "f1", folder: "/b" },
  ];
  writeFoldersFile(file, allowed);
  assert.deepEqual(readFoldersFile(file), allowed);
  assert.equal(fs.existsSync(`${file}.tmp`), false, "the temporary file is renamed, not left behind");
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  fs.writeFileSync(file, JSON.stringify({ allowed: [allowed[0], { street: origin }, "x", { street: "", building: "b", floor: "f", folder: "/x" }] }));
  assert.deepEqual(readFoldersFile(file), [allowed[0]]);
  fs.writeFileSync(file, "not json");
  assert.deepEqual(readFoldersFile(file), []);
  assert.deepEqual(readFoldersFile(path.join(dir, "missing")), []);
});
