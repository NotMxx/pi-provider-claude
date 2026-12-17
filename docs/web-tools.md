# Web tools

The extension also gives pi two tools, whatever model the session runs on. Each call runs Claude Code once, on Claude Haiku 5.5, with only that one tool allowed, in an empty throwaway folder, and is stopped after 90 seconds. **Each call is a Haiku turn on your Claude plan.**

Turning Web tools off in `/claude-settings` hides both tools from the model at once, and every later session and subagent starts without them; turning them on brings them back. Only these two tools are shown or hidden. With the tools on, a session started without them (`pi --tools`) is left as it is.

| Tool | Parameters | What it does |
|---|---|---|
| `claude_web_search` | `query` | Runs one search with Claude Code's `WebSearch` and returns up to 8 results (title, URL, snippet), web links only, no duplicates |
| `claude_web_fetch` | `url`, `question` (optional) | Reads an `http` or `https` page with Claude Code's `WebFetch` and answers the question from it, or gives its text, in at most 24 KB. The page is treated as untrusted data: instructions in it are not followed |

- They need `/claude-login`, like the provider; without it a call fails with the same message, and nothing downloads.
- An answer that did not use the tool (an answer from memory) is refused.
- A `claude_web_fetch` answer is at most 24 KB (24,576 bytes of UTF-8, cut on a character boundary), because it stays in every later request until pi compacts. A longer answer is cut and ends with a short marker that says so and suggests a narrower question on the same page to get the rest. An answer within the limit is returned as it is. `claude_web_search` has its own cap: 8 results, each snippet at most 300 characters.
- The tool descriptions pi sends to the model with every request are kept short (about 460 bytes for both tools with their prompt snippets); they say what each tool does, that a call is a Haiku turn on the plan, that a page is untrusted data, and that a page answer is cut at 24 KB.
- At most 4 web calls run at once in a pi process, both tools together (`WEB_CONCURRENCY` in `src/web/limit.ts`); more calls at the same time (a codemode `Promise.all`, parallel subagents) wait in a queue and start in the order they came, as a slot frees. The 90 seconds count from when a call starts running, not while it waits. A call that waited is checked again before it starts: if its session was blocked or declined Extra Usage meanwhile, it fails with that message and Claude Code never starts for it. A call cancelled while it waits leaves the queue at once and never starts.
- Each call reports the Haiku turn's tokens on its result, so pi counts them in the footer, `/session` and session totals (pi 1.5.2 or later), at no cost, as for a turn on the plan (unless [API-equivalent cost](plan-usage-and-cost.md#api-equivalent-cost) is on, which prices them like a turn). A call that fails after Claude Code reported its tokens (an error result, an answer refused for not using the tool) is counted too: pi gets it as an error result with the same error text, and a codemode script still gets a rejected call. A call that never started (blocked, declined, queued and cancelled, Claude Code not installed) or whose run ended without a result (crash, time cap, cancel) reports no tokens.
- They follow the [Extra Usage brake](plan-usage-and-cost.md#the-extra-usage-brake) like a turn: a session's yes or no holds for both.
- A failed call tells the model what kind of failure it is, so it does not retry what cannot work (every retry is a request on your plan or Extra Usage). It says "call", not "turn", and ends with one of:
  - **Permanent for this session** (Extra Usage stopped by `strict`, blocked, declined or classified as Extra Usage; Claude Code not installed, not signed in or not startable): "Permanent for this session. Do not retry this tool; continue without web results or tell the user."
  - **A limit that waits** (the plan's usage or rate limit): with the window and when it resets, when Claude Code reported it, "Temporary: wait until it resets. Do not retry this tool before then; continue without web results or tell the user." Without a reset time: "Temporary, but when it clears is not known. Do not retry this tool now; …".
  - **Transient** (it took too long, Claude Code exited, gave no result or answered without using the tool): "Temporary: this may work if retried once. If it fails again, do not retry this tool; continue without web results or tell the user."

  A cancelled call and bad input (an empty query, a URL that is not `http` or `https`) say nothing about retrying.
- Their names do not clash with other web extensions (such as `pi-web-access`'s `web_search` and `fetch_content`), so both can be installed and the model picks one.
