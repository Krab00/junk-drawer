#!/usr/bin/env bash
# bin/pr-checks (gate condition 4 of /junkd:orch §5) against a fake gh first on PATH: one fixture dir per case holds
# the stdout, stderr and exit code of each of the three reads; every case pins the verdict line and the exit code.
# Run: bash tests/pr-checks.sh (tests/smoke.sh runs it too). Every case runs; the script exits 1 when any failed.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
checks="$root/plugins/junkd/bin/pr-checks"
tmp=$(cd "$(mktemp -d)" && pwd -P) # the physical path: a TMPDIR ending in `/` gives mktemp a `//`
trap 'rm -rf "$tmp"' EXIT
fail() { echo "pr-checks tests: $*" >&2; exit 1; }

[ -L "$checks" ] || fail "plugins/junkd/bin/pr-checks is not a link"
[ -x "$root/plugins/junkd/skills/orch/bin/pr-checks" ] || fail "skills/orch/bin/pr-checks is not executable"

# The fake gh: logs its argv, picks the read by its args (pr view = 1, api .../rules/branches/<b> = 3,
# api .../branches/<b> = 2) and replays that read's fixture from the case dir.
mkdir -p "$tmp/bin" "$tmp/case"
cat >"$tmp/bin/gh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_GH_LOG"
case "$1 ${2:-}" in
'pr view') n=1 ;;
api\ *)
    case "${!#}" in
    */rules/branches/*) n=3 ;;
    */branches/*) n=2 ;;
    *) echo "fake gh: no read for $*" >&2; exit 97 ;;
    esac ;;
*) echo "fake gh: no read for $*" >&2; exit 97 ;;
esac
f="$FAKE_GH_CASE/r$n"
[ -f "$f.code" ] || { echo "fake gh: no fixture for read $n" >&2; exit 97; }
cat "$f.out"
cat "$f.err" >&2
# A code file holding a signal name kills this fake gh with it, after its output.
case "$(cat "$f.code")" in [A-Z]*) kill -s "$(cat "$f.code")" $$ ;; esac
exit "$(cat "$f.code")"
EOF
chmod +x "$tmp/bin/gh"

H=0123456789abcdef0123456789abcdef01234567
UPG='Upgrade to GitHub Pro or make this repository public to enable this feature.'
DOC='"documentation_url":"https://docs.github.com/rest/repos/rules#get-rules-for-a-branch"'
PLAN_BODY="{\"message\":\"$UPG\",$DOC,\"status\":\"403\"}"
PLAN_ERR="gh: $UPG (HTTP 403)"
B_OK='{"name":"main","protected":false,"protection":{"enabled":false,"required_status_checks":{"checks":[],"contexts":[],"enforcement_level":"off"}}}'

# gh api -i bytes: the status line ended by LF, headers ended by CRLF, an empty CRLF line, the body (no newline).
http() { printf 'HTTP/2.0 %s\nContent-Type: application/json; charset=utf-8\r\nX-Xss-Protection: 0\r\n\r\n%s' "$1" "$2"; }
plan403() { printf 'HTTP/2.0 403 Forbidden\nContent-Type: application/json; charset=utf-8\r\n\r\n%s' "$PLAN_BODY"; }
# read 1's JSON: <rollup member, e.g. ,"statusCheckRollup":[]> [base] [head] [url]
pr1() { printf '{"url":"%s","baseRefName":"%s","headRefOid":"%s"%s}' "${4:-https://github.com/o/r/pull/7}" "${2:-main}" "${3:-$H}" "$1"; }
# A branch body with the given protected member and required_status_checks value.
br() { printf '{"name":"main",%s"protection":{"enabled":false,"required_status_checks":%s}}' "$1" "$2"; }
rsc() { printf '{"checks":%s,"contexts":%s,"enforcement_level":"off"}' "$1" "$2"; }

# setr <case> <read> <gh exit> <gh stderr>: stdin is the read's stdout, kept byte for byte.
setr() {
    cat >"$tmp/case/$1/r$2.out"
    if [ -n "$4" ]; then printf '%s\n' "$4" >"$tmp/case/$1/r$2.err"; else : >"$tmp/case/$1/r$2.err"; fi
    printf '%s' "$3" >"$tmp/case/$1/r$2.code"
}
# mk <case>: the public "checks: none" world (rollup [], branch 200 unprotected and empty, rulesets 200 []).
mk() {
    mkdir -p "$tmp/case/$1"
    pr1 ',"statusCheckRollup":[]' | setr "$1" 1 0 ''
    http '200 OK' "$B_OK" | setr "$1" 2 0 ''
    http '200 OK' '[]' | setr "$1" 3 0 ''
}
# mkplan <case>: the private GitHub Free world (the same, rulesets the plan 403 as read live).
mkplan() { mk "$1"; plan403 | setr "$1" 3 1 "$PLAN_ERR"; }

failed=0
bad() { echo "FAIL $1: $2"; failed=$((failed + 1)); }
# run <case> <args...>: runs pr-checks in the case's world; sets out and code, stderr and the gh log in the case dir.
run() {
    local d="$tmp/case/$1"
    shift
    : >"$d/gh.log"
    out=$(PATH="$tmp/bin:$PATH" FAKE_GH_CASE="$d" FAKE_GH_LOG="$d/gh.log" "$checks" "$@" 2>"$d/stderr") && code=0 || code=$?
}
# is <case> <line> <exit> [args]: the exact verdict line and exit code.
is() {
    local name=$1 want=$2 wcode=$3
    shift 3
    [ $# -gt 0 ] || set -- 7 --base main --head "$H"
    run "$name" "$@"
    if [ "$out" = "$want" ] && [ "$code" = "$wcode" ]; then echo "ok   $name"; else bad "$name" "got '$out' exit $code, want '$want' exit $wcode"; fi
}
# gap <case> [args]: one line "gap: <reason>", exit 1, and the reason holds no text from GitHub.
gap() {
    local name=$1
    shift
    [ $# -gt 0 ] || set -- 7 --base main --head "$H"
    run "$name" "$@"
    if [ "$code" != 1 ] || [ "$(printf '%s\n' "$out" | wc -l | tr -d ' ')" != 1 ] || [[ "$out" != 'gap: '?* ]]; then
        bad "$name" "got '$out' exit $code, want one 'gap: <reason>' line, exit 1"
    elif printf '%s' "$out" | rg -qi 'ZQX|Upgrade to GitHub Pro|API rate limit exceeded|Resource not accessible|Could not resolve to a PullRequest'; then
        bad "$name" "the gap reason holds text from GitHub: '$out'"
    else echo "ok   $name"; fi
}
# input <case> <args...>: bad input, exit 2, no gh call, no verdict line.
input() {
    local name=$1
    shift
    mk "$name"
    run "$name" "$@"
    if [ "$code" = 2 ] && [ ! -s "$tmp/case/$name/gh.log" ] && ! printf '%s' "$out" | rg -q '^(checks|gap):'; then
        echo "ok   $name"
    else bad "$name" "got '$out' exit $code, gh calls: $(tr '\n' ';' <"$tmp/case/$name/gh.log"), want exit 2, no gh call, no verdict"; fi
}
# reads <case> <host> <pr> <base>: the three reads ran once each, in order, with the contract's args.
reads() {
    local want
    want=$(printf 'pr view %s --json url,baseRefName,headRefOid,statusCheckRollup\napi --hostname %s -i repos/o/r/branches/%s\napi --hostname %s -i repos/o/r/rules/branches/%s' "$3" "$2" "$4" "$2" "$4")
    if [ "$(cat "$tmp/case/$1/gh.log")" = "$want" ]; then echo "ok   $1 (reads)"; else bad "$1 (reads)" "gh calls: $(tr '\n' ';' <"$tmp/case/$1/gh.log")"; fi
}
# says <case> <line>: stderr holds that whole line (the script's own "read <n>: ..." and "gh-exit: <code>" lines);
# holds <case> <text>: stderr holds that text (gh's stdout and stderr, copied verbatim; a body has no newline).
says() { if rg -qxF -e "$2" "$tmp/case/$1/stderr"; then echo "ok   $1 (stderr: $2)"; else bad "$1 (stderr)" "no line '$2'"; fi; }
holds() { if rg -qF -e "$2" "$tmp/case/$1/stderr"; then echo "ok   $1 (stderr: $2)"; else bad "$1 (stderr)" "no '$2'"; fi; }

# ---------------------------------------------------------------- checks: none (exit 0), the HTTP 200 rulesets path
mk none
is none 'checks: none' 0
reads none github.com 7 main
says none 'read 1: gh pr view 7 --json url,baseRefName,headRefOid,statusCheckRollup'
says none 'read 3: gh api --hostname github.com -i repos/o/r/rules/branches/main'
says none 'gh-exit: 0'
# protected is not read on this path
mk none-protected-true
http '200 OK' "$(br '"protected":true,' "$(rsc '[]' '[]')")" | setr none-protected-true 2 0 ''
is none-protected-true 'checks: none' 0
# a rule of another type is no required check
mk none-other-rule
http '200 OK' '[{"type":"deletion","ruleset_source_type":"Repository","ruleset_source":"o/r","ruleset_id":1}]' | setr none-other-rule 3 0 ''
is none-other-rule 'checks: none' 0
# a PR URL names the host, owner and repo; a base may hold a slash
mk none-url
pr1 ',"statusCheckRollup":[]' release/1.x "$H" https://ghe.example.com/o/r/pull/7 | setr none-url 1 0 ''
is none-url 'checks: none' 0 https://ghe.example.com/o/r/pull/7 --base release/1.x --head "$H"
reads none-url ghe.example.com https://ghe.example.com/o/r/pull/7 release/1.x

# ---------------------------------------------------------------- checks: none (no rulesets on this plan) (exit 4)
mkplan plan
is plan 'checks: none (no rulesets on this plan)' 4
reads plan github.com 7 main
says plan 'read 3: gh api --hostname github.com -i repos/o/r/rules/branches/main'
holds plan 'HTTP/2.0 403 Forbidden'
holds plan "$PLAN_BODY"
holds plan "$PLAN_ERR"
says plan 'gh-exit: 1'

# ---------------------------------------------------------------- checks: required (exit 3)
ROLLUP=',"statusCheckRollup":[{"__typename":"CheckRun","name":"ci","status":"COMPLETED","conclusion":"SUCCESS"}]'
mk req-rollup
pr1 "$ROLLUP" | setr req-rollup 1 0 ''
is req-rollup 'checks: required' 3
mk req-rule
http '200 OK' '[{"type":"required_status_checks","parameters":{"strict_required_status_checks_policy":false,"required_status_checks":[{"context":"ci"}]},"ruleset_source_type":"Repository","ruleset_source":"o/r","ruleset_id":1}]' | setr req-rule 3 0 ''
is req-rule 'checks: required' 3
mk req-contexts
http '200 OK' "$(br '"protected":true,' "$(rsc '[]' '["ci"]')")" | setr req-contexts 2 0 ''
is req-contexts 'checks: required' 3
mk req-checks
http '200 OK' "$(br '"protected":true,' "$(rsc '[{"context":"ci","app_id":null}]' '[]')")" | setr req-checks 2 0 ''
is req-checks 'checks: required' 3
mkplan req-plan-rollup
pr1 "$ROLLUP" | setr req-plan-rollup 1 0 ''
is req-plan-rollup 'checks: required' 3

# ---------------------------------------------------------------- gap (exit 1): the rulesets read
# Each message GitHub could send carries ZQX: a gap reason must hold none of it.
for st in '401 Unauthorized:Bad credentials ZQX1' '404 Not Found:Not Found ZQX2' '500 Internal Server Error:Server Error ZQX3' '502 Bad Gateway:Server Error ZQX4' '422 Unprocessable Entity:Validation Failed ZQX5' '301 Moved Permanently:Moved Permanently ZQX6'; do
    c="gap-rules-${st%% *}"
    mk "$c"
    http "${st%%:*}" "{\"message\":\"${st#*:}\",\"status\":\"${st%% *}\"}" | setr "$c" 3 1 "gh: ${st#*:} (HTTP ${st%% *})"
    gap "$c"
done
mk gap-network
printf '' | setr gap-network 3 1 'error connecting to zqx7.invalid'
gap gap-network
mk gap-403-rate-limit
http '403 Forbidden' '{"message":"API rate limit exceeded for user ID 1.","documentation_url":"https://docs.github.com/rest/overview/rate-limits-for-the-rest-api","status":"403"}' |
    setr gap-403-rate-limit 3 1 'gh: API rate limit exceeded for user ID 1. (HTTP 403)'
gap gap-403-rate-limit
mk gap-403-substring
http '403 Forbidden' "{\"message\":\"Resource not accessible. $UPG Ask an owner.\",\"status\":\"403\"}" |
    setr gap-403-substring 3 1 "gh: Resource not accessible. $UPG Ask an owner. (HTTP 403)"
gap gap-403-substring
mk gap-403-gh-exit-0
plan403 | setr gap-403-gh-exit-0 3 0 "$PLAN_ERR"
gap gap-403-gh-exit-0
mk gap-403-body-not-object
http '403 Forbidden' "[\"$UPG\"]" | setr gap-403-body-not-object 3 1 "$PLAN_ERR"
gap gap-403-body-not-object
mk gap-rules-200-gh-exit-1
http '200 OK' '[]' | setr gap-rules-200-gh-exit-1 3 1 ''
gap gap-rules-200-gh-exit-1
mk gap-rules-cut
http '200 OK' '[{"type":"requ' | setr gap-rules-cut 3 0 ''
gap gap-rules-cut
mk gap-rules-invalid-json
http '200 OK' 'not json' | setr gap-rules-invalid-json 3 0 ''
gap gap-rules-invalid-json
mk gap-rules-object
http '200 OK' '{}' | setr gap-rules-object 3 0 ''
gap gap-rules-object
mk gap-rules-no-status-line
printf '[]' | setr gap-rules-no-status-line 3 0 ''
gap gap-rules-no-status-line
mk gap-rules-link-next
printf 'HTTP/2.0 200 OK\nContent-Type: application/json; charset=utf-8\r\nLink: <https://api.github.com/repositories/1/rules/branches/main?page=2>; rel="next", <https://api.github.com/repositories/1/rules/branches/main?page=3>; rel="last"\r\n\r\n[]' |
    setr gap-rules-link-next 3 0 ''
gap gap-rules-link-next
mk gap-rules-link-next-lower
printf 'HTTP/2.0 200 OK\nlink: <https://api.github.com/repositories/1/rules/branches/main?page=2>; rel="next"\r\n\r\n[]' |
    setr gap-rules-link-next-lower 3 0 ''
gap gap-rules-link-next-lower
# Any Link header on the rulesets read is a gap, whatever its form (RFC 8288: rel is case-insensitive, may be
# unquoted, may hold several relations; links may be comma-separated or in several headers).
L='<https://api.github.com/repositories/1/rules/branches/main?page=2>'
link_case() { mk "$1"; printf 'HTTP/2.0 200 OK\nContent-Type: application/json; charset=utf-8\r\n%s\r\n\r\n[]' "$2" | setr "$1" 3 0 ''; gap "$1"; }
link_case gap-link-mixed-case "LiNk: $L; REL=\"NEXT\""
link_case gap-link-unquoted "link: $L; rel=next"
link_case gap-link-multi-rel "Link: $L; rel=\"prev next\""
link_case gap-link-comma-list "Link: $L; rel=\"prev\", $L; rel=\"next\""
link_case gap-link-two-headers "Link: $L; rel=\"prev\"\r\nLink: $L; rel=next"
link_case gap-link-last-only "Link: $L; rel=\"last\""
link_case gap-link-padded-name "link :$L;rel=next"
mkplan gap-plan-link
printf 'HTTP/2.0 403 Forbidden\nContent-Type: application/json; charset=utf-8\r\nLink: %s; rel=next\r\n\r\n%s' "$L" "$PLAN_BODY" |
    setr gap-plan-link 3 1 "$PLAN_ERR"
gap gap-plan-link
# A gh ended by a signal is an interrupted read, a gap, even after a complete body.
mkplan gap-plan-killed
plan403 | setr gap-plan-killed 3 TERM "$PLAN_ERR"
gap gap-plan-killed
mkplan gap-plan-rc143
plan403 | setr gap-plan-rc143 3 143 "$PLAN_ERR"
gap gap-plan-rc143
mk gap-rules-killed
http '200 OK' '[]' | setr gap-rules-killed 3 KILL ''
gap gap-rules-killed
mk gap-branch-killed
http '200 OK' "$B_OK" | setr gap-branch-killed 2 TERM ''
gap gap-branch-killed
mk gap-pr-killed
pr1 ',"statusCheckRollup":[]' | setr gap-pr-killed 1 TERM ''
gap gap-pr-killed

# Link anywhere among the headers, in the order live GitHub sends them (Link between Etag and Referrer-Policy), as
# the first header, or with an empty value: each is a gap. Each case pins the exact verdict line.
LIVE_PRE='Access-Control-Allow-Origin: *\r\nAccess-Control-Expose-Headers: ETag, Link, Location, Retry-After, X-GitHub-OTP\r\nCache-Control: private, max-age=60, s-maxage=60\r\nContent-Security-Policy: default-src '"'"'none'"'"'\r\nContent-Type: application/json; charset=utf-8\r\nDate: Mon, 07 Dec 2026 00:54:41 GMT\r\nEtag: W/"61d4c7784640a619d253dbb4e2d74aefceecd57e90f1270c29b9ef64753980b0"\r\n'
LIVE_POST='Referrer-Policy: origin-when-cross-origin, strict-origin-when-cross-origin\r\nServer: github.com\r\nStrict-Transport-Security: max-age=31536000; includeSubdomains; preload\r\nVary: Accept, Authorization, Cookie, X-GitHub-OTP,Accept-Encoding\r\nX-Accepted-Oauth-Scopes: \r\nX-Content-Type-Options: nosniff\r\nX-Frame-Options: deny\r\nX-Github-Api-Version-Selected: 2022-11-28\r\nX-Github-Media-Type: github.v3; format=json\r\nX-Ratelimit-Limit: 5000\r\nX-Ratelimit-Remaining: 4987\r\nX-Ratelimit-Used: 13\r\nX-Xss-Protection: 0\r\n'
CUT='gap: rulesets read is paginated (cut)'
# rules_headers <case> <status> <gh exit> <gh stderr> <body> <header block, printf escapes, each line ended by \r\n>
rules_headers() { printf "HTTP/2.0 %s\n$6\r\n%s" "$2" "$5" | setr "$1" 3 "$3" "$4"; }
mk gap-link-live-middle
rules_headers gap-link-live-middle '200 OK' 0 '' '[]' "${LIVE_PRE}Link: $L; rel=\"next\", $L; rel=\"last\"\r\n${LIVE_POST}"
is gap-link-live-middle "$CUT" 1
mkplan gap-plan-link-live-middle
rules_headers gap-plan-link-live-middle '403 Forbidden' 1 "$PLAN_ERR" "$PLAN_BODY" "${LIVE_PRE}Link: $L; rel=next\r\n${LIVE_POST}"
is gap-plan-link-live-middle "$CUT" 1
mk gap-link-first
rules_headers gap-link-first '200 OK' 0 '' '[]' "Link: $L; rel=\"next\"\r\n${LIVE_PRE}${LIVE_POST}"
is gap-link-first "$CUT" 1
mk gap-link-empty-value
rules_headers gap-link-empty-value '200 OK' 0 '' '[]' "${LIVE_PRE}Link:\r\n${LIVE_POST}"
is gap-link-empty-value "$CUT" 1
mk gap-link-empty-value-last
rules_headers gap-link-empty-value-last '200 OK' 0 '' '[]' "${LIVE_PRE}Link: \r\n"
is gap-link-empty-value-last "$CUT" 1
# The same live headers with no Link: no gap (the header walk itself is not what decides).
mk none-live-headers-no-link
rules_headers none-live-headers-no-link '200 OK' 0 '' '[]' "${LIVE_PRE}${LIVE_POST}"
is none-live-headers-no-link 'checks: none' 0
mkplan plan-live-headers-no-link
rules_headers plan-live-headers-no-link '403 Forbidden' 1 "$PLAN_ERR" "$PLAN_BODY" "${LIVE_PRE}${LIVE_POST}"
is plan-live-headers-no-link 'checks: none (no rulesets on this plan)' 4

# The signal bound: a gh exit above 128 or below 0 is an interrupted read; 128 itself and 1..127 are ordinary exits.
# A HUP code file kills the fake gh with SIGHUP (Python sees return code -1).
for rc in 1 127 128; do
    mkplan "plan-rc$rc"
    plan403 | setr "plan-rc$rc" 3 "$rc" "$PLAN_ERR"
    is "plan-rc$rc" 'checks: none (no rulesets on this plan)' 4
done
for rc in 129 130 142 143 255 HUP:-1 TERM:-15 KILL:-9; do
    sig=${rc%%:*} want=${rc#*:}
    mkplan "gap-plan-rc-$sig"
    plan403 | setr "gap-plan-rc-$sig" 3 "$sig" "$PLAN_ERR"
    is "gap-plan-rc-$sig" "gap: read 3 interrupted (gh exit $want)" 1
done
# The bound on reads 1 and 2: the exact line names the interrupted read, not the ordinary failure of that read.
for rc in 129 HUP:-1 TERM:-15; do
    sig=${rc%%:*} want=${rc#*:}
    mk "gap-pr-rc-$sig"
    pr1 ',"statusCheckRollup":[]' | setr "gap-pr-rc-$sig" 1 "$sig" ''
    is "gap-pr-rc-$sig" "gap: read 1 interrupted (gh exit $want)" 1
    mk "gap-branch-rc-$sig"
    http '200 OK' "$B_OK" | setr "gap-branch-rc-$sig" 2 "$sig" ''
    is "gap-branch-rc-$sig" "gap: read 2 interrupted (gh exit $want)" 1
    mk "gap-rules-rc-$sig"
    http '200 OK' '[]' | setr "gap-rules-rc-$sig" 3 "$sig" ''
    is "gap-rules-rc-$sig" "gap: read 3 interrupted (gh exit $want)" 1
done
mk gap-pr-rc128
pr1 ',"statusCheckRollup":[]' | setr gap-pr-rc128 1 128 ''
is gap-pr-rc128 'gap: pr read failed (gh exit 128)' 1
mk gap-branch-rc128
http '200 OK' "$B_OK" | setr gap-branch-rc128 2 128 ''
is gap-branch-rc128 'gap: branch read HTTP 200 (gh exit 128)' 1
mk gap-rules-rc128
http '200 OK' '[]' | setr gap-rules-rc128 3 128 ''
is gap-rules-rc128 'gap: rulesets read HTTP 200 (gh exit 128)' 1

# ---------------------------------------------------------------- gap: the plan 403 with a branch read that is not clean
mkplan gap-plan-protected-true
http '200 OK' "$(br '"protected":true,' "$(rsc '[]' '[]')")" | setr gap-plan-protected-true 2 0 ''
gap gap-plan-protected-true
for p in missing:'' null:'"protected":null,' zero:'"protected":0,' string:'"protected":"false",'; do
    c="gap-plan-protected-${p%%:*}"
    mkplan "$c"
    http '200 OK' "$(br "${p#*:}" "$(rsc '[]' '[]')")" | setr "$c" 2 0 ''
    gap "$c"
done
mkplan gap-plan-contexts
http '200 OK' "$(br '"protected":false,' "$(rsc '[]' '["ci"]')")" | setr gap-plan-contexts 2 0 ''
gap gap-plan-contexts
mkplan gap-plan-checks
http '200 OK' "$(br '"protected":false,' "$(rsc '[{"context":"ci","app_id":null}]' '[]')")" | setr gap-plan-checks 2 0 ''
gap gap-plan-checks

# the plan 403 with a null or missing field of the branch read
mkplan gap-plan-rsc-null
http '200 OK' "$(br '"protected":false,' null)" | setr gap-plan-rsc-null 2 0 ''
gap gap-plan-rsc-null
mkplan gap-plan-contexts-null
http '200 OK' "$(br '"protected":false,' "$(rsc '[]' null)")" | setr gap-plan-contexts-null 2 0 ''
gap gap-plan-contexts-null
mkplan gap-plan-checks-missing
http '200 OK' "$(br '"protected":false,' '{"contexts":[],"enforcement_level":"off"}')" | setr gap-plan-checks-missing 2 0 ''
gap gap-plan-checks-missing

# ---------------------------------------------------------------- gap: statusCheckRollup null, missing or not a list (both paths)
for w in mk mkplan; do
    for r in null:',"statusCheckRollup":null' missing:'' object:',"statusCheckRollup":{}'; do
        c="gap-$w-rollup-${r%%:*}"
        "$w" "$c"
        pr1 "${r#*:}" | setr "$c" 1 0 ''
        gap "$c"
    done
done

# ---------------------------------------------------------------- gap: the branch read's fields (the HTTP 200 rulesets path)
for v in null:'null' missing:''; do
    c="gap-protection-${v%%:*}"
    mk "$c"
    if [ -n "${v#*:}" ]; then body='{"name":"main","protected":false,"protection":null}'; else body='{"name":"main","protected":false}'; fi
    http '200 OK' "$body" | setr "$c" 2 0 ''
    gap "$c"
done
mk gap-rsc-null
http '200 OK' "$(br '"protected":false,' null)" | setr gap-rsc-null 2 0 ''
gap gap-rsc-null
mk gap-rsc-missing
http '200 OK' '{"name":"main","protected":false,"protection":{"enabled":false}}' | setr gap-rsc-missing 2 0 ''
gap gap-rsc-missing
for v in missing null object string; do
    c="gap-contexts-$v"
    mk "$c"
    case $v in
    missing) body=$(br '"protected":false,' '{"checks":[],"enforcement_level":"off"}') ;;
    null) body=$(br '"protected":false,' "$(rsc '[]' null)") ;;
    object) body=$(br '"protected":false,' "$(rsc '[]' '{}')") ;;
    string) body=$(br '"protected":false,' "$(rsc '[]' '""')") ;;
    esac
    http '200 OK' "$body" | setr "$c" 2 0 ''
    gap "$c"
done
mk gap-checks-missing
http '200 OK' "$(br '"protected":false,' '{"contexts":[],"enforcement_level":"off"}')" | setr gap-checks-missing 2 0 ''
gap gap-checks-missing
mk gap-checks-null
http '200 OK' "$(br '"protected":false,' "$(rsc null '[]')")" | setr gap-checks-null 2 0 ''
gap gap-checks-null
mk gap-branch-404
http '404 Not Found' '{"message":"Branch not found ZQX8","status":"404"}' | setr gap-branch-404 2 1 'gh: Branch not found ZQX8 (HTTP 404)'
gap gap-branch-404
mk gap-branch-cut
http '200 OK' '{"name":"main","protected":false,"protection":{"enabled":fal' | setr gap-branch-cut 2 0 ''
gap gap-branch-cut
mk gap-branch-200-gh-exit-1
http '200 OK' "$B_OK" | setr gap-branch-200-gh-exit-1 2 1 ''
gap gap-branch-200-gh-exit-1
mk gap-branch-no-status-line
printf '%s' "$B_OK" | setr gap-branch-no-status-line 2 0 ''
gap gap-branch-no-status-line

# ---------------------------------------------------------------- gap: read 1
mk gap-pr-gh-exit-1
printf '' | setr gap-pr-gh-exit-1 1 1 'GraphQL: Could not resolve to a PullRequest with the number of 7. (repository.pullRequest)'
gap gap-pr-gh-exit-1
mk gap-pr-invalid-json
printf 'not json' | setr gap-pr-invalid-json 1 0 ''
gap gap-pr-invalid-json
mk gap-head-mismatch
pr1 ',"statusCheckRollup":[]' main fedcba9876543210fedcba9876543210fedcba98 | setr gap-head-mismatch 1 0 ''
gap gap-head-mismatch
mk gap-base-mismatch
pr1 ',"statusCheckRollup":[]' develop | setr gap-base-mismatch 1 0 ''
gap gap-base-mismatch
mk gap-url-no-repo
pr1 ',"statusCheckRollup":[]' main "$H" https://github.com/o | setr gap-url-no-repo 1 0 ''
gap gap-url-no-repo

# ---------------------------------------------------------------- bad input (exit 2): no read runs
input bad-no-args
input bad-no-head 7 --base main
input bad-no-base 7 --head "$H"
input bad-sha-short 7 --base main --head 0123456
input bad-sha-41 7 --base main --head "${H}0"
input bad-sha-upper 7 --base main --head 0123456789ABCDEF0123456789abcdef01234567
input bad-sha-not-hex 7 --base main --head 0123456789abcdef0123456789abcdef0123456g
input bad-base-hash 7 --base 'feat#x' --head "$H"
input bad-base-dotdot 7 --base a..b --head "$H"
input bad-base-dash 7 --base -x --head "$H"
input bad-base-slash-start 7 --base /x --head "$H"
input bad-base-slash-end 7 --base x/ --head "$H"
input bad-base-blank 7 --base 'a b' --head "$H"
input bad-base-percent 7 --base 'a%2e' --head "$H"
input bad-base-query 7 --base 'a?b' --head "$H"
input bad-base-at 7 --base 'a@b' --head "$H"
input bad-pr-negative -1 --base main --head "$H"
input bad-pr-word abc --base main --head "$H"

[ "$failed" = 0 ] || fail "$failed case(s) failed"
echo "pr-checks tests: all passed"
