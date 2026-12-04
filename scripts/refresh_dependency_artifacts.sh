#!/usr/bin/env bash
# Maintainer-only dependency refresh. Never invoked at PRKS application startup.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

case "${1:-}" in
  frontend-app|frontend-vendor|research-graph|pdf-viewer) ;;
  *)
    echo "Usage: bash scripts/refresh_dependency_artifacts.sh {frontend-app|frontend-vendor|research-graph|pdf-viewer}" >&2
    exit 2
    ;;
esac

python3 scripts/build_frontend.py --write --island "$1"
git status --short
