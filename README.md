# pi-provider-claude

A [pi](https://github.com/earendil-works/pi) extension that serves your own Claude subscription to pi as a model provider, `claude-subscription`, through the unmodified Claude Code binary.

- It runs one warm Claude Code process per conversation, kept across tool rounds and prompts, so the prompt cache keeps working. A new process for the conversation (pi started again, or the warm one went idle for 55 minutes) resumes Claude Code's own transcript of it, kept when the process before it ended, so it sends the same messages and reads the cache too (see [Where the cache is not read](#where-the-cache-is-not-read)); with no usable transcript it rebuilds the conversation from pi's messages as before. Tool results that arrive with a message pi adds (a note, a steering message) continue the same process. A reviewer or compaction call that resends the conversation, or another session with the same opening, never takes or closes it.
- pi runs every tool: Claude Code's own tools are off, and pi's tools reach Claude through an in-process MCP bridge. pi's approvals, extensions and subagents apply. Parallel tool calls, images both ways, thinking, abort and several conversations at once work.
- Two web tools, `claude_web_search` and `claude_web_fetch`, search the web and read pages with Claude Code's own `WebSearch` and `WebFetch`, on the same sign-in (see [Web tools](#web-tools)).
- A long conversation left idle on the plan is summarized shortly before its 1-hour prompt cache expires, asking for the summary as a continuation of the cached conversation, so the cache is read, not rewritten (see [Idle compaction](#idle-compaction)).
- It uses a pinned Claude Code release (2.1.348) from the npm registry, checked against a pinned hash. It downloads it only when you run `/claude-login` and say yes.
- You sign in through Claude Code's own login, in a folder of the extension's own, separate from your `~/.claude`.

Status: early (0.1.0). Linux x64 and arm64, where Claude Code's pinned binary is published.

## Install

Supported: pi 0.99.1 or later. Recommended: the newest pi it was tested with, 1.10.0. Checked to load and run a turn with a tool call on 0.99.1, 1.0.0, 1.0.4, 1.1.0, 1.2.0, 1.3.0, 1.4.0 and 1.5.2, and on the newest tested pi; CI checks the oldest supported (0.99.1), 1.5.2 (the version its types come from) and the newest tested pi on every change (`test/e2e/pi.test.ts`). The newest tested pi is kept current by a [canary that runs twice a day](#pi-updates).

From a local checkout or a git URL:

```sh
pi install ./pi-provider-claude
pi install git:github.com/NotMxx/pi-provider-claude
```

Then, in pi:

1. Run `/claude-login`. It asks before downloading Claude Code (about 153 MB, 300 MB on disk, on x64; 157 MB and 322 MB on arm64), then runs Claude Code's sign-in: open the URL it shows, and paste the code from the browser.
2. Pick a model of the `claude-subscription` provider, such as `claude-opus-5-5`.

Until you sign in, a turn on these models ends with an error that tells you to run `/claude-login`. Nothing downloads on its own.

When no model is set, pi takes the first one, `claude-opus-5-5`.

## Gentle Shell

Checked with Gentle Shell 4.7.0 on pi 1.5.2 and with its main branch (2026-11-11, pi 1.4.0): subagents, judges, reviewers, routing, compaction and fallback included. Gentle Shell 5.3.0 (pi 1.10.0) installs it and lists its models; its subagents, compaction and fallback were not checked again on that version.

- Install it as a package, so subagents load it too: `gentle-shell install git:github.com/NotMxx/pi-provider-claude`. An extension passed with `-e` is not passed to subagents.
- Run `/claude-login` once inside Gentle Shell. It keeps its data in `~/.gentle-shell/agent/pi-provider-claude`, separate from pi's.
- Subagents with no model route use Opus 5.5. Set a default model, or a subagent `default_model`, to use another.
- A reached plan limit says "usage limit", which Gentle Shell reads as quota and may answer with its fallback model. The 5-hour and weekly limits cover every model of the subscription, so point fallback chains at another provider; a per-model limit (such as the weekly Opus one) is worth a fallback within `claude-subscription` (the usage panel does not show it).
- A subagent has no UI, so it cannot answer the Extra Usage question. In `ask` mode a subagent turn billed to Extra Usage fails (Gentle Shell treats it as quota and may fall back), unless the parent has a UI or the mode is `allow`. Once a session declines, its later turns stop before reaching Claude Code, on any model, so a fallback is not billed again; allow-session or a new mode in `/claude-settings` clears it.

### Plan usage in the usage panel (`alt+u`)

The extension tells Gentle Shell how much of your plan is used, so the usage panel (`alt+u`) and the status bar show `claude-subscription` like they show other providers. It registers a usage source on pi's event bus, under `gentle-pi:usage-source/v1`, for the provider `claude-subscription`. Only a harness that listens to that event (Gentle Shell) shows it; any other harness never sees it and nothing else changes, as the extension loads the same everywhere and never fails when there is no event bus.

- **Where the numbers come from.** Only from what Claude Code already sends with your own turns and web tool calls (its `rate_limit_event`): nothing extra is requested from Anthropic, no key is read, and no process starts for it. Claude Code 2.1.348 reports each plan window with the fraction used and its reset time; the panel shows the two that cover every model of the subscription, as percentages: the 5-hour window (`5h`) and the weekly one (`week`), in one limit named `claude`. The newest report of each window wins, whether it came from a conversation turn or a web call.
- **Per-model weekly windows are not shown.** Claude Code also reports weekly windows for one model family (Opus, Sonnet) on some accounts. They are left out on purpose: Gentle Shell's fallback cooldown reads a spent limit it cannot tell is provider-wide as the whole provider being out (and a limit named `week Opus` matches no model id of this provider), so one spent Opus window would make every `claude-subscription` model look unavailable. A turn on a model whose own window is spent still ends with Claude Code's limit error, as before.
- **"Limit reached" is per window.** The `claude` limit is marked reached only while a 5-hour or weekly window Claude Code reported as rejected is still ahead of its reset; an allowed report of one window never clears the rejection of the other, and a rejection ends at its window's reset (with no reset reported, after the window's length). A rejected window that came with no percent shows 100%.
- **Nothing is invented.** A window Claude Code gave no utilization for, and did not reject, is not shown. Windows that have reset since they were read are left out of what the extension reports. Until the first response of the session the extension has nothing to report, so Gentle Shell's panel shows its own "fetch failed" state for `claude-subscription` (the extension's `pendingNote`, "usage arrives with the first response", is not what the panel shows then). Once Gentle Shell has a reading it keeps its last good one when a later fetch has nothing to report (for example after both windows reset), so the panel can still show an old window until a new response brings fresh numbers. The numbers are as of the last response, not live: use the plan's own page for the exact figure.
- **When it registers.** At load, at every session start (pi's event bus does not replay, so a Gentle Shell that loads after this extension gets it then), and after a turn that brought new usage, which makes Gentle Shell refresh the panel at once.

### Web tools for `gentle-ai-explore`

A subagent only gets the tools its agent file lists, and `gentle-ai-explore` lists `pi-web-access` tools instead of this extension's. So the extension adds ours with gentle-pi's per-agent tool overlay: it writes the drop-in `agent-overlays.d/pi-provider-claude.json` in gentle-pi's config home (`~/.gentle-shell/gentle-ai` for the standalone launcher, `<prefix>/config/gentle-ai` in a bundled Gentle Shell, `$GENTLE_PI_CONFIG_HOME` or `~/.pi/gentle-ai` otherwise), with exactly:

```json
{
  "gentle-ai-explore": {
    "add": ["claude_web_search", "claude_web_fetch"]
  }
}
```

- It only adds these two tools to `gentle-ai-explore`: no other agent, no other tool, and the agent's own tools stay (`add` is merged into its list, never written to the agent file).
- It is written when a session starts and when the Web tools setting turns on, only if the config home already exists (the extension never creates it, so without Gentle Shell nothing is written), and only when its content changes. Other files in `agent-overlays.d/`, `tools.json` and the agent files are never touched. A file system error is ignored.
- gentle-pi reads the overlay each time it discovers agents (every `run`, with no cache), so a subagent started after the file is written has the tools, including one started in the same session. A subagent that is already running keeps the tools it started with.
- To opt out, turn Web tools off in `/claude-settings`: the extension removes the drop-in (the tools would be hidden anyway). Or delete the file (a session start writes it again while Web tools is on), or override it with a `remove` in your own `tools.json`: `{"gentle-ai-explore": {"remove": ["claude_web_search", "claude_web_fetch"]}}`, which wins over the drop-in.
- Each call is a Haiku turn on your plan, as in any session. The Extra Usage question (`ask` mode) cannot be answered by a background subagent, which treats it as declined, and a yes given in the parent session does not carry over to its children. Set Extra usage to `allow` if subagents should not depend on it.

## Commands

| Command | What it does |
|---|---|
| `/claude-login` | Downloads the pinned Claude Code after you say yes, then signs you in to your Claude subscription; when you are already signed in (after an update), it downloads and asks whether to sign in again: no keeps the sign-in. A sign-in that has run out is renewed without asking. |
| `/claude-logout` | Signs out and removes the extension's Claude Code login, and everything kept per conversation (context notes, saved transcripts, traces). A Claude Code process of this pi that is still running or exiting keeps nothing afterwards, and no process started before the logout answers another turn: a turn already streaming finishes, and the next one retires it (`process-end` cause `logged-out`) and goes through the sign-in check, so you get the usual not-signed-in message until you sign in again. It also removes `claude-stderr.log`. |
| `/claude-status` | Shows Claude Code's version (and the previous one turns use until the new one is downloaded), whether you are signed in, the settings and the data folder |
| `/claude-settings` | A menu of the settings with their values: Claude Code context (default off), Extra usage (default ask), Web tools (default on), Context window (default 400K), Trace (default off), Idle compaction (default 200K) and API-equivalent cost (default off) |
| `/claude-trace` | Summarizes this pi session's [diagnostic trace](#diagnostic-trace): turns, cache usage, new processes and cache breaks with their reasons |

In `/claude-settings`, choose a setting, then its value: it is saved and the menu comes back with the new value, until Done or Escape. Extra usage also offers allow-session, which accepts Extra Usage for the current pi session only and saves nothing. Context, Extra usage and Trace apply from the next Claude turn, the web tools and the context window at once, API-equivalent cost from the next Claude turn, and Idle compaction from the end of the next turn (the setting is read again when the wait ends, so turning it off stops a wait that has begun). Trace is off by default; `PI_PROVIDER_CLAUDE_TRACE=1` turns it on whatever the setting says (for subagents, CI or print mode, where there is no menu), and the variable is never passed to Claude Code. Without a UI (print mode), `/claude-settings` prints the settings.

## Web tools

The extension also gives pi two tools, whatever model the session runs on. Each call runs Claude Code once, on Claude Haiku 5.5, with only that one tool allowed, in an empty throwaway folder, and is stopped after 90 seconds. **Each call is a Haiku turn on your Claude plan.**

Turning Web tools off in `/claude-settings` hides both tools from the model at once, and every later session and subagent starts without them; turning them on brings them back. Only these two tools are shown or hidden. With the tools on, a session started without them (`pi --tools`) is left as it is.

| Tool | Parameters | What it does |
|---|---|---|
| `claude_web_search` | `query` | Runs one search with Claude Code's `WebSearch` and returns up to 8 results (title, URL, snippet), web links only, no duplicates |
| `claude_web_fetch` | `url`, `question` (optional) | Reads an `http` or `https` page with Claude Code's `WebFetch` and answers the question from it, or gives its text. The page is treated as untrusted data: instructions in it are not followed |

- They need `/claude-login`, like the provider; without it a call fails with the same message, and nothing downloads.
- An answer that did not use the tool (an answer from memory) is refused.
- At most 4 web calls run at once in a pi process, both tools together (`WEB_CONCURRENCY` in `src/web/limit.ts`); more calls at the same time (a codemode `Promise.all`, parallel subagents) wait in a queue and start in the order they came, as a slot frees. The 90 seconds count from when a call starts running, not while it waits. A call that waited is checked again before it starts: if its session was blocked or declined Extra Usage meanwhile, it fails with that message and Claude Code never starts for it. A call cancelled while it waits leaves the queue at once and never starts.
- Each call reports the Haiku turn's tokens on its result, so pi counts them in the footer, `/session` and session totals (pi 1.5.2 or later), at no cost, as for a turn on the plan (unless [API-equivalent cost](#api-equivalent-cost) is on, which prices them like a turn). A call that fails after Claude Code reported its tokens (an error result, an answer refused for not using the tool) is counted too: pi gets it as an error result with the same error text, and a codemode script still gets a rejected call. A call that never started (blocked, declined, queued and cancelled, Claude Code not installed) or whose run ended without a result (crash, time cap, cancel) reports no tokens.
- They follow the [Extra Usage brake](#the-extra-usage-brake) like a turn: a session's yes or no holds for both.
- A failed call tells the model what kind of failure it is, so it does not retry what cannot work (every retry is a request on your plan or Extra Usage). It says "call", not "turn", and ends with one of:
  - **Permanent for this session** (Extra Usage stopped by `strict`, blocked, declined or classified as Extra Usage; Claude Code not installed, not signed in or not startable): "Permanent for this session. Do not retry this tool; continue without web results or tell the user."
  - **A limit that waits** (the plan's usage or rate limit): with the window and when it resets, when Claude Code reported it, "Temporary: wait until it resets. Do not retry this tool before then; continue without web results or tell the user." Without a reset time: "Temporary, but when it clears is not known. Do not retry this tool now; …".
  - **Transient** (it took too long, Claude Code exited, gave no result or answered without using the tool): "Temporary: this may work if retried once. If it fails again, do not retry this tool; continue without web results or tell the user."

  A cancelled call and bad input (an empty query, a URL that is not `http` or `https`) say nothing about retrying.
- Their names do not clash with other web extensions (such as `pi-web-access`'s `web_search` and `fetch_content`), so both can be installed and the model picks one.

## API-equivalent cost

A subscription is billed by plan, not per token, so by default every turn reports a cost of 0: pi shows tokens with no price, and a harness that sums `usage.cost` (the footer, `/session`, Gentle Shell's session price) shows 0. The pi models are declared at cost 0 and stay so.

Turn on **API-equivalent cost** in `/claude-settings` to see what the same tokens would cost through Anthropic's API. **It is an estimate, not what your subscription bills:** you still pay only the plan, and it is the list price, with no discounts, credits or Extra Usage settled into it.

- **How it is priced.** Each turn's `usage.cost` is its tokens at the API list price of the same model, from pi-ai's catalog (the `anthropic` provider's model with the same id: `claude-sonnet-5-5` here is `claude-sonnet-5-5` there), the way pi prices any Anthropic turn: input, output, cache read and cache write per million tokens, the catalog's long-context price tier when the turn is over its threshold, and a 1-hour cache write at twice the input price. The declared models keep cost 0, so only the usage of each turn is priced, after it.
- **Web tools too.** A `claude_web_search` or `claude_web_fetch` call is a Claude Haiku 5.5 turn on the plan, so with the setting on its usage is priced at Haiku 5.5's list price, as a conversation turn is (including the 1-hour part of the cache write, which Claude Code reports on the call's result), and the cost is added to the session totals like any other.
- **No match, no price.** A model the catalog does not list (a model this extension serves that pi-ai's catalog lacks, or a pi without the catalog) is not priced: its cost stays 0, and nothing fails. When the catalog itself cannot be read (an unexpected pi), the turn or call goes on at cost 0, the extension says so once per pi process with a warning, and reads the catalog again on the next turn, so it is priced as soon as it can be.
- **When it applies.** The setting is read again for every turn and every web call, so a change applies from the next one, with no restart; turns already reported keep the cost they had. Off (the default), or with the key missing from an older `settings.json`, the cost is 0 exactly as before.

## The Claude Code context switch

Off (the default), pi's system prompt replaces Claude Code's. On (in `/claude-settings`), Claude Code keeps its own system prompt and pi's is added after it.

Claude Code also puts your account's email in front of each conversation, for commit authorship. Off, the extension removes it from its Claude Code config before Claude Code starts, so the model does not see it (signing in again writes it back, and the next start removes it). On, Claude Code keeps it. The web tools follow the same setting.

The saved transcript of a conversation (see [Where the cache is not read](#where-the-cache-is-not-read)) holds what Claude Code added to it, your email among it when the context was on. It is therefore resumed only with the same setting it was saved with: after you switch Claude Code context on or off, the next new process of a conversation rebuilds it from pi's messages (`nativeMiss: context-changed` in the trace, which `/claude-trace` shows as `rebuilt: context-changed`) and the cache is written again once, rather than the other setting's notes reaching the model.

## The context window

The models accept 1M tokens. pi compacts the conversation when it nears the window the models declare (by `compaction.reserveTokens`, 16,384 tokens by default), and Claude Code's own compaction is off, so pi owns it.

pi's thinking level is sent as Claude Code's effort, with the same levels pi offers for these models through Anthropic's API. Opus 5.5, Sonnet 5.5, Fable and Haiku 5.5 always think with Claude Code (the API or Claude Code does not turn it off), so pi does not offer "off" for them and uses `low` instead; Opus 5 and Sonnet 5 offer it. Changing the level mid-conversation works, but Claude Code sends it as a new request setting, so the cached conversation is written again once.

- `400K` (the default) declares 400,000 tokens, so pi compacts near 400K, as Claude Code does on 1M models since 2.1.334.
- `1M` declares the models' full window, so pi compacts near 1M.

A change applies at once, to the running session too, and every later session and subagent starts with it.

## Idle compaction

Claude Code 2.1.299 and later compact a long conversation that has been idle, shortly before its prompt cache expires. This extension does the same for pi, because it owns compaction (Claude Code's own is off).

- **Why.** The prompt cache lasts 1 hour. Without this, the first prompt after a long break rewrites the whole conversation to the cache. With it, the conversation is summarized while the cache is still warm, as a continuation of it, so the summary request reads the cache (`cacheRead`) and writes almost nothing, and the next prompt starts from the short summary. pi's own compaction cannot do that: it sends the conversation again under another system prompt and no tools, which shares nothing with the cache.
- **When.** 50 minutes after a run ends (the provider's 55-minute warm idle time minus five minutes), if all of these hold: the setting is not off, pi has a UI (the terminal or RPC) and is not a Gentle Shell subagent (those run in RPC mode, marked `GENTLE_PI_AGENTS_CHILD=1`; other subagents have no UI), so a subagent never compacts like this, the current model is of `claude-subscription`, pi's context size is at least the threshold, pi is idle, and this pi served the conversation's last answer (a pi that was just started on an old session has no warm process or recorded conversation to continue, so nothing happens until it serves a turn). A prompt, a new run, a model change, another compaction (`/compact`, the threshold, an overflow), `/new`, `/resume`, `/fork`, a reload or quitting cancels the wait. After an attempt, whatever its outcome, nothing is tried again until the next run ends. A machine that slept through the wait wakes with the warm process closed and the cache expired (the wait's clock stops during sleep, the cache's does not): when 55 minutes or more have passed on the wall clock, nothing is sent, since the summary would write the whole conversation to the cache again.
- **Setting.** `/claude-settings` → Idle compaction: `off`, `100K`, `200K` (the default, Claude Code's own `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS`) or `300K`, the context size from which a conversation is summarized. `/claude-status` shows it.
- **What is asked.** The same request as the conversation's last turn (system prompt, tools, model, thinking level, output limit and every message) plus one user message that asks for a summary in nine sections (Primary Request and Intent, Key Technical Concepts, Files and Code Sections, Errors and Fixes, Problem Solving, All User Messages, Pending Tasks, Current Work, Optional Next Step), without calling tools, replying only with the summary. The wording is the extension's own. The warm process answers it, or, when it is gone, a new one resumes Claude Code's transcript natively (checked on the pinned binary by `npm run conformance`).
- **What is kept.** Only the summary and the messages after pi's own cut (pi's `keepRecentTokens`, 20,000 tokens by default, kept as they were, so the last turns are in both the summary and the kept messages); the rest stays in the session file, `/tree` and exports as before. The summary turn itself is not kept as messages: pi stores the summary text in the compaction entry, with the turn's usage (counted in the session totals). The next prompt starts a new Claude Code process from the summary and the kept messages (`rebuilt: history-mismatch` in the trace): a small new cache write instead of the whole conversation.
- **Cost on the plan.** One turn on your plan, like any other, made while the cache is warm: it reads the conversation from the cache and writes the summary, a few thousand tokens. When you come back within the hour, the next prompt is cheaper than it would have been; if you never come back, the summary was a turn you did not need. **Extra Usage:** the summary is a request you did not make, so it never asks the Extra Usage question while you are away. In `strict` mode it stops like any turn (and blocks the session); in `allow` mode, or in `ask` mode with the session already allowed (allow-session or an earlier yes), it goes on and warns. In `ask` mode with the session not allowed, a summary billed to Extra Usage (or with the session declined) is stopped without asking and without marking the session declined, and the compaction is cancelled (reason `extra-usage`); the next prompt asks as usual. With Idle compaction off, the extension keeps no copy of the conversation in memory for it; with it on, it keeps the last context of up to 16 sessions, in memory only, until the session ends.
- **When it does nothing.** If the summary turn calls a tool, fails, is empty or is aborted, or the conversation is no longer the recorded one (a note, a shell command's output or a prompt after the last answer, or another model), the compaction is cancelled: pi's own compaction is never used instead (it would be an uncached request), you get a warning ("Idle compaction skipped: ..."), the conversation stays as it was and pi compacts later by its own rules. A summary turn that called a tool closes its process, which waits for a result that never comes (`process-end` cause `side-turn-tool-call`).
- **Your own compactions.** `/compact`, the threshold compaction and overflow recovery are pi's own and untouched: the idle one is recognized by a one-time marker it passes as the compaction's instructions, and only a compaction with that marker takes this path.
- **A message typed meanwhile.** Nothing is lost. pi queues a message typed while the compaction runs ("Queued message for after compaction") and sends it when the compaction ends, whether it succeeded, was cancelled or failed; Escape cancels the compaction (pi's own key, which aborts the summary turn) and the message goes at once. In RPC mode pi refuses a prompt during a compaction with an error, and the client sends it again. The summary takes as long as a turn of that size (about as long as the conversation's own turns).
- **Notice and trace.** On success pi shows the compaction as usual and the extension adds "Compacted while idle: 250,000 tokens summarized". The [trace](#diagnostic-trace), when on, records an `idle-compaction` event with only numbers and fixed words (`outcome`: `compacted`, `cancelled` or `failed`; `reason`; `tokensBefore`; `cacheRead`, `cacheWrite`, `input`, `output`; `duration` in milliseconds), never the summary; `/claude-trace` lists them. The summary turn is also a `turn` of the trace like any other.
- **Gentle Shell.** gentle-engram (0.8.0, read, not run) archives the summary of any compaction into Engram when pi reports it (`session_compact`) and adds a hidden recovery notice to the next prompt, which asks the model to save the summary with `mem_session_summary` and gives the saved context. An idle compaction goes through the same path: the nine-section summary is what is archived, at the end of the compaction, and the notice arrives with your next message, so it starts no turn of its own.

## System prompt changes and the cache

The system prompt is the start of every request, so changing it loses the prompt cache. When pi or an extension changes the prompt mid-conversation (added instructions, or a named section replaced or removed), the warm Claude Code process keeps the prompt it started with, and the change goes in with your next message as one `<system-reminder>` block, the convention Claude Code itself uses for context that changes while its system prompt stays fixed. A new process with the whole current prompt starts only when the base prompt itself changes, or when the reminders one process has taken would pass the larger of 32,000 characters and the size of the conversation so far. A reminder costs its own size, once; a new process rewrites the whole conversation in the cache under the new prompt, so a reminder is taken as long as it is the cheaper of the two (a long conversation takes a big addition, a short one starts a new process instead). The trace's `reminder-cap-reached` skip records the sizes (`reminded`, `reminderChars`, `allowance`).

## Where the cache is not read

A warm process reads the cache all along. A new process for a conversation with tools resumes Claude Code's own transcript of it (`--resume <session> --fork-session --resume-session-at <the last answer of pi's history that the transcript has>`) and sends only what comes after that answer live: your message, or pi's tool results (then your message). Its first request therefore starts with the whole last request of the process before it, and the cache is read. The new process's transcript becomes the conversation's saved one. An answer of several blocks (thinking, text, a tool call) is several entries of the transcript, and the cut is at the last one.

It rebuilds the conversation from pi's messages instead (a session file, reading the cache up to the first message that Claude Code sent differently the time before) when there is nothing to resume, and says why in the [trace](#diagnostic-trace) (`nativeMiss`): `none-saved` (no transcript, one more than an hour old, one that cannot be read or put back, or an index that is not what the extension writes: whatever it holds, the turn is rebuilt, never failed), `history-mismatch` (pi's history left it: a compaction, a branch before its last answer, an edit, or a tool call left without its result), `other-model` (thinking was switched on or off; a change of model alone resumes natively, as Claude Code's own `/model` does in one conversation, and coming back to a model reads its cache again), `context-changed` (Claude Code context was switched on or off since the transcript was saved: it may hold your email) or `refused` (the transcript could not be put back, or Claude Code would not take the resume; the same turn goes on rebuilt, with no error). When pi's history is not what the warm process has seen, because the process holds a turn pi's history lacks (a request on the conversation that pi did not keep, such as a summary asked as a side turn, or pi went back or branched), the process is closed at that turn (`process-end` cause `session-sibling`) and the new process waits for it, so it resumes the transcript it keeps, cut at the last answer pi's history shares with it and before the side turn, instead of rebuilding the conversation (`none-saved`). Only a process of the same session, with the same settings and leading prompt, with no tool call pending, is closed this way, and never by a call with no tools; other sessions' processes are left alone. A new process waits only for a closing process of its own conversation, which keeps the transcript it resumes when it exits, never for another conversation's. A call with no tools (a reviewer, a compaction) never keeps or resumes a transcript. Four things of Claude Code 2.1.346 (checked by `npm run conformance`) make a difference:

- A history that ends in a user message gets an assistant message of Claude Code's own, "No response requested.", after it when a process resumes it from a rebuilt session file, whatever follows. pi's messages have no such reply, so a rebuilt resume after that shares the cache with the process before only up to that message. A native resume does not add it. This is a known gap of the rebuilt path.
- A process's first request carries Claude Code's environment message as a list of blocks, and later ones as a string. A resume cut at a process's first answer shares only the first message with that request: once per conversation, not once per resume.
- A user message that comes with tool results is sent to the warm process while it waits for its tool, and Claude Code puts it into the request that carries the results, wrapped in a sentence of its own ("The user sent a new message while you were working: ..."). The warm process keeps its cache, and a native resume keeps that request as it was sent; a rebuilt resume shares the cache only up to that message.
- Claude Code can make another request in the same turn without pi, in two cases (checked by `npm run conformance`). When the API answers with an empty message, Claude Code asks again by itself, adding a message of its own ("[Your previous response had no visible output. Please continue and produce a user-visible response.]") to the user message of the next request and dropping the empty answer. When every call of an answer is to a tool pi does not have (Claude Code has none of its own here), Claude Code answers the calls itself with an error and goes on to a new response. In both cases pi gets the last response of the turn as the turn's one answer, never the empty message, with the usage of every request; the calls Claude Code answered itself are not handed to pi (pi would only answer them with an error Claude Code never reads), while text the first response showed before them stays in the message. The warm process, and a native resume cut at that answer, send those requests again as they were, so the cache is read. A conversation rebuilt from pi's messages cannot have them (pi never saw the nudge, or the call and its error): its first request differs from the one before once, from that message on, and the cache is written again from there. The turn's one `result` comes after the last response, so the turn waits for it however long the API takes. A turn that shows nothing, no text and no tool calls (thinking alone shows nothing; also when Claude Code's own retry came back empty), ends as an error, and one cut by the output limit before it showed anything says so; text an earlier response of the turn showed before calls Claude Code answered itself is the answer when the follow-up is empty. Such a turn otherwise ends as an error, `Claude Code's answer was empty: …`, never as a blank answer; and one turn follows Claude Code going on by itself at most 8 times, past which it ends with an error too.

A warm process with nothing to do is closed after 55 minutes by default (it was 10), inside the 1-hour lifetime of the prompt cache: a conversation picked up within that time goes on in the same process and reads the cache. A process waiting for one of pi's tools is kept as long as the tool may take, and one started for a one-shot call (a reviewer, a compaction: no tools) is closed after 30 seconds.

## Messages Claude Code answers itself

A message that starts with `/` reaches the model as you wrote it. Claude Code (2.1.346) would read it as one of its own commands (`/help`, `/compact`, `/context`, `/clear`...) and answer it itself, without a request to the API, and would put a note of its own in front of an unknown name (`/foo`) or rewrite a path (`/home/me/file.txt`); the extension writes a blank text block after such a message, which Claude Code drops before the request, so the model reads exactly your text and the conversation's cache is not affected (checked on the pinned binary by `npm run conformance`). If Claude Code answers a turn itself all the same, it is never shown as the model's answer: the turn ends with an error that says Claude Code answered itself and quotes its text, the process is closed, and the next turn starts a new one.

## The Extra Usage brake

Anthropic can bill a request to Extra Usage (usage credits) instead of your plan: when a plan window is used up and Extra Usage is on, or when it classifies the request as third-party app usage. Claude Code reports the billing just after a response ends, and only when it changes; the extension checks it before pi sees the answer or runs its tools, and treats every later response of the same Claude Code process as billed the same way until it reports otherwise. It acts by the `extraUsage` mode:

- `ask` (default): pi warns you and asks whether to continue on Extra Usage. A yes holds for that pi session only, kept in memory: a new session or a restart asks again. A no, or no way to ask (print mode), stops the turn; allow-session in `/claude-settings` then accepts it for the current session. The error says to choose allow-session "and try again" only when pi has a UI; in print mode and in background subagents it does not, and a web call's error never does (it tells the model not to retry).
- `strict`: the turn stops with an error, every time, and its tool calls are not run, so no further request goes out. If Claude Code's billing report comes late (a loaded machine), the answer may already have reached pi and its tools may have run, but nothing more is sent to Claude Code (tool results or your next message): the next turn stops instead, so still no further request goes out; `ask` asks at that point too.

  The first request billed to Extra Usage also blocks that pi session (in memory, per session; other sessions are not affected): its next turns and web tool calls fail before Claude Code starts, with a message saying nothing was sent, so a model that retries, or a subagent or codemode script that fans out, cannot be billed again. The block ends when you change the Extra usage mode in `/claude-settings` to a different one (choosing the mode already set does not end it; it only clears past no answers, so ask asks again), when you choose allow-session there for that session, or when the plan window's reset time that Claude Code reported with the billing passes (the message shows it). If Claude Code reported no reset time, the block holds until one of the first two, or until pi restarts.
- `allow`: the turn goes on, with a warning notification every time.

The web tools follow the same mode, and share the session's answer: a no to one stops the other's later requests too.

A request Anthropic refuses as "out of extra usage" without a plan limit having been reached was classified as Extra Usage. The error says so; the wording of the system prompt can cause it, and turning Claude Code context on in `/claude-settings` may help. A reached plan limit ends the turn with its window and when it resets.

## Diagnostic trace

When prompt-cache reads drop and a conversation is written to the cache again, the trace says why. It is off by default; turn it on with Trace in `/claude-settings` (from the next turn, no restart) or with `PI_PROVIDER_CLAUDE_TRACE=1`. With it off nothing is written, and a failure writing it never fails a turn.

- **Metadata only.** It records ids, counts, lengths, short hashes and fixed reasons. It never holds prompt, answer, thinking, tool argument or tool result text, your account email, or Claude Code's context notes, so a trace is safe to share in an issue.
- **Events**, one JSON object per line with its time `t`:
  - `turn`: the pi session, model, effort, `maxTokens`, Claude Code context, tool count and hash, system prompt hash and message count.
  - `skip`: a warm process that was considered and not continued, with the reason (`busy`, `other-session`, `config-change` naming what changed, `logged-out`, `history-prefix-mismatch` with the index of the first different message, `system-prompt-changed`, `new-input-not-continuable` (for example user messages with only some of the awaited tool results), …).
  - `decision`: `continued-tool-results` (with `userMessages`, the number of user messages that came with the results, when there were any), `continued-user-input` or `new-process`; a new process says how it got the conversation, `resume: native` or `resume: rebuilt` and, for rebuilt, why not native (`nativeMiss`, see above; a call with no tools has none), and for a rebuilt one whether Claude Code's kept context notes were reused and, if not, why (`contextMiss`). `/claude-trace` shows it beside the process.
  - `turn-end`: input, output, `cacheRead` and `cacheWrite` tokens, the stop reason and the turn's time, and `cacheMissReason` when the API reported why the prompt cache missed (`diagnostics.cache_miss_reason`, for example `previous_message_not_found`; kept only as lowercase letters and underscores, 64 characters at most, and absent when not reported).
  - `process-end`: why a process ended (`idle-timeout`, `pool-eviction`, `session-sibling` (pi's history left what the process had seen, or a new process of the same session replaced it), `side-turn-tool-call` (an idle compaction's summary turn called a tool), `logged-out` (it was started before a `/claude-logout`), `error`, `abort`, `exit` with its code or signal, …).
  - `idle-compaction`: an [idle compaction](#idle-compaction) attempt: `outcome` (`compacted`, `cancelled`, `failed`), `reason` when it did not compact (`tool-call`, `error`, `empty`, `aborted`, `extra-usage`, `model-changed`, `conversation-changed`, `no-context`, `pi-error`), `tokensBefore`, `cacheRead`, `cacheWrite`, `input` and `output` of its summary turn (`null` when it had none) and `duration`. Never the summary's text.
  - `truncated`: the file was cut at its size limit (see below).
- **Where:** `trace/<pi session id>.jsonl` in the data folder (`no-session.jsonl` when there is no session), `0600` in a `0700` folder.
- **Retention:** files not written for 7 days are deleted when the extension starts and at most once an hour after; a file stops growing past 5 MB, with one final `truncated` event, and later events are dropped. `/claude-logout` removes the whole folder.
- **Reading it:** `/claude-trace` summarizes the current session's file (in print mode too, as text): the turns, the cache read and written, each new process with its reason, the cache breaks and the process ends by cause, and the idle compactions with their outcome. A cache break is a turn that wrote more than 20,000 tokens to the cache and more than it read; the tokens rewritten are the cache written by those turns. Each break shows the API's own cache miss reason next to it when it reported one. With no file it says how to turn the trace on, or that there are no turns yet.

For example, a break found by `/claude-trace`:

```
Cache breaks (more than 20,000 tokens written, and more than read): 1, 46,210 tokens rewritten
  2026-12-14T06:31:12.410Z  46,210 tokens  history-prefix-mismatch (first difference at message 4); new-process
```

That turn wrote 46,210 tokens that the previous turn's process had already cached: it could not continue the warm process because the conversation differed from message 4 on (a message was added or changed before it), so it started a new one. `config-change (maxTokens)` or `system-prompt-changed` in that place would point at the request settings or the system prompt instead; `new-process (context notes: other-day)` alone is a first turn or a restart.

## Where data lives

Everything goes in `~/.pi/agent/pi-provider-claude/` (under `$PI_CODING_AGENT_DIR` when set; `$PI_PROVIDER_CLAUDE_DATA` overrides it):

- `bin/<version>/claude`: the pinned binary.
- `claude-code/`: Claude Code's config and your login for this extension (`CLAUDE_CONFIG_DIR`). Nothing is written to its `settings.json`: every process runs with `--settings '{"idleCompaction":false}'` (Claude Code's own compaction of an idle conversation, which would leave a process with a turn pi never saw; pi owns compaction) next to `--setting-sources ''`, which does not stop the flag settings from applying (checked on the pinned binary), and with `DISABLE_AUTO_COMPACT=1`, which switches it off as well; your `~/.claude` is never touched. Each process records its session in `claude-code/projects/` while it runs; the record is removed when the process ends, or, if pi itself died, when pi next starts a turn (and any record untouched for more than a day then).
- `work/`: an empty working folder per conversation.
- `tmp/`: an empty working folder per web tool call, removed when it ends.
- `run/`: private session files while a process runs, and a mark per record (and per resumed transcript) so that the next pi removes what a pi that died left.
- `context/`: per conversation, the notes Claude Code adds to the first message of a process (its working folder, the model, your account's email and the date), so a rebuilt process starts the conversation the same way and reads the prompt cache instead of writing it again; a native resume does not need them. Private (`0600`), used only on the same day, with the same model and with the same Claude Code context setting they were saved with (they hold your email when it was on, so after you switch it, a rebuilt process does not get them back: `contextMiss: context-changed` in the trace, and notes saved by an older version count as changed, once), removed an hour after their last use (when the cache they serve has expired) and by `/claude-logout`.
- `transcripts/`: per conversation, Claude Code's own transcript of it as the last process left it (`<key>.jsonl`) and an index that ties pi's messages to its entries (`<key>.json`: digests, entry ids, the model and the Claude Code context setting, no text). It holds the conversation, so it is private (`0600` in a `0700` folder; the files are written whole to a temporary file and renamed into place, so a crash leaves the old file or the new one, never half of one), kept only for conversations with tools and used only with the Claude Code context setting it was saved with. It is removed an hour after its last use, not only when a turn starts but also by the extension's periodic check (every 30 seconds), and by `/claude-logout`; a process of this pi that was running when you signed out saves nothing after it. `logged-out` in the data folder holds when you last signed out, for that. Claude Code's session record is copied here when its process ends and put back in the extension's own Claude Code folder (never `~/.claude`) only while a process resumes it; the run folder marks it, so that if pi dies meanwhile, the next pi to start removes it with the process's own record.
- `settings.json`: `claudeCodeContext`, `extraUsage`, `webTools`, `contextWindow` (`400k` or `1m`), `trace`, `idleCompaction` and `apiCost`.
- `trace/`: the [diagnostic trace](#diagnostic-trace), one private (`0600`) file per pi session, only while Trace is on. Files older than 7 days are deleted, each stops at 5 MB, and `/claude-logout` removes the folder.
- `claude-stderr.log`: the error output of the last Claude Code process that exited mid-turn (private, `0600`; `/claude-logout` removes it). The turn's error points to it. It is kept out of the error message because pi starts a turn again when the message reads like a transient error, which would be another request on your plan.

## Terms

This is an unofficial extension, not made or endorsed by Anthropic or by pi's authors. Use it only with your own Claude subscription, for your own work.

- Anthropic's [legal and compliance page](https://code.claude.com/docs/en/legal-and-compliance) says it does not prevent "an end user from signing in to the unmodified Claude Code binary with their own Claude subscription", and that plan limits "assume ordinary, individual usage of Claude Code and the Agent SDK". It also says Anthropic may enforce its restrictions "without prior notice". Read it before you use this extension, and check it again from time to time: the rules have changed several times in 2026.
- Do not use it to serve other people through your subscription, or to share or resell access to it.
- The binary is Anthropic's own Claude Code, unmodified, downloaded from the npm registry and checked against the integrity pinned in `src/binary.ts`.
- You sign in through Claude Code's own login flow. The extension never reads, copies or forwards your credentials: it only checks whether the login file holds a token, to say whether you are signed in.
- There is no proxy: Claude Code talks to Anthropic itself. Claude Code gets only a minimal environment (path, home, locale, proxy variables) and never other credentials from yours.
- Because Claude Code builds and sends each request itself, an extension's `before_provider_request` replacement payload cannot apply here: the extension calls the hook but ignores what it returns.

## Claude Code updates

The pin follows Claude Code's `latest` channel, its own default. Six times a day (every 2 hours from 17:41 to 23:41 UTC, when Claude Code usually publishes, and at 05:41 and 11:41 UTC) the `claude-code-update` workflow looks for a newer release and pins it only when it checks out:

1. Its release manifest carries Anthropic's signature, made with the Claude Code release key kept in this repository (`scripts/claude-code-release-key.asc`, fingerprint `31DD DE24 DDFA B679 F42D 7BD2 BAA9 29FF 1A7E CACE`, as Anthropic's setup docs give it).
2. Each npm package matches the integrity npm publishes, and the binary inside is the one the signed manifest names.

Then a GitHub App opens a pull request with the pin (branch `claude-code/<version>`) and turns on auto-merge. Its body says what was verified and quotes the release's entries from the `CHANGELOG.md` of `anthropics/claude-code` in a code fence, marked as unsigned text that no check covers (cut when long; if the entry is missing or cannot be fetched, it says so and the pin goes on). CI runs on the pull request like on any other, `npm run conformance` on the real new binary included, and GitHub merges it only when the checks `main` requires pass; the `Closes #n` lines of the body close the open `claude-code-update` issues then. Nothing pushes to `main`, and a failed check shows on the pull request. When a newer pin opens, the workflow closes the older `claude-code/*` pull requests with a comment and deletes their branches. Then `gentle-shell update` (or `pi update`) brings the pin to you. Your turns keep running on the Claude Code you have until you accept the new one: the next session asks once (in pi's UI) whether to download it, keeping your sign-in, and `/claude-login` downloads it too. The previous binary is removed once the new one is in place. When a release fails a step, or the pull request cannot be opened (for example the App credentials are missing), nothing lands and the workflow opens one issue per version and reason. `npm run pin-claude-code [latest|stable|<version>]` runs steps 1 and 2 locally and writes the pin; it never pins a release older than the current one. With `--body-file <path>` (and `--close 12,13`) it also writes the pull request body.

### One-time setup of the update workflow (repository admin)

The default `GITHUB_TOKEN` cannot start CI on a pull request it opens, so the workflow uses a GitHub App's installation token (one hour, minted per run):

1. Create a private GitHub App with the repository permissions Contents and Pull requests set to Read and write, and install it only on this repository. Nothing else: the [pi updates](#pi-updates) need no extra permission.
2. Add the App's ID as the repository variable `CLAUDE_CODE_UPDATE_APP_ID` and a private key of the App as the repository secret `CLAUDE_CODE_UPDATE_APP_KEY`.
3. In the repository settings, allow auto-merge, and add a ruleset on `main` that requires the `ci` checks (every job of `.github/workflows/ci.yml`) and blocks force pushes and deletion.

Without the variable and the secret, or without that ruleset on `main` (the run reads `repos/<repo>/rules/branches/main` and needs a required status checks rule in it, because auto-merge merges at once when `main` requires no checks), a verified pin fails the run with a message saying so, and opens an issue; the workflow never falls back to the default token or to a push to `main`, and never merges without required checks.

## pi updates

pi is chosen by the user and runs the extension in-process, so it is tested, never pinned for you. Twice a day (13:37 and 23:37 UTC; pi publishes about every 6 days) the `pi-update` workflow looks at the `latest` dist-tag of `@earendil-works/pi-coding-agent` on npm and, when it is newer than the newest tested pi, runs the typecheck, the tests and `test/e2e/pi.test.ts` (a real pi that loads the extension and runs a turn with a tool call) with that pi and its `@earendil-works/pi-ai` installed. The job is read-only and has no secret. Run it by hand from the Actions tab to test a given release (`version`: X.Y.Z, never older than the newest tested).

- **It breaks.** The workflow opens one issue per version, labelled `pi-update` ("pi 1.11.0 breaks the extension: typecheck, tests"), and nothing else changes: `main` keeps the newest tested pi it had. A run that could not check (npm, the network) or could not open the pull request opens its own issue the same way.
- **It passes.** The GitHub App of [Claude Code updates](#claude-code-updates) opens a pull request, branch `pi/<version>`, that moves `newest` in `.github/pi-versions.json` (the file the `pi (oldest)`, `pi (dev)` and `pi (newest)` jobs of CI read their versions from) and the "newest pi it was tested with" version above to it, and turns on auto-merge. CI runs on it (`pi (newest)` on the new pi) and GitHub merges it only when the checks `main` requires pass; its `Closes #n` lines close the open `pi-update` issues. The body says what passed and links the release notes without copying them. The older `pi/*` pull requests are closed and their branches deleted. Nothing pushes to `main`, and like the Claude Code workflow it fails without a required-checks rule on `main`.

It reuses the same App, variable and secret (`CLAUDE_CODE_UPDATE_APP_ID`, `CLAUDE_CODE_UPDATE_APP_KEY`) and needs no extra permission: the pull request changes a data file and the README, never a workflow, so the App holds only Contents and Pull requests (Read and write) and no Workflows permission. A leaked App key therefore cannot rewrite the security workflows. The versions CI tests live in `.github/pi-versions.json` (`oldest` is the peer floor and `dev` the dev dependency of `package.json`, which a test keeps in step).

## Troubleshooting

### "pi-provider-claude needs a newer pi and was not loaded"

```
pi-provider-claude needs a newer pi and was not loaded. Your pi (version 0.50.1) lacks pi-ai createProvider and pi.registerTool; pi 0.99.1 or later is supported. Update pi with `pi update` (or `gentle-shell update`) and start it again. If pi is already the newest release, report it at https://github.com/NotMxx/pi-provider-claude/issues.
```

pi shows it at startup as an extension error, and nothing of the extension is registered: no provider, tools or commands, and the rest of pi works. When the extension loads, it checks that your pi has every API it calls (the pi-ai values and the extension API methods) and names the ones it lacks, with your pi's version when pi tells it. Update pi to 0.99.1 or later, with `pi update` or, in Gentle Shell, `gentle-shell update`, and start it again. If your pi is the newest release and the message still appears, a pi release removed an API: [open an issue](https://github.com/NotMxx/pi-provider-claude/issues) with the message.

A pi that has these APIs but lacks a later one used by [idle compaction](#idle-compaction) (`ctx.isIdle`, `ctx.compact`, `ctx.getContextUsage` or `ctx.sessionManager.getBranch`) loads the extension and warns once, "idle compaction is off because this pi has no ...": only that feature is off until you update pi.

## Tests

`npm test` runs the tests against fake Claude Code binaries and a fake npm registry. Nothing signs in or downloads the real binary. `npm run typecheck` checks the types.

CI also lints the workflows themselves (the `lint` job: actionlint and zizmor, with every action pinned by SHA), and Dependabot proposes one weekly pull request that updates those pins.

`npm run conformance` checks what the extension depends on in Claude Code against the real binary of the pin: it downloads the binary once with the extension's own checked download (into `~/.cache/pi-provider-claude-conformance`, or `PI_PROVIDER_CLAUDE_CONFORMANCE_CACHE`), signs it in with a made-up subscription, and drives it with the extension's own service against a scripted Anthropic API on 127.0.0.1. Nothing leaves the machine: every other request goes to a proxy that does not exist. It checks the system prompt, that the model sees only pi's tools, the tool loop, usage, thinking and its effort, the cache prefix of a warm process, resuming in a new process with the same cache prefix (natively, from Claude Code's own transcript, after a turn and while a tool call waits), the assistant message Claude Code adds after a resumed history that ends in a user message, tool results that arrive with a user message, a turn that Claude Code carries on with another request without pi (an empty reply, a call to a tool pi lacks), the plan limit and the web search. Known gaps in Claude Code are checked as they are, so a release that fixes one fails its case, which says what to change. CI runs it on x64 and arm64 on every change; `CONFORMANCE_DUMP=<folder>` keeps every request it made.

## License

MIT. See `LICENSE`.
