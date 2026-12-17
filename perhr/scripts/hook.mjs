// per.hr plugin: sends one Claude Code hook event to per.hr. Only the event (session id, event
// name, subagent id) plus the repo's remote, folder name and branch are sent: never prompts, code or
// file contents. per.hr records nothing for repos you haven't linked there. When per.hr can't be
// reached, events wait in ~/.perhr/queue.jsonl (never with a key) and go out, in order, with the next
// one that gets through, sent with the key this computer has then.
// While Claude uses tools, a heartbeat goes out every few minutes (PostToolUse), so a long turn isn't
// taken for a stuck one: the same fields, nothing about the tool, and it's never queued.
// Started in a folder that holds several repos (a multi-root workspace), it also says which of those
// repos the session changes: when Claude edits or writes a file, the repo it's in is worked out here
// and only that repo's name and branch are sent (once per repo and branch), never the file's path. At
// each turn's end, the count of new commits in each of those repos goes too.
// The reply is printed for SessionStart, and for a prompt when per.hr sends a reminder; Claude Code
// shows it to Claude as context.
import { closeSync, existsSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, appendFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { childRepos, commitsSince, gitRemote, headOf, normalizeRepo, repoOfFile } from "../cli/lib/git.js";
import { repoState, stateFile, writeJsonAtomic } from "../cli/lib/config.js";

const VERSION = "0.15.0";
const HOME = process.env.PERHR_HOME || join(homedir(), ".perhr");
const QUEUE = join(HOME, "queue.jsonl");
const LOCK = join(HOME, "queue.lock");
const QUEUE_HOME = HOME;
const MAX_QUEUE = 5000;
// The heartbeat: at most one per session in this long
const BEATS = join(HOME, "beats");
const BEAT_MS = 4 * 60_000;
const env = (...names) => names.map((n) => process.env[n]).find((v) => v !== undefined && v !== "") ?? "";

/**
 * Where this computer's key goes: per.hr itself, or your own computer when PERHR_DEV=1 (for working on
 * per.hr). Anything else (a PERHR_SERVER set by a cloned repo's .claude/settings.json, say) goes to
 * https://per.hr instead, so the key never reaches another server. The same rule as perhr's safeBase.
 */
function safeBase(raw) {
  const s = String(raw ?? "").trim();
  if (s) {
    try {
      const u = new URL(s);
      if (!u.username && !u.password) {
        if (u.protocol === "https:" && (u.hostname === "per.hr" || u.hostname.endsWith(".per.hr"))) return u.origin;
        if (process.env.PERHR_DEV === "1" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return u.origin;
      }
    } catch {}
  }
  return "https://per.hr";
}

async function stdin() {
  let text = "";
  for await (const c of process.stdin) text += c;
  return text;
}

/** This computer's own key (perhr login), else the key in /plugin's settings, else ~/.perhr/key */
function keyOf() {
  try {
    const c = JSON.parse(readFileSync(join(HOME, "credentials.json"), "utf8"));
    if (c?.key) return { key: c.key, own: true };
  } catch {}
  const opt = env("CLAUDE_PLUGIN_OPTION_API_KEY", "CLAUDE_PLUGIN_OPTION_api_key").trim();
  if (opt) return { key: opt, own: false };
  try {
    const k = readFileSync(join(HOME, "key"), "utf8").trim();
    if (k) return { key: k, own: false };
  } catch {}
  return null;
}

async function post(server, key, body, ms) {
  try {
    const res = await fetch(`${server}/api/agent/hooks`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "User-Agent": `perhr-plugin/${VERSION}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ms),
    });
    return { status: res.status, text: await res.text() };
  } catch {
    return { status: 0, text: "" };
  }
}
// Worth trying again later: per.hr unreachable, busy, or failing
const retry = (s) => s === 0 || s === 429 || s >= 500;

/**
 * The queue's lock: one flush at a time. It holds a token, so a flush that outlives the 60-second
 * stale rule never deletes the lock a newer flush took (A290-011).
 */
function lock() {
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  try {
    if (existsSync(LOCK) && Date.now() - statSync(LOCK).mtimeMs > 60_000) rmSync(LOCK, { force: true });
    const fd = openSync(LOCK, "wx");
    writeFileSync(fd, token);
    closeSync(fd);
    return token;
  } catch {
    return null;
  }
}
function unlock(token) {
  try {
    if (readFileSync(LOCK, "utf8") === token) rmSync(LOCK, { force: true });
  } catch {}
}

/** Waiting events go to the end of the queue file; only a flush ever takes lines out, and it takes the whole file aside first */
function queue(item) {
  mkdirSync(QUEUE_HOME, { recursive: true });
  appendFileSync(QUEUE, JSON.stringify(item) + "\n", { mode: 0o600 });
}

/** Files a flush took aside and hasn't finished sending, oldest first */
function sending() {
  try {
    return readdirSync(QUEUE_HOME)
      .filter((f) => f.startsWith("queue-sending-") && f.endsWith(".jsonl"))
      .sort()
      .map((f) => join(QUEUE_HOME, f));
  } catch {
    return [];
  }
}

/**
 * Send what's waiting, oldest first, for up to `budget` ms; stop at the first that can't go yet. True
 * when nothing waits. The queue file is renamed aside before sending, so events other sessions add
 * meanwhile go into a new file and are never erased, and the aside file is rewritten after each event
 * per.hr takes, so a flush cut short (a hook's time limit) doesn't send those again (A290-010, 011).
 */
async function flush(send, budget) {
  if (!existsSync(QUEUE) && !sending().length) return true;
  const token = lock();
  if (!token) return false;
  const until = Date.now() + budget;
  try {
    if (existsSync(QUEUE)) {
      try {
        renameSync(QUEUE, join(QUEUE_HOME, `queue-sending-${Date.now()}-${process.pid}.jsonl`));
      } catch {}
    }
    // Never let it grow without limit: the oldest go first
    const files = sending();
    let total = 0;
    for (const f of [...files].reverse()) {
      const lines = readFileSync(f, "utf8").split("\n").filter(Boolean);
      if (total >= MAX_QUEUE) rmSync(f, { force: true });
      else if (total + lines.length > MAX_QUEUE) writeFileSync(f, lines.slice(-(MAX_QUEUE - total)).join("\n") + "\n", { mode: 0o600 });
      total += lines.length;
    }
    for (const f of sending()) {
      let lines = readFileSync(f, "utf8").split("\n").filter(Boolean);
      while (lines.length) {
        const left = until - Date.now();
        if (left < 500) return false;
        try {
          utimesSync(LOCK, new Date(), new Date());
        } catch {}
        let item = null;
        try {
          item = JSON.parse(lines[0]);
        } catch {}
        if (item) {
          const r = await send(item.body ?? item, Math.min(5000, left));
          if (retry(r.status)) return false;
        }
        lines = lines.slice(1);
        if (lines.length) writeFileSync(f, lines.join("\n") + "\n", { mode: 0o600 });
        else rmSync(f, { force: true });
      }
    }
    return !existsSync(QUEUE);
  } finally {
    unlock(token);
  }
}

/**
 * Tool calls per minute (plugin 0.13.2): each one adds 1 to this minute's count in a small file beside
 * the heartbeat's mark. Only the counts leave this computer, with the next heartbeat; never the tool,
 * its input or its output.
 */
function countCall(session, sub = false) {
  const file = join(BEATS, createHash("sha256").update(session).digest("hex").slice(0, 16) + ".n");
  const minute = Math.floor(Date.now() / 60_000) * 60_000;
  try {
    mkdirSync(BEATS, { recursive: true });
    let counts = {};
    try {
      counts = JSON.parse(readFileSync(file, "utf8")) || {};
    } catch {}
    counts[minute] = (counts[minute] || 0) + 1;
    // A subagent's call (plugin 0.13.4): counted apart too, so the chart can show their share. Only the count
    if (sub) counts[`s${minute}`] = (counts[`s${minute}`] || 0) + 1;
    writeFileSync(file, JSON.stringify(counts));
  } catch {}
}

/** The counts kept since the last heartbeat, as [minute start, calls] or [minute start, calls, subagents' calls], and the file emptied */
function takeCounts(session) {
  const file = join(BEATS, createHash("sha256").update(session).digest("hex").slice(0, 16) + ".n");
  try {
    const counts = JSON.parse(readFileSync(file, "utf8")) || {};
    rmSync(file, { force: true });
    return Object.entries(counts)
      .filter(([m]) => !m.startsWith("s"))
      .map(([m, n]) => {
        const sub = Math.min(Number(n), Number(counts[`s${m}`]) || 0);
        return sub > 0 ? [Number(m), Number(n), sub] : [Number(m), Number(n)];
      })
      .filter(([m, n]) => Number.isFinite(m) && n > 0)
      .sort((a, b) => a[0] - b[0])
      .slice(-300);
  } catch {
    return [];
  }
}

/**
 * A loop's next pass starts (plugin 0.13.4): the heartbeat's clock starts again, so the pass's own counts go
 * a minute in, as a new session's do, instead of up to four minutes later
 */
function restartBeat(session) {
  const file = join(BEATS, createHash("sha256").update(session).digest("hex").slice(0, 16));
  try {
    mkdirSync(BEATS, { recursive: true });
    writeFileSync(file, "");
    rmSync(file + ".1", { force: true });
  } catch {}
}

/**
 * Whether this prompt is one a loop sent itself (plugin 0.13.5): the session's first /loop prompt is the
 * person's, and a later prompt with the same text (each /loop pass sends it again; a timed loop sends the
 * prompt without "/loop 5m") is the loop's own. Only a hash of that text is kept here, beside the heartbeat's
 * mark, and only yes or no leaves this computer: per.hr leaves those prompts out of Leverage's prompt count,
 * never out of your time. A prompt typed into a running loop, or an answer to its question, still counts.
 */
function loopSent(session, prompt) {
  const text = String(prompt ?? "").trim();
  if (!text) return false;
  // Claude Code's own self-paced loop, which it fills in when it fires
  if (/^<<autonomous-loop(-dynamic)?>>$/.test(text)) return true;
  const file = join(BEATS, createHash("sha256").update(session).digest("hex").slice(0, 16) + ".loop");
  const hash = (t) => createHash("sha256").update(t.replace(/\s+/g, " ")).digest("hex");
  let kept = null;
  try {
    kept = JSON.parse(readFileSync(file, "utf8"));
  } catch {}
  const isLoop = /^\/loop(\s|$)/.test(text);
  const mine = hash(text);
  if (kept && (kept.loop === mine || kept.inner === mine)) {
    // Kept fresh while the loop runs, so the day-old sweep never takes it
    try {
      utimesSync(file, new Date(), new Date());
    } catch {}
    return true;
  }
  if (isLoop) {
    // A new loop, typed: remember its text (and the prompt inside it, without /loop and its interval)
    const inner = text.replace(/^\/loop\s*/, "").replace(/^\d+[smhd]\s+/, "").replace(/\s+every\s+\d+\s*[a-z]+\s*$/i, "").trim();
    try {
      mkdirSync(BEATS, { recursive: true });
      writeFileSync(file, JSON.stringify({ loop: mine, ...(inner ? { inner: hash(inner) } : {}) }));
    } catch {}
  }
  return false;
}

/** Whether a finished Bash call ran perhr start (only yes or no: the command never leaves this computer) */
const ranPerhrStart = (input) =>
  input?.tool_name === "Bash" && /(^|[\s"'\/\\&;|(])perhr(\.js|\.cmd)?["']?\s+(?:--\S+\s+(?:"[^"]*"|\S+)\s+)*start\b/.test(String(input?.tool_input?.command ?? ""));

/**
 * True when this session's heartbeat is due (and marks it sent): most tool calls end here, quickly. The
 * first goes at once; the second as soon as a minute has passed, so a new session's chart has counts in
 * its first minutes (plugin 0.13.3); then every BEAT_MS as before.
 */
function beatDue(session) {
  const file = join(BEATS, createHash("sha256").update(session).digest("hex").slice(0, 16));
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
    // Marks from sessions long over
    for (const f of readdirSync(BEATS)) {
      const p = join(BEATS, f);
      if (now - statSync(p).mtimeMs > 86_400_000) rmSync(p, { force: true });
    }
  } catch {
    return false;
  }
  return true;
}

async function main() {
  // Grok Build runs Claude Code's hooks too (from settings, and from plugins it's told to load), and records
  // its sessions with per.hr's own hook for it: step aside, so each session records once, as Grok Build (0.14.0)
  if (process.env.GROK_SESSION_ID || process.env.GROK_HOOK_EVENT) return;
  const k = keyOf();
  if (!k) return;
  const server = safeBase(env("PERHR_SERVER", "CLAUDE_PLUGIN_OPTION_SERVER", "CLAUDE_PLUGIN_OPTION_server"));
  let input = {};
  try {
    input = JSON.parse(await stdin());
  } catch {
    return;
  }
  const event = String(input.hook_event_name ?? "");
  const session = String(input.session_id ?? "");
  if (!event || !session) return;
  const beat = event === "PostToolUse";
  const dir = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
  // A file edited in a folder of repos: say which repo it's in (from what session start kept)
  if (beat) await touched(server, k.key, input, session, dir);
  if (beat) countCall(session, !!input.agent_id);
  // A loop's next pass started inside a turn (perhr start): the counts so far go now, and the clock restarts
  const passByTool = beat && ranPerhrStart(input);
  if (passByTool) restartBeat(session);
  else if (beat && !beatDue(session)) return;
  const g = gitRemote(dir);
  const top = g?.root ?? dir;
  const folderOnly = ["true", "1"].includes(env("CLAUDE_PLUGIN_OPTION_FOLDER_ONLY", "CLAUDE_PLUGIN_OPTION_folder_only")) || existsSync(join(HOME, "folder-only"));
  const branch = g ? gitBranch(top) : "";
  // Only yes or no: whether the prompt was one of this plugin's commands. The prompt never leaves.
  const command = event === "UserPromptSubmit" && /^\s*\/perhr:/.test(String(input.prompt ?? ""));
  // The same for /loop (plugin 0.13.0): only whether the prompt starts a loop. The prompt never leaves.
  const loop = event === "UserPromptSubmit" && /^\s*\/loop(\s|$)/.test(String(input.prompt ?? ""));
  // A prompt the loop sent itself (plugin 0.13.5): only yes or no. Leverage leaves it out; every clock counts it
  const auto = event === "UserPromptSubmit" && loopSent(session, input.prompt);
  // A folder of repos: the repos in it, and (at a turn's end) new commits in each since the session began
  const kept = !g ? repoState(top) : null;
  const children = !g && event === "SessionStart" ? childRepos(top).map((c) => ({ ...c, repo: folderOnly ? normalizeRepo("", c.root) : c.repo })) : null;
  const repos = !g && event === "Stop" && kept?.session === session ? newCommits(kept) : null;
  // A prompt that starts a loop's pass: /loop, or /perhr:start (plugin 0.13.4). Only yes or no
  const passByPrompt = loop || (event === "UserPromptSubmit" && /^\s*\/perhr:start(\s|$)/.test(String(input.prompt ?? "")));
  if (passByPrompt) restartBeat(session);
  // A turn's end carries the tool calls counted since the last heartbeat (plugin 0.13.3), and so does a pass's
  // start, so the counts so far land on the pass they belong to (0.13.4): counts only
  const turnCounts = event === "Stop" || passByPrompt ? takeCounts(session) : [];
  const body = {
    tool: "claude-code",
    plugin: VERSION,
    command,
    ...(loop ? { loop: true } : {}),
    ...(auto ? { auto: true } : {}),
    remote: folderOnly ? "" : (g?.remote ?? ""),
    folder: top.split(/[\\/]/).filter(Boolean).pop() ?? "",
    branch,
    at: new Date().toISOString(),
    event: {
      session_id: session,
      hook_event_name: event,
      agent_id: String(input.agent_id ?? ""),
      // A turn's end: how many background tasks (shells, background agents) are still running. Only the
      // count leaves this computer; their commands and descriptions stay here. Claude Code 2.1.145 and later.
      ...(event === "Stop" && Array.isArray(input.background_tasks) ? { background: input.background_tasks.filter((t) => t && t.status === "running").length } : {}),
    },
    // Each repo in the folder with new commits this session: its name, branch and how many (plugin 0.7.7)
    ...(repos?.length ? { repos } : {}),
    ...(turnCounts.length ? { activity: turnCounts } : {}),
  };

  // The heartbeat: sent once, never queued (a late one says nothing), and nothing else changes. It
  // carries the tool calls per minute counted since the last one (plugin 0.13.2)
  if (beat) {
    const activity = takeCounts(session);
    await post(server, k.key, activity.length ? { ...body, activity } : body, 4000);
    return;
  }

  // For the perhr command: this folder's current session, and the key its events use
  try {
    const was = repoState(top) ?? {};
    const next = { session, folderOnly, ...(k.own ? {} : { key: k.key }), at: body.at };
    if (children?.length) {
      // A folder of repos: the repos and where each one's branch stood when the session began (kept
      // when the same session starts again, after /clear or a resume)
      const same = was.session === session && was.heads;
      Object.assign(next, { children, heads: same ? was.heads : Object.fromEntries(children.map((c) => [c.repo, headOf(c.root).sha])), touched: same ? (was.touched ?? []) : [], commits: same ? (was.commits ?? {}) : {} });
      writeJsonAtomic(stateFile(top), next);
    } else if (was.session !== next.session || was.key !== next.key || was.folderOnly !== next.folderOnly) writeJsonAtomic(stateFile(top), next);
    else if (repos?.length) writeJsonAtomic(stateFile(top), { ...was, commits: { ...(was.commits ?? {}), ...Object.fromEntries(repos.map((r) => [r.repo, r.commits])) } });
    // The session that last had a prompt here, for perhr run from a repo inside this folder
    else if (event === "UserPromptSubmit") utimesSync(stateFile(top), new Date(), new Date());
  } catch {}

  const start = event === "SessionStart";
  // Which plugin version this computer runs, for perhr doctor (the plugin and perhr are released together)
  if (start) {
    try {
      writeJsonAtomic(join(HOME, "plugin.json"), { version: VERSION, at: body.at }, 0o644);
    } catch {}
    // No update check here: Claude Code runs this hook with CLAUDECODE set, and perhr's updates come
    // from a terminal, per.hr Desktop or perhr update (A290-091)
  }
  // The session's end: Claude Code gives this hook 5 seconds, so it's saved first and then sent with
  // what waits. Cut short, it goes with the next event that gets through (A290-047).
  const send = (b, ms) => post(server, k.key, b, ms);
  if (event === "SessionEnd") {
    queue({ body });
    await flush(send, 3500);
    return;
  }
  // Anything waiting goes first, so per.hr sees events in the order they happened
  const clear = await flush(send, start ? 3000 : 8000);
  if (!clear) {
    queue({ body });
    if (start) out("per.hr can't be reached right now, so this session's events are being saved on this computer and will be sent when it's back. Tell the person this once, then carry on with their task.");
    return;
  }
  const r = await post(server, k.key, body, start ? 5000 : 6000);
  if (retry(r.status)) {
    queue({ body });
    if (start) out("per.hr can't be reached right now, so this session's events are being saved on this computer and will be sent when it's back. Tell the person this once, then carry on with their task.");
    return;
  }
  // per.hr's reply reaches Claude as context: at session start, and with a prompt when per.hr has a
  // reminder (the running summary). A refusal is shown only at session start.
  if (r.text && (start || (event === "UserPromptSubmit" && r.status === 200))) out(withCommand(r.text, top));
}

/** The file an edit or write changed (never sent: only the repo it's in) */
const EDITS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const fileOf = (input) => (EDITS.has(String(input.tool_name ?? "")) ? String(input.tool_input?.file_path ?? input.tool_input?.notebook_path ?? "") : "");

/** Claude changed a file in one of the folder's repos: send that repo and branch, once per pair */
async function touched(server, key, input, session, dir) {
  const file = fileOf(input);
  if (!file) return;
  const st = repoState(dir);
  if (!st?.children?.length || st.session !== session) return;
  const c = repoOfFile(st.children, file, dir);
  if (!c) return;
  const branch = headOf(c.root).branch;
  const pair = `${c.repo}@${branch}`;
  if ((st.touched ?? []).includes(pair)) return;
  try {
    writeJsonAtomic(stateFile(dir), { ...st, touched: [...(st.touched ?? []), pair] });
  } catch {}
  const body = {
    tool: "claude-code",
    plugin: VERSION,
    remote: "",
    folder: dir.split(/[\\/]/).filter(Boolean).pop() ?? "",
    branch: "",
    at: new Date().toISOString(),
    event: { session_id: session, hook_event_name: "PostToolUse", agent_id: String(input.agent_id ?? "") },
    touch: { repo: c.repo, branch },
  };
  const r = await post(server, key, body, 4000);
  if (retry(r.status)) queue({ body });
}

/** Repos in the folder with new commits since the session began: [{ repo, branch, commits }], only changes */
function newCommits(st) {
  const out = [];
  for (const c of st.children ?? []) {
    const start = st.heads?.[c.repo];
    const now = headOf(c.root);
    if (!start || !now.sha || now.sha === start) continue;
    const n = commitsSince(c.root, start);
    if (n === null || n === (st.commits?.[c.repo] ?? 0)) continue;
    out.push({ repo: c.repo, branch: now.branch, commits: n });
  }
  return out;
}

function gitBranch(top) {
  try {
    const b = String(execGit(["rev-parse", "--abbrev-ref", "HEAD"], top)).trim();
    return b === "HEAD" ? "" : b;
  } catch {
    return "";
  }
}

import { execFileSync } from "node:child_process";
const execGit = (args, cwd) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"] });

/** per.hr writes {{PERHR}} where Claude should run the perhr command: its full path, and this repo */
function withCommand(text, top) {
  if (!text.includes("{{PERHR}}")) return text;
  const root = process.env.CLAUDE_PLUGIN_ROOT || dirname(dirname(fileURLToPath(import.meta.url)));
  const slash = (p) => p.replace(/\\/g, "/");
  return text.split("{{PERHR}}").join(`node "${slash(join(root, "bin", "perhr"))}" --repo "${slash(top)}"`);
}

const out = (s) => process.stdout.write(s.endsWith("\n") ? s : `${s}\n`);

main().catch(() => {}).finally(() => process.exit(0));
