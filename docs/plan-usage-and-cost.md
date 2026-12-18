# Plan usage, Extra Usage and cost

What a turn counts against, how to see it, what happens when Anthropic bills it to Extra Usage instead of your plan, and the optional API-equivalent price.

## Plan usage in `/claude-status` and the footer

The plan usage reaches you in every pi harness, not only where Gentle Shell's usage panel listens to [the source](gentle-shell.md#plan-usage-in-the-usage-panel-altu).

- **`/claude-status`** shows the plan usage the extension knows, from the same snapshot it gives Gentle Shell's usage source (`UsageTracker.snapshot`, after reading what other sessions of the data folder shared): each limit with its windows' percent and reset time, the Fable limit as its own line, and a reached limit marked. Before anything is known it says "usage arrives with the first response". It prints the same text in the UI (a notification) and in print or RPC text mode (stdout). Like the panel, the numbers are as of the last response. For example:

  ```text
  Claude Code 2.1.352: downloaded
  Signed in: yes
  Plan usage (as of the last response):
    claude: 5h 42% (resets 2026-12-16 14:30), week 18% (resets 2026-12-20 09:00)
    claude-fable-5-2: week 63% (resets 2026-12-21 10:00)
  Claude Code context: off (pi's system prompt replaces Claude Code's)
  ...
  ```

- **A footer status** (`ctx.ui.setStatus`, key `pi-provider-claude`, which pi's footer, Gentle Shell's Integrations and RPC clients show) says what you must act on, in one short chip, and is gone when the state ends. It shows only while the active model is a `claude-subscription` one: with another provider's model active (or none) it is cleared, and it comes back when you switch to ours (re-read at the next run start, session start, end of run or command):
  - `Claude Code unavailable: run /claude-login`: the pinned Claude Code (and any older one a former pin left) is missing or does not run; a turn or web call that finds it again clears it. `Claude Code updated by another session: restart pi` when another pi session replaced the pin.
  - `Claude: not signed in, run /claude-login`.
  - `Claude: Extra Usage blocked (strict)`: a turn or web call was stopped by [the Extra Usage brake](#the-extra-usage-brake) and the session stays stopped; allow-session, a new mode in `/claude-settings` or the plan window's reset clears it.
  - When none of these holds and the plan usage is known, plain pi shows it as `Claude 5h 42% · week 18%`; inside Gentle Shell the chip never carries it, since its usage bar and `alt+u` panel already do.
  - Nothing is shown when all is fine, and nothing at all without a UI (print mode). The status is cleared when the session ends (`session_shutdown`, which also covers `/new`, `/resume` and a reload).
- **How "inside Gentle Shell" is decided.** pi's event bus gives no answer to an event, so the extension cannot ask whether a listener took the usage source. It treats the usage as shown elsewhere when Gentle Shell's launcher set `PI_PROGRAM_STATUS_APP=gentle-shell` (it sets it for the standalone, bundled and linked launches alike), or as soon as something calls the source's `fetch`, which only a listening harness does (Gentle Shell fetches the moment a source registers for the active provider). A gentle-pi installed as a plain pi package, with no launcher, therefore shows the figure until its first fetch, which happens when `claude-subscription` is the active provider; if another provider is active the chip may show the figure beside Gentle Shell's own bar. Both are harmless.

## The Extra Usage brake

Anthropic can bill a request to Extra Usage (usage credits) instead of your plan: when a plan window is used up and Extra Usage is on, or when it classifies the request as third-party app usage. Claude Code reports the billing just after a response ends, and only when it changes; the extension checks it before pi sees the answer or runs its tools (after a response that calls pi's tools it sends Claude Code a status request and stops waiting for the report at its answer, which Claude Code writes after the report; if no answer comes, or the answer is an error, it waits 100 ms at most), and treats every later response of the same Claude Code process as billed the same way until it reports otherwise. It acts by the `extraUsage` mode:

- `ask` (default): pi warns you and asks whether to continue on Extra Usage. A yes holds for that pi session only, kept in memory: a new session or a restart asks again. A no, or no way to ask (print mode), stops the turn; allow-session in `/claude-settings` then accepts it for the current session. The error says to choose allow-session "and try again" only when pi has a UI; in print mode and in background subagents it does not, and a web call's error never does (it tells the model not to retry).
- `strict`: the turn stops with an error, every time, and its tool calls are not run, so no further request goes out. If Claude Code's billing report comes late (a loaded machine), the answer may already have reached pi and its tools may have run, but nothing more is sent to Claude Code (tool results or your next message): the next turn stops instead, so still no further request goes out; `ask` asks at that point too.

  The first request billed to Extra Usage also blocks that pi session (in memory, per session; other sessions are not affected): its next turns and web tool calls fail before Claude Code starts, with a message saying nothing was sent, so a model that retries, or a subagent or codemode script that fans out, cannot be billed again. The block ends when you change the Extra usage mode in `/claude-settings` to a different one (choosing the mode already set does not end it; it only clears past no answers, so ask asks again), when you choose allow-session there for that session, or when the plan window's reset time that Claude Code reported with the billing passes (the message shows it). If Claude Code reported no reset time, the block holds until one of the first two, or until pi restarts.
- `allow`: the turn goes on, with a warning notification every time.

The web tools follow the same mode, and share the session's answer: a no to one stops the other's later requests too.

Fast mode is always off. Claude Code says it draws from usage credits, not from your plan, so the extension starts every Claude Code process with `CLAUDE_CODE_DISABLE_FAST_MODE=1`, turns and web tools alike.

A request Anthropic refuses as "out of extra usage" without a plan limit having been reached was classified as Extra Usage. The error says so; the wording of the system prompt can cause it, and turning Claude Code context on in `/claude-settings` may help. A reached plan limit ends the turn with its window and when it resets.

## API-equivalent cost

A subscription is billed by plan, not per token, so by default every turn reports a cost of 0: pi shows tokens with no price, and a harness that sums `usage.cost` (the footer, `/session`, Gentle Shell's session price) shows 0. The pi models are declared at cost 0 and stay so.

Turn on **API-equivalent cost** in `/claude-settings` to see what the same tokens would cost through Anthropic's API. **It is an estimate, not what your subscription bills:** you still pay only the plan, and it is the list price, with no discounts, credits or Extra Usage settled into it.

- **How it is priced.** Each turn's `usage.cost` is its tokens at the API list price of the same model, from pi-ai's catalog (the `anthropic` provider's model with the same id: `claude-sonnet-5-5` here is `claude-sonnet-5-5` there), the way pi prices any Anthropic turn: input, output, cache read and cache write per million tokens, the catalog's long-context price tier when the turn is over its threshold, and a 1-hour cache write at twice the input price. The declared models keep cost 0, so only the usage of each turn is priced, after it.
- **Web tools too.** A `claude_web_search` or `claude_web_fetch` call is a Claude Haiku 5.5 turn on the plan, so with the setting on its usage is priced at Haiku 5.5's list price, as a conversation turn is (including the 1-hour part of the cache write, which Claude Code reports on the call's result), and the cost is added to the session totals like any other.
- **No match, no price.** A model the catalog does not list (a model this extension serves that pi-ai's catalog lacks, or a pi without the catalog) is not priced: its cost stays 0, and nothing fails. A test (`test/models.test.ts`) checks that every model this extension declares is in that catalog, so a model added without a price fails CI instead of showing cost 0 with the setting on. When the catalog itself cannot be read (an unexpected pi), the turn or call goes on at cost 0, the extension says so once per pi process with a warning, and reads the catalog again on the next turn, so it is priced as soon as it can be.
- **When it applies.** The setting is read again for every turn and every web call, so a change applies from the next one, with no restart; turns already reported keep the cost they had. Off (the default), or with the key missing from an older `settings.json`, the cost is 0 exactly as before.
