# Benchmark: this extension and the best-known pi provider for Claude Code

An offline, repeatable comparison of how pi-provider-claude and pi-claude-bridge talk to the Anthropic API when a conversation goes
through Claude Code. Everything runs in a real pi against a scripted API on `127.0.0.1`: no account, no network, no cost.

```sh
npm run bench                       # install, measure (5 repeats, short and long), write bench/results/<date>.{md,json}
BENCH_REPEATS=1 BENCH_SIZES=short BENCH_ONLY=ours npm run bench   # a quick look
node --test test/bench.test.ts test/bench/*.test.ts   # the metric calculations, the scenario, the report, the sandbox, the wrapper, pi's RPC client
npx tsc -p bench                    # typecheck the runner (npm run typecheck covers the test and the metrics)
```

Results: [`results/`](results/) (one Markdown report and one JSON file with every raw number, per date; a run with fewer than 5 repeats, one size or some projects writes `<date>-partial.*` instead, which is not a result to keep).

## What it does

For each project and each of its settings (a *variant*) the runner starts a **real pi** (1.10.0, in RPC mode) with only that project's
extension loaded, and plays one scenario through it, twice, with a short and a long conversation:

1. a first prompt; the scripted API answers with **two `read` tool calls in one answer** (a parallel tool call);
2. pi runs both tools, and the results go back; the API answers in text;
3. a follow-up prompt, answered in text;
4. **pi is closed and started again** on the same session (`pi --continue`), and one more prompt is sent.

That is four conversation requests: 1 first prompt, 2 tool results, 3 follow-up, 4 after the restart. *Short* is a prompt of one sentence
and two files of 300 bytes; *long* adds 3 KB of text to each prompt, files of 40 KB each and 2 KB answers (a conversation of about 100 KB
by the fourth request). The scripted API is `test/conformance/mock-api.ts`, and the sign-in and the pinned binary come from
`test/conformance/claude.ts`, both imported and unchanged. The scripted answers are in `scenario.ts`.

### Metrics

| Metric | How it is calculated |
|---|---|
| Request bytes per turn | The request's `Content-Length` as the API received it, for each of the four conversation requests. |
| Common byte prefix between consecutive requests | The request is read in the order the prompt cache reads it: model and thinking setting, tools, system prompt, then each message, as compact JSON, **without `cache_control`** (those markers move from turn to turn). The number is how many leading bytes request *n* shares with request *n−1* of the conversation. |
| Share repeated | That prefix over the size of request *n* in the same order. Also: whether request *n* starts with the **whole** of request *n−1*, and if not, where they first differ (`tools`, `system`, `message N`). |
| `claude` processes started | A wrapper around the one Claude Code binary logs each start (its flag names, never their values). Processes that run a conversation (`sessions`) are counted apart from the ones that only ask something (`--version`, `auth status`: `probes`), in total and after the restart. |
| Time to the request | From sending the prompt to pi to the first conversation request arriving at the API (prompts 1, 3 and 4), and from the API's answer with the tool calls to the request that carries the results. Median and [min–max] over the repeats. |
| Auxiliary requests | Requests that are not the conversation's: no tools, or a few tokens (titles, quota checks). Counted apart and kept out of every other column. Other paths of the API (token counts and the like) are counted as "other API requests". |

Bytes were identical in every repeat of every cell in the 2026-12-16 run; the table shows a range if they ever differ.
Each cell is run 5 times after one warm-up run that is thrown away (the first start of a 300 MB binary reads it from disk).
A run counts as ok only when the scenario really happened: exactly the four conversation requests above, in that order, and a tool round (the first
answered with tool calls, the second carrying a `tool_result`). Any other run is a failed run, listed in the report with its reason and left out of every number.

### What it does not measure

- **No dollars**, no real prompt-cache hit rates, and none of the `usage` numbers in the answers: the scripted API makes those up.
- **A stable prefix is necessary but not sufficient for a cache read.** The API decides what it caches (minimum sizes, the markers, the
  one-hour or five-minute lifetime, how it reads a string against an equal list of blocks). A byte-identical prefix is the best an
  offline test can show; whether it is read from the cache is only visible on the real API.
- Answer quality, tool behaviour beyond this one round, streaming latency, memory, or anything about a real network: the API here
  answers in microseconds, so the times are the harness's own overhead only.
- Features: this is not a comparison of what each project can do. Each of them has things this scenario cannot see.

## The projects and their settings

| Project | Installed | Settings run |
|---|---|---|
| this checkout (pi-provider-claude) | the working tree | `claudeCodeContext` off (default), on |
| [pi-claude-bridge](https://github.com/elidickinson/pi-claude-bridge) | npm `pi-claude-bridge@0.13.3` | default (`systemPromptPreset` "claude_code": Claude Code's prompt, pi's appended); `systemPromptPreset: false` |
| [earendil-works/pi-claude-code](https://github.com/earendil-works/pi-claude-code) | git commit `d5b5e04c314d` (`npm ci`) | not measured (below) |

- *Nearest context setting*: ours is `claudeCodeContext`, which keeps Claude Code's own system prompt
  and adds pi's, or replaces it with pi's. pi-claude-bridge's `systemPromptPreset` does the same
  switch (the default keeps Claude Code's prompt; `false` does not).
- Every project is installed with `npm install --ignore-scripts` (or `npm ci --ignore-scripts` for a git commit) into **its own new folder under the OS
  temp folder**, and its exact version, `gitHead`, lockfile integrity and Agent SDK version are written in the JSON. pi itself is 1.10.0, installed the same way.
- **One Claude Code binary for all**: the pinned 2.1.348 that this extension downloads and verifies (`src/binary.ts`). pi-claude-bridge is pointed at it with
  the setting it documents (`pathToClaudeCodeExecutable` in its settings), and ours finds it in its own data folder. It is a small script that logs the start, points `ANTHROPIC_BASE_URL` at the scripted API
  and runs the real binary. pi-claude-bridge carries its own copy of Claude Code in the Agent SDK; it is not used.
- Every project is loaded the same way, `pi -ne -e <entry file of the package>` (no other extension, no pi built-ins), not through `pi install`, so that the
  install needs no network at run time. Nothing else of pi differs between projects.

### Not measured

- **earendil-works/pi-claude-code.** It runs Claude Code through a relay that it starts itself on 127.0.0.1, and the relay's upstream is fixed to
  `https://api.anthropic.com` (`src/claude-cli.ts:940`, `:989`; only its own tests change it), and an `ANTHROPIC_BASE_URL` in the environment is
  refused (`:564`). One diagnosis, run by `probe.ts` whenever this project is selected: with its documented setup and a `claude` that redirects nothing, 0 requests
  reach the scripted API (the relay fails with `getaddrinfo EAI_AGAIN api.anthropic.com`). With the redirect that every other project gets, the request
  does reach the scripted API but bypasses the relay, and the project then rejects the answer ("final response differs from its incremental stream"): that
  would not be a measurement of the project. This is a limit of an offline benchmark, not a verdict on the project.
- **Not included**: only the two best-known projects are compared with this one: pi-claude-bridge (npm, 320,676 downloads in the last month and 909 GitHub stars on 2026-12-17) and
  earendil-works/pi-claude-code (492 stars on the same date, git only, by pi's authors). Other projects are not measured, which says nothing about them.

## Isolation: third-party code runs here

The projects are other people's code. They run with:

- a **made-up sign-in** (the files Claude Code reads, with tokens that are not real, from `fakeInstall`), a scratch `HOME`, scratch pi agent and Claude Code config
  folders, and an environment built from nothing: `PATH`, `HOME`, `TMPDIR`, `LANG`, the pi folders, and the proxy settings below. No `ANTHROPIC_*` variable, no token,
  nothing is inherited from the user's environment. `HTTP(S)_PROXY` points at a closed port and `NO_PROXY` is `127.0.0.1`.
- **bubblewrap**: the measuring half (`measure.ts`) runs with no network but loopback, a read-only view of the system, `/home`, `/root`, `/tmp`, `/var/tmp` and `/run` replaced by empty
  folders, and only the folders it needs mounted: this checkout, pi, each project and the folder of the running `node` (read-only; so a node under a home folder, such as nvm or fnm, starts), a scratch output folder. The real `~/.claude`, `~/.pi`
  and `~/.gentle-shell` do not exist there. The install step, which needs the network, runs before it and with `--ignore-scripts`.
- Without bubblewrap only this checkout runs; the other projects are reported as not measured, unless you set `BENCH_UNSANDBOXED=1` (scratch `HOME` and a clean
  environment, but nothing stops code from reading an absolute path or opening a socket).

## Reproduce and check

Needs Node ≥ 22.19, npm, git, bubblewrap (`bwrap`; Linux) and a network for the install step only. `npm run bench` takes about ten minutes.
The install folders are removed at the end unless `BENCH_KEEP=1`. `BENCH_REPEATS` (a positive whole number), `BENCH_SIZES` (`short,long`), `BENCH_ONLY` (project ids: `ours`, `pi-claude-bridge`, `pi-claude-code`) and `BENCH_UNSANDBOXED=1` change the run. A repeat count or a size that is not valid stops the run before anything is installed, with one line on stderr and exit code 1. The JSON holds, per run and per request, the bytes, the prefix and share, where a prefix ends, the times and
the `claude` starts, so the tables can be recomputed: `node bench/report.ts bench/results/<date>.json`. It holds no absolute path (the runner refuses to write one).

| File | What |
|---|---|
| `run.ts` | `npm run bench`: installs, builds the sandbox, runs `measure.ts` and `probe.ts` in it, writes the results |
| `measure.ts` | runs each cell in a real pi against the scripted API, in the sandbox |
| `probe.ts` | the one diagnosis of a project that cannot be run through the scripted API |
| `options.ts` | `BENCH_REPEATS` and `BENCH_SIZES`, checked before anything is installed |
| `scenario.ts` | the prompts, the two files, the scripted answers, and the check that a run played the scenario |
| `sandbox.ts` | the bubblewrap command line |
| `wrapper.ts` | the `claude` wrapper that logs each start (one `printf` per line) |
| `projects.ts` | how each project is installed, loaded and set up, per variant |
| `metrics.ts` | the calculations (`test/bench.test.ts`; the other files have tests in `test/bench/`) |
| `pi-rpc.ts` | a small client for pi's RPC mode |
| `report.ts` | JSON to tables |

## Results

The tables are in [`results/`](results/), one Markdown report and one JSON file per run. This README holds no result numbers: they are quoted from there, with the date of the run.

## Limits

- One machine, one run per date (the CPU and OS are in the file's environment table). Times are not comparable across machines, and differences
  of tens of milliseconds between projects are within the spread of some cells.
- The scripted API answers instantly and with fixed text. Real answers (thinking blocks, long outputs, errors, retries, an Extra Usage notice) can change what
  a project does; this scenario never triggers a compaction, a branch or an abort, where projects differ most.
- Byte-exact prefixes are stricter than the API's own rules may be (for example, Claude Code 2.1.348 writes its environment note as a list of blocks in the first
  request and as a string in the next ones, which ends the byte prefix there for every project; whether the API treats those as equal is not visible here).
- The setting pairs are the nearest documented ones, not equivalents (see above), and a project's other defaults (for example this extension's two web tools,
  `webTools` on) are left as they ship.
- Versions and behaviour are those of the date in the file name. The projects change; re-run before quoting.
