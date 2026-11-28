#!/usr/bin/env bash
# Claude Code status line — colored segments separated by a dim │
#   ctx | branch | ⑂worktree | model | effort | 5h/wk rate limits
# ctx shows only if the host provides .context_window; the rest render when available. Needs jq.
# Which segments are drawn: the junkd settings statusline_ctx, _branch, _worktree, _model, _effort and _limits, read
# from the user settings.json (${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json, its pluginConfigs entry: the one
# named by `--config <key>` (statusline-setup writes it into the statusLine command: `junkd@inline` for a --plugin-dir
# session, `junkd@<marketplace>` for an installed one), else, with no --config, the jd-rule
# options below). true, "true" or "on" is on, any other value off; a missing key, a missing entry, a file that does not
# parse, or no jq draws the segment.

config_key=""
while [ $# -gt 0 ]; do
    case "$1" in --config) config_key=${2:-}; shift ;; esac
    shift
done
input=$(cat)
settings_file="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json"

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

# ── Segment switches ──────────────────────────────────────────────────────────
show_ctx=on show_branch=on show_worktree=on show_model=on show_effort=on show_limits=on
if command -v jq >/dev/null 2>&1 && [ -f "$settings_file" ]; then
    jd_warn "$settings_file" "$config_key"
    switches=$(jq -r --arg key "$config_key" --arg mk "$jd_mk" "$jd_rule"'(.pluginConfigs? // {}) as $c
        | (if $key != "" then $c[$key].options? else ($c | jd_opts($mk)) end) // {}
        | [.statusline_ctx, .statusline_branch, .statusline_worktree, .statusline_model, .statusline_effort, .statusline_limits]
        | map(if . == null or . == true or . == "true" or . == "on" then "on" else "off" end) | join(" ")' \
        "$settings_file" 2>/dev/null) || switches=""
    [ -z "$switches" ] || read -r show_ctx show_branch show_worktree show_model show_effort show_limits <<<"$switches"
fi

# ── Colors ────────────────────────────────────────────────────────────────────
C_CTX=$'\033[36m'      # cyan
C_GIT=$'\033[32m'      # green
C_WT=$'\033[35m'       # magenta
C_MODEL=$'\033[1;34m'  # bold blue
C_EFFORT=$'\033[33m'   # yellow
C_SEP=$'\033[2m'       # dim
RST=$'\033[0m'

# ── Host detection (Claude Code vs Antigravity CLI) ───────────────────────────
is_agy=0
if echo "$input" | jq -e 'has("agent_state") or has("vcs") or has("quota")' >/dev/null 2>&1; then
    is_agy=1
fi

# ── Context window ────────────────────────────────────────────────────────────
cw_size=$(echo "$input"  | jq -r '.context_window.context_window_size  // .context_window.total_tokens // 0')
total_in=$(echo "$input" | jq -r '.context_window.total_input_tokens   // 0')
total_out=$(echo "$input"| jq -r '.context_window.total_output_tokens  // 0')
used_pct=$(echo "$input" | jq -r '.context_window.used_percentage      // empty')
rem_pct=$(echo "$input"  | jq -r '.context_window.remaining_percentage // empty')

used_tok=$(( total_in + total_out ))
if [ "${used_tok:-0}" -eq 0 ]; then
    used_tok=$(echo "$input" | jq -r '
        (.context_window.current_usage // null) as $u
        | if ($u | type) == "object" then
            (($u.input_tokens // 0) + ($u.cache_read_input_tokens // 0) + ($u.cache_creation_input_tokens // 0) + ($u.output_tokens // 0))
          else 0 end
    ' 2>/dev/null) || used_tok=0
fi
used_tok=${used_tok:-0}
if [ "$used_tok" -eq 0 ] && [ "${cw_size:-0}" -gt 0 ] && [ -n "$used_pct" ]; then
    used_tok=$(jq -rn --argjson sz "$cw_size" --argjson p "$used_pct" '($sz * $p / 100) | round' 2>/dev/null) || used_tok=0
    used_tok=${used_tok:-0}
fi

# Friendly token formatter (k / M)
fmt_tok() {
    local n=$1
    if   [ "$n" -ge 1000000 ]; then printf "%.1fM" "$(echo "scale=1; $n/1000000" | bc)"
    elif [ "$n" -ge 1000 ];    then printf "%dk"   "$(( n / 1000 ))"
    else                            printf "%d"    "$n"
    fi
}

ctx_segment=""
if [ "$used_tok" -gt 0 ] && [ "$cw_size" -gt 0 ]; then
    rem_tok=$(( cw_size - used_tok ))
    [ "$rem_tok" -lt 0 ] && rem_tok=0
    rem_fmt=$(fmt_tok "$rem_tok")
    used_fmt=$(fmt_tok "$used_tok")
    if [ -n "$used_pct" ]; then
        pct_int=$(printf "%.0f" "$used_pct")
        ctx_segment="ctx ${rem_fmt} free / ${used_fmt} used (${pct_int}%)"
    else
        ctx_segment="ctx ${rem_fmt} free / ${used_fmt} used"
    fi
elif [ -n "$rem_pct" ]; then
    # No token counts yet but percentage is available
    rem_int=$(printf "%.0f" "$rem_pct")
    ctx_segment="ctx ${rem_int}% free"
elif [ -n "$used_pct" ]; then
    used_int=$(printf "%.0f" "$used_pct")
    rem_int=$(( 100 - used_int ))
    [ "$rem_int" -lt 0 ] && rem_int=0
    ctx_segment="ctx ${rem_int}% free (${used_int}% used)"
fi

# ── Git branch ────────────────────────────────────────────────────────────────
cwd=$(echo "$input" | jq -r '.workspace.current_dir // .cwd // .workspace_paths[0] // empty')

git_segment=""
worktree_segment=""
if [ -n "$cwd" ]; then
    branch=$(git -C "$cwd" rev-parse --abbrev-ref HEAD 2>/dev/null)
    if [ -n "$branch" ] && [ "$branch" != "HEAD" ]; then
        git_segment="$branch"
    elif [ -n "$branch" ]; then
        # detached HEAD — show short hash
        sha=$(git -C "$cwd" rev-parse --short HEAD 2>/dev/null)
        git_segment="detached@${sha}"
    fi
    # If git command failed (not a repo), git_segment stays empty — segment is omitted

    # Worktree: only shown when in a *linked* worktree (git-dir differs from common-dir).
    # ponytail: skip in the main worktree — it'd just repeat the repo folder name.
    git_dir=$(git -C "$cwd" rev-parse --git-dir 2>/dev/null)
    common_dir=$(git -C "$cwd" rev-parse --git-common-dir 2>/dev/null)
    if [ -n "$git_dir" ] && [ "$git_dir" != "$common_dir" ]; then
        worktree_segment="⑂$(basename "$(git -C "$cwd" rev-parse --show-toplevel 2>/dev/null)")"
    fi
fi
if [ -z "$git_segment" ]; then
    git_segment=$(echo "$input" | jq -r '.vcs.branch // empty')
fi

# ── Model ─────────────────────────────────────────────────────────────────────
model=$(echo "$input" | jq -r '.model.display_name // .model.id // empty')

# ── Effort level ──────────────────────────────────────────────────────────────
# Try to read from input JSON first, fall back to Claude settings.json on Claude Code only.
effort=$(echo "$input" | jq -r '.effort_level // .effortLevel // .model.effort_level // .model.effort // .thinking_effort // empty')
if [ -z "$effort" ] && [ "$is_agy" -eq 0 ]; then
    if [ -f "$settings_file" ]; then
        effort=$(jq -r '.effortLevel // empty' "$settings_file" 2>/dev/null)
    fi
fi
effort_segment=""
[ -n "$effort" ] && effort_segment="effort:${effort}"

# ── Rate limits (Claude 5h/week or Antigravity quota buckets) ─────────────────
rl5=$(echo "$input" | jq -r '.rate_limits.five_hour.used_percentage // .quota.five_hour.used_percentage // .quota.rolling_5h.used_percentage // empty')
rl7=$(echo "$input" | jq -r '.rate_limits.seven_day.used_percentage // .quota.seven_day.used_percentage // .quota.weekly.used_percentage // empty')
rl_pool=""
if [ -z "$rl5" ] && [ -z "$rl7" ]; then
    IFS='|' read -r rl5 rl7 rl_pool < <(echo "$input" | jq -r '
        (.quota // null) as $q
        | if ($q | type) != "object" then "||"
          else
            ($q | to_entries | map(select((.value | type) == "object" and (.value.disabled // false) != true and (.value.remaining_fraction != null)))) as $b
            | ([ $b[] | select(.key | test("5h|five|short|rolling"; "i")) | ((1 - .value.remaining_fraction) * 100) ] | first // "") as $f5
            | ([ $b[] | select(.key | test("week|7d|seven"; "i")) | ((1 - .value.remaining_fraction) * 100) ] | first // "") as $f7
            | if ($f5 != "" or $f7 != "") then "\($f5)|\($f7)|"
              else
                ((.model.id // .model.display_name // "") | ascii_downcase) as $m
                | (
                    ([ $b[] | select(($m != "") and ((.key | ascii_downcase | contains($m)) or ($m | contains(.key | ascii_downcase)))) ] | first)
                    // ($b | max_by(1 - .value.remaining_fraction))
                  ) as $pick
                | if $pick != null then "||\(((1 - $pick.value.remaining_fraction) * 100))" else "||" end
              end
          end
    ' 2>/dev/null) || true
fi

# Truecolor (bypasses terminal palette remap): green <=50, orange 51-80, red >80
pct_color() {
    local p; p=$(printf '%.0f' "$1")
    if   [ "$p" -gt 80 ]; then printf '\033[1;38;2;239;68;68m'
    elif [ "$p" -gt 50 ]; then printf '\033[38;2;249;115;22m'
    else                       printf '\033[38;2;34;197;94m'
    fi
}

limits_segment=""
if [ -n "$rl5" ] || [ -n "$rl7" ]; then
    [ -n "$rl5" ] && limits_segment="${C_SEP}5h:${RST}$(pct_color "$rl5")$(printf '%.0f' "$rl5")%${RST}"
    if [ -n "$rl7" ]; then
        [ -n "$limits_segment" ] && limits_segment="${limits_segment} "
        limits_segment="${limits_segment}${C_SEP}week:${RST}$(pct_color "$rl7")$(printf '%.0f' "$rl7")%${RST}"
    fi
elif [ -n "$rl_pool" ]; then
    limits_segment="${C_SEP}quota:${RST}$(pct_color "$rl_pool")$(printf '%.0f' "$rl_pool")%${RST}"
fi

# ── Assemble ──────────────────────────────────────────────────────────────────
parts=()
[ "$show_ctx" = on ]      && [ -n "$ctx_segment" ]      && parts+=("${C_CTX}${ctx_segment}${RST}")
[ "$show_branch" = on ]   && [ -n "$git_segment" ]      && parts+=("${C_GIT}${git_segment}${RST}")
[ "$show_worktree" = on ] && [ -n "$worktree_segment" ] && parts+=("${C_WT}${worktree_segment}${RST}")
[ "$show_model" = on ]    && [ -n "$model"       ]      && parts+=("${C_MODEL}${model}${RST}")
[ "$show_effort" = on ]   && [ -n "$effort_segment" ]   && parts+=("${C_EFFORT}${effort_segment}${RST}")
[ "$show_limits" = on ]   && [ -n "$limits_segment" ]   && parts+=("${limits_segment}")

sep="${C_SEP} │ ${RST}"
out=""
for part in "${parts[@]}"; do
    [ -z "$out" ] && out="$part" || out="${out}${sep}${part}"
done

printf '%s\n' "$out"
