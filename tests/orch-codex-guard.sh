#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd -P)
tmp=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$tmp"' EXIT
export CODEX_HOME="$tmp/codex" PLUGIN_ROOT="$root/plugins/junkd"
cfg="$PLUGIN_ROOT/skills/junkd/bin/junkd-cfg"
hook=$(jq -er '.hooks.PreToolUse[] | select(.matcher == null) | .hooks[] |
    select(.command | contains("orch-codex-hook")) | .command' "$PLUGIN_ROOT/.codex-plugin/hooks.json")
cd "$tmp"

decide() {
    local expected=$1 tool=$2 extra=${3:-'{}'} output
    output=$(jq -cn --arg tool "$tool" --arg cwd "$PWD" --argjson extra "$extra" \
        '{hook_event_name:"PreToolUse",session_id:"root",turn_id:"one",cwd:$cwd,
          model:"gpt-6.3-astra",tool_name:$tool,tool_input:{}}+$extra' | bash -c "$hook")
    if [ "$expected" = "deny" ]; then
        jq -e '.hookSpecificOutput | .hookEventName == "PreToolUse" and .permissionDecision == "deny"
          and (.permissionDecisionReason | contains("delegate implementation"))' <<<"$output" >/dev/null && return
    elif [ -z "$output" ]; then
        return
    fi
    printf 'Codex guard expected %s for %s %s, got %s\n' "$expected" "$tool" "$extra" "$output" >&2
    exit 1
}

shell() {
    decide "$1" Bash "$(jq -cn --arg command "$2" '{tool_input:{command:$command}}')"
}

# Default Astra root policy is independent of task paths, prompt triggers and turn markers.
for tool in read_file Bash apply_patch mcp__example__read; do decide deny "$tool"; done
decide deny apply_patch '{"turn_id":"two","model":"gpt-7.2-astra-xhigh","tool_input":{"command":"*** Begin Patch\n*** Add File: .orch/tasks/ADHOC-1.md\n+hello\n*** End Patch"}}'
for tool in update_plan request_user_input spawn_agent list_agent_models multi_agent_v1wait_agent \
    multi_agent_v1send_input collaborationspawn_agent collaborationsend_message collaborationfollowup_task; do
    decide allow "$tool"
done
decide deny spawn_agent_exec

decide deny apply_patch &
root_check=$!
decide allow apply_patch '{"session_id":"child","agent_id":"one"}' &
child_check=$!
wait "$root_check"
wait "$child_check"
decide allow apply_patch '{"model":"gpt-6.3-sol"}'
decide allow apply_patch '{"model":"gpt-6.3-astral"}'
"$cfg" --codex set orch_guard=always >/dev/null
decide deny apply_patch '{"model":"gpt-6.3-sol"}'
decide allow apply_patch '{"session_id":"child","agent_type":"worker"}'
"$cfg" --codex set orch_guard=off >/dev/null
decide allow apply_patch
"$cfg" --codex set orch_guard=fable orch_enabled=false >/dev/null
decide allow apply_patch
"$cfg" --codex set orch_enabled=true >/dev/null

decide allow mcp__mutualist__Agent
decide allow mcp__mutualist__Doctor
decide deny mcp__mutualist__AgentExtra
shell allow "mutualist run --input 'delegation brief.json'"
shell allow "mutualist doctor --probe-model"
shell deny 'cat hello.txt'
shell deny 'mutualist run --input brief.json && touch ran'
shell deny 'mutualist doctor --endpoint "$(touch ran)"'
shell deny 'mutualist doctor --endpoint `touch ran`'
shell deny $'mutualist doctor\ntouch ran'
shell deny 'mutualist doctor > ran'
shell deny 'mutualist run --input "unclosed.json'
shell deny './mutualist doctor'
shell deny 'mutualist source list'

# Session helpers must resolve to this installation and keep work in the active thread.
controller="$PLUGIN_ROOT/skills/ahandoff/bin/ahandoff-ctl"
checkpoint="$PLUGIN_ROOT/skills/ahandoff/bin/codex-handoff"
loader="$PLUGIN_ROOT/skills/handon/bin/handoff-load"
tokens="$PLUGIN_ROOT/skills/ctx-tokens/bin/ctx-tokens"
checkpoint_id=ah-0123456789abcdef0123456789abcdef
for action in arm disarm "interactive status" status; do
    shell allow "'$controller' --repo '$PWD' $action"
done
project="$tmp/client (archive) R&D 東京"
mkdir "$project"
(
    cd "$project"
    shell allow "'$controller' --repo '$project' arm"
    shell allow "\"$tokens\" --codex --cwd \"$project\" -h"
    shell deny "'$controller' --repo $project arm"
)

shell deny "'$controller' --repo '$PWD' start"
shell deny "'$controller' --repo '$PWD' resume"
shell deny "'$controller' --repo / status"
shell deny "'$tmp/ahandoff-ctl' --repo '$PWD' arm"
shell allow "'$checkpoint' load $checkpoint_id"
shell allow "'$loader' $checkpoint_id"
shell deny "'$loader' latest"
shell deny "'$checkpoint' hook"
save="'$checkpoint' save <<'JUNKD_CHECKPOINT'"
shell allow "$save"$'\n# Checkpoint $literal with `backticks`\nJUNKD_CHECKPOINT'
shell deny "$save"$'\n# Checkpoint\nJUNKD_CHECKPOINT\ntouch ran\nJUNKD_CHECKPOINT'
shell deny "$save"$'\n# Checkpoint without delimiter'
shell deny "'$checkpoint' save <<JUNKD_CHECKPOINT"$'\n$(touch ran)\nJUNKD_CHECKPOINT'
shell allow "'$tokens' --codex --cwd '$PWD' -h"
shell deny "'$tokens' --codex --transcript /tmp/unrelated.jsonl"
shell deny "'$tokens' --cwd /"
shell allow "'$cfg' --codex list --json"
shell allow "'$cfg' --codex get handoff_threshold"
shell allow "'$cfg' --codex set orch_guard=off"
shell allow "'$cfg' --codex reset handoff_threshold"
shell deny "'$cfg' --agy list"
shell deny "'$cfg' --data-dir '$tmp' set orch_guard=off"
shell deny "'$cfg' --codex set orch_guard=off; touch ran"
for model in gpt-6.3-astra:high gpt-6.3-astra.1 astra@2026; do
    decide deny read_file "$(jq -cn --arg model "$model" '{model:$model}')"
done
shell allow "mutualist doctor --endpoint local --probe-model"

"$cfg" --codex set orch_delegate_tools=mcp__mutualist__Doctor,Bash,mcp__example__delegate >/dev/null
decide deny mcp__mutualist__Agent
decide allow mcp__mutualist__Doctor
decide allow mcp__example__delegate
shell deny 'mutualist run --input brief.json'
shell allow 'mutualist doctor'
shell deny 'cat hello.txt'

"$cfg" --codex set orch_delegate_tools=mcp__mutualist__Agent >/dev/null
decide allow mcp__mutualist__Agent
decide deny mcp__mutualist__Doctor
shell allow 'mutualist run --input brief.json'
shell deny 'mutualist doctor'

"$cfg" --codex set orch_delegate_tools= >/dev/null
decide deny mcp__mutualist__Agent
decide deny mcp__mutualist__Doctor
shell deny 'mutualist run --input brief.json'
shell deny 'mutualist doctor'

[ ! -e "$CODEX_HOME/config.toml" ] || { echo "Codex guard changed hook trust" >&2; exit 1; }
echo "Codex guard payload checks passed"
