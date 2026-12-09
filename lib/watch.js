// Where a floor's work lives on this PC, and the reader that follows it. Copied from the hub's server.js so the reporter
// reads the same transcripts and run logs the same way.
//
// A run log's first line names the folder it was started in. The reporter is always strict about it: the whole folder has
// to be one of the floor's folders, so two projects called "app" on one PC never share a floor.
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { folderKey } = require("./street");

const WINDOW_MS = 24 * 60 * 60 * 1000; // older work is history, not a workspace

// Claude Code names a project's folder after its path, with everything but letters and digits turned into "-".
function projectDir(repo) {
  const root = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects");
  const want = repo.replace(/[^a-z0-9]/gi, "-").toLowerCase();
  let names = [];
  try { names = fs.readdirSync(root); } catch { /* Claude Code has not been used here */ }
  return path.join(root, names.find((n) => n.toLowerCase() === want) ?? want);
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

function list(dir, recursive = false) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true, recursive }).filter((d) => d.isFile()).map((d) => path.join(d.parentPath, d.name));
  } catch { return []; }
}

// The worker logs the hub writes, in the same place the PC office looks, so both see the same runs.
function runsDir() {
  return process.env.AGENT_OFFICE_RUNS
    || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), ".local", "share"), "bodian-agent-office", "runs");
}

// Reads only what was added since last time, and holds back a half-written last line.
class Watcher {
  constructor({ floors, runs, strict = true }) {
    Object.assign(this, { floors, runs, strict });
    this.runFloors = new Map();
    this.files = new Map();
    this.metas = new Map();
  }

  tail(file, onLine) {
    let stat;
    try { stat = fs.statSync(file); } catch { return; }
    let seen = this.files.get(file);
    if (!seen) {
      if (Date.now() - stat.mtimeMs > WINDOW_MS) return;
      this.files.set(file, seen = { offset: 0, rest: Buffer.alloc(0) });
    }
    if (stat.size <= seen.offset) return;
    const fd = fs.openSync(file, "r");
    try {
      const chunk = Buffer.alloc(Math.min(stat.size - seen.offset, 32 * 1024 * 1024));
      const read = fs.readSync(fd, chunk, 0, chunk.length, seen.offset);
      seen.offset += read;
      const data = Buffer.concat([seen.rest, chunk.subarray(0, read)]);
      const end = data.lastIndexOf(10);
      seen.rest = Buffer.from(data.subarray(end + 1));
      if (end >= 0) for (const line of data.toString("utf8", 0, end).split("\n")) if (line) onLine(line);
    } finally { fs.closeSync(fd); }
  }

  poll() {
    for (const { transcripts, office } of this.floors) {
      for (const file of transcripts.flatMap((dir) => list(dir))) {
        if (!file.endsWith(".jsonl")) continue;
        const session = path.basename(file, ".jsonl");
        this.tail(file, (line) => office.transcriptLine(session, "lead", line));
        if (this.files.has(file)) this.pollSubagents(path.join(path.dirname(file), session, "subagents"), office);
      }
    }
    for (const file of list(this.runs)) {
      if (file.endsWith(".ndjson")) this.tail(file, (line) => this.runFloor(file, line)?.office.runEvent(path.basename(file, ".ndjson"), line));
    }
  }

  // The folder is compared the way the floor list compares it: without a final slash, and without regard to case only on
  // Windows. A run from a folder that is no floor's is not shown.
  runFloor(file, line) {
    if (!this.runFloors.has(file)) {
      let folder = "";
      try { folder = String(JSON.parse(line).folder ?? ""); } catch { /* counted as a bad line */ }
      const last = (text) => path.basename(String(text).replaceAll("\\", "/")).toLowerCase();
      const same = (at) => folderKey(at) === folderKey(folder) || (!this.strict && last(at) === last(folder));
      this.runFloors.set(file, this.floors.find((f) => folder && f.folders.some(same)) ?? null);
    }
    return this.runFloors.get(file);
  }

  // Claude Code also keeps internal helpers in this folder; only a real hand-off has a .meta.json beside it.
  pollSubagents(dir, office) {
    for (const file of list(dir, true)) {
      const id = path.basename(file).match(/^agent-(.+)\.meta\.json$/)?.[1];
      if (!id) continue;
      try {
        const { mtimeMs } = fs.statSync(file);
        if (this.metas.get(file) !== mtimeMs) {
          office.meta(id, JSON.parse(fs.readFileSync(file, "utf8")));
          this.metas.set(file, mtimeMs);
        }
      } catch { continue; } // half-written: the next poll reads it
      this.tail(file.replace(/\.meta\.json$/, ".jsonl"), (line) => office.transcriptLine(id, "subagent", line));
    }
  }
}

module.exports = { Watcher, projectDir, list, alive, runsDir };
