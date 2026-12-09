"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  checkAddress, isPrivateHost, cleanName, alreadyConnected, updateEnvFile, readEnvFile, saveSettings, postPair, apiUrl,
  connect, KEY_SHAPE, ENV_URL, ENV_TOKEN, ENV_NAME,
} = require("./connect");

// Every test here works on scratch files and injected system calls: the real environment, the real home folder and the
// real street are never touched.

test("connect.js takes an https address and refuses plain http for a street, whatever the host", () => {
  assert.deepEqual(checkAddress("https://street.example"), { ok: true, base: "https://street.example" });
  assert.equal(checkAddress("https://street.example/").base, "https://street.example");
  for (const plain of ["http://localhost:8080", "http://127.0.0.1:8080", "http://192.168.1.20:8080", "http://10.0.0.5:8080", "http://street.example", "http://8.8.8.8"]) {
    assert.equal(checkAddress(plain).ok, false, `${plain} is refused: a street address starts with https://`);
  }
  assert.equal(checkAddress("ftp://street.example").ok, false);
  assert.equal(checkAddress("https://user:secret@street.example").ok, false);
  assert.equal(checkAddress("https://street.example/?x=1").ok, false);
  assert.equal(checkAddress("https://street.example/other").ok, false, "only the street's own address");
  assert.equal(checkAddress("").ok, false);
  // IPv4 and IPv6 private addresses are recognised.
  assert.equal(isPrivateHost("192.168.1.20"), true);
  assert.equal(isPrivateHost("172.32.4.4"), false, "172.32 is public");
  assert.equal(isPrivateHost("::1"), true);
  assert.equal(isPrivateHost("[fd12::1]"), true);
  assert.equal(isPrivateHost("[fe80::1]"), false);
  assert.equal(apiUrl("https://street.example/"), "https://street.example/api/pair");
});

test("connect.js stops when a token is already set (also one saved for this user), and cleans a name of every control", () => {
  const none = () => "";
  assert.equal(alreadyConnected({ [ENV_TOKEN]: "a-key" }, none), true);
  assert.equal(alreadyConnected({ [ENV_TOKEN]: "   " }, none), false);
  assert.equal(alreadyConnected({}, none), false);
  assert.equal(alreadyConnected({}, (name) => (name === ENV_TOKEN ? "a-saved-key" : "")), true, "a key saved in the user's environment counts");
  assert.equal(cleanName("  Desk\u0000 PC  "), "Desk PC");
  assert.equal(cleanName("Desk\u0085top\u009f\u0080PC"), "Desk top PC", "C1 controls are dropped like the others");
  assert.equal(cleanName("x".repeat(40)).length, 30);
});

test("the key is taken only in the shape the street makes, 43 characters of base64url", () => {
  const good = require("node:crypto").randomBytes(32).toString("base64url");
  assert.equal(KEY_SHAPE.test(good), true);
  for (const bad of ["", good.slice(1), `${good}A`, "a b".padEnd(43, "a"), `${good.slice(0, 42)}!`, `${good.slice(0, 42)}\n`]) assert.equal(KEY_SHAPE.test(bad), false, JSON.stringify(bad));
});

test("on Windows the key goes to PowerShell on its input, never on a command line", () => {
  const key = require("node:crypto").randomBytes(32).toString("base64url");
  const calls = [];
  const run = (file, args, options) => { calls.push({ file, args, options }); return ""; };
  assert.equal(saveSettings("https://street.example", key, { platform: "win32", run, name: "Desk PC" }), "windows");
  for (const call of calls) assert.equal(JSON.stringify(call.args).includes(key), false, `${call.file} has the key in its arguments`);
  const shell = calls.find((call) => /powershell/i.test(call.file));
  assert.ok(shell, "PowerShell was used for the key");
  assert.equal(shell.options.input, `${key}\n`, "the key is on the input");
  assert.match(shell.args.join(" "), /SetEnvironmentVariable\('BODIAN_HUB_TOKEN',\[Console\]::In\.ReadLine\(\),'User'\)/);
  assert.ok(shell.args.includes("-NoProfile") && shell.args.includes("-NonInteractive"));
  assert.ok(calls.some((call) => call.file === "setx" && call.args[0] === ENV_URL && call.args[1] === "https://street.example"), "the address may stay an argument");
  assert.ok(calls.some((call) => call.file === "setx" && call.args[0] === ENV_NAME && call.args[1] === "Desk PC"), "the chosen name is saved, and is not a secret");
  assert.throws(() => saveSettings("https://street.example", key, { platform: "win32", run: () => { throw new Error("no"); } }), /Could not save/);
});

test("connect.js sends only the code and the PC's name to /api/pair", async () => {
  let seen = null;
  const answer = await postPair("https://street.example", { code: "ABCD1234", name: "Desk-PC" }, async (url, options) => {
    seen = { url, options };
    return new Response(JSON.stringify({ key: "a-key", account: { name: "An Owner" } }), { status: 200 });
  });
  assert.equal(seen.url, "https://street.example/api/pair");
  assert.equal(seen.options.method, "POST");
  assert.deepEqual(JSON.parse(seen.options.body), { code: "ABCD1234", name: "Desk-PC" });
  assert.equal(answer.ok, true);
  assert.equal(answer.data.key, "a-key");
  assert.equal(seen.options.redirect, "error", "a street's redirect is an error, never followed");

  // An answer far bigger than a key and a name is not read, let alone believed.
  const huge = await postPair("https://street.example", { code: "ABCD1234", name: "PC" }, async () => new Response(JSON.stringify({ key: "k", pad: "x".repeat(200 * 1024) }), { status: 200 }));
  assert.deepEqual(huge.data, {});
});

test("the env file keeps other lines and replaces both values without a duplicate", () => {
  const before = `# old\n${ENV_URL}='https://old.example'\nexport SOMETHING_ELSE=1\n`;
  const after = updateEnvFile(before, "https://new.example", "new-key");
  assert.match(after, /# old/);
  assert.match(after, /SOMETHING_ELSE=1/);
  assert.match(after, /export BODIAN_HUB_URL='https:\/\/new\.example'/);
  assert.match(after, /export BODIAN_HUB_TOKEN='new-key'/);
  assert.equal(after.match(/BODIAN_HUB_URL/g).length, 1);
  assert.equal(after.match(/BODIAN_HUB_TOKEN/g).length, 1);
  assert.doesNotMatch(after, /old\.example/);

  // The chosen PC name sits beside them, replaced rather than duplicated.
  const named = updateEnvFile(`${after}export BODIAN_PC_NAME='Old PC'\n`, "https://new.example", "new-key", "Desk PC");
  assert.match(named, /export BODIAN_PC_NAME='Desk PC'/);
  assert.equal(named.match(/BODIAN_PC_NAME/g).length, 1);
});

test("the env file is read back exactly as it was written, quote inside a value included", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bodian-connect-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, ".bodian-hub-env");
  fs.writeFileSync(file, updateEnvFile("# keep\nSOMETHING=1\n", "https://street.example", "a'b"));
  assert.deepEqual(readEnvFile(file), { SOMETHING: "1", BODIAN_HUB_URL: "https://street.example", BODIAN_HUB_TOKEN: "a'b" });
  assert.deepEqual(readEnvFile(path.join(dir, "missing")), {});
});

test("connect refuses quietly where nothing can be typed or where a key is already there", async () => {
  const none = await connect("", {});
  assert.equal(none.ok, false);
  assert.match(none.error, /Give the street's address/);
  const twice = await connect("https://street.example", { env: { [ENV_TOKEN]: "a-key" }, platform: "linux" });
  assert.equal(twice.ok, false);
  assert.match(twice.error, /already connected/);
});

test("connect sends the chosen name, cleaned, and saves it beside the key", async (t) => {
  const { PassThrough } = require("node:stream");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bodian-connect-name-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = require("node:crypto").randomBytes(32).toString("base64url");
  const input = new PassThrough();
  input.write("K7QM-2HXD\n");
  const output = new PassThrough();
  const result = await connect("https://street.example", {
    env: {}, platform: "linux", home: dir, run: () => "", hostname: () => "desk-pc", name: "  My\u0000 PC  ",
    input, output,
    fetch: async () => new Response(JSON.stringify({ key, account: { name: "An Owner" } }), { status: 200 }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.name, "My PC", "the chosen name is cleaned");
  assert.equal(result.account, "An Owner");
  const saved = readEnvFile(path.join(dir, ".bodian-hub-env"));
  assert.equal(saved[ENV_NAME], "My PC", "the chosen name is saved beside the key");
  assert.equal(saved.BODIAN_HUB_URL, "https://street.example");
  assert.equal(saved.BODIAN_HUB_TOKEN, key);
});
