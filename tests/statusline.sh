#!/usr/bin/env bash
# statusline shell-side tests over temp dirs, never a real home:
# - bin/statusline.sh, the renderer: with every segment on, the line is byte-identical to tests/statusline/golden.txt,
#   which the renderer before the move into junkd (plugins/statusline/skills/statusline/statusline.sh) printed for
#   tests/statusline/input.json (__CWD__ is a linked worktree `wt-golden` on branch feature/golden). Each
#   statusline_<segment> setting off takes out exactly that segment and its separator.
# - bin/statusline-setup on|off|status over an isolated CLAUDE_CONFIG_DIR.
# Run: bash tests/statusline.sh. Every check is an explicit `if`/`[ ]` so `set -e` catches it.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
plugin="$root/plugins/junkd"
render="$plugin/bin/statusline.sh"
setup="$plugin/bin/statusline-setup"
real_render="$plugin/skills/statusline/bin/statusline.sh"
golden="$root/tests/statusline/golden.txt"
# The physical path, once (a TMPDIR ending in `/` gives mktemp a `//`).
tmp=$(cd "$(mktemp -d "${TMPDIR:-/tmp}/T16-statusline-$$.XXXXXX")" && pwd -P)
trap 'rm -rf "$tmp"' EXIT

fail() { echo "statusline tests: $*" >&2; exit 1; }

home="$tmp/home"
cfg="$tmp/cfg"
mkdir -p "$home" "$cfg"
base=(env -u CLAUDE_CONFIG_DIR -u CLAUDECODE -u CLAUDE_PLUGIN_ROOT -u JUNK_DRAWER_RUNTIME -u JD_DATA
    -u ANTIGRAVITY_AGENT -u ANTIGRAVITY_CONVERSATION_ID -u ANTIGRAVITY_TRAJECTORY_ID -u ANTIGRAVITY_APP_DATA_DIR
    -u ANTIGRAVITY_LS_ADDRESS -u ANTIGRAVITY_CLI_ALIAS -u ANTIGRAVITY_SOURCE_METADATA -u PLUGIN_DATA HOME="$home")

# ---------------------------------------------------------------- the links reach the real scripts
for x in statusline.sh statusline-setup; do
    [ -L "$plugin/skills/junkd/bin/$x" ] && [ -x "$plugin/skills/statusline/bin/$x" ] && [ ! -L "$plugin/skills/statusline/bin/$x" ] ||
        fail "skills/junkd/bin/$x is no link to a real skills/statusline/bin/$x"
    [ "$(readlink -f "$plugin/bin/$x")" = "$(readlink -f "$plugin/skills/statusline/bin/$x")" ] || fail "bin/$x does not reach skills/statusline/bin/$x"
done

# ---------------------------------------------------------------- the fixture: a linked worktree on feature/golden
git -C "$tmp" init -q -b main repo
git -C "$tmp/repo" -c user.name=t -c user.email=t@t commit -q --allow-empty -m init
git -C "$tmp/repo" worktree add -q -b feature/golden "$tmp/wt-golden"
input=$(sed "s#__CWD__#$tmp/wt-golden#" "$root/tests/statusline/input.json")

# renders [settings.json content]: the line for the fixture, settings.json under CLAUDE_CONFIG_DIR (none when empty).
draw() {
    rm -f "$cfg/settings.json"
    [ -z "${1:-}" ] || printf '%s\n' "$1" > "$cfg/settings.json"
    printf '%s' "$input" | "${base[@]}" CLAUDE_CONFIG_DIR="$cfg" "$render"
}
same_as_golden() { # <what> <settings.json content>
    draw "${2:-}" > "$tmp/line"
    cmp -s "$tmp/line" "$golden" || fail "$1: the line differs from the golden: $(cat -v "$tmp/line")"
}
junkd_opts() { printf '{"theme":"dark","pluginConfigs":{"junkd@junk-drawer":{"options":%s}}}' "$1"; }

# ---------------------------------------------------------------- AC3: all on is the pre-move line
same_as_golden "no settings.json"
same_as_golden "all six on" "$(junkd_opts '{"statusline_ctx":true,"statusline_branch":true,"statusline_worktree":true,"statusline_model":true,"statusline_effort":true,"statusline_limits":true}')"
same_as_golden "missing pluginConfigs" '{"theme":"dark"}'
same_as_golden "an empty settings.json" ''
same_as_golden "pluginConfigs without junkd" '{"pluginConfigs":{"other@x":{"options":{"statusline_ctx":false}}}}'
same_as_golden "a junkd entry with no statusline keys" "$(junkd_opts '{"tldr_enabled":false}')"
same_as_golden "a junkd entry with no options" '{"pluginConfigs":{"junkd@junk-drawer":{}}}'
same_as_golden "on spellings" "$(junkd_opts '{"statusline_ctx":"on","statusline_branch":"true","statusline_worktree":null}')"
same_as_golden "a settings.json that does not parse" '{"pluginConfigs": {'
same_as_golden "a settings.json that is no object" '[1,2]'
# The line on its own: what the person sees today.
[ "$(sed 's/\x1b\[[0-9;]*m//g' "$golden")" = "ctx 139k free / 61k used (30%) │ feature/golden │ ⑂wt-golden │ Opus │ effort:high │ 5h:42% week:88%" ] ||
    fail "the golden is not the fixture's six segments"

# ---------------------------------------------------------------- each segment off: exactly it and its separator
sep=$'\033[2m │ \033[0m'
line=$(cat "$golden")
parts=()
rest=$line
while [[ "$rest" == *"$sep"* ]]; do
    parts+=("${rest%%"$sep"*}")
    rest=${rest#*"$sep"}
done
parts+=("$rest")
[ "${#parts[@]}" = 6 ] || fail "the golden has ${#parts[@]} segments, not 6"
segs=(ctx branch worktree model effort limits)
without() { # <index>: the golden with that segment and its separator taken out
    local out="" i
    for i in 0 1 2 3 4 5; do
        [ "$i" = "$1" ] && continue
        if [ -z "$out" ]; then out=${parts[$i]}; else out="$out$sep${parts[$i]}"; fi
    done
    printf '%s\n' "$out"
}
for i in 0 1 2 3 4 5; do
    for off in false '"off"' '"false"' 0 '"no"'; do
        draw "$(junkd_opts "{\"statusline_${segs[$i]}\":$off}")" > "$tmp/line"
        [ "$(cat "$tmp/line")" = "$(without "$i")" ] ||
            fail "statusline_${segs[$i]}=$off: got $(cat -v "$tmp/line"), want $(without "$i" | cat -v)"
    done
done
# All off: an empty line, as the old renderer printed with nothing to show.
draw "$(junkd_opts '{"statusline_ctx":false,"statusline_branch":false,"statusline_worktree":false,"statusline_model":false,"statusline_effort":false,"statusline_limits":false}')" > "$tmp/line"
[ "$(cat "$tmp/line")" = "" ] && [ "$(wc -c < "$tmp/line" | tr -d ' ')" = 1 ] || fail "all off: got $(cat -v "$tmp/line")"
# Two off at the ends.
draw "$(junkd_opts '{"statusline_ctx":false,"statusline_limits":false}')" > "$tmp/line"
[ "$(cat "$tmp/line")" = "${parts[1]}$sep${parts[2]}$sep${parts[3]}$sep${parts[4]}" ] || fail "ctx and limits off: $(cat -v "$tmp/line")"
# No --config (jd-rule; this copy never runs from plugins/cache): all junkd@* entries merge, junkd@inline lowest, a later
# one over an earlier one; another plugin's entry never counts.
no_ctx_branch="${parts[2]}$sep${parts[3]}$sep${parts[4]}$sep${parts[5]}"
draw '{"pluginConfigs":{"other@x":{"options":{"statusline_model":false}},"junkd@junk-drawer":{"options":{"statusline_branch":false}},"junkd@fork":{"options":{"statusline_ctx":false}}}}' > "$tmp/line" 2>"$tmp/err"
[ "$(cat "$tmp/line")" = "$no_ctx_branch" ] || fail "the junkd@ entries do not merge: $(cat -v "$tmp/line")"
[ "$(cat "$tmp/err")" = 'junkd: 2 junkd@* entries in settings.json (junkd@junk-drawer, junkd@fork); using merged' ] || fail "two entries, warning: $(cat "$tmp/err")"
draw '{"pluginConfigs":{"junkd@junk-drawer":{"options":{"statusline_branch":false}},"junkd@fork":{"options":{"statusline_branch":true}}}}' > "$tmp/line" 2>/dev/null
cmp -s "$tmp/line" "$golden" || fail "a later junkd@ entry does not win: $(cat -v "$tmp/line")"
draw '{"pluginConfigs":{"junkd@junk-drawer":{"options":{"statusline_branch":false}},"junkd@inline":{"options":{"statusline_branch":true}}}}' > "$tmp/line" 2>/dev/null
[ "$(cat "$tmp/line")" = "$(without 1)" ] || fail "junkd@inline is not the lowest: $(cat -v "$tmp/line")"
draw "$(junkd_opts '{"statusline_branch":false}')" > "$tmp/line" 2>"$tmp/err"
[ ! -s "$tmp/err" ] || fail "one junkd@ entry, a warning: $(cat "$tmp/err")"
# --config <key>: the entry it names decides, whatever its place in the file (T29: a --plugin-dir session keeps its
# options under junkd@inline, the marketplace copy under junkd@junk-drawer, and the first one used to win for both).
# junkd@junk-drawer has branch off, junkd@inline has ctx off; both orders.
drawc() { # <settings.json content> <script args...>
    local content=$1
    shift
    rm -f "$cfg/settings.json"
    printf '%s\n' "$content" > "$cfg/settings.json"
    printf '%s' "$input" | "${base[@]}" CLAUDE_CONFIG_DIR="$cfg" "$render" "$@"
}
two_ab='{"pluginConfigs":{"junkd@junk-drawer":{"options":{"statusline_branch":false}},"junkd@inline":{"options":{"statusline_ctx":false}}}}'
two_ba='{"pluginConfigs":{"junkd@inline":{"options":{"statusline_ctx":false}},"junkd@junk-drawer":{"options":{"statusline_branch":false}}}}'
check_pick() { # <order name> <settings> <expected index to be off> <script args...>
    local what=$1 content=$2 want=$3
    shift 3
    drawc "$content" "$@" > "$tmp/line" 2>/dev/null
    [ "$(cat "$tmp/line")" = "$(without "$want")" ] || fail "$what ${*:-(no args)}: got $(cat -v "$tmp/line"), want segment $want off"
}
check_pick "inline last" "$two_ab" 0 --config junkd@inline
check_pick "inline last" "$two_ab" 1 --config junkd@junk-drawer
drawc "$two_ab" > "$tmp/line" 2>"$tmp/err"
[ "$(cat "$tmp/line")" = "$no_ctx_branch" ] || fail "inline last, no --config: the two entries do not merge: $(cat -v "$tmp/line")"
check_pick "inline first" "$two_ba" 0 --config junkd@inline
check_pick "inline first" "$two_ba" 1 --config junkd@junk-drawer
drawc "$two_ba" --config junkd@inline > /dev/null 2>"$tmp/err"
[ "$(cat "$tmp/err")" = 'junkd: 2 junkd@* entries in settings.json (junkd@inline, junkd@junk-drawer); using junkd@inline' ] || fail "--config, warning: $(cat "$tmp/err")"
drawc "$two_ba" > "$tmp/line" 2>"$tmp/err"
[ "$(cat "$tmp/line")" = "$no_ctx_branch" ] || fail "inline first, no --config: the two entries do not merge: $(cat -v "$tmp/line")"
# The named entry is the only one read: absent means every segment drawn, not the first entry; an empty key is no key.
drawc "$two_ab" --config junkd@nowhere > "$tmp/line" 2>/dev/null
cmp -s "$tmp/line" "$golden" || fail "--config of an absent entry fell back to another entry: $(cat -v "$tmp/line")"
drawc "$two_ab" --config "" > "$tmp/line" 2>/dev/null
[ "$(cat "$tmp/line")" = "$no_ctx_branch" ] || fail "an empty --config: not the merge: $(cat -v "$tmp/line")"
drawc "$two_ab" --config > "$tmp/line" 2>/dev/null
[ "$(cat "$tmp/line")" = "$no_ctx_branch" ] || fail "a trailing --config: not the merge: $(cat -v "$tmp/line")"
# The argument also works beside the others (position does not matter).
check_pick "an unknown flag first" "$two_ab" 0 --x --config junkd@inline
rm -f "$cfg/settings.json"

# CLAUDE_CONFIG_DIR is honoured: the HOME settings.json is not read while it is set, and is read when it is not.
mkdir -p "$home/.claude"
junkd_opts '{"statusline_model":false}' > "$home/.claude/settings.json"
draw "" > "$tmp/line"
cmp -s "$tmp/line" "$golden" || fail "the HOME settings.json was read with CLAUDE_CONFIG_DIR set"
printf '%s' "$input" | "${base[@]}" "$render" > "$tmp/line"
[ "$(cat "$tmp/line")" = "$(without 3)" ] || fail "with no CLAUDE_CONFIG_DIR, \$HOME/.claude/settings.json is not read"
rm -rf "$home/.claude"
# The effort fallback reads the same settings.json when the input names no effort.
printf '%s' "$input" | jq -c 'del(.effort_level)' > "$tmp/noeffort.json"
printf '{"effortLevel":"max"}\n' > "$cfg/settings.json"
"${base[@]}" CLAUDE_CONFIG_DIR="$cfg" "$render" < "$tmp/noeffort.json" | sed 's/\x1b\[[0-9;]*m//g' > "$tmp/line"
rg -qF '│ effort:max │' "$tmp/line" || fail "the effort fallback does not read \$CLAUDE_CONFIG_DIR/settings.json: $(cat "$tmp/line")"

# No jq at all: the line the old renderer printed without jq (it parses its input with jq too), a lone newline, and
# no error from the switches. A jq that fails only on settings.json: every segment drawn.
mkdir -p "$tmp/nojq" "$tmp/badjq"
for t in bash git bc basename cat printf sed dirname env; do
    p=$(command -v "$t") && ln -sf "$p" "$tmp/nojq/$t" && ln -sf "$p" "$tmp/badjq/$t"
done
printf '%s' "$input" | env -i PATH="$tmp/nojq" HOME="$home" CLAUDE_CONFIG_DIR="$cfg" bash "$real_render" > "$tmp/line" 2>"$tmp/err"
[ "$(od -An -c "$tmp/line" | tr -d ' ')" = '\n' ] || fail "no jq: got $(cat -v "$tmp/line")"
cat > "$tmp/badjq/jq" <<EOF
#!$(command -v bash)
for a in "\$@"; do case "\$a" in *settings.json) exit 1 ;; esac; done
exec $(command -v jq) "\$@"
EOF
chmod +x "$tmp/badjq/jq"
junkd_opts '{"statusline_ctx":false}' > "$cfg/settings.json"
printf '%s' "$input" | env -i PATH="$tmp/badjq" HOME="$home" CLAUDE_CONFIG_DIR="$cfg" bash "$real_render" > "$tmp/line"
cmp -s "$tmp/line" "$golden" || fail "a jq that fails on settings.json: not every segment drawn: $(cat -v "$tmp/line")"
rm -f "$cfg/settings.json"

# ---------------------------------------------------------------- statusline-setup on an isolated config dir
dest="$cfg/junkd/statusline.sh"
legacy="$cfg/junk-drawer-statusline.sh"
settings="$cfg/settings.json"
st() { # <args...>: sets out, err, rc
    set +e
    out=$("${base[@]}" CLAUDE_CONFIG_DIR="$cfg" "$setup" "$@" 2>"$tmp/err")
    rc=$?
    set -e
    err=$(cat "$tmp/err")
}
reset() { rm -rf "$cfg"; mkdir -p "$cfg"; }
cmd_is() { [ "$(jq -r '.statusLine.command' "$settings")" = "$1" ] && [ "$(jq -r '.statusLine.type' "$settings")" = command ]; }
no_temps() { # <dir>: no temp file of a write is left beside settings.json
    [ -z "$(find "$1" -maxdepth 1 -name 'settings.json.*' ! -name 'settings.json.bak')" ] || fail "a temp file was left in $1: $(ls -A "$1")"
}

# Fresh: no settings.json, no copy.
reset
st status
[ "$rc" = 0 ] && [ "$out" = off ] || fail "status fresh: rc $rc $out"
st on
[ "$rc" = 0 ] && cmd_is "$dest" || fail "on fresh: rc $rc $out $err"
[ -x "$dest" ] && cmp -s "$dest" "$real_render" || fail "on: the copy is not bin/statusline.sh, executable"
[ "$(stat -c %a "$dest" 2>/dev/null || stat -f %Lp "$dest")" = 755 ] || fail "on: the copy is not mode 0755"
[ ! -e "$settings.bak" ] || fail "on fresh: a backup of no file"
st status
[ "$out" = on ] || fail "status after on: $out"
# The copy renders the same line.
printf '%s' "$input" | "${base[@]}" CLAUDE_CONFIG_DIR="$tmp/none" "$dest" | cmp -s - "$golden" || fail "the installed copy does not render the golden"
# Again: nothing to change, nothing written, no backup.
before=$(cat "$settings")
st on
[ "$rc" = 0 ] && [ "$(cat "$settings")" = "$before" ] && [ ! -e "$settings.bak" ] || fail "on twice rewrote settings.json"
# An outdated copy is refreshed by on.
printf 'old\n' > "$dest"
st on
cmp -s "$dest" "$real_render" || fail "on does not refresh an outdated copy"
no_temps "$cfg"

# Other keys kept, a backup of the file as it was.
reset
printf '{\n  "theme": "dark",\n  "enabledPlugins": {"a@b": true}\n}\n' > "$settings"
cp "$settings" "$tmp/orig"
st on
[ "$rc" = 0 ] && cmd_is "$dest" && [ "$(jq -r .theme "$settings")" = dark ] && [ "$(jq -c .enabledPlugins "$settings")" = '{"a@b":true}' ] ||
    fail "on with other keys: rc $rc $(cat "$settings")"
cmp -s "$settings.bak" "$tmp/orig" || fail "on: the backup is not the file as it was"
[ "$(jq -r 'keys_unsorted | join(",")' "$settings")" = theme,enabledPlugins,statusLine ] || fail "on: the key order changed"
# off: the key and the copy go, the rest stays, the backup is the file before the off.
cp "$settings" "$tmp/before-off"
st off
[ "$rc" = 0 ] && [ "$out" = "statusline: off" ] || fail "off: rc $rc $out $err"
jq -e 'has("statusLine") | not' "$settings" >/dev/null && [ "$(jq -r .theme "$settings")" = dark ] || fail "off did not remove only the key: $(cat "$settings")"
[ ! -e "$dest" ] || fail "off left the copy"
cmp -s "$settings.bak" "$tmp/before-off" || fail "off: the backup is not the file before the off"
st status
[ "$out" = off ] || fail "status after off: $out"
# off with no statusLine: nothing written.
rm -f "$settings.bak"
cp "$settings" "$tmp/before-off"
st off
[ "$rc" = 0 ] && cmp -s "$settings" "$tmp/before-off" && [ ! -e "$settings.bak" ] || fail "off with no key wrote settings.json"
# An empty settings.json is {}.
: > "$settings"
st on
[ "$rc" = 0 ] && cmd_is "$dest" || fail "on over an empty settings.json: rc $rc $err"

# A statusLine of the person's own: on refuses (exit 1, one line), off and status leave it, --force replaces it.
reset
printf '{"statusLine":{"type":"command","command":"/my/own/line.sh"},"x":1}\n' > "$settings"
cp "$settings" "$tmp/orig"
st on
[ "$rc" = 1 ] && [ "$(wc -l <<<"$out" | tr -d ' ')" = 1 ] && rg -qF '/my/own/line.sh' <<<"$out" && rg -qF 'of your own' <<<"$out" ||
    fail "on over a foreign statusLine: rc $rc out $out"
cmp -s "$settings" "$tmp/orig" && [ ! -e "$settings.bak" ] && [ ! -e "$dest" ] || fail "on over a foreign statusLine touched something"
st status
[ "$rc" = 0 ] && [ "$out" = "off (/my/own/line.sh)" ] || fail "status with a foreign statusLine: $out"
mkdir -p "$cfg/junkd" && cp "$real_render" "$dest"
st off
[ "$rc" = 0 ] && rg -qF 'of your own' <<<"$out" && cmp -s "$settings" "$tmp/orig" && [ ! -e "$settings.bak" ] ||
    fail "off over a foreign statusLine: rc $rc $out"
[ -e "$dest" ] || fail "off over a foreign statusLine removed a file"
st on --force
[ "$rc" = 0 ] && cmd_is "$dest" && [ "$(jq -r .x "$settings")" = 1 ] && cmp -s "$settings.bak" "$tmp/orig" || fail "on --force: rc $rc $(cat "$settings")"
# A statusLine with no command of its own is foreign too.
printf '{"statusLine":{"type":"static","text":"hi"}}\n' > "$settings"
st on
[ "$rc" = 1 ] || fail "on over a statusLine with no command: rc $rc"
st status
rg -q '^off \(\{' <<<"$out" || fail "status with a statusLine with no command: $out"
# A command that only contains our path is not ours.
printf '{"statusLine":{"type":"command","command":"bash %s | tr a b"}}\n' "$dest" > "$settings"
st off
[ "$rc" = 0 ] && jq -e '.statusLine.command | startswith("bash ")' "$settings" >/dev/null || fail "off removed a command that wraps ours"
st on
[ "$rc" = 1 ] || fail "on replaced a command that wraps ours"
# A sibling path of ours is not ours.
printf '{"statusLine":{"type":"command","command":"%s.old"}}\n' "$dest" > "$settings"
st on
[ "$rc" = 1 ] || fail "on replaced a sibling path of ours"

# --config <key>: the command is `<copy> --config <key>`, still ours; a different key rewrites it, the same key writes
# nothing, and the copy is written on every run.
reset
cfgcmd() { printf '%s --config %s' "$dest" "$1"; }
st on --config junkd@inline
[ "$rc" = 0 ] && cmd_is "$(cfgcmd junkd@inline)" && cmp -s "$dest" "$real_render" || fail "on --config: rc $rc $out $err $(cat "$settings")"
st status
[ "$out" = on ] || fail "status with a --config command: $out"
before=$(cat "$settings")
rm -f "$settings.bak"
st on --config junkd@inline
[ "$rc" = 0 ] && [ "$(cat "$settings")" = "$before" ] && [ ! -e "$settings.bak" ] || fail "on --config twice rewrote settings.json"
printf 'stale\n' > "$dest"
st on --config junkd@inline
cmp -s "$dest" "$real_render" || fail "on --config does not rewrite a stale copy of an already wired line"
st on --config junkd@junk-drawer
[ "$rc" = 0 ] && cmd_is "$(cfgcmd junkd@junk-drawer)" || fail "on with another key did not rewrite the command: rc $rc $(cat "$settings")"
st on
[ "$rc" = 0 ] && cmd_is "$dest" || fail "on with no key did not put the plain command back: $(cat "$settings")"
st on --config junkd@inline --force
[ "$rc" = 0 ] && cmd_is "$(cfgcmd junkd@inline)" || fail "on --config --force: rc $rc $(cat "$settings")"
st off
[ "$rc" = 0 ] && jq -e 'has("statusLine") | not' "$settings" >/dev/null && [ ! -e "$dest" ] || fail "off over a --config command of ours: rc $rc $(cat "$settings")"
st on --config
[ "$rc" = 1 ] && rg -qF -- '--config needs' <<<"$err" || fail "on --config with no key: rc $rc $err"
# The copy renders by its own argument: the installed command line, as the host runs it.
st on --config junkd@inline
jq -n '{pluginConfigs:{"junkd@junk-drawer":{options:{}},"junkd@inline":{options:{statusline_ctx:false}}}}' > "$settings"
printf '%s' "$input" | "${base[@]}" CLAUDE_CONFIG_DIR="$cfg" "$dest" --config junkd@inline > "$tmp/line"
[ "$(cat "$tmp/line")" = "$(without 0)" ] || fail "the installed copy with --config: $(cat -v "$tmp/line")"
# A --config command that wraps another (a pipe) is not ours; our path plus --config and junk after the key is.
printf '{"statusLine":{"type":"command","command":"bash %s --config x"}}\n' "$dest" > "$settings"
st on
[ "$rc" = 1 ] || fail "on replaced a command that wraps ours with --config"

# "statusLine": null is no statusLine: status says off, on writes the command (T29: "wired on" did nothing over it), off is a no-op.
reset
printf '{"statusLine":null,"x":1}\n' > "$settings"
st status
[ "$rc" = 0 ] && [ "$out" = off ] || fail "status over a null statusLine: rc $rc $out"
st off
[ "$rc" = 0 ] && [ "$out" = "statusline: off" ] || fail "off over a null statusLine: rc $rc $out"
st on --config junkd@inline
[ "$rc" = 0 ] && cmd_is "$(cfgcmd junkd@inline)" && [ "$(jq -r .x "$settings")" = 1 ] || fail "on over a null statusLine: rc $rc $out $err $(cat "$settings")"

# The legacy path: ours, moved to the new one by on; off removes it too.
reset
printf '#!/bin/sh\necho legacy\n' > "$legacy" && chmod +x "$legacy"
printf '{"statusLine":{"type":"command","command":"%s"},"theme":"dark"}\n' "$legacy" > "$settings"
st status
[ "$out" = on ] || fail "status with the legacy path: $out"
st on
[ "$rc" = 0 ] && cmd_is "$dest" && [ ! -e "$legacy" ] && [ -x "$dest" ] || fail "on did not migrate the legacy path: rc $rc $(cat "$settings")"
reset
printf '#!/bin/sh\n' > "$legacy"
printf '{"statusLine":{"type":"command","command":"%s"}}\n' "$legacy" > "$settings"
st off
[ "$rc" = 0 ] && jq -e 'has("statusLine") | not' "$settings" >/dev/null && [ ! -e "$legacy" ] || fail "off with the legacy path: rc $rc $(cat "$settings")"

# settings.json as a symlink: written through it (temp + mv beside the real file), the link stays a link.
reset
mkdir -p "$tmp/dotfiles"
printf '{"theme":"light"}\n' > "$tmp/dotfiles/settings.json"
ln -s "$tmp/dotfiles/settings.json" "$settings"
st on
[ "$rc" = 0 ] && [ -L "$settings" ] && cmd_is "$dest" && [ "$(jq -r .theme "$tmp/dotfiles/settings.json")" = light ] ||
    fail "on through a symlink: rc $rc, link $(ls -l "$settings")"
[ "$(jq -r .statusLine.command "$tmp/dotfiles/settings.json")" = "$dest" ] || fail "on through a symlink did not write the real file"
no_temps "$cfg"
no_temps "$tmp/dotfiles"
st off
[ "$rc" = 0 ] && [ -L "$settings" ] && jq -e 'has("statusLine") | not' "$tmp/dotfiles/settings.json" >/dev/null || fail "off through a symlink"
rm -rf "$tmp/dotfiles"

# A settings.json that does not parse, or is no object, is never written: on, off and status exit 1.
for bad in '{"theme": "dark",' '[1,2]' '"text"' 'not json'; do
    reset
    printf '%s\n' "$bad" > "$settings"
    cp "$settings" "$tmp/orig"
    for mode in on off status; do
        st "$mode"
        [ "$rc" = 1 ] && rg -qF 'does not parse' <<<"$err" || fail "$mode over '$bad': rc $rc $err"
        cmp -s "$settings" "$tmp/orig" && [ ! -e "$settings.bak" ] || fail "$mode over '$bad' wrote settings.json"
    done
    [ ! -e "$dest" ] || fail "on over '$bad' installed the copy"
done

# A settings.json that cannot be written: exit 1, the file as it was.
reset
printf '{"theme":"dark"}\n' > "$settings"
chmod 444 "$settings"
cp "$settings" "$tmp/orig"
st on
[ "$rc" = 1 ] && cmp -s "$settings" "$tmp/orig" || fail "on over a read-only settings.json: rc $rc $(cat "$settings")"
chmod 644 "$settings"
no_temps "$cfg"

# No jq: exit 1, nothing written.
reset
set +e
out=$(env -i PATH="$tmp/nojq" HOME="$home" CLAUDE_CONFIG_DIR="$cfg" bash "$plugin/skills/statusline/bin/statusline-setup" on 2>&1)
rc=$?
set -e
[ "$rc" = 1 ] && rg -qF 'needs jq' <<<"$out" && [ -z "$(ls -A "$cfg")" ] || fail "no jq: rc $rc $out"
# An unknown mode.
st bogus
[ "$rc" = 1 ] && rg -qF 'usage:' <<<"$err" || fail "an unknown mode: rc $rc"
# No CLAUDE_CONFIG_DIR: $HOME/.claude.
set +e
"${base[@]}" "$setup" on >/dev/null 2>&1
set -e
[ "$(jq -r .statusLine.command "$home/.claude/settings.json")" = "$home/.claude/junkd/statusline.sh" ] || fail "no CLAUDE_CONFIG_DIR: not \$HOME/.claude"
rm -rf "$home/.claude"

# ---------------------------------------------------------------- Antigravity CLI (is_agy=1) renderer & isolation
agy_app="$tmp/agy-app"
agy_jd="$agy_app/junk-drawer"
mkdir -p "$agy_app" "$agy_jd"
jcfg="$plugin/skills/junkd/bin/junkd-cfg"

agy_input=$(jq -nc --arg cwd "$tmp/wt-golden" '{
    agent_state: "working",
    vcs: {branch: "fallback/branch", dirty: true},
    workspace_paths: [$cwd],
    model: {id: "gemini-2.5-pro", display_name: "Gemini 2.5 Pro"},
    thinking_effort: "high",
    context_window: {
        context_window_size: 1000000,
        total_input_tokens: 240000,
        total_output_tokens: 60000,
        used_percentage: 30.0
    },
    quota: {
        five_hour: {remaining_fraction: 0.58},
        seven_day: {remaining_fraction: 0.12}
    }
}')

draw_agy() { # [extra env/args...]
    printf '%s' "$agy_input" | "${base[@]}" ANTIGRAVITY_APP_DATA_DIR="$agy_app" JD_DATA="$agy_jd" "$@" "$render"
}

draw_agy > "$tmp/agy-golden"
agy_plain=$(sed 's/\x1b\[[0-9;]*m//g' "$tmp/agy-golden")
[ "$agy_plain" = "ctx 700k free / 300k used (30%) │ feature/golden │ ⑂wt-golden │ Gemini 2.5 Pro │ effort:high │ 5h:42% week:88%" ] ||
    fail "agy six segments: got '$agy_plain'"

# Split agy golden into 6 colored segments for toggle assertions.
agy_line=$(cat "$tmp/agy-golden")
agy_parts=()
rest=$agy_line
while [[ "$rest" == *"$sep"* ]]; do
    agy_parts+=("${rest%%"$sep"*}")
    rest=${rest#*"$sep"}
done
agy_parts+=("$rest")
[ "${#agy_parts[@]}" = 6 ] || fail "agy golden has ${#agy_parts[@]} segments, not 6"
agy_without() {
    local out="" i
    for i in 0 1 2 3 4 5; do
        [ "$i" = "$1" ] && continue
        if [ -z "$out" ]; then out=${agy_parts[$i]}; else out="$out$sep${agy_parts[$i]}"; fi
    done
    printf '%s\n' "$out"
}

# Synthetic agy payload: vcs.branch fallback, .worktrees/* fallback, 1.0M free formatting, and named quota pool.
agy_synth=$(jq -nc --arg cwd "$tmp/nonexistent/.worktrees/wt-synth/sub" '{
    agent_state: "thinking",
    vcs: {branch: "task/AGY-4"},
    workspace_paths: [$cwd],
    model: {id: "gemini-2.5-pro", display_name: "Gemini 2.5 Pro"},
    thinking_effort: "medium",
    context_window: {
        context_window_size: 1200000,
        used_tokens: 200000,
        used_percentage: 16.6
    },
    quota: {
        "gemini-2.5-pro": {remaining_fraction: 0.65},
        "gemini-2.5-flash": {remaining_fraction: 0.90}
    }
}')
synth_plain=$(printf '%s' "$agy_synth" | "${base[@]}" ANTIGRAVITY_APP_DATA_DIR="$agy_app" "$render" | sed 's/\x1b\[[0-9;]*m//g')
[ "$synth_plain" = "ctx 1.0M free / 200k used (17%) │ task/AGY-4 │ ⑂wt-synth │ Gemini 2.5 Pro │ effort:medium │ quota:35%" ] ||
    fail "agy synthetic payload: got '$synth_plain'"

# Complete isolation from ~/.claude/settings.json and $CLAUDE_CONFIG_DIR/settings.json when is_agy=1:
# put all 6 segments false + effortLevel leak + multiple junkd@* entries (which warn on Claude) in BOTH Claude files.
mkdir -p "$home/.claude"
claude_all_off='{"effortLevel":"claude-leak","pluginConfigs":{"junkd@junk-drawer":{"options":{"statusline_ctx":false,"statusline_branch":false,"statusline_worktree":false,"statusline_model":false,"statusline_effort":false,"statusline_limits":false}},"junkd@fork":{"options":{"statusline_ctx":false}}}}'
printf '%s\n' "$claude_all_off" > "$home/.claude/settings.json"
printf '%s\n' "$claude_all_off" > "$cfg/settings.json"

printf '%s' "$agy_input" | "${base[@]}" CLAUDE_CONFIG_DIR="$cfg" ANTIGRAVITY_APP_DATA_DIR="$agy_app" JD_DATA="$agy_jd" "$render" > "$tmp/line" 2>"$tmp/err"
cmp -s "$tmp/line" "$tmp/agy-golden" || fail "is_agy=1 read CLAUDE_CONFIG_DIR/settings.json: $(cat -v "$tmp/line")"
[ ! -s "$tmp/err" ] || fail "is_agy=1 emitted Claude jd_warn stderr: $(cat "$tmp/err")"

printf '%s' "$agy_input" | "${base[@]}" ANTIGRAVITY_AGENT=1 ANTIGRAVITY_APP_DATA_DIR="$agy_app" "$render" > "$tmp/line" 2>"$tmp/err"
cmp -s "$tmp/line" "$tmp/agy-golden" || fail "is_agy=1 read HOME/.claude/settings.json: $(cat -v "$tmp/line")"
[ ! -s "$tmp/err" ] || fail "is_agy=1 emitted stderr: $(cat "$tmp/err")"

# Also verify env-triggered is_agy=1 (no agent_state/vcs/quota in JSON) does not leak effortLevel or switches from ~/.claude/settings.json.
min_no_effort='{"model":{"display_name":"Gemini 2.5 Flash"}}'
min_plain=$(printf '%s' "$min_no_effort" | "${base[@]}" ANTIGRAVITY_AGENT=1 ANTIGRAVITY_APP_DATA_DIR="$agy_app" "$render" | sed 's/\x1b\[[0-9;]*m//g')
[ "$min_plain" = "Gemini 2.5 Flash" ] || fail "env is_agy=1 leaked from ~/.claude/settings.json: got '$min_plain'"

# Toggle each individual statusline_<seg> key to false in $JD_DATA/settings.json via junkd-cfg (while ~/.claude still has all false!).
for i in 0 1 2 3 4 5; do
    rm -f "$agy_jd/settings.json"
    "${base[@]}" JD_DATA="$agy_jd" "$jcfg" set "statusline_${segs[$i]}" false >/dev/null
    printf '%s' "$agy_input" | "${base[@]}" ANTIGRAVITY_AGENT=1 JD_DATA="$agy_jd" "$render" > "$tmp/line"
    [ "$(cat "$tmp/line")" = "$(agy_without "$i")" ] ||
        fail "agy junkd-cfg statusline_${segs[$i]}=false: got $(cat -v "$tmp/line"), want $(agy_without "$i" | cat -v)"
done
# All 6 false in $JD_DATA/settings.json -> empty line.
printf '{"statusline_ctx":false,"statusline_branch":false,"statusline_worktree":false,"statusline_model":false,"statusline_effort":false,"statusline_limits":false}\n' > "$agy_jd/settings.json"
draw_agy > "$tmp/line"
[ "$(cat "$tmp/line")" = "" ] && [ "$(wc -c < "$tmp/line" | tr -d ' ')" = 1 ] || fail "agy all off: got $(cat -v "$tmp/line")"

# Symlinked $JD_DATA/settings.json or symlinked $JD_DATA is safely ignored (all segments default to on).
mv "$agy_jd/settings.json" "$tmp/evil-agy-settings.json"
ln -s "$tmp/evil-agy-settings.json" "$agy_jd/settings.json"
draw_agy > "$tmp/line"
cmp -s "$tmp/line" "$tmp/agy-golden" || fail "agy followed symlinked settings.json: $(cat -v "$tmp/line")"
rm -f "$agy_jd/settings.json"
ln -s "$agy_jd" "$tmp/sym-jd"
printf '{"statusline_ctx":false}\n' > "$agy_jd/settings.json"
printf '%s' "$agy_input" | "${base[@]}" JD_DATA="$tmp/sym-jd" "$render" > "$tmp/line"
cmp -s "$tmp/line" "$tmp/agy-golden" || fail "agy followed symlinked JD_DATA: $(cat -v "$tmp/line")"
rm -f "$tmp/sym-jd" "$agy_jd/settings.json" "$cfg/settings.json"
rm -rf "$home/.claude"

# T4 (AC5): the boomerang is the last segment, with independent factory telemetry.
expect_agy_handoff() {
    local expected="$1" actual
    actual=$(draw_agy ANTIGRAVITY_CONVERSATION_ID=sess-env | sed 's/\x1b\[[0-9;]*m//g')
    [ "$actual" = "$agy_plain${expected:+ │ $expected}" ] ||
        fail "agy handoff expected '$expected': got '$actual'"
}
arm_dir="$agy_jd/handoff/armed"
state_dir="$tmp/wt-golden/.orch/factory"
mkdir -p "$arm_dir" "$state_dir" "$tmp/wt-golden/subdir"
original_agy_input=$agy_input
agy_input=$(jq -c --arg cwd "$tmp/wt-golden/subdir" '.cwd = $cwd | .workspace_paths = [$cwd]' <<<"$agy_input")
expect_agy_handoff ""
printf '{"handoff_autoOn":true}\n' > "$agy_jd/settings.json"
expect_agy_handoff "🪃 300k"
# A percent threshold (50) is of the window the render reports: 200k of a 400k window; with no window reported, of an
# assumed 1M, drawn with a leading ~.
agy_seg() { # <input json>: the last segment, plain
    printf '%s' "$1" | "${base[@]}" ANTIGRAVITY_APP_DATA_DIR="$agy_app" JD_DATA="$agy_jd" ANTIGRAVITY_CONVERSATION_ID=sess-env "$render" |
        sed 's/\x1b\[[0-9;]*m//g; s/.* │ //'
}
printf '{"handoff_autoOn":true,"handoff_threshold":50}\n' > "$agy_jd/settings.json"
seg=$(agy_seg "$(jq -c '.context_window.context_window_size = 400000' <<<"$agy_input")")
[ "$seg" = "🪃 200k" ] || fail "agy percent threshold on a 400k window: got '$seg'"
seg=$(agy_seg "$(jq -c 'del(.context_window)' <<<"$agy_input")")
[ "$seg" = "🪃 ~500k" ] || fail "agy percent threshold with no window: got '$seg'"
printf '{"handoff_autoOn":true}\n' > "$agy_jd/settings.json"
printf '{"armed":false}\n' > "$arm_dir/sess-env.json"
expect_agy_handoff ""
agy_input=$(jq -c '.conversation_id = "sess-payload"' <<<"$agy_input")
printf '{"armed":true}\n' > "$arm_dir/sess-payload.json"
printf '{}\n' > "$agy_jd/settings.json"
expect_agy_handoff "🪃 300k"
printf '{"handoff_segment":false}\n' > "$agy_jd/settings.json"
expect_agy_handoff ""
printf '{"handoff_enabled":false}\n' > "$agy_jd/settings.json"
expect_agy_handoff ""
printf '{}\n' > "$agy_jd/settings.json"
mv "$arm_dir/sess-payload.json" "$tmp/arm-target.json"
ln -s "$tmp/arm-target.json" "$arm_dir/sess-payload.json"
expect_agy_handoff ""

printf '{"phase":"RUNNING"}\n' > "$state_dir/state.json"
expect_agy_handoff "🪃 factory:RUNNING 300k"
printf '{"phase":"WAITING_HUMAN","threshold":250000}\n' > "$state_dir/state.json"
expect_agy_handoff "🪃 factory:WAITING_HUMAN 250k"
mv "$state_dir/state.json" "$tmp/factory-state.json"
ln -s "$tmp/factory-state.json" "$state_dir/state.json"
expect_agy_handoff ""
rm -rf "$agy_jd/handoff" "$tmp/wt-golden/.orch" "$tmp/wt-golden/subdir"
rm -f "$agy_jd/settings.json"
agy_input=$original_agy_input

# T1 (AC1): Multi-turn context occupancy prioritizes current_usage / used_percentage over cumulative total_in + total_out.
agy_cu=$(jq -nc '{
    agent_state: "working",
    model: {display_name: "Gemini 4 Carbon (High)"},
    context_window: {
        context_window_size: 1048576,
        total_input_tokens: 400000,
        total_output_tokens: 61000,
        current_usage: {input_tokens: 120000, cache_read_tokens: 200000, output_tokens: 12000}
    }
}')
agy_cu_plain=$(printf '%s' "$agy_cu" | "${base[@]}" ANTIGRAVITY_APP_DATA_DIR="$agy_app" JD_DATA="$agy_jd" "$render" | sed 's/\x1b\[[0-9;]*m//g')
[ "$agy_cu_plain" = "ctx 716k free / 332k used (32%) │ Gemini 4 Carbon (High)" ] ||
    fail "agy multi-turn current_usage: got '$agy_cu_plain'"

agy_pct_only=$(jq -nc '{
    agent_state: "working",
    model: {display_name: "Gemini 4 Carbon (High)"},
    context_window: {
        context_window_size: 1048576,
        total_input_tokens: 400000,
        total_output_tokens: 61000,
        used_percentage: 32
    }
}')
agy_pct_plain=$(printf '%s' "$agy_pct_only" | "${base[@]}" ANTIGRAVITY_APP_DATA_DIR="$agy_app" JD_DATA="$agy_jd" "$render" | sed 's/\x1b\[[0-9;]*m//g')
[ "$agy_pct_plain" = "ctx 713k free / 335k used (32%) │ Gemini 4 Carbon (High)" ] ||
    fail "agy multi-turn used_percentage: got '$agy_pct_plain'"

agy_tok_fallback=$(jq -nc '{
    agent_state: "working",
    model: {display_name: "Gemini 4 Carbon (High)"},
    context_window: {
        context_window_size: 1048576,
        total_input_tokens: 100000,
        total_output_tokens: 15000
    }
}')
agy_tok_plain=$(printf '%s' "$agy_tok_fallback" | "${base[@]}" ANTIGRAVITY_APP_DATA_DIR="$agy_app" JD_DATA="$agy_jd" "$render" | sed 's/\x1b\[[0-9;]*m//g')
[ "$agy_tok_plain" = "ctx 933k free / 115k used (11%) │ Gemini 4 Carbon (High)" ] ||
    fail "agy total_in+total_out fallback: got '$agy_tok_plain'"

# T1 (AC2): Multi-family .quotas/.quota buckets match active model family (and ignore Go zero-value used_percentage: 0 when remaining_fraction < 1).
agy_multi_q=$(jq -nc '{
    model: {id: "gemini-4-carbon-high", display_name: "Gemini 4 Carbon (High)"},
    quotas: {
        "claude-sonnet-4-5-5h": {remaining_fraction: 1.0, used_percentage: 0},
        "claude-sonnet-4-5-weekly": {remaining_fraction: 1.0, used_percentage: 0},
        "gemini-4-carbon-5h": {remaining_fraction: 0.9931, used_percentage: 0},
        "gemini-4-carbon-weekly": {remaining_fraction: 0.8212, used_percentage: 0}
    }
}')
agy_multi_plain=$(printf '%s' "$agy_multi_q" | "${base[@]}" ANTIGRAVITY_APP_DATA_DIR="$agy_app" JD_DATA="$agy_jd" "$render" | sed 's/\x1b\[[0-9;]*m//g')
[ "$agy_multi_plain" = "Gemini 4 Carbon (High) │ 5h:1% week:18%" ] ||
    fail "agy multi-family quotas: got '$agy_multi_plain'"

agy_orch_q=$(jq -nc '{
    model: {display_name: "Orchestrator (Neon)"},
    quota: {
        "claude-opus-4-6-5h": {remaining_fraction: 1.0, used_percentage: 0},
        "claude-opus-4-6-weekly": {remaining_fraction: 1.0, used_percentage: 0},
        "gemini-4-argon-5h": {remaining_fraction: 1.0, used_percentage: 0},
        "gemini-4-pro-5h": {remaining_fraction: 0.9931, used_percentage: 0},
        "gemini-4-pro-weekly": {remaining_fraction: 0.8212, used_percentage: 0}
    }
}')
agy_orch_plain=$(printf '%s' "$agy_orch_q" | "${base[@]}" ANTIGRAVITY_APP_DATA_DIR="$agy_app" JD_DATA="$agy_jd" "$render" | sed 's/\x1b\[[0-9;]*m//g')
[ "$agy_orch_plain" = "Orchestrator (Neon) │ 5h:1% week:18%" ] ||
    fail "agy Orchestrator (Neon) quota family match: got '$agy_orch_plain'"

agy_helium_q=$(jq -nc '{
    model: {id: "gemini-helium-high", display_name: "Gemini Helium (High)"},
    quotas: {
        "claude-opus-4-6-5h": {remaining_fraction: 0.10, used_percentage: 0},
        "claude-opus-4-6-weekly": {remaining_fraction: 0.20, used_percentage: 0},
        "helium-5h": {remaining_fraction: 0.85, used_percentage: 0},
        "helium-weekly": {remaining_fraction: 0.60, used_percentage: 0}
    }
}')
agy_helium_plain=$(printf '%s' "$agy_helium_q" | "${base[@]}" ANTIGRAVITY_APP_DATA_DIR="$agy_app" JD_DATA="$agy_jd" "$render" | sed 's/\x1b\[[0-9;]*m//g')
[ "$agy_helium_plain" = "Gemini Helium (High) │ 5h:15% week:40%" ] ||
    fail "agy Gemini Helium (High) quota family match: got '$agy_helium_plain'"

agy_hydrogen_q=$(jq -nc '{
    model: {id: "gemini-hydrogen-medium", display_name: "Gemini Hydrogen (Medium)"},
    quotas: {
        "claude-sonnet-4-5-5h": {remaining_fraction: 0.25, used_percentage: 0},
        "claude-sonnet-4-5-weekly": {remaining_fraction: 0.30, used_percentage: 0},
        "hydrogen-5h": {remaining_fraction: 0.92, used_percentage: 0},
        "hydrogen-weekly": {remaining_fraction: 0.74, used_percentage: 0}
    }
}')
agy_hydrogen_plain=$(printf '%s' "$agy_hydrogen_q" | "${base[@]}" ANTIGRAVITY_APP_DATA_DIR="$agy_app" JD_DATA="$agy_jd" "$render" | sed 's/\x1b\[[0-9;]*m//g')
[ "$agy_hydrogen_plain" = "Gemini Hydrogen (Medium) │ 5h:8% week:26%" ] ||
    fail "agy Gemini Hydrogen (Medium) quota family match: got '$agy_hydrogen_plain'"

# ---------------------------------------------------------------- statusline-setup on Antigravity CLI
agy_dest="$agy_jd/statusline.sh"
agy_settings="$agy_app/settings.json"
st_agy() {
    set +e
    out=$("${base[@]}" ANTIGRAVITY_AGENT=1 ANTIGRAVITY_APP_DATA_DIR="$agy_app" "$setup" "$@" 2>"$tmp/err")
    rc=$?
    set -e
    err=$(cat "$tmp/err")
}
reset_agy() { rm -rf "$agy_app"; mkdir -p "$agy_app"; }
agy_cmd_is() {
    [ "$(jq -r '.statusLine.command' "$agy_settings")" = "$1" ] &&
        [ "$(jq -r '.statusLine.type' "$agy_settings")" = command ] &&
        [ "$(jq -r '.statusLine.stack_with_default' "$agy_settings")" = "$2" ]
}

# Fresh: status is off, on installs copy + writes stack_with_default: true without creating .bak of nothing.
reset_agy
st_agy status
[ "$rc" = 0 ] && [ "$out" = off ] || fail "agy status fresh: rc $rc $out"
st_agy on
[ "$rc" = 0 ] && agy_cmd_is "$agy_dest" true || fail "agy on fresh: rc $rc $out $err $(cat "$agy_settings" 2>/dev/null)"
[ -x "$agy_dest" ] && cmp -s "$agy_dest" "$real_render" || fail "agy on: copy is not executable statusline.sh"
[ "$(stat -c %a "$agy_dest" 2>/dev/null || stat -f %Lp "$agy_dest")" = 755 ] || fail "agy on: copy is not 0755"
[ ! -e "$agy_settings.bak" ] || fail "agy on fresh created backup of nonexistent file"
st_agy status
[ "$rc" = 0 ] && [ "$out" = "on (stack_with_default=true)" ] || fail "agy status after on: rc $rc '$out'"
# Installed copy renders agy payload identically.
printf '%s' "$agy_input" | "${base[@]}" ANTIGRAVITY_APP_DATA_DIR="$agy_app" "$agy_dest" | cmp -s - "$tmp/agy-golden" ||
    fail "agy installed copy did not render agy golden"
# Idempotent on: does not rewrite settings.json or create .bak, refreshes stale copy.
before=$(cat "$agy_settings")
printf 'stale\n' > "$agy_dest"
st_agy on
[ "$rc" = 0 ] && [ "$(cat "$agy_settings")" = "$before" ] && [ ! -e "$agy_settings.bak" ] || fail "agy idempotent on rewrote settings.json"
cmp -s "$agy_dest" "$real_render" || fail "agy on did not refresh stale copy"
no_temps "$agy_app"

# Custom stack_with_default: false is preserved on `on` and reported by `status`.
jq '.statusLine.stack_with_default = false' "$agy_settings" > "$tmp/swd-false" && mv "$tmp/swd-false" "$agy_settings"
st_agy status
[ "$rc" = 0 ] && [ "$out" = "on (stack_with_default=false)" ] || fail "agy status with stack_with_default=false: '$out'"
before=$(cat "$agy_settings")
st_agy on
[ "$rc" = 0 ] && agy_cmd_is "$agy_dest" false && [ "$(cat "$agy_settings")" = "$before" ] && [ ! -e "$agy_settings.bak" ] ||
    fail "agy on clobbered stack_with_default=false: $(cat "$agy_settings")"
# If stack_with_default was absent on our statusLine, `on` fills in true and backs up the prior file.
jq 'del(.statusLine.stack_with_default)' "$agy_settings" > "$tmp/no-swd" && mv "$tmp/no-swd" "$agy_settings"
cp "$agy_settings" "$tmp/orig"
st_agy on
[ "$rc" = 0 ] && agy_cmd_is "$agy_dest" true && cmp -s "$agy_settings.bak" "$tmp/orig" || fail "agy on did not fill missing stack_with_default"

# Existing settings.json with unrelated keys: backup created on `on` and `off`, unrelated keys preserved.
reset_agy
printf '{\n  "theme": "solarized",\n  "mcpServers": {"local": {"command": "node"}}\n}\n' > "$agy_settings"
cp "$agy_settings" "$tmp/orig"
st_agy on
[ "$rc" = 0 ] && agy_cmd_is "$agy_dest" true &&
    [ "$(jq -r .theme "$agy_settings")" = solarized ] &&
    [ "$(jq -c .mcpServers "$agy_settings")" = '{"local":{"command":"node"}}' ] ||
    fail "agy on with unrelated keys: rc $rc $(cat "$agy_settings")"
cmp -s "$agy_settings.bak" "$tmp/orig" || fail "agy on backup mismatch"
cp "$agy_settings" "$tmp/before-off"
st_agy off
[ "$rc" = 0 ] && [ "$out" = "statusline: off" ] || fail "agy off: rc $rc $out $err"
jq -e 'has("statusLine") | not' "$agy_settings" >/dev/null &&
    [ "$(jq -r .theme "$agy_settings")" = solarized ] &&
    [ "$(jq -c .mcpServers "$agy_settings")" = '{"local":{"command":"node"}}' ] ||
    fail "agy off did not preserve unrelated keys: $(cat "$agy_settings")"
[ ! -e "$agy_dest" ] || fail "agy off left installed script"
cmp -s "$agy_settings.bak" "$tmp/before-off" || fail "agy off backup mismatch"
st_agy status
[ "$rc" = 0 ] && [ "$out" = off ] || fail "agy status after off: $out"
# Second off writes nothing.
rm -f "$agy_settings.bak"
cp "$agy_settings" "$tmp/before-off"
st_agy off
[ "$rc" = 0 ] && cmp -s "$agy_settings" "$tmp/before-off" && [ ! -e "$agy_settings.bak" ] || fail "agy second off rewrote settings.json"

# Foreign statusLine on agy: `on` refuses without --force, `status` and `off` respect it, `on --force` replaces it.
reset_agy
printf '{"statusLine":{"type":"command","command":"/custom/agy-bar.sh","stack_with_default":false},"keep":42}\n' > "$agy_settings"
cp "$agy_settings" "$tmp/orig"
st_agy on
[ "$rc" = 1 ] && [ "$(wc -l <<<"$out" | tr -d ' ')" = 1 ] && rg -qF '/custom/agy-bar.sh' <<<"$out" && rg -qF 'of your own' <<<"$out" ||
    fail "agy on over foreign statusLine: rc $rc '$out'"
cmp -s "$agy_settings" "$tmp/orig" && [ ! -e "$agy_settings.bak" ] && [ ! -e "$agy_dest" ] ||
    fail "agy on over foreign statusLine touched files"
st_agy status
[ "$rc" = 0 ] && [ "$out" = "off (/custom/agy-bar.sh)" ] || fail "agy status with foreign statusLine: '$out'"
st_agy off
[ "$rc" = 0 ] && rg -qF 'of your own' <<<"$out" && cmp -s "$agy_settings" "$tmp/orig" && [ ! -e "$agy_settings.bak" ] ||
    fail "agy off over foreign statusLine: rc $rc '$out'"
st_agy on --force
[ "$rc" = 0 ] && agy_cmd_is "$agy_dest" false && [ "$(jq -r .keep "$agy_settings")" = 42 ] && cmp -s "$agy_settings.bak" "$tmp/orig" ||
    fail "agy on --force: rc $rc $(cat "$agy_settings")"

# Activation via --agy and JUNK_DRAWER_RUNTIME=agy, plus default $HOME/.gemini/antigravity-cli path.
reset_agy
out=$("${base[@]}" ANTIGRAVITY_APP_DATA_DIR="$agy_app" "$setup" --agy on)
[ "$(jq -r .statusLine.command "$agy_settings")" = "$agy_dest" ] || fail "--agy flag did not target agy"
out=$("${base[@]}" JUNK_DRAWER_RUNTIME=agy ANTIGRAVITY_APP_DATA_DIR="$agy_app" "$setup" status)
[ "$out" = "on (stack_with_default=true)" ] || fail "JUNK_DRAWER_RUNTIME=agy status: '$out'"
"${base[@]}" ANTIGRAVITY_AGENT=1 "$setup" on >/dev/null
[ "$(jq -r .statusLine.command "$home/.gemini/antigravity-cli/settings.json")" = "$home/.gemini/antigravity-cli/junk-drawer/statusline.sh" ] ||
    fail "default agy app dir was not \$HOME/.gemini/antigravity-cli"
rm -rf "$home/.gemini"

# Symlinked agy settings.json is refused.
reset_agy
printf '{"theme":"dark"}\n' > "$tmp/real-agy-settings.json"
ln -s "$tmp/real-agy-settings.json" "$agy_settings"
st_agy on
[ "$rc" = 1 ] && rg -qF 'symlink' <<<"$err" && [ "$(jq -c . "$tmp/real-agy-settings.json")" = '{"theme":"dark"}' ] ||
    fail "agy did not refuse symlinked settings.json: rc $rc err '$err'"

[ -z "$(ls -A "$home")" ] || fail "something was left under HOME: $(ls -A "$home")"
echo "statusline tests passed"
