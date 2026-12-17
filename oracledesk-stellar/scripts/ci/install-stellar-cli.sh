#!/usr/bin/env bash
# Installs the pinned Stellar CLI release binary into $RUNNER_TEMP (CI only).
# Usage: install-stellar-cli.sh <version>   (see stellar-cli.version)
set -euo pipefail
ver="$1"
dir="${RUNNER_TEMP:-/tmp}/stellar-bin"
mkdir -p "$dir"
curl -fsSL "https://github.com/stellar/stellar-cli/releases/download/v${ver}/stellar-cli-${ver}-x86_64-unknown-linux-gnu.tar.gz" |
  tar -xz -C "$dir" stellar
echo "$dir" >>"${GITHUB_PATH:-/dev/null}"
"$dir/stellar" --version
