# Benchmark: this extension and the best-known pi provider for Claude Code

An offline, repeatable comparison of how pi-provider-claude and pi-claude-bridge talk to the Anthropic API when a conversation goes
through Claude Code. Everything runs in a real pi against a scripted API on `127.0.0.1`: no account, no network, no cost.

```sh
npm run bench                       # install, measure (5 repeats, short and long, both hosts, every scenario), write bench/results/<date>.{md,json}
BENCH_REPEATS=1 BENCH_SIZES=short BENCH_ONLY=ours npm run bench   # a quick look
BENCH_HOSTS=gentle-shell BENCH_SCENARIOS=abort,rounds npm run bench   # one host, some scenarios
node --test test/bench.test.ts test/bench/*.test.ts   # the metric calculations, the scenarios, the report, the sandbox, the wrapper, the hosts, pi's RPC client
npx tsc -p bench                    # typecheck the runner (npm run typecheck covers the test and the metrics)
```

Results: [`results/`](results/) (one Markdown report and one JSON file with every raw number, per date; a run with fewer than 5 repeats, one size, one host, some scenarios or some projects writes `<date>-partial.*` instead, which is not a result to keep).

## What it does

Every project and each of its settings (a *variant*) runs in two **hosts**, and in each host through five **scenarios**. A run starts a **real pi**
(1.10.0, in RPC mode) with only that project's extension loaded (`-e`), the same way in both hosts, against the scripted API.

### Hosts

| Host | Started as |
|---|---|
| `pi` | `pi --mode rpc -ne -e <project extension> --model <model>` |
| `gentle-shell` | `gentle-shell -- --mode rpc -ne -e <project extension> --model <model>`, the launcher of the npm package `gentle-pi` at the version in `.github/gentle-shell-version.json` |

Everything after `--` goes to pi, so the pi arguments are the same in both hosts. Gentle Shell runs the **same pi 1.10.0** (`GENTLE_SHELL_PI` is its entry file), in an
isolated, empty home that is a folder of the run (`GENTLE_SHELL_HOME`; the launcher gives it to pi as its agent folder, where the project's own settings are written too), and loads its own `gentle-pi`
package on top of the project's extension. It is installed like the projects (`npm install --ignore-scripts`, in a new folder).

The offline way (read in the launcher, `bin/gentle-shell.mjs` of `gentle-pi` 5.3.0): a launch on a home it never set up would provision it, which downloads the
companion packages. `GENTLE_SHELL_NO_AUTO_SETUP=1` is the launcher's own switch for that and turns it off, so nothing is fetched at run time, and the launcher's update
check does not run (it needs a bundled install and a terminal). The consequence: the Gentle Shell measured is the launcher and the `gentle-pi` package as installed, **not a fully provisioned
home** with its companion packages. What `gentle-pi` itself adds shows in the requests (its tools and system prompt: see the tables). How long its start takes is in the "pi ready" column.

### Scenarios

Each scenario is played once per run, in each host and for each variant, `BENCH_REPEATS` times. A run is **ok** when the scenario was played to its end: pi started with the project's model, its prompts
reached the scripted API and pi settled. What a run counts is the measurement, and a count that is not what one would want (a prompt that did not complete, a process still running) is a result, not a failed run.
A run that could not be played is a failed run, listed in the report with its reason and left out of every number; a cell that fails its first run is reported as not measured, with that reason.

1. **conversation**, twice, with a short and a long conversation:
   1. a first prompt; the scripted API answers with **two `read` tool calls in one answer** (a parallel tool call);
   2. pi runs both tools, and the results go back; the API answers in text;
   3. a follow-up prompt, answered in text;
   4. **pi is closed and started again** on the same session (`--continue`), and one more prompt is sent.

   That is four conversation requests: 1 first prompt, 2 tool results, 3 follow-up, 4 after the restart. *Short* is a prompt of one sentence
   and two files of 300 bytes; *long* adds 3 KB of text to each prompt, files of 40 KB each and 2 KB answers (a conversation of about 100 KB
   by the fourth request). The scripted answers are in `scenario.ts`. The other scenarios use the short size.
2. **email**: the first two prompts of the conversation. The made-up sign-in has an account email (`EMAIL` in `test/conformance/claude.ts`). Counted: the Messages requests the API captured, and how many of their
   bodies contain that email anywhere. Claude Code puts the email in front of the conversation unless the extension hides it; the number is for each setting (for ours, `claudeCodeContext` off and on).
3. **quit** and **abort**, the two ways to leave `claude` processes behind:
   - *quit*: the first two prompts, then pi is closed (its stdin ends, as pi's RPC documentation asks). Counted: the `claude` processes started, and how many of them
     were still running when pi had exited and 5 s later (looked up by pid in `/proc`; a zombie is not running).
   - *abort*: the scripted API streams the first words of an answer and holds it open (`hold` in `test/conformance/mock-api.ts`), so the turn is in the middle of its answer. After 2 s, or when pi has shown some
     text, pi is sent an RPC `abort`, then another prompt. Counted: whether pi had shown any text before the abort (Claude Code may hand pi nothing until an answer is whole, so this can be no while the API's answer is open), whether the abort
     settled, whether the next prompt completed (it ended normally with the scripted text), how it ended, the conversation `claude` processes started, and the processes still running 1 s after the abort settled, after the next prompt, and 5 s after pi exits.
4. **rounds**: one prompt whose answer asks for 8 `read` calls, one per answer, before it answers in text. Counted: the tool results that reached the API (the most in any request), the requests of the turn, whether every
   request of the turn still offered the `read` tool and the fewest tools any of them carried, whether the final text reached pi and how the turn ended, and the `claude` processes started from the prompt to the end of the turn (sessions and probes).

The scripted API is `test/conformance/mock-api.ts`, and the sign-in and the pinned binary come from `test/conformance/claude.ts`; the only change to the API for this is `hold`.
The scripted answers of the abort and rounds scenarios and their counts are in `scenarios.ts`.

### Metrics

| Metric | How it is calculated |
|---|---|
| Request bytes per turn | The request's `Content-Length` as the API received it, for each of the four conversation requests. |
| Common byte prefix between consecutive requests | The request is read in the order the prompt cache reads it: model and thinking setting, tools, system prompt, then each message, as compact JSON, **without `cache_control`** (those markers move from turn to turn). The number is how many leading bytes request *n* shares with request *n−1* of the conversation. |
| Share repeated | That prefix over the size of request *n* in the same order. Also: whether request *n* starts with the **whole** of request *n−1*, and if not, where they first differ (`tools`, `system`, `message N`). |
| `claude` processes started | A wrapper around the one Claude Code binary logs each start (its flag names, never their values). Processes that run a conversation (`sessions`) are counted apart from the ones that only ask something (`--version`, `auth status`: `probes`), in total and after the restart. |
| Time to the request | From sending the prompt to pi to the first conversation request arriving at the API (prompts 1, 3 and 4), and from the API's answer with the tool calls to the request that carries the results. Median and [min–max] over the repeats. |
| Account email in the bodies | The captured Messages request bodies that contain the sign-in's account email, over all the captured ones (email scenario). |
| `claude` processes still running | The processes the wrapper logged a start for (with the real binary's pid) whose `/proc/<pid>/stat` shows a state other than zombie or dead, when pi had exited and 5 s after (quit scenario), and at the steps of the abort scenario. Exits are not logged; the pid is the binary's own. |
| Rounds, tools offered | The `tool_result` blocks the last request of the turn carried, and whether every request of the turn (those whose history holds the scenario's prompt) offered the `read` tool (rounds scenario). |
| Auxiliary requests | Requests that are not the conversation's: no tools, or a few tokens (titles, quota checks). Counted apart and kept out of every other column. Other paths of the API (token counts and the like) are counted as "other API requests". |

The tables show a range when a count differs between repeats.
Each cell is run 5 times after one warm-up run per host that is thrown away (the first start of a 300 MB binary, of pi and of Gentle Shell reads them from disk).
The conversation counts as played only when exactly the four conversation requests above happened, in that order, and a tool round (the first
answered with tool calls, the second carrying a `tool_result`); email and quit need the first three of them, in that order.

### What it does not measure

- **No dollars**, no real prompt-cache hit rates, and none of the `usage` numbers in the answers: the scripted API makes those up.
- **A stable prefix is necessary but not sufficient for a cache read.** The API decides what it caches (minimum sizes, the markers, the
  one-hour or five-minute lifetime, how it reads a string against an equal list of blocks). A byte-identical prefix is the best an
  offline test can show; whether it is read from the cache is only visible on the real API.
- Answer quality, tool behaviour beyond these scenarios, streaming latency, memory, or anything about a real network: the API here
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
- **One Claude Code binary for all**: the pinned version (`CLAUDE_CODE_VERSION` in `src/env.ts`, written in the report) that this extension downloads and verifies (`src/binary.ts`). pi-claude-bridge is pointed at it with
  the setting it documents (`pathToClaudeCodeExecutable` in its settings), and ours finds it in its own data folder. It is a small script that logs the start, points `ANTHROPIC_BASE_URL` at the scripted API
  and runs the real binary. pi-claude-bridge carries its own copy of Claude Code in the Agent SDK; it is not used.
- Every project is loaded the same way, `-ne -e <entry file of the package>` (no other discovered extension), not through `pi install`, so that the
  install needs no network at run time. Nothing else of pi differs between projects. The `claude` wrapper logs the start (the time, the pid and the flag names) and then `exec`s the binary, so the binary runs as the process the project started: same pid,
  stdin, stdout, stderr and signals (SIGKILL included), as without the wrapper (`wrapper.ts`). Exits are not logged: processes are counted by pid, looked up in `/proc` when asked.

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

The projects and Gentle Shell are other people's code. They run with:

- a **made-up sign-in** (the files Claude Code reads, with tokens that are not real, from `fakeInstall`), a scratch `HOME`, scratch pi agent and Claude Code config
  folders, and an environment built from nothing: `PATH`, `HOME`, `TMPDIR`, `LANG`, the pi folders, and the proxy settings below. No `ANTHROPIC_*` variable, no token,
  nothing is inherited from the user's environment. `HTTP(S)_PROXY` points at a closed port and `NO_PROXY` is `127.0.0.1`.
- **bubblewrap**: the measuring half (`measure.ts`) runs with no network but loopback, a read-only view of the system, `/home`, `/root`, `/tmp`, `/var/tmp` and `/run` replaced by empty
  folders, and only the folders it needs mounted: this checkout, pi, Gentle Shell (`gentle-pi`), each project and the folder of the running `node` (read-only; so a node under a home folder, such as nvm or fnm, starts), a scratch output folder. The real `~/.claude`, `~/.pi`
  and `~/.gentle-shell` do not exist there. The install step, which needs the network, runs before it and with `--ignore-scripts`.
- Without bubblewrap only this checkout runs in the host `pi`; the other projects and the host `gentle-shell` are reported as not measured, unless you set `BENCH_UNSANDBOXED=1` (scratch `HOME` and a clean
  environment, but nothing stops code from reading an absolute path or opening a socket).

## Reproduce and check

Needs Node ≥ 22.19, npm, git, bubblewrap (`bwrap`; Linux) and a network for the install step only. A full run takes long (every cell starts pi several times in each host, and some scenarios wait 5 s on purpose): try a look first, `BENCH_REPEATS=1 BENCH_SIZES=short`.
The install folders are removed at the end unless `BENCH_KEEP=1`. These change the run:

| Setting | Values |
|---|---|
| `BENCH_REPEATS` | a positive whole number (default 5) |
| `BENCH_SIZES` | `short`, `long` or both (default both): the conversation's sizes |
| `BENCH_HOSTS` | `pi`, `gentle-shell` or both (default both) |
| `BENCH_SCENARIOS` | any of `conversation`, `email`, `quit`, `abort`, `rounds` (default all) |
| `BENCH_ONLY` | project ids: `ours`, `pi-claude-bridge`, `pi-claude-code` |
| `BENCH_UNSANDBOXED=1` | run third-party code without bubblewrap (see above) |

A value that is not valid stops the run before anything is installed, with one line on stderr and exit code 1. The JSON holds, per conversation run and per request, the bytes, the prefix and share, where a prefix ends, the times and
the `claude` starts, and for every other scenario the raw counts of each run (`scenarios`), so the tables can be recomputed: `node bench/report.ts bench/results/<date>.json`. It holds no absolute path (the runner refuses to write one).
Results written before the second host (`schema` 1) are read as the host `pi` with the conversation only.

| File | What |
|---|---|
| `run.ts` | `npm run bench`: installs pi, Gentle Shell and the projects, builds the sandbox, runs `measure.ts` and `probe.ts` in it, writes the results |
| `measure.ts` | runs each cell in each host through the scenarios against the scripted API, in the sandbox; the conversation itself |
| `session.ts` | one run's folders, sign-in, wrapper and environment, and pi started in a host |
| `hosts.ts` | the two hosts and the command that starts pi in each |
| `scenarios.ts` | the abort and rounds answers, the counts (email, rounds), the wrapper log's reader, the records |
| `scenario-runs.ts` | plays the email, quit, abort and rounds scenarios |
| `probe.ts` | the one diagnosis of a project that cannot be run through the scripted API |
| `options.ts` | `BENCH_REPEATS`, `BENCH_SIZES`, `BENCH_HOSTS` and `BENCH_SCENARIOS`, checked before anything is installed |
| `scenario.ts` | the conversation: the prompts, the two files, the scripted answers, and the check that a run played it |
| `sandbox.ts` | the bubblewrap command line |
| `wrapper.ts` | the `claude` wrapper that logs each start (one `printf` per line) and `exec`s the binary |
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
  a project does; the scenarios do not trigger a compaction or a branch, and the abort is one RPC `abort` in the middle of one held answer.
- Byte-exact prefixes are stricter than the API's own rules may be (for example, Claude Code writes its environment note as a list of blocks in the first
  request and as a string in the next ones, which ends the byte prefix there for every project; whether the API treats those as equal is not visible here).
- The setting pairs are the nearest documented ones, not equivalents (see above), and a project's other defaults (for example this extension's two web tools,
  `webTools` on) are left as they ship.
- The abort and rounds scenarios are exercised only by a real run: their scripted answers and counts have unit tests, but playing them against pi (`scenario-runs.ts`) has none.
- Gentle Shell is measured without its companion packages (see Hosts): what a fully provisioned home adds is not in the numbers.
- Versions and behaviour are those of the date in the file name. The projects change; re-run before quoting.
