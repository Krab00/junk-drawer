#!/usr/bin/env bash
# ctx-limit and ctx-tokens shell-side tests over temp dirs, never a real home: bin/ctx-limit (the CLI) and
# bin/ctx-limit-hook (UserPromptSubmit) on every host, with fake transcripts; bin/ctx-tokens on the Claude Code,
# Codex and Kimi Code formats and its host detection through host-lib. The scripts run as the hooks and skills reach
# them: plugins/junkd/bin/<x> -> skills/junkd/bin/<x> -> skills/<skill>/bin/<x>, or the skill's own bin/.
# Run: bash tests/ctx.sh. Every check is an explicit `if`/`[ ]` so `set -e` catches it.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
plugin="$root/plugins/junkd"
limit="$plugin/bin/ctx-limit"
hookbin="$plugin/bin/ctx-limit-hook"
skillhook="$plugin/skills/ctx-limit/bin/ctx-limit-hook"
tokens="$plugin/bin/ctx-tokens"
# The physical path, once: a TMPDIR ending in `/` (stock macOS) gives mktemp a `//`, and the paths derived from it
# (the Claude Code project folder name) would differ from the $PWD a `cd` normalises.
tmp=$(cd "$(mktemp -d "${TMPDIR:-/tmp}/T16-ctx-$$.XXXXXX")" && pwd -P)
agy_rpc_pid=
stop_agy_rpc() {
    if [ -n "$agy_rpc_pid" ]; then
        kill "$agy_rpc_pid" 2>/dev/null || true
        wait "$agy_rpc_pid" 2>/dev/null || true
        agy_rpc_pid=
    fi
}
trap 'stop_agy_rpc; rm -rf "$tmp"' EXIT

fail() { echo "ctx tests: $*" >&2; exit 1; }

home="$tmp/home"
ccfg="$tmp/claude"           # CLAUDE_CONFIG_DIR
xhome="$tmp/codex"           # CODEX_HOME
khome="$tmp/kimi"            # KIMI_CODE_HOME
xdg="$tmp/xdg"               # XDG_DATA_HOME
ahome="$tmp/agy"             # ANTIGRAVITY_APP_DATA_DIR
cdir="$ccfg/junkd"
xdir="$xhome/junk-drawer/junkd"
kdir="$khome/junk-drawer/junkd"
odir="$xdg/opencode/junk-drawer/junkd"
adir="$ahome/junk-drawer/junkd"
agy_cid="a1b2c3d4-1111-4111-8111-222222222222"
cfgbin="$plugin/skills/junkd/bin/junkd-cfg"
mkdir -p "$home"

# No host signal at all (see skills/handoff/bin/host-lib); each host adds what it sets. HOME is the temp home, so a
# helper that fell back to $HOME would land in it (checked at the end: it stays empty).
noh=(env -u CLAUDECODE -u CLAUDE_PLUGIN_ROOT -u CLAUDE_CONFIG_DIR -u CODEX_THREAD_ID -u CODEX_HOME -u PLUGIN_ROOT
    -u KIMI_PLUGIN_ROOT -u KIMI_CODE_HOME -u KIMI_SESSION_ID -u OPENCODE -u OPENCODE_PID -u JUNK_DRAWER_RUNTIME
    -u ANTIGRAVITY_AGENT -u ANTIGRAVITY_CONVERSATION_ID -u ANTIGRAVITY_TRAJECTORY_ID -u ANTIGRAVITY_APP_DATA_DIR
    -u ANTIGRAVITY_LS_ADDRESS -u ANTIGRAVITY_CSRF_TOKEN -u ANTIGRAVITY_CLI_ALIAS -u ANTIGRAVITY_SOURCE_METADATA -u PLUGIN_DATA
    -u XDG_DATA_HOME HOME="$home")
# The variables each host exports to a skill's Bash call and to its hooks.
on_claude=(CLAUDECODE=1 CLAUDE_CONFIG_DIR="$ccfg")
on_codex=(CODEX_HOME="$xhome" CODEX_THREAD_ID=thread-1)
codex_root="$xhome/plugins/cache/junk-drawer/junkd/0.5.0"
on_codex_hook=(CODEX_HOME="$xhome" PLUGIN_ROOT="$codex_root" CLAUDE_PLUGIN_ROOT="$codex_root")
on_kimi=(KIMI_CODE_HOME="$khome" KIMI_PLUGIN_ROOT="$tmp/kimi-plugin")
on_opencode=(XDG_DATA_HOME="$xdg" OPENCODE=1)
on_agy=(ANTIGRAVITY_APP_DATA_DIR="$ahome" ANTIGRAVITY_AGENT=1 ANTIGRAVITY_CONVERSATION_ID="$agy_cid")

# ---------------------------------------------------------------- fixtures: 150000 context tokens on every host
CTX=150000
cat > "$tmp/claude.jsonl" <<'JSONL'
{"type":"user","message":{"content":"hi"}}
{"type":"assistant","message":{"usage":{"input_tokens":10,"cache_creation_input_tokens":20,"cache_read_input_tokens":30,"output_tokens":5}}}
{"type":"assistant","message":{"usage":{"input_tokens":50000,"cache_creation_input_tokens":50000,"cache_read_input_tokens":50000,"output_tokens":20}}}
JSONL
cat > "$tmp/codex.jsonl" <<JSONL
{"type":"session_meta","payload":{"id":"thread-1","cwd":"$tmp/proj","thread_source":"user"}}
{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":1200,"output_tokens":3},"model_context_window":258000}}}
{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":150000,"output_tokens":30},"model_context_window":258000}}}
{"type":"event_msg","payload":{"type":"token_count","info":null}}
JSONL
{
    head -n1 "$tmp/codex.jsonl"
    printf '%s\n' '{"type":"assistant","message":{"usage":{"input_tokens":150000}}}'
    tail -n1 "$tmp/codex.jsonl"
} > "$tmp/codex-nousage.jsonl"
{
    cat "$tmp/codex.jsonl"
    printf '%s\n' '{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":0}}}}'
} > "$tmp/codex-zero.jsonl"
cat > "$tmp/kimi.jsonl" <<'JSONL'
{"type":"metadata","protocol_version":"1"}
{"type":"context.append_loop_event","event":{"type":"step.end","usage":{"inputOther":1,"inputCacheRead":2,"inputCacheCreation":3,"output":4}}}
{"type":"context.append_loop_event","event":{"type":"step.end","usage":{"inputOther":50000,"inputCacheRead":90000,"inputCacheCreation":10000,"output":7}}}
JSONL
cat > "$tmp/agy.jsonl" <<JSONL
{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","content":"Active Workspaces:\n- $tmp/proj"}
{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-carbon-medium","input_tokens":12000,"cache_read_tokens":0,"output_tokens":11}
{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-carbon-medium","input_tokens":100000,"cache_read_tokens":50000,"output_tokens":45}
{"step_index":3,"source":"MODEL","type":"GENERIC","status":"DONE","content":"tool output after planner response"}
JSONL
printf '{"type":"assistant"}\n' > "$tmp/nousage.jsonl"
printf '{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"hello"}\n' > "$tmp/agy-nousage.jsonl"

# A hook's stdin: the prompt and the transcript.
input() { jq -cn --arg p "$1" --arg t "$2" '{prompt: $p, transcript_path: $t, session_id: "s1"}'; }
agy_input() { jq -cn --arg p "$1" --arg t "$2" --arg c "${3:-$agy_cid}" '{lastUserInput: $p, transcriptPath: $t, conversationId: $c, hookEventName: "PreInvocation"}'; }
# hook_<host> <prompt> [transcript]: run the hook as that host runs it; sets out (stdout), err (stderr), rc.
run_hook() { # <stdin> <cmd...>
    local in=$1
    shift
    set +e
    out=$(printf '%s' "$in" | "$@" 2>"$tmp/err")
    rc=$?
    set -e
    err=$(cat "$tmp/err")
}
hook_claude() { run_hook "$(input "$1" "${2:-$tmp/claude.jsonl}")" "${noh[@]}" "${on_claude[@]}" CLAUDE_PLUGIN_ROOT="$plugin" "$hookbin"; }
hook_codex() { run_hook "$(input "$1" "${2:-$tmp/codex.jsonl}")" "${noh[@]}" "${on_codex_hook[@]}" bash "$skillhook"; }
hook_kimi() { run_hook "$(input "$1" "${2:-$tmp/kimi.jsonl}")" "${noh[@]}" "${on_kimi[@]}" bash "$skillhook"; }
hook_agy() { run_hook "$(agy_input "$1" "${2:-$tmp/agy.jsonl}")" "${noh[@]}" "${on_agy[@]}" bash "$skillhook"; }
# The CLI as each host's skill runs it.
cli() { # <host> <args...>; sets out, err, rc
    local host=$1
    shift
    local -a vars
    case "$host" in
        claude) vars=("${on_claude[@]}") ;;
        codex) vars=("${on_codex[@]}") ;;
        kimi) vars=("${on_kimi[@]}") ;;
        opencode) vars=("${on_opencode[@]}") ;;
        agy) vars=("${on_agy[@]}") ;;
        none) vars=() ;;
    esac
    set +e
    out=$("${noh[@]}" ${vars[@]+"${vars[@]}"} "$limit" "$@" 2>"$tmp/err")
    rc=$?
    set -e
    err=$(cat "$tmp/err")
}
dir_of() { case "$1" in claude) echo "$cdir" ;; codex) echo "$xdir" ;; kimi) echo "$kdir" ;; opencode) echo "$odir" ;; agy) echo "$adir" ;; esac; }
reset() { rm -rf "$ccfg" "$xhome" "$khome" "$xdg" "$ahome"; }
blocked() { # <host> <what>: the hook refused the prompt as that host refuses one
    case "$1" in
        codex)
            [ "$rc" = 0 ] && jq -e '.continue == false and (.stopReason | test("ctx-limit reached")) and (.systemMessage | length > 0)' <<<"$out" >/dev/null ||
                fail "$2: codex did not answer continue:false (rc $rc, out $out, err $err)"
            ;;
        agy)
            [ "$rc" = 0 ] && [ -z "$err" ] &&
                jq -e '.terminationBehavior == "terminate" and (.injectSteps | length == 1) and (.injectSteps[0].errorMessage.userMessage | test("ctx-limit reached: '"$CTX"' >= ")) and (.injectSteps[0].errorMessage.userMessage | contains("/junkd:handoff")) and (.injectSteps[0].errorMessage.userMessage | contains("/junkd:ctx-limit off"))' <<<"$out" >/dev/null ||
                fail "$2: agy did not answer PreInvocation terminate + errorMessage (rc $rc, out $out, err $err)"
            ;;
        *)
            [ "$rc" = 2 ] && rg -qF "ctx-limit reached: $CTX >= " <<<"$err" && [ -z "$out" ] ||
                fail "$2: $1 did not exit 2 with the reason on stderr (rc $rc, out $out, err $err)"
            ;;
    esac
}
passed() { # <what>: the hook let the prompt through without a word
    [ "$rc" = 0 ] && [ -z "$out" ] && [ -z "$err" ] || fail "$1: expected a silent pass (rc $rc, out $out, err $err)"
}
agy_passed() { # <what>: on agy, a no-op hook emits {} and exits 0
    [ "$rc" = 0 ] && [ -z "$err" ] && jq -e '. == {}' <<<"$out" >/dev/null ||
        fail "$1: expected agy {} pass (rc $rc, out $out, err $err)"
}

# ---------------------------------------------------------------- the links reach the real scripts
for x in ctx-limit ctx-limit-hook; do
    [ -L "$plugin/skills/junkd/bin/$x" ] && [ -x "$plugin/skills/ctx-limit/bin/$x" ] && [ ! -L "$plugin/skills/ctx-limit/bin/$x" ] ||
        fail "skills/junkd/bin/$x is no link to a real skills/ctx-limit/bin/$x"
    [ "$(readlink -f "$plugin/bin/$x")" = "$(readlink -f "$plugin/skills/ctx-limit/bin/$x")" ] || fail "bin/$x does not reach skills/ctx-limit/bin/$x"
done
[ "$(readlink -f "$tokens")" = "$(readlink -f "$plugin/skills/ctx-tokens/bin/ctx-tokens")" ] || fail "bin/ctx-tokens does not reach skills/ctx-tokens"

# ---------------------------------------------------------------- the CLI on every host: its own junkd folder only
for host in claude codex kimi opencode agy; do
    reset
    d=$(dir_of "$host")
    cli "$host" status
    [ "$rc" = 0 ] && [ "$out" = "ctx-limit: OFF — action: block" ] || [ "$host" = opencode ] || fail "$host status: rc $rc, $out $err"
    cli "$host"
    rg -q '^ctx-limit: OFF' <<<"$out" || fail "$host: no argument is not status: $out"
    cli "$host" off
    [ "$rc" = 0 ] || fail "$host off: rc $rc"
    [ ! -e "$d" ] || fail "$host: status and off created $d"

    cli "$host" 250k
    [ "$rc" = 0 ] && [ "$(cat "$d/ctx-limit-threshold")" = 250000 ] || fail "$host 250k: rc $rc, file $(cat "$d/ctx-limit-threshold" 2>&1)"
    rg -qF 'ctx-limit ON @ 250000 tokens' <<<"$out" || fail "$host 250k: $out"
    cli "$host" 1m
    [ "$(cat "$d/ctx-limit-threshold")" = 1000000 ] || fail "$host 1m"
    cli "$host" 2K
    [ "$(cat "$d/ctx-limit-threshold")" = 2000 ] || fail "$host 2K (upper-case suffix)"
    cli "$host" 300000
    [ "$(cat "$d/ctx-limit-threshold")" = 300000 ] || fail "$host 300000"
    for junk in junk 12x k 1.5k -5 '' 3kk; do
        cli "$host" "$junk"
        if [ "$junk" = '' ]; then
            [ "$rc" = 0 ] || fail "$host: an empty argument is status"
            continue
        fi
        [ "$rc" = 1 ] && rg -q '^usage: ctx-limit' <<<"$err" || fail "$host '$junk': rc $rc, err $err"
        [ "$(cat "$d/ctx-limit-threshold")" = 300000 ] || fail "$host '$junk' changed the threshold"
    done
    cli "$host" status
    rg -qF 'ON @ 300000 tokens' <<<"$out" || fail "$host status when on: $out"
    cli "$host" on
    [ "$(cat "$d/ctx-limit-threshold")" = 300000 ] || fail "$host on changed a threshold already set"
    cli "$host" off
    [ ! -e "$d/ctx-limit-threshold" ] && [ "$out" = "ctx-limit OFF." ] || fail "$host off left the threshold"
    cli "$host" on
    want=200000
    if [ "$host" = claude ] || [ "$host" = agy ]; then want=300000; fi
    [ "$(cat "$d/ctx-limit-threshold")" = $want ] || fail "$host on: default is not $want"
    cli "$host" reset
    [ ! -e "$d/ctx-limit-threshold" ] || fail "$host reset left the threshold"

    cli "$host" action warn
    [ "$(cat "$d/ctx-limit-action")" = warn ] || fail "$host action warn"
    cli "$host" action bogus
    [ "$rc" = 1 ] && [ "$(cat "$d/ctx-limit-action")" = warn ] || fail "$host action bogus: rc $rc"
    cli "$host" action
    [ "$rc" = 1 ] || fail "$host action with no mode: rc $rc"
    cli "$host" cmd
    [ "$rc" = 1 ] || fail "$host cmd with no command: rc $rc"
    cli "$host" cmd say hi there
    [ "$(cat "$d/ctx-limit-cmd")" = "say hi there" ] && [ "$(cat "$d/ctx-limit-action")" = cmd ] || fail "$host cmd"
    cli "$host" status
    rg -qF 'action: cmd' <<<"$out" && rg -qF '  cmd: say hi there' <<<"$out" || fail "$host status with cmd: $out"

    # never another host's folder
    for other in claude codex kimi opencode agy; do
        [ "$other" = "$host" ] && continue
        [ ! -e "$(dir_of "$other")" ] || fail "$host wrote into $other's folder $(dir_of "$other")"
    done
done
reset
cli opencode status
rg -qF 'OpenCode runs no hook' <<<"$out" || fail "opencode status does not say the limit is not enforced: $out"

# Claude Code without CLAUDE_CONFIG_DIR: $HOME/.claude/junkd.
"${noh[@]}" CLAUDECODE=1 "$limit" 5k >/dev/null
[ "$(cat "$home/.claude/junkd/ctx-limit-threshold")" = 5000 ] || fail "claude with no CLAUDE_CONFIG_DIR: not under \$HOME/.claude/junkd"
rm -rf "$home/.claude"

# An unknown host: exit 2 with host-lib's reason, nothing written anywhere.
cli none 250k
[ "$rc" = 2 ] && rg -qF 'cannot tell which host' <<<"$err" || fail "unknown host: rc $rc, err $err"
[ -z "$(ls -A "$home")" ] && [ ! -e "$ccfg" ] && [ ! -e "$xhome" ] || fail "unknown host wrote something"
cli none status
[ "$rc" = 2 ] || fail "unknown host status: rc $rc"
set +e
"${noh[@]}" JUNK_DRAWER_RUNTIME=bogus "$limit" status >/dev/null 2>&1
rc=$?
set -e
[ "$rc" = 2 ] || fail "JUNK_DRAWER_RUNTIME=bogus: rc $rc"
"${noh[@]}" JUNK_DRAWER_RUNTIME=codex CODEX_HOME="$xhome" "$limit" 7k >/dev/null
[ "$(cat "$xdir/ctx-limit-threshold")" = 7000 ] || fail "JUNK_DRAWER_RUNTIME=codex does not pick Codex"
reset

# ---------------------------------------------------------------- the hook: off, block, the boundary
for host in claude codex kimi; do
    reset
    hook_$host "continue"
    passed "$host off (no threshold file)"
    cli "$host" 100k
    hook_$host "continue"
    blocked "$host" "$host past the limit"
    cli "$host" 150000 # ctx == threshold: blocked (>=)
    hook_$host "continue"
    blocked "$host" "$host at the limit"
    cli "$host" 150001
    hook_$host "continue"
    passed "$host one under the limit"
    cli "$host" 100k
    # an empty, junk or missing threshold, a transcript without usage or none: fail open
    printf 'abc\n' > "$(dir_of "$host")/ctx-limit-threshold"
    hook_$host "continue"
    passed "$host junk threshold"
    : > "$(dir_of "$host")/ctx-limit-threshold"
    hook_$host "continue"
    passed "$host empty threshold"
    cli "$host" 100k
    hook_$host "continue" "$tmp/nousage.jsonl"
    passed "$host transcript with no usage"
    hook_$host "continue" "$tmp/missing.jsonl"
    passed "$host missing transcript"
    # Codex's message points at the handoff skill, Claude Code's at /junkd:handoff
    cli "$host" action warn
    hook_$host "continue"
    [ "$rc" = 0 ] && rg -qF "ctx-limit: context is $CTX tokens (limit 100000)" <<<"$out" || fail "$host warn: rc $rc, out $out"
    if [ "$host" = claude ]; then
        rg -qF '/junkd:handoff then /clear' <<<"$out" || fail "claude warn does not name /junkd:handoff: $out"
    else
        rg -qF 'invoke the handoff skill' <<<"$out" || fail "$host warn does not name the handoff skill: $out"
    fi
    cli "$host" cmd 'printf "%s %s" "$CTX_TOKENS" "$CTX_LIMIT" > "'"$tmp/cmd-$host"'"'
    hook_$host "continue"
    passed "$host cmd"
    [ "$(cat "$tmp/cmd-$host")" = "$CTX 100000" ] || fail "$host cmd: the command did not run with CTX_TOKENS and CTX_LIMIT ($(cat "$tmp/cmd-$host" 2>&1))"
    cli "$host" action block
done

# Kimi Code passes session_id and no transcript_path: the hook finds the live wire.jsonl itself.
reset
cli kimi 100k
mkdir -p "$khome/sessions/proj1/s1/agents/main"
cp "$tmp/kimi.jsonl" "$khome/sessions/proj1/s1/agents/main/wire.jsonl"
run_hook '{"prompt":"continue","session_id":"s1"}' "${noh[@]}" "${on_kimi[@]}" bash "$skillhook"
blocked kimi "kimi through session_id"
run_hook '{"prompt":"continue","session_id":"s2"}' "${noh[@]}" "${on_kimi[@]}" bash "$skillhook"
passed "kimi with a session id of no wire file"

# Each host reads only its own folder: a Claude Code limit does not block Codex or Kimi Code, and back.
reset
cli claude 100k
hook_codex "continue"
passed "codex with only a Claude Code limit"
hook_kimi "continue"
passed "kimi with only a Claude Code limit"
reset
cli codex 100k
hook_claude "continue"
passed "claude with only a Codex limit"
reset

# An unknown host: the hook exits 0 whatever the files say (here every host's limit is set).
for host in claude codex kimi; do cli "$host" 100k; done
mkdir -p "$home/.claude/junkd" && printf '100000\n' > "$home/.claude/junkd/ctx-limit-threshold"
run_hook "$(input continue "$tmp/claude.jsonl")" "${noh[@]}" bash "$skillhook"
passed "unknown host"
run_hook "$(input continue "$tmp/claude.jsonl")" "${noh[@]}" JUNK_DRAWER_RUNTIME=bogus bash "$skillhook"
passed "JUNK_DRAWER_RUNTIME=bogus"
rm -rf "$home/.claude"

# ---------------------------------------------------------------- escape hatches and their lookalikes
reset
for host in claude codex; do cli "$host" 100k; done
for p in '/junkd:ctx-limit off' '/junkd:ctx-limit' '/junkd:handoff' '/junkd:handon abc' '/junkd:ahandoff off' '/clear' '/compact' '/compact keep the tests' \
    '$ctx-limit off' '$handoff' '/skill:ctx-limit off' '/skill:handoff' '/skill:handon abc' '/ctx-limit off' '/handoff' \
    '/handon abc' '   /junkd:ctx-limit off' 'Use $ctx-limit to turn the guard off' 'Use $handoff now' $'/clear\tnow'; do
    hook_claude "$p"
    passed "claude escape '$p'"
    hook_codex "$p"
    passed "codex escape '$p'"
done
for p in '/ctx-limiter off' '/junkd:ctx-limiter' '$handoffs' '$ctx-limiter off' '/junkd:handoffs' '/junkd:orch' '/clearance review' '/compaction' \
    '/handoff:handoff' '/ahandoff' '/skill:ctx-limiter' '/handonx' 'Explain why $ctx-limit blocked me' 'please /clear' \
    'Use $handoffs' '/junkd:ctx-limit-off'; do
    hook_claude "$p"
    blocked claude "claude lookalike '$p'"
    hook_codex "$p"
    blocked codex "codex lookalike '$p'"
done

hook_codex 'Use [$junkd:handoff](/skills/handoff/SKILL.md) checkpoint'
passed "Codex skill picker escape"
hook_codex '$junkd:handon ah-example'
passed "Codex qualified skill escape"
hook_codex '$junkd:ahandoffx'
blocked codex "Codex qualified skill lookalike"
jq -e '.stopReason | contains("$junkd:ctx-limit off")' <<<"$out" >/dev/null ||
    fail "Codex block does not name qualified escape"

# ---------------------------------------------------------------- ctx-tokens
tok() { # <env/args...>: sets out, err, rc
    set +e
    out=$("${noh[@]}" "$@" 2>"$tmp/err")
    rc=$?
    set -e
    err=$(cat "$tmp/err")
}
# an explicit file: the flag picks the format, without one the content tells
tok "$tokens" --claude "$tmp/claude.jsonl"
[ "$out" = $CTX ] || fail "ctx-tokens --claude: $out"
tok "$tokens" "$tmp/claude.jsonl"
[ "$out" = $CTX ] || fail "ctx-tokens <claude file>: $out $err"
tok "$tokens" -h "$tmp/claude.jsonl"
[ "$out" = "ctx 150k ($CTX) | out 20" ] || fail "ctx-tokens -h claude: $out"
tok "$tokens" --human "$tmp/claude.jsonl"
[ "$out" = "ctx 150k ($CTX) | out 20" ] || fail "ctx-tokens --human claude: $out"
# Claude Code: the window is the live one the hooks module wrote for the transcript's session (<cfg>/junkd/ctx-window/
# <session id>), here a 400k window; none (above) or junk in the file reports no window rather than a guessed one.
mkdir -p "$ccfg/junkd/ctx-window" "$tmp/cc"
cp "$tmp/claude.jsonl" "$tmp/cc/sess-400.jsonl"
printf '400000\n' > "$ccfg/junkd/ctx-window/sess-400"
tok CLAUDE_CONFIG_DIR="$ccfg" "$tokens" --claude -h "$tmp/cc/sess-400.jsonl"
[ "$out" = "ctx 150k ($CTX) | remaining 250k (250000) | window 400000 | out 20" ] || fail "ctx-tokens -h claude 400k window: $out"
tok CLAUDE_CONFIG_DIR="$ccfg" "$tokens" --claude --json "$tmp/cc/sess-400.jsonl"
jq -e --argjson c "$CTX" '.context_tokens == $c and .context_window == 400000 and .remaining_tokens == 250000 and .window_source == "host"' <<<"$out" >/dev/null ||
    fail "ctx-tokens --json claude 400k window: $out"
printf 'junk\n' > "$ccfg/junkd/ctx-window/sess-400"
tok CLAUDE_CONFIG_DIR="$ccfg" "$tokens" --claude --json "$tmp/cc/sess-400.jsonl"
jq -e 'has("context_window") or has("remaining_tokens") | not' <<<"$out" >/dev/null || fail "ctx-tokens claude junk window file: $out"
rm -rf "$ccfg/junkd/ctx-window" "$tmp/cc"
tok "$tokens" --codex "$tmp/codex.jsonl"
[ "$out" = $CTX ] || fail "ctx-tokens --codex: $out"
tok "$tokens" "$tmp/codex.jsonl"
[ "$out" = $CTX ] || fail "ctx-tokens <codex file>: $out"
tok "$tokens" --codex -h "$tmp/codex.jsonl"
[ "$out" = "ctx 150k ($CTX) | remaining 108k (108000) | window 258000 | out 30" ] || fail "ctx-tokens -h codex: $out"
tok "$tokens" --codex "$tmp/codex-nousage.jsonl"
[ "$rc" = 1 ] && [ "$err" = "no supported usage record in transcript" ] || fail "ctx-tokens Codex no usage: rc $rc $out $err"
tok "$tokens" --codex "$tmp/codex-zero.jsonl"
[ "$rc" = 0 ] && [ "$out" = 0 ] || fail "ctx-tokens Codex measured zero: rc $rc $out $err"
reset
cli codex 100k
# The hook accepts numeric thresholds, including a fixture-only threshold of 0,
# making a missing count distinguishable from a measured zero.
printf '0\n' > "$xdir/ctx-limit-threshold"
hook_codex continue "$tmp/codex-nousage.jsonl"
passed "Codex with no usable token_count"
hook_codex continue "$tmp/codex-zero.jsonl"
blocked codex "Codex measured zero at threshold"
jq -e '.stopReason | contains("0 >= 0 tokens")' <<<"$out" >/dev/null ||
    fail "Codex zero measured incorrectly: $out"
tok "$tokens" --kimi "$tmp/kimi.jsonl"
[ "$out" = $CTX ] || fail "ctx-tokens --kimi: $out"
tok "$tokens" "$tmp/kimi.jsonl"
[ "$out" = $CTX ] || fail "ctx-tokens <kimi file>: $out"
tok "$tokens" -h --kimi "$tmp/kimi.jsonl"
[ "$out" = "ctx 150k ($CTX) | out 7" ] || fail "ctx-tokens -h kimi: $out"
# an explicit file wins over the detected host
tok CLAUDECODE=1 CLAUDE_CONFIG_DIR="$ccfg" "$tokens" "$tmp/codex.jsonl"
[ "$out" = $CTX ] || fail "ctx-tokens <codex file> on Claude Code: $out"
tok "$tokens" "$tmp/nousage.jsonl"
[ "$rc" = 1 ] && rg -qF 'no supported usage record' <<<"$err" || fail "ctx-tokens with no usage: rc $rc $err"
tok "$tokens" "$tmp/missing.jsonl"
[ "$rc" = 1 ] && [ "$err" = "no transcript" ] || fail "ctx-tokens with a missing file: rc $rc $err"

# no file: the transcript of the host host-lib detects, for --cwd
proj="$tmp/proj"
mkdir -p "$proj"
reset
tok "${on_claude[@]}" "$tokens" --cwd "$proj"
[ "$rc" = 1 ] && [ "$err" = "no transcript" ] || fail "ctx-tokens on Claude Code with no transcript: rc $rc $err"
# Codex transcripts exist, but the detected host is Claude Code: no guess into Codex
mkdir -p "$xhome/sessions/2026/10/19"
cp "$tmp/codex.jsonl" "$xhome/sessions/2026/10/19/rollout-1.jsonl"
tok "${on_claude[@]}" CODEX_HOME="$xhome" "$tokens" --cwd "$proj"
[ "$rc" = 1 ] || fail "ctx-tokens on Claude Code read another host's transcript: $out"
# the flag overrides the detected host
tok "${on_claude[@]}" CODEX_HOME="$xhome" "$tokens" --codex --cwd "$proj"
[ "$out" = $CTX ] || fail "ctx-tokens --codex on Claude Code: rc $rc $out $err"
mkdir -p "$ccfg/projects/$(printf '%s' "$proj" | sed 's/[^A-Za-z0-9]/-/g')"
cp "$tmp/claude.jsonl" "$ccfg/projects/$(printf '%s' "$proj" | sed 's/[^A-Za-z0-9]/-/g')/sess.jsonl"
tok "${on_claude[@]}" "$tokens" --cwd "$proj"
[ "$out" = $CTX ] || fail "ctx-tokens on Claude Code: rc $rc $out $err"
tok "${on_claude[@]}" "$tokens" --cwd "$proj" -h
[ "$out" = "ctx 150k ($CTX) | out 20" ] || fail "ctx-tokens -h on Claude Code: $out"
(cd "$proj" && "${noh[@]}" "${on_claude[@]}" "$tokens" > "$tmp/pwd.out")
[ "$(cat "$tmp/pwd.out")" = $CTX ] || fail "ctx-tokens with no --cwd does not read the working directory's session"
# Claude Code maps every non-alphanumeric character of the cwd to "-", not only "/": a dotted cwd has its own folder
dot="$tmp/repo.d/.claude/worktrees/a_b"
mkdir -p "$dot" "$ccfg/projects/${dot//[^A-Za-z0-9]/-}"
cp "$tmp/claude.jsonl" "$ccfg/projects/${dot//[^A-Za-z0-9]/-}/sess.jsonl"
tok "${on_claude[@]}" "$tokens" --cwd "$dot"
[ "$out" = $CTX ] || fail "ctx-tokens on Claude Code with a dotted cwd: rc $rc $out $err"
tok "${on_codex[@]}" "$tokens" --cwd "$proj"
[ "$out" = $CTX ] || fail "ctx-tokens on Codex: rc $rc $out $err"
tok "${on_codex[@]}" "$tokens" --cwd "$tmp/elsewhere"
[ "$rc" = 1 ] || fail "ctx-tokens on Codex found a transcript of another cwd: $out"
# A newer user thread shares the active session's cwd.
sed -e 's/thread-1/thread-2/' -e 's/150000/200000/' "$tmp/codex.jsonl" > "$xhome/sessions/2026/10/19/rollout-2.jsonl"
touch -t 202610190001 "$xhome/sessions/2026/10/19/rollout-1.jsonl"
touch -t 202610190002 "$xhome/sessions/2026/10/19/rollout-2.jsonl"
(cd "$proj" && "${noh[@]}" "${on_codex[@]}" "$tokens" --cwd "$proj" > "$tmp/pwd.out")
[ "$(cat "$tmp/pwd.out")" = "$CTX" ] || fail "ctx-tokens Codex chose a newer sibling"
(cd "$proj" && "${noh[@]}" "${on_codex[@]}" "$tokens" > "$tmp/pwd.out")
[ "$(cat "$tmp/pwd.out")" = "$CTX" ] || fail "ctx-tokens Codex default lookup chose a newer sibling"
(
    cd "$proj"
    mkdir -p "$proj/sub" "$proj/sibling"
    git init -q "$proj"
    ln -s "$proj" "$tmp/proj-link"
    tok "${on_codex[@]}" "$tokens" --cwd .
    [ "$out" = "$CTX" ] || fail "Codex relative cwd did not keep active thread: $out $err"
    tok "${on_codex[@]}" "$tokens" --cwd "$tmp/proj-link/"
    [ "$out" = "$CTX" ] || fail "Codex symlink cwd did not keep active thread: $out $err"
    tok "${on_codex[@]}" "$tokens" --cwd ./sub
    [ "$out" = "$CTX" ] || fail "Codex subdirectory lookup did not keep active thread: $out $err"
    tok "${on_codex[@]}" CODEX_THREAD_ID=missing "$tokens" --cwd ./sub
    [ "$rc" = 1 ] && [ "$err" = "no transcript" ] || fail "Codex missing thread from subdirectory: $out $err"
    (
        cd "$proj/sub"
        tok "${on_codex[@]}" "$tokens" --cwd ../sibling
        [ "$out" = "$CTX" ] || fail "Codex sibling cwd did not keep active thread: $out $err"
        tok "${on_codex[@]}" CODEX_THREAD_ID=missing "$tokens" --cwd "$proj"
        [ "$rc" = 1 ] && [ "$err" = "no transcript" ] || fail "Codex missing thread from subdirectory to root: $out $err"
    )
    tok "${on_codex[@]}" CODEX_THREAD_ID=missing "$tokens" --cwd "$proj"
    [ "$rc" = 1 ] && [ "$err" = "no transcript" ] || fail "ctx-tokens Codex missing thread: rc $rc $out $err"
    tok "${on_codex[@]}" "$tokens" --transcript "$xhome/sessions/2026/10/19/rollout-2.jsonl"
    [ "$out" = 200000 ] || fail "ctx-tokens Codex explicit transcript did not win: $out"
)
tok CODEX_HOME="$xhome" "$tokens" --codex --cwd "$proj"
[ "$out" = 200000 ] || fail "ctx-tokens Codex cwd fallback did not choose newer parent: $out"
other="$tmp/other"
mkdir -p "$other"
sed -e "s|$proj|$other|" -e 's/thread-1/thread-3/' -e 's/150000/300000/' "$tmp/codex.jsonl" > "$xhome/sessions/2026/10/19/rollout-3.jsonl"
(
    cd "$proj"
    tok "${on_codex[@]}" "$tokens" --cwd "$other"
    [ "$out" = 300000 ] || fail "ctx-tokens Codex explicit other project: $out $err"
    nested="$proj/nested"
    git init -q "$nested"
    sed -e "s|$proj|$nested|" -e 's/thread-1/thread-4/' -e 's/150000/400000/' "$tmp/codex.jsonl" > "$xhome/sessions/2026/10/19/rollout-4.jsonl"
    tok "${on_codex[@]}" "$tokens" --cwd "$nested"
    [ "$out" = 400000 ] || fail "Codex explicit nested project: $out $err"
    rm "$xhome/sessions/2026/10/19/rollout-4.jsonl"
)
rm "$xhome/sessions/2026/10/19/rollout-2.jsonl" "$xhome/sessions/2026/10/19/rollout-3.jsonl"
mkdir -p "$khome/sessions/p/session_1/agents/main"
jq -cn --arg d "$proj" '{workDir: $d}' > "$khome/sessions/p/session_1/state.json"
cp "$tmp/kimi.jsonl" "$khome/sessions/p/session_1/agents/main/wire.jsonl"
tok "${on_kimi[@]}" "$tokens" --cwd "$proj"
[ "$out" = $CTX ] || fail "ctx-tokens on Kimi Code: rc $rc $out $err"
tok "${on_kimi[@]}" "$tokens" --cwd "$tmp/elsewhere"
[ "$rc" = 1 ] || fail "ctx-tokens on Kimi Code found a transcript of another cwd: $out"
# no host signal: the old guess, the Claude Code folder under $HOME first, then Codex, then Kimi Code
tok CODEX_HOME="$xhome" "$tokens" --cwd "$proj" -h
rg -qF 'remaining 108k' <<<"$out" || fail "ctx-tokens with no host signal does not fall back to Codex: rc $rc $out $err"

# ---------------------------------------------------------------- Antigravity CLI (agy): ctx-limit-hook, settings.json sync, ctx-tokens & opencode fix
reset
hook_agy "continue"
agy_passed "agy off (no threshold file)"
cli agy 100k
hook_agy "continue"
blocked agy "agy past the limit"
cli agy 150000
hook_agy "continue"
blocked agy "agy at the limit"
cli agy 150001
hook_agy "continue"
agy_passed "agy one under the limit"
cli agy 100k
hook_agy "continue" "$tmp/agy-nousage.jsonl"
agy_passed "agy transcript with no usage"
hook_agy "continue" "$tmp/missing.jsonl"
agy_passed "agy missing transcript"

# Fallback to brain/<conversationId>/.system_generated/logs/transcript.jsonl when transcriptPath is omitted
mkdir -p "$ahome/brain/$agy_cid/.system_generated/logs"
cp "$tmp/agy.jsonl" "$ahome/brain/$agy_cid/.system_generated/logs/transcript.jsonl"
run_hook "$(jq -cn --arg c "$agy_cid" '{lastUserInput: "continue", conversationId: $c, hookEventName: "PreInvocation"}')" \
    "${noh[@]}" "${on_agy[@]}" bash "$skillhook"
blocked agy "agy fallback via conversationId"

# Warn and cmd actions on agy output valid PreInvocation injectSteps JSON
cli agy action warn
hook_agy "continue"
[ "$rc" = 0 ] && [ -z "$err" ] &&
    jq -e '(.injectSteps | length == 1) and (.injectSteps[0].systemMessage.systemMessage | test("ctx-limit: context is '"$CTX"' tokens \\(limit 100000\\)")) and (.injectSteps[0].systemMessage.systemMessage | contains("/junkd:handoff"))' <<<"$out" >/dev/null ||
    fail "agy warn: rc $rc, out $out, err $err"

cli agy cmd 'printf "%s %s" "$CTX_TOKENS" "$CTX_LIMIT" > "'"$tmp/cmd-agy"'"'
hook_agy "continue"
[ "$rc" = 0 ] && [ -z "$err" ] &&
    jq -e '(.injectSteps | length == 1) and (.injectSteps[0].systemMessage.systemMessage | test("ctx-limit: context is '"$CTX"' tokens"))' <<<"$out" >/dev/null ||
    fail "agy cmd hook output: rc $rc, out $out, err $err"
[ "$(cat "$tmp/cmd-agy")" = "$CTX 100000" ] || fail "agy cmd did not receive CTX_TOKENS and CTX_LIMIT"
cli agy action block

# Subagents above the limit pass before the selected action can run.
agy_over_limit=$(agy_input continue "$tmp/agy.jsonl")
rm -f "$tmp/cmd-agy"
cli agy action cmd
run_hook "$(jq -c '.parentConversationId = "root-session"' <<<"$agy_over_limit")" \
    "${noh[@]}" "${on_agy[@]}" bash "$skillhook"
agy_passed "agy subagent from stdin parent"
[ ! -e "$tmp/cmd-agy" ] || fail "agy subagent ran ctx_cmd"

cli agy action warn
run_hook "$(jq -c '.isSubagent = true' <<<"$agy_over_limit")" "${noh[@]}" "${on_agy[@]}" bash "$skillhook"
agy_passed "agy subagent from stdin flag"

cli agy action block
agy_orch="$ahome/junk-drawer/orch"
agy_cache="$agy_orch/_conv_cache"
agy_record="$agy_orch/_agents/root-session/$agy_cid.json"
mkdir -p "$agy_cache" "${agy_record%/*}"
printf '{"parentConversationId":"root-session"}\n' > "$agy_cache/$agy_cid.json"
run_hook "$(jq -c 'del(.conversationId)' <<<"$agy_over_limit")" "${noh[@]}" "${on_agy[@]}" bash "$skillhook"
agy_passed "agy subagent from cache using environment conversation id"

printf '{}\n' > "$agy_record"
printf '{"parentConversationId":""}\n' > "$agy_cache/$agy_cid.json"
hook_agy continue
blocked agy "agy known root despite stale agent record"
rm "$agy_cache/$agy_cid.json"
hook_agy continue
agy_passed "agy subagent from agent record"
rm "$agy_record"

printf '{"parentConversationId":"root-session"}\n' > "$tmp/misleading-cache.json"
ln -s "$tmp/misleading-cache.json" "$agy_cache/$agy_cid.json"
hook_agy continue
blocked agy "agy root with symlinked cache entry"
rm "$agy_cache/$agy_cid.json"

# Serve GetConversation on an ephemeral loopback port and validate the request.
python3 - "$tmp/agy-rpc.port" "$agy_cid" <<'PYTHON' &
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import sys

port_file, subagent_id = sys.argv[1:]

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        cid = body.get("conversationId")
        if (self.path != "/product.v1.ConversationService/GetConversation"
                or self.headers.get("Content-Type") != "application/json"
                or self.headers.get("Connect-Protocol-Version") != "1"
                or self.headers.get("x-antigravity-csrf-token") != "test-csrf"
                or cid not in (subagent_id, "rpc-root")):
            self.send_error(400)
            return
        parent = "root-session" if cid == subagent_id else ""
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"conversation": {"metadata": {"parentConversationId": parent}}}).encode())

with HTTPServer(("127.0.0.1", 0), Handler) as server:
    Path(port_file).write_text(f"{server.server_port}\n")
    server.serve_forever()
PYTHON
agy_rpc_pid=$!
for _ in {1..100}; do
    [ -s "$tmp/agy-rpc.port" ] && break
    sleep 0.02
done
read -r agy_rpc_port < "$tmp/agy-rpc.port" || fail "agy mock GetConversation server did not start"
agy_rpc="127.0.0.1:$agy_rpc_port"

run_hook "$agy_over_limit" "${noh[@]}" "${on_agy[@]}" ANTIGRAVITY_LS_ADDRESS="$agy_rpc/" ANTIGRAVITY_CSRF_TOKEN=test-csrf bash "$skillhook"
agy_passed "agy subagent from GetConversation"
jq -e --arg c "$agy_cid" '.conversationId == $c and .parentConversationId == "root-session"' "$agy_cache/$agy_cid.json" >/dev/null ||
    fail "agy GetConversation did not cache the subagent"

agy_root_input=$(agy_input continue "$tmp/agy.jsonl" rpc-root)
run_hook "$agy_root_input" "${noh[@]}" "${on_agy[@]}" ANTIGRAVITY_LS_ADDRESS="http://$agy_rpc" ANTIGRAVITY_CSRF_TOKEN=test-csrf bash "$skillhook"
blocked agy "agy root from GetConversation"
jq -e '.conversationId == "rpc-root" and .parentConversationId == ""' "$agy_cache/rpc-root.json" >/dev/null ||
    fail "agy GetConversation did not cache the root"

stop_agy_rpc
hook_agy continue
agy_passed "agy subagent cached by GetConversation works offline"
rm "$agy_cache/$agy_cid.json" "$agy_cache/rpc-root.json"
run_hook "$agy_root_input" "${noh[@]}" "${on_agy[@]}" ANTIGRAVITY_LS_ADDRESS="$agy_rpc" bash "$skillhook"
blocked agy "agy root with unreachable GetConversation"

# Escape hatches on agy (both /junkd:* and bare forms, plus /ahandoff, /compact, /clear) vs lookalikes
for p in '/junkd:ctx-limit' '/junkd:ctx-limit off' '/junkd:handoff' '/junkd:handoff save' '/junkd:handon abc' \
    '/junkd:ahandoff' '/junkd:ahandoff status' '/ctx-limit' '/ctx-limit off' '/handoff' '/handoff save' \
    '/handon abc' '/ahandoff' '/ahandoff status' '/compact' '/compact keep tests' '/clear' \
    '   /junkd:ahandoff pause' $'\t/junkd:ctx-limit status'; do
    hook_agy "$p"
    agy_passed "agy escape '$p'"
done
for p in '/junkd:ctx-limiter' '/junkd:handoffs' '/junkd:handonx' '/junkd:ahandoffx' '/junkd:orch' \
    '/ctx-limiter' '/handoffs' '/handonx' '/ahandoffx' '/compaction' 'please /junkd:handoff' 'explain /junkd:ahandoff'; do
    hook_agy "$p"
    blocked agy "agy lookalike '$p'"
done

# settings.json (junkd-cfg) bidirectional sync with ctx-limit and ctx-limit-hook on agy
reset
agy_cfg() { "${noh[@]}" "${on_agy[@]}" "$cfgbin" "$@"; }
agy_cfg set ctx_enabled=true >/dev/null
cli agy status
rg -qF 'ON @ 300000 tokens — action: block' <<<"$out" || fail "agy status from junkd-cfg default 300k: $out"
agy_cfg set ctx_threshold=120k ctx_action=warn >/dev/null
cli agy status
rg -qF 'ON @ 120000 tokens — action: warn' <<<"$out" || fail "agy status from junkd-cfg 120k warn: $out"
hook_agy "continue"
jq -e '.injectSteps[0].systemMessage.systemMessage | test("limit 120000")' <<<"$out" >/dev/null ||
    fail "agy hook did not honor junkd-cfg 120k warn: $out"
cli agy 140k
[ "$(agy_cfg get ctx_threshold)" = "140000" ] && [ "$(agy_cfg get ctx_enabled)" = "true" ] ||
    fail "ctx-limit 140k did not sync settings.json"
cli agy action block
[ "$(agy_cfg get ctx_action)" = "block" ] || fail "ctx-limit action block did not sync settings.json"
hook_agy "continue"
blocked agy "agy after synced 140k block"
cli agy off
[ "$(agy_cfg get ctx_enabled)" = "false" ] || fail "ctx-limit off did not sync ctx_enabled=false"
hook_agy "continue"
agy_passed "agy after synced off"
cli agy on
[ "$(agy_cfg get ctx_enabled)" = "true" ] && [ "$(agy_cfg get ctx_threshold)" = "140000" ] ||
    fail "ctx-limit on did not re-enable with stored 140000 threshold"

# ctx-tokens on agy: explicit file, auto-detect, --agy, --json, --raw, --transcript, conversationId, and --cwd scan
reset
tok "$tokens" --agy "$tmp/agy.jsonl"
[ "$out" = $CTX ] || fail "ctx-tokens --agy <file>: $out $err"
tok "$tokens" "$tmp/agy.jsonl"
[ "$out" = $CTX ] || fail "ctx-tokens <agy file> auto-detect: $out $err"
tok "$tokens" --agy -h "$tmp/agy.jsonl"
# Antigravity CLI reports no window: the 1M fallback is said to be assumed.
[ "$out" = "ctx 150k ($CTX) | remaining 850k (850000) | window 1000000 (assumed) | out 45" ] || fail "ctx-tokens --agy -h: $out"
tok "$tokens" --agy --raw "$tmp/agy.jsonl"
[ "$out" = $CTX ] || fail "ctx-tokens --agy --raw: $out"
tok "$tokens" --agy --json --transcript "$tmp/agy.jsonl"
jq -e --argjson c "$CTX" '.context_tokens == $c and .input_tokens == $c and .output_tokens == 45 and .context_window == 1000000 and .remaining_tokens == 850000 and .window_source == "assumed"' <<<"$out" >/dev/null ||
    fail "ctx-tokens --agy --json: $out"
tok "$tokens" "$tmp/agy-nousage.jsonl"
[ "$rc" = 1 ] && rg -qF 'no supported usage record' <<<"$err" || fail "ctx-tokens agy no usage: rc $rc $err"

# JD_HOST=agy via ANTIGRAVITY_CONVERSATION_ID
mkdir -p "$ahome/brain/$agy_cid/.system_generated/logs"
cp "$tmp/agy.jsonl" "$ahome/brain/$agy_cid/.system_generated/logs/transcript.jsonl"
tok "${on_agy[@]}" "$tokens"
[ "$out" = $CTX ] || fail "ctx-tokens on agy via ANTIGRAVITY_CONVERSATION_ID: rc $rc $out $err"
# The window agy's status line recorded for the conversation (<junkd data>/ctx-window/<id>): 400k, not the assumed 1M.
mkdir -p "$ahome/junk-drawer/ctx-window"
printf '400000\n' > "$ahome/junk-drawer/ctx-window/$agy_cid"
tok "${on_agy[@]}" "$tokens" -h
[ "$out" = "ctx 150k ($CTX) | remaining 250k (250000) | window 400000 | out 45" ] || fail "ctx-tokens -h on agy, recorded 400k window: $out $err"
tok "${on_agy[@]}" "$tokens" --json
jq -e '.context_window == 400000 and .remaining_tokens == 250000 and .window_source == "host"' <<<"$out" >/dev/null ||
    fail "ctx-tokens --json on agy, recorded 400k window: $out"
rm -rf "$ahome/junk-drawer/ctx-window"

# --agy --cwd <dir> when ANTIGRAVITY_CONVERSATION_ID is unset (including spaces in workspace and app_data paths!)
space_app="$tmp/agy app space"
space_proj="$tmp/proj with space"
mkdir -p "$space_app/brain/conv-old/.system_generated/logs" "$space_app/brain/conv-other/.system_generated/logs" "$space_proj"
cat > "$space_app/brain/conv-old/.system_generated/logs/transcript.jsonl" <<JSONL
{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"Active Workspaces:\n- $space_proj"}
{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","input_tokens":120000,"cache_read_tokens":30000,"output_tokens":12}
JSONL
sleep 1
cat > "$space_app/brain/conv-other/.system_generated/logs/transcript.jsonl" <<JSONL
{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"Active Workspaces:\n- $tmp/other-proj"}
{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","input_tokens":999000,"cache_read_tokens":0,"output_tokens":1}
JSONL
tok ANTIGRAVITY_APP_DATA_DIR="$space_app" "$tokens" --agy --cwd "$space_proj"
[ "$out" = $CTX ] || fail "ctx-tokens --agy --cwd with spaces picked wrong transcript: rc $rc $out $err"
tok ANTIGRAVITY_APP_DATA_DIR="$space_app" "$tokens" --agy --cwd "$tmp/nonexistent-proj"
[ "$rc" = 1 ] && [ "$err" = "no transcript" ] || fail "ctx-tokens --agy --cwd unmatched workspace should fail: rc $rc $out $err"

# OpenCode non-fallback fix: when JD_HOST=opencode, never silently read stale Claude/Codex/Kimi/Agy transcripts!
mkdir -p "$ccfg/projects/$(printf '%s' "$proj" | sed 's/[^A-Za-z0-9]/-/g')" "$xhome/sessions/2026/10/19" "$khome/sessions/p/session_1/agents/main"
cp "$tmp/claude.jsonl" "$ccfg/projects/$(printf '%s' "$proj" | sed 's/[^A-Za-z0-9]/-/g')/sess.jsonl"
cp "$tmp/codex.jsonl" "$xhome/sessions/2026/10/19/rollout-1.jsonl"
jq -cn --arg d "$proj" '{workDir: $d}' > "$khome/sessions/p/session_1/state.json"
cp "$tmp/kimi.jsonl" "$khome/sessions/p/session_1/agents/main/wire.jsonl"
tok "${on_opencode[@]}" CLAUDE_CONFIG_DIR="$ccfg" CODEX_HOME="$xhome" KIMI_CODE_HOME="$khome" ANTIGRAVITY_APP_DATA_DIR="$ahome" "$tokens" --cwd "$proj"
[ "$rc" = 1 ] && [ "$err" = "no transcript" ] ||
    fail "ctx-tokens on OpenCode fell back to another host's stale transcript: rc $rc, out $out, err $err"
# Explicit --auto or explicit host flag still works even on OpenCode
tok "${on_opencode[@]}" CODEX_HOME="$xhome" "$tokens" --auto --cwd "$proj"
[ "$out" = $CTX ] || fail "ctx-tokens --auto on OpenCode did not search transcripts: rc $rc $out $err"
tok "${on_opencode[@]}" ANTIGRAVITY_APP_DATA_DIR="$ahome" "$tokens" --agy --cwd "$proj"
[ "$out" = $CTX ] || fail "ctx-tokens --agy on OpenCode failed: rc $rc $out $err"

reset
rm -rf "$home/.claude" "$home/.codex" "$home/.kimi-code" "$home/.gemini"

# Nothing ever landed in the temp home but what a test put there and took away.
[ -z "$(ls -A "$home")" ] || fail "something was written under HOME: $(ls -A "$home")"

echo "ctx tests passed"
