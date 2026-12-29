#!/usr/bin/env bash
# /junkd:direction spec-pinning tests: the split rule (threshold, how to split, small-file single pass), the
# requirement index made separately from the scoring passes, the index-versus-rows comparison in the completeness
# check, and the report's Passes table. These pin the spec prose, not code; each check names the sentence it expects.
# Run: bash tests/direction.sh (tests/smoke.sh runs it too).
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
direction_md="$root/plugins/junkd/skills/direction/commands/direction.md"

fail() { echo "direction tests: $*" >&2; exit 1; }
case_() { echo "case: $*"; }
# needle <heading> <text>: the text sits between that heading and the next heading of its level (a line in a fenced
# block is no heading).
needle() {
    awk -v h="$2" -v n="$3" '
        /^```/ { fence = !fence }
        $0 == h && !fence { on = 1; lvl = index($0, " "); next }
        on && !fence && /^#+ / && index($0, " ") <= lvl { on = 0 }
        on && index($0, n) { found = 1 }
        END { exit !found }' "$1" || fail "direction.md section '$2' lacks: $3"
}

# ---------------------------------------------------------------- AC1/AC2/AC4: the split rule
case_ "split rule"
needle "$direction_md" '## 3. One pass per spec file' 'A spec file of 200 lines or fewer runs as one pass, as before.'
needle "$direction_md" '## 3. One pass per spec file' 'A longer spec file is split into several passes: one pass per `##` heading, each pass told the heading'"'"'s line range (from the heading line to the line before the next `##` heading, or EOF for the last).'
needle "$direction_md" '## 3. One pass per spec file' 'Any lines before the first `##` heading form the first range (line 1 to the line before the first `##` heading).'
needle "$direction_md" '## 3. One pass per spec file' 'A spec file with no `##` headings, or any section longer than 200 lines, is split into contiguous non-overlapping line ranges of at most 200 lines.'
needle "$direction_md" '## 3. One pass per spec file' 'The ranges cover the whole file from line 1 to EOF with no gaps and no overlap, and each pass is told its range.'
needle "$direction_md" '## 3. One pass per spec file' 'The threshold of 200 lines exists because beyond it a single agent pass cannot hold every requirement row of a large spec reliably.'
needle "$direction_md" '## 3. One pass per spec file' 'Spawn one read-only agent per pass — one pass for a spec file of 200 lines or fewer, one per range for a split spec file — all in parallel.'
needle "$direction_md" '## 3. One pass per spec file' "Brief each one with: the spec file's path, its line range (when split),"

# ---------------------------------------------------------------- AC3: the requirement index
case_ "requirement index"
needle "$direction_md" '## 3. One pass per spec file' 'Before the scoring passes, build a requirement index of the spec file on its own: one row per requirement, each with its line number in the file.'
needle "$direction_md" '## 3. One pass per spec file' 'The index is made without reading any code and before any scoring pass starts.'

# ---------------------------------------------------------------- AC3: the index comparison in the completeness check
case_ "completeness check compares against the index"
needle "$direction_md" '### Completeness check' 'After each spec pass returns, compare the merged rows of all passes against the requirement index one to one: every index row must appear exactly once in the merged rows, by line.'
needle "$direction_md" '### Completeness check' 'A mismatch — a missing row, a duplicate, or multiple multi-part requirements merged into a single row — triggers one fresh read-only agent'
needle "$direction_md" '### Completeness check' 'scoped strictly to the missing or merged rows, and its rows are merged back into the spec'"'"'s table in file order before §4.'

# ---------------------------------------------------------------- AC5: the report's Passes table
case_ "report Passes table"
needle "$direction_md" '## 5. The report' '## Passes'
needle "$direction_md" '## 5. The report' '| Spec | Passes | Index rows | Returned rows |'
needle "$direction_md" '## 5. The report' 'The Passes table states, per spec file, the number of passes that ran, the number of rows in the requirement index, and the number of rows returned by the passes; index rows and returned rows must match.'

echo "direction tests passed"
