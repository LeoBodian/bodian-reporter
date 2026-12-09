// Connect this PC to a street: one command, one short pairing code from the page's "Your PCs", and the PC's key is
// kept in the user's environment on Windows, ~/.bodian-hub-env elsewhere.
//
// Standard library only. The key is never printed, and the pairing code is asked for without echoing it. A street
// address starts with https://. This is the hub's connect.js, kept in step with it.
"use strict";
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ENV_URL = "BODIAN_HUB_URL";
const ENV_TOKEN = "BODIAN_HUB_TOKEN";
const ENV_NAME = "BODIAN_PC_NAME";
const ENV_FILE = ".bodian-hub-env";
const MAX_NAME = 30;
const MAX_ANSWER = 64 * 1024; // a pairing answer is a key and a name; anything bigger is not one
const KEY_SHAPE = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url: what the street makes

// RFC 1918, loopback, IPv6 unique-local and localhost: the addresses a private network uses.
function isPrivateHost(hostname) {
  const host = String(hostname ?? "").toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1") return true;
  const family = net.isIP(host);
  if (family === 4) {
    const [a, b] = host.split(".").map(Number);
    return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
  }
  if (family === 6) {
    const first = host.split(":").find((part) => part.length > 0) ?? "0";
    const value = parseInt(first, 16);
    return Number.isInteger(value) && (value & 0xfe00) === 0xfc00; // fc00::/7
  }
  return false;
}

// What the command accepts as a street's address: https:// only. A street address starts with https://. The answer is
// the base the API is called on, without a trailing slash and without a query or a fragment.
function checkAddress(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return { ok: false, error: "Give the street's address, such as https://street.example" };
  let url;
  try { url = new URL(raw); } catch { return { ok: false, error: "That is not an address." }; }
  if (url.protocol !== "https:") return { ok: false, error: "A street address starts with https://." };
  if (!url.hostname) return { ok: false, error: "That address has no host." };
  if (url.username || url.password) return { ok: false, error: "Leave the user name and password out of the address." };
  if (url.search || url.hash) return { ok: false, error: "Leave the ?... and #... off the address." };
  if (url.pathname && url.pathname !== "/") return { ok: false, error: "Use only the street's address, such as https://street.example" };
  const base = `${url.protocol}//${url.host}`;
  return { ok: true, base };
}

// A PC's own name, cleaned like every other line of text and cut to 30 characters.
function cleanName(value) {
  const text = String(value ?? "").normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return [...text].slice(0, MAX_NAME).join("");
}

// A program started before a variable was saved does not see it, so on Windows the saved user environment is read too.
function savedSetting(name, { platform = process.platform, run = execFileSync } = {}) {
  if (platform !== "win32") return "";
  try {
    return String(run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `[Environment]::GetEnvironmentVariable('${name}','User')`], { encoding: "utf8", windowsHide: true })).trim();
  } catch { return ""; }
}

// The guide asks people not to connect a PC twice: a second key would sit beside the first and neither would be the one
// the page shows. A key already saved for this user counts, even in a window that was opened before it was saved.
function alreadyConnected(env = process.env, read = savedSetting) {
  if (String(env?.[ENV_TOKEN] ?? "").trim()) return true;
  return Boolean(String(read(ENV_TOKEN) ?? "").trim());
}

const apiUrl = (base) => `${String(base).replace(/\/+$/, "")}/api/pair`;

// The two lines to keep in ~/.bodian-hub-env. Other lines stay as they were; an old value is replaced, never left with
// a new one beside it.
// The name of this PC is not a secret: it is saved beside the address and the key so reports keep using it.
function updateEnvFile(text, url, key, pcName = "") {
  const wanted = new Map([[ENV_URL, url], [ENV_TOKEN, key]]);
  if (pcName) wanted.set(ENV_NAME, pcName);
  const seen = new Set();
  const quote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;
  const out = String(text ?? "").split(/\r?\n/).map((line) => {
    const match = /^\s*(?:export\s+)?(BODIAN_HUB_URL|BODIAN_HUB_TOKEN|BODIAN_PC_NAME)\s*=/.exec(line);
    if (!match) return line;
    const name = match[1];
    if (!wanted.has(name)) return line; // a value this run was not given is left as it was
    seen.add(name);
    return `export ${name}=${quote(wanted.get(name))}`;
  });
  for (const [name, value] of wanted) if (!seen.has(name)) out.push(`export ${name}=${quote(value)}`);
  return `${out.join("\n").replace(/\n+$/, "")}\n`;
}

// Read back the values this program writes. Only what it writes is expected: NAME='value' lines, with a '\\'' for a
// quote inside one.
function readEnvFile(file) {
  let text = "";
  try { text = fs.readFileSync(file, "utf8"); } catch { return {}; }
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) value = value.slice(1, -1).replace(/'\\''/g, "'");
    else {
      const hash = value.search(/\s#/);
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    out[match[1]] = value;
  }
  return out;
}

// Save the address, the key and the chosen name for this user. Windows: the user's environment, with nothing printed.
// Elsewhere: ~/.bodian-hub-env, mode 600. The key is never put on the terminal. On Windows the key goes to PowerShell on
// its standard input, never on a command line, where any program on the PC could read it while the command runs.
function saveSettings(base, key, { platform = process.platform, home = os.homedir(), run = execFileSync, name = "" } = {}) {
  if (platform === "win32") {
    try { run("setx", [ENV_URL, base], { stdio: "ignore", windowsHide: true }); }
    catch { throw new Error(`Could not save ${ENV_URL} for this user.`); }
    // The PC's name is not a secret, so it may be an argument. If it cannot be saved, the key still works and reports
    // fall back to the PC's own name.
    if (name) {
      try { run("setx", [ENV_NAME, name], { stdio: "ignore", windowsHide: true }); } catch { /* the name is optional */ }
    }
    try {
      run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `[Environment]::SetEnvironmentVariable('${ENV_TOKEN}',[Console]::In.ReadLine(),'User')`],
        { input: `${key}\n`, stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
    } catch { throw new Error(`Could not save ${ENV_TOKEN} for this user.`); }
    return "windows";
  }
  const file = path.join(home, ENV_FILE);
  let before = "";
  try { before = fs.readFileSync(file, "utf8"); } catch { /* first time */ }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, updateEnvFile(before, base, key, name), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
  try { fs.chmodSync(file, 0o600); } catch { /* the platform has no mode */ }
  return "env-file";
}

// The code is typed on the person's own terminal. It is not echoed, whatever the terminal is; Ctrl+C stops cleanly.
function askHidden(question, input = process.stdin, output = process.stdout) {
  return new Promise((resolve, reject) => {
    let value = "";
    let done = false;
    const finish = (answer) => {
      if (done) return;
      done = true;
      input.off("data", onData);
      input.off("end", onEnd);
      if (input.isTTY && typeof input.setRawMode === "function") input.setRawMode(false);
      if (typeof input.pause === "function") input.pause();
      output.write("\n");
      resolve(answer);
    };
    const stop = (error) => {
      if (done) return;
      done = true;
      input.off("data", onData);
      input.off("end", onEnd);
      if (input.isTTY && typeof input.setRawMode === "function") input.setRawMode(false);
      if (typeof input.pause === "function") input.pause();
      output.write("\n");
      reject(error);
    };
    const onData = (chunk) => {
      for (const char of String(chunk)) {
        if (char === "\u0003") return stop(new Error("Stopped."));
        if (char === "\r" || char === "\n") return finish(value);
        if (char === "\u007f" || char === "\b") { value = [...value].slice(0, -1).join(""); continue; }
        if (char >= " ") value += char;
      }
    };
    const onEnd = () => finish(value);
    input.setEncoding("utf8");
    if (input.isTTY && typeof input.setRawMode === "function") input.setRawMode(true);
    input.on("data", onData);
    input.on("end", onEnd);
    input.resume();
    output.write(question);
  });
}

// The trade itself, cut out so a test can give it a fetch.
async function postPair(base, body, fetchImpl = fetch) {
  const response = await fetchImpl(apiUrl(base), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    // Nothing a street answers may send this PC somewhere else, or make it read for long.
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  let data = {};
  try {
    const parts = [];
    let size = 0;
    for await (const part of response.body ?? []) {
      size += part.length;
      if (size > MAX_ANSWER) break;
      parts.push(part);
    }
    if (size <= MAX_ANSWER) data = JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch { /* a refusal with no JSON */ }
  return { ok: response.ok, status: response.status, data };
}

function refusalText(answer) {
  if (answer.status === 429) {
    const seconds = Number(answer.data?.retryAfter);
    const minutes = Number.isFinite(seconds) && seconds > 0 ? Math.max(1, Math.ceil(seconds / 60)) : 15;
    return `Too many tries. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`;
  }
  if (answer.status === 400 && answer.data?.error === "keys") return "This account already has 5 PCs. Disconnect one on the page, then try again.";
  if (answer.status === 400 && answer.data?.error === "full") return "This street is full.";
  return "That pairing code does not work. Ask for a new one on the page.";
}

// The whole command, with its terminal and its system calls passed in so a test can drive it and the entry point can
// print the result. It never exits; reporter.js decides the exit code.
async function connect(target, {
  env = process.env, platform = process.platform, home = os.homedir(), run = execFileSync,
  fetch: fetchImpl = fetch, input = process.stdin, output = process.stdout, hostname = os.hostname, name: chosen = "",
} = {}) {
  if (!target) return { ok: false, error: "Give the street's address: node reporter.js connect https://<street>" };
  if (alreadyConnected(env, (name) => savedSetting(name, { platform, run }))) {
    return { ok: false, error: `${ENV_TOKEN} is already set on this PC, so this PC is already connected. Nothing was changed.` };
  }
  const address = checkAddress(target);
  if (!address.ok) return { ok: false, error: address.error };
  // A chosen name is used if it holds anything after cleaning; otherwise this PC's own name is sent, as before.
  const chosenName = cleanName(chosen);
  const name = chosenName || cleanName(hostname()) || "A PC";
  let typed;
  try { typed = await askHidden("Pairing code: ", input, output); } catch (error) { return { ok: false, error: error.message }; }
  const code = String(typed).toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (code.length !== 8) return { ok: false, error: "A pairing code has 8 letters and digits, like K7QM-2HXD." };
  let answer;
  try { answer = await postPair(address.base, { code, name }, fetchImpl); } catch {
    return { ok: false, error: "The street could not be reached. Check the address and your connection." };
  }
  if (!answer.ok || typeof answer.data?.key !== "string" || !KEY_SHAPE.test(answer.data.key)) {
    return { ok: false, error: refusalText(answer) };
  }
  // Only a name the person chose is saved; without one, each report asks this PC for its own name.
  try { saveSettings(address.base, answer.data.key, { platform, home, run, name: chosenName }); } catch (error) {
    return { ok: false, error: error.message };
  }
  return { ok: true, base: address.base, name, account: cleanName(answer.data?.account?.name) };
}

// Kept so the file can still be run on its own, as it can in the hub.
async function main() {
  const result = await connect(process.argv[2] ?? "");
  if (!result.ok) {
    console.error(result.error);
    process.exitCode = 1;
    return;
  }
  const who = result.account ? `, for ${result.account}` : "";
  console.log(`saved. This PC is "${result.name}" on ${result.base}${who}.`);
}

if (require.main === module) {
  main().catch(() => {
    console.error("The command could not finish.");
    process.exitCode = 1;
  });
}

module.exports = {
  checkAddress, isPrivateHost, cleanName, alreadyConnected, savedSetting, KEY_SHAPE, updateEnvFile, readEnvFile,
  saveSettings, askHidden, postPair, apiUrl, connect, ENV_URL, ENV_TOKEN, ENV_NAME, ENV_FILE,
};
