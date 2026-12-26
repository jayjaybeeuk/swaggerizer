# Releasing

Every merge to `main` runs `.github/workflows/publish.yml`, which tests on Node 24, then
lets [semantic-release](https://semantic-release.gitbook.io) pick the version from conventional
commits and publish it to npm with trusted publishing (OIDC). Nothing is committed back: the version
lives in the git tag, on npm and in the GitHub Release. `package.json` stays at
`0.0.0-development`.

The package requires Node 24. Run the release tooling from 24.10 or later: semantic-release 25
declares `^22.14.0 || >=24.10.0`, and the workflows always take the latest 24.x.

## The npm side

The workflow alone cannot publish; npm has to trust it. Without this, the run fails at
`npm publish` with:

```
npm error code E403
npm error 403 403 Forbidden - PUT https://registry.npmjs.org/swaggerizer - OIDC permission denied for this action
```

On npmjs.com → `swaggerizer` → **Settings** → **Trusted Publisher**, the GitHub Actions entry must
match the workflow exactly:

| Field | Value |
| --- | --- |
| Organization or user | `jayjaybeeuk` |
| Repository | `swaggerizer` |
| Workflow filename | `publish.yml` — filename only, no `.github/workflows/` prefix |
| Environment name | empty; the release job sets none |
| Allowed actions | **Allow npm publish** ticked |

Trusted publishers created after 2026-09-03 allow only `npm stage publish` by default. A
stage-only publisher cannot drive this workflow — semantic-release runs a plain `npm publish`, and
staged releases would need a maintainer to approve every version by hand with 2FA. That default is
the usual cause of the 403 above.

If the configuration already allows `npm publish`, delete it and create it again: npm does not
re-verify a connection when it is saved, a connection that never completed a first publish within
two days expires, and connections cannot always be edited in place.

The token permission (`id-token: write`) and the npm trust must both be present. `npm` also only
uses OIDC when no registry token is configured, which is why the release job fails fast if
`NODE_AUTH_TOKEN` or `NPM_TOKEN` is set.

## Pull-request preview

Every pull request runs the release dry run: `semantic-release --dry-run` on the merge commit,
which prints the version and notes the merge would produce, posts (and updates on each push) a
comment on the pull request with the result, and stops before tagging. Two things make that work,
both in `publish.yml`:

- semantic-release refuses to run on `pull_request` events ("a new version won't be published")
  before it analyses anything, so the job tells it the run is a push to `main`. The version is then
  calculated from the commits the pull request adds, exactly as it would be after merging.
- The job holds no `id-token`, so it cannot publish: a `pull_request` run executes the workflow file
  from the pull request, and a publish credential there would let any branch ship a version without
  review. For the same reason it loads only the analyser and note generator.

What the preview proves: the commit types are right, the branch is configured, a version would be
released, and the notes read correctly.

What it cannot prove: whether npm will accept the publish. The trusted-publishing check semantic-
release performs is the token *exchange*, which succeeds even when the publisher is only allowed to
stage (the failure appears later, on the `PUT`). No dry run can see that, so it remains the release
job's job — with the recovery below when it fails.

## Recovering from a failed publish

semantic-release creates the git tag in its `prepare` step, *before* `npm publish` runs. When the
publish fails, the tag exists but no version was released, and the next run sees no commits after
that tag and does nothing.

Fix the cause, then delete the orphaned tag and re-run the workflow:

```bash
git push --delete origin v1.0.1   # the tag from the failed run
git tag -d v1.0.1                 # if it exists locally
```

Confirm nothing reached npm before doing this (`npm view swaggerizer versions`); the tag can be
deleted safely only when that version is absent. If the log has `+ swaggerizer@<version>`, npm
accepted it: keep the tag, because the next run would otherwise try to publish the same version again.

### The tag exists but the version is not on npm yet

npm processes a new version after accepting it, usually for a minute or two, so the release job waits
up to five minutes for it to appear. If the job still reports it missing, look in the log of the run
that created the tag. With a `+ swaggerizer@<version>` line, the publish worked: leave the tag alone,
check npm again later, and re-run the job once the version is there. Without one, the publish failed,
and the steps above apply.

A machine or registry proxy that hides newly published packages (a minimum package age policy) also
reports the version as missing, so check on npmjs.com before concluding that it is.

## Checking a release

```bash
npm view swaggerizer version dist-tags
gh release list
git fetch --tags && git tag --sort=-v:refname | head -3
```

A healthy run ends with a git tag, an entry on npm with provenance, and a GitHub Release whose notes
list the conventional commits since the previous tag.
