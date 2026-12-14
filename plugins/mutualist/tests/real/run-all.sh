#!/usr/bin/env bash
# Runs every other *.sh in tests/real (real shell / real git checks); exits non-zero when one fails.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
failed=0
for s in "$HERE"/*.sh; do
  [ "$(basename "$s")" = run-all.sh ] && continue
  echo "== $(basename "$s")"
  if ! bash "$s"; then echo "== FAILED: $(basename "$s")"; failed=$((failed + 1)); fi
done
if [ "$failed" -gt 0 ]; then echo "run-all: $failed script(s) failed"; exit 1; fi
echo "run-all: all scripts passed"
