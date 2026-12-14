#!/usr/bin/env bash
set -u

HERE=$(cd "$(dirname "$0")" && pwd -P)

deno_bin=""
if command -v deno >/dev/null 2>&1; then
  deno_bin=$(command -v deno)
elif [ -n "${HOME:-}" ] && [ -x "${HOME}/.local/bin/deno" ]; then
  deno_bin="${HOME}/.local/bin/deno"
fi

if [ -z "$deno_bin" ]; then
  echo "SKIP run-core-tests.sh: deno not installed"
  exit 0
fi

use_timeout=0
if command -v timeout >/dev/null 2>&1; then
  use_timeout=1
fi

files=$(cd "$HERE" && LC_ALL=C ls -1 *.test.ts 2>/dev/null || true)
total_tests=0
file_count=0
failed_files=0

if [ -n "$files" ]; then
  while IFS= read -r base; do
    [ -n "$base" ] || continue
    file_count=$((file_count + 1))
    if [ "$use_timeout" -eq 1 ]; then
      out=$(NO_COLOR=1 timeout 600 "$deno_bin" test --no-config --no-lock --no-check --unstable-sloppy-imports --import-map "$HERE/shim/import-map.json" "$HERE/$base" 2>&1)
    else
      out=$(NO_COLOR=1 "$deno_bin" test --no-config --no-lock --no-check --unstable-sloppy-imports --import-map "$HERE/shim/import-map.json" "$HERE/$base" 2>&1)
    fi
    rc=$?

    counts=$(printf '%s\n' "$out" | awk '
      /^(ok|FAILED) \| / {
        if (match($0, /[0-9]+ passed/)) p = substr($0, RSTART, RLENGTH) + 0
        if (match($0, /[0-9]+ failed/)) f = substr($0, RSTART, RLENGTH) + 0
        found = 1
      }
      END { if (found) print p, f }
    ')

    if [ -z "$counts" ]; then
      echo "$base: failed (no summary)"
      failed_files=$((failed_files + 1))
      printf '%s\n' "$out"
      continue
    fi

    p=${counts%% *}
    f=${counts##* }
    n=$((p + f))

    if [ "$rc" -ne 0 ]; then
      total_tests=$((total_tests + n))
      echo "$base: $n tests, $f failed"
      failed_files=$((failed_files + 1))
      printf '%s\n' "$out"
    elif [ "$n" -eq 0 ]; then
      echo "$base: ran zero tests"
      failed_files=$((failed_files + 1))
      printf '%s\n' "$out"
    else
      total_tests=$((total_tests + n))
      echo "$base: $n tests, $f failed"
      if [ "$f" -gt 0 ]; then
        failed_files=$((failed_files + 1))
        printf '%s\n' "$out"
      fi
    fi
  done <<EOF
$files
EOF
fi

if [ "$file_count" -eq 0 ]; then
  echo "run-core-tests: ran zero tests (no test files found)"
  exit 1
fi

echo "run-core-tests: $total_tests tests in $file_count files, $failed_files file(s) failed"
[ "$failed_files" -eq 0 ]
