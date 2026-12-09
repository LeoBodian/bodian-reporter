"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Watcher, projectDir, list, alive, runsDir } = require("./watch");

// Everything here reads scratch folders; the real Claude Code folders and run logs are never touched.

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bodian-watch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withEnv(name, value) {
  const before = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  return () => { if (before === undefined) delete process.env[name]; else process.env[name] = before; };
}

test("a project's transcript folder is named from its path, and an existing one keeps its case", (t) => {
  const dir = scratch(t);
  const restore = withEnv("CLAUDE_CONFIG_DIR", path.join(dir, "claude"));
  t.after(restore);
  const repo = path.join(dir, "My Project");
  fs.mkdirSync(repo);
  const want = repo.replace(/[^a-z0-9]/gi, "-").toLowerCase();
  const projects = path.join(dir, "claude", "projects");
  assert.equal(projectDir(repo), path.join(projects, want));

  const different = want.toUpperCase();
  fs.mkdirSync(path.join(projects, different), { recursive: true });
  assert.equal(projectDir(repo), path.join(projects, different), "the folder that exists is the one used");
});

test("alive is true for this process and false for a pid that cannot be one", () => {
  assert.equal(alive(process.pid), true);
  for (const bad of [0, -1, 1.5, "123", null, undefined]) assert.equal(alive(bad), false, JSON.stringify(bad));
});

test("list reads files only, at the top or all the way down", (t) => {
  const dir = scratch(t);
  fs.mkdirSync(path.join(dir, "a", "b"), { recursive: true });
  fs.writeFileSync(path.join(dir, "top.txt"), "1");
  fs.writeFileSync(path.join(dir, "a", "one.txt"), "1");
  fs.writeFileSync(path.join(dir, "a", "b", "two.txt"), "1");
  assert.deepEqual(list(dir).sort(), [path.join(dir, "top.txt")]);
  assert.deepEqual(list(path.join(dir, "a"), true).sort(), [path.join(dir, "a", "b", "two.txt"), path.join(dir, "a", "one.txt")]);
  assert.deepEqual(list(path.join(dir, "missing")), []);
});

test("the run logs are read from the same place the PC office puts them", (t) => {
  const dir = scratch(t);
  const restore = withEnv("AGENT_OFFICE_RUNS", dir);
  t.after(restore);
  assert.equal(runsDir(), dir);
  delete process.env.AGENT_OFFICE_RUNS;
  assert.match(runsDir(), /bodian-agent-office[\\/]runs$/);
});

test("a run belongs to a floor only when the whole folder matches", () => {
  const floor = { id: "f1", folders: ["/work/app"] };
  const line = (folder) => JSON.stringify({ folder });
  const fresh = (strict) => new Watcher({ floors: [floor], runs: "", strict });

  assert.equal(fresh(true).runFloor("one.ndjson", line("/work/app")), floor);
  assert.equal(fresh(true).runFloor("two.ndjson", line("/other/app")), null, "the last part of a folder is not enough");
  assert.equal(fresh(false).runFloor("three.ndjson", line("/other/app")), floor, "the looser rule is still reachable, for the hub's own use");
  assert.equal(fresh(true).runFloor("four.ndjson", line("\\work\\app\\")), floor, "separators and a final slash do not change a folder");
  assert.equal(fresh(true).runFloor("five.ndjson", JSON.stringify({ folder: "" })), null, "a run with no folder is no floor's");
  assert.equal(fresh(true).runFloor("six.ndjson", "not json"), null);
});

test("the watcher reads whole lines only, and keeps a half-written one for the next poll", (t) => {
  const dir = scratch(t);
  const transcripts = path.join(dir, "project");
  fs.mkdirSync(transcripts);
  const seen = [];
  const office = { transcriptLine: (session, engine, line) => seen.push(JSON.parse(line)), meta: () => {}, runEvent: () => {} };
  const watcher = new Watcher({ floors: [{ transcripts: [transcripts], office }], runs: path.join(dir, "runs"), strict: true });
  const file = path.join(transcripts, "session.jsonl");
  fs.writeFileSync(file, '{"n":1}\n{"n":2');
  watcher.poll();
  assert.deepEqual(seen, [{ n: 1 }]);
  fs.appendFileSync(file, "}\n");
  watcher.poll();
  assert.deepEqual(seen, [{ n: 1 }, { n: 2 }]);
});

test("a run log reaches only the floor whose folder it names", (t) => {
  const dir = scratch(t);
  const runs = path.join(dir, "runs");
  fs.mkdirSync(runs);
  const got = { a: [], b: [] };
  const floors = [
    { id: "a", folders: ["/work/a"], transcripts: [], office: { transcriptLine: () => {}, meta: () => {}, runEvent: (id, line) => got.a.push(line) } },
    { id: "b", folders: ["/work/b"], transcripts: [], office: { transcriptLine: () => {}, meta: () => {}, runEvent: (id, line) => got.b.push(line) } },
  ];
  fs.writeFileSync(path.join(runs, "run1.ndjson"), `${JSON.stringify({ folder: "/work/a" })}\n${JSON.stringify({ type: "tool", at: 1, id: "x", tool: "Read" })}\n`);
  const watcher = new Watcher({ floors, runs, strict: true });
  watcher.poll();
  assert.equal(got.a.length, 2, "both lines of the run reached the floor whose folder it names");
  assert.deepEqual(got.b, []);
});
