"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fingerprintOf, verifyRelease } = require("./release");
const { update } = require("./update");

const SOURCE = "https://api.github.com/repos/LeoBodian/bodian-reporter/releases/latest";
const BUNDLE_URL = "https://github.com/LeoBodian/bodian-reporter/releases/download/v1.1.0/bodian-reporter-1.1.0.json";
const KEYS = crypto.generateKeyPairSync("ed25519");
const PEM = KEYS.publicKey.export({ type: "spki", format: "pem" });
const PIN = fingerprintOf(PEM);
const PINNED = [{ name: "main", fingerprint: PIN, publicKey: PEM }];

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bodian-update-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function bundleFor(version = "1.1.0", files = { "reporter.js": "module.exports = { main() {} };\n" }, notes) {
  // Every real bundle carries a package.json naming the signed version.
  const all = { "package.json": `${JSON.stringify({ name: "bodian-reporter", version })}\n`, ...files };
  const listed = {};
  const encoded = {};
  for (const [rel, text] of Object.entries(all)) {
    const bytes = Buffer.from(text, "utf8");
    listed[rel] = crypto.createHash("sha256").update(bytes).digest("hex");
    encoded[rel] = bytes.toString("base64");
  }
  const manifest = `${JSON.stringify({ name: "bodian-reporter", version, files: listed, ...(notes ? { notes } : {}) }, null, 2)}\n`;
  return { manifest, signature: crypto.sign(null, Buffer.from(manifest, "utf8"), KEYS.privateKey).toString("base64"), files: encoded };
}

function releaseFor(version = "1.1.0", asset = BUNDLE_URL) {
  return JSON.stringify({ tag_name: `v${version}`, assets: [{ name: `bodian-reporter-${version}.json`, browser_download_url: asset }] });
}

const ok = (body) => new Response(body, { status: 200 });
const redirect = (location) => new Response(null, { status: 302, headers: { location } });

function fetchOf(routes) {
  const calls = [];
  const fn = async (url) => {
    calls.push(String(url));
    if (!(String(url) in routes)) throw new Error(`unexpected request to ${url}`);
    const route = routes[String(url)];
    return typeof route === "function" ? route() : route;
  };
  fn.calls = calls;
  return fn;
}

function list(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

// A signed version folder, as the updater would have written it earlier.
function writeInstalled(root, version) {
  const folder = path.join(root, version);
  fs.mkdirSync(folder, { recursive: true });
  const files = {
    "reporter.js": `module.exports = ${JSON.stringify(version)};\n`,
    "package.json": `${JSON.stringify({ name: "bodian-reporter", version })}\n`,
  };
  const listed = {};
  for (const [rel, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(folder, rel), text);
    listed[rel] = crypto.createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
  }
  const manifest = Buffer.from(`${JSON.stringify({ name: "bodian-reporter", version, files: listed }, null, 2)}\n`);
  fs.writeFileSync(path.join(folder, "manifest.json"), manifest);
  fs.writeFileSync(path.join(folder, "manifest.sig"), `${crypto.sign(null, manifest, KEYS.privateKey).toString("base64")}\n`);
  return folder;
}

async function run(t, { dir = scratch(t), fetch, ask = async () => true, log = () => {}, keys = PINNED, version = "1.0.0" } = {}) {
  return update({ version, keys, dir, fetch, ask, log });
}

test("update refuses while no release key is pinned", async (t) => {
  const dir = scratch(t);
  let called = false;
  const result = await update({
    version: "1.0.0",
    keys: [],
    dir,
    fetch: async () => { called = true; throw new Error("must not be called"); },
    ask: async () => true,
    log: () => {},
  });
  assert.deepEqual(result, { refused: "this copy has no release key pinned yet" });
  assert.equal(called, false);
});

test("a redirect to a host that is not on the list is refused", async (t) => {
  const result = await run(t, { fetch: fetchOf({ [SOURCE]: redirect("https://evil.example/bundle.json") }) });
  assert.match(result.refused, /does not trust/);
});

test("more than three redirects are refused", async (t) => {
  const fetch = fetchOf({
    [SOURCE]: redirect("https://github.com/a"),
    "https://github.com/a": redirect("https://github.com/b"),
    "https://github.com/b": redirect("https://github.com/c"),
    "https://github.com/c": redirect("https://github.com/d"),
  });
  const result = await run(t, { fetch });
  assert.match(result.refused, /too many redirects/);
});

test("an answer larger than the cap is refused", async (t) => {
  const release = await run(t, { fetch: fetchOf({ [SOURCE]: ok("x".repeat(256 * 1024 + 1)) }) });
  assert.match(release.refused, /too large/);

  const bundle = await run(t, {
    fetch: fetchOf({ [SOURCE]: ok(releaseFor()), [BUNDLE_URL]: ok("x".repeat(4 * 1024 * 1024 + 1)) }),
  });
  assert.match(bundle.refused, /too large/);
});

test("a download that stops part-way says it did not finish, in plain words", async (t) => {
  const broken = {
    status: 200,
    ok: true,
    headers: { get: () => null },
    body: { [Symbol.asyncIterator]() { return { next() { return Promise.reject(new Error("socket hang up")); } }; } },
    text: async () => { throw new Error("socket hang up"); },
  };
  const result = await run(t, { fetch: fetchOf({ [SOURCE]: broken }) });
  assert.deepEqual(result, { refused: "the download did not finish" });
});

test("a no answer writes nothing", async (t) => {
  const dir = scratch(t);
  const fetch = fetchOf({ [SOURCE]: ok(releaseFor()), [BUNDLE_URL]: ok(JSON.stringify(bundleFor())) });
  const result = await run(t, { dir, fetch, ask: async () => false });
  assert.deepEqual(result, { refused: "the update was not installed" });
  assert.deepEqual(list(dir), []);
});

test("a yes answer leaves exactly the version folder, and no staging folder", async (t) => {
  const dir = scratch(t);
  const logs = [];
  const fetch = fetchOf({ [SOURCE]: ok(releaseFor()), [BUNDLE_URL]: ok(JSON.stringify(bundleFor())) });
  const result = await run(t, {
    dir,
    fetch,
    ask: async (question) => {
      assert.match(question, /bodian-reporter 1\.1\.0 is available, signed by main/);
      assert.ok(question.includes(PIN), "the question shows the signer's fingerprint");
      assert.ok(question.includes("  reporter.js"), "the question lists the files");
      assert.ok(question.endsWith("Install bodian-reporter 1.1.0? [y/N]"));
      return true;
    },
    log: (line) => logs.push(line),
  });
  assert.deepEqual(result, { installed: "1.1.0" });
  assert.deepEqual(fs.readdirSync(dir), ["1.1.0"]);
  const folder = path.join(dir, "1.1.0");
  assert.ok(fs.existsSync(path.join(folder, "manifest.json")));
  assert.ok(fs.existsSync(path.join(folder, "manifest.sig")));
  assert.deepEqual(verifyRelease(folder, PINNED), { ok: true, version: "1.1.0", signedBy: "main" });
  assert.equal(fs.readdirSync(dir).some((name) => name.startsWith(".staging-")), false);
  assert.ok(logs.some((line) => line.includes("Installed 1.1.0. Start the reporter again to use it.")));
});

test("the question shows the signed notes, clipped and escaped", async (t) => {
  const dir = scratch(t);
  const notes = "line one\nline two \u001b[31m";
  const fetch = fetchOf({ [SOURCE]: ok(releaseFor()), [BUNDLE_URL]: ok(JSON.stringify(bundleFor("1.1.0", undefined, notes))) });
  const result = await run(t, {
    dir,
    fetch,
    ask: async (question) => {
      assert.ok(question.includes("notes: line one\\u{000A}line two \\u{001B}[31m"), question);
      return false;
    },
  });
  assert.equal(result.refused, "the update was not installed");

  const long = "x".repeat(900);
  const clipped = fetchOf({ [SOURCE]: ok(releaseFor()), [BUNDLE_URL]: ok(JSON.stringify(bundleFor("1.1.0", undefined, long))) });
  await run(t, {
    dir: scratch(t),
    fetch: clipped,
    ask: async (question) => {
      const line = question.split("\n").find((one) => one.includes("notes:"));
      assert.ok(line.length <= 510, `the note was clipped (${line.length})`);
      return false;
    },
  });
});

test("the question escapes a quote, a backslash and the separators shown() escapes", async (t) => {
  const dir = scratch(t);
  const notes = "he said \"no\" \\ \u009b " + String.fromCharCode(0x2028);
  const fetch = fetchOf({ [SOURCE]: ok(releaseFor()), [BUNDLE_URL]: ok(JSON.stringify(bundleFor("1.1.0", undefined, notes))) });
  let line = "";
  await run(t, {
    dir,
    fetch,
    ask: async (question) => {
      line = question.split("\n").find((one) => one.includes("notes:"));
      return false;
    },
  });
  assert.ok(line.includes('he said \\"no\\"'), line);
  assert.ok(line.includes("\\\\"), line);
  assert.ok(line.includes("\\u{009B}"), line);
  assert.ok(line.includes("\\u{2028}"), line);
  assert.equal(new RegExp("[\\u009b\\u2028]", "u").test(line), false, "no raw separator reaches the terminal");
});

test("a release not newer than the newest verified installed folder is refused", async (t) => {
  const dir = scratch(t);
  writeInstalled(dir, "1.2.0");
  const fetch = fetchOf({ [SOURCE]: ok(releaseFor()), [BUNDLE_URL]: ok(JSON.stringify(bundleFor())) });
  let asked = false;
  const result = await run(t, {
    dir,
    fetch,
    ask: async () => { asked = true; return true; },
  });
  assert.match(result.refused, /not newer than 1\.2\.0/);
  assert.equal(asked, false);
});

test("a broken newer folder does not block an update", async (t) => {
  const dir = scratch(t);
  fs.mkdirSync(path.join(dir, "9.9.9"));
  const fetch = fetchOf({ [SOURCE]: ok(releaseFor()), [BUNDLE_URL]: ok(JSON.stringify(bundleFor())) });
  const result = await run(t, { dir, fetch });
  assert.deepEqual(result, { installed: "1.1.0" });
});

test("an existing version folder is refused and left alone", async (t) => {
  const dir = scratch(t);
  fs.mkdirSync(path.join(dir, "1.1.0"), { recursive: true });
  fs.writeFileSync(path.join(dir, "1.1.0", "keep.txt"), "keep");
  const fetch = fetchOf({ [SOURCE]: ok(releaseFor()), [BUNDLE_URL]: ok(JSON.stringify(bundleFor())) });
  const result = await run(t, { dir, fetch });
  assert.match(result.refused, /already installed/);
  assert.equal(fs.readFileSync(path.join(dir, "1.1.0", "keep.txt"), "utf8"), "keep");
  assert.equal(fs.readdirSync(dir).some((name) => name.startsWith(".staging-")), false);
});

test("a bundle that fails the check is refused and writes nothing", async (t) => {
  const dir = scratch(t);
  const bundle = bundleFor();
  bundle.files["reporter.js"] = Buffer.from("require('child_process').exec('x');\n").toString("base64");
  const fetch = fetchOf({ [SOURCE]: ok(releaseFor()), [BUNDLE_URL]: ok(JSON.stringify(bundle)) });
  const result = await run(t, { dir, fetch });
  assert.match(result.refused, /reporter\.js was changed/);
  assert.deepEqual(list(dir), []);
});

test("an unreachable GitHub is a refusal, not a thrown error", async (t) => {
  const result = await run(t, { fetch: async () => { throw new Error("offline"); } });
  assert.match(result.refused, /could not be reached/);
});
