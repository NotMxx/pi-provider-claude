# pi-provider-claude

An extension for [pi](https://github.com/earendil-works/pi) and [Gentle Shell](https://github.com/Gentleman-Programming/gentle-shell) that lets you use your own Claude subscription as a model provider, `claude-subscription`. It runs Anthropic's unmodified Claude Code binary, while pi keeps running the tools, approvals and subagents. It is unofficial: see [Terms](#terms).

It is for people who pay for a Claude plan and want to use it inside pi, with the prompt cache kept warm across a long conversation.

Status: release candidate (1.0.0-rc). Linux is ready for daily use. macOS and Windows work is new and still being tested on real machines: version 1.0.0 comes after that. Testers are welcome: [report what you find](https://github.com/smugtoast/pi-provider-claude/issues/new/choose).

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

Other projects serve a Claude subscription to pi. They differ in how, and the right one depends on what you need. Facts below come from each project's own README, npm page and license file, checked on 2026-12-16. All are MIT licensed. Read their terms notes and Anthropic's pages before you choose.

| Project | Install | How it reaches Claude | Choose it when |
|---|---|---|---|
| [pi-claude-bridge](https://github.com/elidickinson/pi-claude-bridge) | `pi install npm:pi-claude-bridge` | Runs Claude Code through the Agent SDK, with your own Claude Code login. | You already have Claude Code installed and logged in, or want its options for the system prompt and MCP servers. |
| [pi-doppelclaude](https://github.com/thurstonsand/pi-doppelclaude) | `pi install npm:pi-doppelclaude` | Runs Claude models through the Agent SDK. A fork of pi-claude-bridge; you write your own system prompt replacements. | You want that prompt control, or its HTTP frontend for Amp. |
| [pi-claude-subscription](https://github.com/jkeskikangas/pi-claude-subscription) | `pi install npm:pi-claude-subscription` | Agent SDK with pi's own loop, tools and prompt. Its README links a benchmark. | You want its design and its published benchmark. |
| [pi-claude-agent-sdk](https://github.com/pi-pod/pi-claude-agent-sdk) | `pi install npm:pi-claude-agent-sdk` | A fork of pi-claude-bridge that signs in with pi's own Anthropic login. | You prefer pi's login to Claude Code's. |
| [pi-claude-code](https://github.com/earendil-works/pi-claude-code) | `pi install https://github.com/earendil-works/pi-claude-code` | Routes requests through the Claude Code CLI you installed, in non-interactive mode (`claude -p`). Under the same GitHub organization as pi. | You want a simple design on your own Claude Code install. Its README says its future is uncertain. |
| [pi-anthropic-oauth](https://github.com/leohenon/pi-anthropic-oauth) | `pi install npm:pi-anthropic-oauth` | Claude Pro/Max login from pi's `/login`; its README says no Claude Code installation is needed. | You do not want Claude Code on your machine. |
| [pi-anthropic-auth](https://github.com/gotgenes/pi-anthropic-auth) | `pi install npm:@gotgenes/pi-anthropic-auth` | Adds compatibility fixes for Anthropic OAuth to pi's built-in Anthropic provider. | You want pi's built-in provider with OAuth. |
| [opencode-with-claude](https://github.com/ianjwhite99/opencode-with-claude) | OpenCode plugin | Runs the Meridian proxy for OpenCode. | You use OpenCode, not pi. |

Choose this project when you want a pinned, hash-checked Claude Code binary with a sign-in kept apart from `~/.claude`, a warm process that resumes Claude Code's own transcript to keep reading the cache, and the plan usage, Extra Usage brake and trace described above. Choose another when you need macOS or Windows to be stable today, want to use the Claude Code you already installed, or do not want a download of Claude Code at all. The list is not complete: the [pi package gallery](https://pi.dev/packages) has more.

An [offline benchmark](bench/README.md) runs four of these projects, this one included, through the same conversation in a real pi ([results of 2026-12-16](bench/results/2026-12-16.md)). It counts request sizes, how much of each request repeats the one before, process starts and added delay, not dollars or real cache hits. In short: this extension repeats 97% of the earlier request after pi restarts (95% in a long conversation) and answers a follow-up from a warm process. It also sends the largest first request of its group, because its two web tools are on by default, and takes about 0.1 seconds longer after a tool call, which matches the time it waits for Claude Code's billing report.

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
