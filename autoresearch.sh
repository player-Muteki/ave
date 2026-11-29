#!/usr/bin/env bash
# Canonical benchmark entrypoint for the AVE studio incremental-render workload.
# Bundles the browser harness, drives it in headless Chromium, and prints
# `METRIC <name>=<value>` lines. Exits 0 on success, non-zero otherwise.
set -euo pipefail
cd "$(dirname "$0")"

out="$(node --import tsx bench/studio/run.ts)"
printf '%s\n' "$out"

if ! printf '%s\n' "$out" | grep -q '^METRIC update_ms='; then
  echo "autoresearch: missing METRIC update_ms line" >&2
  exit 1
fi
