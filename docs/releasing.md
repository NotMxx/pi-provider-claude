# Releasing

Merging a release pull request tags the commit, creates the GitHub release and publishes the package to npm. No npm token is stored anywhere: npm trusts the workflow itself (trusted publishing, OIDC). The workflow is `.github/workflows/release.yml`; its settings are `release-please-config.json` and `.release-please-manifest.json`.

## The flow

1. Every push to `main`, release-please keeps one pull request open, `chore(main): release X`: the version, `CHANGELOG.md`, `package.json`, the lock file and the manifest. It is opened with the GitHub App of the other workflows, so `ci` runs on it and the required checks apply.
2. **You merge that pull request**, and later approve the `npm` environment. Those are the two manual gates. release-please then creates the tag `vX` and a **draft** GitHub release (marked pre-release when the version has a hyphen).
3. `verify`: the tag equals the version in `package.json` and in the manifest, the tagged commit is on `main`, then `npm run typecheck`, `npm test` (which includes `test/package.test.ts`, the packed contents, and `test/release.test.ts`). Beside it, `pack` makes the tarball from a clean checkout with no dependency installed.
4. `publish`, in the GitHub environment `npm`, with only `id-token: write` and `contents: read` and no secret, publishes that tarball with provenance. A version with a hyphen goes to the dist-tag `next`, any other to `latest`. Until a stable version exists, `latest` then follows the newest pre-release too (`npm dist-tag add`, which npm 12.2 also authorizes with the OIDC token), so an install with no tag gets it; it only moves forward, and once `latest` is a stable version, pre-releases stay on `next`. If npm refuses the move, the release still completes and the run warns with the command to run by hand. A version already on npm is not published twice, and must be the same file, so a re-run is safe. A stable version older than `latest` is refused.
5. `publish-release` turns the draft into the published release. It runs last on purpose: a failed npm publish leaves a draft, never a published release without its package. If anything after the tag fails, is rejected or is cancelled, `alert` opens the issue "Release vX did not finish".

While `publish` waits for your approval, no other run of this workflow starts, so the release pull request is not updated. GitHub drops an approval after 30 days.

## Cutting a release

1. Read the release pull request: the version (a `!` or `BREAKING CHANGE` in a commit means a major bump) and the changelog (see "Merge commits and the changelog").
2. Check `main` is green, merge the pull request.
3. Watch the run: `gh run list --workflow release.yml`, `gh run watch <id> --exit-status`.
4. Read it back: `gh release view vX --json isDraft,isPrerelease,isImmutable,tagName,url`, `npm view pi-provider-claude dist-tags`, and the provenance on the package's npm page.

After the first version (one-time step 6), never run `npm publish`, `gh release create` or `gh release upload` by hand, and never move or delete a published tag.

## One-time owner steps, in this order

1. Merge the pull request that adds `release.yml`. A release pull request appears; leave it open.
2. **GitHub App.** The App behind the variable `CLAUDE_CODE_UPDATE_APP_ID` and the secret `CLAUDE_CODE_UPDATE_APP_KEY` (the one `pi-update.yml` uses) must be installed on this repository with Contents and Pull requests write. Nothing more: no Workflows, no Issues, no Administration. Labelling a pull request needs only Pull requests write. If `pi-update` works, there is nothing to do. "Allow GitHub Actions to create and approve pull requests" is not needed, because the App opens the pull request, not `GITHUB_TOKEN`.
3. **Environment.** Settings, Environments, New environment `npm`. Deployment branches: selected branches, `main`. No secrets, no variables. Add yourself as a required reviewer (leave "Prevent self-review" off): every publish then waits for your click, and the first one needs that pause (step 6). **Done on 2026-12-16**, with the owner as the required reviewer.
4. **Immutable releases**, before the first release is published (it applies only to releases published afterwards): Settings, General, "Enable release immutability", or `gh api -X PUT repos/smugtoast/pi-provider-claude/immutable-releases`. Once a release is published, its tag and assets are locked and the tag name can never be reused. **Done on 2026-12-16.** A tag ruleset, `release tags`, also blocks deleting, moving or force-updating `v*` tags; repository admins can bypass it, which the recovery below needs to delete the tag of a draft that failed `verify`.
5. **Set the bootstrap** of the first changelog (below), merge it, then merge the release pull request, `chore(main): release 1.0.0-rc.1`. `pack` makes the package and `publish` waits for your approval. Do not approve it yet.
6. **Publish the first version by hand.** npm's trusted publishing needs a package that exists, so it cannot create one. Publish the exact file `pack` made, with two-factor authentication on your npm account:

   ```sh
   gh run list --workflow release.yml --status waiting           # the id of the waiting run
   gh run download <id> --name package --dir /tmp/first-publish
   npm login
   npm publish /tmp/first-publish/pi-provider-claude-1.0.0-rc.1.tgz --tag next --access public
   ```

   Then approve the waiting `publish` job. It sees the same file on npm, does not publish it again, and the GitHub release is published. This one version has no provenance; every later one does.
7. **Trusted publisher, less than 2 days before the next release** (npm expires a configuration whose first publish does not happen in 2 days; then delete it and create it again). On npmjs.com, package, Settings, Trusted publishing, GitHub Actions: user `smugtoast`, repository `pi-provider-claude`, workflow filename `release.yml`, environment `npm`, allowed actions `npm publish` and `npm dist-tag` (the second moves `latest` to a release candidate while there is no stable version). `npm trust github pi-provider-claude --file release.yml --repo smugtoast/pi-provider-claude --env npm --allow-publish` sets the first; npm 12.2.3 has no flag for the second, so tick it on the website. npm does not check it when you save: a typo shows up only as a failed publish.
8. After the first publish from the workflow: package Settings, Publishing access, "Require two-factor authentication and disallow tokens". Trusted publishing keeps working.

## The first changelog

The history is about 140 commits and the first changelog must be short and written for users. release-please starts from `bootstrap-sha` in `release-please-config.json` (a commit on `main`; it counts only while release-please finds no earlier release) and reads every commit after it. A commit message may carry several `feat:` paragraphs, each becoming one entry, and a `Release-As:` footer that sets the version. So the bootstrap is one commit, made when everything for 1.0.0-rc.1 is on `main`:

```sh
git switch -c chore/bootstrap-release origin/main
sed -i "s/\"bootstrap-sha\": \"[0-9a-f]*\"/\"bootstrap-sha\": \"$(git rev-parse origin/main)\"/" release-please-config.json
git commit -a -F - <<'EOF'
chore: bootstrap the first release

feat: a model provider for pi and Gentle Shell that uses your own Claude subscription, through the unmodified Claude Code binary

feat: needs pi 1.2.0 or later

feat: runs the Claude Code 2.1.348 it pins and downloads itself, and depends on two hidden Claude Code flags, `--system-prompt-snapshot` and `--resume-session-at`

feat: supports Linux (x64 and arm64) as stable, and macOS and Windows as experimental

feat: unofficial, not made or endorsed by Anthropic; its use counts against your Claude plan today and Anthropic's policy can change without notice

Release-As: 1.0.0-rc.1
EOF
```

Open the pull request with the title `chore: bootstrap the first release` and squash merge it, with the rest of that message as the body (see "Merge commits and the changelog"), before anything else lands on `main`. Re-check each claim against the repository first (the pinned version is in `src/binary.ts`, the platforms in the README). The release pull request must then list exactly these five entries and nothing else; 100 or more entries mean `bootstrap-sha` is not on `main`. Until this step, the pull request release-please keeps open is not a release to merge: it lists whatever landed since `bootstrap-sha`.

Checked with release-please 17.12.1's own release builder on a copy of this history (the bootstrap merged through a merge commit): the pull request is `chore(main): release 1.0.0-rc.1` with those five entries, and the release it builds is the tag `v1.0.0-rc.1`, draft, pre-release, tag forced.

`CHANGELOG.md` starts with a `## 0.1.0` note on purpose: release-please inserts new sections above the first version heading, and without one it would nest its own `# Changelog` heading below the entry.

## From 1.0.0-rc.1 to 1.0.0

rc.1 is on npm as `next` and a GitHub pre-release (`pi install npm:pi-provider-claude@next`, or `@1.0.0-rc.1`), and `latest` points to rc.1, set by npm at the first publish; from rc.3 on, the release moves `latest` to each candidate until 1.0.0. When the checks on a Mac and on Windows are done:

```sh
git switch -c chore/stable origin/main
git commit --allow-empty -F - <<'EOF'
chore: release 1.0.0

feat: what changed for users since 1.0.0-rc.1, if anything

Release-As: 1.0.0
EOF
```

Pull request titled `chore: release 1.0.0`, squash merged with that body; if GitHub refuses a pull request with no file change, include a real edit (the README's platform wording). release-please then updates its pull request to `chore(main): release 1.0.0`; merge it. The same workflow publishes 1.0.0 to `latest` and the GitHub release as the latest one, no longer a pre-release. Do not rely on the automatic bump while in a pre-release: from `1.0.0-rc.1` a `fix:` proposes `1.0.1-rc.1`. For another candidate, use `Release-As: 1.0.0-rc.2` the same way. `next` still points to rc.1 afterwards; move it with your own 2FA if you want: `npm dist-tag add pi-provider-claude@1.0.0 next`. CI does not: dist-tag changes with OIDC need npm 12.2 and a separate permission on the trusted publisher, which this setup leaves off.

## Merge commits and the changelog

Pull requests are squash merged, with the pull request title as the whole commit message: one commit, one changelog entry, dated at the merge. The repository settings that do it are squash merging only, with the default message "Pull request title". So the title must follow Conventional Commits.

The history before 1.0.0 has merge commits instead. With release-please 17.12.1's release builder on a copy of it, a title that repeats its branch commit appeared twice or three times in the changelog, and a commit older than the previous release's merge was lost, sometimes with its version bump. Do not go back to merge commits without solving that.

A commit that needs a body (the bootstrap, a `Release-As:` footer) gets it at the merge: `gh pr merge <n> --squash --subject "<title>" --body-file <file>`.

## If a release did not finish

First look: `gh run list --workflow release.yml`, `gh release list`, `git ls-remote --tags origin 'v*'`, `npm view pi-provider-claude dist-tags versions`.

| State | What to do |
| --- | --- |
| The `release-please` job failed and the merged pull request is labelled `autorelease: pending` | Re-run the failed job, or run the workflow by hand with no input. Then check `gh release list` for a second draft of the same tag and delete the extra one. |
| The merged pull request is labelled `autorelease: tagged`, but the release did not go on | Run the workflow with `tag` = `vX`. A re-run without it does nothing. |
| The approval of `npm` was rejected, or expired after 30 days | When you want to publish, run the workflow with `tag` = `vX` and approve it. If a later push to `main` replaces that run while it is queued, start it again. |
| Tag and draft exist, `verify` failed on a flaky or infrastructure error | Re-run failed jobs. |
| Tag and draft exist, `verify` failed because of a real defect | Nothing was published and a draft is not immutable. Delete it: `gh release delete vX --cleanup-tag`. Without the tag release-please loses its place, so set `"last-release-sha"` in `release-please-config.json` to the commit of the release before it, and remove that line after the next release. Fix on `main` with a normal pull request and release again with `Release-As:` in a commit (rc.2, or the next patch); leave the gap in numbering. |
| `publish` failed with an authentication error (ENEEDAUTH, 404 on publish) | The trusted publisher does not match: owner, repository, workflow filename `release.yml` and environment `npm` are case sensitive; or it expired (2 days). Fix it on npmjs.com, then Re-run failed jobs, or run the workflow with `tag` = `vX`. |
| npm has the version, the release is still a draft | Re-run failed jobs (only `publish-release` runs), or run the workflow with `tag` = `vX`: the publish job sees the version on npm and does not publish again. |
| The release was published by hand but npm has no version | Run the workflow with `tag` = `vX`; `publish-release` sees it published and does nothing. |
| A wrong version is on npm | It cannot be replaced. `npm deprecate pi-provider-claude@X "reason"` and release a fixed version. |
| A wrong dist-tag | `npm dist-tag add pi-provider-claude@X latest` (or `next`), with your 2FA. |
| The release pull request conflicts or is stale | Close it and run the workflow with no input: release-please opens a new one. |
| Release notes need a fix | Edit the published release's notes; with immutable releases the title and notes stay editable, the tag and assets do not. |

The recovery run (`workflow_dispatch` with `tag`) needs the tag to exist and be on `main`, and runs `verify` again before it publishes.

## Not proven without publishing

- `npm dist-tag add` with the OIDC token (npm 12.2.3 exchanges it for `dist-tag` too, and the trusted publisher allows `npm dist-tag`): the next release candidate is the first real run; if it is refused, the run warns and `latest` is moved by hand.
- Whether npm accepts the name `pi-provider-claude` (its similarity check ran on no publish).
- release-please against the live GitHub API (pull request, labels, tag, draft release), and the App's permissions: taken from GitHub's permission table (labels are covered by Pull requests write).
- A draft release published with `gh release edit` when its tag already exists (`force-tag-creation`) under immutable releases: GitHub's documentation recommends draft, then publish, but it was not tried.

## Sources

- release-please: [manifest releaser](https://github.com/googleapis/release-please/blob/main/docs/manifest-releaser.md) (`bootstrap-sha`, `draft`, `prerelease`, `force-tag-creation`), [action](https://github.com/googleapis/release-please-action) v5.0.3 (its README: workflows started by the default token do not run).
- npm: [trusted publishing](https://docs.npmjs.com/trusted-publishers) (npm 11.5.1, Node 22.14, `id-token: write`, 2 days to the first publish, provenance), [npm trust](https://docs.npmjs.com/cli/v12/commands/npm-trust) (the package must exist), [dist-tag](https://docs.npmjs.com/cli/v12/commands/npm-dist-tag).
- GitHub: [immutable releases](https://docs.github.com/en/code-security/supply-chain-security/understanding-your-software-supply-chain/immutable-releases) (create as a draft, attach assets, publish; tag and assets locked on publish).
