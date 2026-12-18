# Terms and policy

This extension is unofficial and for your own use: it runs Anthropic's unmodified Claude Code with your own subscription, and each turn counts against your plan's usage limits. This page helps you read Anthropic's rules before you use it. It is not legal advice, and it is not Anthropic's word: read the sources yourself, and check them again from time to time, because the rules have changed during 2026 and can change again.

## What this project is

- Unofficial. It is not made, endorsed or supported by Anthropic or by pi's authors.
- For individual use with your own Claude subscription, for your own work.
- Not for serving other people through your subscription, and not for sharing or reselling access to it.
- It runs Anthropic's own Claude Code binary, unmodified, in its non-interactive mode (`claude -p`), and you sign in through Claude Code's own login. How it handles files and credentials: [Where data lives, and what the extension handles](data-and-privacy.md#credentials-and-network).
- It uses no API key and no API credits. It signs in with your subscription, and Claude Code gets a minimal environment that does not pass on `ANTHROPIC_API_KEY` or any other key (`src/env.ts`). The API credits below are Anthropic's, for runs with an API key from a Console organization; this extension never makes such a run.

## What Anthropic says

Read on 2026-12-16.

### The Help Center: "Use the Claude Agent SDK with your Claude plan"

<https://support.claude.com/en/articles/15036540>, shown as updated on 2026-10-30.

- Update of June 15, 2026: "We’ve paused the previously-announced changes to Claude Agent SDK usage. For now, nothing has changed: Claude Agent SDK, claude -p, and third-party app usage still draw from your subscription limits."
- Update of October 7, 2026: Claude Max, Ultra and Team plans include monthly API credits. They cover the Claude API, Claude Managed Agents, and the Claude Agent SDK and `claude -p` when you run them with an API key from your linked Claude Console organization. The page adds: "Nothing changes for your plan: when you’re signed in with your Claude plan, the Claude Agent SDK and claude -p still draw from your subscription limits."

What it means here, today: a turn of this extension is Claude Code run with `claude -p` on your subscription sign-in, so it counts against your plan's usage limits, like the page says. (Anthropic can also bill a request to Extra Usage instead of the plan; the extension asks you first by default: see [the Extra Usage brake](plan-usage-and-cost.md#the-extra-usage-brake).) Anthropic says it paused changes it had announced for that usage; if they return, how this use is billed may change. The extension shows what Claude Code reports about your plan windows: see [Plan usage](plan-usage-and-cost.md).

### Claude Code docs: "Legal and compliance"

<https://code.claude.com/docs/en/legal-and-compliance>. The page shows no date; the quotes below are from the version read on 2026-12-16.

- It does not prevent "an end user from signing in to the unmodified Claude Code binary with their own Claude subscription".
- "Advertised usage limits for Pro, Max, and Ultra plans assume ordinary, individual usage of Claude Code and the Agent SDK."
- "Anthropic does not permit third-party developers to offer Claude.ai login into their own applications, or to route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users." Developers also "may not collect, store, or intermediate Claude.ai credentials or session tokens".
- "Anthropic reserves the right to take measures to enforce these restrictions and may do so without prior notice."
- Claude Code use for Free, Pro, Max and Ultra users is subject to Anthropic's [Consumer Terms of Service](https://www.anthropic.com/legal/consumer-terms).

## What you should check yourself

- That your own use fits those pages and the Consumer Terms of Service. This project cannot say that for you.
- The Help Center page above, from time to time: it is where Anthropic announces changes to what counts against a plan. The maintainer is notified when it or the terms change (see [Anthropic policy changes](maintaining.md#anthropic-policy-changes)), but that is no substitute for reading it yourself.
