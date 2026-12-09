"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const reporter = require("./reporter");

// The hand-off and the pinned keys are passed in, so these tests never depend on the files Part A is changing, and the
// loop and the updater are stubbed in the module cache, so nothing here reaches a real street or GitHub.

function capture(t) {
  const out = [];
  const err = [];
  const log = console.log;
  const error = console.error;
  console.log = (...args) => out.push(args.join(" "));
  console.error = (...args) => err.push(args.join(" "));
  t.after(() => { console.log = log; console.error = error; });
  return { out, err };
}

function withEnv(t, name, value) {
  const before = process.env[name];
  process.env[name] = value;
  t.after(() => { if (before === undefined) delete process.env[name]; else process.env[name] = before; });
}

function withModule(t, id, exports) {
  const file = require.resolve(id);
  const before = require.cache[file];
  require.cache[file] = { id: file, filename: file, loaded: true, exports, children: [], paths: [] };
  t.after(() => { if (before) require.cache[file] = before; else delete require.cache[file]; });
}

test("fingerprint prints each usable pinned key and ignores one with no fingerprint or no public key", async (t) => {
  const { out } = capture(t);
  await reporter.main(["fingerprint"], {
    keys: [
      { name: "main", fingerprint: "AAAA-BBBB", publicKey: "a-key" },
      { name: "empty", fingerprint: "", publicKey: "a-key" },
      { name: "gone", fingerprint: "CCCC-DDDD", publicKey: "" },
    ],
    findHandOff: () => null,
  });
  assert.deepEqual(out, ["main: AAAA-BBBB"]);
});

test("fingerprint says there is no pinned key yet", async (t) => {
  const { out } = capture(t);
  await reporter.main(["fingerprint"], { keys: [], findHandOff: () => null });
  assert.deepEqual(out, ["this copy has no release key pinned yet"]);
});

test("fingerprint hands off to a newer copy like every other command", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bodian-fingerprint-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "reporter.js"), "module.exports = { main: (args, opts) => { globalThis.__handed = { args, opts }; } };\n");
  t.after(() => { delete globalThis.__handed; });
  const calls = [];
  const { out } = capture(t);
  await reporter.main(["fingerprint"], {
    keys: [],
    findHandOff: (input) => { calls.push(input); return { folder: dir, version: "9.9.9" }; },
  });
  assert.equal(calls.length, 1, "fingerprint checks for a newer copy");
  assert.equal(calls[0].self, __dirname, "the running folder is passed so this copy is never handed to itself");
  assert.deepEqual(globalThis.__handed.args, ["fingerprint"]);
  assert.deepEqual(out, ["Using bodian-reporter 9.9.9"]);
});

test("a hand-off that returns this copy's own folder is not followed", async (t) => {
  // On Windows the same folder can be spelled another way; both must be recognised as this copy.
  const spelled = process.platform === "win32" ? __dirname.toUpperCase() : __dirname;
  const { out } = capture(t);
  await reporter.main(["version"], { keys: [], findHandOff: () => ({ folder: spelled, version: "9.9.9" }) });
  assert.deepEqual(out, [`bodian-reporter ${reporter.VERSION}`], "the folder this copy runs from is never run again");
});

test("connect --name is read in either form", () => {
  assert.deepEqual(reporter.connectArgs(["https://street.example", "--name", "Desk PC"]), { target: "https://street.example", name: "Desk PC" });
  assert.deepEqual(reporter.connectArgs(["--name=Desk PC", "https://street.example"]), { target: "https://street.example", name: "Desk PC" });
  assert.deepEqual(reporter.connectArgs(["https://street.example"]), { target: "https://street.example", name: "" });
});

test("the hand-off runs first for version, and a skipped check is said before the command", async (t) => {
  const calls = [];
  const { out } = capture(t);
  await reporter.main(["version"], {
    keys: [],
    findHandOff: (input) => { calls.push(input); return { skipped: "the newer copy did not verify" }; },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].version, reporter.VERSION);
  assert.deepEqual(calls[0].keys, []);
  assert.deepEqual(out, ["the newer copy did not verify", `bodian-reporter ${reporter.VERSION}`]);
});

test("a newer copy that verifies takes over and is left free to hand off again", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bodian-handoff-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "reporter.js"), "module.exports = { main: (args, opts) => { globalThis.__handed = { args, opts }; } };\n");
  t.after(() => { delete globalThis.__handed; });
  const { out } = capture(t);
  await reporter.main(["version"], { keys: [], findHandOff: () => ({ folder: dir, version: "9.9.9" }) });
  assert.deepEqual(globalThis.__handed.args, ["version"]);
  assert.equal(globalThis.__handed.opts, undefined, "no handedOff flag: the newer copy runs its own hand-off check");
  assert.deepEqual(out, ["Using bodian-reporter 9.9.9"]);
});

test("a hand-off to a version that is not strictly newer is refused, so the chain cannot loop", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bodian-stuck-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "reporter.js"), "module.exports = { main: () => { globalThis.__handed = true; } };\n");
  t.after(() => { delete globalThis.__handed; });
  const { out } = capture(t);
  await reporter.main(["version"], { keys: [], findHandOff: () => ({ folder: dir, version: reporter.VERSION }) });
  assert.equal(globalThis.__handed, undefined, "an equal version is never handed off to");
  assert.deepEqual(out, [`bodian-reporter ${reporter.VERSION}`]);

  await reporter.main(["version"], { keys: [], findHandOff: () => ({ folder: dir, version: "0.0.1" }) });
  assert.equal(globalThis.__handed, undefined, "an older version is never handed off to");
  assert.deepEqual(out, [`bodian-reporter ${reporter.VERSION}`, `bodian-reporter ${reporter.VERSION}`]);
});

test("a copy told it was handed off still runs its own hand-off check", async (t) => {
  let calls = 0;
  const { out } = capture(t);
  await reporter.main(["version"], {
    handedOff: true,
    keys: [],
    findHandOff: () => { calls += 1; return { skipped: "the newer copy did not verify" }; },
  });
  assert.equal(calls, 1, "the handed-off flag no longer stops the check, so a new key can be introduced");
  assert.deepEqual(out, ["the newer copy did not verify", `bodian-reporter ${reporter.VERSION}`]);
});

test("update is given this copy's pinned keys", async (t) => {
  let seen = null;
  withModule(t, "./lib/update", { update: async (options) => { seen = options; return { refused: "no update here" }; } });
  const { out } = capture(t);
  const keys = [{ name: "main", fingerprint: "AAAA", publicKey: "a-key" }];
  await reporter.main(["update"], { keys, findHandOff: () => null });
  assert.equal(seen.version, reporter.VERSION);
  assert.deepEqual(seen.keys, keys);
  assert.deepEqual(out, ["Not updated: no update here"]);
});

test("status prints a refused floor and says a floor lists no folders", async (t) => {
  withEnv(t, "BODIAN_HUB_URL", "https://street.example");
  withEnv(t, "BODIAN_HUB_TOKEN", "a-key");
  withEnv(t, "BODIAN_PC_NAME", "test-pc");
  withModule(t, "./lib/run", {
    fetchRegistry: async () => ({
      floors: [
        { building: "b1", id: "bad", folders: ["not-a-path"] },
        { building: "b1", id: "empty", folders: [] },
      ],
    }),
  });
  const { out } = capture(t);
  await reporter.main(["status"], { keys: [], findHandOff: () => null });
  assert.ok(out.includes('"b1/bad" was left out: a folder is not a full path on this PC'), out.join("\n"));
  assert.ok(out.some((line) => line.includes('"b1/empty"  no folders listed')), out.join("\n"));
});

test("allow prints a refused floor and returns by itself when nothing is waiting", async (t) => {
  withEnv(t, "BODIAN_HUB_URL", "https://street.example");
  withEnv(t, "BODIAN_HUB_TOKEN", "a-key");
  withEnv(t, "BODIAN_PC_NAME", "test-pc");
  withModule(t, "./lib/run", { fetchRegistry: async () => ({ floors: [{ building: "b1", id: "bad", folders: ["not-a-path"] }] }) });
  const { out } = capture(t);
  await reporter.main(["allow"], { keys: [], findHandOff: () => null });
  assert.ok(out.includes('"b1/bad" was left out: a folder is not a full path on this PC'), out.join("\n"));
  assert.ok(out.some((line) => line.includes("Nothing is waiting")), out.join("\n"));
});
