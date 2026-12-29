#!/usr/bin/env bash
# Host detection and handoff ids: handoff-path, handoff-load, tldr-flag and tldr-hook (skills/handoff/bin/host-lib)
# over a temp HOME, never the real one. Each host signal must land every helper in that host's data root; no signal
# exits 2 naming JUNK_DRAWER_RUNTIME and writes nothing; short ids are 8 hex chars and never a timestamp prefix;
# handoff-load lists an ambiguous fragment instead of guessing.
# Run: bash tests/hosts.sh. Every check is an explicit `if`/`[ ]` so `set -e` catches it.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
skills="$root/plugins/junkd/skills"
tmp=$(cd "$(mktemp -d "${TMPDIR:-/tmp}/T15-hosts-$$.XXXXXX")" && pwd -P)
trap 'rm -rf "$tmp"' EXIT
H="$tmp/home"
TERSE='TL;DR MODE ON'

fail() { echo "hosts tests: $*" >&2; exit 1; }
# A pbcopy stub first on PATH: handoff-path copies the id, and a test must not touch the real clipboard.
mkdir -p "$tmp/stub"
printf '#!/bin/sh\ncat >/dev/null\n' > "$tmp/stub/pbcopy" && chmod +x "$tmp/stub/pbcopy"
# No host signal at all; each call adds the ones the host it plays sets.
noh=(env -u CLAUDECODE -u CLAUDE_PLUGIN_ROOT -u CLAUDE_CONFIG_DIR -u CLAUDE_CODE_SESSION_ID -u CODEX_THREAD_ID
    -u CODEX_HOME -u PLUGIN_ROOT -u KIMI_PLUGIN_ROOT -u KIMI_CODE_HOME -u KIMI_SESSION_ID -u OPENCODE -u OPENCODE_PID
    -u ANTIGRAVITY_AGENT -u ANTIGRAVITY_CONVERSATION_ID -u ANTIGRAVITY_TRAJECTORY_ID -u ANTIGRAVITY_APP_DATA_DIR
    -u ANTIGRAVITY_LS_ADDRESS -u ANTIGRAVITY_CLI_ALIAS -u ANTIGRAVITY_SOURCE_METADATA -u PLUGIN_DATA
    -u ANTIGRAVITY_CONFIG_DIR -u JD_DATA -u XDG_DATA_HOME -u JUNK_DRAWER_RUNTIME HOME="$H" PATH="$tmp/stub:$PATH")

# The helpers as an installed copy at <dir>/skills/<skill>/bin (what a host's $0 shows), real files as installers
# leave them.
install_at() { # <dir>
    mkdir -p "$1/skills"
    for s in handoff tldr handon; do cp -RL "$skills/$s" "$1/skills/$s"; done
}

# ---------------------------------------------------------------- each signal -> that host's data root, for all four
# probe <what> <handoffs dir> <flag dir> <skills dir> [VAR=value ...]: handoff-path's path, handoff-load's source,
# tldr-flag's flag file and tldr-hook's reading of it all sit in that host's root; nothing else appears under $HOME.
probe() {
    local what=$1 handoffs=$2 flags=$3 dir=$4 out path
    shift 4
    rm -rf "$H" "$tmp/xdg"
    mkdir -p "$H"
    out=$("${noh[@]}" "$@" "$dir/handoff/bin/handoff-path") || fail "$what: handoff-path exited non-zero"
    path=$(head -1 <<<"$out")
    [ "${path%/*}" = "$handoffs" ] || fail "$what: handoff-path wrote to ${path%/*}, expected $handoffs"
    [ -d "$handoffs" ] || fail "$what: handoff-path did not create $handoffs"
    printf '# fixture %s\n' "$what" > "$handoffs/2026-01-01T00-00_f1x7a9e0.md"
    for load in "$dir/handoff/bin/handoff-load" "$dir/handon/bin/handoff-load"; do
        out=$("${noh[@]}" "$@" "$load" f1x7a9e0) || fail "$what: $load exited non-zero"
        rg -qF "# fixture $what" <<<"$out" || fail "$what: $load did not read $handoffs, got: $out"
    done
    out=$("${noh[@]}" "$@" "$dir/tldr/bin/tldr-flag" on) || fail "$what: tldr-flag on exited non-zero"
    [ -f "$flags/tldr-on" ] || fail "$what: tldr-flag on did not write $flags/tldr-on"
    out=$("${noh[@]}" "$@" "$dir/tldr/bin/tldr-hook") || fail "$what: tldr-hook exited non-zero"
    rg -qF "$TERSE" <<<"$out" || fail "$what: tldr-hook did not read $flags/tldr-on, got: $out"
    "${noh[@]}" "$@" "$dir/tldr/bin/tldr-flag" off >/dev/null || fail "$what: tldr-flag off exited non-zero"
    out=$("${noh[@]}" "$@" "$dir/tldr/bin/tldr-hook") || fail "$what: tldr-hook (off) exited non-zero"
    [ -z "$out" ] || fail "$what: tldr-hook after off is not silent, got: $out"
    # nothing outside the host's root: only its top folder exists under $HOME
    local top
    top=$(cd "$H" && find . -mindepth 1 -maxdepth 1 | sort | tr '\n' ' ')
    case "$handoffs" in
        "$H"/*) [ "$top" = "./$(cut -d/ -f1 <<<"${handoffs#"$H"/}") " ] || fail "$what: wrote under \$HOME: $top" ;;
        *) [ -z "$top" ] || fail "$what: wrote under \$HOME although its root is elsewhere: $top" ;;
    esac
}

repo="$skills"
claude_h="$H/.claude/handoffs" claude_f="$H/.claude/junkd"
codex_h="$H/.codex/junk-drawer/handoffs" codex_f="$H/.codex/junk-drawer"
kimi_h="$H/.kimi-code/junk-drawer/handoffs" kimi_f="$H/.kimi-code/junk-drawer"
oc_h="$H/.local/share/opencode/junk-drawer/handoffs" oc_f="$H/.local/share/opencode/junk-drawer"
agy_h="$H/.gemini/antigravity-cli/junk-drawer/handoffs" agy_f="$H/.gemini/antigravity-cli/junk-drawer"

# explicit runtime, each value, and over a contrary signal
probe "runtime claude" "$claude_h" "$claude_f" "$repo" JUNK_DRAWER_RUNTIME=claude
probe "runtime codex" "$codex_h" "$codex_f" "$repo" JUNK_DRAWER_RUNTIME=codex CLAUDECODE=1
probe "runtime kimi" "$kimi_h" "$kimi_f" "$repo" JUNK_DRAWER_RUNTIME=kimi CLAUDECODE=1
probe "runtime opencode" "$oc_h" "$oc_f" "$repo" JUNK_DRAWER_RUNTIME=opencode CLAUDECODE=1
probe "runtime agy" "$agy_h" "$agy_f" "$repo" JUNK_DRAWER_RUNTIME=agy CLAUDECODE=1
# Claude Code
probe "CLAUDECODE" "$claude_h" "$claude_f" "$repo" CLAUDECODE=1
probe "CLAUDECODE over CODEX_THREAD_ID" "$claude_h" "$claude_f" "$repo" CLAUDECODE=1 CODEX_THREAD_ID=x
probe "CLAUDE_PLUGIN_ROOT" "$claude_h" "$claude_f" "$repo" CLAUDE_PLUGIN_ROOT="$root/plugins/junkd"
probe "CLAUDECODE with CLAUDE_CONFIG_DIR" "$tmp/cc/handoffs" "$tmp/cc/junkd" "$repo" CLAUDECODE=1 CLAUDE_CONFIG_DIR="$tmp/cc"
probe "CLAUDE_CONFIG_DIR alone" "$tmp/cc/handoffs" "$tmp/cc/junkd" "$repo" CLAUDE_CONFIG_DIR="$tmp/cc"
# Codex: its bash tool's thread id; its hooks' PLUGIN_ROOT (with CLAUDE_PLUGIN_ROOT, the same path)
probe "CODEX_THREAD_ID" "$codex_h" "$codex_f" "$repo" CODEX_THREAD_ID=0199c3a2-7b1e-7cc0-9a51-3f2b8d7e6a10
probe "CODEX_THREAD_ID over CLAUDE_CONFIG_DIR" "$codex_h" "$codex_f" "$repo" CODEX_THREAD_ID=x CLAUDE_CONFIG_DIR="$tmp/cc"
probe "Codex hook, PLUGIN_ROOT under .codex" "$codex_h" "$codex_f" "$repo" \
    PLUGIN_ROOT="$H/.codex/plugins/cache/junk-drawer/junkd/0.4.0" CLAUDE_PLUGIN_ROOT="$H/.codex/plugins/cache/junk-drawer/junkd/0.4.0"
probe "Codex hook, PLUGIN_ROOT under CODEX_HOME" "$tmp/cx/junk-drawer/handoffs" "$tmp/cx/junk-drawer" "$repo" CODEX_HOME="$tmp/cx" \
    PLUGIN_ROOT="$tmp/cx/plugins/cache/junk-drawer/junkd/0.4.0" CLAUDE_PLUGIN_ROOT="$tmp/cx/plugins/cache/junk-drawer/junkd/0.4.0" \
    CLAUDE_CONFIG_DIR="$tmp/cc"
# a PLUGIN_ROOT outside any Codex home is no Codex signal: CLAUDE_PLUGIN_ROOT beside it still means Claude Code,
# also when the Codex home's path appears inside it further down
probe "PLUGIN_ROOT outside .codex, no CODEX_HOME" "$claude_h" "$claude_f" "$repo" PLUGIN_ROOT="$tmp/elsewhere/junkd" \
    CLAUDE_PLUGIN_ROOT="$tmp/elsewhere/junkd"
probe "PLUGIN_ROOT holding CODEX_HOME's path further down" "$claude_h" "$claude_f" "$repo" CODEX_HOME="$tmp/cx" \
    PLUGIN_ROOT="$tmp/elsewhere$tmp/cx/plugins/junkd" CLAUDE_PLUGIN_ROOT="$tmp/elsewhere$tmp/cx/plugins/junkd"
# a sibling of the Codex home (its path plus a suffix) is outside it: no Codex signal
probe "PLUGIN_ROOT under a sibling of CODEX_HOME" "$claude_h" "$claude_f" "$repo" CODEX_HOME="$tmp/cx" \
    PLUGIN_ROOT="$tmp/cx2/plugins/junkd" CLAUDE_PLUGIN_ROOT="$tmp/cx2/plugins/junkd"
# a CODEX_HOME spelled with a trailing slash still contains its plugins
probe "PLUGIN_ROOT under CODEX_HOME with a trailing slash" "$tmp/cx//junk-drawer/handoffs" "$tmp/cx//junk-drawer" "$repo" \
    CODEX_HOME="$tmp/cx/" PLUGIN_ROOT="$tmp/cx/plugins/junkd" CLAUDE_PLUGIN_ROOT="$tmp/cx/plugins/junkd"
probe "CODEX_HOME alone" "$tmp/cx/junk-drawer/handoffs" "$tmp/cx/junk-drawer" "$repo" CODEX_HOME="$tmp/cx"
# Kimi Code: its hooks' KIMI_PLUGIN_ROOT; its bash tool runs the helper from <home>/plugins/managed/<plugin>/
probe "KIMI_PLUGIN_ROOT" "$kimi_h" "$kimi_f" "$repo" KIMI_PLUGIN_ROOT="$root/plugins/junkd"
install_at "$tmp/km/plugins/managed/junkd"
probe "\$0 under plugins/managed" "$tmp/km/junk-drawer/handoffs" "$tmp/km/junk-drawer" "$tmp/km/plugins/managed/junkd/skills" \
    KIMI_CODE_HOME="$tmp/km" CLAUDE_CONFIG_DIR="$tmp/cc"
probe "\$0 under plugins/managed, no KIMI_CODE_HOME" "$kimi_h" "$kimi_f" "$tmp/km/plugins/managed/junkd/skills"
# Kimi's helper path wins over an OPENCODE inherited from a parent OpenCode shell: the script's own location names
# the install that runs it
probe "\$0 under plugins/managed over OPENCODE" "$kimi_h" "$kimi_f" "$tmp/km/plugins/managed/junkd/skills" OPENCODE=1 \
    OPENCODE_PID=4242
probe "KIMI_CODE_HOME alone" "$tmp/km/junk-drawer/handoffs" "$tmp/km/junk-drawer" "$repo" KIMI_CODE_HOME="$tmp/km"
# step 3 order: with only config-dir variables, CODEX_HOME comes before KIMI_CODE_HOME
probe "CODEX_HOME over KIMI_CODE_HOME" "$tmp/cx/junk-drawer/handoffs" "$tmp/cx/junk-drawer" "$repo" CODEX_HOME="$tmp/cx" \
    KIMI_CODE_HOME="$tmp/km"
# Kimi keeps a local-path install's plugin-root bin/ as an absolute symlink into the checkout: the helper reached
# through it is still under plugins/managed/ (the logical path, not the resolved one)
mkdir -p "$tmp/km2/plugins/managed/junkd"
ln -s "$repo/junkd/bin" "$tmp/km2/plugins/managed/junkd/bin"
rm -rf "$H" && mkdir -p "$H"
out=$("${noh[@]}" "$tmp/km2/plugins/managed/junkd/bin/handoff-path") || fail "managed bin link: handoff-path exited non-zero"
[ "$(head -1 <<<"$out" | sed 's#/[^/]*$##')" = "$kimi_h" ] || fail "managed bin link: handoff-path wrote $(head -1 <<<"$out"), expected under $kimi_h"
"${noh[@]}" "$tmp/km2/plugins/managed/junkd/bin/tldr-flag" on >/dev/null || fail "managed bin link: tldr-flag on exited non-zero"
[ -f "$kimi_f/tldr-on" ] || fail "managed bin link: tldr-flag on did not write $kimi_f/tldr-on"

# OpenCode: what it exports to its bash tool (OPENCODE, OPENCODE_PID), even beside a profile's CLAUDE_CONFIG_DIR
# (the observed leak into Claude Code); a skills install under .agents/skills or .opencode
probe "OPENCODE" "$oc_h" "$oc_f" "$repo" OPENCODE=1
probe "OPENCODE_PID over CLAUDE_CONFIG_DIR" "$oc_h" "$oc_f" "$repo" OPENCODE_PID=4242 CLAUDE_CONFIG_DIR="$tmp/cc"
probe "OPENCODE with XDG_DATA_HOME" "$tmp/xdg/opencode/junk-drawer/handoffs" "$tmp/xdg/opencode/junk-drawer" "$repo" OPENCODE=1 \
    XDG_DATA_HOME="$tmp/xdg"
install_at "$tmp/proj/.agents"
probe "\$0 under .agents/skills" "$oc_h" "$oc_f" "$tmp/proj/.agents/skills" CLAUDE_CONFIG_DIR="$tmp/cc"
install_at "$tmp/proj2/.opencode"
probe "\$0 under .opencode" "$oc_h" "$oc_f" "$tmp/proj2/.opencode/skills"

# Antigravity CLI (agy): ANTIGRAVITY_AGENT, ANTIGRAVITY_CONVERSATION_ID, ANTIGRAVITY_LS_ADDRESS, PLUGIN_DATA,
# PLUGIN_ROOT / $0 under .gemini/config/plugins or .antigravity-plugin, and ANTIGRAVITY_APP_DATA_DIR override.
# CRITICAL PRECEDENCE: ANTIGRAVITY_* / PLUGIN_DATA must beat .agents/skills (which agy also scans) and OPENCODE.
probe "ANTIGRAVITY_AGENT" "$agy_h" "$agy_f" "$repo" ANTIGRAVITY_AGENT=1
probe "ANTIGRAVITY_CONVERSATION_ID" "$agy_h" "$agy_f" "$repo" ANTIGRAVITY_CONVERSATION_ID=5ff1a676-1436-43ba-aa10-c5913ffe20cd
probe "ANTIGRAVITY_LS_ADDRESS" "$agy_h" "$agy_f" "$repo" ANTIGRAVITY_LS_ADDRESS=127.0.0.1:42424
probe "PLUGIN_DATA" "$agy_h" "$agy_f" "$repo" PLUGIN_DATA="$tmp/pdata"
probe "ANTIGRAVITY_AGENT with ANTIGRAVITY_APP_DATA_DIR" "$tmp/agy-app/junk-drawer/handoffs" "$tmp/agy-app/junk-drawer" "$repo" \
    ANTIGRAVITY_AGENT=1 ANTIGRAVITY_APP_DATA_DIR="$tmp/agy-app" CLAUDE_CONFIG_DIR="$tmp/cc"
probe "ANTIGRAVITY_APP_DATA_DIR alone" "$tmp/agy-app/junk-drawer/handoffs" "$tmp/agy-app/junk-drawer" "$repo" \
    ANTIGRAVITY_APP_DATA_DIR="$tmp/agy-app"
probe "ANTIGRAVITY_AGENT over .agents/skills" "$agy_h" "$agy_f" "$tmp/proj/.agents/skills" ANTIGRAVITY_AGENT=1
probe "ANTIGRAVITY_CONVERSATION_ID over .agents/skills" "$agy_h" "$agy_f" "$tmp/proj/.agents/skills" \
    ANTIGRAVITY_CONVERSATION_ID=5ff1a676-1436-43ba-aa10-c5913ffe20cd
probe "ANTIGRAVITY_LS_ADDRESS over .agents/skills" "$agy_h" "$agy_f" "$tmp/proj/.agents/skills" \
    ANTIGRAVITY_LS_ADDRESS=127.0.0.1:42424
probe "PLUGIN_DATA over .agents/skills" "$agy_h" "$agy_f" "$tmp/proj/.agents/skills" PLUGIN_DATA="$tmp/pdata"
install_at "$tmp/gcfg/.gemini/config/plugins/junkd"
probe "\$0 under .gemini/config/plugins" "$agy_h" "$agy_f" "$tmp/gcfg/.gemini/config/plugins/junkd/skills" OPENCODE=1
probe "PLUGIN_ROOT under .gemini/config/plugins" "$agy_h" "$agy_f" "$repo" \
    PLUGIN_ROOT="$H/.gemini/config/plugins/junkd"

# OpenCode runs no hook: `on` says it only records the flag; the hosts with a hook do not say so
rm -rf "$H" && mkdir -p "$H"
out=$("${noh[@]}" OPENCODE=1 "$repo/tldr/bin/tldr-flag" on) || fail "opencode on: exited non-zero"
rg -qF 'OpenCode runs no hook' <<<"$out" || fail "opencode on: does not say OpenCode runs no hook, got: $out"
for host in claude codex kimi agy; do
    out=$("${noh[@]}" JUNK_DRAWER_RUNTIME=$host "$repo/tldr/bin/tldr-flag" on) || fail "$host on: exited non-zero"
    [ "$out" = "TL;DR mode ON (all sessions with the plugin). Use tldr off to stop." ] || fail "$host on: got $out"
done

# ---------------------------------------------------------------- no signal: exit 2, the message, nothing written
for helper in handoff/bin/handoff-path handoff/bin/handoff-load handon/bin/handoff-load "tldr/bin/tldr-flag on" \
    "tldr/bin/tldr-flag status" tldr/bin/tldr-hook; do
    for dir in "$repo" "$tmp/proj-none"; do
        rm -rf "$H" && mkdir -p "$H"
        [ "$dir" = "$repo" ] || { rm -rf "$dir"; install_at "$dir"; dir="$dir/skills"; }
        hbin=${helper%% *}; harg=${helper#"$hbin"}; harg=${harg# }
        set +e
        out=$("${noh[@]}" "$dir/$hbin" ${harg:+$harg} 2>&1)
        rc=$?
        set -e
        [ "$rc" = 2 ] || fail "no signal: $helper exited $rc, expected 2 ($out)"
        [ "$(wc -l <<<"$out" | tr -d ' ')" = 1 ] && rg -qF 'JUNK_DRAWER_RUNTIME' <<<"$out" ||
            fail "no signal: $helper did not print one line naming JUNK_DRAWER_RUNTIME, got: $out"
        [ -z "$(find "$H" -mindepth 1)" ] || fail "no signal: $helper wrote under \$HOME: $(find "$H" -mindepth 1)"
    done
done
# a value that names no host is the same error
set +e
out=$("${noh[@]}" JUNK_DRAWER_RUNTIME=cursor CLAUDECODE=1 "$repo/tldr/bin/tldr-flag" on 2>&1)
rc=$?
set -e
[ "$rc" = 2 ] && rg -qF 'JUNK_DRAWER_RUNTIME' <<<"$out" || fail "JUNK_DRAWER_RUNTIME=cursor: exited $rc, got: $out"
[ ! -e "$H/.claude" ] || fail "JUNK_DRAWER_RUNTIME=cursor: wrote under \$HOME/.claude"

# ---------------------------------------------------------------- status and off create nothing
for host in claude codex kimi opencode agy; do
    for arg in status off; do
        rm -rf "$H" && mkdir -p "$H"
        out=$("${noh[@]}" JUNK_DRAWER_RUNTIME=$host "$repo/tldr/bin/tldr-flag" $arg) || fail "$host $arg: exited non-zero"
        [ -z "$(find "$H" -mindepth 1)" ] || fail "$host tldr-flag $arg created $(find "$H" -mindepth 1 | head -3)"
    done
done

# ---------------------------------------------------------------- handoff-path failures leave nothing behind
# an unwritable data root: exit 1, no path printed
rm -rf "$H" && mkdir -p "$H" && chmod 555 "$H"
set +e
out=$("${noh[@]}" JUNK_DRAWER_RUNTIME=codex "$repo/handoff/bin/handoff-path" 2>/dev/null)
rc=$?
set -e
chmod 755 "$H"
[ "$rc" = 1 ] && [ -z "$out" ] || fail "unwritable root: handoff-path exited $rc and printed: $out"
[ -z "$(find "$H" -mindepth 1)" ] || fail "unwritable root: handoff-path left $(find "$H" -mindepth 1)"

# ---------------------------------------------------------------- short ids
path_id() { "${noh[@]}" "$@" "$repo/handoff/bin/handoff-path" | tail -1; }
is_hex8() { [[ "$1" =~ ^[0-9a-f]{8}$ ]]; }
# no session id (OpenCode, Kimi, Codex without one): two calls in the same second differ
for host in opencode kimi codex; do
    # up to 60 tries, each begun at the start of a second: on a loaded machine two calls rarely fit in one
    for _ in $(seq 60); do
        s0=$(date +%s); while [ "$(date +%s)" = "$s0" ]; do sleep 0.01; done
        s1=$(date +%s)
        a=$(path_id JUNK_DRAWER_RUNTIME=$host)
        b=$(path_id JUNK_DRAWER_RUNTIME=$host)
        [ "$(date +%s)" = "$s1" ] && break
    done
    [ "$(date +%s)" = "$s1" ] || fail "$host: could not make two calls within one second"
    is_hex8 "$a" && is_hex8 "$b" || fail "$host: ids are not 8 hex chars: $a $b"
    [ "$a" != "$b" ] || fail "$host: two calls in the same second gave the same id $a"
    case "$s1" in "$a"*) fail "$host: the id $a is a prefix of the epoch $s1" ;; esac
done
# a Codex thread id is a UUIDv7: never its timestamp prefix, the same thread keeps its id, two threads of the same
# moment differ
v7a=01a15435-f9b6-7351-b2f0-8b19650c5d20
v7b=01a15435-f9b6-7aaa-9c01-0d1e2f3a4b5c
a=$(path_id CODEX_THREAD_ID=$v7a)
is_hex8 "$a" || fail "UUIDv7: id is not 8 hex chars: $a"
[ "$a" != "${v7a:0:8}" ] || fail "UUIDv7: the id is the thread id's timestamp prefix $a"
[ "$a" = "$(printf '%s' "$v7a" | shasum -a 1 | cut -c1-8)" ] || fail "UUIDv7: the id $a is not the hash of the thread id"
[ "$(path_id CODEX_THREAD_ID=$v7a)" = "$a" ] || fail "UUIDv7: the same thread gave a different id"
[ "$(path_id CODEX_THREAD_ID=$v7b)" != "$a" ] || fail "UUIDv7: two threads with the same timestamp share an id"
# a Kimi session id is hashed too
k=$(path_id JUNK_DRAWER_RUNTIME=kimi KIMI_SESSION_ID=session_a9cdb046-fa37-4906-9616-86a5c6b1782f)
[ "$k" = "$(printf '%s' session_a9cdb046-fa37-4906-9616-86a5c6b1782f | shasum -a 1 | cut -c1-8)" ] ||
    fail "kimi: the id $k is not the hash of KIMI_SESSION_ID"
# Claude Code: a UUIDv4 session id, whose first 8 hex chars are random, is used as it is (the pane spells ids so)
[ "$(path_id CLAUDECODE=1 CLAUDE_CODE_SESSION_ID=9f3e2a71-5c4b-4d2e-8f10-123456789abc)" = 9f3e2a71 ] ||
    fail "claude: the id is not the session id's first 8 chars"
c1=$(path_id CLAUDECODE=1)
c2=$(path_id CLAUDECODE=1)
is_hex8 "$c1" && [ "$c1" != "$c2" ] || fail "claude without a session id: ids $c1 $c2"
# Antigravity CLI: UUIDv4 conversation id uses its first 8 hex chars (lowercased); non-hex or empty hashes cleanly
[ "$(path_id ANTIGRAVITY_AGENT=1 ANTIGRAVITY_CONVERSATION_ID=5ff1a676-1436-43ba-aa10-c5913ffe20cd)" = 5ff1a676 ] ||
    fail "agy: the id is not ANTIGRAVITY_CONVERSATION_ID's first 8 chars"
[ "$(path_id ANTIGRAVITY_AGENT=1 ANTIGRAVITY_CONVERSATION_ID=5FF1A676-1436-43BA-AA10-C5913FFE20CD)" = 5ff1a676 ] ||
    fail "agy: uppercase UUIDv4 conversation id was not lowercased to 5ff1a676"
agy_bad=$(path_id ANTIGRAVITY_AGENT=1 "ANTIGRAVITY_CONVERSATION_ID=../evil")
is_hex8 "$agy_bad" || fail "agy: non-UUID conversation id did not sanitize to 8 hex chars: $agy_bad"
g1=$(path_id ANTIGRAVITY_AGENT=1)
g2=$(path_id ANTIGRAVITY_AGENT=1)
is_hex8 "$g1" && is_hex8 "$g2" && [ "$g1" != "$g2" ] || fail "agy without a conversation id: ids $g1 $g2"

# no shasum: md5sum, else md5 -q, hashes the id (stubs that print the real MD5, so the fallback is pinned on any
# platform); no hash tool at all: exit 1, no path, no folder
py=$(command -v python3)
mkdir -p "$tmp/m5" "$tmp/m5q" "$tmp/nohash"
for d in m5 m5q nohash; do
    for t in bash mkdir date od tr cut; do ln -s "$(command -v $t)" "$tmp/$d/$t"; done
    cp "$tmp/stub/pbcopy" "$tmp/$d/pbcopy"
done
printf '#!%s\nimport hashlib, sys\nprint(hashlib.md5(sys.stdin.buffer.read()).hexdigest() + "  -")\n' "$py" > "$tmp/m5/md5sum"
printf '#!%s\nimport hashlib, sys\nassert sys.argv[1:] == ["-q"]\nprint(hashlib.md5(sys.stdin.buffer.read()).hexdigest())\n' "$py" > "$tmp/m5q/md5"
chmod +x "$tmp/m5/md5sum" "$tmp/m5q/md5"
want=$("$py" -c 'import hashlib, sys; print(hashlib.md5(sys.argv[1].encode()).hexdigest()[:8])' "$v7a")
for d in m5 m5q; do
    rm -rf "$H" && mkdir -p "$H"
    got=$("${noh[@]}" PATH="$tmp/$d" CODEX_THREAD_ID=$v7a "$tmp/$d/bash" "$repo/handoff/bin/handoff-path" | tail -1) ||
        fail "no shasum ($d): handoff-path exited non-zero"
    [ "$got" = "$want" ] || fail "no shasum ($d): id $got, expected the MD5 prefix $want"
done
rm -rf "$H" && mkdir -p "$H"
set +e
out=$("${noh[@]}" PATH="$tmp/nohash" CODEX_THREAD_ID=$v7a "$tmp/nohash/bash" "$repo/handoff/bin/handoff-path" 2>"$tmp/err")
rc=$?
set -e
[ "$rc" = 1 ] && [ -z "$out" ] || fail "no hash tool: handoff-path exited $rc and printed: $out"
rg -qF 'could not derive a short id' "$tmp/err" || fail "no hash tool: no reason given: $(cat "$tmp/err")"
[ -z "$(find "$H" -mindepth 1)" ] || fail "no hash tool: handoff-path left $(find "$H" -mindepth 1)"

# ---------------------------------------------------------------- handoff-load: a fragment, an exact id, the newest
rm -rf "$H" && mkdir -p "$codex_h"
printf '# first topic\n' > "$codex_h/2026-01-01T10-00_ab12cd34.md"
printf '# second topic\n' > "$codex_h/2026-01-01T11-00_ab12ef56.md"
touch -t 202601011000 "$codex_h/2026-01-01T10-00_ab12cd34.md"
touch -t 202601011100 "$codex_h/2026-01-01T11-00_ab12ef56.md"
for load in "$repo/handoff/bin/handoff-load" "$repo/handon/bin/handoff-load"; do
    set +e
    out=$("${noh[@]}" JUNK_DRAWER_RUNTIME=codex "$load" ab12 2>"$tmp/err")
    rc=$?
    set -e
    [ "$rc" = 1 ] || fail "two matches: $load exited $rc, expected 1"
    [ -z "$out" ] || fail "two matches: $load printed a handoff: $out"
    rg -qF "several handoffs match 'ab12' in $codex_h; run again with one of these ids:" "$tmp/err" ||
        fail "two matches: $load did not say why it lists: $(cat "$tmp/err")"
    rg -q 'ab12cd34 +first topic' "$tmp/err" && rg -q 'ab12ef56 +second topic' "$tmp/err" ||
        fail "two matches: $load did not list both ids with their titles: $(cat "$tmp/err")"
    out=$("${noh[@]}" JUNK_DRAWER_RUNTIME=codex "$load" ab12cd34) || fail "exact id: $load exited non-zero"
    rg -qF '# first topic' <<<"$out" && rg -qF '# handoff: 2026-01-01T10-00_ab12cd34.md' <<<"$out" ||
        fail "exact id: $load did not load ab12cd34, got: $out"
    out=$("${noh[@]}" JUNK_DRAWER_RUNTIME=codex "$load" ef56) || fail "one match: $load exited non-zero"
    rg -qF '# second topic' <<<"$out" || fail "one match: $load did not load ab12ef56, got: $out"
    out=$("${noh[@]}" JUNK_DRAWER_RUNTIME=codex "$load") || fail "no id: $load exited non-zero"
    rg -qF '# second topic' <<<"$out" || fail "no id: $load did not load the newest, got: $out"
    set +e
    out=$("${noh[@]}" JUNK_DRAWER_RUNTIME=codex "$load" zzzz 2>&1)
    rc=$?
    set -e
    [ "$rc" = 1 ] && rg -qF "no handoff found matching 'zzzz' in $codex_h" <<<"$out" || fail "no match: $load exited $rc, got: $out"
done
# one session saved twice: its exact id loads the newer of the two, though the id matches both
printf '# older save\n' > "$codex_h/2026-01-02T09-00_77aa88bb.md"
printf '# newer save\n' > "$codex_h/2026-01-02T12-00_77aa88bb.md"
touch -t 202601020900 "$codex_h/2026-01-02T09-00_77aa88bb.md"
touch -t 202601021200 "$codex_h/2026-01-02T12-00_77aa88bb.md"
out=$("${noh[@]}" JUNK_DRAWER_RUNTIME=codex "$repo/handoff/bin/handoff-load" 77aa88bb) || fail "same id twice: exited non-zero"
rg -qF '# newer save' <<<"$out" || fail "same id twice: did not load the newer save, got: $out"
# a fragment that is also part of an exact id elsewhere: the exact id wins over a date-part match
printf '# dated\n' > "$codex_h/2026-01-03T20-26_cafe0001.md"
printf '# exact\n' > "$codex_h/2026-01-03T08-00_20260103.md"
touch -t 202601032026 "$codex_h/2026-01-03T20-26_cafe0001.md"
touch -t 202601030800 "$codex_h/2026-01-03T08-00_20260103.md"
out=$("${noh[@]}" JUNK_DRAWER_RUNTIME=codex "$repo/handoff/bin/handoff-load" 20260103) || fail "exact over date: exited non-zero"
rg -qF '# exact' <<<"$out" || fail "exact over date: did not load the exact id, got: $out"

# ---------------------------------------------------------------- the copies stay one file
for copy in tldr/bin/host-lib handon/bin/host-lib ctx-limit/bin/host-lib ctx-tokens/bin/host-lib; do
    [ -f "$skills/$copy" ] && [ ! -L "$skills/$copy" ] || fail "skills/$copy is not a physical file"
    cmp -s "$skills/handoff/bin/host-lib" "$skills/$copy" || fail "skills/$copy differs from skills/handoff/bin/host-lib"
done
cmp -s "$skills/handoff/bin/handoff-load" "$skills/handon/bin/handoff-load" ||
    fail "skills/handon/bin/handoff-load differs from skills/handoff/bin/handoff-load"

# ---------------------------------------------------------------- junkd-cfg: central settings store
jcfg_real="$skills/junkd/bin/junkd-cfg"
jcfg_link="$root/plugins/junkd/bin/junkd-cfg"
[ -f "$jcfg_real" ] && [ ! -L "$jcfg_real" ] && [ -x "$jcfg_real" ] || fail "skills/junkd/bin/junkd-cfg is not a physical executable"
[ "$jcfg_link" -ef "$jcfg_real" ] || fail "plugins/junkd/bin/junkd-cfg does not reach skills/junkd/bin/junkd-cfg"

rm -rf "$H" && mkdir -p "$H"
[ "$("${noh[@]}" "$jcfg_link" path)" = "$agy_f/settings.json" ] || fail "junkd-cfg default path is not $agy_f/settings.json"
[ "$("${noh[@]}" ANTIGRAVITY_APP_DATA_DIR="$tmp/agy-app" "$jcfg_link" path)" = "$tmp/agy-app/junk-drawer/settings.json" ] ||
    fail "junkd-cfg path did not follow ANTIGRAVITY_APP_DATA_DIR"
[ "$("${noh[@]}" JD_DATA="$tmp/jdd" "$jcfg_link" path)" = "$tmp/jdd/settings.json" ] || fail "junkd-cfg path did not follow JD_DATA"
[ "$("${noh[@]}" JD_DATA="$tmp/jdd" "$jcfg_link" --data-dir "$tmp/jdd2" path)" = "$tmp/jdd2/settings.json" ] ||
    fail "junkd-cfg --data-dir did not override JD_DATA"

# Codex has an opt-in store under CODEX_HOME, even with stale agy/Claude signals.
codex_cfg="$tmp/codex-settings"
agy_cfg="$tmp/agy-settings"
mkdir "$agy_cfg"
printf '{"egm_enabled":true}\n' > "$agy_cfg/settings.json"
cp "$agy_cfg/settings.json" "$tmp/agy-before.json"
codex_setting() {
    "${noh[@]}" CODEX_HOME="$codex_cfg" JD_DATA="$agy_cfg" ANTIGRAVITY_APP_DATA_DIR="$tmp/agy-app" "$jcfg_link" --codex "$@"
}
[ "$(codex_setting path)" = "$codex_cfg/junk-drawer/settings.json" ] || fail "Codex settings path"
[ "$(codex_setting get egm_enabled)" = false ] || fail "Codex read agy setting"
codex_setting set egm_enabled=true
[ "$(codex_setting get egm_enabled)" = true ] || fail "Codex did not save setting"
[ -f "$codex_cfg/junk-drawer/settings.json" ] || fail "Codex setting file missing"
cmp -s "$agy_cfg/settings.json" "$tmp/agy-before.json" || fail "Codex changed agy settings"

cfgd="$tmp/cfg-store"
# Read-only commands check critical agy defaults and create nothing on disk.
[ "$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get core_output_style)" = "off" ] || fail "junkd-cfg default core_output_style is not off"
[ "$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get handoff_threshold)" = "300" ] || fail "junkd-cfg default handoff_threshold is not 300"
[ "$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get ctx_threshold)" = "300000" ] || fail "junkd-cfg default ctx_threshold is not 300000"
[ "$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get handoff_question_timeout)" = "10" ] || fail "junkd-cfg default handoff_question_timeout is not 10"
[ "$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get handoff_stall_minutes)" = "15" ] || fail "junkd-cfg default handoff_stall_minutes is not 15"
[ "$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get handoff_circuit_retries)" = "3" ] || fail "junkd-cfg default handoff_circuit_retries is not 3"
[ "$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get statusline_ctx)" = "true" ] || fail "junkd-cfg default statusline_ctx is not true"
[ "$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get egm_enabled)" = "false" ] || fail "junkd-cfg default egm_enabled is not false"
[ "$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get orch_auto_merge)" = "false" ] || fail "junkd-cfg default orch_auto_merge is not false"
[ "$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get orch_merge_method)" = "merge" ] || fail "junkd-cfg default orch_merge_method is not merge"
[ "$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get orch_auto_merge_allow_pm_review)" = "false" ] || fail "junkd-cfg default orch_auto_merge_allow_pm_review is not false"
[ "$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get orch_delegate_tools)" = "mcp__relay__WorkerStart,mcp__relay__WorkerSend,mcp__relay__WorkerStatus,mcp__relay__WorkerCancel,mcp__relay__WorkerDoctor" ] || fail "junkd-cfg default orch_delegate_tools is not mcp__relay__WorkerStart,mcp__relay__WorkerSend,mcp__relay__WorkerStatus,mcp__relay__WorkerCancel,mcp__relay__WorkerDoctor"
[ "$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get unknown_future_key --default fallback)" = "fallback" ] ||
    fail "junkd-cfg get --default did not return fallback for unknown key"
[ ! -e "$cfgd" ] || fail "junkd-cfg read-only commands created $cfgd"

set +e
"${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get unknown_future_key >/dev/null 2>&1
rc=$?
set -e
[ "$rc" != 0 ] || fail "junkd-cfg get without --default succeeded on unknown key"

# Schema metadata covers all groups/tabs and agy defaults.
schema_json=$("${noh[@]}" "$jcfg_link" schema)
list_schema_json=$("${noh[@]}" "$jcfg_link" list --schema)
[ "$schema_json" = "$list_schema_json" ] || fail "junkd-cfg schema and list --schema differ"
jq -e '
    type == "array" and length >= 47
    and (map(.group) | unique | sort) == ["core","ctx","egm","handoff","orch","statusline","tldr","tools"]
    and (map(.tab) | unique | sort) == ["egm","handoff","junkd","orch","statusline","tools"]
    and (.[] | select(.key == "core_output_style") | .default == "off" and .options == ["ste","off"])
    and (.[] | select(.key == "handoff_threshold") | .default == 300 and .unit == "k_tokens")
    and (.[] | select(.key == "ctx_threshold") | .default == 300000 and .unit == "tokens")
    and (.[] | select(.key == "orch_auto_merge") | .default == false and .type == "boolean" and .tab == "orch")
    and (.[] | select(.key == "orch_merge_method") | .default == "merge" and .options == ["squash","merge","rebase"] and .tab == "orch")
    and (.[] | select(.key == "orch_auto_merge_allow_pm_review") | .default == false and .type == "boolean" and .tab == "orch")
    and (.[] | select(.key == "orch_delegate_tools") | .default == "mcp__relay__WorkerStart,mcp__relay__WorkerSend,mcp__relay__WorkerStatus,mcp__relay__WorkerCancel,mcp__relay__WorkerDoctor" and .type == "string" and .tab == "orch")
' <<<"$schema_json" >/dev/null || fail "junkd-cfg schema missing expected metadata"

# Set (<key>=<val> and <key> <val>), list --json, unset, reset.
"${noh[@]}" "$jcfg_link" --data-dir "$cfgd" set core_output_style=ste handoff_threshold 250 tldr_terse=on ctx_threshold=400k
"${noh[@]}" "$jcfg_link" --data-dir "$cfgd" set ctx_cmd "FOO=1 notify --urgent"
[ "$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get core_output_style)" = "ste" ] || fail "junkd-cfg set core_output_style=ste failed"
[ "$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get handoff_threshold)" = "250" ] || fail "junkd-cfg set handoff_threshold 250 failed"
[ "$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get tldr_terse)" = "true" ] || fail "junkd-cfg set tldr_terse=on failed"
[ "$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get ctx_threshold)" = "400000" ] || fail "junkd-cfg set ctx_threshold=400k failed"
[ "$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get ctx_cmd)" = "FOO=1 notify --urgent" ] || fail "junkd-cfg set ctx_cmd failed"
[ -z "$(find "$cfgd" -name '*.tmp')" ] || fail "junkd-cfg left temporary file in $cfgd"

eff_json=$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" list --json)
jq -e '.core_output_style == "ste" and .handoff_threshold == 250 and .tldr_terse == true and .ctx_threshold == 400000 and .orch_enabled == true' \
    <<<"$eff_json" >/dev/null || fail "junkd-cfg list --json mismatch: $eff_json"

# Invalid value rejection leaves settings.json untouched.
cp "$cfgd/settings.json" "$tmp/settings.before"
for bad_args in \
    "set bogus_key=1" \
    "set core_output_style=markdown" \
    "set handoff_threshold -5" \
    "set core_cache_check_sessions=99" \
    "set ctx_threshold=500" \
    "set handoff_enabled=maybe" \
    "set orch_auto_merge=maybe" \
    "set orch_merge_method=fast-forward" \
    "set orch_merge_method=squash--admin" \
    "set orch_delegate_tools=mcp__*" \
    "set orch_delegate_tools=bad name" \
    "set egm_models=true"; do
    set +e
    # shellcheck disable=SC2086
    err_out=$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" $bad_args 2>&1)
    rc=$?
    set -e
    [ "$rc" != 0 ] && [ -n "$err_out" ] || fail "junkd-cfg accepted invalid '$bad_args' (rc=$rc)"
    cmp -s "$cfgd/settings.json" "$tmp/settings.before" || fail "junkd-cfg modified settings.json on rejected '$bad_args'"
done

# The auto-merge rows written by junkd-cfg are what orch-state settings reads on agy (ADHOC-1 AC15): on, a method in
# any case, and reset back to the defaults (off, merge).
"${noh[@]}" "$jcfg_link" --data-dir "$cfgd" set orch_auto_merge=on orch_merge_method=Squash orch_auto_merge_allow_pm_review=true
am_state() { env -u CLAUDECODE -u CLAUDE_PLUGIN_ROOT JUNK_DRAWER_RUNTIME=agy JD_DATA="$cfgd" "$skills/orch/bin/orch-state" settings | rg '^(auto_merge|merge_method|auto_merge_allow_pm_review)=' | tr '\n' ' '; }
[ "$(am_state)" = 'auto_merge=true merge_method=squash auto_merge_allow_pm_review=true ' ] || fail "orch-state on agy does not read junkd-cfg's auto-merge rows: $(am_state)"
"${noh[@]}" "$jcfg_link" --data-dir "$cfgd" reset orch_auto_merge
"${noh[@]}" "$jcfg_link" --data-dir "$cfgd" reset orch_merge_method
"${noh[@]}" "$jcfg_link" --data-dir "$cfgd" reset orch_auto_merge_allow_pm_review
[ "$(am_state)" = 'auto_merge=false merge_method=merge auto_merge_allow_pm_review=false ' ] || fail "orch-state on agy after a junkd-cfg reset: $(am_state)"

"${noh[@]}" "$jcfg_link" --data-dir "$cfgd" set orch_delegate_tools=" mcp__a__One , mcp__b__Two , mcp__a__One "
[ "$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get orch_delegate_tools)" = "mcp__a__One,mcp__b__Two" ] || fail "junkd-cfg set orch_delegate_tools CSV failed"
"${noh[@]}" "$jcfg_link" --data-dir "$cfgd" set orch_delegate_tools=""
[ "$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get orch_delegate_tools)" = "" ] || fail "junkd-cfg set orch_delegate_tools empty failed"
"${noh[@]}" "$jcfg_link" --data-dir "$cfgd" reset orch_delegate_tools
[ "$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get orch_delegate_tools)" = "mcp__relay__WorkerStart,mcp__relay__WorkerSend,mcp__relay__WorkerStatus,mcp__relay__WorkerCancel,mcp__relay__WorkerDoctor" ] || fail "junkd-cfg reset orch_delegate_tools failed"

# Cross-field constraint: egm_enabled=true + egm_models=true together succeeds.
"${noh[@]}" "$jcfg_link" --data-dir "$cfgd" set egm_enabled=true egm_models=true
[ "$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get egm_models)" = "true" ] || fail "junkd-cfg egm_models=true with egm_enabled=true failed"

# unset / reset key / reset --all
"${noh[@]}" "$jcfg_link" --data-dir "$cfgd" unset core_output_style
[ "$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get core_output_style)" = "off" ] || fail "junkd-cfg unset core_output_style did not restore off"
"${noh[@]}" "$jcfg_link" --data-dir "$cfgd" reset handoff_threshold
[ "$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get handoff_threshold)" = "300" ] || fail "junkd-cfg reset handoff_threshold did not restore 300"
"${noh[@]}" "$jcfg_link" --data-dir "$cfgd" reset --all
[ "$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get tldr_terse)" = "false" ] &&
    [ "$("${noh[@]}" "$jcfg_link" --data-dir "$cfgd" get egm_enabled)" = "false" ] || fail "junkd-cfg reset --all did not restore defaults"

# Symlink protection: refuse symlinked $JD_DATA and symlinked $JD_DATA/settings.json.
mkdir -p "$tmp/real-jd"
printf '{"core_output_style":"ste"}\n' > "$tmp/real-jd/target.json"
ln -s "$tmp/real-jd" "$tmp/link-jd"
for sub in "get core_output_style" "set core_output_style=ste" "list" "reset --all" "path"; do
    set +e
    # shellcheck disable=SC2086
    err_out=$("${noh[@]}" "$jcfg_link" --data-dir "$tmp/link-jd" $sub 2>&1)
    rc=$?
    set -e
    [ "$rc" != 0 ] && rg -qi 'symlink' <<<"$err_out" || fail "junkd-cfg did not reject symlinked JD_DATA on '$sub' (rc=$rc, out=$err_out)"
done

mkdir -p "$tmp/dir-with-link"
ln -s "$tmp/real-jd/target.json" "$tmp/dir-with-link/settings.json"
for sub in "get core_output_style" "set core_output_style=off" "list" "reset --all" "path"; do
    set +e
    # shellcheck disable=SC2086
    err_out=$("${noh[@]}" "$jcfg_link" --data-dir "$tmp/dir-with-link" $sub 2>&1)
    rc=$?
    set -e
    [ "$rc" != 0 ] && rg -qi 'symlink' <<<"$err_out" || fail "junkd-cfg did not reject symlinked settings.json on '$sub' (rc=$rc, out=$err_out)"
done
[ "$(jq -r .core_output_style "$tmp/real-jd/target.json")" = "ste" ] || fail "symlink target was modified"

# ---------------------------------------------------------------- bin/junk-drawer catalog on agy
jd_cat=$("${noh[@]}" JUNK_DRAWER_RUNTIME=agy "$root/plugins/junk-drawer/bin/junk-drawer") || fail "bin/junk-drawer agy failed"
rg -qF 'Antigravity CLI' <<<"$jd_cat" || fail "bin/junk-drawer agy lacks Antigravity CLI heading"
rg -qF 'agy-plugin.sh' <<<"$jd_cat" || fail "bin/junk-drawer agy lacks agy-plugin.sh install hint"
rg -q '^    /junkd:orch ' <<<"$jd_cat" && rg -q '^    /junkd:handoff' <<<"$jd_cat" && rg -q '^    /junk-drawer:junk-drawer' <<<"$jd_cat" ||
    fail "bin/junk-drawer agy lacks namespaced /plugin:skill syntax: $jd_cat"
! rg -q '/(junkd|junk-drawer):(junkd|junk-drawer):' <<<"$jd_cat" || fail "bin/junk-drawer agy double-prefixed a command: $jd_cat"
jd_auto=$("${noh[@]}" ANTIGRAVITY_AGENT=1 "$root/plugins/junk-drawer/bin/junk-drawer") || fail "bin/junk-drawer auto agy failed"
[ "$jd_auto" = "$jd_cat" ] || fail "bin/junk-drawer ANTIGRAVITY_AGENT=1 differs from JUNK_DRAWER_RUNTIME=agy"
# Precedence: standalone .agents/skills copy with ANTIGRAVITY_AGENT=1 detects agy, not opencode.
mkdir -p "$tmp/proj/.agents/skills"
cp -RL "$root/plugins/junk-drawer/skills/junk-drawer" "$tmp/proj/.agents/skills/junk-drawer"
jd_agents_agy=$("${noh[@]}" ANTIGRAVITY_AGENT=1 "$tmp/proj/.agents/skills/junk-drawer/bin/junk-drawer") ||
    fail "bin/junk-drawer under .agents/skills with ANTIGRAVITY_AGENT=1 failed"
rg -qF 'Antigravity CLI' <<<"$jd_agents_agy" ||
    fail "bin/junk-drawer under .agents/skills with ANTIGRAVITY_AGENT=1 did not detect agy: $jd_agents_agy"
jd_agents_oc=$("${noh[@]}" "$tmp/proj/.agents/skills/junk-drawer/bin/junk-drawer") ||
    fail "bin/junk-drawer under .agents/skills without ANTIGRAVITY_AGENT=1 failed"
rg -qF 'OpenCode' <<<"$jd_agents_oc" ||
    fail "bin/junk-drawer under .agents/skills without ANTIGRAVITY_AGENT=1 did not detect opencode: $jd_agents_oc"

# Installed agy plugin bundle layout via bin/agy-plugin.sh (skills/junkd:* + skills/junk-drawer:junk-drawer)
"${noh[@]}" "$root/bin/agy-plugin.sh" --out "$tmp/agy-cfg/plugins" >/dev/null || fail "agy-plugin.sh build for hosts test failed"
jd_inst=$("${noh[@]}" ANTIGRAVITY_CONFIG_DIR="$tmp/agy-cfg" \
    "$tmp/agy-cfg/plugins/junk-drawer/skills/junk-drawer:junk-drawer/bin/junk-drawer") || fail "bin/junk-drawer installed agy failed"
rg -qF 'Antigravity CLI' <<<"$jd_inst" && rg -q '^junkd  v' <<<"$jd_inst" &&
    rg -q '^    /junkd:orch ' <<<"$jd_inst" && rg -q '^    /junkd:handoff' <<<"$jd_inst" &&
    rg -q '^    /junk-drawer:junk-drawer' <<<"$jd_inst" ||
    fail "bin/junk-drawer installed agy output unexpected: $jd_inst"
! rg -q '/(junkd|junk-drawer):(junkd|junk-drawer):' <<<"$jd_inst" ||
    fail "bin/junk-drawer installed agy double-prefixed a command: $jd_inst"

# ---------------------------------------------------------------- native Codex CLI footer
if python3 -c 'import tomllib' 2>/dev/null; then
    footer="$skills/statusline/bin/codex-footer"
    footer_cfg="$tmp/footer-codex/config.toml"
    mkdir -p "$(dirname "$footer_cfg")" "$H/.claude" "$H/.kimi-code"
    printf '{"statusLine":{"type":"command","command":"custom"}}\n' > "$tmp/footer-other-host"
    cp "$tmp/footer-other-host" "$H/.claude/settings.json"
    printf 'theme = "custom"\n' > "$tmp/footer-kimi"
    cp "$tmp/footer-kimi" "$H/.kimi-code/tui.toml"
    cat > "$footer_cfg" <<'TOML'
# Keep the original config and formatting.
model = "gpt-5"
[tui]
animations = false
[features]
shell_tool = true
TOML
    cp "$footer_cfg" "$tmp/footer-original"
    "${noh[@]}" CODEX_HOME="$(dirname "$footer_cfg")" "$footer" >/dev/null
    cmp "$tmp/footer-original" "$footer_cfg.bak" || fail "Codex footer backup changed"
    python3 - "$footer_cfg" "$tmp/footer-original" <<'PYTEST'
import sys
import tomllib
from pathlib import Path

actual, original = (tomllib.loads(Path(p).read_text()) for p in sys.argv[1:])
original["tui"]["status_line"] = [
    "model-with-reasoning", "context-remaining", "git-branch", "current-dir"
]
assert actual == original, actual
PYTEST

    # An existing (including intentionally disabled) selection survives installation.
    for selected in '["model-name"]' '[]'; do
        printf '[tui]\nstatus_line = %s\nanimations = false\n' "$selected" > "$footer_cfg"
        cp "$footer_cfg" "$tmp/footer-selected"
        "${noh[@]}" CODEX_HOME="$(dirname "$footer_cfg")" "$footer" >/dev/null
        cmp "$tmp/footer-selected" "$footer_cfg" || fail "Codex footer replaced an existing selection"
    done

    rm -f "$footer_cfg.bak"
    printf 'tui = true\n' > "$footer_cfg"
    cp "$footer_cfg" "$tmp/footer-invalid"
    if out=$("${noh[@]}" CODEX_HOME="$(dirname "$footer_cfg")" "$footer" 2>&1); then
        fail "Codex footer accepted non-table tui"
    fi
    rg -qF 'tui must be a table' <<<"$out" || fail "Codex footer non-table error: $out"
    cmp "$tmp/footer-invalid" "$footer_cfg" || fail "Codex footer changed invalid config"
    [ ! -e "$footer_cfg.bak" ] || fail "Codex footer backed up invalid config"

    printf '# Header comment\nmodel = "gpt-5"\n' > "$footer_cfg"
    cp "$footer_cfg" "$tmp/footer-header"
    "${noh[@]}" CODEX_HOME="$(dirname "$footer_cfg")" "$footer" >/dev/null
    head -n2 "$footer_cfg" | cmp "$tmp/footer-header" - || fail "Codex footer moved header comments"

    # Opt-in quota items use the native IDs and follow the defaults.
    rm "$footer_cfg"
    "${noh[@]}" CODEX_HOME="$(dirname "$footer_cfg")" "$footer" --five-hour-limit --weekly-limit >/dev/null
    python3 - "$footer_cfg" <<'PYTEST'
import sys
import tomllib
from pathlib import Path
assert tomllib.loads(Path(sys.argv[1]).read_text())["tui"]["status_line"] == [
    "model-with-reasoning", "context-remaining", "git-branch", "current-dir",
    "five-hour-limit", "weekly-limit",
]
PYTEST

    cmp "$tmp/footer-other-host" "$H/.claude/settings.json" || fail "Codex footer changed Claude config"
    cmp "$tmp/footer-kimi" "$H/.kimi-code/tui.toml" || fail "Codex footer changed Kimi config"
else
    footer_cfg="$tmp/footer-codex/config.toml"
    mkdir -p "$(dirname "$footer_cfg")"
    printf '[tui]\nanimations = false\n' > "$footer_cfg"
    cp "$footer_cfg" "$tmp/footer-original"
    if out=$("${noh[@]}" CODEX_HOME="$(dirname "$footer_cfg")" "$skills/statusline/bin/codex-footer" 2>&1); then
        fail "Codex footer unexpectedly succeeded without Python tomllib"
    fi
    rg -qF 'Python 3.11+ is required by codex-footer; edit tui.status_line manually.' <<<"$out" ||
        fail "Codex footer did not report manual fallback"
    cmp "$tmp/footer-original" "$footer_cfg" || fail "Codex footer changed config without Python tomllib"
    [ ! -e "$footer_cfg.bak" ] || fail "Codex footer created backup without Python tomllib"
    echo "hosts tests: Python tomllib unavailable; Codex footer uses the documented manual edit."
fi

# Host-doc fixture for Codex CLI 0.174.0 native item behavior. The agent's skill
# is the public entrypoint; the helper configures native items only.
# Upstream implementation: https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/tui/src/chatwidget/status_surfaces.rs
# Upstream item reference: https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/skills/src/assets/samples/create-statusline/references/statusline.d.ts
codex_section=$(sed -n '/^## Codex$/,/^## Antigravity CLI$/p' "$skills/statusline/SKILL.md")
rg -qF 'The optional native items `five-hour-limit` and `weekly-limit` display remaining percent.' <<<"$codex_section" ||
    fail "Codex footer quota semantics changed"
rg -qF 'Each disappears when Codex supplies no matching rate-limit snapshot. Offer them only as opt-ins.' <<<"$codex_section" ||
    fail "Codex footer missing-snapshot behavior changed"
rg -qF 'The footer applies to Codex CLI only. Codex Desktop does not render this CLI footer.' <<<"$codex_section" ||
    fail "Codex footer host scope changed"
rg -qF 'Do not install or invoke `bin/statusline.sh` or an experimental MCP statusline provider for Codex.' <<<"$codex_section" ||
    fail "Codex footer native-rendering boundary changed"
rg -qF '/absolute/path/to/statusline/bin/codex-footer' <<<"$codex_section" || fail "Codex footer helper absent from entrypoint"
rg -qF 'If Python 3.11+ is unavailable or' <<<"$codex_section" &&
    rg -qF 'the helper cannot safely insert the list, use the same manual edit and verify the TOML.' <<<"$codex_section" ||
    fail "Codex footer manual fallback absent from entrypoint"
rg -qF "Show the exact proposed list and obtain the user's approval before writing it." <<<"$codex_section" ||
    fail "Codex footer approval absent from entrypoint"

# Public host documentation contract: compare the actual declared events and catalog,
# and pin the complete capability rows (including their limits and evidence links).
parity=$(sed -n '/^### Codex CLI parity$/,/^### Hosts and data roots$/p' "$root/plugins/junkd/README.md")
manifest="$root/plugins/junkd/.codex-plugin/plugin.json"
hooks=$(jq -r .hooks "$manifest")
[ "$(jq -cr '.hooks | keys' "$root/plugins/junkd/$hooks")" = '["PreCompact","PreToolUse","UserPromptSubmit"]' ] || fail "Codex events no longer match parity documentation"
jq -e '.hooks.PreToolUse | length == 1 and (.[0] | has("matcher") | not)' "$root/plugins/junkd/$hooks" >/dev/null || fail "Codex tool matcher no longer matches parity documentation"
while IFS= read -r row; do
    rg -qxF "$row" <<<"$parity" || fail "missing or inaccurate Codex parity row: $row"
done <<'ROWS'
| Manual handoff | `$junkd:handoff` saves durable Markdown; `$junkd:handon <id>` loads it in a user-opened fresh thread | `tests/hosts.sh`, `tests/smoke.sh` |
| Context and terse hooks | Trusted `UserPromptSubmit`; context lookup uses the active thread, and lets the prompt through if usage is unavailable | `tests/ctx.sh`, `tests/smoke.sh` |
| Interactive checkpoint | Explicitly armed, enabled root thread requests checkpoint at prompt threshold (300k default) or reminds at `PreCompact`; user opens the fresh thread | `tests/ahandoff-codex.sh` |
| Codex factory | Starts fresh Astra orchestration, checks the active thread context and rotates through a durable checkpoint; verifies the canonical task store before declaring DRAINED | `tests/codex-factory.py` |
| Settings and EGM | Separate Codex settings and model ladder; automatic drafting defaults off | `tests/hosts.sh`, `tests/task-draft.sh` |
| Doctor | Read-only working-directory inventory of listed hooks and trust; unavailable inventory reported as unknown | `tests/doctor.sh`, `tests/ahandoff-codex-native.py` |
| Delegation guard | Trusted `PreToolUse` guards Astra roots by default on ordinary prompts and across turns | `tests/orch-codex-guard.sh`, `tests/orch-codex-native.py` |
| Dashboard and watchdog | Read-only scoped spawn edges (open/closed) and Git metadata for recorded launch cwd; refresh explicitly; no agent control | `tests/dashboard.sh`, `tests/orch-status.sh` |
| Native footer | CLI `tui.status_line` items, optional remaining quota percentages; absent quota snapshot hides the item | `tests/hosts.sh` |
| Cross-host fixture isolation | Smoke runs the orch suite with `CODEX_THREAD_ID` present; fake Antigravity explicitly clears the ambient Codex identity | `tests/smoke.sh`, `tests/orch.sh` |
| CLI-only limits | No Claude hooks module, TSX panes, tools pane, Duet control panel, automatic 5h quota recovery, or Desktop parity claim | `tests/hosts.sh` (documentation contract) |
ROWS
for evidence in hosts.sh smoke.sh ctx.sh ahandoff-codex.sh codex-factory.py task-draft.sh doctor.sh ahandoff-codex-native.py orch-codex-guard.sh orch-codex-native.py dashboard.sh orch-status.sh; do
    [ -f "$root/tests/$evidence" ] || fail "parity evidence missing: $evidence"
done
rg -qF 'Codex CLI must trust these plugin hooks before dispatch; interactive sessions can review trust, while `codex exec` does not prompt for trust.' <<<"$parity" || fail "Codex hook trust contract missing"
rg -qF 'Codex requires `EGM_ROOT` pointing to the folder containing `skills/egm-draft/SKILL.md`; it does not discover EGM through the Claude plugin inventory.' <<<"$parity" || fail "Codex EGM discovery contract missing"
rg -qF 'Desktop hook dispatch, settings and factory integration have not been verified. Codex Desktop does not render the native CLI footer.' <<<"$parity" || fail "Codex Desktop scope missing"
catalog=$("${noh[@]}" JUNK_DRAWER_RUNTIME=codex "$root/plugins/junk-drawer/bin/junk-drawer")
rg -qF 'Save and resume durable context with $junkd:handoff and $junkd:handon' <<<"$catalog" || fail "Codex catalog manual handover missing"
rg -qF 'Claude Code panes and automatic quota recovery are unavailable here; Desktop parity is unverified.' <<<"$catalog" || fail "Codex catalog limits missing"

# JD_DATA environment variable override tests for codex, kimi, opencode, agy
probe "JD_DATA override codex" "$tmp/jd_custom/handoffs" "$tmp/jd_custom" "$repo" JUNK_DRAWER_RUNTIME=codex JD_DATA="$tmp/jd_custom"
probe "JD_DATA override kimi" "$tmp/jd_custom/handoffs" "$tmp/jd_custom" "$repo" JUNK_DRAWER_RUNTIME=kimi JD_DATA="$tmp/jd_custom"
probe "JD_DATA override opencode" "$tmp/jd_custom/handoffs" "$tmp/jd_custom" "$repo" JUNK_DRAWER_RUNTIME=opencode JD_DATA="$tmp/jd_custom"
probe "JD_DATA override agy" "$tmp/jd_custom/handoffs" "$tmp/jd_custom" "$repo" JUNK_DRAWER_RUNTIME=agy JD_DATA="$tmp/jd_custom"

# Empty JD_DATA falls back to each host's default directory (not /handoffs)
probe "empty JD_DATA codex" "$codex_h" "$codex_f" "$repo" JUNK_DRAWER_RUNTIME=codex JD_DATA=""
probe "empty JD_DATA kimi" "$kimi_h" "$kimi_f" "$repo" JUNK_DRAWER_RUNTIME=kimi JD_DATA=""
probe "empty JD_DATA opencode" "$oc_h" "$oc_f" "$repo" JUNK_DRAWER_RUNTIME=opencode JD_DATA=""
probe "empty JD_DATA agy" "$agy_h" "$agy_f" "$repo" JUNK_DRAWER_RUNTIME=agy JD_DATA=""

# JD_DATA takes precedence when set simultaneously with host-specific home env vars
probe "JD_DATA over CODEX_HOME" "$tmp/jd_prec_codex/handoffs" "$tmp/jd_prec_codex" "$repo" \
    JUNK_DRAWER_RUNTIME=codex JD_DATA="$tmp/jd_prec_codex" CODEX_HOME="$tmp/cx-jd"
probe "JD_DATA over KIMI_CODE_HOME" "$tmp/jd_prec_kimi/handoffs" "$tmp/jd_prec_kimi" "$repo" \
    JUNK_DRAWER_RUNTIME=kimi JD_DATA="$tmp/jd_prec_kimi" KIMI_CODE_HOME="$tmp/km-jd"
probe "JD_DATA over XDG_DATA_HOME" "$tmp/jd_prec_opencode/handoffs" "$tmp/jd_prec_opencode" "$repo" \
    JUNK_DRAWER_RUNTIME=opencode JD_DATA="$tmp/jd_prec_opencode" XDG_DATA_HOME="$tmp/xdg-jd"
probe "JD_DATA over ANTIGRAVITY_APP_DATA_DIR" "$tmp/jd_prec_agy/handoffs" "$tmp/jd_prec_agy" "$repo" \
    JUNK_DRAWER_RUNTIME=agy JD_DATA="$tmp/jd_prec_agy" ANTIGRAVITY_APP_DATA_DIR="$tmp/agy-jd"

echo "hosts tests passed"
