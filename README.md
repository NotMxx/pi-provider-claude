# pi-provider-claude

Use your own Claude subscription in [pi](https://github.com/earendil-works/pi) and [Gentle Shell](https://github.com/Gentleman-Programming/gentle-shell), through Anthropic's unmodified Claude Code. It adds the `claude-subscription` provider; pi keeps running the tools, approvals and subagents. Unofficial: see [Terms](#terms).

Status: release candidate (1.0.0-rc). Linux is ready for daily use; macOS and Windows are experimental until they are tested on real machines. [Report what you find](https://github.com/smugtoast/pi-provider-claude/issues/new/choose).

## Why this one, measured

Every number below comes from one offline [benchmark](bench/README.md) run on 2026-12-18: the same conversation, the same Claude Code (2.1.352) and a scripted API, in pi 1.10.0 and in Gentle Shell 5.3.0, 5 runs each, medians. It compares this extension with [pi-claude-bridge](https://github.com/elidickinson/pi-claude-bridge) 0.13.3, the most downloaded project of its kind on npm (320,676 downloads in the month to 2026-12-17), both with their default settings. Full tables: [results of 2026-12-18](bench/results/2026-12-18.md).

| | This extension | pi-claude-bridge |
|---|---|---|
| Requests that carried your account email | **0 of 3** | 3 of 3 |
| Follow-up prompt to the API, pi / Gentle Shell | **28 ms / 46 ms** | 180 ms / 225 ms |
| First request, pi | **8.3 KB** | 12.8 KB |
| Claude Code conversation processes for one conversation with a pi restart | **2** | 3 |
| pi ready to take a prompt, pi | **2.02 s** | 2.20 s |

- **Your email stays out of the prompt.** By default Claude Code's own context is off, and no request carried the account's email. Turning that context on sends it, as it does for the other project in both of its settings.
- **Follow-ups start sooner.** One Claude Code process stays warm per conversation, so the next prompt reaches the API about 6 times sooner in pi and 5 times in Gentle Shell.
- **A smaller first request by default.** pi's system prompt replaces Claude Code's. With Claude Code's prompt turned off in pi-claude-bridge too (`systemPromptPreset: false`), both send about 8.2 to 8.3 KB.

The same in both, in both shells: the share of a request that repeats the one before after pi restarts (97 to 98% in a short conversation and 95% in a long one, in pi; the precondition for a prompt-cache read), no Claude Code process left after pi quits, a turn aborted mid-answer followed by a prompt that completes, and 8 tool calls in one turn with the tools offered every time.

Where this extension is slower or bigger, measured the same way:

- **After a tool call**, in the 2026-12-18 benchmark the request with the results reaches the API in 177 ms against 55 ms in pi (213 against 87 in Gentle Shell). Those figures are from before the extension stopped waiting a fixed 100 ms after a turn that calls tools: it now asks Claude Code a question and goes on at the answer, which Claude Code writes after its billing report, so a request billed to Extra Usage can still be stopped before more follow, and keeps 100 ms as the longest wait (see [Plan usage and cost](docs/plan-usage-and-cost.md)). Measured on the real Claude Code against a scripted API, 30 tool rounds each, alternating the two versions, the time from the end of the tool call to the next request fell from a median of 113 ms to 18 ms; the benchmark has not been run again since.
- **The first prompt** reaches the API in 245 ms against 200 ms in pi. In Gentle Shell it is the other way: 244 against 269.
- **One `claude --version` check** on the first start of a binary, none after; the other project runs none.
- **A Claude Code process stays running between turns** of an open conversation: that is what makes follow-ups fast. It exits with pi.

Also, not compared in the benchmark:

- A pinned Claude Code release, downloaded from npm after you agree and checked against a pinned hash.
- A sign-in kept apart from your `~/.claude`.
- Plan usage in `/claude-status`, pi's footer and Gentle Shell's usage panel.
- A question before a request is billed to Extra Usage.
- Two web tools on the same sign-in.
- Idle compaction before the 1-hour cache expires.
- A trace of why cache reads drop.

## Requirements

- Node.js 22.19 or later.
- pi 1.2.0 or later, or Gentle Shell. Recommended: the newest pi it was tested with, 1.10.0. CI also runs the oldest supported pi (1.2.0) and the dev pi its types come from, 1.10.0.
- A Claude subscription plan that you can sign in to with Claude Code.
- Network access to the npm registry, once, to download Claude Code.
- Platform: Linux x64 or arm64 (glibc) is stable. macOS and Windows are experimental: see [docs/install.md](docs/install.md#platforms).

`/claude-login` downloads Claude Code once, after you say yes:
about 155 MB, 305 MB on disk, on x64; 159 MB and 327 MB on arm64.

## Install

Run the one command for your shell:

| | From npm | From git |
|---|---|---|
| pi | `pi install npm:pi-provider-claude@next` | `pi install git:github.com/smugtoast/pi-provider-claude` |
| Gentle Shell | `gentle-shell install npm:pi-provider-claude@next` | `gentle-shell install git:github.com/smugtoast/pi-provider-claude` |

`@next` is the npm tag of the release candidates.

The two columns are two channels:

- **npm: releases.** Each published version is fixed and checked before release. A new one (the next rc, then 1.0.x) arrives with `pi update --extensions`.
- **git: main.** You get every change merged into `main` as soon as `pi update --extensions` runs, including the frequent new Claude Code pins. Each change passed the required CI checks, but has not been through a release yet.

`/claude-status` names the channel you run, for example `Plugin: pi-provider-claude 1.0.0-rc.1 from npm (releases)` or `from git: main @ 0123456`.

Install it as a package in Gentle Shell, not with `-e`, so subagents load it too.

## First use

In pi (or Gentle Shell):

1. Run `/claude-login`. It asks before it downloads Claude Code, then runs Claude Code's own sign-in: open the URL it shows and paste the code from the browser.
2. Pick a model of the `claude-subscription` provider, such as `claude-opus-5-5`, with `/model`.

```text
/claude-login        sign in (asks before the download)
/model               choose claude-subscription / claude-opus-5-5
/claude-status       version, signed in or not, plan usage, settings
```

To run one prompt without the interface:

```sh
pi --model claude-subscription/claude-opus-5-5 -p "read package.json and summarize it"
```

Until you sign in, a turn ends with an error that tells you to run `/claude-login`. Nothing downloads on its own.

## Install with a coding agent

Paste this into your coding agent. The agent checks first and installs only after you say yes. You sign in yourself.

```text
Install the pi extension pi-provider-claude for me. Do not change anything until I agree.

1. Check these requirements and tell me which are missing: Node.js 22.19 or later
   (node --version); pi 1.2.0 or later or Gentle Shell (which one I use and its
   version); Linux x64 or arm64 (macOS and Windows are experimental); about 300 MB
   of free disk space.
2. Show me the one command you will run, and wait for my answer. It is either
     pi install npm:pi-provider-claude@next
   or, for Gentle Shell,
     gentle-shell install npm:pi-provider-claude@next
3. After I say yes, run only that command and tell me whether it worked.
4. Then tell me to start pi (or Gentle Shell) and run /claude-login myself. Do not
   run /claude-login, do not sign in to anything for me, and never ask me for a
   token, password or code. I do the sign-in in my browser.
5. Do not edit any other file or setting.
```

## What it does

- Serves Claude models (Opus, Fable, Sonnet, Haiku) to pi through one warm Claude Code process per conversation, so the prompt cache keeps being read. A new process resumes Claude Code's own transcript of the conversation. [How it works](docs/how-it-works.md)
- pi runs every tool: Claude Code's own tools are off and pi's tools reach Claude through an in-process MCP bridge. pi's approvals, extensions and subagents apply.
- Adds two web tools, `claude_web_search` and `claude_web_fetch`, that use Claude Code's own web search and fetch on the same sign-in. [Web tools](docs/web-tools.md)
- Summarizes a long conversation left idle shortly before its 1-hour prompt cache expires, without writing the cache again. [Idle compaction](docs/idle-compaction.md)
- Shows plan usage in `/claude-status`, in pi's footer and in Gentle Shell's usage panel, and asks before a request is billed to Extra Usage. [Plan usage and cost](docs/plan-usage-and-cost.md)
- Uses a pinned Claude Code release (2.1.352) from the npm registry, checked against a pinned hash.
- Keeps your sign-in in a folder of its own, separate from your `~/.claude`. [Where data lives](docs/data-and-privacy.md)

## Commands

| Command | What it does |
|---|---|
| `/claude-login` | Downloads the pinned Claude Code after you say yes, then signs you in. |
| `/claude-logout` | Signs out and removes the extension's login and everything it kept per conversation. |
| `/claude-status` | Claude Code's version, whether you are signed in, plan usage, settings and data folder. |
| `/claude-settings` | A menu of the settings below. |
| `/claude-trace` | Summarizes this session's [diagnostic trace](docs/diagnostics.md): cache reads and why they dropped. |

Details: [Commands and settings](docs/commands-and-settings.md).

## Main settings

Set in `/claude-settings`. They apply from the next Claude turn unless the page says otherwise.

| Setting | Default | Values and effect |
|---|---|---|
| Claude Code context | off | Off: pi's system prompt replaces Claude Code's. On: Claude Code keeps its own and pi's is added after it. |
| Extra usage | ask | `ask`, `strict` or `allow`: what happens when a request is billed to Extra Usage instead of your plan. |
| Web tools | on | Whether the model sees the two web tools. Each call is a Haiku turn on your plan. |
| Context window | 400K | `400K` or `1M`: the window the models declare, which pi compacts near. |
| Idle compaction | 200K | `off`, `100K`, `200K` or `300K`: the context size from which an idle conversation is summarized. |
| Trace | off | Records why cache reads drop, as metadata only. `PI_PROVIDER_CLAUDE_TRACE=1` turns it on too. |
| API-equivalent cost | off | Shows what the tokens would cost at API list price. An estimate, not what your plan bills. |

## Terms

This is an unofficial extension. It is not made or endorsed by Anthropic or by pi's authors. This section is a summary, not legal advice: [docs/terms.md](docs/terms.md) has the sources. Read Anthropic's pages yourself, and check them again from time to time.

- Use it only with your own Claude subscription, for your own work. Do not use it to serve other people through your subscription, or to share or resell access to it.
- Anthropic's policy can change, and Anthropic says it may enforce its restrictions "without prior notice".
- What it counts against today (pages read on 2026-12-16): Anthropic's Help Center page (updated 2026-10-30) says that "Claude Agent SDK, claude -p, and third-party app usage still draw from your subscription limits", and that the announced changes to that are paused: "For now, nothing has changed." This extension runs Claude Code with `claude -p`, so its turns count against your plan's limits.
- Anthropic's legal and compliance page does not prevent "an end user from signing in to the unmodified Claude Code binary with their own Claude subscription", and says plan limits "assume ordinary, individual usage of Claude Code and the Agent SDK".
- You sign in through Claude Code's own login. The extension only checks that a login is there and when it expires; it never copies, shows or forwards your credentials, and there is no proxy: Claude Code talks to Anthropic itself.

## Similar projects

Two well-known projects serve a Claude subscription to pi in other ways. Facts below come from their own READMEs, checked on 2026-12-16; both are MIT licensed. Read their terms notes and Anthropic's pages before you choose.

| Project | How it reaches Claude | Choose it when |
|---|---|---|
| [pi-claude-bridge](https://github.com/elidickinson/pi-claude-bridge) (`pi install npm:pi-claude-bridge`) | Runs Claude Code through the Agent SDK, with your own Claude Code login. | You already have Claude Code installed and logged in, or want its options for the system prompt and MCP servers. |
| [pi-claude-code](https://github.com/earendil-works/pi-claude-code) (`pi install https://github.com/earendil-works/pi-claude-code`) | Routes requests through the Claude Code CLI you installed, in non-interactive mode (`claude -p`). Under the same GitHub organization as pi. | You want a simple design on your own Claude Code install. Its README says its future is uncertain. The benchmark could not measure it offline: its requests go only to api.anthropic.com. |

Choose another project when you need macOS or Windows to be stable today, want to use the Claude Code you already installed, or do not want a download of Claude Code at all. The [pi package gallery](https://pi.dev/packages) lists more.

## Documentation

| I want to... | Read |
|---|---|
| Install, check platforms and pi versions | [docs/install.md](docs/install.md) |
| Use Gentle Shell, its usage panel and subagents | [docs/gentle-shell.md](docs/gentle-shell.md) |
| Know the commands and settings | [docs/commands-and-settings.md](docs/commands-and-settings.md) |
| See plan usage, Extra Usage and cost | [docs/plan-usage-and-cost.md](docs/plan-usage-and-cost.md) |
| Use or turn off the web tools | [docs/web-tools.md](docs/web-tools.md) |
| Understand idle compaction | [docs/idle-compaction.md](docs/idle-compaction.md) |
| Understand the prompt cache | [docs/how-it-works.md](docs/how-it-works.md) |
| Find out why cache reads dropped | [docs/diagnostics.md](docs/diagnostics.md) |
| Know where files live and what is handled | [docs/data-and-privacy.md](docs/data-and-privacy.md) |
| Fix a problem | [docs/troubleshooting.md](docs/troubleshooting.md) |
| Read the terms and sources | [docs/terms.md](docs/terms.md) |
| Maintain updates and tests | [docs/maintaining.md](docs/maintaining.md) |

## Contributing

Bug reports, feature requests and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems privately: see [SECURITY.md](SECURITY.md). Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md). Coding agents: [AGENTS.md](AGENTS.md).

## License

MIT. See [LICENSE](LICENSE).
