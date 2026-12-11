#!/usr/bin/env bash
set -euo pipefail

packed=${1:-$(mktemp -d)}
mkdir -p "$packed"
pnpm build
pnpm pack --pack-destination "$packed"
node scripts/verify-package-tarball.mjs --tarball "$packed"/*.tgz
pnpm --dir tui typecheck
pnpm --dir cli pack --pack-destination "$packed"
pnpm --dir tui pack --pack-destination "$packed"

cd "$(mktemp -d)"
npm init -y >/dev/null
npm install --no-audit --no-fund --ignore-scripts "$packed"/*.tgz
node_modules/.bin/marmots --version
node_modules/.bin/marmotsd --help
node_modules/.bin/marmots-tui --help
