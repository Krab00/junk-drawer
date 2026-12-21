#!/usr/bin/env bash
# SessionStart hook: prints the orchestrator rule sheet (ORCHESTRATOR.md in this script's skill dir,
# skills/orch/) so it lands in the MAIN session's context. Plain stdout becomes context.
# Never into a subagent: skipped when CLAUDE_AGENT_ID is set or the hook input carries an
# agent_id. Off entirely with ORCH_INJECT_RULES=0, or when the orch_enabled or the orch_inject_rules
# setting is off. The settings are read from ${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json
# itself (pluginConfigs["junkd@<marketplace>"].options.orch_enabled / .orch_inject_rules /
# .orch_delegate_tools, the jd-rule entry: a shell hook reads no plugin setting, and this hook runs
# before the hooks module does at a session start): true goes on, any other value skips. Only for
# a setting that is not there (or when jq is missing, or the file does not parse) its flag file
# decides, which the hooks module writes while the setting is off: .../junkd/orch-off (orch_enabled)
# and .../junkd/orch-rules-off (orch_inject_rules). orch_delegate_tools defaults to
# mcp__relay__WorkerStart,mcp__relay__WorkerSend,mcp__relay__WorkerStatus,mcp__relay__WorkerCancel,mcp__relay__WorkerDoctor;
# when empty or omitting a relay tool, its mention is omitted from the emitted sheet (equally on startup, resume, clear and compact). Always exits 0:
# a hook failure would block the session for a sheet of advice.
set -u

input=""
[ -t 0 ] || input=$(cat)

[ -z "${CLAUDE_AGENT_ID:-}" ] || exit 0
# Matched as text, not with jq: jq may be missing, and a failed jq would let a subagent through.
re='"agent_id"[[:space:]]*:[[:space:]]*"'
[[ "$input" =~ $re ]] && exit 0

[ "${ORCH_INJECT_RULES:-1}" != 0 ] || exit 0
# >>> jd-rule: which pluginConfigs entry holds junkd's options. The same block is in every reader of settings.json
# (tests/smoke.sh keeps the copies identical). junkd@<marketplace> when this copy runs from
# plugins/cache/<marketplace>/junkd/<version>/ and settings.json has that entry. Else the options of all junkd@*
# entries merged: junkd@inline lowest, the others in file order, a later one over an earlier one (one entry alone is
# read as it is). jd_opts takes .pluginConfigs. jd_warn <file> [key] prints one line to stderr when the file has more
# than one junkd@* entry (never to stdout: callers parse it).
jd_mk="" jd_d=. jd_p=""
case "$0" in */*) jd_d=${0%/*} ;; esac
for jd_p in "$(cd "$jd_d" 2>/dev/null && pwd -L)" "$(cd "$jd_d" 2>/dev/null && pwd -P)"; do
    case "$jd_p/" in */plugins/cache/*/junkd/*) jd_mk=${jd_p#*/plugins/cache/}; jd_mk=${jd_mk%%/*}; break ;; esac
done
jd_rule='def jd_opts($mk): [to_entries[] | select(.key | startswith("junkd@"))] as $e
  | if $mk != "" and any($e[]; .key == "junkd@" + $mk) then .["junkd@" + $mk].options
    elif ($e | length) < 2 then $e[0].value.options
    else [($e[] | select(.key == "junkd@inline")), ($e[] | select(.key != "junkd@inline"))]
      | reduce .[] as $x ({}; . * (($x.value | objects | .options | objects) // {})) end;
def jd_note($mk; $key): ((.pluginConfigs? | objects) // {}) | [keys_unsorted[] | select(startswith("junkd@"))] as $k
  | select(($k | length) > 1)
  | "junkd: \($k | length) junkd@* entries in settings.json (\($k | join(", "))); using \(if $key != "" then $key
      elif $mk != "" and any($k[]; . == "junkd@" + $mk) then "junkd@" + $mk else "merged" end)";
'
jd_warn() {
    local w
    w=$(jq -r --arg mk "$jd_mk" --arg key "${2:-}" "$jd_rule jd_note(\$mk; \$key)" "$1" 2>/dev/null) || return 0
    case "$w" in "junkd: "*) printf '%s\n' "$w" >&2 ;; esac
}
# <<< jd-rule

cfg="${CLAUDE_CONFIG_DIR:-${HOME:-}/.claude}"
# "<orch_enabled> <orch_inject_rules> <delegate_mode> <relay_workers> <has_doctor>", switches true|false|unset,
# delegate_mode all|custom|none (unset or invalid orch_delegate_tools defaults to all).
jd_warn "$cfg/settings.json"
settings=$(jq -rs --arg mk "$jd_mk" "$jd_rule"'(if length == 1 then .[0] else error end).pluginConfigs
    | jd_opts($mk)
    | def sw($k): if has($k) then .[$k] == true else "unset" end;
      def trim: gsub("^\\s+|\\s+$"; "");
      def dt_list:
        if (type == "array") then
          if all(.[]; (type == "string") and (trim | test("^[A-Za-z0-9_.-]+$"))) then map(trim) else null end
        elif (type == "string") then
          (trim) as $t
          | if $t == "" then []
            elif ($t | startswith("[")) then
              (($t | fromjson?) // null) as $p
              | if ($p | type) == "array" and all($p[]; (type == "string") and (trim | test("^[A-Za-z0-9_.-]+$"))) then ($p | map(trim)) else null end
            else
              ($t | split(",") | map(trim) | map(select(. != ""))) as $items
              | if ($items | length) > 0 and all($items[]; test("^[A-Za-z0-9_.-]+$")) then $items else null end
            end
        else null end;
      def delegate_state:
        (if has("orch_delegate_tools") then (.orch_delegate_tools | dt_list) else null end) as $list
        | if $list == null then "all - 1"
          elif ($list | length) == 0 then "none - 0"
          else
            (["WorkerStart", "WorkerSend", "WorkerStatus", "WorkerCancel"]
              | map(select(. as $n | any($list[]; . == ("mcp__relay__" + $n))))) as $workers
            | (if any($list[]; . == "mcp__relay__WorkerDoctor") then 1 else 0 end) as $doc
            | if ($workers | length) == 4 and $doc == 1 then "all - 1"
              else "custom \(if ($workers | length) > 0 then ($workers | join(",")) else "-" end) \($doc)"
              end
          end;
      "\(sw("orch_enabled")) \(sw("orch_inject_rules")) \(delegate_state)"' \
    "$cfg/settings.json" 2>/dev/null) || settings="unset unset all - 1"
read -r s_enabled s_rules s_delegate s_workers s_doctor _ <<<"$settings"
# on <setting> <flag>: whether the switch is on; a file only is a flag (a directory of that name is none)
on() {
    case "$1" in
        true) return 0 ;;
        false) return 1 ;;
        *) [ ! -f "$2" ] ;;
    esac
}
on "${s_enabled:-unset}" "$cfg/junkd/orch-off" || exit 0
on "${s_rules:-unset}" "$cfg/junkd/orch-rules-off" || exit 0

# The sheet sits beside the REAL scripts dir, skills/orch/scripts. This file is reached through links
# (plugins/junkd/scripts -> skills/junkd/scripts, whose orch-context.sh -> ../../orch/scripts/orch-context.sh),
# so the file link is followed, not only the folder's (cd -P on dirname alone stops in skills/junkd/scripts).
src=$0
while [ -L "$src" ]; do
    dir=$(cd -P "$(dirname "$src")" && pwd) || break
    to=$(readlink "$src") || break
    case "$to" in /*) src=$to ;; *) src="$dir/$to" ;; esac
done
sheet="$(cd -P "$(dirname "$src")" && cd .. && pwd)/ORCHESTRATOR.md"
[ -f "$sheet" ] || exit 0
if [ "${s_delegate:-all}" = all ]; then
    cat "$sheet"
    exit 0
fi

# Filter out relay tool mentions omitted from orch_delegate_tools.
has_workers=0
first_worker=""
worker_label=""
if [ "${s_workers:--}" != "-" ] && [ -n "${s_workers:-}" ]; then
    has_workers=1
    IFS=',' read -r -a w_arr <<<"$s_workers"
    first_worker="${w_arr[0]}"
    worker_label="\`mcp__relay__${first_worker}\`"
    for ((i = 1; i < ${#w_arr[@]}; i++)); do
        worker_label="${worker_label}/\`${w_arr[i]}\`"
    done
fi
has_doctor="${s_doctor:-0}"

skip_bullet=0
while IFS= read -r line || [ -n "$line" ]; do
    if [ "$skip_bullet" = 1 ]; then
        case "$line" in
            "  "*) continue ;;
            *) skip_bullet=0 ;;
        esac
    fi
    case "$line" in
        "- Relay workers ("*)
            if [ "$has_workers" = 0 ]; then
                skip_bullet=1
                continue
            fi
            printf '%s\n' "- Relay workers (${worker_label} via \`orch_delegate_tools\`) vs Claude"
            continue
            ;;
        "- Relay diagnostics ("*)
            if [ "$has_doctor" = 0 ]; then
                skip_bullet=1
                continue
            fi
            ;;
        '- Everything that needs a tool goes to a subagent (the Agent tool, or a configured `orch_delegate_tools`')
            if [ "$has_workers" = 0 ]; then
                continue
            fi
            ;;
        '  worker such as `mcp__relay__WorkerStart`):'*)
            rest=${line#'  worker such as `mcp__relay__WorkerStart`):'}
            if [ "$has_workers" = 0 ]; then
                if [ "$s_delegate" = none ]; then
                    printf '%s%s\n' '- Everything that needs a tool goes to a subagent (the Agent tool):' "$rest"
                else
                    printf '%s%s\n' '- Everything that needs a tool goes to a subagent (the Agent tool, or a configured `orch_delegate_tools` worker):' "$rest"
                fi
                continue
            elif [ "$first_worker" != WorkerStart ]; then
                printf '  worker such as `mcp__relay__%s`):%s\n' "$first_worker" "$rest"
                continue
            fi
            ;;
    esac
    printf '%s\n' "$line"
done < "$sheet"
exit 0
