# Releasing

For the maintainer. The workflow is `.github/workflows/publish.yml`; the notes come from `CHANGELOG.md`.

## Release

1. Open a PR that bumps `version` in `packages/cli/package.json` and renames `## Unreleased` in `CHANGELOG.md` to `## X.Y.Z (date)`. CI checks that the section exists.
2. Merge it.
3. Tag the merge commit and push the tag: `git tag -a vX.Y.Z -m vX.Y.Z && git push origin vX.Y.Z`.
4. Approve the `npm` environment when GitHub asks. The `publish` job then checks that the tag matches `packages/cli/package.json`, runs the tests, builds, checks the package contents and stages `@codechart/core`, then `codechart`. Core is skipped when its version in `packages/core/package.json` is already on npm, which is the case for a CLI-only release. Nothing is public yet.
5. On npmjs.com, approve the staged publishes with 2FA: `@codechart/core` first (if it was staged), then `codechart`, which depends on it.
6. The `github-release` job has already made a draft GitHub Release from the changelog section. It checks npm once a minute and makes the draft public once npm serves the version. It waits up to 350 minutes (just under 6 hours). If that runs out, publish the draft by hand, or re-run the failed jobs only. Never re-run the `publish` job: that stages the package a second time.

## Core releases

`@codechart/core` has its own version in `packages/core/package.json`. Bump it when core changes, note it in the changelog, and release both in the same tag: the CLI depends on the core version pinned in `packages/cli/package.json`, so approve the staged core before the CLI. A tag that doesn't bump core stages only the CLI. The desktop app pins an exact core version, not a range, so a core release, patch included, does not require an app release: the app moves to a new core only when an app change bumps its pin. CI fails a PR that changes core's code (`src`, `package.json`, `tsup.config.ts`) without bumping its version, or whose CLI pin doesn't match it. A PR is compared with `main`, so one bump per PR is enough, also for a PR stacked on another. Core does not need a GitHub Release of its own; the CLI's release notes describe what changed for users.

### First core publish

`@codechart/core` 0.1.0 is published once by hand, after the PR that adds it is merged: `npm publish -w @codechart/core --access public --provenance=false`, with 2FA (provenance needs a CI provider). A hand `npm publish` of a new package is staged: npm shows a `0.0.0-stage` placeholder, and the version goes live only after you approve it on npmjs.com with 2FA. Then set the package's Publishing access to "Require 2FA and disallow tokens".

Add the trusted publisher (MiscomLab / codechart / `publish.yml` / environment `npm`, stage-only) on the day of the first tag that bumps core, not before: npm expires a trusted publisher that goes unused for 2 days.

## A step failed

- **Before anything was staged** (the `publish` job failed): fix the cause and re-run the failed jobs. If the fix is a new commit, release the next patch version instead: `v*` tags can't be moved or deleted. Nothing is public.
- **Staged, not approved** (or you don't want it): reject the stage on npmjs.com, delete the draft release, and release the next patch version. Never reuse a version number.
- **`github-release` failed or timed out**: re-run the failed jobs only. A re-run reuses the draft that exists.

## A bad release

Roll forward.

1. Publish the next patch with the fix.
2. Deprecate the bad one: `npm deprecate codechart@X.Y.Z "broken: use X.Y.Z+1"`.

Moving `latest` back to the old version does not help people who already updated: `codechart update` never installs a lower version than the one you have, and the update notice can show a newer version it cached earlier for up to a day.

Unpublish only for leaked secrets. npm allows it for 72 hours after publishing, and the version number is gone for good.

## Mirror

`gitlab.com/miscomlab/codechart` is a daily read-only mirror of the GitHub repo. Releases, issues and PRs live on GitHub; the mirror's issues are only for confidential security reports (see [SECURITY.md](../SECURITY.md)).
