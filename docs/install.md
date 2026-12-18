# Install and first use

The short path is in the [README](../README.md#install). This page has the details.

## Platforms

| Platform | Status |
|---|---|
| Linux x64 and arm64 (glibc) | Stable. Claude Code's pinned binary is published for them and CI runs the tests on both. |
| macOS (arm64, x64) and Windows (x64, arm64) | Experimental. Claude Code publishes binaries for them, and support is being added for the 1.0 release candidates. The maintainer has not yet tested a real sign-in on either. |
| Linux with musl (for example Alpine) | Not supported: `/claude-login` says Claude Code is not available for the platform. |

Claude Code's packages for macOS and Windows exist on npm for the pinned release (checked 2026-12-16). "Experimental" refers to this extension's own support for them: the pin, the sign-in check and process handling.

## pi versions

Supported: pi 1.2.0 or later (earlier pi releases, including every one before 1.0, are no longer supported). The README names the newest pi the extension was tested with and the dev pi its types come from. Checked to load and run a turn with a tool call on 1.2.0, 1.3.0, 1.4.0 and 1.5.2, and on the newest tested pi. CI checks the oldest supported pi (1.2.0), the dev pi, and the newest tested pi on every change (`test/e2e/pi.test.ts`). The newest tested pi is kept current by a [canary that runs twice a day](maintaining.md#pi-updates). The versions CI uses are in `.github/pi-versions.json`.

When pi is older than that, the extension does not load and says so: see [Troubleshooting](troubleshooting.md).

## Install

From npm:

```sh
pi install npm:pi-provider-claude@next
gentle-shell install npm:pi-provider-claude@next
```

From git, a git URL or a local checkout:

```sh
pi install git:github.com/smugtoast/pi-provider-claude
pi install ./pi-provider-claude
```

npm follows the published releases: a version never changes once published, and `pi update --extensions` moves to a newer one. git follows `main`: `pi update --extensions` pulls every merged change, including the frequent new Claude Code pins, before they reach a release. A git source pinned to a tag or commit (`git:github.com/smugtoast/pi-provider-claude@v1.0.0-rc.1`) stays there. `/claude-status` shows which one you run on its `Plugin:` line: `from npm (releases)`, `from git: main @ <commit>`, or `from the folder <path>`.

In Gentle Shell, install it as a package, not with `-e`, so subagents load it too: see [Gentle Shell](gentle-shell.md).

## First use

1. Run `/claude-login`. It asks before downloading Claude Code (the sizes are in the README), then runs Claude Code's sign-in: open the URL it shows, and paste the code from the browser.
2. Pick a model of the `claude-subscription` provider, such as `claude-opus-5-5`.

Until you sign in, a turn on these models ends with an error that tells you to run `/claude-login`. Nothing downloads on its own.

When no model is set, pi takes the first one, `claude-opus-5-5`.

The models are `claude-opus-5-5`, `claude-fable-5-2`, `claude-fable-5-1`, `claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-fable-5`, `claude-opus-5` and `claude-sonnet-5`.

## Next

- Commands and settings: [Commands and settings](commands-and-settings.md).
- Something does not work: [Troubleshooting](troubleshooting.md).
- Where the files go: [Where data lives](data-and-privacy.md).
