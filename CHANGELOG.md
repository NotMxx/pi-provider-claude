# Changelog

## [1.0.0-rc.2](https://github.com/smugtoast/pi-provider-claude/compare/v1.0.0-rc.1...v1.0.0-rc.2) (2026-12-18)


### Features

* name the install channel (npm releases, git main, or a folder) in /claude-status ([#69](https://github.com/smugtoast/pi-provider-claude/issues/69)) ([13380a7](https://github.com/smugtoast/pi-provider-claude/commit/13380a74d1bfab0ac51770a8e16b6d32aaa17d74))
* **trace:** /claude-trace explains cache breaks, new processes, call times and the plan ([#82](https://github.com/smugtoast/pi-provider-claude/issues/82)) ([9d03858](https://github.com/smugtoast/pi-provider-claude/commit/9d038580e2c83bde38a530db9a5f5fd1367fc288))
* **trace:** phase times, one-shot marks, process age and memory, and an extra-usage event ([#79](https://github.com/smugtoast/pi-provider-claude/issues/79)) ([999e7a7](https://github.com/smugtoast/pi-provider-claude/commit/999e7a7490baa9d6a6cae5edd288870b3efc4a01))


### Bug Fixes

* **bench:** see the first words in pi's message_update text delta ([#73](https://github.com/smugtoast/pi-provider-claude/issues/73)) ([09a5100](https://github.com/smugtoast/pi-provider-claude/commit/09a5100c5010558c2fad5449fe30199b9554cb50))
* **provider:** let large pi tool results reach the model whole ([#77](https://github.com/smugtoast/pi-provider-claude/issues/77)) ([585d6f6](https://github.com/smugtoast/pi-provider-claude/commit/585d6f60bae7d28c186a916771e491337a35f973))


### Performance Improvements

* **binary:** concurrent callers in one pi share one record of the binary's use ([#80](https://github.com/smugtoast/pi-provider-claude/issues/80)) ([79462b7](https://github.com/smugtoast/pi-provider-claude/commit/79462b758955e1d6c1776102146437b39efe5ea8))
* keep the answer of claude --version for a binary file across pi starts ([#67](https://github.com/smugtoast/pi-provider-claude/issues/67)) ([8bd8bc4](https://github.com/smugtoast/pi-provider-claude/commit/8bd8bc45d730730b76f98f5af76e39d2c9f3898b))
* **provider:** end the billing wait at Claude Code's control response ([#76](https://github.com/smugtoast/pi-provider-claude/issues/76)) ([6369666](https://github.com/smugtoast/pi-provider-claude/commit/636966676504ef7c958e3e4641641a1d3c78f9e6))
* **provider:** faster canonical and an incremental stop() poll ([#74](https://github.com/smugtoast/pi-provider-claude/issues/74)) ([edf67c8](https://github.com/smugtoast/pi-provider-claude/commit/edf67c8ed042530bc7afde9d927b7315fb3a7c39))
* **provider:** hash only what is new in the history digest ([#75](https://github.com/smugtoast/pi-provider-claude/issues/75)) ([00a4e94](https://github.com/smugtoast/pi-provider-claude/commit/00a4e942eff2128979936af93bfa525cc68eadbd))
* **provider:** keep a process's transcript without holding up pi's event loop ([#81](https://github.com/smugtoast/pi-provider-claude/issues/81)) ([3e0a6bc](https://github.com/smugtoast/pi-provider-claude/commit/3e0a6bc1feb9c6a9e917e9ca90d4b0c51e436d5d))
* **provider:** lighter context and the documented start-up switches ([#78](https://github.com/smugtoast/pi-provider-claude/issues/78)) ([7af2a66](https://github.com/smugtoast/pi-provider-claude/commit/7af2a668ad397fc17fb5c0202dfe2831f24b2690))


### Build System

* **deps:** override semver and minimatch in the dev install; next release 1.0.0-rc.2 ([#87](https://github.com/smugtoast/pi-provider-claude/issues/87)) ([215a47c](https://github.com/smugtoast/pi-provider-claude/commit/215a47c6bfd9d275e1c5efa1fffaeb1ad6a45ce2))

## [1.0.0-rc.1](https://github.com/NotMxx/pi-provider-claude/compare/v0.1.0...v1.0.0-rc.1) (2026-12-17)


### Features

* a model provider for pi and Gentle Shell that uses your own Claude subscription, through the unmodified Claude Code binary ([3372665](https://github.com/NotMxx/pi-provider-claude/commit/3372665c74c654f2c0ec8b5b3ab2325df5fdfe28))
* needs pi 1.2.0 or later ([3372665](https://github.com/NotMxx/pi-provider-claude/commit/3372665c74c654f2c0ec8b5b3ab2325df5fdfe28))
* runs the Claude Code 2.1.348 it pins and downloads itself, and depends on two hidden Claude Code flags, `--system-prompt-snapshot` and `--resume-session-at` ([3372665](https://github.com/NotMxx/pi-provider-claude/commit/3372665c74c654f2c0ec8b5b3ab2325df5fdfe28))
* supports Linux (x64 and arm64) as stable, and macOS and Windows as experimental ([3372665](https://github.com/NotMxx/pi-provider-claude/commit/3372665c74c654f2c0ec8b5b3ab2325df5fdfe28))
* unofficial, not made or endorsed by Anthropic; its use counts against your Claude plan today and Anthropic's policy can change without notice ([3372665](https://github.com/NotMxx/pi-provider-claude/commit/3372665c74c654f2c0ec8b5b3ab2325df5fdfe28))

## 0.1.0

Development before the first public release. Nothing from it was published; the history is in git.
