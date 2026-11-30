// per.hr's Codex hook, installed as a Codex plugin. This file stays the same from version to version,
// so Codex's trust in it carries over when the plugin updates. It hands each event to codex-hook.js:
// the copy perhr keeps current in ~/.perhr/codex when there is one, else the copy in this plugin.
// Nothing here reads prompts, code or Codex's replies.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const perhr = process.env.PERHR_HOME || join(homedir(), ".perhr");
const codex = process.env.CODEX_HOME || join(homedir(), ".codex");
const entry = join(perhr, "codex", "hook.mjs");

// perhr setup --step codex also put per.hr's hooks in Codex's own hooks.json: those record this
// session, so this one steps aside and no event is sent twice.
try {
  if (readFileSync(join(codex, "hooks.json"), "utf8").includes(entry.replace(/\\/g, "/"))) process.exit(0);
} catch {}

const signedIn = () => {
  if (process.env.PERHR_KEY?.trim()) return true;
  try {
    return !!JSON.parse(readFileSync(join(perhr, "credentials.json"), "utf8"))?.key;
  } catch {
    return false;
  }
};

if (!signedIn()) {
  // Not signed in on this computer yet: say so once, when a session starts, and record nothing
  let t = "";
  for await (const c of process.stdin) t += c;
  let name = "";
  try {
    name = JSON.parse(t)?.hook_event_name ?? "";
  } catch {}
  if (name === "SessionStart")
    process.stdout.write("per.hr's plugin is installed, but this computer isn't signed in to per.hr, so this session isn't being recorded. Tell the person once: run npx perhr setup in a terminal, then start a new Codex session. Then carry on with their task.\n");
  process.exit(0);
}

const kept = join(perhr, "codex", "lib", "codex-hook.js");
const bundled = join(dirname(fileURLToPath(import.meta.url)), "..", "cli", "lib", "codex-hook.js");
const { run } = await import(pathToFileURL(existsSync(kept) ? kept : bundled).href);
run();
