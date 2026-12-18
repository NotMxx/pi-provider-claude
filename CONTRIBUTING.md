# Contributing

Thanks for helping. Bug reports, feature requests, documentation fixes and pull requests are all welcome.

## Before you start

- **A bug or an idea:** open an issue with the [issue forms](https://github.com/smugtoast/pi-provider-claude/issues/new/choose). Never paste credentials, the sign-in file or full conversations.
- **A question:** read the [docs](docs/README.md) and [Troubleshooting](docs/troubleshooting.md) first. If they do not answer, open a feature request and start its title with "Question:".
- **A security problem:** do not open an issue. Follow [SECURITY.md](SECURITY.md).
- **A large change:** open an issue first, so you do not spend time on something that will not be merged.

## Set up and check your change

You need Node.js 22.19 or later. The code is TypeScript that Node runs directly: there is no build step.

```sh
npm ci
npm run typecheck
npm test
```

`npm test` runs against fake Claude Code binaries and a fake npm registry. It never signs in and never downloads the real binary. A fresh run on Linux takes about two minutes.

Two checks are not part of `npm test`:

- `npm run conformance` runs the real pinned Claude Code binary against a scripted API on your machine. It downloads the binary (about 150 MB) once. Run it when your change touches how Claude Code is started or what it is sent.
- The Gentle Shell contract tests need an installed `gentle-pi`: see [Maintaining](docs/maintaining.md#gentle-shell-updates).

CI runs the typecheck, the tests, pi's oldest, dev and newest supported versions, the conformance suite, the Gentle Shell contract tests, and a lint of the workflows.

## Pull requests

- Keep one pull request to one change. Say what and why, and link the issue.
- Add or update tests that show the change works. Test the behavior a user sees, not the internals.
- Name a test file after what it tests, not after a review or a task. When a test must wait for something to happen, wait for it with `until()` from `test/fixtures/until.ts` instead of a fixed sleep; keep a sleep only where the test is about time passing or nothing happening.
- Update the docs and help text that describe the change.
- Write the title in the style of the history: `fix: ...`, `feat: ...`, `docs: ...`, `test: ...`, `ci: ...`, `chore: ...`.
- Fill in the pull request template.

Do not edit by hand what a script writes: the pinned Claude Code release (use `npm run pin-claude-code`), the pi versions in `.github/pi-versions.json`, and the sentences in [README.md](README.md) that those scripts rewrite. [Maintaining](docs/maintaining.md) explains them.

## AI-assisted contributions

They are welcome. Say so in the pull request, and say which tool and how you used it. You are responsible for what you send: understand every changed line, run it, and test it yourself. Reports and pull requests that nobody has read or run will be closed. Write issues in your own words.

## Documentation style

English, plain and factual. Say what it does and what you checked, with the version or date when a fact can change. No marketing language and no emoji.

## Conduct

Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).
