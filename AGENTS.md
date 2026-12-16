# AGENTS.md

Only what you cannot find out by reading the code. The rest is in [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/](docs/README.md).

## Commands

```sh
npm ci                  # Node 22.19 or later; TypeScript runs directly, there is no build
npm run typecheck       # tsc, no emit
npm test                # all tests, fake Claude Code and fake npm registry, about 2 minutes on Linux
node --test test/pin*.test.ts test/gentle-shell.test.ts   # the focused tests for the files below
npm run conformance     # real pinned Claude Code, downloads about 150 MB; only when startup or flags change
```

## Rules

- Never run `/claude-login`, sign in, or put a real token anywhere. Tests use fakes and need no account. Do not read or print the extension's data folder (`~/.pi/agent/pi-provider-claude`, or `$PI_PROVIDER_CLAUDE_DATA`): it holds the sign-in and conversations.
- Tests must keep their state in a temporary folder (`PI_PROVIDER_CLAUDE_DATA`), never in the real data folder.
- `README.md` holds sentences that scripts rewrite with a regular expression: `pinned Claude Code release (X.Y.Z)`, `about N MB, N MB on disk, on x64; N MB and N MB on arm64`, `the newest pi it was tested with, X.Y.Z` and `the dev pi its types come from, X.Y.Z`. Keep each exactly once, in that wording. The first two stay on different lines: a test counts the changed lines (`scripts/pin-claude-code.ts`, `scripts/pin-pi.ts`, `test/pin*.test.ts`).
- Do not edit the Claude Code pin (`CLAUDE_CODE_VERSION` in `src/env.ts`, `PINNED` in `src/binary.ts`) by hand. `npm run pin-claude-code` verifies the signature and integrity first.
- Do not edit `.github/workflows/` unless the task says so: the update App has no Workflows permission on purpose.
- Imports of local files end in `.ts`. Only erasable TypeScript syntax is allowed (no enums, no parameter properties): Node strips the types.
- Never log or write conversation text, prompts, tool results or the account email to the trace, a log or an error message. The trace holds metadata only.
- The Claude Code binary must stay unmodified, and requests must be made by Claude Code itself: no proxy, no direct calls to Anthropic from this code.
- Docs: English, plain, factual, no emoji. Change the help text and docs when you change a command, option or message.
- If you used an AI tool, say so in the pull request.
