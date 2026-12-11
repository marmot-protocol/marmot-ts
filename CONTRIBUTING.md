# Contributing to @internet-privacy/marmot-ts

Thank you for your interest in contributing to marmot-ts! This document provides guidelines and information for contributors.

## Getting Started

### Prerequisites

- Node.js 20 or newer
- pnpm 10
- TypeScript (installed at the lockfile version via devDependencies)
- Git

### Setting Up Your Development Environment

1. Fork the repository on GitHub
2. Clone your fork locally:
   ```bash
   git clone https://github.com/YOUR_USERNAME/marmot-ts.git
   cd marmot-ts
   ```
3. Install dependencies:
   ```bash
   pnpm install --frozen-lockfile
   ```
4. Create a new branch for your changes:
   ```bash
   git checkout -b feature/your-feature-name
   ```

## Development Workflow

### Available Scripts

- `pnpm check` - Check formatting, types, tests, and build before a PR
- `pnpm build` - Clean, build the MLS fork, compile the library, and vendor the fork
- `pnpm clean` - Remove the dist directory
- `pnpm compile` - Compile production TypeScript files
- `pnpm test` - Run Vitest in watch mode
- `pnpm vitest run` - Run the runtime test suite once
- `pnpm typecheck:tests` - Strictly typecheck all source, test, and helper TypeScript without emitting files
- `pnpm format` / `pnpm lint` - Format code / check formatting with Prettier
- `pnpm prepare` - Build the workspace MLS fork (also runs during installation)

### Making Changes

Use `pnpm test` while working, or run a focused test:

```bash
pnpm vitest run src/path/file.test.ts
```

Before opening a PR, run:

```bash
pnpm check
```

This checks formatting, TypeScript (including tests), runtime tests, and the
build. Use `pnpm format` to fix formatting. Add or update tests when they protect
meaningful behavior; retire temporary migration checks when they stop being useful.

CI also runs runtime tests on supported Node, Bun, and Deno versions. Run
`pnpm docs:build` when changing docs.
The release commands verify the packed tarball before publishing; there is no
separate consumer smoke harness to run.

## Changelog

For each user-visible library change, add a short description to `## Unreleased` in
`CHANGELOG.md`. Describe what library users can do or what now works better. Group
entries under Added, Changed, Fixed, or Breaking changes as appropriate, and include
migration guidance for breaking changes. Keep each entry to one or two sentences
with no code blocks, and link to the docs for details. Internal-only maintenance does not need an entry.
CLI and terminal chat app changes go in `cli/CHANGELOG.md` and `tui/CHANGELOG.md`.

## Releases

The library (`@internet-privacy/marmot-ts`), the CLI (`@internet-privacy/marmots-cli`)
and the terminal chat app (`@internet-privacy/marmots-tui`) are each published to
npm by `release.yml`. The apps keep in lock step with the library's major version:
before 1.0 the 0.x minor counts as the major, so library 0.10.x pairs with CLI and
TUI 0.10.y. Each app may release its own patches (and its own minors from 1.0 on).
`scripts/app-release.mjs` enforces this and fails any release where they differ.

For each of the three packages, configure the npm GitHub trusted publisher for
`marmot-protocol/marmot-ts`, workflow `release.yml`, and environment `npm`, and
allow it to stage publishes (`npm trust github … --allow-stage-publish`). The
release workflow authenticates through OIDC and stages each publish with
`npm stage publish`, so no npm token secret is needed.

A package must exist on npm before a trusted publisher can be configured for it,
and a version can be staged only once. So the first version of a new package (the
CLI and TUI at 0.10.0) is published by hand, before its release tag is pushed:

1. After the release commit is merged, check it out, run `pnpm build`, and pack the
   app from it: `pnpm --dir cli pack` (and `pnpm --dir tui pack`).
2. `npm stage publish <tarball> --access public`, then approve it (step 6 below).
3. Configure the package's trusted publisher as above.
4. Push the release tag. The workflow skips app versions already on npm.

If staging an app fails during a release, the workflow reports it and still
creates the GitHub release and binaries; stage that app by hand as above.

To release the library, which also releases the apps:

1. Move the Unreleased entries into a section named for the release version and leave
   an empty `## Unreleased` section for future changes. Do the same in
   `cli/CHANGELOG.md` and `tui/CHANGELOG.md` for the app versions being released.
2. Update the root `package.json` version. When this starts a new major (0.x minor
   before 1.0), set `cli/package.json` and `tui/package.json` to the same major in
   the same commit (for example 0.10.0). Run `pnpm install --lockfile-only`.
3. Run `pnpm check` and ensure CI passes.
4. Commit the release metadata through a PR and merge it into `master`.
5. Tag the merged commit as `v<version>` (for example, `v0.10.0`) and push the tag to
   the GitHub remote (`git push gh v0.10.0`; `origin` is the Nostr remote).
   The release workflow checks the versions and changelog, stages the library and
   any CLI or TUI version not yet on npm with provenance, creates a GitHub release
   from the library's notes (marked latest), and attaches the standalone binaries
   with a `SHA256SUMS` file. Each step is skipped when its result already exists
   (the version is on npm, or the GitHub release exists), so re-pushing a tag or
   re-running the workflow does not republish or duplicate a release. A staged but
   unapproved version is not "on npm" yet and cannot be staged again, so approve
   every staged version before re-running a release.
6. Approve each staged package on npmjs.com (package → Staged Packages → Approve) or
   with `npm stage approve <stage-id>`; either asks for 2FA. A version is not live
   on npm until it is approved.
7. Push the same tag to the Nostr remote to run its independent binary release
   workflow. It publishes the changelog notes, checked package tarballs, native
   binaries and binary checksums through ngit and Blossom; npm approval is
   not a prerequisite. The same applies to app-only tags.

To release a patch of one app without a library release, bump its `package.json`
version within the library's major, add a `## <version>` section to its changelog,
merge, and push a `marmots-cli-v<version>` or `marmots-tui-v<version>` tag. The
workflow stages that app on npm, creates a GitHub release from its changelog notes
(not marked latest, so `releases/latest/download` links keep following library
releases), and attaches only that app's binaries. Approve the staged package as in
step 6.

Every push to `master` builds the binaries as workflow artifacts kept for a day,
so changes without a release version can be tried. They report the package version
with a `-dev+<sha>` suffix and skip the version lock-step check. To build another
ref, run the Release binaries workflow by hand with no tag.

### Nostr CI

The native workflows in `.grasp/nix/workflows/` require an ngit-ci coordinator
serving the Nostr repository. Branch pushes and PRs run the build, package and
runtime checks on x86-64 Linux. Master and tag builds need x86-64 and ARM64
Linux and macOS providers for native binary smoke tests. Windows builds remain
on GitHub Actions. Nostr artifact retention is set by the provider.

CI commands run against the triggering checkout. Their Nix inputs include
only the helper scripts they use. For Deno, `hzrd149/deno2nix` builds Vitest
from the three files explicitly listed in `.grasp/nix/workflows/default.nix`:
the runner entrypoint, Deno config, and Deno lockfile. When upgrading the
runner, regenerate that lockfile, set `mkDenoDeps.hash` to `pkgs.lib.fakeHash`,
and build `.#ngit-ci.commands.x86_64-linux.deno-2` to obtain the replacement
hash. Verify it with `nix run .#ngit-ci.commands.x86_64-linux.deno-2`.

The master docs deploy uses the existing `.nsite/config.json`. Configure the
coordinator secret `NOSTR_NBUNKSEC` for the deploy and release jobs with a
signer authorized for that nsite and the release applications (`marmot-ts`,
`marmots-cli`, `marmots-tui`). Link the application identifiers to this repo
and configure the signer's Blossom server list before the first release.
Use `ngit ci service status --json` to check service and `ngit ci status
<commit> --json` for a specific run.

`pnpm release` publishes the root library package locally; it does not publish
workspace packages. `pnpm release-next` continues to publish temporary prereleases
from the tip of `origin/master`. Log in with `npm login` first. The script builds
and verifies the root package tarball, then publishes that exact tarball under
`next` (for example, `0.6.1-next.20261007211500`), leaving `latest` unchanged.
The original package manifest and lockfile are restored on success or failure.
Run `pnpm vitest run scripts/__tests__/release-next.test.mjs` to check the
release flow without publishing.

## Application packages

Build the library with `pnpm build` before working against its package exports.
From the repository root, `pnpm build:cli` builds the library and CLI, `pnpm cli`
compiles the library and CLI incrementally and runs `marmots` with any arguments
forwarded, `pnpm tui` starts terminal chat under Bun, and `pnpm demos` starts the
browser debugger.

To prepare local tarballs, run `pnpm --dir cli pack` and `pnpm --dir tui pack`
after building the library. Use pnpm so the `workspace:^` dependency becomes
`^<library version>` in each archive.
