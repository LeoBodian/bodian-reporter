// Turns two local records into one picture of who is working on what. Pure: no files, no clock, no network.
//
//   - Claude Code's own transcripts (the Lead and its built-in subagents)
//   - the run logs the hub's workers write
//
// The transcript format is internal to Claude Code and may change, so anything unrecognised is skipped, never fatal.
// Prompts, replies, file contents and command text never enter the state: only titles, tool names and targets.
//
// This is the hub's office.js, copied whole so the reporter shows the same picture the PC office does.
"use strict";

const MIN = 60 * 1000;
const LIMITS = { assigned: MIN, stalled: 10 * MIN, stalledInTool: 25 * MIN, lost: 60 * MIN, leadAway: 30 * MIN, beat: 45 * 1000 };
const ACTIVE = new Set(["assigned", "working", "stalled"]);

function redact(value) {
  return String(value ?? "")
    .replace(/\b[a-z][a-z0-9+]*:\/\/[^\s/@]+:[^\s/@]+@\S+/gi, "[redacted]")
    .replace(/\b(?:Bearer|Basic)\s+\S+/gi, "[redacted]")
    // One try for each whole word: looking for the keyword at every place in it takes minutes on "keykeykey...".
    .replace(/(?<![\w-])(?=[\w-]*(?:key|token|secret|passwo?r?d))([\w-]+)\s*[=:]\s*\S+/gi, "$1=[redacted]")
    .replace(/\b\d{6,12}:[\w-]{30,}/g, "[redacted]")
    .replace(/\b(?:sk|pk|ghp|gho|xox[abp])[-_][\w-]{12,}/g, "[redacted]")
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]")
    .replace(/(?<!\w)\+?\d[\d ()-]{7,}\d(?!\w)/g, "[number]")
    .replace(/\b(?=[\w+]*\d)(?=[\w+]*[a-z])[\w+]{32,}={0,2}/gi, "[redacted]");
}

function clip(value, max) {
  const text = redact(value).replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}

function toolKind(tool) {
  if (/^(Edit|Write|NotebookEdit|MultiEdit)$/.test(tool)) return "edit";
  if (/^(Grep|Glob|WebSearch|WebFetch|ToolSearch)$/.test(tool)) return "search";
  if (/^(Bash|PowerShell|Monitor)$/.test(tool)) return "shell";
  if (tool === "Read") return "read";
  if (/^(Agent|Task|SendMessage|Workflow)$/.test(tool)) return "delegate";
  if (/^(AskUserQuestion|ExitPlanMode)$/.test(tool)) return "ask";
  return "other";
}

// What a tool call is aimed at, in a form that is safe to show: a short path, or the description the model wrote.
function target(tool, input, roots = []) {
  const file = input?.file_path ?? input?.notebook_path ?? (toolKind(tool) === "search" ? input?.path : undefined);
  if (typeof file === "string") {
    const full = file.replaceAll("\\", "/");
    for (const root of roots) {
      const base = `${root.replaceAll("\\", "/").replace(/\/$/, "")}/`;
      if (full.toLowerCase().startsWith(base.toLowerCase())) return clip(full.slice(base.length), 80);
    }
    return clip(/^([a-z]:)?\//i.test(full) ? full.split("/").pop() : full, 80);
  }
  if (typeof input?.description === "string") return clip(input.description, 80);
  return "";
}

function modelInfo(id) {
  const raw = String(id ?? "");
  const family = /deepseek/i.test(raw) ? "deepseek" : (raw.match(/opus|sonnet|haiku|fable/i)?.[0].toLowerCase() ?? "unknown");
  if (/^openai\//i.test(raw)) return { family: "codex", name: clip(raw.replace(/^openai\//i, ""), 30) };
  if (family === "unknown") return { family, name: clip(raw, 30) || "Model unknown" };
  if (family === "deepseek") return { family, name: /flash/i.test(raw) ? "DeepSeek V4.1 Flash" : clip(raw, 30) };
  const version = raw.match(/(?:opus|sonnet|haiku|fable)-(\d{1,2})(?!\d)(?:-(\d{1,2})(?!\d))?/i);
  const name = family[0].toUpperCase() + family.slice(1);
  return { family, name: version ? `${name} ${version[1]}${version[2] ? `.${version[2]}` : ""}` : name };
}

// A team's subagents are named bodian-<role>, and a worker's log gives the role bare. Every floor has its own team, so
// whether there is a desk for the role is for the page to say; anything else is a visitor.
function roleOf(agentType, bare = false) {
  const role = String(agentType ?? "").match(bare ? /^(?:bodian-)?([a-z0-9][a-z0-9-]{0,19})$/ : /^bodian-([a-z0-9][a-z0-9-]{0,19})$/)?.[1];
  return role && role !== "lead" ? role : "visitor";
}

function newActor(id, engine) {
  return {
    id, engine, role: "visitor", agentType: "", title: "", model: "", modelConfirmed: false, startedAt: 0, lastAt: 0,
    turnDone: false, finished: false, outcome: "", outcomeAt: 0, open: new Map(), activity: [], toolCount: 0, details: {},
  };
}

class Office {
  constructor({ roots = [] } = {}) {
    this.roots = roots;
    this.actors = new Map(); // sessions, subagents and worker runs
    this.dispatches = new Map(); // Agent tool calls, by tool use id
    this.notices = new Map(); // how a background agent ended, by tool use id
    this.badLines = 0;
  }

  actor(id, engine) {
    if (!this.actors.has(id)) this.actors.set(id, newActor(id, engine));
    return this.actors.get(id);
  }

  startTool(actor, id, tool, aim, at) {
    const call = { id, tool: clip(tool, 40), kind: toolKind(tool), target: aim, at, ok: null };
    actor.open.set(id, call);
    actor.activity.push(call);
    if (actor.activity.length > 30) actor.activity.shift();
    actor.toolCount += 1;
  }

  endTool(actor, id, ok, at) {
    const call = actor.open.get(id);
    if (!call) return;
    call.ok = ok;
    call.endedAt = at;
    actor.open.delete(id);
  }

  meta(agentId, meta) {
    const actor = this.actor(agentId, "subagent");
    actor.agentType = clip(meta.agentType, 40);
    actor.role = roleOf(meta.agentType);
    actor.title = clip(meta.description, 90);
    actor.toolUseId = meta.toolUseId;
    actor.finished = meta.finished === true;
    if (!actor.modelConfirmed && meta.model) actor.model = String(meta.model);
  }

  transcriptLine(actorId, engine, raw) {
    if (raw.includes("<task-notification>")) {
      const found = raw.match(/<tool-use-id>(toolu_\w+)<\/tool-use-id>.{0,2000}?<status>(\w+)<\/status>/s);
      const at = Date.parse(raw.match(/"timestamp":"([^"]+)"/)?.[1] ?? "");
      if (found && at) this.notices.set(found[1], { status: found[2], at });
    }
    if (!/"type":"(user|assistant)"/.test(raw)) return;
    let line;
    try { line = JSON.parse(raw); } catch { this.badLines += 1; return; }
    const at = Date.parse(line.timestamp);
    if (!at || !line.message || (line.type !== "user" && line.type !== "assistant")) return;
    const actor = this.actor(actorId, engine);
    actor.startedAt ||= at;
    actor.lastAt = Math.max(actor.lastAt, at);
    const content = Array.isArray(line.message.content) ? line.message.content : [];

    if (line.type === "assistant") {
      if (line.message.model && line.message.model !== "<synthetic>") {
        actor.model = line.message.model;
        actor.modelConfirmed = true;
      }
      actor.turnDone = line.message.stop_reason === "end_turn" || line.message.stop_reason === "stop_sequence";
      for (const block of content) {
        if (block?.type !== "tool_use") continue;
        this.startTool(actor, block.id, block.name, target(block.name, block.input, this.roots), at);
        if (/^(Agent|Task)$/.test(block.name)) {
          this.dispatches.set(block.id, {
            id: block.id, at, title: clip(block.input?.description, 90), agentType: clip(block.input?.subagent_type || "general-purpose", 40),
            model: String(block.input?.model ?? ""), failed: false,
          });
        }
      }
      return;
    }
    let results = 0;
    for (const block of content) {
      if (block?.type !== "tool_result") continue;
      results += 1;
      this.endTool(actor, block.tool_use_id, block.is_error !== true, at);
      const dispatch = this.dispatches.get(block.tool_use_id);
      if (dispatch && block.is_error === true) dispatch.failed = true;
    }
    if (results) return;
    const text = typeof line.message.content === "string" ? line.message.content : content.map((b) => b?.text ?? "").join("");
    // A local slash command is recorded as a user row but never reaches the model, so it starts no work.
    if (/^\s*<(local-command|command-name)/.test(text)) return;
    actor.turnDone = text.startsWith("[Request interrupted");
    if (actor.turnDone) actor.open.clear();
  }

  runEvent(runId, raw) {
    let e;
    try { e = JSON.parse(raw); } catch { this.badLines += 1; return; }
    if (!e || typeof e.at !== "number") return;
    const run = this.actor(runId, "worker");
    run.lastAt = Math.max(run.lastAt, e.at);
    if (e.type === "start") {
      run.role = roleOf(e.role, true);
      run.agentType = clip(e.role, 20);
      run.title = clip(e.title, 90);
      run.model = String(e.model ?? "");
      run.startedAt = e.at;
      run.pid = Number(e.pid);
      run.deadline = e.at + Number(e.timeoutMs) + MIN;
      run.details.mode = e.edit ? "can edit a copy" : "read-only";
    } else if (e.type === "model") {
      run.model = String(e.model);
      run.modelConfirmed = true;
    } else if (e.type === "tool") {
      this.startTool(run, String(e.id), String(e.tool), clip(e.target, 80), e.at);
    } else if (e.type === "tool_end") {
      this.endTool(run, String(e.id), e.ok === true, e.at);
    } else if (e.type === "end") {
      run.finished = true;
      run.outcome = ["done", "failed", "timeout", "cancelled"].includes(e.status) ? e.status : "failed";
      run.outcomeAt = e.at;
      for (const key of ["turns", "tokensIn", "tokensOut"]) if (Number.isFinite(e[key])) run.details[key] = e[key];
      if (e.denied) run.details.denied = clip(e.denied, 120);
      if (e.patch) run.details.patch = clip(e.patch, 120);
    }
  }

  status(actor, now, alive) {
    const silent = now - actor.lastAt;
    if (actor.engine === "worker") {
      if (actor.finished) return actor.outcome;
      if (!alive(actor.pid)) return silent > 5000 ? "lost" : "working";
      if (now > actor.deadline) return "timeout";
      return silent > LIMITS.beat ? "stalled" : "working";
    }
    const notice = this.notices.get(actor.toolUseId);
    if (notice && notice.at + 2000 >= actor.lastAt) {
      if (notice.status === "failed") return "failed";
      return notice.status === "completed" ? "done" : "cancelled";
    }
    if (this.dispatches.get(actor.toolUseId)?.failed) return "failed";
    if (actor.finished || actor.turnDone) return "done";
    if (silent > LIMITS.lost) return "lost";
    return silent > (actor.open.size ? LIMITS.stalledInTool : LIMITS.stalled) ? "stalled" : "working";
  }

  snapshot(now, alive = () => true) {
    const tasks = [];
    const started = new Set();
    let lead = null;
    for (const actor of this.actors.values()) {
      if (actor.engine === "lead") {
        if (actor.lastAt && (!lead || actor.lastAt > lead.lastAt)) lead = actor;
        continue;
      }
      if (!actor.startedAt) continue;
      started.add(actor.toolUseId);
      const status = this.status(actor, now, alive);
      const live = ACTIVE.has(status);
      const open = [...actor.open.values()].at(-1);
      let doing = null;
      if (live) doing = open ? { kind: open.kind, tool: open.tool, target: open.target } : { kind: "think", tool: "", target: "" };
      tasks.push({
        id: actor.id, engine: actor.engine, role: actor.role, agentType: actor.agentType, title: actor.title || "Untitled task",
        model: { ...modelInfo(actor.model), confirmed: actor.modelConfirmed }, status, startedAt: actor.startedAt, lastAt: actor.lastAt,
        endedAt: live ? null : (actor.outcomeAt || actor.lastAt), doing, toolCount: actor.toolCount, details: actor.details,
        activity: actor.activity.slice(-12),
      });
    }
    for (const d of this.dispatches.values()) {
      if (started.has(d.id)) continue;
      const waiting = !d.failed && now - d.at < LIMITS.assigned;
      tasks.push({
        id: d.id, engine: "subagent", role: roleOf(d.agentType), agentType: d.agentType, title: d.title || "Untitled task",
        model: { ...modelInfo(d.model), confirmed: false }, status: waiting ? "assigned" : "unstarted",
        startedAt: d.at, lastAt: d.at, endedAt: waiting ? null : d.at, doing: null, toolCount: 0, details: {}, activity: [],
      });
    }
    tasks.sort((a, b) => Number(ACTIVE.has(b.status)) - Number(ACTIVE.has(a.status)) || b.startedAt - a.startedAt);
    const active = tasks.filter((t) => ACTIVE.has(t.status));

    let leadView = { status: "offline", model: { ...modelInfo(""), confirmed: false }, doing: null, lastAt: 0, activity: [] };
    if (lead) {
      const open = [...lead.open.values()].at(-1);
      let status = open ? (open.kind === "ask" ? "needs-owner" : "working") : "thinking";
      if (lead.turnDone) status = active.length ? "supervising" : "idle";
      if (now - lead.lastAt > LIMITS.leadAway && !active.length) status = "away";
      leadView = {
        status, model: { ...modelInfo(lead.model), confirmed: lead.modelConfirmed }, lastAt: lead.lastAt,
        doing: status === "working" ? { kind: open.kind, tool: open.tool, target: open.target } : null, activity: lead.activity.slice(-12),
      };
    }
    return {
      lead: leadView,
      tasks: tasks.slice(0, 50),
      counts: {
        active: active.length,
        done: tasks.filter((t) => t.status === "done").length,
        problems: tasks.filter((t) => ["failed", "timeout", "lost", "stalled", "unstarted"].includes(t.status)).length,
      },
      lastEventAt: Math.max(0, ...[...this.actors.values()].map((a) => a.lastAt)),
    };
  }
}

module.exports = { Office, clip, target, modelInfo };
