#!/usr/bin/env bash
# skills/security-audit/bin/security-checkpoint over throwaway git repos in a temp dir: no checkpoint (get and resolve
# exit 3), init (the runs dir and the .gitignore), merge of two unit dirs (prefixed ids, summed counts, an uncovered
# unit), set then get, set refused for a path-restricted, an INCOMPLETE and a FAIL run, resolve with an ancestor sha (and its
# provenance line), with --from, the rejects of a tampered checkpoint (malformed sha or date, a future date, a date
# after the commit), the fallback by date when the sha left the history (a squash merge), writes refused
# through a symlinked checkpoint.json or .orch/security, set refused for a last --from after the checkpoint, and the
# fork-point date of a feature-branch run.
# Each case prints `case: <name>` and fails with a line on the first mismatch. Run: bash tests/security-checkpoint.sh
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd -P)
cpt="$root/plugins/junkd/bin/security-checkpoint" # through the plugin root's bin/, the path Claude Code runs it by
command -v jq >/dev/null || { echo "security-checkpoint tests: jq is needed"; exit 1; }

tmp=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$tmp"' EXIT

fail() { echo "security-checkpoint tests: $*" >&2; exit 1; }
case_() { echo "case: $*"; }
run() { set +e; out=$(cd "$repo" && "$cpt" "$@" 2>&1); rc=$?; set -e; }
expect() { [ "$rc" = "$1" ] || fail "$2: exit $rc, want $1 ($out)"; }
g() { git -C "$repo" "$@"; }
# commit <message> <date>: a commit with both dates pinned
commit() {
    echo "$1" >>"$repo/f.txt"; g add f.txt
    GIT_AUTHOR_DATE="$2" GIT_COMMITTER_DATE="$2" g commit -qm "$1"
}
# unit <run dir> <name> <status> <verdict>...: one auditor out dir with a finding per verdict
unit() {
    local d="$1/units/$2" st="$3" name="$2"; shift 3
    mkdir -p "$d"
    local i=0 v
    for v in "$@"; do
        i=$((i + 1))
        jq -cn --arg id "SA-$i" --arg v "$v" '{id: $id, title: "t", verdict: $v,
          severity: (if $v == "confirmed" then "low" else null end), confidence: "high", class: "injection",
          locations: [{file: "a.sh", line: 3}], trace: ["a.sh:1 $1", "a.sh:3 eval"], exploit_scenario: "x",
          existing_controls: "none", fix: "quote it", refuter_note: "holds"}'
    done | jq -s '.' >"$d/findings.json"
    jq -n --slurpfile F "$d/findings.json" --arg st "$st" --arg h "$(g rev-parse HEAD)" --arg u "$name" '{
      scope: {kind: "paths", value: [$u]}, base_sha: null, head_sha: $h, threshold: "high", status: $st,
      counts: {candidates: ($F[0] | length), confirmed: ($F[0] | map(select(.verdict == "confirmed")) | length),
        needs_validation: ($F[0] | map(select(.verdict == "needs_validation")) | length),
        rejected: ($F[0] | map(select(.verdict == "rejected")) | length), hardening: 2},
      refuter_calls: 1, files_reviewed: [$u + "/a.sh", "lib/common.sh"]}
      + (if $st == "incomplete" then {incomplete_reason: "budget hit"} else {} end)' >"$d/run.json"
    printf '# %s report\n' "$name" >"$d/security-auditor.md"
}

bash -n "$root/plugins/junkd/skills/security-audit/bin/security-checkpoint" || fail "bash -n"

repo="$tmp/repo"
mkdir -p "$repo"
g init -q -b main
g config user.email t@example.com; g config user.name t
commit c1 2026-01-01T10:00:00Z
commit c2 2026-01-02T10:00:00Z
c2=$(g rev-parse HEAD)

case_ "no checkpoint"
run get; expect 3 "get without a checkpoint"
run resolve; expect 3 "resolve without a checkpoint"
case "$out" in *"run a full audit, or last with --from <ref>"*) ;; *) fail "no-checkpoint message: $out" ;; esac
run resolve --from HEAD~1; expect 0 "resolve --from"
[ "$out" = "$(g rev-parse HEAD~1) from"$'\n'"provenance: checkpoint.json never committed" ] || fail "resolve --from printed $out"
run resolve --from nope; expect 4 "resolve --from a bad ref"
cd "$tmp" && { set +e; "$cpt" get >/dev/null 2>&1; rc=$?; set -e; } && cd - >/dev/null
[ "$rc" = 2 ] || fail "outside a repo: exit $rc, want 2"

case_ "init: runs dir and .gitignore"
run init; expect 0 "init"
r1=$out
case "$r1" in "$repo/.orch/security/runs/"*"-$(g rev-parse --short HEAD)") ;; *) fail "init printed $r1" ;; esac
[ -d "$r1/units" ] || fail "init made no units/"
[ "$(cat "$repo/.orch/security/.gitignore")" = "runs/" ] || fail ".gitignore: $(cat "$repo/.orch/security/.gitignore")"
run init; expect 0 "second init"
[ "$out" != "$r1" ] || fail "second init reused $r1"
[ "$(grep -c '^runs/$' "$repo/.orch/security/.gitignore")" = 1 ] || fail "init repeated the .gitignore line"
r2=$out
[ -z "$(g status --porcelain --ignored .orch/security/runs | grep -v '^!!')" ] || fail "runs/ is not ignored"

case_ "merge: two units and one not covered"
unit "$r1" api complete confirmed rejected
unit "$r1" cli complete needs_validation
run merge "$r1" --kind repo --value . --threshold high --uncovered docs; expect 0 "merge"
jq -e '[.[].id] == ["api:SA-1", "api:SA-2", "cli:SA-1"]' "$r1/findings.json" >/dev/null || fail "merged ids: $(jq -c '[.[].id]' "$r1/findings.json")"
jq -e --arg h "$c2" '.status == "incomplete" and .incomplete_reason == "not covered: docs" and .head_sha == $h
    and .base_sha == null and .scope == {kind: "repo", value: "."}
    and .counts == {candidates: 3, confirmed: 1, needs_validation: 1, rejected: 1, hardening: 4}
    and .refuter_calls == 2 and .files_reviewed == ["api/a.sh", "cli/a.sh", "lib/common.sh"]
    and .not_covered == ["docs"]' "$r1/run.json" >/dev/null || fail "merged run.json: $(cat "$r1/run.json")"
grep -qx '## api' "$r1/security-audit.md" && grep -qx '# cli report' "$r1/security-audit.md" || fail "security-audit.md: $(cat "$r1/security-audit.md")"
set +e; gate=$("$root/plugins/junkd/bin/security-gate" "$r1"); grc=$?; set -e
[ "$grc" = 2 ] || fail "gate on the merged run: $grc $gate"

case_ "set: refused when INCOMPLETE or path-restricted"
run set "$r1" --mode full; expect 5 "set on an incomplete run"
case "$out" in *"checkpoint not moved: SECURITY: INCOMPLETE (not covered: docs)"*) ;; *) fail "set incomplete message: $out" ;; esac
[ ! -e "$repo/.orch/security/checkpoint.json" ] || fail "an incomplete run wrote the checkpoint"
unit "$r2" all complete confirmed
run merge "$r2" --kind repo --value . --threshold high; expect 0 "merge complete"
jq -e '.status == "complete" and (has("incomplete_reason") | not)' "$r2/run.json" >/dev/null || fail "complete merge: $(cat "$r2/run.json")"
run set "$r2" --mode last --restricted; expect 5 "set on a restricted run"
[ ! -e "$repo/.orch/security/checkpoint.json" ] || fail "a restricted run wrote the checkpoint"
run set "$r2" --mode bogus; expect 2 "set with a bad mode"

case_ "set then get"
run set "$r2" --mode full; expect 0 "set"
case "$out" in *"commit it"*) ;; *) fail "set message: $out" ;; esac
run get; expect 0 "get"
[ "$(jq -c . <<<"$out")" = "{\"sha\":\"$c2\",\"date\":\"2026-01-02T10:00:00Z\",\"mode\":\"full\",\"base\":\"main\"}" ] ||
    fail "get printed $out"
[ "$(g status --porcelain .orch/security)" = "?? .orch/security/" ] || fail "set staged or committed: [$(g status --porcelain .orch/security)]"
run prev "$r2"; expect 0 "prev"
[ "$out" = "$r1" ] || fail "prev printed $out, want $r1"
run prev "$r1"; expect 3 "prev with no earlier run"

case_ "set: gate FAIL leaves the checkpoint unchanged"
run init; rf=$out
unit "$rf" all complete confirmed
run merge "$rf" --kind repo --value . --threshold low; expect 0 "merge for FAIL"
before=$(cat "$repo/.orch/security/checkpoint.json")
run set "$rf" --mode last; expect 5 "set on a FAIL run"
case "$out" in *"checkpoint not moved: SECURITY: FAIL"*) ;; *) fail "set FAIL message: $out" ;; esac
[ "$(cat "$repo/.orch/security/checkpoint.json")" = "$before" ] || fail "a FAIL run moved the checkpoint"

case_ "resume carrying forward needs_validation stays incomplete with files_unread []: gate exits 2 and set leaves the checkpoint unchanged"
run init; rnv=$out
unit "$rnv" resume-1 complete needs_validation
run merge "$rnv" --kind repo --value . --threshold high; expect 0 "merge for resumed needs_validation"
jq '.status = "incomplete" | .incomplete_reason = "carried-forward needs_validation: resume-1:SA-1" | .files_unread = []' "$rnv/run.json" >"$rnv/r.tmp" && mv "$rnv/r.tmp" "$rnv/run.json"
set +e; gate=$("$root/plugins/junkd/bin/security-gate" "$rnv"); grc=$?; set -e
[ "$grc" = 2 ] || fail "gate on resumed needs_validation: $grc $gate"
case "$gate" in "SECURITY: INCOMPLETE (carried-forward needs_validation: resume-1:SA-1)"*"needs_validation=1"*"status=incomplete"*) ;; *) fail "gate resumed needs_validation line: $gate" ;; esac
before=$(cat "$repo/.orch/security/checkpoint.json")
run set "$rnv" --mode full; expect 5 "set on resumed needs_validation"
case "$out" in *"checkpoint not moved: SECURITY: INCOMPLETE (carried-forward needs_validation: resume-1:SA-1)"*) ;; *) fail "set resumed needs_validation message: $out" ;; esac
[ "$(cat "$repo/.orch/security/checkpoint.json")" = "$before" ] || fail "a resumed needs_validation run moved the checkpoint"

case_ "security-audit.md: --resume carrying forward needs_validation stays incomplete"
sa_cmd="$root/plugins/junkd/skills/security-audit/commands/security-audit.md"
grep -Fq 'verdict == "needs_validation"' "$sa_cmd" || fail "security-audit.md missing the --resume needs_validation rule"
grep -Fq 'restore or keep `<run>/run.json`'\''s `status` as' "$sa_cmd" || fail "security-audit.md missing the status restore rule"
grep -Fq 'A resumed run carrying forward `needs_validation` findings stays `incomplete`' "$sa_cmd" || fail "security-audit.md §7 missing the resumed needs_validation clarification"

case_ "resolve: ancestor sha and provenance"
run resolve; expect 0 "resolve ancestor, file not committed"
[ "$out" = "$c2 checkpoint"$'\n'"provenance: checkpoint.json never committed; uncommitted local changes" ] || fail "resolve printed $out"
# The normal flow commits the checkpoint after the audited sha: one commit since the start is no error.
g add .orch/security
GIT_AUTHOR_DATE=2026-01-03T09:00:00Z GIT_COMMITTER_DATE=2026-01-03T09:00:00Z g commit -qm "security checkpoint"
cpc=$(g rev-parse --short HEAD)
commit c3 2026-01-03T10:00:00Z
run resolve; expect 0 "resolve ancestor"
[ "$out" = "$c2 checkpoint"$'\n'"provenance: $cpc t 2026-01-03T09:00:00Z, 1 commit(s) touched checkpoint.json since $(g rev-parse --short "$c2")" ] ||
    fail "resolve with provenance printed $out"
ck="$repo/.orch/security/checkpoint.json"
edit() { jq "$1" "$ck" >"$tmp/c.json" && mv "$tmp/c.json" "$ck"; }
edit '.mode = "last"'
run resolve; expect 0 "resolve with a local edit"
case "$out" in *"; uncommitted local changes") ;; *) fail "local edit not shown: $out" ;; esac

case_ "resolve: a tampered checkpoint is rejected"
for mut in '.date = "2099-01-01T00:00:00Z"' '.date = "2026-01-02T12:00:00Z"' '.sha = "zzz"' '.sha = "1234"' \
    '.date = "2026-01-02"' '.date = "2026-13-45T99:00:00Z"'; do
    g checkout -q -- .orch/security/checkpoint.json
    edit "$mut"
    run resolve; expect 6 "resolve with $mut"
    case "$out" in *"checkpoint rejected: "*"run full, or last --from <ref>") ;; *) fail "reject message for $mut: $out" ;; esac
    [ "$(printf '%s\n' "$out" | wc -l | tr -d ' ')" = 1 ] || fail "a rejected checkpoint printed a ref: $out"
done
g checkout -q -- .orch/security/checkpoint.json

case_ "resolve: fallback by date after a squash merge"
# The checkpoint names a feature-branch commit; the branch is squash-merged into main and deleted.
g checkout -q -b feat
commit f1 2026-01-04T10:00:00Z
f1=$(g rev-parse HEAD)
g checkout -q main
c3=$(g rev-parse HEAD)
GIT_COMMITTER_DATE=2026-01-05T10:00:00Z g merge -q --squash feat >/dev/null
GIT_AUTHOR_DATE=2026-01-05T10:00:00Z GIT_COMMITTER_DATE=2026-01-05T10:00:00Z g commit -qm squash
g branch -q -D feat
g reflog expire --expire=now --all; g gc -q --prune=now
! g cat-file -e "$f1^{commit}" 2>/dev/null || fail "the squashed commit is still in the repo"
jq -n --arg s "$f1" '{sha: $s, date: "2026-01-04T10:00:00Z", mode: "last", base: "main"}' >"$repo/.orch/security/checkpoint.json"
run resolve; expect 0 "resolve fallback"
[ "${out%%$'\n'*}" = "$c3 fallback:main" ] || fail "resolve fallback printed $out, want $c3 fallback:main"
# The date is inclusive: a checkpoint dated exactly at c3 still picks c3.
jq '.date = "2026-01-03T10:00:00Z"' "$repo/.orch/security/checkpoint.json" >"$tmp/c.json" && mv "$tmp/c.json" "$repo/.orch/security/checkpoint.json"
run resolve; expect 0 "resolve fallback, same second"
[ "${out%%$'\n'*}" = "$c3 fallback:main" ] || fail "resolve at the same second printed $out"
# No commit on the base at or before the date: exit 4.
jq '.date = "2025-01-01T00:00:00Z"' "$repo/.orch/security/checkpoint.json" >"$tmp/c.json" && mv "$tmp/c.json" "$repo/.orch/security/checkpoint.json"
run resolve; expect 4 "resolve with nothing before the date"
printf '{"sha": 1}\n' >"$repo/.orch/security/checkpoint.json"
run get; expect 2 "get on an invalid checkpoint"

case_ "writes refused through a symlink"
g checkout -q -- .orch/security/checkpoint.json
before=$(cat "$ck")
mv "$ck" "$tmp/target.json"; ln -s "$tmp/target.json" "$ck"
run set "$r2" --mode full; expect 2 "set through a symlinked checkpoint.json"
case "$out" in *"refused: .orch/security/checkpoint.json is a symlink"*) ;; *) fail "symlinked checkpoint message: $out" ;; esac
[ -L "$ck" ] && [ "$(cat "$tmp/target.json")" = "$before" ] || fail "set wrote through the symlinked checkpoint.json"
rm "$ck"; mv "$tmp/target.json" "$ck"
mv "$repo/.orch/security" "$tmp/moved"; ln -s "$tmp/moved" "$repo/.orch/security"
runs_before=$(ls "$tmp/moved/runs" | wc -l | tr -d ' ')
run init; expect 2 "init through a symlinked .orch/security"
case "$out" in *"refused: .orch/security is a symlink"*) ;; *) fail "symlinked dir message: $out" ;; esac
[ "$(ls "$tmp/moved/runs" | wc -l | tr -d ' ')" = "$runs_before" ] || fail "init wrote through the symlinked .orch/security"
run set "$tmp/moved/runs/$(basename "$r2")" --mode full; expect 2 "set through a symlinked .orch/security"
[ "$(cat "$tmp/moved/checkpoint.json")" = "$before" ] || fail "set wrote through the symlinked .orch/security"
[ -z "$(ls -A "$tmp/moved" | grep '^\.checkpoint\.')" ] || fail "set left a temp file"

case_ "set: default_base from an orch-init config line (comment, CRLF)"
main_repo=$repo
repo="$tmp/repo2"
mkdir -p "$repo"
g init -q -b trunk
g config user.email t@example.com; g config user.name t
commit d1 2026-02-01T10:00:00Z
mkdir -p "$repo/.orch"
printf -- '---\ndefault_base: main        # detected git default branch; --base overrides it\n---\n' >"$repo/.orch/config.md"
run init; expect 0 "init in repo2"; d=$out
unit "$d" all complete
run merge "$d" --kind repo --value . --threshold high; expect 0 "merge in repo2"
run set "$d" --mode full; expect 0 "set with a commented default_base"
[ "$(jq -r .base "$repo/.orch/security/checkpoint.json")" = main ] || fail "base kept the comment: $(cat "$repo/.orch/security/checkpoint.json")"
printf -- '---\r\ndefault_base: "dev" # crlf\r\n---\r\n' >"$repo/.orch/config.md"
run set "$d" --mode full; expect 0 "set with a CRLF config"
[ "$(jq -r .base "$repo/.orch/security/checkpoint.json")" = dev ] || fail "CRLF base: $(cat "$repo/.orch/security/checkpoint.json")"

case_ "set: refused when security-gate cannot run"
mkdir -p "$tmp/nogate"; cp "$root/plugins/junkd/skills/security-audit/bin/security-checkpoint" "$tmp/nogate/"
before=$(cat "$repo/.orch/security/checkpoint.json")
set +e; out=$(cd "$repo" && "$tmp/nogate/security-checkpoint" set "$d" --mode full 2>&1); rc=$?; set -e
expect 5 "set without a security-gate beside it"
[ "$(cat "$repo/.orch/security/checkpoint.json")" = "$before" ] || fail "set moved the checkpoint with no gate"

case_ "init: a .gitignore without a trailing newline"
printf 'foo' >"$repo/.orch/security/.gitignore"
run init; expect 0 "init after a hand-edited .gitignore"
[ "$(cat "$repo/.orch/security/.gitignore")" = "foo"$'\n'"runs/" ] || fail ".gitignore: $(cat "$repo/.orch/security/.gitignore")"

case_ "resolve: merge-base when the audited commit is kept but off HEAD (squash merge, branch kept)"
# trunk c1; feat f1 (11:00) audited; B (10:30) lands on trunk, not in f1; feat is squash-merged as Q.
g checkout -q -b feat
commit f1 2026-02-02T11:00:00Z; f1=$(g rev-parse HEAD)
g checkout -q trunk
commit B 2026-02-02T10:30:00Z
GIT_COMMITTER_DATE=2026-02-02T13:00:00Z g merge -q --squash feat >/dev/null 2>&1 || true
g checkout -q feat -- f.txt 2>/dev/null || true; g add -A f.txt
GIT_AUTHOR_DATE=2026-02-02T13:00:00Z GIT_COMMITTER_DATE=2026-02-02T13:00:00Z g commit -qm Q
jq -n --arg s "$f1" '{sha: $s, date: "2026-02-02T11:00:00Z", mode: "last", base: "trunk"}' >"$repo/.orch/security/checkpoint.json"
run resolve; expect 0 "resolve with the audited commit off HEAD"
[ "${out%%$'\n'*}" = "$(g merge-base "$f1" HEAD) merge-base" ] || fail "resolve printed $out, want the merge-base"

case_ "set: a last --from after the checkpoint leaves it unchanged; at or before it moves it"
repo="$tmp/repo3"
mkdir -p "$repo"
g init -q -b main
g config user.email t@example.com; g config user.name t
for i in 1 2 3 4 5; do commit "e$i" "2026-03-0${i}T10:00:00Z"; done
e1=$(g rev-parse HEAD~4) e2=$(g rev-parse HEAD~3) e5=$(g rev-parse HEAD)
mkdir -p "$repo/.orch/security"
jq -n --arg s "$e2" '{sha: $s, date: "2026-03-02T10:00:00Z", mode: "full", base: "main"}' >"$repo/.orch/security/checkpoint.json"
before=$(cat "$repo/.orch/security/checkpoint.json")
run init; expect 0 "init in repo3"; d=$out
unit "$d" all complete
run merge "$d" --kind diff --value "HEAD~1...HEAD" --base "$(g rev-parse HEAD~1)" --threshold high; expect 0 "merge from HEAD~1"
run set "$d" --mode last; expect 5 "set with --from after the checkpoint"
case "$out" in *"checkpoint not moved: the audited range starts at "*"after the checkpoint ${e2:0:12}"*) ;; *) fail "late --from message: $out" ;; esac
[ "$(cat "$repo/.orch/security/checkpoint.json")" = "$before" ] || fail "a --from after the checkpoint moved it"
for b in "$e2" "$e1"; do
    printf '%s\n' "$before" >"$repo/.orch/security/checkpoint.json"
    run merge "$d" --kind diff --value "$b...HEAD" --base "$b" --threshold high; expect 0 "merge from $b"
    run set "$d" --mode last; expect 0 "set with --from at or before the checkpoint ($b)"
    [ "$(jq -r .sha "$repo/.orch/security/checkpoint.json")" = "$e5" ] || fail "--from $b did not move the checkpoint"
done

case_ "set: a feature-branch run records its fork point, so a base commit landed meanwhile is in the next last range"
repo="$tmp/repo4"
mkdir -p "$repo"
g init -q -b main
g config user.email t@example.com; g config user.name t
commit k1 2026-04-01T10:00:00Z; k1=$(g rev-parse HEAD)
g checkout -q -b feat
commit k2 2026-04-03T10:00:00Z; k2=$(g rev-parse HEAD)
g checkout -q main
echo m >"$repo/m.txt"; g add m.txt
GIT_AUTHOR_DATE=2026-04-02T10:00:00Z GIT_COMMITTER_DATE=2026-04-02T10:00:00Z g commit -qm M1
g checkout -q feat
mkdir -p "$repo/.orch"; printf -- '---\ndefault_base: main\n---\n' >"$repo/.orch/config.md"
run init; expect 0 "init in repo4"; d=$out
unit "$d" all complete
run merge "$d" --kind repo --value . --threshold high; expect 0 "merge on feat"
run set "$d" --mode full; expect 0 "set on feat"
jq -e --arg s "$k2" '.sha == $s and .date == "2026-04-01T10:00:00Z" and .base == "main"' "$repo/.orch/security/checkpoint.json" >/dev/null ||
    fail "feature checkpoint: $(cat "$repo/.orch/security/checkpoint.json")"
run resolve; expect 0 "resolve on feat with the fork-point date"
[ "${out%%$'\n'*}" = "$k2 checkpoint" ] || fail "resolve on feat printed $out"
g checkout -q main
GIT_COMMITTER_DATE=2026-04-04T10:00:00Z g merge -q --squash feat >/dev/null 2>&1
GIT_AUTHOR_DATE=2026-04-04T10:00:00Z GIT_COMMITTER_DATE=2026-04-04T10:00:00Z g commit -qm squash
g branch -q -D feat
g reflog expire --expire=now --all; g gc -q --prune=now
! g cat-file -e "$k2^{commit}" 2>/dev/null || fail "the squashed commit is still in repo4"
run resolve; expect 0 "resolve after the squash"
[ "${out%%$'\n'*}" = "$k1 fallback:main" ] || fail "resolve after the squash printed $out, want $k1 fallback:main"
g diff --name-only "$k1...HEAD" | grep -qx m.txt || fail "M1 is not in the next last range"
repo=$main_repo

case_ "usage"
run; expect 2 "no subcommand"
run merge "$r2" --kind pr --value . --threshold high; expect 2 "merge with a bad kind"

echo "security-checkpoint tests: all passed"
