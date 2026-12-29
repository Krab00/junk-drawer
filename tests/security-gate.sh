#!/usr/bin/env bash
# bin/security-gate, the pass/fail of a security-auditor run: fixture findings.json + run.json pairs written inline
# (pass, fail at the threshold, a confirmed finding below it, needs_validation only, an incomplete run, malformed
# and missing files, counts that do not match, a --threshold override) → the one output line and the exit code.
# Each case prints `case: <name>` and fails with a line on the first mismatch. Run: bash tests/security-gate.sh
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd -P)
gate="$root/plugins/junkd/bin/security-gate" # through the plugin root's bin/, the path a caller runs it by
command -v jq >/dev/null || { echo "security-gate tests: jq is needed"; exit 1; }

tmp=$(cd "$(mktemp -d)" && pwd -P) # the physical path: a TMPDIR ending in `/` gives mktemp a `//`
trap 'rm -rf "$tmp"' EXIT

fail() { echo "security-gate tests: $*" >&2; exit 1; }
case_() { echo "case: $*"; }

# finding <id> <verdict> <severity|null>: one valid record
finding() {
    jq -cn --arg id "$1" --arg v "$2" --argjson s "$3" '{id: $id, title: "t \($id)", verdict: $v, severity: $s,
      confidence: "high", class: "injection", locations: [{file: "src/a.js", line: 12}],
      trace: ["src/a.js:3 req.query.q", "src/a.js:12 exec(q)"], exploit_scenario: "GET /?q=;id runs id",
      existing_controls: "none", fix: "pass argv, not a shell string", refuter_note: "trace holds"}'
}
# fixture <name> <status> <threshold> <finding>...: a dir with findings.json and a run.json whose counts match
fixture() {
    local d="$tmp/$1" status="$2" thr="$3"; shift 3
    mkdir -p "$d"
    printf '%s\n' "$@" | jq -s '.' >"$d/findings.json"
    jq -n --slurpfile F "$d/findings.json" --arg st "$status" --arg t "$thr" '{
      scope: {kind: "diff", value: "main...feat"}, base_sha: "aaaa", head_sha: "bbbb", threshold: $t, status: $st,
      counts: {candidates: ($F[0] | length), confirmed: ($F[0] | map(select(.verdict == "confirmed")) | length),
        needs_validation: ($F[0] | map(select(.verdict == "needs_validation")) | length),
        rejected: ($F[0] | map(select(.verdict == "rejected")) | length), hardening: 0},
      files_reviewed: ["src/a.js"]}
      + (if $st == "incomplete" then {incomplete_reason: "budget hit: 2 files unreviewed"} else {} end)' >"$d/run.json"
    printf '%s' "$d"
}
# run <dir> [args]: sets out and rc
run() { set +e; out=$("$gate" "$@" 2>&1); rc=$?; set -e; }
expect() { # <rc> <line prefix> <what>
    [ "$rc" = "$1" ] || fail "$3: exit $rc, want $1 ($out)"
    case "$out" in "$2"*) ;; *) fail "$3: got '$out', want a line starting '$2'" ;; esac
    [ "$(printf '%s\n' "$out" | wc -l | tr -d ' ')" = 1 ] || fail "$3: more than one line: $out"
}

bash -n "$gate" || fail "bash -n"

case_ "pass: no findings"
d=$(fixture pass complete high)
printf '[]\n' >"$d/findings.json"
run "$d"; expect 0 "SECURITY: PASS" "pass"
case "$out" in *"confirmed=0 (>=high: 0) needs_validation=0 rejected=0 status=complete dir=$d") ;; *) fail "pass line: $out" ;; esac

case_ "pass: rejected findings only"
d=$(fixture rejected complete high "$(finding R1 rejected null)")
run "$d"; expect 0 "SECURITY: PASS" "rejected only"
case "$out" in *"rejected=1"*) ;; *) fail "rejected not counted: $out" ;; esac

case_ "fail: confirmed at the threshold"
d=$(fixture fail complete high "$(finding F1 confirmed '"high"')" "$(finding F2 confirmed '"low"')")
run "$d"; expect 1 "SECURITY: FAIL" "at threshold"
case "$out" in *"confirmed=2 (>=high: 1)"*) ;; *) fail "fail counts: $out" ;; esac

case_ "fail: confirmed above the threshold"
d=$(fixture above complete medium "$(finding F1 confirmed '"critical"')")
run "$d"; expect 1 "SECURITY: FAIL" "above threshold"

case_ "pass: confirmed below the threshold"
d=$(fixture below complete high "$(finding B1 confirmed '"medium"')")
run "$d"; expect 0 "SECURITY: PASS" "below threshold"
case "$out" in *"confirmed=1 (>=high: 0)"*) ;; *) fail "below counts: $out" ;; esac

case_ "--threshold overrides run.json"
run "$d" --threshold medium; expect 1 "SECURITY: FAIL" "override to medium"
run "$d" --threshold urgent; expect 2 "SECURITY: INCOMPLETE (bad --threshold urgent)" "bad override"

case_ "pass: needs_validation only, counted"
d=$(fixture nv complete low "$(finding N1 needs_validation null)" "$(finding N2 needs_validation null)")
run "$d"; expect 0 "SECURITY: PASS" "needs_validation only"
case "$out" in *"needs_validation=2"*) ;; *) fail "needs_validation not counted: $out" ;; esac

case_ "incomplete: run status"
d=$(fixture inc incomplete high "$(finding B1 confirmed '"low"')")
run "$d"; expect 2 "SECURITY: INCOMPLETE (budget hit: 2 files unreviewed)" "incomplete run"

case_ "fail wins over an incomplete run"
d=$(fixture incfail incomplete high "$(finding F1 confirmed '"high"')")
run "$d"; expect 1 "SECURITY: FAIL" "incomplete with a confirmed high"
case "$out" in *"status=incomplete"*) ;; *) fail "status not shown: $out" ;; esac

case_ "incomplete: missing files"
run "$tmp/nowhere"; expect 2 "SECURITY: INCOMPLETE (findings.json missing)" "missing dir"
d=$(fixture norun complete high); rm "$d/run.json"
run "$d"; expect 2 "SECURITY: INCOMPLETE (run.json missing)" "missing run.json"

case_ "incomplete: malformed"
d=$(fixture notjson complete high); printf '[{' >"$d/findings.json"
run "$d"; expect 2 "SECURITY: INCOMPLETE (findings.json is not JSON)" "not JSON"
d=$(fixture obj complete high); printf '{}\n' >"$d/findings.json"
run "$d"; expect 2 "SECURITY: INCOMPLETE (invalid: findings.json: not an array)" "not an array"
# shape breaks that must never reach FAIL or PASS, each against an otherwise valid confirmed-high fixture
for mut in 'del(.[0].trace)' '.[0].verdict = "maybe"' '.[0].severity = "severe"' '.[0].severity = null' \
    '.[0].confidence = "sure"' '.[0].class = "xss"' '.[0].locations = []' '.[0].locations[0].line = 0' \
    '.[0].trace = []' '.[0].fix = 3' '.[1] = .[0]' '.[0].id = ""' '.[0] = 3' '.[0].locations = "a:1"'; do
    d=$(fixture mut complete high "$(finding M1 confirmed '"high"')" "$(finding M2 rejected null)")
    jq "$mut" "$d/findings.json" >"$d/f.tmp" && mv "$d/f.tmp" "$d/findings.json"
    run "$d"; expect 2 "SECURITY: INCOMPLETE (invalid: " "findings mutation $mut"
done
d=$(fixture nvsev complete high "$(finding N1 needs_validation '"high"')")
run "$d"; expect 2 "SECURITY: INCOMPLETE (invalid: findings[0]: needs_validation carries no severity" "needs_validation severity"
for mut in 'del(.status)' '.status = "done"' '.threshold = "urgent"' '.scope.kind = "pr"' '.base_sha = null' \
    '.head_sha = ""' '.files_reviewed = "src/a.js"' '.counts.confirmed = 0' 'del(.counts)' '[.]' '.scope = "x"' \
    '.counts.candidates = 0' '.counts.candidates = 5' 'del(.counts.hardening)' '.counts.hardening = -1'; do
    d=$(fixture rmut complete high "$(finding M1 confirmed '"high"')")
    jq "$mut" "$d/run.json" >"$d/r.tmp" && mv "$d/r.tmp" "$d/run.json"
    run "$d"; expect 2 "SECURITY: INCOMPLETE (invalid: " "run mutation $mut"
done
# a paths or repo scope needs no base_sha
d=$(fixture repo complete high)
jq '.scope = {kind: "repo", value: "."} | .base_sha = null' "$d/run.json" >"$d/r.tmp" && mv "$d/r.tmp" "$d/run.json"
run "$d"; expect 0 "SECURITY: PASS" "repo scope without base_sha"

case_ "several JSON values in one file: never judged by the first"
d=$(fixture multi complete high "$(finding X1 confirmed '"critical"')")
{ printf '[]\n'; cat "$d/findings.json"; } >"$d/f.tmp" && mv "$d/f.tmp" "$d/findings.json"
# run.json counts the first value only (an empty array), so a first-value-only read would PASS with a critical in the file
jq '.counts |= with_entries(.value = 0)' "$d/run.json" >"$d/r.tmp" && mv "$d/r.tmp" "$d/run.json"
run "$d"; expect 2 "SECURITY: INCOMPLETE (findings.json holds more than one JSON value)" "two findings documents"
d=$(fixture multir complete high)
cat "$d/run.json" "$d/run.json" >"$d/r.tmp" && mv "$d/r.tmp" "$d/run.json"
run "$d"; expect 2 "SECURITY: INCOMPLETE (run.json holds more than one JSON value)" "two run documents"
d=$(fixture empty complete high); : >"$d/findings.json"
run "$d"; expect 2 "SECURITY: INCOMPLETE (invalid: findings.json: not an array)" "an empty findings.json"

case_ "an incomplete_reason with a newline stays one line"
d=$(fixture nl incomplete high)
jq '.incomplete_reason = "two\nlines"' "$d/run.json" >"$d/r.tmp" && mv "$d/r.tmp" "$d/run.json"
run "$d"; expect 2 "SECURITY: INCOMPLETE (two lines)" "newline in the reason"

case_ "files_unread: accepted on incomplete and empty/omitted on complete; malformed or contradictory rejected"
# incomplete with valid files_unread (verdict stays INCOMPLETE, exit 2)
d=$(fixture unread_inc incomplete high "$(finding B1 confirmed '"low"')")
jq '.files_unread = ["src/b.ts", "src/c.ts"]' "$d/run.json" >"$d/r.tmp" && mv "$d/r.tmp" "$d/run.json"
run "$d"; expect 2 "SECURITY: INCOMPLETE (budget hit: 2 files unreviewed)" "incomplete with valid files_unread"
case "$out" in *"confirmed=1 (>=high: 0) needs_validation=0 rejected=0 status=incomplete dir=$d") ;; *) fail "incomplete files_unread line: $out" ;; esac

# incomplete with valid files_unread and confirmed high -> FAIL still wins over incomplete
d=$(fixture unread_fail incomplete high "$(finding F1 confirmed '"high"')")
jq '.files_unread = ["src/b.ts"]' "$d/run.json" >"$d/r.tmp" && mv "$d/r.tmp" "$d/run.json"
run "$d"; expect 1 "SECURITY: FAIL" "incomplete with files_unread and confirmed high"
case "$out" in *"confirmed=1 (>=high: 1) needs_validation=0 rejected=0 status=incomplete dir=$d") ;; *) fail "fail with files_unread line: $out" ;; esac

# incomplete with empty files_unread (e.g. unrefuted candidate)
d=$(fixture unread_inc_empty incomplete high)
jq '.files_unread = []' "$d/run.json" >"$d/r.tmp" && mv "$d/r.tmp" "$d/run.json"
run "$d"; expect 2 "SECURITY: INCOMPLETE (budget hit: 2 files unreviewed)" "incomplete with empty files_unread"

# incomplete with empty files_unread and a carried-forward needs_validation finding -> INCOMPLETE (exit 2)
d=$(fixture unread_nv incomplete high "$(finding N1 needs_validation null)")
jq '.files_unread = [] | .incomplete_reason = "carried-forward needs_validation: N1"' "$d/run.json" >"$d/r.tmp" && mv "$d/r.tmp" "$d/run.json"
run "$d"; expect 2 "SECURITY: INCOMPLETE (carried-forward needs_validation: N1)" "incomplete with empty files_unread and needs_validation"
case "$out" in *"needs_validation=1"*"status=incomplete"*) ;; *) fail "incomplete needs_validation line: $out" ;; esac

# complete with empty files_unread -> PASS
d=$(fixture unread_cmp_empty complete high)
jq '.files_unread = []' "$d/run.json" >"$d/r.tmp" && mv "$d/r.tmp" "$d/run.json"
run "$d"; expect 0 "SECURITY: PASS" "complete with empty files_unread"
case "$out" in *"confirmed=0 (>=high: 0) needs_validation=0 rejected=0 status=complete dir=$d") ;; *) fail "complete empty files_unread line: $out" ;; esac

# complete with files_unread omitted -> PASS (existing shape)
d=$(fixture unread_cmp_omit complete high)
jq -e 'has("files_unread") | not' "$d/run.json" >/dev/null || fail "fixture unexpectedly set files_unread"
run "$d"; expect 0 "SECURITY: PASS" "complete with files_unread omitted"

# complete with non-empty files_unread -> invalid (never PASS or FAIL)
d=$(fixture unread_cmp_nonempty complete high)
jq '.files_unread = ["src/b.ts"]' "$d/run.json" >"$d/r.tmp" && mv "$d/r.tmp" "$d/run.json"
run "$d"; expect 2 "SECURITY: INCOMPLETE (invalid: run.json: status cannot be complete when files_unread is non-empty)" "complete with non-empty files_unread"

d=$(fixture unread_cmp_high complete high "$(finding F1 confirmed '"high"')")
jq '.files_unread = ["src/b.ts"]' "$d/run.json" >"$d/r.tmp" && mv "$d/r.tmp" "$d/run.json"
run "$d"; expect 2 "SECURITY: INCOMPLETE (invalid: run.json: status cannot be complete when files_unread is non-empty)" "complete with non-empty files_unread and confirmed high"

# malformed files_unread values (on both incomplete and complete runs)
for bad in '"src/b.ts"' 'null' '{}' '[123]' '[""]' '["src/b.ts", ""]'; do
    for st in incomplete complete; do
        d=$(fixture "unread_bad_${st}_$$" "$st" high)
        jq ".files_unread = $bad" "$d/run.json" >"$d/r.tmp" && mv "$d/r.tmp" "$d/run.json"
        run "$d"; expect 2 "SECURITY: INCOMPLETE (invalid: run.json: files_unread must be an array of non-empty strings)" "files_unread=$bad on $st"
        rm -rf "$d"
    done
done

case_ "usage"
run; expect 2 "usage: security-gate" "no args"
run "$d" "$d"; expect 2 "usage: security-gate" "two dirs"

echo "security-gate tests: all passed"
