#!/usr/bin/env bash
# Fails if building from this commit changed any vendored wasm or .sha256 pin,
# or produced a pin that is not committed (#352). Run after
# scripts/ci/build-and-sync-wasm.sh.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

mapfile -t paths < <(jq -r '.artifacts[].copies[] | .destination, .pin_file' scripts/wasm-sync-manifest.json)

status=0
if ! git diff --exit-code --stat -- "${paths[@]}"; then
  echo "error: vendored wasm or pins drifted from a build of this commit." >&2
  status=1
fi
untracked="$(git ls-files --others --exclude-standard -- "${paths[@]}")"
if [ -n "$untracked" ]; then
  echo "error: build produced vendored files that are not committed:" >&2
  echo "$untracked" >&2
  status=1
fi
if [ "$status" -ne 0 ]; then
  echo "Run ./scripts/ci/build-and-sync-wasm.sh locally and commit the result." >&2
  exit 1
fi
echo "ok: vendored wasm and pins match a build of this commit"
