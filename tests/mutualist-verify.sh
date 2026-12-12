#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$tmp"' EXIT

mkdir -p "$tmp/work/sub"
gen_wrapper() {
    local cmd="$1" cwd="$2" session_cwd="$3"
    local deno_bin=""
    if command -v deno >/dev/null 2>&1; then
        deno_bin=$(command -v deno)
    elif [ -n "${HOME:-}" ] && [ -x "${HOME}/.local/bin/deno" ]; then
        deno_bin="${HOME}/.local/bin/deno"
    fi
    if [ -n "$deno_bin" ]; then
        "$deno_bin" eval --sloppy-imports --no-lock \
            "import { buildVerifyWrapperCommand } from '${root}/plugins/mutualist/core/loop.ts';
             console.log(buildVerifyWrapperCommand(Deno.args[0], Deno.args[1], Deno.args[2]));" \
            "$cmd" "$cwd" "$session_cwd"
        return 0
    fi
    if [ ! -d "$tmp/core-ts" ]; then
        cp -R "$root/plugins/mutualist/core" "$tmp/core-ts"
        python3 - "$tmp/core-ts" <<'PY'
import pathlib, re, sys
root = pathlib.Path(sys.argv[1])
for f in root.glob('*.ts'):
    txt = f.read_text()
    txt = re.sub(r"from\s+'(\./[^']+)'", r"from '\1.ts'", txt)
    f.write_text(txt)
PY
    fi
    node --experimental-strip-types -e "
      import { buildVerifyWrapperCommand } from '${tmp}/core-ts/loop.ts';
      console.log(buildVerifyWrapperCommand(process.argv[1], process.argv[2], process.argv[3]));
    " "$cmd" "$cwd" "$session_cwd"
}

run_case() {
    local cmd="$1" cwd="$2" session_cwd="$3"
    local wrapped
    wrapped=$(gen_wrapper "$cmd" "$cwd" "$session_cwd")
    bash -c "$wrapped"
}

# 1. Long output (seq 1 200000; exit 3): preserves RC=3, head line 1, truncation banner, and tail line 200000
out_seq=$(run_case "seq 1 200000; exit 3" "$tmp/work/sub" "$tmp/work")
last_line=$(printf '%s\n' "$out_seq" | tail -n 1)
[ "$last_line" = "__MUTUALIST_RC__=3" ] || { echo "seq case bad RC: $last_line"; exit 1; }
printf '%s\n' "$out_seq" | grep -qx '1' || { echo "seq case missing head line 1"; exit 1; }
printf '%s\n' "$out_seq" | grep -qx '60' || { echo "seq case missing head line 60"; exit 1; }
! printf '%s\n' "$out_seq" | grep -qx '61' || { echo "seq case unexpectedly kept line 61"; exit 1; }
printf '%s\n' "$out_seq" | grep -qF '... [verify output truncated: 200000 lines] ...' || { echo "seq case missing truncation marker"; exit 1; }
printf '%s\n' "$out_seq" | grep -qx '199941' || { echo "seq case missing tail line 199941"; exit 1; }
printf '%s\n' "$out_seq" | grep -qx '200000' || { echo "seq case missing tail line 200000"; exit 1; }

# 2. Short non-zero exit (exit 3) in session_cwd
out_rc=$(run_case "exit 3" "$tmp/work" "$tmp/work")
last_rc=$(printf '%s\n' "$out_rc" | tail -n 1)
[ "$last_rc" = "__MUTUALIST_RC__=3" ] || { echo "exit 3 case bad RC: $last_rc"; exit 1; }

# 3. Invalid shell syntax ('if then broken'): non-zero RC marker emitted and NO internal wrapper leakage in body
out_syn=$(run_case "if then broken" "$tmp/work" "$tmp/work")
last_syn=$(printf '%s\n' "$out_syn" | tail -n 1)
case "$last_syn" in
    __MUTUALIST_RC__=0|__MUTUALIST_RC__=) echo "syntax error unexpectedly gave RC=0: $last_syn"; exit 1 ;;
    __MUTUALIST_RC__=[1-9]*) ;;
    *) echo "syntax error missing RC marker: $last_syn"; exit 1 ;;
esac
body_syn=$(printf '%s\n' "$out_syn" | sed '$d')
if printf '%s\n' "$body_syn" | grep -Eq '_mf=\$\(mktemp|tail -n 60|head -n 60|\.mutualist-verify-|__MUTUALIST_RC__'; then
    echo "syntax error leaked wrapper code:"
    printf '%s\n' "$body_syn"
    exit 1
fi

# 4. Also verify trailing-slash TMPDIR leaves no leftover temp files behind
leftover_before=$(find "${TMPDIR:-/tmp}" -maxdepth 1 -name '.mutualist-verify-*' 2>/dev/null | wc -l | tr -d ' ')
out_ok=$(run_case "echo verify-ok" "$tmp/work" "$tmp/work")
[ "$(printf '%s\n' "$out_ok" | tail -n 1)" = "__MUTUALIST_RC__=0" ] || { echo "echo case failed"; exit 1; }
printf '%s\n' "$out_ok" | grep -qx 'verify-ok' || { echo "echo case missing output"; exit 1; }
leftover_after=$(find "${TMPDIR:-/tmp}" -maxdepth 1 -name '.mutualist-verify-*' 2>/dev/null | wc -l | tr -d ' ')
[ "$leftover_after" = "$leftover_before" ] || { echo "verify temp file leaked"; exit 1; }
