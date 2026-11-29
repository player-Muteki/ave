#!/usr/bin/env bash
# Canonical benchmark entrypoint for the AVE studio render/interaction workload.
# Prints `METRIC <name>=<value>` lines; exits 0 on success, non-zero on failure.
set -euo pipefail
cd "$(dirname "$0")"

out="$(node --import tsx bench/studio/bench.ts)"
printf '%s\n' "$out"

if ! printf '%s\n' "$out" | grep -q '^METRIC studio_ms='; then
  echo "autoresearch: missing METRIC studio_ms line" >&2
  exit 1
fi
