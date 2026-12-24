#!/usr/bin/env bash
# Replay public Codex hook payloads against the commands in the installed manifest.
set -euo pipefail
export PLUGIN_ROOT
PLUGIN_ROOT=$(cd "$(dirname "$0")/../plugins/junkd" && pwd -P)
tmp=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$tmp"' EXIT
export CODEX_HOME="$tmp/codex" CODEX_THREAD_ID=sender JUNK_DRAWER_RUNTIME=codex
mkdir -p "$tmp/project" "$tmp/other" "$CODEX_HOME/sessions"
cd "$tmp/project"
ctl="$PLUGIN_ROOT/skills/ahandoff/bin/codex-handoff"
load="$PLUGIN_ROOT/skills/handon/bin/handoff-load"
hook() {
    local event=$1 extra=${2:-'{}'} command
    command=$(jq -er --arg e "$event" '.hooks[$e][].hooks[] | select(.command | contains("codex-handoff")) | .command' "$PLUGIN_ROOT/.codex-plugin/hooks.json")
    jq -cn --arg event "$event" --arg cwd "$PWD" --argjson extra "$extra" \
        '{hook_event_name:$event, session_id:"sender", cwd:$cwd, permission_mode:"default"} + $extra' | bash -c "$command"
}
usage() { # <input tokens> [model_context_window]
    jq -cn --arg cwd "$PWD" '{type:"session_meta",payload:{id:"sender",cwd:$cwd}}' > "$CODEX_HOME/sessions/root.jsonl"
    jq -cn --argjson n "$1" --argjson w "${2:-null}" '{type:"event_msg",payload:{type:"token_count",info:({last_token_usage:{input_tokens:$n}} + (if $w then {model_context_window:$w} else {} end))}}' >> "$CODEX_HOME/sessions/root.jsonl"
}

usage 299999
[ "$("$ctl" status)" = disarmed ]
[ -z "$(hook PreCompact '{"trigger":"auto"}')" ]
"$ctl" arm >/dev/null
[ "$("$ctl" status)" = armed ]
[ -z "$(hook UserPromptSubmit)" ]
usage 300000
# Hooks may only supply additional context or a visible message. They cannot change an approval decision.
hook UserPromptSubmit | jq -e 'keys == ["hookSpecificOutput"] and (.hookSpecificOutput | keys == ["additionalContext","hookEventName"] and .hookEventName == "UserPromptSubmit" and (.additionalContext | contains("$junkd:handoff checkpoint")))' >/dev/null
hook PreCompact '{"trigger":"manual"}' | jq -e 'keys == ["systemMessage"] and (.systemMessage | contains("$junkd:handoff checkpoint"))' >/dev/null
[ -z "$(hook UserPromptSubmit '{"agent_id":"child"}')" ]
[ -z "$(hook PreCompact '{"agent_type":"worker","trigger":"auto"}')" ]
(cd "$tmp/other" && [ -z "$(hook PreCompact '{"trigger":"auto"}')" ])
"$ctl" disarm >/dev/null
[ -z "$(hook UserPromptSubmit)" ]
# A percent threshold (50) is of the window the transcript reports: 200k of a 400k window. With none reported it is of
# an assumed 1M window, and stderr says so.
"$PLUGIN_ROOT/skills/junkd/bin/junkd-cfg" --data-dir "$CODEX_HOME/junk-drawer" set handoff_threshold 50 >/dev/null
"$ctl" arm >/dev/null
usage 199999 400000
[ -z "$(hook UserPromptSubmit)" ]
usage 200000 400000
hook UserPromptSubmit | jq -e '.hookSpecificOutput.additionalContext | contains("$junkd:handoff checkpoint")' >/dev/null
usage 499999
[ -z "$(hook UserPromptSubmit 2>"$tmp/pct-err")" ]
rg -qF 'threshold 50% read against an assumed 1000000-token window' "$tmp/pct-err"
usage 500000
hook UserPromptSubmit 2>/dev/null | jq -e '.hookSpecificOutput.additionalContext | contains("$junkd:handoff checkpoint")' >/dev/null
"$ctl" disarm >/dev/null
"$PLUGIN_ROOT/skills/junkd/bin/junkd-cfg" --data-dir "$CODEX_HOME/junk-drawer" set handoff_threshold 300 >/dev/null

id=$(printf '# Restore this task\n' | "$ctl" save)
if "$load" "$id" > /dev/null 2>&1; then exit 1; fi
# The handoff skill's resume path must also work from the project cwd.
export CODEX_THREAD_ID=handoff-recipient
[ "$("$PLUGIN_ROOT/skills/handoff/bin/handoff-load" "$id")" = '# Restore this task' ]
export CODEX_THREAD_ID=recipient
if (cd "$tmp/other" && "$load" "$id") >/dev/null 2>&1; then exit 1; fi
if "$load" >/dev/null 2>&1; then exit 1; fi
# A closed output pipe forces even a buffered write to fail; a later load can retry.
python3 - "$load" "$id" <<'PYPIPE'
import os
import subprocess
import sys
reader, writer = os.pipe()
os.close(reader)
try:
    assert subprocess.run(sys.argv[1:], stdout=writer, stderr=subprocess.PIPE).returncode != 0
finally:
    os.close(writer)
PYPIPE
# Two identical concurrent explicit requests can return the Markdown just once.
"$load" "$id" >"$tmp/one" 2>"$tmp/e1" & a=$!
"$load" "$id" >"$tmp/two" 2>"$tmp/e2" & b=$!
success=0
if wait "$a"; then success=$((success+1)); fi
if wait "$b"; then success=$((success+1)); fi
[ "$success" = 1 ]
[ "$(cat "$tmp/one" "$tmp/two")" = '# Restore this task' ]
rg -q 'already loaded' "$tmp/e1" "$tmp/e2"
[ ! -e "$CODEX_HOME/config.toml" ]
if command -v codex >/dev/null && [ "$(codex --version)" = "codex-cli 0.174.0" ]; then
    python3 "$PLUGIN_ROOT/../../tests/ahandoff-codex-native.py"
fi
echo "Codex interactive handoff tests passed"
