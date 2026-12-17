#!/usr/bin/env bash
# Builds every contract to wasm and syncs the vendored cross-contract copies
# (scripts/wasm-sync-manifest.json) until they stop changing (#352).
#
# One build + sync is not enough: resolver embeds market_core, treasury embeds
# resolver, router embeds treasury, so each layer has to be rebuilt against
# the freshly synced layer below it. The loop stops at the first pass where a
# sync leaves every vendored copy and pin unchanged; the dependency depth is
# 4, so more than 6 passes means the build is not reproducible.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

fingerprint() {
  jq -r '.artifacts[].copies[] | .destination, .pin_file' scripts/wasm-sync-manifest.json |
    { xargs cat 2>/dev/null || true; } | sha256sum # a copy may not exist yet
}

for pass in 1 2 3 4 5 6; do
  before="$(fingerprint)"
  stellar contract build
  ./scripts/sync-vendored-wasm.sh >/dev/null
  if [ "$(fingerprint)" = "$before" ]; then
    echo "vendored wasm stable after $pass build(s)"
    exit 0
  fi
done

echo "error: vendored wasm still changing after 6 build+sync passes" >&2
exit 1
