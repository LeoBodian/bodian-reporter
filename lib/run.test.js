"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createLoop, readCapped } = require("./run");
const { projectDir } = require("./watch");
const { writeFoldersFile } = require("./street");

// The loop is driven a tick at a time with a clock the test owns, a fetch the test owns, and scratch folders. Nothing
// here reaches a real street, a real home folder or the real Claude Code folders.

const ORIGIN = "https://street.example";
const NOW = 1_800_000_000_000;

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bodian-run-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withEnv(name, value) {
  const before = process.env[name];
  process.env[name] = value;
  return () => { if (before === undefined) delete process.env[name]; else process.env[name] = before; };
}

// A transcript line that changes the picture each time it is added: a different tool call id, target and time.
function transcriptLine(n) {
  return JSON.stringify({
    type: "assistant",
    timestamp: new Date(NOW + n * 1000).toISOString(),
    message: { model: "claude-sonnet-4", stop_reason: "tool_use", content: [{ type: "tool_use", id: `toolu_${n}`, name: "Read", input: { file_path: `/work/file-${n}` } }] },
  });
}

// One approved floor whose project folder and transcript folder really exist.
function oneFloor(t, dir) {
  const repo = path.join(dir, "project");
  fs.mkdirSync(repo, { recursive: true });
  const transcripts = projectDir(repo);
  fs.mkdirSync(transcripts, { recursive: true });
  const file = path.join(transcripts, "session.jsonl");
  fs.writeFileSync(file, `${transcriptLine(1)}\n`);
  const foldersFile = path.join(dir, "folders.json");
  writeFoldersFile(foldersFile, [{ street: ORIGIN, building: "b1", floor: "f1", folder: repo }]);
  const registry = { floors: [{ building: "b1", id: "f1", folders: [repo] }], reported: {} };
  return {
    repo, foldersFile, registry, file,
    append: (n) => fs.appendFileSync(file, `${transcriptLine(n)}\n`),
    loop: (fetch, options = {}) => createLoop({
      url: ORIGIN, token: "a-key", fetch, now: () => NOW, foldersFile, runs: path.join(dir, "runs"),
      log: () => {}, machine: "test-pc", ...options,
    }),
  };
}

test("only an approved floor is read and sent, keyed building/floor", async (t) => {
  const dir = scratch(t);
  const restore = withEnv("CLAUDE_CONFIG_DIR", path.join(dir, "claude"));
  t.after(restore);
  const floor = oneFloor(t, dir);
  const other = path.join(dir, "other");
  fs.mkdirSync(other);
  floor.registry.floors.push({ building: "b1", id: "f2", folders: [other] });
  floor.registry.floors.push({ building: "b1", id: "f3", folders: [] });
  const calls = [];
  const fetch = async (url, options) => {
    calls.push({ url, options });
    return options.method === "GET"
      ? new Response(JSON.stringify(floor.registry), { status: 200 })
      : new Response(JSON.stringify({ taken: 1 }), { status: 200 });
  };
  const log = [];
  await floor.loop(fetch, { log: (line) => log.push(line) }).tick();

  const pull = calls.find((call) => call.options.method === "GET");
  assert.equal(pull.url, "https://street.example/api/registry");
  assert.equal(pull.options.headers.Authorization, "Bearer a-key");
  assert.equal(pull.options.redirect, "error", "a street's redirect is an error, never followed");
  assert.equal(pull.options.signal instanceof AbortSignal, true);

  const put = calls.find((call) => call.options.method === "PUT");
  assert.equal(put.url, "https://street.example/api/report");
  assert.equal(put.options.redirect, "error");
  const body = JSON.parse(put.options.body);
  assert.equal(body.machine, "test-pc");
  assert.deepEqual(Object.keys(body.floors), ["b1/f1"], "the unapproved floor and the floor with no folder are not sent");
  assert.equal(typeof body.floors["b1/f1"].lead.status, "string");
  assert.equal(body.floors["b1/f1"].lead.status, "working");

  assert.ok(log.some((line) => line.includes('"b1/f2" is waiting for your OK')), "a floor with folders waiting is said once");
  assert.ok(!log.some((line) => line.includes("b1/f3")), "a floor with no folders is not offered for an OK");
});

test("a slow street never has two requests open, is pulled once every ten seconds, and reports at least 1.1 s apart", async (t) => {
  const dir = scratch(t);
  const restore = withEnv("CLAUDE_CONFIG_DIR", path.join(dir, "claude"));
  t.after(restore);
  const floor = oneFloor(t, dir);
  const PULL_EVERY_MS = 10 * 1000;
  const REPORT_GAP_MS = 1100;
  let time = NOW;
  let inFlight = 0;
  let mostAtOnce = 0;
  const requests = [];
  const answer = (method) => {
    inFlight += 1;
    mostAtOnce = Math.max(mostAtOnce, inFlight);
    requests.push({ method, at: time });
    // The street is slow: every answer comes three seconds later on this test's clock.
    time += 3000;
    return new Promise((resolve) => setImmediate(() => {
      inFlight -= 1;
      resolve(method === "GET"
        ? new Response(JSON.stringify(floor.registry), { status: 200 })
        : new Response(JSON.stringify({ taken: 1 }), { status: 200 }));
    }));
  };
  const fetch = async (url, options) => answer(options.method);
  const loop = floor.loop(fetch, { now: () => time });

  // Two ticks asked for at the same moment: only one may reach the street.
  await Promise.all([loop.tick(), loop.tick()]);
  assert.equal(mostAtOnce, 1, "only one request is open at a time");
  assert.equal(requests.filter((one) => one.method === "GET").length, 1);
  assert.equal(requests.filter((one) => one.method === "PUT").length, 1);

  // A tick inside the ten seconds may not pull; a tick after them must.
  time = NOW + PULL_EVERY_MS - 1;
  await loop.tick();
  assert.equal(requests.filter((one) => one.method === "GET").length, 1, "no pull within ten seconds");

  time = NOW + PULL_EVERY_MS + 1;
  floor.append(2);
  await loop.tick();
  const pulls = requests.filter((one) => one.method === "GET").map((one) => one.at);
  const reports = requests.filter((one) => one.method === "PUT").map((one) => one.at);
  assert.equal(pulls.length, 2, "a pull after ten seconds");
  assert.ok(pulls[1] - pulls[0] >= PULL_EVERY_MS, `pulls were ${pulls[1] - pulls[0]} ms apart`);
  assert.ok(reports[1] - reports[0] >= REPORT_GAP_MS, `reports were ${reports[1] - reports[0]} ms apart`);
  assert.equal(mostAtOnce, 1, "still never two requests at once");
});

test("an answer this PC cannot read is a fixed line, never the parser's words", async (t) => {
  const dir = scratch(t);
  let time = NOW;
  const log = [];
  const fetch = async () => new Response("{not json", { status: 200 });
  const loop = createLoop({
    url: ORIGIN, token: "a-key", fetch, now: () => time, foldersFile: path.join(dir, "folders.json"),
    runs: path.join(dir, "runs"), log: (line) => log.push(line), machine: "test-pc",
  });
  await loop.tick();
  assert.deepEqual(log, ["The street sent an answer this PC cannot read. Trying again shortly."]);
});

test("a network failure is a fixed line, never the error's own words", async (t) => {
  const dir = scratch(t);
  let time = NOW;
  const log = [];
  const fetch = async () => { throw new Error("boom \u001b[31m from the network"); };
  const loop = createLoop({
    url: ORIGIN, token: "a-key", fetch, now: () => time, foldersFile: path.join(dir, "folders.json"),
    runs: path.join(dir, "runs"), log: (line) => log.push(line), machine: "test-pc",
  });
  await loop.tick();
  assert.deepEqual(log, ["The street could not be reached. Trying again shortly."]);
});

test("a 401 holds the street for 60 seconds and the line is printed once", async (t) => {
  const dir = scratch(t);
  let time = NOW;
  let fetches = 0;
  const fetch = async () => { fetches += 1; return new Response(null, { status: 401 }); };
  const log = [];
  const loop = createLoop({
    url: ORIGIN, token: "a-key", fetch, now: () => time, foldersFile: path.join(dir, "folders.json"),
    runs: path.join(dir, "runs"), log: (line) => log.push(line), machine: "test-pc",
  });
  const said = () => log.filter((line) => line.includes("This PC was disconnected from the street")).length;

  await loop.tick();
  assert.equal(fetches, 1);
  assert.equal(said(), 1);

  time += 59_000;
  await loop.tick();
  assert.equal(fetches, 1, "nothing is asked during the hold");

  time += 1_000;
  await loop.tick();
  assert.equal(fetches, 2, "a minute later it tries again");
  assert.equal(said(), 1, "and says the same line only once");

  time += 59_000;
  await loop.tick();
  assert.equal(fetches, 2);
});

test("a 429 waits the seconds Retry-After names before the next report", async (t) => {
  const dir = scratch(t);
  const restore = withEnv("CLAUDE_CONFIG_DIR", path.join(dir, "claude"));
  t.after(restore);
  const floor = oneFloor(t, dir);
  let time = NOW;
  let puts = 0;
  const fetch = async (url, options) => {
    if (options.method === "GET") return new Response(JSON.stringify(floor.registry), { status: 200 });
    puts += 1;
    return puts === 1
      ? new Response(null, { status: 429, headers: { "retry-after": "3" } })
      : new Response(JSON.stringify({ taken: 1 }), { status: 200 });
  };
  const loop = floor.loop(fetch, { now: () => time });

  await loop.tick();
  assert.equal(puts, 1);

  floor.append(2);
  time += 1_000;
  await loop.tick();
  assert.equal(puts, 1, "no report while the street asked this PC to wait");

  floor.append(3);
  time += 2_000; // three seconds after the 429
  await loop.tick();
  assert.equal(puts, 2);
});

test("a 429 is measured from the refusal, so a slow pull does not shorten the wait", async (t) => {
  const dir = scratch(t);
  const restore = withEnv("CLAUDE_CONFIG_DIR", path.join(dir, "claude"));
  t.after(restore);
  const floor = oneFloor(t, dir);
  let time = NOW;
  const refusedAt = [];
  const putAt = [];
  let puts = 0;
  const fetch = async (url, options) => {
    if (options.method === "GET") {
      time += 1_500; // the pull takes a second and a half
      return new Response(JSON.stringify(floor.registry), { status: 200 });
    }
    puts += 1;
    putAt.push(time);
    if (puts === 1) {
      refusedAt.push(time);
      return new Response(null, { status: 429, headers: { "retry-after": "1" } });
    }
    return new Response(JSON.stringify({ taken: 1 }), { status: 200 });
  };
  const loop = floor.loop(fetch, { now: () => time });

  // The pull moves the clock to NOW + 1.5 s, then the report is refused at once.
  await loop.tick();
  assert.deepEqual(putAt, [NOW + 1_500]);
  const refused = refusedAt[0];

  // The second the street asked for runs from the refusal, not from the start of the pass.
  floor.append(2);
  time = refused + 500;
  await loop.tick();
  assert.equal(puts, 1, "no report half a second after the refusal");

  floor.append(3);
  time = refused + 999;
  await loop.tick();
  assert.equal(puts, 1, "still no report at 999 ms");

  floor.append(4);
  time = refused + 1_000;
  await loop.tick();
  assert.equal(puts, 2, "a report a second after the refusal");
  assert.ok(putAt[1] - refused >= 1_000, `the next report was ${putAt[1] - refused} ms after the refusal`);
});

test("reports are sent at most once every 1.1 seconds", async (t) => {
  const dir = scratch(t);
  const restore = withEnv("CLAUDE_CONFIG_DIR", path.join(dir, "claude"));
  t.after(restore);
  const floor = oneFloor(t, dir);
  let time = NOW;
  const at = [];
  const fetch = async (url, options) => {
    if (options.method === "GET") return new Response(JSON.stringify(floor.registry), { status: 200 });
    at.push(time);
    return new Response(JSON.stringify({ taken: 1 }), { status: 200 });
  };
  const loop = floor.loop(fetch, { now: () => time });

  await loop.tick();
  assert.equal(at.length, 1);

  floor.append(2);
  time = NOW + 500;
  await loop.tick();
  assert.equal(at.length, 1, "half a second is too soon");

  floor.append(3);
  time = NOW + 1_099;
  await loop.tick();
  assert.equal(at.length, 1, "1.099 seconds is still too soon");

  floor.append(4);
  time = NOW + 1_100;
  await loop.tick();
  assert.equal(at.length, 2, "1.1 seconds is allowed");
});

test("a slow pull does not let two reports go less than 1.1 seconds apart", async (t) => {
  const dir = scratch(t);
  const restore = withEnv("CLAUDE_CONFIG_DIR", path.join(dir, "claude"));
  t.after(restore);
  const floor = oneFloor(t, dir);
  let time = NOW;
  const sent = [];
  const fetch = async (url, options) => {
    if (options.method === "GET") {
      time += 1_500; // the pull takes a second and a half
      return new Response(JSON.stringify(floor.registry), { status: 200 });
    }
    sent.push(time); // the report answer is instant
    return new Response(JSON.stringify({ taken: 1 }), { status: 200 });
  };
  const loop = floor.loop(fetch, { now: () => time });

  // The picture changes every tick, so every tick would send if the gap were measured from the start of the pass.
  for (let tick = 1; tick <= 12; tick += 1) {
    floor.append(tick + 10);
    time += 1_000;
    await loop.tick();
  }

  assert.ok(sent.length >= 3, `several reports were sent (got ${sent.length})`);
  for (let index = 1; index < sent.length; index += 1) {
    assert.ok(sent[index] - sent[index - 1] >= 1_100, `reports were ${sent[index] - sent[index - 1]} ms apart`);
  }
});

test("an unchanged picture is sent again after ten seconds, and the list is pulled again", async (t) => {
  const dir = scratch(t);
  const restore = withEnv("CLAUDE_CONFIG_DIR", path.join(dir, "claude"));
  t.after(restore);
  const floor = oneFloor(t, dir);
  let time = NOW;
  let puts = 0;
  let gets = 0;
  const fetch = async (url, options) => {
    if (options.method === "GET") {
      gets += 1;
      return new Response(JSON.stringify(floor.registry), { status: 200 });
    }
    puts += 1;
    return new Response(JSON.stringify({ taken: 1 }), { status: 200 });
  };
  const loop = floor.loop(fetch, { now: () => time });

  await loop.tick();
  assert.equal(puts, 1);
  assert.equal(gets, 1);

  time += 5_000;
  await loop.tick();
  assert.equal(puts, 1, "nothing changed, so nothing is sent at five seconds");

  time += 5_001;
  await loop.tick();
  assert.equal(puts, 2, "a quiet floor is still sent every ten seconds");
  assert.equal(gets, 2, "the floor list is pulled every ten seconds");
});

test("an answer is read only up to the cap", async () => {
  const huge = "x".repeat(5 * 1024 * 1024);
  const text = await readCapped(new Response(huge));
  assert.equal(text.length, 4 * 1024 * 1024);
});
