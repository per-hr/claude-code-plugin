import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DIR, writeTextAtomic } from "./config.js";
import { EVENTS, GROK_HOME, HEARD, HOOK_VERSION } from "./grok-hook.js";

export { EVENTS };

// Grok Build (xAI's coding agent) on this computer: per.hr's hook copied to ~/.perhr/grok, a file of
// per.hr's own in Grok Build's personal hooks folder (~/.grok/hooks/perhr.json) pointing at it, and the
// per.hr commands (/perhr-start, /perhr-end, …) and skill in ~/.grok/commands and ~/.grok/skills. Personal
// hooks need no trust step in Grok Build. Only files per.hr wrote are ever changed or removed.

export const HOOKS = join(GROK_HOME, "hooks", "perhr.json");
const HOOK_DIR = join(DIR, "grok");
export const ENTRY = join(HOOK_DIR, "hook.mjs");
/** The command Grok Build runs. It never changes between versions. */
export const COMMAND = `node "${ENTRY.replace(/\\/g, "/")}"`;
const LIB = ["grok-hook.js", "codex-hook.js", "config.js", "git.js"];
const here = dirname(fileURLToPath(import.meta.url));
const COMMANDS_DIR = join(GROK_HOME, "commands");
const SKILL = join(GROK_HOME, "skills", "perhr", "SKILL.md");
/** Grok Build allows a session-start hook 5 seconds unless asked; per.hr asks for 10 so per.hr's reply arrives */
const TIMEOUT = { SessionStart: 10, UserPromptSubmit: 15 };
const MARK = "<!-- per.hr: written by perhr setup --step grok -->";

const NOT_FOUND = "If the shell says `perhr` isn't found, install it with `npm install -g perhr` (or run the same command with `npx perhr …`).";

/** per.hr's commands for Grok Build: the same as the Claude Code plugin's, named /perhr-<name> */
export const COMMANDS = {
  start: {
    description: "Work on per.hr Plan items in this session (PAY-214, a range PAY-214:216, or a list PAY-214+PAY-220)",
    body: `If this session has already done work, first save its summary so the work so far reaches Review with one: run \`perhr note "<one to three plain sentences on the result so far>"\` in the shell. Describe only the work and its result; never mention Grok, AI or the tools used. Skip this when nothing has been done yet.

If per.hr's reply begins by asking for a note on the item just finished (\`perhr note --ref <reference> "…"\`), run that first, then carry on. Its reply ends with the note to write when the new item is done: remember it.

Then run \`perhr start "<first line>"\` in the shell, where the first line is the first line of what I typed after /perhr-start (below): the reference (a range or list) and any of --reopen, --title, --estimate, --priority and --notes. Tell me its reply in one line. If no reference was given, ask me which Plan item.

When more text follows on later lines, it's a prompt for the work on this item: pass only the first line to \`perhr start\`. If per.hr started the item, carry out that prompt as my request, from its first step. If per.hr refused, tell me why and stop.

${NOT_FOUND}

What I typed after /perhr-start:

$ARGUMENTS`,
  },
  end: {
    description: "End this session in per.hr: the work is finished. Sends it to Review with a summary for the client",
    body: `Write a summary of what this session accomplished, for the client who pays for the work: one to three plain sentences about the result (what now works or changed), with no file names, code, internal details or secrets. Describe the work itself: never mention Grok, AI, agents or the tools used, since the client sees this on their invoice. If I added notes after the command, use them: $ARGUMENTS

Show me the summary, then run \`perhr end "<the summary>"\` in the shell and tell me its reply in one line.

In a loop, if an earlier item in this session reached Review without its own summary, write it too: \`perhr note --ref <its reference> "<one to three sentences on that item>"\` (it works only while that item is still in Review).

${NOT_FOUND}`,
  },
  pause: { description: "Pause per.hr recording for this session", body: `Run \`perhr pause\` in the shell and show me its reply.\n\n${NOT_FOUND}` },
  resume: { description: "Resume per.hr recording for this session", body: `Run \`perhr resume\` in the shell and show me its reply.\n\n${NOT_FOUND}` },
  status: { description: "This session's Plan items, time and cost in per.hr, and anything waiting", body: `Run \`perhr status\` in the shell and show me its reply as it is. Don't restate money figures in your own words.\n\n${NOT_FOUND}` },
  review: {
    description: "What's waiting in per.hr's Review, to confirm, dismiss or fix",
    body: `Run \`perhr review\` in the shell and show me its reply as it is. If I ask to confirm or dismiss a session, ask me first, then run \`perhr review confirm <id>\` or \`perhr review dismiss <id>\`. Don't restate hours or money in your own words.\n\n${NOT_FOUND}`,
  },
};

export const SKILL_TEXT = `---
name: perhr
description: How per.hr records this Grok Build session for billing, and the perhr command. Use when the person mentions per.hr, a Plan item reference (like PAY-214), billing, invoices, clients, their time, or asks what to work on next.
---
${MARK}

# per.hr

per.hr records this Grok Build session for the person's time tracking and invoicing: their own attended time, agent time, tokens by model and what shipped. Only repos they linked in per.hr are recorded. Prompts, code and your replies are never sent.

- Work belongs to a **Plan item** with a reference such as \`PAY-214\`. A branch named with the reference (\`feat/pay-214-reset\`) attaches the session automatically. Otherwise run \`/perhr-start PAY-214\` (or \`perhr start PAY-214\` in the shell; a range \`PAY-214:216\` or a list \`PAY-214+PAY-220\` works too).
- Keep the session's summary current: when you finish a piece of work, run \`perhr note "<one to three plain sentences on the result so far>"\`. Each note replaces the last.
- \`perhr status\` shows this session's items, time and tokens, and anything waiting on the person.
- When the work on an item is finished, show the person a summary for the client, then run \`perhr end "<the summary>"\` (or \`/perhr-end\`). Write it as the result in plain words, with no file names, code or internal details, and never a mention of Grok, AI, agents or the tools used (the client sees it on their invoice).
- \`perhr\` also lists clients, projects, repos, time, Plan items, Review and invoices (\`perhr help\`). Reads run freely. Ask the person before any change. Sending an invoice is approved on per.hr in the browser.
- Print money and hours exactly as \`perhr\` prints them. Never restate or recompute them.
- Never ask for, type or pass an hourly rate: rates are typed by the person in a terminal.
- Never claim time or mark work billable on the person's behalf: per.hr holds every session for them to confirm in Review.
- If per.hr says this computer isn't signed in, this repo isn't linked, or per.hr can't be reached, tell the person once and carry on with their task.
`;

const commandFile = (name) => join(COMMANDS_DIR, `perhr-${name}.md`);
const commandText = (c) => `---\ndescription: ${c.description}\n---\n${MARK}\n\n${c.body}\n`;
const ours = (file) => {
  try {
    return readFileSync(file, "utf8").includes(MARK);
  } catch {
    return false;
  }
};

const readHooks = () => {
  try {
    return JSON.parse(readFileSync(HOOKS, "utf8"));
  } catch {
    return null;
  }
};

/** The hooks file per.hr writes: per.hr's hook for each event it uses */
export function hooksFile() {
  const hooks = {};
  for (const e of EVENTS) hooks[e] = [{ hooks: [{ type: "command", command: COMMAND, ...(TIMEOUT[e] ? { timeout: TIMEOUT[e] } : {}) }] }];
  return { hooks };
}

/** Whether Grok Build is installed here, whether per.hr's hooks and commands are in place, and whether Grok Build has run them */
export function grokHere() {
  const file = readHooks();
  const events = EVENTS.filter((e) => (file?.hooks?.[e] ?? []).some((g) => (g?.hooks ?? []).some((h) => h?.command === COMMAND)));
  let heard = null;
  try {
    heard = JSON.parse(readFileSync(HEARD, "utf8"));
  } catch {}
  const commands = Object.keys(COMMANDS).every((c) => ours(commandFile(c)));
  return { grok: existsSync(GROK_HOME), installed: events.length === EVENTS.length, partly: events.length > 0 && events.length < EVENTS.length, commands, files: existsSync(ENTRY), heard };
}

/** Copy the hook (and the files it uses) to ~/.perhr/grok. Run again to update it; the command stays the same. */
export function installHook() {
  mkdirSync(join(HOOK_DIR, "lib"), { recursive: true });
  for (const f of LIB) copyFileSync(join(here, f), join(HOOK_DIR, "lib", f));
  writeFileSync(join(HOOK_DIR, "package.json"), JSON.stringify({ type: "module", private: true, version: HOOK_VERSION }) + "\n");
  writeFileSync(ENTRY, `// per.hr's hook for Grok Build, copied here by perhr setup --step grok (perhr ${HOOK_VERSION}).\nimport { run } from "./lib/grok-hook.js";\nrun();\n`);
}

/** Write ~/.grok/hooks/perhr.json and per.hr's commands and skill. Files of the same name someone else wrote are left alone. */
export function addHooks() {
  if (existsSync(HOOKS) && readHooks() === null) throw new Error(`${HOOKS} isn't valid JSON, so setup left it alone. Move it aside, then run this step again.`);
  mkdirSync(dirname(HOOKS), { recursive: true });
  writeTextAtomic(HOOKS, JSON.stringify(hooksFile(), null, 2) + "\n", 0o644);
  return addCommands();
}

/** per.hr's commands and skill; returns the names of any left alone because someone else's file has that name */
export function addCommands() {
  const skipped = [];
  mkdirSync(COMMANDS_DIR, { recursive: true });
  for (const [name, c] of Object.entries(COMMANDS)) {
    const f = commandFile(name);
    if (existsSync(f) && !ours(f)) skipped.push(`/perhr-${name}`);
    else writeTextAtomic(f, commandText(c), 0o644);
  }
  if (existsSync(SKILL) && !ours(SKILL)) skipped.push("the perhr skill");
  else {
    mkdirSync(dirname(SKILL), { recursive: true });
    writeTextAtomic(SKILL, SKILL_TEXT, 0o644);
  }
  return skipped;
}

/** Take out per.hr's hooks file, commands, skill and the copied hook. Returns how many hooks were removed. */
export function removeHooks() {
  const file = readHooks();
  let removed = 0;
  if (file?.hooks && typeof file.hooks === "object") {
    for (const groups of Object.values(file.hooks)) for (const g of Array.isArray(groups) ? groups : []) removed += (g?.hooks ?? []).filter((h) => h?.command === COMMAND).length;
  }
  // The file is per.hr's own; anything else in it means someone added to it, so only per.hr's entries go
  if (removed) {
    const rest = {};
    for (const [e, groups] of Object.entries(file.hooks)) {
      const kept = (Array.isArray(groups) ? groups : []).map((g) => ({ ...g, hooks: (g?.hooks ?? []).filter((h) => h?.command !== COMMAND) })).filter((g) => g.hooks.length);
      if (kept.length) rest[e] = kept;
    }
    if (Object.keys(rest).length) writeTextAtomic(HOOKS, JSON.stringify({ ...file, hooks: rest }, null, 2) + "\n", 0o644);
    else rmSync(HOOKS, { force: true });
  }
  for (const name of Object.keys(COMMANDS)) if (ours(commandFile(name))) rmSync(commandFile(name), { force: true });
  if (ours(SKILL)) rmSync(dirname(SKILL), { recursive: true, force: true });
  rmSync(HOOK_DIR, { recursive: true, force: true });
  return removed;
}
