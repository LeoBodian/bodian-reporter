// The reporter: read this PC's Claude Code work and send each approved floor's picture to a street. Nothing else leaves
// the PC, and a floor is read only after every one of its folders was allowed on this PC, so a floor is never read
// without the person's OK.
//
//   node reporter.js connect https://<street> [--name "<PC name>"]   pair this PC with a street; the key is saved, never printed
//   node reporter.js                            report until stopped (the same as `run`)
//   node reporter.js allow                      allow the folders of the floors the street is waiting on
//   node reporter.js forget <building>/<floor>  stop reading and reporting one floor
//   node reporter.js status                     list the street's floors and whether this PC may read them
//   node reporter.js update                     install a signed newer copy, after checking and asking
//   node reporter.js version                    print this copy's version
//   node reporter.js fingerprint                print the release keys this copy trusts
//
// Standard library only. A street address starts with https://. Every command first hands off to a newer installed copy
// that verifies, `fingerprint` included, so the newest copy does the work and both `fingerprint` and `version` describe
// the copy in use. The hand-off check is loaded for every command; the updater only when it is needed.
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { execFileSync } = require("node:child_process");
const VERSION = require("./package.json").version;
const {
  checkAddress, connect, cleanName, savedSetting, readEnvFile, ENV_URL, ENV_TOKEN, ENV_NAME, ENV_FILE,
} = require("./lib/connect");
const {
  foldersFileFor, originOf, readFoldersFile, writeFoldersFile, shown, readFloors, approvedSet,
  isEntryApproved, entryKey, approveFolders, forgetFloor,
} = require("./lib/street");

const USAGE = [
  "node reporter.js connect https://<street> [--name \"<PC name>\"]   pair this PC with a street",
  "node reporter.js                            report until stopped",
  "node reporter.js allow                      allow the folders of the floors the street is waiting on",
  "node reporter.js forget <building>/<floor>  stop reading and reporting one floor",
  "node reporter.js status                     list the street's floors and whether this PC may read them",
  "node reporter.js update                     install a signed newer copy",
  "node reporter.js version                    print this copy's version",
  "node reporter.js fingerprint                print the release keys this copy trusts",
].join("\n");

// The address and the key, in the order the PC office uses: the environment first, then the value saved for this user
// (Windows keeps it in the registry, where a program started before it was saved can still see it), then the file.
function readConfig({ env = process.env, platform = process.platform, home = os.homedir(), run = execFileSync } = {}) {
  const fromFile = readEnvFile(path.join(home, ENV_FILE));
  const value = (name) => {
    const direct = String(env?.[name] ?? "").trim();
    if (direct) return direct;
    const saved = String(savedSetting(name, { platform, run }) ?? "").trim();
    if (saved) return saved;
    return String(fromFile[name] ?? "").trim();
  };
  return { url: value(ENV_URL), token: value(ENV_TOKEN), name: value(ENV_NAME) };
}

// What every command that talks to a street needs. Only an https address is a street here.
function configured({ needToken = true } = {}) {
  const config = readConfig();
  if (!config.url) return { error: `No street is set on this PC. Run: node reporter.js connect https://<street>` };
  const address = checkAddress(config.url);
  if (!address.ok) return { error: `The saved address is not a street: ${address.error}` };
  if (needToken && !config.token) return { error: "No key is saved for this street. Run: node reporter.js connect https://<street>" };
  return { base: address.base, token: config.token, name: config.name };
}

function askYes(question, input = process.stdin, output = process.stdout) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input, output, terminal: Boolean(output.isTTY) });
    rl.question(question, (answer) => { rl.close(); resolve(/^y(es)?$/i.test(String(answer).trim())); });
  });
}

// `--name "<PC name>"` is optional; without it, the PC's own name is sent.
function connectArgs(args = []) {
  let target = "";
  let name = "";
  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index]);
    if (arg === "--name") { name = String(args[index + 1] ?? ""); index += 1; }
    else if (arg.startsWith("--name=")) name = arg.slice("--name=".length);
    else if (!arg.startsWith("--") && !target) target = arg;
  }
  return { target, name };
}

async function connectCommand(args = []) {
  const { target, name } = connectArgs(args);
  const result = await connect(target, { name });
  if (!result.ok) {
    console.error(result.error);
    process.exitCode = 1;
    return;
  }
  const who = result.account ? `, for ${shown(result.account)}` : "";
  console.log(`saved. This PC is ${shown(result.name)} on ${result.base}${who}.`);
}

async function runCommand() {
  const ready = configured();
  if (ready.error) {
    console.error(ready.error);
    process.exitCode = 1;
    return;
  }
  const { start } = require("./lib/run");
  // The name chosen at connect is sent with every report; without one, the PC's own name is used.
  start({ url: ready.base, token: ready.token, machine: cleanName(ready.name) || os.hostname() });
  console.log(`Reporting to ${ready.base}. Press Ctrl+C to stop.`);
}

async function allowCommand() {
  const ready = configured();
  if (ready.error) {
    console.error(ready.error);
    process.exitCode = 1;
    return;
  }
  const { fetchRegistry } = require("./lib/run");
  let answer;
  try { answer = await fetchRegistry({ url: ready.base, token: ready.token }); } catch {
    console.error("The street could not be reached. Check the address and your connection.");
    process.exitCode = 1;
    return;
  }
  const { floors: entries, refused } = readFloors(answer?.floors);
  for (const one of refused) console.log(`${shown(entryKey(one))} was left out: ${one.reason}`);
  const origin = originOf(ready.base);
  const file = foldersFileFor();
  let allowed = readFoldersFile(file);
  let set = approvedSet(allowed);
  const waiting = entries.filter((entry) => !isEntryApproved(entry, origin, set));
  if (!waiting.length) {
    console.log("Nothing is waiting. Every floor the street lists for this PC is allowed.");
    return;
  }
  // An OK is a person's answer at the terminal. A piped "y" is never one.
  if (!process.stdin.isTTY) {
    console.error("This command asks at the terminal; it will not allow folders from a pipe.");
    process.exitCode = 1;
    return;
  }
  for (const entry of waiting) {
    console.log(shown(entryKey(entry)));
    for (const folder of entry.folders) console.log(`  ${shown(folder)}`);
    if (!entry.folders.length) {
      console.log("  no folder of this floor is on the street's list; nothing here to allow.");
      continue;
    }
    if (!(await askYes("Allow this PC to read these folders for this floor? [y/N] "))) {
      console.log("Not allowed.");
      continue;
    }
    allowed = approveFolders(allowed, origin, entry);
    writeFoldersFile(file, allowed);
    set = approvedSet(allowed);
    console.log(`Allowed ${shown(entryKey(entry))}.`);
  }
  // The last answer is the end of this command: let a quiet terminal close, without waiting for Ctrl+C.
  if (typeof process.stdin.pause === "function") process.stdin.pause();
}

function forgetCommand(which) {
  const match = /^([a-z0-9-]{1,40})\/([a-z0-9-]{1,40})$/.exec(String(which ?? ""));
  if (!match) {
    console.error("Say which floor: node reporter.js forget <building>/<floor>");
    process.exitCode = 1;
    return;
  }
  const ready = configured({ needToken: false });
  if (ready.error) {
    console.error(ready.error);
    process.exitCode = 1;
    return;
  }
  const file = foldersFileFor();
  const before = readFoldersFile(file);
  const after = forgetFloor(before, originOf(ready.base), match[1], match[2]);
  writeFoldersFile(file, after);
  console.log(before.length === after.length
    ? `Nothing was allowed for ${match[1]}/${match[2]}.`
    : `Forgot ${match[1]}/${match[2]}. This PC will no longer read or report it.`);
}

async function statusCommand() {
  const ready = configured();
  if (ready.error) {
    console.error(ready.error);
    process.exitCode = 1;
    return;
  }
  const { fetchRegistry } = require("./lib/run");
  let answer;
  try { answer = await fetchRegistry({ url: ready.base, token: ready.token }); } catch {
    console.error("The street could not be reached. Check the address and your connection.");
    process.exitCode = 1;
    return;
  }
  const { floors: entries, refused } = readFloors(answer?.floors);
  for (const one of refused) console.log(`${shown(entryKey(one))} was left out: ${one.reason}`);
  if (!entries.length) {
    console.log("The street lists no floors for this PC.");
    return;
  }
  const set = approvedSet(readFoldersFile(foldersFileFor()));
  const origin = originOf(ready.base);
  for (const entry of entries) {
    const state = !entry.folders.length ? "no folders listed" : isEntryApproved(entry, origin, set) ? "allowed" : "waiting for your OK";
    console.log(`${shown(entryKey(entry))}  ${state}`);
  }
}

async function updateCommand(keys) {
  const { update } = require("./lib/update");
  const result = await update({ version: VERSION, keys: keys ?? require("./pinned.json").KEYS });
  if (result?.refused) console.log(`Not updated: ${result.refused}`);
}

// Each usable pinned key, one line. A key with no fingerprint or no public key is not usable and is not shown.
function fingerprintCommand(keys) {
  const list = keys ?? require("./pinned.json").KEYS;
  const usable = (Array.isArray(list) ? list : []).filter((key) => key && key.fingerprint && key.publicKey);
  if (!usable.length) {
    console.log("this copy has no release key pinned yet");
    return;
  }
  for (const key of usable) console.log(`${key.name}: ${key.fingerprint}`);
}

function versionCommand() {
  console.log(`bodian-reporter ${VERSION}`);
}

// A hand-off back to the folder this copy lives in would only run the same program again, so it is never followed.
// Compared by real path, and without case on Windows, where the same folder can be spelled either way.
function sameFolder(one, other) {
  const real = (folder) => {
    try { return fs.realpathSync(folder); } catch { return path.resolve(folder); }
  };
  const normal = (folder) => (process.platform === "win32" ? real(folder).toLowerCase() : real(folder));
  return normal(one) === normal(other);
}

// The hand-off runs before every command, `fingerprint` included: a newer copy in the versions folder that verifies with
// THIS copy's pinned keys takes over. A copy that was handed off to may hand off again, with ITS OWN keys and version, so
// a release can introduce a new key without stranding anyone; every step must be strictly newer, so the chain ends. A
// copy that will not verify is reported and this one runs. So `update` uses the newest copy's updater, and `version` and
// `fingerprint` describe the copy actually in use.
async function main(args = [], { findHandOff: find = null, keys = null } = {}) {
  const [command = "run", ...rest] = Array.isArray(args) ? args : [];
  const { compareVersions } = require("./lib/release");
  const findHandOff = find ?? require("./lib/handoff").findHandOff;
  const pinned = keys ?? require("./pinned.json").KEYS;
  // `self` is the folder this copy runs from, so findHandOff never offers it back as a candidate.
  const handOff = findHandOff({ version: VERSION, keys: pinned, self: __dirname });
  // The belt to findHandOff's braces: a hand-off that would not move strictly forward would be a loop, and one back to
  // this very folder would run the same program again, so both are refused.
  const forward = typeof handOff?.folder === "string"
    && typeof handOff.version === "string"
    && compareVersions(handOff.version, VERSION) > 0
    && !sameFolder(handOff.folder, __dirname);
  if (forward) {
    console.log(`Using bodian-reporter ${handOff.version}`);
    return require(path.join(handOff.folder, "reporter.js")).main(args);
  }
  if (handOff?.skipped) console.log(handOff.skipped);
  switch (command) {
    case "": case "run": return runCommand();
    case "connect": return connectCommand(rest);
    case "allow": return allowCommand();
    case "forget": return forgetCommand(rest[0]);
    case "status": return statusCommand();
    case "update": return updateCommand(keys);
    case "version": return versionCommand();
    case "fingerprint": return fingerprintCommand(keys);
    default:
      console.error(USAGE);
      process.exitCode = 1;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(() => {
    // A failure's own words are not printed: they can carry text from the street or the network.
    console.error("The command could not finish. Try again, or run: node reporter.js status");
    process.exitCode = 1;
  });
}

module.exports = { main, fingerprintCommand, connectArgs, readConfig, VERSION };
