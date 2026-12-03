#!/usr/bin/env bash
# Fail unless DIR holds exactly the files the build job recorded: SHA256SUMS
# must hash to the build job's output, and every file must match SHA256SUMS.
#
# Usage: scripts/release/verify_files.sh DIR SHA256_OF_SHA256SUMS
set -euo pipefail
dir="${1:?usage: verify_files.sh DIR SUMS_SHA256}"
expected="${2:?usage: verify_files.sh DIR SUMS_SHA256}"
cd "$dir"
actual="$(sha256sum SHA256SUMS | cut -d' ' -f1)"
if [[ "$actual" != "$expected" ]]; then
  echo "::error::SHA256SUMS hashes to $actual, not the build's $expected."
  exit 1
fi
sha256sum --check --strict SHA256SUMS
listed="$(cut -d' ' -f3- SHA256SUMS | sed 's/^\*//' | sort)"
present="$(find . -maxdepth 1 -type f ! -name SHA256SUMS -printf '%f\n' | sort)"
if [[ "$listed" != "$present" ]]; then
  echo "::error::The release files differ from those SHA256SUMS lists."
  exit 1
fi
echo "Release files match the build."
