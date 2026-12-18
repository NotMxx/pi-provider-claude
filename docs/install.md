# Install and first use

Install with one command, run `/claude-login` once (it asks before it downloads Claude Code), then pick a `claude-subscription` model. You need Node.js 22.19 or later, pi 1.2.0 or later (or Gentle Shell), and a Claude subscription plan. Linux is the stable platform; macOS and Windows are experimental. The README has the short path ([Install](../README.md#install)); this page has the details.

## Install

| | From npm (releases) | From git (`main`) |
|---|---|---|
| pi | `pi install npm:pi-provider-claude@next` | `pi install git:github.com/smugtoast/pi-provider-claude` |
| Gentle Shell | `gentle-shell install npm:pi-provider-claude@next` | `gentle-shell install git:github.com/smugtoast/pi-provider-claude` |

A local checkout works too: `pi install ./pi-provider-claude`. In Gentle Shell, install it as a package, not with `-e`, so subagents load it too: see [Gentle Shell](gentle-shell.md).

**Two channels.** npm follows the published releases: a version never changes once published, and `pi update --extensions` (in Gentle Shell, `gentle-shell update`) moves to a newer one. git follows `main`: `pi update --extensions` pulls every merged change, including the frequent new Claude Code pins, before they reach a release; each change passed the required CI checks. A git source pinned to a tag or commit (`git:github.com/smugtoast/pi-provider-claude@v1.0.0-rc.1`) stays there. `/claude-status` shows which one you run on its `Plugin:` line: `from npm (releases)`, `from git: main @ <commit>`, or `from the folder <path>`.

## First use

1. Run `/claude-login`. It asks before downloading Claude Code (the sizes are below), then runs Claude Code's sign-in: open the URL it shows, and paste the code from the browser.
2. Pick a model of the `claude-subscription` provider, such as `claude-opus-5-5` (the one pi takes when no model is set).

Until you sign in, a turn on these models ends with an error that tells you to run `/claude-login`. Nothing downloads on its own.

The models are `claude-opus-5-5`, `claude-fable-5-2`, `claude-fable-5-1`, `claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-fable-5`, `claude-opus-5` and `claude-sonnet-5`.

## Platforms

| Platform | Status | Download | On disk |
|---|---|---|---|
| Linux x64 (glibc) | Stable | 155 MiB | 305 MiB |
| Linux arm64 (glibc) | Stable | 159 MiB | 327 MiB |
| macOS arm64 | Experimental | 150 MiB | 317 MiB |
| macOS x64 | Experimental | 149 MiB | 297 MiB |
| Windows x64 | Experimental | 158 MiB | 307 MiB |
| Windows arm64 | Experimental | 158 MiB | 325 MiB |
| Linux with musl (for example Alpine) | Not supported | | |

- **What "stable" and "experimental" mean.** CI runs the tests and `npm run smoke` (the extension on the real pinned Claude Code binary, against a scripted API with a made-up token) on all six systems above, and the full conformance suite on both Linux ones. "Experimental" is this extension's own support for macOS and Windows: the pin, the sign-in check and process handling. The maintainer has not yet tested a real sign-in on either, and nothing in CI reads a credentials file or the macOS Keychain.
- **The sizes** are the pinned Claude Code release's (2.1.352) npm package for the system, from `src/binary.ts`: the download is the package's size and "on disk" its unpacked size, both from npm's registry, in MiB (1 MiB = 1,048,576 bytes) rounded as the download question shows them (that question writes "MB"). The unpacked size is of the whole package; the size of the binary file alone is not recorded. A new pin changes them.
- **musl** (Alpine): `/claude-login` says Claude Code is not available for the platform.
- Claude Code's packages for macOS and Windows exist on npm for the pinned release (checked 2026-12-16).

## pi versions

Supported: pi 1.2.0 or later (earlier releases, including every one before 1.0, are not). CI runs a real pi that loads the extension and runs a turn with a tool call on the oldest supported pi (1.2.0), the dev pi its types come from and the newest tested pi (`test/e2e/pi.test.ts`); the versions are in `.github/pi-versions.json`, and a [canary that runs twice a day](maintaining.md#pi-updates) keeps the newest current. The README names them.

A pi older than 1.2.0 does not load the extension and says so: see [Troubleshooting](troubleshooting.md).

## Next

[Commands and settings](commands-and-settings.md), [Troubleshooting](troubleshooting.md), [Where data lives](data-and-privacy.md).
