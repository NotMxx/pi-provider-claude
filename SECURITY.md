# Security policy

## Report a vulnerability

Use GitHub's private vulnerability reporting: open the [Security tab](https://github.com/smugtoast/pi-provider-claude/security) and choose "Report a vulnerability", or go straight to the [report form](https://github.com/smugtoast/pi-provider-claude/security/advisories/new). Do not open a public issue or pull request for a vulnerability.

Include what you found, how to reproduce it, the version you ran (see [the bug form](.github/ISSUE_TEMPLATE/bug_report.yml) for what to list), and what an attacker could do. Never include your own credentials, the sign-in file or a full conversation.

This is a small project maintained by one person. The maintainer answers when they can, says whether the problem reproduces, and credits you in the fix if you want that. There is no promised date for a fix.

## What counts

Of most interest: anything that exposes the sign-in or other credentials, runs code the user did not ask for, writes outside the extension's data folder, or weakens the check of the downloaded Claude Code binary (its signature, integrity and size checks).

## Out of scope

- Vulnerabilities in Claude Code itself: report them to Anthropic through [its program](https://hackerone.com/4f1f16ba-10d3-4d09-9ecc-c721aad90f24/embedded_submissions/new).
- Vulnerabilities in pi or Gentle Shell: report them to those projects.
- Questions about Anthropic's terms: see [docs/terms.md](docs/terms.md).

## Supported versions

Only the latest release gets fixes.
