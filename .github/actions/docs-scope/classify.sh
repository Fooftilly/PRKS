#!/usr/bin/env bash
set -euo pipefail
docs_only=false
if [[ "$PRKS_EVENT_NAME" == "pull_request" && "$PRKS_PR_BASE_SHA" =~ ^[0-9a-fA-F]{40}$ ]]; then
  if git fetch --no-tags --depth=1 origin "$PRKS_PR_BASE_SHA"; then
    # The PR checkout is untrusted: use the reviewed classifier from the
    # immutable base, not the PR's possibly modified selector. A base
    # classifier without the requested scope exits non-zero: full checks.
    if base_classifier="$(mktemp)"; then
      if git show "$PRKS_PR_BASE_SHA:scripts/ci/docs_only.py" > "$base_classifier"; then
        decision="$(python "$base_classifier" --base "$PRKS_PR_BASE_SHA" --scope "$PRKS_SCOPE")" || decision=false
        if [[ "$decision" == "true" ]]; then
          docs_only=true
        fi
      else
        echo "::warning::Docs classifier absent from base; running full checks."
      fi
      rm -f "$base_classifier"
    else
      echo "::warning::Failed to allocate classifier file; running full checks."
    fi
  else
    echo "::warning::Could not fetch immutable PR base; running full checks."
  fi
fi
echo "docs_only=$docs_only" >> "$GITHUB_OUTPUT"
