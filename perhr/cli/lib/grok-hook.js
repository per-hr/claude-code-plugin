// per.hr's hook for Grok Build (xAI's coding agent, `grok`): sends one Grok Build hook event to per.hr,
// translated to the fields the Claude Code plugin sends (the session id, the event, a subagent's id, the
// repo's remote, folder name and branch). Also, counted on this computer: tool calls per minute (sent with
// the heartbeat, as the plugin does) and, since Grok Build has no telemetry, its token counts by model,
// read from the usage file Grok Build keeps beside each session (~/.grok/sessions/…/<session>/usage.json).
// Never prompts, code, tool input or output, or Grok Build's replies.
//
// Grok Build sends camelCase JSON on stdin (hookEventName "session_start", sessionId, cwd, workspaceRoot,
// toolName, …) with snake_case copies (hook_event_name "SessionStart", session_id, …), and sets
// GROK_SESSION_ID and GROK_HOOK_EVENT. It shows a session-start hook's output to the model only as a note
// for the person (systemMessage), so per.hr's note for the agent travels with the first prompt instead
// (UserPromptSubmit's additionalContext). A subagent, and each run of /loop, is a session of its own: its
// events carry subagentType and its own session id (the subagentId its parent saw), so they're counted on
// the parent's session as a subagent's.
//
// Only the prompt and the session's start talk to per.hr while Grok Build waits (setup gives the session's
// start 10 seconds; a prompt hook has 30). Everything else is handed to a copy of this script running in
// the background. When per.hr can't be reached, events wait in ~/.perhr/queue.jsonl (never with a key),
// shared with the Claude Code plugin and Codex's hook.
//
// `perhr setup --step grok` copies this file (and the files it uses) to ~/.perhr/grok and writes
// ~/.grok/hooks/perhr.json pointing at ~/.perhr/grok/hook.mjs.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { gitRemote } from "./git.js";
import { DIR, repoState, stateFile, writeJsonAtomic } from "./config.js";
import { flush, HOOK_VERSION, keyOf, post as postAs, queue, retry, server } from "./codex-hook.js";

export { HOOK_VERSION };
export const GROK_HOME = process.env.GROK_HOME || join(homedir(), ".grok");
const HOME = join(DIR, "grok");
// Written each time the hook runs: perhr doctor reads it to tell that Grok Build has run the hook
export const HEARD = join(HOME, "heard.json");
const BEATS = join(DIR, "beats");
const SUBS = join(HOME, "subagents");
const SENT_USAGE = join(HOME, "usage");
const CONTEXT = join(HOME, "context");
const BEAT_MS = 4 * 60_000;
const post = (key, body, ms) => postAs(key, body, ms, "grok");

const hash = (s) => createHash("sha256").update(String(s)).digest("hex").slice(0, 16);
const n = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

/** Grok Build's event name as Claude Code spells it: "SessionStart" (from the snake_case copy, or from "session_start") */
export function eventOf(ev) {
  const pascal = String(ev?.hook_event_name ?? "");
  if (/^[A-Z][A-Za-z]+$/.test(pascal)) return pascal;
  const raw = String(ev?.hookEventName ?? process.env.GROK_HOOK_EVENT ?? "");
  if (/^[A-Z][A-Za-z]+$/.test(raw)) return raw;
  return raw
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join("");
}

/** The events per.hr takes, as per.hr names them. A turn that failed still ended. */
const AS = { SessionStart: "SessionStart", UserPromptSubmit: "UserPromptSubmit", PostToolUse: "PostToolUse", PostToolUseFailure: "PostToolUse", Stop: "Stop", StopFailure: "Stop", SubagentStart: "SubagentStart", SubagentStop: "SubagentStop", SessionEnd: "SessionEnd" };
/** The events setup asks Grok Build to run per.hr's hook for */
export const EVENTS = Object.keys(AS);

// ── Subagents (and /loop's runs): their session id, kept with their parent's ──

function rememberSub(sub, parent) {
  try {
    mkdirSync(SUBS, { recursive: true });
    writeFileSync(join(SUBS, hash(sub)), parent);
    for (const f of readdirSync(SUBS)) {
      const p = join(SUBS, f);
      if (Date.now() - statSync(p).mtimeMs > 3 * 86_400_000) rmSync(p, { force: true });
    }
  } catch {}
}
function parentOf(sub) {
  try {
    return readFileSync(join(SUBS, hash(sub)), "utf8").trim() || null;
  } catch {
    return null;
  }
}

// ── Tool calls per minute (as the Claude Code plugin counts them) ──

function countCall(session, sub = false) {
  const file = join(BEATS, hash(`grok:${session}`) + ".n");
  const minute = Math.floor(Date.now() / 60_000) * 60_000;
  try {
    mkdirSync(BEATS, { recursive: true });
    let counts = {};
    try {
      counts = JSON.parse(readFileSync(file, "utf8")) || {};
    } catch {}
    counts[minute] = (counts[minute] || 0) + 1;
    if (sub) counts[`s${minute}`] = (counts[`s${minute}`] || 0) + 1;
    writeFileSync(file, JSON.stringify(counts));
  } catch {}
}
function takeCounts(session) {
  const file = join(BEATS, hash(`grok:${session}`) + ".n");
  try {
    const counts = JSON.parse(readFileSync(file, "utf8")) || {};
    rmSync(file, { force: true });
    return Object.entries(counts)
      .filter(([m]) => !m.startsWith("s"))
      .map(([m, c]) => {
        const sub = Math.min(Number(c), Number(counts[`s${m}`]) || 0);
        return sub > 0 ? [Number(m), Number(c), sub] : [Number(m), Number(c)];
      })
      .filter(([m, c]) => Number.isFinite(m) && c > 0)
      .sort((a, b) => a[0] - b[0])
      .slice(-300);
  } catch {
    return [];
  }
}
/** The first heartbeat goes at once, the second after a minute, then every 4 minutes (as the plugin's) */
function beatDue(session) {
  const file = join(BEATS, hash(`grok:${session}`));
  const early = file + ".1";
  const now = Date.now();
  try {
    const age = now - statSync(file).mtimeMs;
    if (age < BEAT_MS && (age < 60_000 || existsSync(early))) return false;
    if (age < BEAT_MS) writeFileSync(early, "");
  } catch {}
  try {
    mkdirSync(BEATS, { recursive: true });
    writeFileSync(file, "");
    for (const f of readdirSync(BEATS)) {
      const p = join(BEATS, f);
      if (now - statSync(p).mtimeMs > 86_400_000) rmSync(p, { force: true });
    }
  } catch {
    return false;
  }
  return true;
}
function restartBeat(session) {
  const file = join(BEATS, hash(`grok:${session}`));
  try {
    mkdirSync(BEATS, { recursive: true });
    writeFileSync(file, "");
    rmSync(file + ".1", { force: true });
  } catch {}
}

/** Whether a finished shell call ran perhr start (only yes or no: the command never leaves this computer) */
export const ranPerhrStart = (ev) => {
  const cmd = String(ev?.toolInput?.command ?? ev?.tool_input?.command ?? "");
  return !!cmd && /(^|[\s"'\/\\&;|(])perhr(\.js|\.cmd)?["']?\s+(?:--\S+\s+(?:"[^"]*"|\S+)\s+)*start\b/.test(cmd);
};

// ── Tokens, from the usage file Grok Build keeps for the session ──

/** Where Grok Build keeps this session's usage: beside its transcript, or found under ~/.grok/sessions */
export function usageFile(ev, session) {
  const t = ev?.transcriptPath ?? ev?.transcript_path;
  if (typeof t === "string" && t) {
    const f = join(dirname(t), "usage.json");
    if (existsSync(f)) return f;
  }
  const root = join(GROK_HOME, "sessions");
  try {
    for (const d of readdirSync(root)) {
      const f = join(root, d, session, "usage.json");
      if (existsSync(f)) return f;
    }
  } catch {}
  return null;
}

/**
 * The tokens used since the last report, by model (input here excludes cached input), and the new totals
 * kept as reported. Grok Build's file holds the session's running totals per model; inputTokens counts the
 * whole prompt, cached tokens included, and outputTokens includes reasoning.
 */
export function takeUsage(session, file) {
  if (!file) return null;
  let totals;
  try {
    totals = JSON.parse(readFileSync(file, "utf8"))?.session?.modelUsage;
  } catch {
    return null;
  }
  if (!totals || typeof totals !== "object") return null;
  const kept = join(SENT_USAGE, `${hash(session)}.json`);
  let was = {};
  try {
    was = JSON.parse(readFileSync(kept, "utf8")) || {};
  } catch {}
  const now = {};
  const by = {};
  for (const [name, u] of Object.entries(totals).slice(0, 20)) {
    const model = String(name).trim().slice(0, 80);
    if (!model || !u || typeof u !== "object") continue;
    const cached = n(u.cachedReadTokens) + n(u.cacheCreationTokens);
    const t = { input: Math.max(0, n(u.inputTokens) - cached), cached, output: n(u.outputTokens) };
    now[model] = t;
    const w = was[model] ?? { input: 0, cached: 0, output: 0 };
    // Totals that went down (a new file for the session): what's there now is new
    const fresh = t.input < w.input || t.cached < w.cached || t.output < w.output;
    const d = fresh ? t : { input: t.input - w.input, cached: t.cached - w.cached, output: t.output - w.output };
    if (d.input || d.cached || d.output) by[model] = d;
  }
  try {
    mkdirSync(SENT_USAGE, { recursive: true });
    writeFileSync(kept, JSON.stringify({ ...was, ...now }), { mode: 0o600 });
  } catch {}
  return Object.keys(by).length ? by : null;
}

// ── per.hr's note for the agent: kept from the session's start, given with the first prompt ──

const contextFile = (session) => join(CONTEXT, `${hash(session)}.txt`);
function keepContext(session, text) {
  try {
    mkdirSync(CONTEXT, { recursive: true });
    writeFileSync(contextFile(session), text, { mode: 0o600 });
    for (const f of readdirSync(CONTEXT)) {
      const p = join(CONTEXT, f);
      if (Date.now() - statSync(p).mtimeMs > 86_400_000) rmSync(p, { force: true });
    }
  } catch {}
}
function takeContext(session) {
  const f = contextFile(session);
  try {
    const t = readFileSync(f, "utf8");
    rmSync(f, { force: true });
    return t;
  } catch {
    return "";
  }
}
/** per.hr writes {{PERHR}} where the agent should run the perhr command */
const withCommand = (text) => text.split("{{PERHR}}").join("perhr");

// ── Loops ──

/**
 * Whether a prompt is one Grok Build sent itself for a schedule or a loop, not one the person typed (only
 * yes or no leaves this computer): its prompt id starts "scheduler-fired-", or the prompt is Grok Build's
 * "Scheduled task" reminder.
 */
export function loopSent(ev) {
  if (/^scheduler-fired-/.test(String(ev?.promptId ?? ""))) return true;
  return /^\s*<system-reminder>\s*Scheduled task\b/.test(String(ev?.prompt ?? ""));
}

function gitBranch(top) {
  try {
    const b = String(execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: top, stdio: ["ignore", "pipe", "ignore"] })).trim();
    return b === "HEAD" ? "" : b;
  } catch {
    return "";
  }
}

/** The background half: send a body that was handed over in a file (flushing what waits first) */
async function sendLater(file) {
  let body;
  try {
    body = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return;
  } finally {
    rmSync(file, { force: true });
  }
  const key = keyOf();
  if (!key) return;
  // A heartbeat: sent once, never queued (a late one says nothing)
  if (body.event?.hook_event_name === "PostToolUse") return void (await post(key, body, 4000));
  if (!(await flush((b, ms) => post(key, b, ms), 20_000))) return queue({ body });
  const r = await post(key, body, 6000);
  if (retry(r.status)) queue({ body });
}

function inBackground(body) {
  const dir = join(HOME, "outbox");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`);
  writeFileSync(file, JSON.stringify(body), { mode: 0o600 });
  try {
    spawn(process.execPath, [...process.argv.slice(1), "--send", file], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  } catch {
    if (body.event?.hook_event_name !== "PostToolUse") queue({ body });
    rmSync(file, { force: true });
  }
}

const out = (s) => process.stdout.write(s.endsWith("\n") ? s : `${s}\n`);
/** A line Grok Build shows the person (it isn't given to the model) */
const tellPerson = (text) => out(JSON.stringify({ systemMessage: text }));
/** Context for the model with this prompt */
const tellAgent = (text) => out(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: text } }));
const UNREACHABLE = "per.hr can't be reached right now, so this session's events are being saved on this computer and will be sent when it's back.";

async function main() {
  const send = process.argv.indexOf("--send");
  if (send > 0) return sendLater(process.argv[send + 1]);
  // After the session's end, whose event is already saved in the queue: send what waits
  if (process.argv.includes("--flush")) {
    const key = keyOf();
    return void (key && (await flush((b, ms) => post(key, b, ms), 20_000)));
  }
  let t = "";
  for await (const c of process.stdin) t += c;
  let ev;
  try {
    ev = JSON.parse(t);
  } catch {
    return;
  }
  const raw = eventOf(ev);
  const name = AS[raw];
  let session = String(ev.sessionId ?? ev.session_id ?? process.env.GROK_SESSION_ID ?? "");
  if (!name || !session) return;
  try {
    mkdirSync(HOME, { recursive: true });
    writeFileSync(HEARD, JSON.stringify({ version: HOOK_VERSION, at: new Date().toISOString() }) + "\n");
  } catch {}
  if (!keyOf()) return;

  // A subagent's own session (or a run of /loop): counted on its parent's session, as that subagent's work.
  // Its prompts, turns and end are the parent's SubagentStart and SubagentStop, so only its tool calls count here.
  let agentId = "";
  if (ev.subagentType && name !== "SubagentStart" && name !== "SubagentStop") {
    const parent = parentOf(session);
    if (!parent || name !== "PostToolUse") return;
    agentId = session;
    session = parent;
  }
  if (name === "SubagentStart" || name === "SubagentStop") agentId = String(ev.subagentId ?? ev.agent_id ?? "");
  if (name === "SubagentStart" && agentId) rememberSub(agentId, session);

  const beat = name === "PostToolUse";
  if (beat) countCall(session, !!agentId);
  const passByTool = beat && !agentId && ranPerhrStart(ev);
  if (passByTool) restartBeat(session);
  else if (beat && !beatDue(session)) return;

  const dir = String(ev.workspaceRoot || ev.cwd || process.env.GROK_WORKSPACE_ROOT || process.cwd());
  const g = gitRemote(dir);
  const top = g?.root ?? dir;
  const folderOnly = existsSync(join(DIR, "folder-only"));
  const prompt = name === "UserPromptSubmit" ? String(ev.prompt ?? "") : "";
  // Only yes or no for each: whether the prompt was a per.hr command, started a loop, or was sent by a loop
  const command = /^\s*\/perhr[-:]/.test(prompt);
  const loop = /^\s*\/loop(\s|$)/.test(prompt);
  const auto = name === "UserPromptSubmit" && loopSent(ev);
  const passByPrompt = loop || /^\s*\/perhr[-:]start(\s|$)/.test(prompt);
  if (passByPrompt) restartBeat(session);
  const turnCounts = beat || name === "Stop" || passByPrompt ? takeCounts(session) : [];
  const body = {
    tool: "grok",
    plugin: HOOK_VERSION,
    command,
    ...(loop ? { loop: true } : {}),
    ...(auto ? { auto: true } : {}),
    remote: folderOnly ? "" : (g?.remote ?? ""),
    folder: top.split(/[\\/]/).filter(Boolean).pop() ?? "",
    branch: g ? gitBranch(top) : "",
    at: new Date().toISOString(),
    event: {
      session_id: session,
      hook_event_name: name,
      agent_id: agentId,
      // A turn's end: how many background tasks (shells, background agents, /loop's runs) are still running. Only the count
      ...(name === "Stop" && Array.isArray(ev.backgroundTasks) ? { background: ev.backgroundTasks.filter((x) => x && x.status === "running").length } : {}),
    },
    ...(turnCounts.length ? { activity: turnCounts } : {}),
  };
  // Grok Build writes a turn's tokens after its Stop hooks run, so each prompt, turn end and session end
  // carries what was added since the last report
  if (!agentId && (name === "UserPromptSubmit" || name === "Stop" || name === "SessionEnd")) {
    const usage = takeUsage(session, usageFile(ev, session));
    if (usage) body.usage = usage;
  }
  // For the perhr command (perhr start, end, note): this folder's current session, and that it's Grok Build's
  if (!beat && !agentId) {
    try {
      const was = repoState(top) ?? {};
      if (was.session !== session || was.tool !== "grok" || was.folderOnly !== folderOnly) writeJsonAtomic(stateFile(top), { session, tool: "grok", folderOnly, at: body.at });
      else if (name === "UserPromptSubmit") utimesSync(stateFile(top), new Date(), new Date());
    } catch {}
  }
  // The session's end: Grok Build allows its hooks 1.5 seconds, so it's saved first and sent in the background
  if (name === "SessionEnd") {
    queue({ body });
    try {
      spawn(process.execPath, [...process.argv.slice(1), "--flush"], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    } catch {}
    return;
  }
  if (name !== "SessionStart" && name !== "UserPromptSubmit") return inBackground(body);

  const key = keyOf();
  const clear = await flush((b, ms) => post(key, b, ms), 3000);
  const r = clear ? await post(key, body, name === "SessionStart" ? 5000 : 6000) : { status: 0, text: "" };
  if (!clear || retry(r.status)) {
    queue({ body });
    if (name === "SessionStart") tellPerson(UNREACHABLE);
    return;
  }
  if (name === "SessionStart") {
    // Recording here: per.hr's note for the agent waits for the first prompt. Anything else (not
    // recording here, sign in first) is for the person, now.
    if (r.status === 200 && r.text) keepContext(session, withCommand(r.text));
    else if (r.text) tellPerson(r.text);
    return;
  }
  const context = [takeContext(session), r.status === 200 && r.text ? withCommand(r.text) : ""].filter(Boolean).join("\n\n");
  if (context) tellAgent(context);
}

export function run() {
  main()
    .catch(() => {})
    .finally(() => process.exit(0));
}
