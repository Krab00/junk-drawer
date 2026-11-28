#!/usr/bin/env bash
# Prompt-cache health of one project, run by junkd's hooks module (hooks/cache.tsx) on Claude Code and by
# orch-agy-hook (SessionStart) on Antigravity CLI (agy).
#
# Claude Code mode:
#   Usage: cache-check.sh <N> <project folder>       N = 0, a missing folder or no jq: nothing, exit 0.
#   Reads the newest N main transcripts in <project folder> (<config dir>/projects/<slug>) that hold a request,
#   and their subagents' transcripts, from their usage lines alone:
#   - hit ratio, main and subagents: cache_read / (cache_read + cache_creation + input), one count per message id.
#   - subagent hit under 60% over at least 50 subagent requests: reuse agents.
#   - gap share: main requests 5-60 min (> 300 s, <= 3600 s) after the previous one of the same session on 5m TTL;
#     over 30%: a 1h TTL would pay.
#
# Antigravity CLI (agy) mode (--agy, JD_HOST=agy, or ANTIGRAVITY_* when not Claude):
#   Usage: cache-check.sh [--agy] <N> [brain_or_app_dir]
#   Scans ${ANTIGRAVITY_APP_DATA_DIR:-$HOME/.gemini/antigravity-cli}/brain/*/.system_generated/logs/transcript.jsonl,
#   computes cache_read_tokens / (input_tokens + cache_read_tokens) over PLANNER_RESPONSE records, emits an actionable
#   hint when < 60% suggesting send_message to resume implementers rather than cold-spawning, and omits Claude's
#   5m/1h TTL gap rule.
#
# Hooks get no login-shell PATH when launched from the app: the usual dirs are added at the end of PATH where it lacks
# them. JUNKD_CACHE_PATH_DIRS replaces that list (tests/cache-check.sh sets it empty to run without jq).
IFS=: read -ra dirs <<<"${JUNKD_CACHE_PATH_DIRS-/opt/homebrew/bin:/usr/local/bin:${HOME:-}/.local/bin}"
for d in ${dirs[@]+"${dirs[@]}"}; do
  case ":${PATH:-}:" in *":$d:"*) ;; *) PATH="${PATH:-}${PATH:+:}$d" ;; esac
done

# The 3 s cap, with perl's alarm (macOS has no timeout(1)): the script runs itself again in a process group of its
# own, which the alarm kills whole, jq and grep included (exit 142). A TERM, INT or HUP to the script (the module's
# own timeout) kills the group too: a kill of the caller's group does not reach it. The line is printed at the very
# end, so a killed run prints nothing.
[[ ${1-} == --capped ]] && shift ||
  exec perl -e '$p = fork // exit 1; if (!$p) { setpgrp; exec @ARGV }
    $SIG{$_} = sub { kill KILL => -$p; exit 142 } for qw(ALRM TERM INT HUP);
    alarm 3; waitpid $p, 0; exit $? >> 8' "$0" --capped "$@"

agy_flag=0
if [[ ${1-} == --agy ]]; then
  agy_flag=1
  shift
fi

n=${1-} dir=${2-}
[[ $n =~ ^[0-9]+$ && $n -gt 0 ]] || exit 0
command -v jq >/dev/null 2>&1 || exit 0

# Decide between Antigravity CLI mode and Claude Code mode while keeping Claude invocations 100% unchanged even when
# tests run inside an active Antigravity session (where ANTIGRAVITY_* is in the environment, passing a Claude dir).
is_agy=0
if ((agy_flag)) || [[ ${JD_HOST-} == agy || ${JUNK_DRAWER_RUNTIME-} == agy ]]; then
  is_agy=1
elif [[ -z ${CLAUDECODE-} ]]; then
  if [[ -z $dir ]]; then
    if [[ -n ${ANTIGRAVITY_AGENT-} || -n ${ANTIGRAVITY_CONVERSATION_ID-} || -n ${ANTIGRAVITY_LS_ADDRESS-} || -n ${ANTIGRAVITY_APP_DATA_DIR-} ]]; then
      is_agy=1
    fi
  elif [[ -d $dir ]]; then
    shopt -s nullglob
    claude_top=("$dir"/*.jsonl)
    agy_nested=("$dir"/*/.system_generated/logs/transcript.jsonl "$dir"/brain/*/.system_generated/logs/transcript.jsonl)
    shopt -u nullglob
    if ((${#agy_nested[@]} > 0 && ${#claude_top[@]} == 0)); then
      is_agy=1
    fi
  fi
fi

if ((is_agy)); then
  if [[ -z $dir ]]; then
    app_base="${ANTIGRAVITY_APP_DATA_DIR:-${HOME:-}/.gemini/antigravity-cli}"
    dir="${app_base%/}/brain"
  elif [[ -d "$dir/brain" && ! -d "$dir/.system_generated" ]]; then
    shopt -s nullglob
    direct_check=("$dir"/*/.system_generated/logs/transcript.jsonl)
    shopt -u nullglob
    ((${#direct_check[@]})) || dir="${dir%/}/brain"
  fi
  [[ -d $dir ]] || exit 0

  shopt -s nullglob
  cand_files=("$dir"/*/.system_generated/logs/transcript.jsonl)
  shopt -u nullglob
  ((${#cand_files[@]})) || exit 0

  all=()
  while IFS= read -r f; do [[ -f $f ]] && all+=("$f"); done < <(ls -t -- "${cand_files[@]}" 2>/dev/null)
  ((${#all[@]})) || exit 0

  files=()
  while IFS= read -r f; do
    [[ -f $f ]] && files+=("$f")
  done < <(grep -l '"PLANNER_RESPONSE"' "${all[@]}" 2>/dev/null | head -n "$n")
  count=${#files[@]}
  ((count)) || exit 0

  # Detect known subagent conversation ids (from _conv_cache / _agents or SYSTEM_MESSAGE sender= header).
  jd_data="${JD_DATA:-${ANTIGRAVITY_APP_DATA_DIR:-${HOME:-}/.gemini/antigravity-cli}/junk-drawer}"
  sub_ids=" "
  has_main_marker=0
  for f in "${files[@]}"; do
    rest="${f#"$dir"/}"
    cid="${rest%%/*}"
    is_sub=0
    if [[ -f "$jd_data/orch/_conv_cache/$cid.json" ]]; then
      p_id=$(jq -r '.parentConversationId // empty' "$jd_data/orch/_conv_cache/$cid.json" 2>/dev/null) || p_id=""
      [[ -n $p_id ]] && is_sub=1
    fi
    if ((!is_sub)) && [[ -d "$jd_data/orch/_agents" ]]; then
      shopt -s nullglob
      amatch=("$jd_data/orch/_agents"/*/"$cid.json")
      shopt -u nullglob
      ((${#amatch[@]})) && is_sub=1
    fi
    if ((!is_sub)); then
      first_line=$(head -n 1 "$f" 2>/dev/null) || first_line=""
      if [[ $first_line == *'"SYSTEM_MESSAGE"'*'sender='* || $cid == sub-* || $cid == sub_* ]]; then
        is_sub=1
      elif [[ $first_line == *'"USER_INPUT"'* ]]; then
        has_main_marker=1
      fi
    fi
    ((is_sub)) && sub_ids+="$cid "
  done

  big=$(find "${files[@]}" -size +51200k 2>/dev/null)
  agy_lines() {
    local f rest cid tag
    for f in "${files[@]}"; do
      rest="${f#"$dir"/}"
      cid="${rest%%/*}"
      tag="any"
      if [[ $sub_ids == *" $cid "* ]]; then
        tag="sub"
      elif ((has_main_marker)) || [[ $sub_ids != " " ]]; then
        tag="main"
      fi
      if [[ $'\n'$big$'\n' == *$'\n'"$f"$'\n'* ]]; then
        tail -c 52428800 "$f" | LC_ALL=C sed 1d | grep '"PLANNER_RESPONSE"' | awk -v p="$tag	$cid	" '{print p $0}'
      else
        grep -h '"PLANNER_RESPONSE"' "$f" | awk -v p="$tag	$cid	" '{print p $0}'
      fi
    done
  }

  line=$(agy_lines | jq -nrR --arg n "$count" '
    def ratio: (map(.r) | add // 0) as $r | (map(.i + .r) | add // 0) as $tot | if $tot > 0 then $r / $tot else null end;
    def pct: "\(. * 100 | floor)%";
    [inputs | split("\t") | select(length >= 3)
      | (.[0]) as $kind | (.[1]) as $cid
      | (.[2:] | join("\t") | fromjson? | objects)
      | select(.type == "PLANNER_RESPONSE" and (.input_tokens != null or .cache_read_tokens != null))
      | {kind: $kind, cid: $cid, step: (.step_index // null), i: (.input_tokens // 0), r: (.cache_read_tokens // 0)}] as $rows
    | ($rows | map(select(.kind == "sub"))) as $subs
    | ($rows | map(select(.kind == "main"))) as $mains
    | (if ($subs | length) > 0 then $subs else $rows end) as $target
    | (if $n == "1" then "last session" else "last \($n) transcripts" end) as $span
    | if ($target | length) >= 2 and ($target | ratio) != null and ($target | ratio) < 0.6 then
        if ($subs | length) > 0 and ($mains | length) > 0 and ($mains | ratio) != null then
          "cache, \($span): subagent hit \($subs | ratio | pct), main \($mains | ratio | pct) → reuse implementers via send_message instead of cold-spawning new ones"
        else
          "cache, \($span): prompt cache hit \($target | ratio | pct) → reuse implementers via send_message instead of cold-spawning new ones"
        end
      else empty end') || exit 1
  [[ -n $line ]] && printf '%s\n' "$line"
  exit 0
fi

[[ -d $dir ]] || exit 0

# The newest N with a request: the current session's file has none yet.
all=()
while IFS= read -r f; do all+=("$f"); done < <(ls -t -- "$dir"/*.jsonl 2>/dev/null)
((${#all[@]})) || exit 0
files=()
mains=0
while IFS= read -r f; do
  files+=("$f")
  for a in "${f%.jsonl}"/subagents/agent-*.jsonl; do [[ -f $a ]] && files+=("$a"); done
  ((++mains))
done < <(grep -l '"usage"' "${all[@]}" | head -n "$n")
((mains)) || exit 0

# Their usage lines: one grep over them all, but a file over 50 MB is read from its last 50 MB alone, from the first
# whole line on. A process per file would cost more than the grep itself.
big=$(find "${files[@]}" -size +51200k)
usage_lines() {
  local f small=()
  for f in "${files[@]}"; do [[ $'\n'$big$'\n' == *$'\n'"$f"$'\n'* ]] || small+=("$f"); done
  ((${#small[@]})) && grep -h '"usage"' "${small[@]}"
  while IFS= read -r f; do [[ -n $f ]] && tail -c 52428800 "$f" | LC_ALL=C sed 1d | grep '"usage"'; done <<<"$big"
}

# Raw lines: one that does not parse (a session still writing it) or has an odd timestamp is passed over.
line=$(usage_lines | jq -nrR --arg n "$mains" '
  def ratio: (map(.r) | add // 0) as $r | (map(.r + .c + .i) | add // 0) as $all | if $all > 0 then $r / $all else null end;
  def pct: "\(. * 100 | floor)%";
  # Streaming writes one line per content block, each with the same message id and usage: the first one counts.
  (reduce (inputs | fromjson? | objects | select(.type == "assistant" and (.message.usage? | type) == "object")
      | .t = (try (.timestamp | sub("\\.[0-9]+"; "") | fromdateiso8601) catch null) | select(.t != null)) as $l ({};
    ($l.message.id // $l.requestId // $l.uuid // "") as $k
    | if has($k) then . else .[$k] = ($l | .message.usage as $u | {
        a: .agentId, s: .sessionId, t,
        i: ($u.input_tokens // 0), r: ($u.cache_read_input_tokens // 0), c: ($u.cache_creation_input_tokens // 0),
        h: ($u.cache_creation.ephemeral_1h_input_tokens // 0)}) end)
  | [.[]]) as $all
  | ($all | map(select(.a == null))) as $main
  | ($all | map(select(.a != null))) as $sub
  | ([$main | group_by(.s)[] | sort_by(.t) | . as $q | range(1; length) | select($q[. - 1].h == 0) | $q[.].t - $q[. - 1].t]) as $gaps
  | (if ($gaps | length) > 0 then ($gaps | map(select(. > 300 and . <= 3600)) | length) / ($gaps | length) else null end) as $gap
  | (if $n == "1" then "last session" else "last \($n) sessions" end) as $span
  | if ($sub | length) >= 50 and ($sub | ratio) < 0.6 then
      "cache, \($span): subagent hit \($sub | ratio | pct), main \($main | ratio // 0 | pct) → reuse implementers via SendMessage instead of spawning new ones"
    elif $gap != null and $gap > 0.3 then
      "cache, \($span): \($gap | pct) of main requests came 5–60 min after the previous one → a 1h cache TTL would pay off"
    else empty end') || exit 1
[[ -n $line ]] && printf '%s\n' "$line"
exit 0
