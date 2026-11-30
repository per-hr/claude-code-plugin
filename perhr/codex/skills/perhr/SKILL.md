---
name: perhr
description: How per.hr records this Codex session for billing, and the perhr command. Use when the person mentions per.hr, a Plan item reference (like PAY-214), billing, invoices, clients, their time, or asks what to work on next.
---

# per.hr

per.hr records this Codex session for the person's time tracking and invoicing: their own attended time, agent time, tokens by model and what shipped. Only repos they linked in per.hr are recorded. Prompts, code and your replies are never sent.

- Work belongs to a **Plan item** with a reference such as `PAY-214`. A branch named with the reference (`feat/pay-214-reset`) attaches the session automatically. Otherwise run `npx perhr start <ref>` (a range `PAY-214:216` or a list `PAY-214+PAY-220` works too).
- `npx perhr status` shows this session's items, time and tokens, and anything waiting on the person.
- When the work on an item is finished, show the person a summary for the client, then run `npx perhr end "<the summary>"`. Write it as the result in plain words, with no file names, code or internal details, and never a mention of Codex, AI, agents or the tools used (the client sees it on their invoice).
- `perhr` reaches per.hr over the network. When the sandbox blocks it, ask the person to approve running that one command outside the sandbox, then run it again. If they decline, tell them the command to run in their own terminal.
- `perhr` also lists clients, projects, repos, time, Plan items, Review and invoices (`npx perhr help`). Reads run freely. Ask the person before any change. Sending an invoice is approved on per.hr in the browser.
- Print money and hours exactly as `perhr` prints them. Never restate or recompute them.
- Never ask for, type or pass an hourly rate: rates are typed by the person in a terminal.
- Never claim time or mark work billable on the person's behalf: per.hr holds every session for them to confirm in Review.
- If the session start says this computer isn't signed in, this repo isn't linked, or per.hr can't be reached, tell the person once and carry on with their task.
