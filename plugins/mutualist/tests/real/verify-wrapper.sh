#!/usr/bin/env bash
# Runs the string that core/loop.ts buildVerifyWrapperCommand returns in REAL shells (bash; dash and zsh when installed).
# Usage: bash tests/real/verify-wrapper.sh   (works from any cwd; needs deno, else SKIP)
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
PLUGIN=$(cd "$HERE/../.." && pwd)
if ! command -v deno >/dev/null 2>&1; then
  echo "SKIP verify-wrapper: deno is not installed (needed to load core/loop.ts)"
  exit 0
fi
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
cat >"$T/gen.ts" <<EOF
import { buildVerifyWrapperCommand } from '$PLUGIN/core/loop.ts'
const [c, d, s] = Deno.args
Deno.stdout.writeSync(new TextEncoder().encode(buildVerifyWrapperCommand(c, d, s)))
EOF
gen() { (cd "$T" && deno run -q --unstable-sloppy-imports --allow-read gen.ts "$@"); }

FAILS=0
pass() { echo "PASS $1"; }
fail() { echo "FAIL $1: $2"; FAILS=$((FAILS + 1)); }
rc_of() { sed -n 's/^__MUTUALIST_RC__=\(-\{0,1\}[0-9]*\)$/\1/p' "$1" | tail -n 1; }
body_of() { sed '/^__MUTUALIST_RC__=/,$d' "$1"; }

SHELLS="bash"
command -v dash >/dev/null 2>&1 && SHELLS="$SHELLS dash"
command -v zsh >/dev/null 2>&1 && SHELLS="$SHELLS zsh"
command -v zsh >/dev/null 2>&1 || echo "SKIP zsh cases: zsh is not installed"

mkdir -p "$T/work" "$T/bin" "$T/a b'c"
printf '#!/bin/sh\nexit 1\n' >"$T/bin/mktemp"; chmod +x "$T/bin/mktemp"

W_ECHO=$(gen 'echo hi' "$T/work" "$T/work")
W_SEQ=$(gen 'seq 1 200000; exit 3' "$T/work" "$T/work")
W_SYN=$(gen 'if then' "$T/work" "$T/work")
W_TMP=$(gen 'echo hi; exit 4' "$T/work" "$T/work")
W_LONG=$(gen "head -c 100000 /dev/zero | tr '\\0' a; echo" "$T/work" "$T/work")
W_MB=$(gen "for i in 1 2 3; do printf 'ż%.0s' \$(seq 1 5000); echo; done; printf 'końcówka\\n'" "$T/work" "$T/work")
W_STDIN=$(gen 'read x; echo "got:[$x]"; exit 6' "$T/work" "$T/work")
W_CWD=$(gen 'pwd; echo x > made.txt' "$T/a b'c" "$T/work")
W_FB=$(gen 'seq 1 200000; exit 5' "$T/work" "$T/work")
W_FBS=$(gen 'echo small; exit 7' "$T/work" "$T/work")
W_KILL=$(gen 'echo before; kill -9 $$' "$T/work" "$T/work")

for sh in $SHELLS; do
  o="$T/out.$sh"
  # 1. echo hi -> rc 0
  (cd "$T/work" && $sh -c "$W_ECHO") >"$o" 2>&1
  [ "$(rc_of "$o")" = 0 ] && [ "$(body_of "$o" | grep -c '^hi$')" = 1 ] && pass "$sh echo-hi" || fail "$sh echo-hi" "$(cat "$o")"
  # 2. seq 1 200000; exit 3 -> rc 3, head starts 1, tail ends 200000
  (cd "$T/work" && $sh -c "$W_SEQ") >"$o" 2>&1
  first=$(body_of "$o" | head -n 1); last=$(body_of "$o" | grep -v '^$' | tail -n 1)
  [ "$(rc_of "$o")" = 3 ] && [ "$first" = 1 ] && [ "$last" = 200000 ] && grep -q 'verify output truncated: 200000 lines' "$o" && [ "$(wc -c <"$o")" -lt 3000 ] \
    && pass "$sh seq-exit-3" || fail "$sh seq-exit-3" "rc=$(rc_of "$o") first=$first last=$last"
  # 3. syntax error -> rc 2, bash message, no wrapper noise
  (cd "$T/work" && $sh -c "$W_SYN") >"$o" 2>&1
  [ "$(rc_of "$o")" = 2 ] && grep -q 'syntax error' "$o" && ! grep -Eq '_mf|mktemp|_lines' "$o" && pass "$sh syntax-error" || fail "$sh syntax-error" "$(cat "$o")"
  # 4. TMPDIR missing -> command still runs, rc 4
  (cd "$T/work" && TMPDIR=/nonexistent-dir $sh -c "$W_TMP") >"$o" 2>&1
  [ "$(rc_of "$o")" = 4 ] && grep -q '^hi$' "$o" && pass "$sh tmpdir-missing" || fail "$sh tmpdir-missing" "$(cat "$o")"
  # 5. no temp file at all (mktemp fails) -> pipe fallback, rc of the user command, head+tail kept
  (cd "$T/work" && PATH="$T/bin:$PATH" $sh -c "$W_FB") >"$o" 2>&1
  first=$(body_of "$o" | head -n 1); last=$(body_of "$o" | grep -v '^$' | tail -n 1)
  [ "$(rc_of "$o")" = 5 ] && [ "$first" = 1 ] && [ "$last" = 200000 ] && grep -q 'verify output truncated: 200000 lines' "$o" && [ "$(wc -c <"$o")" -lt 3000 ] \
    && pass "$sh no-tempfile-fallback" || fail "$sh no-tempfile-fallback" "rc=$(rc_of "$o") first=$first last=$last"
  (cd "$T/work" && PATH="$T/bin:$PATH" $sh -c "$W_FBS") >"$o" 2>&1
  [ "$(rc_of "$o")" = 7 ] && grep -q '^small$' "$o" && ! grep -q truncated "$o" && pass "$sh no-tempfile-small" || fail "$sh no-tempfile-small" "$(cat "$o")"
  # 6. 100000-char single line -> head and tail kept, bounded size
  (cd "$T/work" && $sh -c "$W_LONG") >"$o" 2>&1
  sz=$(wc -c <"$o")
  [ "$(rc_of "$o")" = 0 ] && grep -q 'verify output truncated: 1 lines' "$o" && [ "$sz" -lt 8000 ] && [ "$sz" -gt 6000 ] && pass "$sh long-line" || fail "$sh long-line" "size=$sz rc=$(rc_of "$o")"
  # 7. multibyte text at the cut: the head cut (3500 characters = 7000 bytes of 'ż') is valid UTF-8; the tail keeps the last
  #    line (tail -c may split the first character: core/loop.ts drops the U+FFFD right after the truncation marker)
  (cd "$T/work" && LC_ALL=C.UTF-8 $sh -c "$W_MB") >"$o" 2>&1
  headpart=$(sed '/verify output truncated/,$d' "$o")
  [ "$(rc_of "$o")" = 0 ] && grep -aq 'verify output truncated: 4 lines' "$o" && printf '%s' "$headpart" | iconv -f UTF-8 -t UTF-8 >/dev/null 2>&1 \
    && [ "$(printf '%s' "$headpart" | tr -d '\n' | wc -c | tr -d ' ')" = 7000 ] && body_of "$o" | grep -av '^$' | tail -n 1 | grep -aq '^końcówka$' && pass "$sh multibyte-cut" || fail "$sh multibyte-cut" "rc=$(rc_of "$o") head_bytes=${#headpart}"
  # 8. a command that reads stdin does not hang
  start=$(date +%s)
  (cd "$T/work" && timeout 20 $sh -c "$W_STDIN" < <(sleep 30)) >"$o" 2>&1
  took=$(( $(date +%s) - start ))
  [ "$(rc_of "$o")" = 6 ] && grep -q 'got:\[\]' "$o" && [ "$took" -lt 10 ] && pass "$sh stdin-no-hang" || fail "$sh stdin-no-hang" "took=${took}s $(cat "$o")"
  # 9. cwd with a space and a single quote
  rm -f "$T/a b'c/made.txt"
  (cd "$T/work" && $sh -c "$W_CWD") >"$o" 2>&1
  [ "$(rc_of "$o")" = 0 ] && grep -qF "$T/a b'c" "$o" && [ -f "$T/a b'c/made.txt" ] && [ ! -f "$T/work/made.txt" ] && pass "$sh cwd-space-quote" || fail "$sh cwd-space-quote" "$(cat "$o")"
  # 10. A-10: a command killed by a signal -> rc 137, no job-status line of the wrapper shell (temp file and pipe fallback)
  (cd "$T/work" && $sh -c "$W_KILL") >"$o" 2>&1
  [ "$(rc_of "$o")" = 137 ] && grep -q '^before$' "$o" && ! grep -q 'mutualist-verify: line' "$o" && ! grep -q 'Killed' "$o" && pass "$sh kill-9" || fail "$sh kill-9" "$(cat "$o")"
  (cd "$T/work" && PATH="$T/bin:$PATH" $sh -c "$W_KILL") >"$o" 2>&1
  [ "$(rc_of "$o")" = 137 ] && grep -q '^before$' "$o" && ! grep -q 'mutualist-verify: line' "$o" && ! grep -q 'Killed' "$o" && pass "$sh kill-9-fallback" || fail "$sh kill-9-fallback" "$(cat "$o")"
done

if [ "$FAILS" -gt 0 ]; then echo "verify-wrapper: $FAILS FAILED"; exit 1; fi
echo "verify-wrapper: all PASS"
