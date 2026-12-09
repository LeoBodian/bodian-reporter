// The reporting loop: pull the street's floor list, read the transcripts of the floors this PC approved, and send their
// pictures back. Nothing else leaves the PC.
//
// The street is asked at most once every 10 seconds for its floors, and a picture is sent at most once every 1.1
// seconds. A picture that has not changed is sent again every 10 seconds, so the street can tell a quiet PC from a
// stopped one. A 401 means the key was ended: wait a minute and say so once. A 429 says how long to wait. Anything else
// waits ten seconds. Every request refuses a redirect, gives up after 8 seconds, and reads at most 4 MB.
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Office } = require("./office");
const { cleanName } = require("./connect");
const { Watcher, projectDir, alive, runsDir } = require("./watch");
const { cleanFloors, shown, entryKey, isEntryApproved, approvedSet, readFoldersFile, foldersFileFor, originOf } = require("./street");

const MAX_BODY = 4 * 1024 * 1024;
const PULL_EVERY_MS = 10 * 1000;
const RESEND_MS = 10 * 1000;
const REPORT_GAP_MS = 1100;
const DISCONNECTED_MS = 60 * 1000;
const ERROR_MS = 10 * 1000;
const TIMEOUT_MS = 8 * 1000;
const TICK_MS = 1000;

// What a street answers is read as it comes and cut off at the cap, not after all of it is held here.
async function readCapped(answer, limit = MAX_BODY) {
  const parts = [];
  let size = 0;
  for await (const part of answer.body ?? []) {
    parts.push(part);
    size += part.length;
    if (size >= limit) break;
  }
  return Buffer.concat(parts).subarray(0, limit).toString("utf8");
}

// A failure carries the status, and how long a 429 asked this PC to wait, so the loop can act on it.
function makeAsk(url, token, fetchImpl) {
  const base = String(url).replace(/\/+$/, "");
  return async (method, route, body) => {
    const response = await fetchImpl(`${base}${route}`, {
      method, body,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      try { await response.body?.cancel(); } catch { /* already closed */ }
      throw Object.assign(new Error("the street refused"), {
        status: response.status, retryAfter: Number(response.headers.get("retry-after")) || 0,
      });
    }
    // Never hand back the parser's own words: an answer from the street is either the shape expected or a plain refusal.
    let text;
    try { text = await readCapped(response); } catch {
      throw Object.assign(new Error("the street sent an answer this PC cannot read"), { unreadable: true });
    }
    try {
      return JSON.parse(text);
    } catch {
      throw Object.assign(new Error("the street sent an answer this PC cannot read"), { unreadable: true });
    }
  };
}

// One read of the floor list, for `allow` and `status`, which do not run a loop.
async function fetchRegistry({ url, token, fetch: fetchImpl = globalThis.fetch } = {}) {
  return makeAsk(url, token, fetchImpl)("GET", "/api/registry");
}

// Where a floor's transcripts are on this computer: nowhere, if none of its folders is here.
const transcriptsHere = (entry) => entry.folders.filter((folder) => fs.existsSync(folder)).map(projectDir);

function createLoop({
  url, token, machine = cleanName(process.env.BODIAN_PC_NAME) || os.hostname(), fetch: fetchImpl = globalThis.fetch, now = Date.now,
  runs = runsDir(), foldersFile = foldersFileFor(), log = console.log,
} = {}) {
  if (!url) throw new Error("the street's address is needed");
  // A street address starts with https://.
  if (!/^https:\/\//i.test(String(url))) throw new Error("a street address starts with https://");
  const origin = originOf(url);
  const ask = makeAsk(url, token, fetchImpl);
  let entries = [];
  let allowed = readFoldersFile(foldersFile);
  let allowedSet = approvedSet(allowed);
  let watcher = new Watcher({ floors: [], runs, strict: true });
  let plan = null;
  let lastSent = "";
  let sentAt = -Infinity;
  let pulledAt = -Infinity;
  let holdUntil = 0; // nothing is asked of the street before this
  let reportAfter = 0; // no report is sent before this
  let disconnected = false;
  let busy = false; // one pass at a time: a slow street must never have two requests open
  const waiting = new Set(); // a floor is said to be waiting once, not every tick

  const reload = () => { allowed = readFoldersFile(foldersFile); allowedSet = approvedSet(allowed); };

  // Reading starts again from the top when an approved floor is added or moves, which is what starting up does anyway.
  const follow = () => {
    const floors = entries.filter((entry) => isEntryApproved(entry, origin, allowedSet));
    const next = JSON.stringify(floors.map((entry) => [entryKey(entry), entry.folders]));
    if (next === plan) return;
    plan = next;
    const roots = floors.flatMap((entry) => entry.folders).map(path.normalize);
    watcher = new Watcher({
      floors: floors.map((entry) => ({ id: entryKey(entry), folders: entry.folders, transcripts: transcriptsHere(entry), office: new Office({ roots }) }))
        .filter((floor) => floor.transcripts.length),
      runs, strict: true,
    });
  };

  const refresh = () => {
    reload();
    follow();
    try { watcher.poll(); } catch { /* a half-written file is read on the next tick */ }
  };

  const pictures = (at) => Object.fromEntries(watcher.floors.map((floor) => [floor.id, floor.office.snapshot(at, alive)]));

  const sayWaiting = () => {
    for (const entry of entries) {
      if (!entry.folders.length || isEntryApproved(entry, origin, allowedSet)) continue;
      const key = entryKey(entry);
      if (waiting.has(key)) continue;
      waiting.add(key);
      log(`${shown(key)} is waiting for your OK: run node reporter.js allow`);
    }
  };

  const takePull = (answer) => {
    entries = cleanFloors(answer?.floors);
    reload();
    follow();
    try { watcher.poll(); } catch { /* the next tick reads it */ }
    sayWaiting();
  };

  // One pass: pick up a change to the allow-list, pull when it is time, then report when the picture changed (or ten
  // seconds have gone by). The times are all taken from `now`, so a test can drive it without waiting. A pass that is
  // still waiting on the street makes the next tick a no-op, so a slow street never has two requests open at once.
  async function tick() {
    if (busy) return { busy: true };
    busy = true;
    try {
      const at = now();
      if (at < holdUntil) return { held: true };
      refresh();
      let asking = "pull";
      try {
        if (!Number.isFinite(pulledAt) || at - pulledAt > PULL_EVERY_MS) {
          takePull(await ask("GET", "/api/registry"));
          pulledAt = at;
        }
        const body = JSON.stringify({ machine, floors: pictures(at) });
        if ((body !== lastSent || at - sentAt > RESEND_MS) && at >= reportAfter) {
          asking = "report";
          // Take the time again here: a slow pull can take longer than the gap, and the next report is measured from when
          // this one was SENT, not from when the pass began.
          const startedReportAt = now();
          await ask("PUT", "/api/report", body);
          lastSent = body;
          sentAt = startedReportAt;
          // A little over a second, so that a report is never sooner than the street's limit by the width of a tick.
          reportAfter = startedReportAt + REPORT_GAP_MS;
        }
        disconnected = false;
        return { ok: true };
      } catch (error) {
        // Asked to slow down: that is not an outage. The wait is measured from the refusal itself, not from the start of
        // the pass, so a slow pull before the report cannot eat into the seconds the street asked for.
        if (asking === "report" && error?.status === 429) {
          reportAfter = now() + Math.max(1, Math.min(error.retryAfter || 1, 60)) * 1000;
          return { retryAt: reportAfter };
        }
        // A dead key waits a minute. Other trouble waits ten seconds, or as long as a 429 asked, up to five minutes.
        const wait = error?.status === 401
          ? DISCONNECTED_MS
          : Math.max(ERROR_MS, Math.min(error?.retryAfter || 0, 300) * 1000);
        pulledAt = at;
        holdUntil = at + wait;
        if (error?.status === 401) {
          if (!disconnected) {
            disconnected = true;
            log("This PC was disconnected from the street. Connect it again with: node reporter.js connect https://<street>");
          }
        } else if (error?.unreadable) {
          // Fixed words only: nothing the parser or the network said may reach the terminal.
          log("The street sent an answer this PC cannot read. Trying again shortly.");
        } else if (error?.status === 429) {
          log("The street asked this PC to wait. Trying again shortly.");
        } else {
          log("The street could not be reached. Trying again shortly.");
        }
        return { heldUntil: holdUntil };
      }
    } finally {
      busy = false;
    }
  }

  return {
    tick,
    refresh,
    get entries() { return entries; },
    get approved() { return entries.filter((entry) => isEntryApproved(entry, origin, allowedSet)); },
  };
}

// The loop the command runs until the person stops it.
function start(options = {}) {
  const loop = createLoop(options);
  const timer = setInterval(() => { loop.tick().catch(() => { /* reported by tick itself */ }); }, options.tickMs ?? TICK_MS);
  loop.tick().catch(() => { /* reported by tick itself */ });
  return { loop, timer, stop: () => clearInterval(timer) };
}

module.exports = { MAX_BODY, readCapped, makeAsk, fetchRegistry, createLoop, start, transcriptsHere };
