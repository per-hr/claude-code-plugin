import { createHash } from "node:crypto";
import { join } from "node:path";
import { currentTop, reportCall } from "./api.js";
import { DIR, loadKey, writeJsonAtomic } from "./config.js";
import { readFileSync } from "node:fs";
import { gitRemote } from "./git.js";
import { bold, dim, out, table, UsageError } from "./ui.js";

// perhr agent: any agent per.hr has no hooks for (a bot in a browser or an app, a script, another platform)
// reports its own work. start opens a live task in per.hr and prints its id; note reports progress; end sends
// it to Review with a summary; status lists the open ones. Several tasks can run at once. Without --id, note
// and end use the newest task this computer started with this key (kept in ~/.perhr/agent-tasks.json).

export const TASKS = join(DIR, "agent-tasks.json");
const MAX_KEPT = 50;

/** Which key started a task, without keeping the key itself */
const keyTag = () => {
  const k = loadKey(currentTop());
  return k ? createHash("sha256").update(k.key).digest("hex").slice(0, 16) : "none";
};

const readTasks = () => {
  try {
    const v = JSON.parse(readFileSync(TASKS, "utf8"));
    return Array.isArray(v?.tasks) ? v.tasks : [];
  } catch {
    return [];
  }
};
const saveTasks = (tasks) => writeJsonAtomic(TASKS, { tasks: tasks.slice(-MAX_KEPT) });

/** The task to note or end: --id, else the newest one started here with this key and not ended */
export function taskId(f) {
  if (typeof f.id === "string" && f.id.trim()) return f.id.trim();
  const tag = keyTag();
  const open = readTasks().filter((t) => t.key === tag && !t.endedAt);
  if (!open.length) throw new UsageError("No open task started on this computer. Add --id <task> (perhr agent status lists them), or start one with perhr agent start --title \"…\".");
  return open[open.length - 1].id;
}

/** Where it runs: a repo's remote and folder, so per.hr records it where that repo is connected */
const here = () => {
  const g = gitRemote();
  return g ? { remote: g.remote ?? "", folder: g.root.split(/[\\/]/).pop() } : {};
};

const text = (p, f, name) => (typeof f[name] === "string" ? f[name] : p.join(" ")).trim();

export async function agent(p, f) {
  const [sub, ...rest] = p;
  switch (sub) {
    case "start": {
      const title = text(rest, f, "title");
      if (!title) throw new UsageError('perhr agent start --title "what this task is" [--project <name>] [--ref AUD-123] [--agent "<name>"]');
      const r = await reportCall({
        action: "start",
        title,
        ...(typeof f.project === "string" ? { project: f.project } : {}),
        ...(typeof f.ref === "string" ? { ref: f.ref } : {}),
        ...(typeof f.agent === "string" ? { agent: f.agent } : {}),
        ...here(),
      });
      saveTasks([...readTasks(), { id: r.id, key: keyTag(), title, startedAt: new Date().toISOString() }]);
      if (!f.json) {
        out(r.text);
        out(`${dim("Task:")} ${r.id}`);
      }
      return { id: r.id, reply: r.text };
    }
    case "note": {
      const note = text(rest, f, "text");
      if (!note) throw new UsageError('perhr agent note "what is done so far" [--id <task>]');
      const id = taskId(f);
      const r = await reportCall({ action: "note", id, text: note, ...here() });
      if (!f.json) out(r.text);
      return { id, reply: r.text };
    }
    case "end": {
      const summary = text(rest, f, "summary");
      const id = taskId(f);
      const ended = () => saveTasks(readTasks().map((t) => (t.id === id ? { ...t, endedAt: new Date().toISOString() } : t)));
      let r;
      try {
        r = await reportCall({ action: "end", id, ...(summary ? { summary } : {}), ...here() });
      } catch (e) {
        // per.hr already ended it (End Now, or a day open) or doesn't know it: no longer this computer's open task
        if (e.status === 404 || e.status === 409) ended();
        throw e;
      }
      ended();
      if (!f.json) out(r.text);
      return { id, reply: r.text };
    }
    case "status": {
      const r = await reportCall({ action: "status", ...here() });
      if (!f.json) {
        if (!r.tasks.length) out("No open tasks.");
        else {
          out(bold("Open tasks"));
          table(
            ["Task", "Title", "Agent", "Project", "State", "Since"],
            r.tasks.map((t) => [t.id, t.ref ? `${t.ref} · ${t.title ?? ""}` : (t.title ?? ""), t.agent ?? "", t.project ?? "", t.status === "quiet" ? "Quiet" : t.status === "paused" ? "Paused" : "Working", new Date(t.startedAt).toLocaleString()]),
          );
        }
      }
      return { tasks: r.tasks };
    }
    default:
      throw new UsageError("perhr agent start | note | end | status. See perhr help.");
  }
}
