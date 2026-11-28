#!/usr/bin/env bash
# tldr shell-side tests: bin/tldr-flag (on/off/status, each host's flag home) and bin/tldr-hook (the tldr_enabled
# gate read from settings.json, the tldr-off flag beside it, terse mode's tldr-on flag) over temp dirs, never the
# real ~/.claude. Both run as the hooks reach them: plugins/junkd/bin/<x> -> skills/junkd/bin/<x> -> skills/tldr/bin.
# Run: bash tests/tldr.sh. Every check is an explicit `if`/`[ ]` so `set -e` catches it.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
plugin="$root/plugins/junkd"
flagbin="$plugin/bin/tldr-flag"
hookbin="$plugin/bin/tldr-hook"
tmp=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$tmp"' EXIT
cfg="$tmp/cfg"
settings="$cfg/settings.json"
on="$cfg/junkd/tldr-on"
off="$cfg/junkd/tldr-off"
TERSE='TL;DR MODE ON'

fail() { echo "tldr tests: $*" >&2; exit 1; }
# No host signal at all (the helpers detect the host from these, see skills/handoff/bin/host-lib); each call adds the
# ones the host it plays sets.
noh=(env -u CLAUDECODE -u CLAUDE_PLUGIN_ROOT -u CLAUDE_CONFIG_DIR -u CODEX_THREAD_ID -u CODEX_HOME -u PLUGIN_ROOT
    -u KIMI_PLUGIN_ROOT -u KIMI_CODE_HOME -u KIMI_SESSION_ID -u OPENCODE -u OPENCODE_PID -u JUNK_DRAWER_RUNTIME
    -u ANTIGRAVITY_AGENT -u ANTIGRAVITY_CONVERSATION_ID -u ANTIGRAVITY_TRAJECTORY_ID -u ANTIGRAVITY_APP_DATA_DIR
    -u ANTIGRAVITY_LS_ADDRESS -u ANTIGRAVITY_CLI_ALIAS -u ANTIGRAVITY_SOURCE_METADATA -u PLUGIN_DATA)
# Claude Code: CLAUDECODE=1 as the real host sets it, no other host's marker; stderr is stdout here, so any noise fails
# a check.
claude() { "${noh[@]}" CLAUDECODE=1 CLAUDE_CONFIG_DIR="$cfg" "$@" 2>&1; }
hook() { claude "$hookbin"; }
reset() { rm -rf "$cfg"; mkdir -p "$cfg"; }
# settings.json with one pluginConfigs object (raw JSON); none when empty.
cfgjson() { if [ -n "$1" ]; then printf '{"theme": "dark", "pluginConfigs": %s}\n' "$1" > "$settings"; fi; }
enabled_is() { printf '{"junkd@junk-drawer": {"options": {"tldr_enabled": %s}}}' "$1"; }
# The hook's answer must be the terse line (want=terse) or nothing (want=silent).
expect() {
    local want=$1 what=$2 out
    out=$(hook) || fail "$what: hook exited non-zero"
    if [ "$want" = terse ]; then
        [ "$(wc -l <<<"$out" | tr -d ' ')" = 1 ] && rg -qF "$TERSE" <<<"$out" || fail "$what: expected the terse line, got: $out"
    else
        [ -z "$out" ] || fail "$what: expected silence, got: $out"
    fi
}

# ---------------------------------------------------------------- the links reach the real scripts
for x in tldr-flag tldr-hook; do
    [ -L "$plugin/skills/junkd/bin/$x" ] || fail "skills/junkd/bin/$x is not a link"
    [ -f "$plugin/skills/tldr/bin/$x" ] && [ -x "$plugin/skills/tldr/bin/$x" ] || fail "skills/tldr/bin/$x is not an executable file"
    [ "$(readlink -f "$plugin/bin/$x")" = "$(readlink -f "$plugin/skills/tldr/bin/$x")" ] ||
        fail "plugins/junkd/bin/$x does not resolve to skills/tldr/bin/$x"
done

# ---------------------------------------------------------------- tldr-flag on Claude Code: $CFG/junkd/tldr-on
rm -rf "$cfg"   # no config dir at all: tldr-flag makes $CFG/junkd
out=$(claude "$flagbin" status) || fail "status: exited non-zero"
[ "$out" = "TL;DR mode: OFF" ] || fail "status with no flag: got $out"
out=$(claude "$flagbin") || fail "no argument: exited non-zero"
[ "$out" = "TL;DR mode: OFF" ] || fail "no argument is status: got $out"
out=$(claude "$flagbin" on) || fail "on: exited non-zero"
rg -q '^TL;DR mode ON' <<<"$out" || fail "on: got $out"
[ -f "$on" ] || fail "on: no flag at \$CLAUDE_CONFIG_DIR/junkd/tldr-on"
[ ! -e "$cfg/tldr-on" ] || fail "on: the old flag path \$CLAUDE_CONFIG_DIR/tldr-on was written"
[ "$(claude "$flagbin" status)" = "TL;DR mode: ON" ] || fail "status after on is not ON"
out=$(claude "$flagbin" on) || fail "on twice: exited non-zero"
[ -f "$on" ] || fail "on twice: the flag is gone"
out=$(claude "$flagbin" off) || fail "off: exited non-zero"
[ "$out" = "TL;DR mode OFF." ] || fail "off: got $out"
[ ! -e "$on" ] || fail "off: the flag is still there"
[ "$(claude "$flagbin" status)" = "TL;DR mode: OFF" ] || fail "status after off is not OFF"
out=$(claude "$flagbin" off) || fail "off with no flag: exited non-zero"
# a flag left at the old path is not terse mode any more
reset
: > "$cfg/tldr-on"
[ "$(claude "$flagbin" status)" = "TL;DR mode: OFF" ] || fail "the old path \$CFG/tldr-on still reads as ON"
# no CLAUDE_CONFIG_DIR: $HOME/.claude/junkd/tldr-on
out=$("${noh[@]}" CLAUDECODE=1 HOME="$tmp/home" "$flagbin" on) || fail "HOME on: exited non-zero"
[ -f "$tmp/home/.claude/junkd/tldr-on" ] || fail "HOME on: no flag at \$HOME/.claude/junkd/tldr-on"
out=$("${noh[@]}" CLAUDECODE=1 HOME="$tmp/home" "$hookbin") || fail "HOME hook: exited non-zero"
rg -qF "$TERSE" <<<"$out" || fail "HOME hook: the flag under \$HOME/.claude/junkd is not read, got: $out"

# ---------------------------------------------------------------- tldr-flag and tldr-hook on Codex and Kimi: their own homes, unchanged
# A Codex hook gets PLUGIN_ROOT (the installed plugin, under $CODEX_HOME) and CLAUDE_PLUGIN_ROOT (the same path).
codex_root="$tmp/codex/plugins/cache/junk-drawer/junkd/0.4.0"
reset
out=$("${noh[@]}" CODEX_HOME="$tmp/codex" CLAUDE_CONFIG_DIR="$cfg" JUNK_DRAWER_RUNTIME=codex "$flagbin" on) || fail "codex on: exited non-zero"
[ -f "$tmp/codex/junk-drawer/tldr-on" ] || fail "codex on: no flag at \$CODEX_HOME/junk-drawer/tldr-on"
[ ! -e "$on" ] || fail "codex on: the Claude Code flag was written"
out=$("${noh[@]}" CODEX_HOME="$tmp/codex" PLUGIN_ROOT="$codex_root" CLAUDE_PLUGIN_ROOT="$codex_root" "$flagbin" status) || fail "codex status: exited non-zero"
[ "$out" = "TL;DR mode: ON" ] || fail "codex status (PLUGIN_ROOT): got $out"
out=$("${noh[@]}" KIMI_CODE_HOME="$tmp/kimi" KIMI_PLUGIN_ROOT="$plugin" "$flagbin" on) || fail "kimi on: exited non-zero"
[ -f "$tmp/kimi/junk-drawer/tldr-on" ] || fail "kimi on: no flag at \$KIMI_CODE_HOME/junk-drawer/tldr-on"
out=$("${noh[@]}" KIMI_CODE_HOME="$tmp/kimi" JUNK_DRAWER_RUNTIME=kimi "$flagbin" status) || fail "kimi status: exited non-zero"
[ "$out" = "TL;DR mode: ON" ] || fail "kimi status (JUNK_DRAWER_RUNTIME): got $out"
# their hooks read only their flag: a Claude Code tldr_enabled off or tldr-off flag does not silence them
cfgjson "$(enabled_is false)"
mkdir -p "$cfg/junkd" && : > "$off"
out=$("${noh[@]}" CODEX_HOME="$tmp/codex" PLUGIN_ROOT="$codex_root" CLAUDE_PLUGIN_ROOT="$codex_root" CLAUDE_CONFIG_DIR="$cfg" "$hookbin") || fail "codex hook: exited non-zero"
rg -qF "$TERSE" <<<"$out" || fail "codex hook: expected the terse line, got: $out"
out=$("${noh[@]}" KIMI_CODE_HOME="$tmp/kimi" KIMI_PLUGIN_ROOT="$plugin" CLAUDE_CONFIG_DIR="$cfg" "$hookbin") || fail "kimi hook: exited non-zero"
rg -qF "$TERSE" <<<"$out" || fail "kimi hook: expected the terse line, got: $out"
out=$("${noh[@]}" JUNK_DRAWER_RUNTIME=kimi KIMI_CODE_HOME="$tmp/kimi" CLAUDE_CONFIG_DIR="$cfg" "$flagbin" off) || fail "kimi off: exited non-zero"
out=$("${noh[@]}" KIMI_CODE_HOME="$tmp/kimi" KIMI_PLUGIN_ROOT="$plugin" CLAUDE_CONFIG_DIR="$cfg" "$hookbin") || fail "kimi hook off: exited non-zero"
[ -z "$out" ] || fail "kimi hook after off: expected silence, got: $out"
out=$("${noh[@]}" JUNK_DRAWER_RUNTIME=codex CODEX_HOME="$tmp/codex" CLAUDE_CONFIG_DIR="$cfg" "$flagbin" off) || fail "codex off: exited non-zero"
[ ! -e "$tmp/codex/junk-drawer/tldr-on" ] || fail "codex off: the flag is still there"

# ---------------------------------------------------------------- tldr-hook on Claude Code: the gate matrix
# enabled (settings.json: true, false, unset) x the tldr-off flag (present, absent) x terse (tldr-on present, absent).
# Terse only while tldr-on is there and enabled is on: true wins over a tldr-off flag, false wins over its absence,
# and only an unset row leaves the flag in charge.
for enabled in true false unset; do
    for offflag in present absent; do
        for terse in on off; do
            reset
            [ "$enabled" = unset ] || cfgjson "$(enabled_is "$enabled")"
            mkdir -p "$cfg/junkd"
            [ "$offflag" = absent ] || : > "$off"
            [ "$terse" = off ] || : > "$on"
            want=silent
            if [ "$terse" = on ] && { [ "$enabled" = true ] || { [ "$enabled" = unset ] && [ "$offflag" = absent ]; }; }; then want=terse; fi
            expect "$want" "enabled=$enabled tldr-off=$offflag terse=$terse"
        done
    done
done
# every spelling the module takes: true, "true", "on" are on; any other value (false, "false", "off", 0, 1, "yes") off
for v in true '"true"' '"on"'; do
    reset; mkdir -p "$cfg/junkd"; : > "$on"; : > "$off"
    cfgjson "$(enabled_is "$v")"
    expect terse "tldr_enabled $v over a tldr-off flag"
done
for v in false '"false"' '"off"' 0 1 '"yes"' '""'; do
    reset; mkdir -p "$cfg/junkd"; : > "$on"
    cfgjson "$(enabled_is "$v")"
    expect silent "tldr_enabled $v with no tldr-off flag"
done
# null is no value: the flag decides
reset; mkdir -p "$cfg/junkd"; : > "$on"
cfgjson "$(enabled_is null)"
expect terse "tldr_enabled null, no tldr-off flag"
: > "$off"
expect silent "tldr_enabled null, a tldr-off flag"

# jd-rule, from the checkout: all junkd@* entries merge, junkd@inline lowest, a later one over an earlier one; with
# more than one, one warning line on stderr (stdout, the context, stays clean)
# expect2 <terse|silent> <what> [warning]: the hook's stdout, and its stderr exactly
expect2() {
    local out
    out=$("${noh[@]}" CLAUDECODE=1 CLAUDE_CONFIG_DIR="$cfg" "${hb:-$hookbin}" 2>"$tmp/err") || fail "$2: hook exited non-zero"
    if [ "$1" = terse ]; then [[ "$out" == "$TERSE"* ]] || fail "$2: expected the terse line, got '$out'"
    else [ -z "$out" ] || fail "$2: expected nothing, got '$out'"; fi
    [ "$(cat "$tmp/err")" = "${3:-}" ] || fail "$2: stderr '$(cat "$tmp/err")', expected '${3:-}'"
}
w2='junkd: 2 junkd@* entries in settings.json (junkd@a, junkd@b); using merged'
reset; mkdir -p "$cfg/junkd"; : > "$on"
cfgjson '{"junkd@a": {"options": {"tldr_enabled": false}}, "junkd@b": {"options": {"tldr_enabled": true}}}'
expect2 terse "first junkd@ entry false, later true" "$w2"
cfgjson '{"junkd@b": {"options": {"tldr_enabled": true}}, "junkd@a": {"options": {"tldr_enabled": false}}}'
expect2 silent "first junkd@ entry true, later false" 'junkd: 2 junkd@* entries in settings.json (junkd@b, junkd@a); using merged'
cfgjson '{"junkd@a": {"options": {"tldr_enabled": true}}, "junkd@inline": {"options": {"tldr_enabled": false}}}'
: > "$off"
expect2 terse "junkd@inline false after a true: inline is lowest, over the tldr-off flag" 'junkd: 2 junkd@* entries in settings.json (junkd@a, junkd@inline); using merged'
# a later entry with no tldr_enabled keeps the earlier value; none names one: the flag decides
cfgjson '{"junkd@a": {"options": {"tldr_enabled": true}}, "junkd@b": {"options": {}}}'
expect2 terse "first true, later unset, a tldr-off flag" "$w2"
cfgjson '{"junkd@a": {"options": {}}, "junkd@b": {}}'
expect2 silent "both unset, a tldr-off flag" "$w2"
rm "$off"
expect2 terse "both unset, no tldr-off flag" "$w2"
cfgjson '{"junkd@a": {"options": {"tldr_enabled": false}}}'
expect2 silent "one entry: no warning"
# an installed copy (plugins/cache/<marketplace>/junkd/<version>/) reads junkd@<marketplace>, even before a later entry
tcache="$tmp/tcache/plugins/cache/junk-drawer/junkd/0.12.2/skills/tldr"
mkdir -p "$tcache" && cp -R "$plugin/skills/tldr/bin" "$tcache/"
cfgjson '{"junkd@junk-drawer": {"options": {"tldr_enabled": true}}, "junkd@other": {"options": {"tldr_enabled": false}}}'
hb="$tcache/bin/tldr-hook" expect2 terse "cache copy reads junkd@junk-drawer" \
    'junkd: 2 junkd@* entries in settings.json (junkd@junk-drawer, junkd@other); using junkd@junk-drawer'
rm -rf "$tmp/tcache"
# another plugin's entry, or a key that merely contains junkd@, is not junkd's: the flag decides
for other in '{"tldr@junk-drawer": {"options": {"tldr_enabled": false}}}' '{"xjunkd@m": {"options": {"tldr_enabled": false}}}' \
    '{"junkd": {"options": {"tldr_enabled": false}}}' '{"tldr@junk-drawer": {"options": {"enabled": false}}}'; do
    reset; mkdir -p "$cfg/junkd"; : > "$on"
    cfgjson "$other"
    expect terse "another entry $other, no tldr-off flag"
    : > "$off"
    expect silent "another entry $other, a tldr-off flag"
done
# another plugin's false ahead of junkd's true: junkd's decides
reset; mkdir -p "$cfg/junkd"; : > "$on"; : > "$off"
cfgjson '{"tldr@junk-drawer": {"options": {"tldr_enabled": false}}, "junkd@junk-drawer": {"options": {"tldr_enabled": true}}}'
expect terse "another plugin's false first, junkd's true"

# a settings.json that does not parse, is empty, is missing, or is not an object: the flag decides
for bad in '{"pluginConfigs": {"junkd@junk-drawer": {"options": {"tldr_enabled": false}}},' '' '[]' '"text"' \
    '{"pluginConfigs": []}' '{"pluginConfigs": {"junkd@junk-drawer": true}}' '{"pluginConfigs": {"junkd@junk-drawer": {"options": "x"}}}'; do
    reset; mkdir -p "$cfg/junkd"; : > "$on"
    printf '%s' "$bad" > "$settings"
    expect terse "settings.json '$bad', no tldr-off flag"
    : > "$off"
    expect silent "settings.json '$bad', a tldr-off flag"
done
reset; mkdir -p "$cfg/junkd"; : > "$on"
expect terse "no settings.json, no tldr-off flag"
: > "$off"
expect silent "no settings.json, a tldr-off flag"
# a directory in tldr-off's or tldr-on's place is no flag (the hook reads files only, as the module writes them)
reset; mkdir -p "$cfg/junkd/tldr-off"; : > "$on"
expect terse "a directory named tldr-off"
reset; mkdir -p "$cfg/junkd/tldr-on"
expect silent "a directory named tldr-on"

# ---------------------------------------------------------------- tldr-hook without jq: the flag decides
mkdir -p "$tmp/bin"
ln -s "$(command -v bash)" "$tmp/bin/bash"
nojq() { "${noh[@]}" CLAUDECODE=1 PATH="$tmp/bin" JUNKD_TLDR_PATH_DIRS= HOME="$tmp/nohome" CLAUDE_CONFIG_DIR="$cfg" "$hookbin" 2>&1; }
reset; mkdir -p "$cfg/junkd"; : > "$on"
cfgjson "$(enabled_is false)"
out=$(nojq) || fail "no jq: hook exited non-zero"
rg -qF "$TERSE" <<<"$out" || fail "no jq, setting false, no tldr-off flag: expected the terse line (the flag decides), got: $out"
: > "$off"
cfgjson "$(enabled_is true)"
out=$(nojq) || fail "no jq, tldr-off: hook exited non-zero"
[ -z "$out" ] || fail "no jq, setting true, a tldr-off flag: expected silence (the flag decides), got: $out"
# an empty override adds no dir at all: a jq in $HOME/.local/bin (one of the defaults) is not reached
mkdir -p "$tmp/stubhome/.local/bin"
printf '#!/bin/sh\necho off\n' > "$tmp/stubhome/.local/bin/jq" && chmod +x "$tmp/stubhome/.local/bin/jq"
rm "$off"
out=$("${noh[@]}" CLAUDECODE=1 PATH="$tmp/bin" JUNKD_TLDR_PATH_DIRS= HOME="$tmp/stubhome" CLAUDE_CONFIG_DIR="$cfg" "$hookbin" 2>&1) ||
    fail "empty override: hook exited non-zero"
rg -qF "$TERSE" <<<"$out" || fail "empty override: a jq under \$HOME/.local/bin was used, got: $out"
# with no override, $HOME/.local/bin is one of the dirs added: the jq there answers (this stub says off)
out=$("${noh[@]}" -u JUNKD_TLDR_PATH_DIRS CLAUDECODE=1 PATH="$tmp/bin" HOME="$tmp/stubhome" CLAUDE_CONFIG_DIR="$cfg" "$hookbin" 2>&1) ||
    fail "default dirs: hook exited non-zero"
[ -z "$out" ] || fail "default dirs: the jq under \$HOME/.local/bin was not found, got: $out"
: > "$off"
# a jq only in one of the tool dirs the hook adds to PATH (named through the override) is found and used
mkdir -p "$tmp/jqdir" && ln -s "$(command -v jq)" "$tmp/jqdir/jq"
out=$("${noh[@]}" CLAUDECODE=1 PATH="$tmp/bin" JUNKD_TLDR_PATH_DIRS="$tmp/jqdir" CLAUDE_CONFIG_DIR="$cfg" "$hookbin" 2>&1) ||
    fail "jq in a tool dir: hook exited non-zero"
rg -qF "$TERSE" <<<"$out" || fail "jq in a tool dir: setting true over a tldr-off flag, expected the terse line, got: $out"

# ---------------------------------------------------------------- tldr-flag and tldr-hook together, as /junkd:tldr on|off runs them
reset
claude "$flagbin" on >/dev/null
expect terse "after tldr-flag on"
cfgjson "$(enabled_is false)"
expect silent "tldr-flag on, then tldr_enabled false"
[ "$(claude "$flagbin" status)" = "TL;DR mode: ON" ] || fail "status reports the terse flag, whatever enabled says"
cfgjson "$(enabled_is true)"
claude "$flagbin" off >/dev/null
expect silent "after tldr-flag off"

# ---------------------------------------------------------------- Antigravity CLI (agy): tldr-flag, PreInvocation JSON, settings.json sync
cfgbin="$plugin/skills/junkd/bin/junkd-cfg"
acfg="$tmp/agy-app"
ajunk="$acfg/junk-drawer"
aflag="$ajunk/tldr-on"
asettings="$ajunk/settings.json"
agy() { "${noh[@]}" ANTIGRAVITY_AGENT=1 ANTIGRAVITY_APP_DATA_DIR="$acfg" "$@" 2>&1; }
agy_hook() { printf '{"hookEventName":"PreInvocation","conversationId":"c1"}\n' | "${noh[@]}" ANTIGRAVITY_AGENT=1 ANTIGRAVITY_APP_DATA_DIR="$acfg" "$hookbin" 2>&1; }
agy_cfg() { "${noh[@]}" ANTIGRAVITY_AGENT=1 ANTIGRAVITY_APP_DATA_DIR="$acfg" "$cfgbin" "$@"; }

# Inactive by default: status is OFF, PreInvocation hook outputs `{}` (and bare empty-stdin call stays silent for hosts.sh), creates nothing.
out=$(agy "$flagbin" status) || fail "agy status initial: exited non-zero"
[ "$out" = "TL;DR mode: OFF" ] || fail "agy status initial: got $out"
out=$(agy_hook) || fail "agy hook initial: exited non-zero"
jq -e '. == {}' <<<"$out" >/dev/null || fail "agy hook inactive must emit {}, got: $out"
[ -z "$(agy "$hookbin" </dev/null)" ] || fail "agy bare hook with empty stdin should be silent"
[ ! -e "$ajunk" ] || fail "agy status/inactive hook created $ajunk"

# tldr-flag on -> PreInvocation injectSteps JSON; tldr-flag off -> `{}`
out=$(agy "$flagbin" on) || fail "agy on: exited non-zero"
rg -q '^TL;DR mode ON' <<<"$out" || fail "agy on output: got $out"
[ -f "$aflag" ] || fail "agy on did not create $aflag"
[ ! -e "$asettings" ] || fail "agy tldr-flag on created settings.json uninvited"
[ "$(agy "$flagbin" status)" = "TL;DR mode: ON" ] || fail "agy status after on"
out=$(agy_hook) || fail "agy hook active: exited non-zero"
jq -e '(.injectSteps | length == 1) and (.injectSteps[0].systemMessage.systemMessage | test("^TL;DR MODE ON: .*a few sentences max"))' <<<"$out" >/dev/null ||
    fail "agy hook active PreInvocation JSON invalid: $out"

out=$(agy "$flagbin" off) || fail "agy off: exited non-zero"
[ "$out" = "TL;DR mode OFF." ] && [ ! -e "$aflag" ] || fail "agy off failed: $out"
out=$(agy_hook) || fail "agy hook after off: exited non-zero"
jq -e '. == {}' <<<"$out" >/dev/null || fail "agy hook after off must emit {}, got: $out"

# junkd-cfg settings.json integration: tldr_terse, tldr_enabled, tldr_sentences, and bidirectional sync with tldr-flag.
agy_cfg set tldr_terse=true >/dev/null
[ "$(agy "$flagbin" status)" = "TL;DR mode: ON" ] || fail "agy status with tldr_terse=true in settings.json"
out=$(agy_hook) || fail "agy hook with tldr_terse=true: exited non-zero"
jq -e '.injectSteps[0].systemMessage.systemMessage | test("^TL;DR MODE ON:")' <<<"$out" >/dev/null ||
    fail "agy hook did not honor tldr_terse=true: $out"

# tldr_sentences customizes the sentence limit in the injected systemMessage
agy_cfg set tldr_sentences=2 >/dev/null
out=$(agy_hook) || fail "agy hook with tldr_sentences=2: exited non-zero"
jq -e '.injectSteps[0].systemMessage.systemMessage | test("at most 2 sentences")' <<<"$out" >/dev/null ||
    fail "agy hook did not honor tldr_sentences=2: $out"
agy_cfg set tldr_sentences=1 >/dev/null
out=$(agy_hook) || fail "agy hook with tldr_sentences=1: exited non-zero"
jq -e '.injectSteps[0].systemMessage.systemMessage | test("at most 1 sentence,")' <<<"$out" >/dev/null ||
    fail "agy hook did not honor tldr_sentences=1: $out"

# tldr_enabled=false gates the hook off even when terse is on; tldr_enabled=true re-enables cleanly
agy_cfg set tldr_enabled=false >/dev/null
[ "$(agy "$flagbin" status)" = "TL;DR mode: ON" ] || fail "agy status should still report terse mode ON when tldr_enabled=false"
out=$(agy_hook) || fail "agy hook with tldr_enabled=false: exited non-zero"
jq -e '. == {}' <<<"$out" >/dev/null || fail "agy hook should emit {} when tldr_enabled=false, got: $out"
agy_cfg set tldr_enabled=true >/dev/null
out=$(agy_hook) || fail "agy hook with tldr_enabled=true: exited non-zero"
jq -e '.injectSteps[0].systemMessage.systemMessage | test("^TL;DR MODE ON:")' <<<"$out" >/dev/null ||
    fail "agy hook did not honor tldr_enabled=true: $out"

# tldr-flag off updates tldr_terse=false in existing settings.json while preserving tldr_enabled and tldr_sentences
agy "$flagbin" off >/dev/null
[ "$(agy_cfg get tldr_terse)" = "false" ] || fail "tldr-flag off did not sync tldr_terse=false in settings.json"
[ "$(agy_cfg get tldr_enabled)" = "true" ] && [ "$(agy_cfg get tldr_sentences)" = "1" ] ||
    fail "tldr-flag off clobbered other settings in settings.json"
[ "$(agy "$flagbin" status)" = "TL;DR mode: OFF" ] || fail "agy status after synced off"
jq -e '. == {}' <<<"$(agy_hook)" >/dev/null || fail "agy hook after synced off must emit {}"

# tldr-flag on updates tldr_terse=true in existing settings.json; junkd-cfg set tldr_terse=false overrides tldr-on file
agy "$flagbin" on >/dev/null
[ "$(agy_cfg get tldr_terse)" = "true" ] || fail "tldr-flag on did not sync tldr_terse=true in settings.json"
jq -e '.injectSteps | length == 1' <<<"$(agy_hook)" >/dev/null || fail "agy hook after synced on"
agy_cfg set tldr_terse=false >/dev/null
[ -f "$aflag" ] || fail "tldr-on file unexpectedly removed"
[ "$(agy "$flagbin" status)" = "TL;DR mode: OFF" ] || fail "agy status did not respect tldr_terse=false override"
jq -e '. == {}' <<<"$(agy_hook)" >/dev/null || fail "agy hook did not respect tldr_terse=false override"

# Host isolation: Claude settings never silence agy, and agy never writes to Claude's folder
rm -rf "$cfg" "$acfg"
agy "$flagbin" on >/dev/null
mkdir -p "$cfg/junkd" && : > "$off"
cfgjson "$(enabled_is false)"
out=$("${noh[@]}" ANTIGRAVITY_CONVERSATION_ID="12345678-1111-4111-8111-111111111111" ANTIGRAVITY_APP_DATA_DIR="$acfg" CLAUDE_CONFIG_DIR="$cfg" "$hookbin") ||
    fail "agy hook with CLAUDE_CONFIG_DIR set: exited non-zero"
jq -e '.injectSteps[0].systemMessage.systemMessage | test("^TL;DR MODE ON:")' <<<"$out" >/dev/null ||
    fail "Claude settings silenced agy hook: $out"
[ ! -e "$on" ] || fail "agy wrote into Claude's tldr-on"

echo "tldr tests passed"
