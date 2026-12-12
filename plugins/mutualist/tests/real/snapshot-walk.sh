#!/usr/bin/env bash
# Real file system checks of the write_root snapshot (directory walk only): the script runs git as the
# step, the plugin never does. Needs deno and git. Exits non-zero when a case fails.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
if ! command -v deno >/dev/null 2>&1; then echo "SKIP snapshot-walk.sh: deno not installed"; exit 0; fi
if ! command -v git >/dev/null 2>&1; then echo "SKIP snapshot-walk.sh: git not installed"; exit 0; fi
TMP=$(mktemp -d)
trap 'chmod -R u+rwx "$TMP" 2>/dev/null; rm -rf "$TMP"' EXIT
export HOME="$TMP/home" GIT_CONFIG_NOSYSTEM=1
mkdir -p "$HOME"
cd "$TMP"
deno run --quiet --unstable-sloppy-imports --no-config --no-lock --allow-all "$HERE/snapshot-walk-driver.ts" "$TMP"
