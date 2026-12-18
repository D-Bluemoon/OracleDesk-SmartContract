#!/usr/bin/env bash
# Installs and builds every generated bindings package. agents/ and x402/
# depend on them by file: path and need the built type declarations.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
for pkg in market-core resolver treasury reasoning-registry timelock router test-oracle; do
  (cd "packages/bindings/$pkg" && npm install --no-audit --no-fund && npm run build)
done
