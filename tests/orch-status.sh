#!/usr/bin/env bash
# bin/orch-status, the shell writer of the orch dashboard's status.js: a fixture task store (todo, done with a block
# list of deps, in_progress with CRLF and two verification rounds, no frontmatter, an `_notes.md`, an unreadable
# file) and agent records → status.js parsed by node; the window clamp; the atomic write; the store found from
# a task worktree; the default folder (host-lib's jd_hash8 of the toplevel); --sample; --open with stub openers; no jq
# (the fallback file); a bad flag; the same store through hooks/dashboard.ts (parity); the write through an mv spy and a
# refusing mv; the usage endpoint through stub security/curl; a failing jq. Never the network: ORCH_STATUS_NO_USAGE=1
# (the usage cases stub curl). Run: bash tests/orch-status.sh
set -u

repo=$(cd "$(dirname "$0")/.." && pwd -P)
junkd="$repo/plugins/junkd"
bin="$junkd/bin/orch-status"
command -v node >/dev/null || { echo "orch-status tests: node is needed"; exit 1; }
command -v jq >/dev/null || { echo "orch-status tests: jq is needed"; exit 1; }

tmp=$(cd "$(mktemp -d)" && pwd -P)
trap 'chmod -R u+rwx "$tmp" 2>/dev/null; rm -rf "$tmp"' EXIT
export HOME="$tmp/home" CLAUDE_CONFIG_DIR="$tmp/cfg" ORCH_STATUS_NO_USAGE=1 ORCH_NOW_MS=1800000000000
unset CODEX_THREAD_ID CODEX_HOME ORCH_SESSION ORCH_DASHBOARD_WINDOW_H JD_HOST JD_DATA JUNK_DRAWER_RUNTIME \
  CLAUDECODE CLAUDE_PLUGIN_ROOT RELAY_SOCK RELAY_STATE_DIR RELAY_HOME JUNK_DRAWER_HOME \
  ANTIGRAVITY_AGENT ANTIGRAVITY_CONVERSATION_ID ANTIGRAVITY_TRAJECTORY_ID ANTIGRAVITY_APP_DATA_DIR \
  ANTIGRAVITY_LS_ADDRESS ANTIGRAVITY_CLI_ALIAS ANTIGRAVITY_SOURCE_METADATA PLUGIN_DATA SSH_CONNECTION SSH_TTY
mkdir -p "$HOME" "$CLAUDE_CONFIG_DIR"

pass=0 fails=0
ok() { if [ "$1" = 0 ]; then pass=$((pass + 1)); else fails=$((fails + 1)); echo "FAIL: $2"; fi; }
check() { local what="$1"; shift; "$@" >/dev/null 2>&1; ok $? "$what"; }
# js <status.js> <expression>: the expression over S (the parsed status) is true
js() {
  node -e '
    const t = require("fs").readFileSync(process.argv[1], "utf8")
    const m = /^window\.ORCH = ([\s\S]*);\n$/.exec(t)
    if (!m) process.exit(3)
    const S = JSON.parse(m[1])
    process.exit(eval(process.argv[2]) ? 0 : 1)' "$1" "$2"
}
expect() { js "$1" "$2"; ok $? "$3 ($2)"; }

# ---------------------------------------------------------------- the fixture
proj="$tmp/proj"
mkdir -p "$proj/.orch/tasks"
git -C "$proj" init -q -b main
git -C "$proj" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
printf -- '---\ntasks_dir: .orch/tasks\n---\n' >"$proj/.orch/config.md"
T="$proj/.orch/tasks"
printf -- '---\nid: T1\ntitle: "first task"\nstatus: todo\ndeps: []\n---\n\nbody\n' >"$T/T1.md"
printf -- '---\nid: T2\ntitle: second\nstatus: done   # finished\ndeps:\n  - T1\n  - "T0"\n---\n' >"$T/T2.md"
# an `Item` header with the verdict in the middle, and a row above the header that is not counted
printf '\n## Verification round 1\n\n| AC7 above | PASS |\n\n| Item | Verdict | Evidence |\n|---|---|---|\n| AC1 a | FAIL | PASS later |\n| AC2 b | PASS | FAIL before |\n' >>"$T/T2.md"
{
  printf -- '---\nid: T10\ntitle: tenth\nstatus: in_progress\ndeps: [T1, T2]\n---\n\n'
  printf '## Verification round 1\n\n| Criterion | Evidence | Verdict |\n|---|---|---|\n| AC1 old | x | FAIL |\n\n'
  printf '## Verification round 2\n\n| Criterion | Evidence | Verdict |\n| :--- | --- | ---: |\n'
  printf '| AC1 builds | ok | PASS |\n| AC2 parses | no | FAIL |\n| AC3 opens | no | fail: crash |\n'
  printf '| AC4 looks | ? | PM-REVIEW |\n| ACX1 extra | ok | pass |\n| ACX2 more | no | FAIL |\n| Note row | - | PASS |\n\n'
  printf '## After\n\n| Criterion | Verdict |\n|---|---|\n| AC9 later | FAIL |\n'
} | sed 's/$/\r/' >"$T/T10.md"
printf 'no frontmatter here\n' >"$T/T3.md"
printf -- '---\nid: N1\nstatus: todo\n---\n' >"$T/_notes.md"
printf -- '---\nid: T4\nstatus: todo\n---\n' >"$T/T4.md"
chmod 000 "$T/T4.md"
mkdir -p "$CLAUDE_CONFIG_DIR/junkd/orch/_agents/aa-old" "$CLAUDE_CONFIG_DIR/junkd/orch/_agents/sid-new"
printf '{"type":"x:old","tokens":1}\n' >"$CLAUDE_CONFIG_DIR/junkd/orch/_agents/aa-old/old.json"
printf '{"type":"junkd:implementer","tokens":148213}\n' >"$CLAUDE_CONFIG_DIR/junkd/orch/_agents/sid-new/impl-T10.json"
printf '{"type":"verify-coordinator","tokens":512}\n' >"$CLAUDE_CONFIG_DIR/junkd/orch/_agents/sid-new/ver.json"
printf '{"type":"orch:test-planner","tokens":null}\n' >"$CLAUDE_CONFIG_DIR/junkd/orch/_agents/sid-new/tp.json"
printf 'not json\n' >"$CLAUDE_CONFIG_DIR/junkd/orch/_agents/sid-new/bad.json"
touch -t 202601010000 "$CLAUDE_CONFIG_DIR/junkd/orch/_agents/aa-old"
touch -t 202602010000 "$CLAUDE_CONFIG_DIR/junkd/orch/_agents/sid-new"

# ---------------------------------------------------------------- the status
o1="$tmp/out1"
printed=$(cd "$proj" && "$bin" --out "$o1" 2>"$tmp/err1"); rc=$?
ok "$rc" "exit 0 with an unreadable task file"
[ "$printed" = "$o1/status.js" ]; ok $? "prints the written path ($printed)"
S="$o1/status.js"
expect "$S" 'S.mock === false && S.generatedAt === 1800000000000' "mock and the clock"
expect "$S" 'S.repo === "proj" && S.branch === "main"' "repo and branch"
expect "$S" 'S.window.end === S.generatedAt && S.window.end - S.window.start === 24 * 3600000' "a 24 h window"
if [ "$(id -u)" != 0 ]; then
  expect "$S" 'JSON.stringify(S.tasks.map(t => t.id)) === JSON.stringify(["T1", "T2", "T10"])' "task ids in the numeric order, no _notes, no file without frontmatter, no unreadable file"
else
  echo "skip: running as root, the unreadable file reads"
fi
expect "$S" 'S.tasks[0].column === "todo" && S.tasks[1].column === "done" && S.tasks[2].column === "in_progress"' "columns"
expect "$S" 'S.tasks[0].title === "first task" && S.tasks[2].title === "tenth"' "titles (quotes stripped, CRLF)"
expect "$S" '!("deps" in S.tasks[0]) && JSON.stringify(S.tasks[1].deps) === "[\"T1\",\"T0\"]" && JSON.stringify(S.tasks[2].deps) === "[\"T1\",\"T2\"]"' "deps: [] is none, a block list, an inline list"
expect "$S" '!("round" in S.tasks[0]) && !("ac" in S.tasks[0]) && !("acx" in S.tasks[0]) && !("note" in S.tasks[0])' "no table: no round, ac, acx or note"
expect "$S" 'S.tasks[1].round === 1 && JSON.stringify(S.tasks[1].ac) === "[1,2]" && !("acx" in S.tasks[1]) && S.tasks[1].note === "round 1: FAIL: AC1"' "an Item header, the Verdict column found by name"
expect "$S" 'S.tasks[2].round === 2' "the last round"
expect "$S" 'JSON.stringify(S.tasks[2].ac) === "[1,4]"' "ac [pass, total] of round 2"
expect "$S" 'JSON.stringify(S.tasks[2].acx) === "[1,2]"' "acx [pass, total]"
expect "$S" 'S.tasks[2].note === "round 2: FAIL: AC2, AC3, ACX2 · PM-REVIEW: AC4"' "the note"
expect "$S" 'S.agents.length === 3 && S.agents.every(a => a.model === "—" && a.status === "done" && a.lastCallSec === null)' "agents of the newest session (not the first by name), the bad record skipped"
expect "$S" 'JSON.stringify(S.agents.find(a => a.name === "impl-T10")) === JSON.stringify({name: "impl-T10", role: "implementer", model: "—", status: "done", lastCallSec: null, ctx: "148k"})' "an agent: role after the colon, ctx 148k"
expect "$S" 'S.agents.find(a => a.name === "ver").ctx === "512" && S.agents.find(a => a.name === "ver").role === "verify-coordinator" && S.agents.find(a => a.name === "tp").ctx === "—"' "ctx under 1000 and unknown"
expect "$S" 'JSON.stringify(S.events) === "[]" && JSON.stringify(S.usage) === "{}" && JSON.stringify(S.watchdog) === "{}"' "events, usage, watchdog"
[ -z "$(ls -A "$o1" | grep -F .tmp)" ]; ok $? "no .tmp left"
[ "$(ls -A "$o1")" = status.js ]; ok $? "only status.js written without --open"

# ORCH_SESSION picks the folder
(cd "$proj" && ORCH_SESSION=aa-old "$bin" --out "$tmp/out-sid" >/dev/null 2>&1)
expect "$tmp/out-sid/status.js" 'S.agents.length === 1 && S.agents[0].name === "old" && S.agents[0].role === "old" && S.agents[0].ctx === "1"' "ORCH_SESSION"
(cd "$proj" && ORCH_SESSION=nope "$bin" --out "$tmp/out-sid2" >/dev/null 2>&1)
expect "$tmp/out-sid2/status.js" 'S.agents.length === 0' "no such session: no agents"
# a session name that climbs out (../_agents/sid-new names a real folder by the back door): refused, no agents
(cd "$proj" && ORCH_SESSION=../_agents/sid-new "$bin" --out "$tmp/out-sid3" >/dev/null 2>&1)
expect "$tmp/out-sid3/status.js" 'S.agents.length === 0' "ORCH_SESSION with a path in it: no agents"
# .. in the middle (aa-old/../sid-new resolves to sid-new's three records): refused all the same
(cd "$proj" && ORCH_SESSION=aa-old/../sid-new "$bin" --out "$tmp/out-sid5" >/dev/null 2>&1)
expect "$tmp/out-sid5/status.js" 'S.agents.length === 0' "ORCH_SESSION with .. mid-path: no agents"
# a record that is JSON but no object is no agent
printf '[1,2]\n' >"$CLAUDE_CONFIG_DIR/junkd/orch/_agents/sid-new/arr.json"
(cd "$proj" && "$bin" --out "$tmp/out-sid4" >/dev/null 2>&1)
expect "$tmp/out-sid4/status.js" 'S.agents.length === 3 && !S.agents.some(a => a.name === "arr")' "a record that is no object: skipped"
rm -f "$CLAUDE_CONFIG_DIR/junkd/orch/_agents/sid-new/arr.json"

# a verification table with no Verdict column: the round, nothing counted
printf -- '---\nid: T30\nstatus: in_progress\n---\n\n## Verification round 3\n\n| Criterion | Evidence |\n|---|---|\n| AC1 a | PASS |\n| ACX1 b | FAIL |\n' >"$T/T30.md"
(cd "$proj" && "$bin" --out "$tmp/outnv" >/dev/null 2>&1)
expect "$tmp/outnv/status.js" 'JSON.stringify(S.tasks.find(t => t.id === "T30")) === JSON.stringify({id: "T30", title: "", column: "in_progress", round: 3})' "a table with no Verdict column: the round alone"
rm -f "$T/T30.md"

# the spec's `## Verification — <branch>` heading (verify-coordinator.md) is round 1, its table read all the same
printf -- '---\nid: T5\nstatus: verify\n---\n\n## Verification — task/T5-thing\n\n| Criterion | Evidence | Verdict |\n|---|---|---|\n| AC1 a | ok | PASS |\n| AC2 b | no | FAIL |\n| ACX1 c | ? | PM-REVIEW |\n' >"$T/T5.md"
# the same branch heading appended again by a re-verify: the second is round 2, with its own verdicts
printf -- '---\nid: T6\nstatus: verify\n---\n\n## Verification — task/T6\n\n| Criterion | Verdict |\n|---|---|\n| AC1 a | FAIL |\n\n## Verification — task/T6\n\n| Criterion | Verdict |\n|---|---|\n| AC1 a | PASS |\n' >"$T/T6.md"
(cd "$proj" && "$bin" --out "$tmp/outv" >/dev/null 2>&1)
expect "$tmp/outv/status.js" 'JSON.stringify(S.tasks.find(t => t.id === "T5")) === JSON.stringify({id: "T5", title: "", column: "verify", round: 1, ac: [1, 2], acx: [0, 1], note: "round 1: FAIL: AC2 · PM-REVIEW: ACX1"})' "## Verification — <branch>: round 1 with its table"
node --input-type=module -e '
  const fs = await import("node:fs")
  const D = await import(process.argv[1])
  const S = JSON.parse(/^window\.ORCH = ([\s\S]*);\n$/.exec(fs.readFileSync(process.argv[3], "utf8"))[1])
  const t5 = D.parseVerification(fs.readFileSync(`${process.argv[2]}/T5.md`, "utf8"))
  const t = S.tasks.find(t => t.id === "T5")
  process.exit(JSON.stringify({ round: t.round, ac: t.ac, acx: t.acx, note: t.note }) === JSON.stringify(t5) ? 0 : 1)
' "$junkd/hooks/dashboard.ts" "$T" "$tmp/outv/status.js"
ok $? "dashboard.ts reads the spec heading like orch-status"
expect "$tmp/outv/status.js" 'JSON.stringify(S.tasks.find(t => t.id === "T6")) === JSON.stringify({id: "T6", title: "", column: "verify", round: 2, ac: [1, 1]})' "two branch-style headings: the second is round 2"
node --input-type=module -e '
  const fs = await import("node:fs")
  const D = await import(process.argv[1])
  process.exit(D.parseVerification(fs.readFileSync(process.argv[2], "utf8")).round === 2 ? 0 : 1)
' "$junkd/hooks/dashboard.ts" "$T/T6.md"
ok $? "dashboard.ts numbers the branch-style headings alike"
rm -f "$T/T5.md" "$T/T6.md"

# the window: clamped, rounded; a non-number is 24; the setting when the env is unset
for pair in 500:168 168:168 169:168 0:1 1:1 -5:1 2.6:3 abc:24 ' 12 ':12 '':24; do
  h=${pair%:*} want=${pair##*:}
  (cd "$proj" && ORCH_DASHBOARD_WINDOW_H="$h" "$bin" --out "$tmp/outw" >/dev/null 2>&1)
  expect "$tmp/outw/status.js" "S.window.end - S.window.start === $want * 3600000" "window '$h' -> ${want}h"
done
printf '{"pluginConfigs":{"junkd@m":{"options":{"orch_dashboard_window_h":"6"}}}}' >"$CLAUDE_CONFIG_DIR/settings.json"
(cd "$proj" && "$bin" --out "$tmp/outw" >/dev/null 2>&1)
expect "$tmp/outw/status.js" 'S.window.end - S.window.start === 6 * 3600000' "the orch_dashboard_window_h setting"
# jd-rule, from the checkout: the junkd@* entries merge, a later one over an earlier one, junkd@inline lowest
printf '{"pluginConfigs":{"junkd@a":{"options":{"orch_dashboard_window_h":5}},"junkd@b":{"options":{"orch_dashboard_window_h":7}},"junkd@inline":{"options":{"orch_dashboard_window_h":9}}}}' >"$CLAUDE_CONFIG_DIR/settings.json"
(cd "$proj" && "$bin" --out "$tmp/outw" >/dev/null 2>"$tmp/err")
expect "$tmp/outw/status.js" 'S.window.end - S.window.start === 7 * 3600000' "jd-rule merge: the later entry"
[ "$(cat "$tmp/err")" = 'junkd: 3 junkd@* entries in settings.json (junkd@a, junkd@b, junkd@inline); using merged' ]
ok $? "jd-rule warning on stderr: $(cat "$tmp/err")"
# an installed copy (plugins/cache/<marketplace>/junkd/<version>/) reads junkd@<marketplace>, even before a later entry
fc="$tmp/fc/plugins/cache/junk-drawer/junkd/0.12.2/skills/orch"
mkdir -p "$fc" && ln -s "$junkd/skills/orch/bin" "$fc/bin"
printf '{"pluginConfigs":{"junkd@junk-drawer":{"options":{"orch_dashboard_window_h":4}},"junkd@other":{"options":{"orch_dashboard_window_h":7}}}}' >"$CLAUDE_CONFIG_DIR/settings.json"
(cd "$proj" && "$fc/bin/orch-status" --out "$tmp/outw" >/dev/null 2>"$tmp/err")
expect "$tmp/outw/status.js" 'S.window.end - S.window.start === 4 * 3600000' "the cache copy reads junkd@junk-drawer"
[ "$(cat "$tmp/err")" = 'junkd: 2 junkd@* entries in settings.json (junkd@junk-drawer, junkd@other); using junkd@junk-drawer' ]
ok $? "cache copy warning on stderr: $(cat "$tmp/err")"
(cd "$proj" && ORCH_DASHBOARD_WINDOW_H=2 "$fc/bin/orch-status" --out "$tmp/outw" >/dev/null 2>"$tmp/err")
[ ! -s "$tmp/err" ]
ok $? "no warning while the env decides the window"
rm -rf "$tmp/fc" "$tmp/err"
printf '{"pluginConfigs":{"junkd@m":{"options":{"orch_dashboard_window_h":"6"}}}}' >"$CLAUDE_CONFIG_DIR/settings.json"
(cd "$proj" && ORCH_DASHBOARD_WINDOW_H=2 "$bin" --out "$tmp/outw" >/dev/null 2>&1)
expect "$tmp/outw/status.js" 'S.window.end - S.window.start === 2 * 3600000' "the env over the setting"
rm -f "$CLAUDE_CONFIG_DIR/settings.json"

# a CRLF config and a tasks_dir elsewhere under .orch/; one outside .orch/ is the default
mkdir -p "$proj/.orch/other"
printf -- '---\nid: Z1\nstatus: blocked\n---\n' >"$proj/.orch/other/Z1.md"
printf -- '---\r\ntasks_dir: ".orch/other/"  # moved\r\n---\r\n' >"$proj/.orch/config.md"
(cd "$proj" && "$bin" --out "$tmp/outc" >/dev/null 2>&1)
expect "$tmp/outc/status.js" 'S.tasks.length === 1 && S.tasks[0].id === "Z1" && S.tasks[0].column === "blocked"' "tasks_dir from a CRLF config"
printf -- '---\ntasks_dir: ../elsewhere\n---\n' >"$proj/.orch/config.md"
(cd "$proj" && "$bin" --out "$tmp/outc" >/dev/null 2>&1)
expect "$tmp/outc/status.js" 'S.tasks.length >= 3 && S.tasks[0].id === "T1"' "a tasks_dir outside .orch/ is .orch/tasks"
mkdir -p "$proj/elsewhere"
printf -- '---\nid: E1\nstatus: todo\n---\n' >"$proj/elsewhere/E1.md"
printf -- '---\ntasks_dir: .orch/../elsewhere\n---\n' >"$proj/.orch/config.md"
(cd "$proj" && "$bin" --out "$tmp/outc" >/dev/null 2>&1)
expect "$tmp/outc/status.js" '!S.tasks.some(t => t.id === "E1") && S.tasks[0].id === "T1"' "a tasks_dir with a .. segment is .orch/tasks"
printf -- '---\ntasks_dir: other\n---\n' >"$proj/.orch/config.md"
(cd "$proj" && "$bin" --out "$tmp/outc" >/dev/null 2>&1)
expect "$tmp/outc/status.js" 'S.tasks.length >= 3 && S.tasks[0].id === "T1"' "a tasks_dir not under .orch/ is .orch/tasks"
printf -- '---\ntasks_dir: .orch/tasks\n---\n' >"$proj/.orch/config.md"

# a status other than the five is todo; verify stays verify; an id from the file name
printf -- '---\ntitle: no id\nstatus: weird\n---\n' >"$T/T20.md"
printf -- '---\nid: T21\nstatus: Verify\n---\n' >"$T/T21.md"
printf -- '---\nid: T22\nstatus: blocked\n---\n' >"$T/T22.md"
printf -- '---\nid: T23\nstatus: todo\n' >"$T/T23.md"
(cd "$proj" && "$bin" --out "$tmp/outs" >/dev/null 2>&1)
expect "$tmp/outs/status.js" 'S.tasks.find(t => t.id === "T20").column === "todo"' "an unknown status is todo, the id from the file name"
expect "$tmp/outs/status.js" 'S.tasks.find(t => t.id === "T21").column === "verify" && S.tasks.find(t => t.id === "T22").column === "blocked"' "verify and blocked"
expect "$tmp/outs/status.js" '!S.tasks.some(t => t.id === "T23")' "an unclosed frontmatter is skipped"
rm -f "$T/T20.md" "$T/T21.md" "$T/T22.md" "$T/T23.md"

# ---------------------------------------------------------------- the two writers agree (hooks/dashboard.ts under node)
# The same store through dashboard.ts's parsers (parseTask, columnOf, parseVerification) gives the tasks orch-status
# wrote, field for field.
(cd "$proj" && "$bin" --out "$tmp/outp" >/dev/null 2>&1)
node --input-type=module -e '
  const fs = await import("node:fs")
  const D = await import(process.argv[1])
  const [dir, out] = process.argv.slice(2)
  const S = JSON.parse(/^window\.ORCH = ([\s\S]*);\n$/.exec(fs.readFileSync(out, "utf8"))[1])
  const names = fs.readdirSync(dir).filter(D.isTaskFile).sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
  const tasks = []
  for (const n of names) {
    let text
    try { text = fs.readFileSync(`${dir}/${n}`, "utf8") } catch { continue }
    const h = D.parseTask(n, text)
    if (!h) continue
    tasks.push({ id: h.id, title: h.title, column: D.columnOf(h.status, []), ...(h.deps.length ? { deps: h.deps } : {}), ...(D.parseVerification(text) ?? {}) })
  }
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  if (!same(tasks, S.tasks)) { console.error("tasks differ:\n" + JSON.stringify(tasks) + "\n" + JSON.stringify(S.tasks)); process.exit(1) }
  if (tasks.length < 3) process.exit(1)
' "$junkd/hooks/dashboard.ts" "$T" "$tmp/outp/status.js"
ok $? "orch-status and dashboard.ts read the store alike (tasks, columns, deps, rounds, ac/acx, notes)"

# ---------------------------------------------------------------- the atomic write through mv
spy="$tmp/spy"
mkdir -p "$spy"
printf '#!/bin/sh\nprintf "%%s\\n" "$*" >>"%s/mv.log"\nexec %s "$@"\n' "$tmp" "$(command -v mv)" >"$spy/mv"
chmod +x "$spy/mv"
(cd "$proj" && PATH="$spy:$PATH" "$bin" --out "$tmp/outa" >/dev/null 2>&1); rc=$?
ok "$rc" "through the mv spy: exit 0"
mv_line=$(cat "$tmp/mv.log" 2>/dev/null)
[[ "$mv_line" == "-f $tmp/outa/status.js.tmp."* ]] && [[ "$mv_line" == *" $tmp/outa/status.js" ]]; ok $? "status.js is written to a unique status.js.tmp.*, then mv -f onto status.js ($mv_line)"
expect "$tmp/outa/status.js" 'S.tasks.length >= 3' "the moved file is the whole status"
# an mv that refuses: the status.js already there is left whole, no .tmp, exit 1 with the reason
refuse="$tmp/refuse"
mkdir -p "$refuse"
printf '#!/bin/sh\nexit 1\n' >"$refuse/mv"
chmod +x "$refuse/mv"
printf 'window.ORCH = {"mock":false,"generatedAt":1,"tasks":[]};\n' >"$tmp/outa/status.js"
err=$(cd "$proj" && PATH="$refuse:$PATH" "$bin" --out "$tmp/outa" 2>&1 >/dev/null); rc=$?
[ "$rc" = 1 ] && [[ "$err" == *"cannot write $tmp/outa/status.js"* ]]; ok $? "a refused mv: exit 1, cannot write (rc $rc, $err)"
[ "$(cat "$tmp/outa/status.js")" = 'window.ORCH = {"mock":false,"generatedAt":1,"tasks":[]};' ]; ok $? "a refused mv: the previous status.js untouched, never half a new one"
[ -z "$(ls -A "$tmp/outa" | grep -F .tmp)" ]; ok $? "a refused mv: no .tmp left"
# a folder it cannot write in: exit 1, nothing there
if [ "$(id -u)" != 0 ]; then
  mkdir -p "$tmp/ro" && chmod 555 "$tmp/ro"
  (cd "$proj" && "$bin" --out "$tmp/ro" >/dev/null 2>&1); rc=$?
  [ "$rc" = 1 ] && [ -z "$(ls -A "$tmp/ro")" ]; ok $? "a read-only folder: exit 1, nothing written (rc $rc)"
  chmod 755 "$tmp/ro"
fi

# ---------------------------------------------------------------- the usage endpoint (stub keychain and curl)
us="$tmp/us"
mkdir -p "$us"
printf '#!/bin/sh\necho Darwin\n' >"$us/uname"
printf '#!/bin/sh\n[ -n "${STUB_NOKEY:-}" ] && exit 44\necho %s\n' "'{\"claudeAiOauth\":{\"accessToken\":\"tok-123\"}}'" >"$us/security"
printf '#!/bin/sh\ncat >"%s/curl.stdin"\nprintf "%%s\\n" "$*" >"%s/curl.argv"\nprintf "%%s" "${STUB_BODY:-}"\n' "$tmp" "$tmp" >"$us/curl"
chmod +x "$us"/*
body='{"five_hour":{"utilization":41.6},"seven_day":{"utilization":12.4},"other":{"utilization":99}}'
(cd "$proj" && env -u ORCH_STATUS_NO_USAGE PATH="$us:$PATH" STUB_BODY="$body" "$bin" --out "$tmp/outu" >/dev/null 2>&1)
expect "$tmp/outu/status.js" 'JSON.stringify(S.usage) === JSON.stringify({fiveHour: 42, week: 12})' "usage from the endpoint, rounded, only the two windows"
grep -q 'Authorization: Bearer tok-123' "$tmp/curl.stdin" && ! grep -q tok-123 "$tmp/curl.argv" && grep -q 'api/oauth/usage' "$tmp/curl.argv"; ok $? "the token goes to curl on stdin, never in argv"
(cd "$proj" && env -u ORCH_STATUS_NO_USAGE PATH="$us:$PATH" STUB_BODY='<html>oops' "$bin" --out "$tmp/outu" >/dev/null 2>&1)
expect "$tmp/outu/status.js" 'JSON.stringify(S.usage) === "{}" && S.tasks.length >= 3' "a body that is no JSON: no usage, the rest written"
rm -f "$tmp/curl.argv"
(cd "$proj" && env -u ORCH_STATUS_NO_USAGE PATH="$us:$PATH" STUB_NOKEY=1 STUB_BODY="$body" "$bin" --out "$tmp/outu" >/dev/null 2>&1)
expect "$tmp/outu/status.js" 'JSON.stringify(S.usage) === "{}"' "no credentials: no usage"
[ ! -e "$tmp/curl.argv" ]; ok $? "no credentials: curl is never called"

# ---------------------------------------------------------------- jq there but failing
badjq="$tmp/badjq"
mkdir -p "$badjq"
printf '#!/bin/sh\nexit 5\n' >"$badjq/jq"
chmod +x "$badjq/jq"
err=$(cd "$proj" && PATH="$badjq:$PATH" "$bin" --out "$tmp/outbj" 2>&1 >/dev/null); rc=$?
ok "$rc" "a failing jq: exit 0"
[[ "$err" == *"could not be built"* ]]; ok $? "a failing jq: stderr says the status could not be built ($err)"
expect "$tmp/outbj/status.js" 'S.mock === false && S.tasks.length === 0 && S.agents.length === 0' "a failing jq: the empty status parses"

# ---------------------------------------------------------------- a task worktree with no .orch/
git -C "$proj" worktree add -q "$proj/.worktrees/T10" -b task/T10 2>/dev/null
[ ! -e "$proj/.worktrees/T10/.orch" ]; ok $? "the task worktree has no .orch/"
(cd "$proj/.worktrees/T10" && "$bin" --out "$tmp/outwt" >/dev/null 2>&1)
expect "$tmp/outwt/status.js" 'S.tasks.some(t => t.id === "T10") && S.repo === "proj" && S.branch === "task/T10"' "from the worktree: the enclosing store, the worktree's branch"

# ---------------------------------------------------------------- the default folder
hash=$(. "$junkd/skills/handoff/bin/host-lib" && jd_hash8 "$proj")
printed=$(cd "$proj" && "$bin" 2>/dev/null)
[ "$printed" = "$CLAUDE_CONFIG_DIR/junkd/orch/dashboard/$hash/status.js" ] && [ -f "$printed" ]; ok $? "the default folder is the toplevel's jd_hash8 ($printed)"
wthash=$(. "$junkd/skills/handoff/bin/host-lib" && jd_hash8 "$proj/.worktrees/T10")
printed=$(cd "$proj/.worktrees/T10" && "$bin" 2>/dev/null)
[ "$printed" = "$CLAUDE_CONFIG_DIR/junkd/orch/dashboard/$wthash/status.js" ]; ok $? "from the worktree: the worktree's own toplevel hash"
mkdir -p "$tmp/norepo"
printed=$(cd "$tmp/norepo" && GIT_CEILING_DIRECTORIES="$tmp" "$bin" 2>/dev/null); rc=$?
[ "$rc" = 0 ] && [ "$printed" = "$CLAUDE_CONFIG_DIR/junkd/orch/dashboard/_none/status.js" ]; ok $? "outside a repo: _none"
expect "$printed" 'S.tasks.length === 0 && S.repo === "" && S.branch === ""' "outside a repo: no tasks"

# ---------------------------------------------------------------- --sample
printed=$(cd "$proj" && "$bin" --sample --out "$tmp/outsm" 2>/dev/null)
[ "$printed" = "$tmp/outsm/status.js" ]; ok $? "--sample prints the status.js it wrote"
cmp -s "$tmp/outsm/status.js" "$junkd/skills/orch/dashboard/status.sample.js"; ok $? "--sample's status.js is the plugin's sample byte for byte"
[ ! -e "$tmp/outsm/status.sample.js" ]; ok $? "--sample leaves no status.sample.js beside it"

# ---------------------------------------------------------------- --open with stub openers
stub="$tmp/stub"
mkdir -p "$stub"
for tool in open xdg-open; do printf '#!/bin/sh\nprintf "%%s\\n" "$*" >>"%s/%s.log"\n' "$tmp" "$tool" >"$stub/$tool"; done
printf '#!/bin/sh\necho "${STUB_OS:-Darwin}"\n' >"$stub/uname"
chmod +x "$stub"/*
printed=$(cd "$proj" && PATH="$stub:$PATH" "$bin" --open --out "$tmp/outo" 2>/dev/null); rc=$?
ok "$rc" "--open exits 0"
[ "$printed" = "$tmp/outo/status.js" ]; ok $? "--open prints status.js"
cmp -s "$tmp/outo/index.html" "$junkd/skills/orch/dashboard/orch-dashboard.html" && cmp -s "$tmp/outo/scale.js" "$junkd/skills/orch/dashboard/scale.js"; ok $? "--open copies the page and scale.js"
[ -f "$tmp/outo/open" ]; ok $? "--open touches the open flag"
[ "$(cat "$tmp/open.log" 2>/dev/null)" = "$tmp/outo/index.html" ] && [ ! -e "$tmp/xdg-open.log" ]; ok $? "Darwin: open is called with index.html"
(cd "$proj" && PATH="$stub:$PATH" STUB_OS=Linux "$bin" --open --out "$tmp/outo2" >/dev/null 2>&1)
[ "$(cat "$tmp/xdg-open.log" 2>/dev/null)" = "$tmp/outo2/index.html" ]; ok $? "elsewhere: xdg-open is called with index.html"
# --sample --open: the demo beside the page, no open flag (a session's hooks module would write over the demo)
(cd "$proj" && PATH="$stub:$PATH" "$bin" --sample --open --out "$tmp/outso" >/dev/null 2>&1)
cmp -s "$tmp/outso/status.js" "$junkd/skills/orch/dashboard/status.sample.js" && [ -f "$tmp/outso/index.html" ] && [ ! -e "$tmp/outso/open" ]; ok $? "--sample --open: the demo as status.js, the page, no open flag"
# no opener at all: the path on stderr, still exit 0 (PATH of links to the tools it needs)
lim="$tmp/lim"
mkdir -p "$lim"
for tool in bash git jq cat mkdir mv rm cp chmod mktemp stat dirname readlink ls date printf tail awk sed shasum md5 md5sum env sh sleep; do
  p=$(command -v "$tool" 2>/dev/null) && [ -n "$p" ] && [ "${p#/}" != "$p" ] && ln -sf "$p" "$lim/$tool"
done
ln -sf "$stub/uname" "$lim/uname"
err=$(cd "$proj" && PATH="$lim" STUB_OS=Linux "$bin" --open --out "$tmp/outo3" 2>&1 >/dev/null); rc=$?
[ "$rc" = 0 ] && [[ "$err" == *"$tmp/outo3/index.html"* ]]; ok $? "no opener: the path, exit 0 ($err)"

# ---------------------------------------------------------------- no jq
nojq="$tmp/nojq"
mkdir -p "$nojq"
for f in "$lim"/*; do [ "${f##*/}" = jq ] || ln -sf "$(readlink "$f")" "$nojq/${f##*/}"; done
[ ! -e "$nojq/jq" ]; ok $? "the starved PATH has no jq"
err=$(cd "$proj" && PATH="$nojq" "$bin" --out "$tmp/outnj" 2>&1 >/dev/null); rc=$?
ok "$rc" "no jq: exit 0"
[[ "$err" == *jq* ]]; ok $? "no jq: stderr names jq ($err)"
expect "$tmp/outnj/status.js" 'S.mock === false && S.generatedAt === 1800000000000 && S.tasks.length === 0 && S.agents.length === 0 && JSON.stringify(S.usage) === "{}"' "no jq: the fallback file parses"
[ -z "$(ls -A "$tmp/outnj" | grep -F .tmp)" ]; ok $? "no jq: no .tmp left"

# ---------------------------------------------------------------- bad arguments
for args in "--bogus" "--out" "extra" "--out="; do
  # shellcheck disable=SC2086
  (cd "$proj" && "$bin" $args >/dev/null 2>"$tmp/errb"); rc=$?
  [ "$rc" = 2 ] && grep -q usage "$tmp/errb"; ok $? "bad args '$args': usage, exit 2 (got $rc)"
done

# ---------------------------------------------------------------- a skills-only copy
# `npx skills add` copies each skill with its links dereferenced: the dashboard skill's bin/ becomes a real folder
# with no dashboard/ beside it, so its orch-status takes the page from the sibling orch skill.
inst="$tmp/installed"
mkdir -p "$inst"
for sk in dashboard orch handoff; do cp -RL "$junkd/skills/$sk" "$inst/$sk"; done
[ -f "$inst/dashboard/bin/orch-status" ] && [ ! -L "$inst/dashboard/bin" ] && [ ! -e "$inst/dashboard/dashboard" ]; ok $? "the copy: a real dashboard/bin, no page folder of its own"
printed=$(cd "$proj" && PATH="$stub:$PATH" "$inst/dashboard/bin/orch-status" --open --out "$tmp/outi" 2>/dev/null); rc=$?
ok "$rc" "the copy's orch-status --open exits 0"
cmp -s "$tmp/outi/index.html" "$inst/orch/dashboard/orch-dashboard.html" && cmp -s "$tmp/outi/scale.js" "$inst/orch/dashboard/scale.js"; ok $? "the copy's --open copies the orch skill's page"
expect "$tmp/outi/status.js" 'S.tasks.length > 0' "the copy builds the status"
# the page or the sample missing: --open says the page could not be copied and still exits 0; --sample exits 1
rm -f "$inst/orch/dashboard/orch-dashboard.html" "$inst/orch/dashboard/status.sample.js"
err=$(cd "$proj" && PATH="$stub:$PATH" "$inst/dashboard/bin/orch-status" --open --out "$tmp/outi2" 2>&1 >/dev/null); rc=$?
[ "$rc" = 0 ] && [[ "$err" == *"could not be copied"* ]]; ok $? "no page to copy: said, exit 0 ($err)"
expect "$tmp/outi2/status.js" 'S.tasks.length > 0' "no page to copy: status.js written all the same"
err=$(cd "$proj" && "$inst/dashboard/bin/orch-status" --sample --out "$tmp/outi3" 2>&1 >/dev/null); rc=$?
[ "$rc" = 1 ] && [[ "$err" == *"status.sample.js"* ]] && [ ! -e "$tmp/outi3/status.js" ]; ok $? "no sample: exit 1, said, nothing written ($err)"

# ---------------------------------------------------------------- Antigravity CLI (agy) isolation, _agents & SSH safety
agy_app="$tmp/agy-app"
agy_jd="$agy_app/junk-drawer"
forbid_claude="$tmp/forbid-claude"
mkdir -p "$agy_jd/orch/_agents/root-1" "$agy_app/brain/conv-tr/.system_generated/logs"
printf '{"orch_dashboard_window_h":8}\n' >"$agy_jd/settings.json"
printf '{"name":"impl-AGY-6","role":"implementer","model":"pro","status":"running","lastCallSec":12,"tokens":42000}\n' >"$agy_jd/orch/_agents/root-1/conv-1.json"
printf '{"type":"verify-coordinator","tokens":null}\n' >"$agy_jd/orch/_agents/conv-tr.json"
printf '{"type":"PLANNER_RESPONSE","plannerResponse":{"tokenUsage":{"inputTokens":12000,"cacheReadTokens":3000}}}\n' \
  >"$agy_app/brain/conv-tr/.system_generated/logs/transcript.jsonl"
rm -f "$tmp/curl.argv"
agy_spy="$tmp/agy-spy"
mkdir -p "$agy_spy"
printf '#!/bin/sh\necho Darwin\n' >"$agy_spy/uname"
printf '#!/bin/sh\n: >"%s/keychain.touched"\nexit 0\n' "$tmp" >"$agy_spy/security"
printf '#!/bin/sh\n: >"%s/curl.touched"\nexit 0\n' "$tmp" >"$agy_spy/curl"
chmod +x "$agy_spy"/*
agy_printed=$(cd "$proj" && env -u ORCH_STATUS_NO_USAGE -u CLAUDE_CONFIG_DIR HOME="$tmp/forbid-home" \
  CLAUDE_CONFIG_DIR="$forbid_claude" ANTIGRAVITY_APP_DATA_DIR="$agy_app" JUNK_DRAWER_RUNTIME=agy \
  PATH="$agy_spy:$PATH" "$bin" --no-open 2>"$tmp/agy.err"); rc=$?
ok "$rc" "agy: exit 0 with --no-open"
[ "$agy_printed" = "$agy_jd/orch/dashboard/$hash/status.js" ] && [ -f "$agy_printed" ]; ok $? "agy: writes under \$JD_DATA/orch/dashboard/<hash>/ ($agy_printed)"
[ ! -e "$forbid_claude" ] && [ ! -e "$tmp/forbid-home/.claude" ] && [ ! -e "$tmp/keychain.touched" ] && [ ! -e "$tmp/curl.touched" ]; ok $? "agy: never touches ~/.claude, macOS keychain, or Claude OAuth usage"
[ ! -e "$agy_jd/orch/dashboard/$hash/index.html" ]; ok $? "agy: --no-open writes status.js only"
expect "$agy_printed" 'S.window.end - S.window.start === 8 * 3600000' "agy: reads orch_dashboard_window_h from \$JD_DATA/settings.json"
expect "$agy_printed" 'JSON.stringify(S.usage) === "{}"' "agy: usage is {}"
expect "$agy_printed" 'S.agents.some(a => a.name === "impl-AGY-6" && a.role === "implementer" && a.model === "pro" && a.status === "running" && a.lastCallSec === 12 && a.ctx === "42k")' "agy: reads nested _agents/<rootId>/<convId>.json"
expect "$agy_printed" 'S.agents.some(a => a.name === "conv-tr" && a.role === "verify-coordinator" && a.ctx === "15k")' "agy: reads flat _agents/<convId>.json and transcript.jsonl token fallback"
# SSH / headless safety on --open
rm -f "$tmp/open.log" "$tmp/xdg-open.log"
ssh_err=$(cd "$proj" && PATH="$stub:$PATH" SSH_CONNECTION="10.0.0.1 5555 10.0.0.2 22" JUNK_DRAWER_RUNTIME=agy ANTIGRAVITY_APP_DATA_DIR="$agy_app" "$bin" --open --out "$tmp/out-ssh" 2>&1 >/dev/null); rc=$?
[ "$rc" = 0 ] && [ ! -e "$tmp/open.log" ] && [[ "$ssh_err" == *"$tmp/out-ssh/index.html"* ]]; ok $? "SSH_CONNECTION skips open and prints path ($ssh_err)"
hl_err=$(cd "$proj" && env -u DISPLAY -u WAYLAND_DISPLAY PATH="$stub:$PATH" STUB_OS=Linux JUNK_DRAWER_RUNTIME=agy ANTIGRAVITY_APP_DATA_DIR="$agy_app" "$bin" --open --out "$tmp/out-hl" 2>&1 >/dev/null); rc=$?
[ "$rc" = 0 ] && [ ! -e "$tmp/xdg-open.log" ] && [[ "$hl_err" == *"$tmp/out-hl/index.html"* ]]; ok $? "headless Linux on agy skips xdg-open and prints path ($hl_err)"
# Fresh $JD_DATA with NO settings.json on disk: non-empty tasks & agents (including running + live transcript tokens), 0 stderr warnings
fresh_agy_app="$tmp/fresh-agy-app"
fresh_agy_jd="$fresh_agy_app/junk-drawer"
mkdir -p "$fresh_agy_jd/orch/_agents/root-fresh" "$fresh_agy_app/brain/sub-live-1/.system_generated/logs"
[ ! -e "$fresh_agy_jd/settings.json" ]; ok $? "fresh agy JD_DATA has no settings.json"
printf '{"id":"sub-live-1","type":"implementer","role":"Implementer T10","status":"running","spawned_at":1800000000000}\n' \
  >"$fresh_agy_jd/orch/_agents/root-fresh/sub-live-1.json"
printf '{"type":"PLANNER_RESPONSE","model":"gemini-2.5-pro","input_tokens":18000,"cache_read_tokens":9000}\n' \
  >"$fresh_agy_app/brain/sub-live-1/.system_generated/logs/transcript.jsonl"
fresh_printed=$(cd "$proj" && env -u ORCH_STATUS_NO_USAGE -u CLAUDE_CONFIG_DIR -u ORCH_DASHBOARD_WINDOW_H \
  HOME="$tmp/forbid-home" CLAUDE_CONFIG_DIR="$forbid_claude" ANTIGRAVITY_APP_DATA_DIR="$fresh_agy_app" \
  JD_DATA="$fresh_agy_jd" JUNK_DRAWER_RUNTIME=agy PATH="$agy_spy:$PATH" "$bin" --no-open 2>"$tmp/fresh-agy.err"); rc=$?
ok "$rc" "agy without settings.json: exit 0"
[ ! -s "$tmp/fresh-agy.err" ]; ok $? "agy without settings.json: 0 stderr warnings ($(cat "$tmp/fresh-agy.err" 2>/dev/null))"
expect "$fresh_printed" 'S.window.end - S.window.start === 24 * 3600000' "agy without settings.json: defaults to 24h window"
expect "$fresh_printed" 'S.tasks.length >= 3 && S.tasks[1].id === "T2" && S.tasks[2].id === "T10" && S.tasks[2].round === 2' "agy without settings.json: renders non-empty tasks with verification rounds"
expect "$fresh_printed" 'S.agents.length === 1 && S.agents[0].name === "Implementer T10" && S.agents[0].role === "implementer" && S.agents[0].model === "gemini-2.5-pro" && S.agents[0].status === "running" && S.agents[0].ctx === "27k"' "agy without settings.json: renders running agent with role label and live transcript tokens"

# ---------------------------------------------------------------- Codex thread graph: both public seams refresh only the selected project/session.
codex_home="$tmp/codex"
other="$tmp/other"
mkdir -p "$codex_home" "$other"
git -C "$other" init -q
mkdir -p "$proj/.worktrees/foreign"
git -C "$proj/.worktrees/foreign" init -q
python3 - "$codex_home/state_5.sqlite" "$proj" "$other" <<'FIXTURE'
import sqlite3, sys
db, project, other = sys.argv[1:]
with sqlite3.connect(db) as c:
    c.execute("PRAGMA journal_mode=WAL")
    c.executescript("""
        CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, agent_nickname TEXT, agent_role TEXT, model TEXT, title TEXT, preview TEXT);
        CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT PRIMARY KEY, status TEXT);
    """)
    for id, cwd in [
        ("root-a", project), ("child-a", project + "/.worktrees/T10"),
        ("grandchild-a", project), ("root-b", project), ("child-b", project),
        ("root-other", other), ("child-other", other), ("cross-project", other),
        ("nested-foreign", project + "/.worktrees/foreign"),
        ("missing-nested", project + "/unrelated/missing"),
    ]:
        c.execute("INSERT INTO threads VALUES (?, ?, ?, 'implementer', 'codex-model', 'private-title', 'private-preview')", (id, cwd, id))
    c.executemany("INSERT INTO thread_spawn_edges VALUES (?, ?, 'open')", [
        ("root-a", "child-a"), ("child-a", "grandchild-a"),
        ("root-b", "child-b"), ("root-other", "child-other"), ("root-a", "cross-project"),
        ("root-a", "nested-foreign"), ("root-a", "missing-nested"),
    ])
    c.execute("UPDATE thread_spawn_edges SET status = 'closed' WHERE child_thread_id IN ('nested-foreign', 'missing-nested')")
FIXTURE
watch="$junkd/bin/orch-watch"
closed_db="$codex_home/state_5.sqlite"
closed_before=$(cksum "$closed_db")
codex_status() { (cd "$1" && shift && CODEX_HOME="$codex_home" CODEX_THREAD_ID=root-a "$bin" "$@"); }
codex_watch() { (cd "$1" && shift && CODEX_HOME="$codex_home" CODEX_THREAD_ID=root-a "$watch" --once "$@"); }
snapshot=$(codex_status "$proj")
expect "$snapshot" 'S.agentStatusSource === "codex" && S.agents.length === 2 && S.agents.some(a => a.name.includes("child-a") && a.status === "open" && a.branch === "task/T10" && a.worktree.endsWith("/.worktrees/T10") && a.worktreeState === "present") && S.agents.some(a => a.name.includes("grandchild-a")) && !JSON.stringify(S.agents).includes("private-")' "Codex dashboard scopes the spawn graph and shows worktree metadata"
out=$(codex_watch "$proj" --all)
[[ "$out" == *"child-a"* && "$out" == *"grandchild-a"* && "$out" == *"edge open"* && "$out" == *"task/T10"* && "$out" != *"child-b"* && "$out" != *"other"* && "$out" != *"cross-project"* && "$out" != *"nested-foreign"* && "$out" != *"missing-nested"* ]]; ok $? "Codex watchdog --all remains scoped"
wrong=$(codex_status "$other")
expect "$wrong" 'S.agents.length === 0' "Codex dashboard rejects a session belonging to another project"
out=$(codex_watch "$other")
[[ "$out" != *"child-a"* && "$out" != *"child-other"* && "$out" != *"cross-project"* ]]; ok $? "Codex watchdog rejects a foreign session"
second=$(ORCH_SESSION=root-b codex_status "$proj")
[ "$snapshot" != "$second" ]; ok $? "Codex sessions use separate default snapshots"
expect "$second" 'S.agents.length === 1 && S.agents[0].name.includes("child-b")' "ORCH_SESSION overrides the current thread"
out=$(codex_watch "$proj" --session root-b)
[[ "$out" == *"child-b"* && "$out" != *"child-a"* ]]; ok $? "Codex watchdog accepts an explicit session"
other_snapshot=$(ORCH_SESSION=root-other codex_status "$other")
expect "$other_snapshot" 'S.agents.length === 1 && S.agents[0].name.includes("child-other")' "another project reads its own session"

# AC3: exercise a cleanly closed WAL database and a live WAL with an uncommitted
# writer. Public refreshes preserve all source files and see the committed state.
closed_unchanged=0
if [ "$closed_before" = "$(cksum "$closed_db")" ] && [ ! -e "$closed_db-wal" ] && [ ! -e "$closed_db-shm" ]; then
  closed_unchanged=1
fi
git -C "$proj/.worktrees/T10" branch -m task/T10-refreshed
python3 - "$closed_db" "$proj" "$bin" "$watch" "$tmp" <<'FIXTURE'
import os, pathlib, sqlite3, subprocess, sys
db, project, status, watch, tmp = sys.argv[1:]
source = [pathlib.Path(db + suffix) for suffix in ("", "-wal", "-shm")]
env = dict(os.environ, CODEX_HOME=str(source[0].parent), CODEX_THREAD_ID="root-a", JUNK_DRAWER_RUNTIME="codex")
with sqlite3.connect(db) as c:
    c.execute("PRAGMA wal_autocheckpoint=0")
    c.execute("UPDATE thread_spawn_edges SET status = 'closed' WHERE child_thread_id = 'child-a'")
    c.commit()
    assert source[1].stat().st_size > 0
    c.execute("BEGIN IMMEDIATE")
    c.execute("UPDATE thread_spawn_edges SET status = 'open' WHERE child_thread_id = 'child-a'")
    before = [p.read_bytes() for p in source]
    snapshot = subprocess.check_output([status], cwd=project, env=env, text=True)
    report = subprocess.check_output([watch, "--once"], cwd=project + "/.worktrees/T10", env=env, text=True)
    pathlib.Path(tmp, "codex-refresh-path").write_text(snapshot)
    pathlib.Path(tmp, "codex-refresh-watch").write_text(report)
    after = [p.read_bytes() for p in source]
    c.rollback()
    assert before == after, "source database or WAL/SHM changed"
FIXTURE
rc=$?
[ "$rc" = 0 ] && [ "$closed_unchanged" = 1 ]; ok $? "Codex reads closed and live WAL databases without changing source files"
refreshed=$(cat "$tmp/codex-refresh-path")
[ "$refreshed" = "$snapshot" ]; ok $? "Codex refresh updates the same snapshot"
expect "$refreshed" 'S.agents.some(a => a.name.includes("child-a") && a.status === "closed" && a.branch === "task/T10-refreshed")' "Codex dashboard refresh reads committed edge and branch state"
out=$(cat "$tmp/codex-refresh-watch")
[[ "$out" == *"edge closed"* && "$out" == *"task/T10-refreshed"* && "$out" != *"child-b"* ]]; ok $? "Codex watchdog refresh from a linked worktree"

# Git removal deregisters the closed child checkout; its still-present
# grandchild must remain reachable at both public seams.
git -C "$proj" worktree remove "$proj/.worktrees/T10"
removed=$(codex_status "$proj")
expect "$removed" 'S.agents.length === 2 && S.agents.some(a => a.name.includes("child-a") && a.status === "closed" && a.branch === "—" && a.worktreeState === "missing") && S.agents.some(a => a.name.includes("grandchild-a") && a.worktreeState === "present")' "Codex dashboard retains a removed orch checkout and its grandchild"
out=$(codex_watch "$proj")
[[ "$out" == *"child-a"* && "$out" =~ edge[[:space:]]+closed[[:space:]]+[^[:space:]]+/.worktrees/T10[[:space:]]+—[[:space:]]+missing && "$out" == *"grandchild-a"* && "$out" != *"nested-foreign"* && "$out" != *"missing-nested"* && "$out" != *"child-b"* ]]; ok $? "Codex watchdog retains a removed orch checkout and its grandchild"

# ---------------------------------------------------------------- the layout
[ -f "$junkd/skills/orch/bin/orch-status" ] && [ ! -L "$junkd/skills/orch/bin/orch-status" ] && [ -x "$junkd/skills/orch/bin/orch-status" ]; ok $? "a real executable in skills/orch/bin"
[ "$(readlink "$junkd/skills/junkd/bin/orch-status")" = ../../orch/bin/orch-status ]; ok $? "skills/junkd/bin/orch-status links ../../orch/bin/orch-status"

# ---------------------------------------------------------------- event-driven orch-state refresh, concurrency, stale lock & large transcript
state_bin="$junkd/bin/orch-state"
wait_js() {
  local file="$1" expr="$2" i=0
  while [ "$i" -lt 60 ]; do
    if [ -f "$file" ] && js "$file" "$expr" 2>/dev/null; then
      return 0
    fi
    sleep 0.05
    i=$((i + 1))
  done
  return 1
}

# Claude open dashboard: orch-state new / set / reset-stale / lock / unlock refresh status.js automatically without blocking
auto_proj="$tmp/auto-proj"
mkdir -p "$auto_proj/.orch/tasks"
git -C "$auto_proj" init -q -b main
git -C "$auto_proj" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
printf -- '---\ntasks_dir: .orch/tasks\n---\n' >"$auto_proj/.orch/config.md"
auto_hash=$(. "$junkd/skills/handoff/bin/host-lib" && jd_hash8 "$auto_proj")
claude_dash="$CLAUDE_CONFIG_DIR/junkd/orch/dashboard/$auto_hash"
mkdir -p "$claude_dash"
: > "$claude_dash/open"
(cd "$auto_proj" && "$state_bin" new T99 "Auto refreshed" >/dev/null)
wait_js "$claude_dash/status.js" 'S.tasks.some(t => t.id === "T99" && t.column === "todo")'
ok $? "orch-state new refreshes open Claude dashboard automatically"
(cd "$auto_proj" && "$state_bin" set T99 in_progress >/dev/null)
wait_js "$claude_dash/status.js" 'S.tasks.some(t => t.id === "T99" && t.column === "in_progress")'
ok $? "orch-state set refreshes open Claude dashboard automatically"
(cd "$auto_proj" && "$state_bin" reset-stale >/dev/null)
wait_js "$claude_dash/status.js" 'S.tasks.some(t => t.id === "T99" && t.column === "todo")'
ok $? "orch-state reset-stale refreshes open Claude dashboard automatically"
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [ ! -d "$claude_dash/.write.lock" ] && break; sleep 0.05; done
rm -f "$claude_dash/status.js"
(cd "$auto_proj" && "$state_bin" lock owner-1 >/dev/null)
wait_js "$claude_dash/status.js" 'S.tasks.some(t => t.id === "T99")'
ok $? "orch-state lock refreshes open Claude dashboard automatically"
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [ ! -d "$claude_dash/.write.lock" ] && break; sleep 0.05; done
rm -f "$claude_dash/status.js"
(cd "$auto_proj" && "$state_bin" unlock owner-1 >/dev/null)
wait_js "$claude_dash/status.js" 'S.tasks.some(t => t.id === "T99")'
ok $? "orch-state unlock refreshes open Claude dashboard automatically"
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [ ! -d "$claude_dash/.write.lock" ] && break; sleep 0.05; done

# agy open dashboard: orch-state set refreshes $JD_DATA/orch/dashboard/<hash>/status.js
agy_auto_dir="$agy_jd/orch/dashboard/$auto_hash"
mkdir -p "$agy_auto_dir"
: > "$agy_auto_dir/open"
rm -f "$agy_auto_dir/status.js"
(cd "$auto_proj" && env -u CLAUDECODE -u CLAUDE_PLUGIN_ROOT JUNK_DRAWER_RUNTIME=agy ANTIGRAVITY_APP_DATA_DIR="$agy_app" JD_DATA="$agy_jd" "$state_bin" set T99 done >/dev/null)
wait_js "$agy_auto_dir/status.js" 'S.tasks.some(t => t.id === "T99" && t.column === "done")'
ok $? "orch-state set refreshes open agy dashboard automatically"
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [ ! -d "$agy_auto_dir/.write.lock" ] && break; sleep 0.05; done

# Codex open dashboard: orch-state set refreshes $CODEX_HOME/junk-drawer/orch/dashboard/<hash>/<sid>/status.js
codex_auto_dir="$codex_home/junk-drawer/orch/dashboard/$auto_hash/root-a"
mkdir -p "$codex_auto_dir"
: > "$codex_auto_dir/open"
rm -f "$codex_auto_dir/status.js"
(cd "$auto_proj" && JUNK_DRAWER_RUNTIME=codex CODEX_HOME="$codex_home" CODEX_THREAD_ID=root-a "$state_bin" set T99 blocked >/dev/null)
wait_js "$codex_auto_dir/status.js" 'S.tasks.some(t => t.id === "T99" && t.column === "blocked")'
ok $? "orch-state set refreshes open Codex dashboard automatically"
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [ ! -d "$codex_auto_dir/.write.lock" ] && break; sleep 0.05; done
rm -f "$claude_dash/open" "$agy_auto_dir/open" "$codex_auto_dir/open"

# Concurrent orch-status invocations serialize/coalesce cleanly without clobbering .tmp files or leaving lock/dirty markers
conc_out="$tmp/out-conc"
conc_pids=""
for _ in 1 2 3 4 5 6 7 8; do
  (cd "$proj" && "$bin" --no-open --out "$conc_out" >/dev/null 2>&1) &
  conc_pids="$conc_pids $!"
done
conc_rc=0
for pid in $conc_pids; do
  wait "$pid" || conc_rc=1
done
[ "$conc_rc" = 0 ]; ok $? "concurrent orch-status runs all exit 0"
expect "$conc_out/status.js" 'S.tasks.length >= 3' "concurrent orch-status leaves valid status.js"
[ "$(ls -A "$conc_out")" = status.js ]; ok $? "concurrent orch-status leaves only status.js (no .tmp, .write.lock, or .dirty)"

# Stale lock (>15s) recovery
stale_out="$tmp/out-stale"
mkdir -p "$stale_out/.write.lock"
echo $(( $(date +%s) - 20 )) > "$stale_out/.write.lock/ts"
(cd "$proj" && "$bin" --no-open --out "$stale_out" >/dev/null 2>&1); rc=$?
ok "$rc" "stale lock recovery exits 0"
expect "$stale_out/status.js" 'S.tasks.length >= 3' "stale lock recovery writes valid status.js"
[ "$(ls -A "$stale_out")" = status.js ]; ok $? "stale lock recovery cleans up lock directory"

# Large (> 4 MB) transcript.jsonl stays fast (< 2s) and captures tail token/model record
big_app="$tmp/big-agy-app"
big_jd="$big_app/junk-drawer"
mkdir -p "$big_jd/orch/_agents/root-big" "$big_app/brain/big-sub/.system_generated/logs"
printf '{"id":"big-sub","type":"implementer","role":"Impl Big","status":"running","spawned_at":1800000000000}\n' \
  >"$big_jd/orch/_agents/root-big/big-sub.json"
python3 - "$big_app/brain/big-sub/.system_generated/logs/transcript.jsonl" <<'PY'
import sys
p = sys.argv[1]
pad_line = '{"step_index":0,"source":"TOOL","type":"TOOL_RESULT","content":"' + ('x' * 1000) + '"}\n'
with open(p, "w", encoding="utf-8") as f:
    for _ in range(4500):
        f.write(pad_line)
    f.write('{"step_index":4501,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-2.5-pro","input_tokens":45000,"cache_read_tokens":55000}\n')
PY
big_res=$(python3 - "$bin" "$proj" "$big_app" "$big_jd" "$tmp/out-big" <<'PY'
import os, subprocess, sys, time
bin_p, proj, app, jd, out = sys.argv[1:]
env = {k: v for k, v in os.environ.items() if k not in ("CLAUDECODE", "CLAUDE_CONFIG_DIR")}
env.update({"ANTIGRAVITY_APP_DATA_DIR": app, "JD_DATA": jd, "JUNK_DRAWER_RUNTIME": "agy", "ORCH_STATUS_NO_USAGE": "1", "ORCH_SESSION": "root-big"})
t0 = time.monotonic()
r = subprocess.run([bin_p, "--no-open", "--out", out], cwd=proj, env=env, capture_output=True, text=True)
dt = time.monotonic() - t0
print(f"{r.returncode} {dt:.3f}")
PY
)
big_rc=${big_res%% *}
big_dt=${big_res##* }
[ "$big_rc" = 0 ]; ok $? "large transcript orch-status exits 0"
python3 -c 'import sys; sys.exit(0 if float(sys.argv[1]) < 2.0 else 1)' "$big_dt"; ok $? "large >4MB transcript finishes fast (${big_dt}s < 2.0s)"
expect "$tmp/out-big/status.js" 'S.agents.some(a => a.name === "Impl Big" && a.ctx === "100k" && a.model === "gemini-2.5-pro")' "large transcript captures tail tokens and model"

# > 512 KiB TOOL_RESULT line after PLANNER_RESPONSE still reports tokens and model (2 MiB window vs old 256 KiB)
mkdir -p "$big_app/brain/big-tail/.system_generated/logs"
printf '{"id":"big-tail","type":"implementer","role":"Impl Tail","status":"running","spawned_at":1800000000000}\n' \
  >"$big_jd/orch/_agents/root-big/big-tail.json"
python3 - "$big_app/brain/big-tail/.system_generated/logs/transcript.jsonl" <<'PY'
import sys
p = sys.argv[1]
with open(p, "w", encoding="utf-8") as f:
    f.write('{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-2.5-flash","input_tokens":33000,"cache_read_tokens":44000}\n')
    f.write('{"step_index":2,"source":"TOOL","type":"TOOL_RESULT","content":"' + ('y' * 700000) + '"}\n')
PY
(cd "$proj" && env -u CLAUDECODE -u CLAUDE_PLUGIN_ROOT ANTIGRAVITY_APP_DATA_DIR="$big_app" JD_DATA="$big_jd" JUNK_DRAWER_RUNTIME=agy ORCH_STATUS_NO_USAGE=1 ORCH_SESSION="root-big" "$bin" --no-open --out "$tmp/out-big-tail" >/dev/null 2>&1)
expect "$tmp/out-big-tail/status.js" 'S.agents.some(a => a.name === "Impl Tail" && a.ctx === "77k" && a.model === "gemini-2.5-flash")' "transcript with >512 KiB trailing TOOL_RESULT still captures tokens and model"

# ---------------------------------------------------------------- Blocker 1: Claude hooks skip & live status.js preservation
mkdir -p "$claude_dash" "$CLAUDE_CONFIG_DIR/junkd/orch/_agents/sid-live"
: > "$claude_dash/open"
printf '{"type":"junkd:verify-coordinator","tokens":30000}\n' >"$CLAUDE_CONFIG_DIR/junkd/orch/_agents/sid-live/ver-T99.json"
cat > "$claude_dash/status.js" <<'JS'
window.ORCH = {"mock":false,"generatedAt":1799999900000,"repo":"auto-proj","branch":"main","window":{"start":1799913500000,"end":1799999900000},"tasks":[{"id":"T99","title":"Auto refreshed","column":"in_progress","implementer":"impl-T99","verifier":"ver-T99","worktree":".worktrees/T99","lastActivity":1799999900000,"phases":[{"agent":"impl-T99","model":"opus","kind":"implement","start":1799999800000,"end":1799999900000,"ctx":"42k","id":"a-live","open":true}]}],"agents":[{"id":"a-live","name":"impl-T99","role":"implementer","model":"opus","status":"running","lastCallSec":1,"ctx":"42k","events":[{"t":1799999850000,"text":"Edit foo.ts","kind":"info"}]},{"id":"a-stop","name":"ver-T99","role":"verify-coordinator","model":"sonnet","status":"running","lastCallSec":5,"ctx":"30k"}],"events":[{"t":1799999800000,"text":"impl-T99 started","kind":"info"}],"usage":{},"watchdog":{}};
JS
before_claude=$(cat "$claude_dash/status.js")
(cd "$auto_proj" && CLAUDECODE=1 CLAUDE_PLUGIN_ROOT="$junkd" "$state_bin" set T99 in_progress >/dev/null)
sleep 0.3
[ "$(cat "$claude_dash/status.js")" = "$before_claude" ]; ok $? "orch-state inside active Claude hooks session skips clobbering Claude status.js"

# External orch-status --no-open preserves phases, implementer, verifier, worktree, lastActivity, events, and running live agents not yet stopped
(cd "$auto_proj" && ORCH_SESSION=sid-live "$bin" --no-open --out "$claude_dash" >/dev/null 2>&1)
expect "$claude_dash/status.js" '
  S.tasks.find(t => t.id === "T99").column === "in_progress" &&
  S.tasks.find(t => t.id === "T99").implementer === "impl-T99" &&
  S.tasks.find(t => t.id === "T99").verifier === "ver-T99" &&
  S.tasks.find(t => t.id === "T99").worktree === ".worktrees/T99" &&
  S.tasks.find(t => t.id === "T99").lastActivity === 1799999900000 &&
  Array.isArray(S.tasks.find(t => t.id === "T99").phases) &&
  S.tasks.find(t => t.id === "T99").phases[0].agent === "impl-T99" &&
  S.events.length === 1 && S.events[0].text === "impl-T99 started" &&
  S.agents.some(a => a.name === "impl-T99" && a.status === "running") &&
  !S.agents.some(a => a.name === "ver-T99" && a.status === "running") &&
  S.agents.some(a => a.name === "ver-T99" && a.status === "done")
' "external orch-status preserves live phases, task metadata, events, and unstopped agents"
rm -f "$claude_dash/open"

# ---------------------------------------------------------------- Blocker 2: sha1sum fallback & cross-worktree refresh
sha1_only="$tmp/sha1-only"
mkdir -p "$sha1_only"
for tool in bash printf md5sum sha1sum; do
  p=$(command -v "$tool" 2>/dev/null) && [ -n "$p" ] && ln -sf "$p" "$sha1_only/$tool"
done
if [ -x "$sha1_only/sha1sum" ]; then
  h_sha1=$(PATH="$sha1_only" bash -c '. "$1" && jd_hash8 "$2"' _ "$junkd/bin/host-lib" "/sample/repo")
  h_py=$(python3 -c 'import hashlib,sys; print(hashlib.sha1(sys.argv[1].encode()).hexdigest()[:8])' "/sample/repo")
  [ "$h_sha1" = "$h_py" ]; ok $? "host-lib jd_hash8 uses sha1sum when shasum is absent (matches hashlib.sha1)"
fi

cw_repo="$tmp/cw-repo"
cw_sib="$tmp/cw-sib"
mkdir -p "$cw_repo/.orch/tasks"
git -C "$cw_repo" init -q -b main
printf -- '---\ntasks_dir: .orch/tasks\n---\n' >"$cw_repo/.orch/config.md"
printf -- '---\nid: CW1\ntitle: Cross worktree\nstatus: todo\n---\n' >"$cw_repo/.orch/tasks/CW1.md"
git -C "$cw_repo" add -A
git -C "$cw_repo" -c user.email=t@t -c user.name=t commit -qm "track orch"
git -C "$cw_repo" worktree add -q "$cw_repo/.worktrees/orch" -b orch/run main
git -C "$cw_repo" worktree add -q "$cw_sib" -b feat/sib main
[ -f "$cw_repo/.worktrees/orch/.orch/tasks/CW1.md" ] && [ -f "$cw_sib/.orch/tasks/CW1.md" ]; ok $? "cross-worktree fixture has tracked .orch in worktrees"
cw_hash=$(. "$junkd/bin/host-lib" && jd_hash8 "$cw_repo")
cw_dash="$CLAUDE_CONFIG_DIR/junkd/orch/dashboard/$cw_hash"
mkdir -p "$cw_dash"
: > "$cw_dash/open"
(cd "$cw_repo/.worktrees/orch" && "$state_bin" set CW1 in_progress >/dev/null)
wait_js "$cw_dash/status.js" 'S.branch === "main" && S.tasks.some(t => t.id === "CW1" && t.column === "in_progress")'
ok $? "orch-state inside .worktrees/orch (tracked .orch) refreshes main dashboard with main branch header"
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [ ! -d "$cw_dash/.write.lock" ] && break; sleep 0.05; done
(cd "$cw_sib" && "$state_bin" set CW1 done >/dev/null)
wait_js "$cw_dash/status.js" 'S.branch === "main" && S.tasks.some(t => t.id === "CW1" && t.column === "done")'
ok $? "orch-state inside sibling worktree refreshes main dashboard with main branch header"
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [ ! -d "$cw_dash/.write.lock" ] && break; sleep 0.05; done
rm -f "$cw_dash/open"

# ---------------------------------------------------------------- Major 3: unset env vars & Codex child thread discovery
auto_home="$tmp/auto-home"
auto_hash2=$(. "$junkd/bin/host-lib" && jd_hash8 "$cw_repo")
mkdir -p "$auto_home/.gemini/antigravity-cli/junk-drawer/orch/dashboard/$auto_hash2"
: > "$auto_home/.gemini/antigravity-cli/junk-drawer/orch/dashboard/$auto_hash2/open"
mkdir -p "$auto_home/.codex/junk-drawer/orch/dashboard/$auto_hash2/root-thr"
: > "$auto_home/.codex/junk-drawer/orch/dashboard/$auto_hash2/root-thr/open"
python3 - "$auto_home/.codex/state_5.sqlite" "$cw_repo" <<'PY'
import sqlite3, sys
db, repo = sys.argv[1], sys.argv[2]
with sqlite3.connect(db) as c:
    c.execute("CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, agent_nickname TEXT, agent_role TEXT, model TEXT, title TEXT, first_user_message TEXT)")
    c.execute("CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT, status TEXT)")
    c.execute("INSERT INTO threads VALUES ('root-thr', ?, '', 'orchestrator', 'gpt-5', 'root', 'hi')", (repo,))
    c.execute("INSERT INTO threads VALUES ('child-thr', ?, 'Worker', 'implementer', 'gpt-5', 'child', 'work')", (repo,))
    c.execute("INSERT INTO thread_spawn_edges VALUES ('root-thr', 'child-thr', 'open')")
    c.commit()
PY
(cd "$cw_repo" && env -u ANTIGRAVITY_APP_DATA_DIR -u JD_DATA -u CODEX_HOME -u JUNK_DRAWER_RUNTIME -u JD_HOST -u CLAUDE_CONFIG_DIR -u CLAUDECODE -u CLAUDE_PLUGIN_ROOT \
  HOME="$auto_home" CODEX_THREAD_ID="child-thr" "$state_bin" set CW1 blocked >/dev/null)
wait_js "$auto_home/.gemini/antigravity-cli/junk-drawer/orch/dashboard/$auto_hash2/status.js" 'S.tasks.some(t => t.id === "CW1" && t.column === "blocked")'
ok $? "orch-state with unset ANTIGRAVITY_APP_DATA_DIR refreshes default agy dashboard"
wait_js "$auto_home/.codex/junk-drawer/orch/dashboard/$auto_hash2/root-thr/status.js" 'S.tasks.some(t => t.id === "CW1" && t.column === "blocked") && S.agents.length === 1 && S.agents[0].name.includes("child-thr")'
ok $? "orch-state from Codex child thread with unset CODEX_HOME refreshes root dashboard with root ORCH_SESSION agents"
for d in "$auto_home/.gemini/antigravity-cli/junk-drawer/orch/dashboard/$auto_hash2" "$auto_home/.codex/junk-drawer/orch/dashboard/$auto_hash2/root-thr"; do
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [ ! -d "$d/.write.lock" ] && break; sleep 0.05; done
done

# ---------------------------------------------------------------- Major 6: >6 .dirty drain & Darwin GNU stat _lock_age
dirty_out="$tmp/out-dirty"
dirty_spy="$tmp/dirty-spy"
mkdir -p "$dirty_spy" "$dirty_out"
printf '0\n' > "$tmp/dirty.cnt"
cat > "$dirty_spy/mv" <<SH
#!/bin/sh
n=\$(cat "$tmp/dirty.cnt")
n=\$((n + 1))
printf '%s\n' "\$n" > "$tmp/dirty.cnt"
if [ "\$n" -le 7 ]; then
  : > "$dirty_out/.dirty"
fi
exec $(command -v mv) "\$@"
SH
chmod +x "$dirty_spy/mv"
(cd "$proj" && PATH="$dirty_spy:$PATH" "$bin" --no-open --out "$dirty_out" >/dev/null 2>&1); rc=$?
ok "$rc" ">6 .dirty signals: initial orch-status exits 0"
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30; do
  [ "$(cat "$tmp/dirty.cnt")" -ge 8 ] && [ ! -e "$dirty_out/.dirty" ] && [ ! -d "$dirty_out/.write.lock" ] && break
  sleep 0.05
done
[ "$(cat "$tmp/dirty.cnt")" -ge 8 ] && [ ! -e "$dirty_out/.dirty" ] && [ "$(ls -A "$dirty_out")" = status.js ]; ok $? ">6 .dirty signals drain via trailing refresh and leave no .dirty or lock stranded"
expect "$dirty_out/status.js" 'S.tasks.length >= 3' ">6 .dirty drain writes final valid status.js"

# Darwin GNU stat fallback in _lock_age (no ts file, uname=Darwin, stat rejects -f %m and supports -c %Y)
gstat_spy="$tmp/gstat-spy"
gstat_out="$tmp/out-gstat"
mkdir -p "$gstat_spy" "$gstat_out/.write.lock"
printf '#!/bin/sh\necho Darwin\n' > "$gstat_spy/uname"
cat > "$gstat_spy/stat" <<'SH'
#!/bin/sh
if [ "$1" = "-f" ]; then
  echo "stat: invalid option or filesystem info" >&2
  exit 1
fi
if [ "$1" = "-c" ] && [ "$2" = "%Y" ]; then
  echo $(( $(date +%s) - 25 ))
  exit 0
fi
exit 1
SH
chmod +x "$gstat_spy"/*
(cd "$proj" && PATH="$gstat_spy:$PATH" "$bin" --no-open --out "$gstat_out" >/dev/null 2>&1); rc=$?
ok "$rc" "Darwin GNU stat fallback in _lock_age recovers stale lock without ts file"
expect "$gstat_out/status.js" 'S.tasks.length >= 3' "Darwin GNU stat fallback writes valid status.js"
[ "$(ls -A "$gstat_out")" = status.js ]; ok $? "Darwin GNU stat fallback cleans up lock directory"

# ---------------------------------------------------------------- relayd.sock live & recent relay workers
relay_root="$tmp/relay-test"
relay_sock_absent="$relay_root/absent/relayd.sock"
relay_py_spy="$tmp/relay-py-spy"
mkdir -p "$relay_py_spy"
cat > "$relay_py_spy/python3" <<SH
#!/bin/sh
: > "$tmp/relay-py-called"
exit 99
SH
chmod +x "$relay_py_spy/python3"
rm -f "$tmp/relay-py-called"
(cd "$proj" && RELAY_SOCK="$relay_sock_absent" PATH="$relay_py_spy:$PATH" "$bin" --no-open --out "$tmp/out-relay-absent" >/dev/null 2>&1); rc=$?
ok "$rc" "relay absent socket: orch-status exits 0"
[ ! -e "$tmp/relay-py-called" ] && [ ! -e "$relay_sock_absent" ]; ok $? "relay absent socket: zero python3 spawn and never auto-spawns relayd"
expect "$tmp/out-relay-absent/status.js" '!S.agents.some(a => a.role === "relay" || a.source === "relay")' "relay absent socket: returns no relay agents"

# Linked worktree & unrelated repo for relay scoping tests
relay_wt="$proj/.worktrees/wt-relay"
relay_other="$tmp/relay-other-repo"
mkdir -p "$proj/sub" "$relay_other"
git -C "$proj" worktree add -q "$relay_wt" -b feat/wt-relay 2>/dev/null
git -C "$relay_other" init -q -b main

# Mock Unix socket server for relayd.sock (active, waiting_for_boss, done, cancelled, and unrelated repo)
mkdir -p "$relay_root/state"
relay_sock="$relay_root/state/relayd.sock"
python3 - "$relay_sock" "$proj" "$relay_wt" "$relay_other" "$tmp/relay-srv.pid" <<'PY' &
import json, os, socket, sys

sock_path, proj, wt, other, pid_file = sys.argv[1:6]
if os.path.exists(sock_path):
    os.unlink(sock_path)
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(sock_path)
srv.listen(8)
with open(pid_file, "w") as pf:
    pf.write(str(os.getpid()))

jobs = [
    {
        "job_id": "job_run_1",
        "label": "audit-auth",
        "status": "running",
        "cwd": proj,
        "model": "swift-qwen4-35b-a3b",
        "steps": 4,
        "active_step_label": "Scanning auth middleware",
        "usage": {"total_tokens": 18400},
        "started_at": 1799999940000,
        "updated_at": 1799999990000,
        "completed_at": None,
        "tool_calls": [
            {"id": "c1", "tool": "rg auth src/", "status": "completed", "exit_code": 0, "started_at": 1799999950000},
            {"id": "c2", "tool": "npm test", "status": "inProgress", "started_at": 1799999990000},
        ],
    },
    {
        "job_id": "job_wait_2",
        "status": "waiting_for_boss",
        "cwd": wt,
        "model": "asv2.5-coder",
        "steps": 3,
        "pending_question": "Drop legacy table?",
        "started_at": 1799999900000,
        "updated_at": 1799999985000,
        "completed_at": None,
        "tool_calls": [],
    },
    {
        "job_id": "job_done_3",
        "label": "docs-pass",
        "status": "done",
        "cwd": proj + "/sub",
        "model": None,
        "steps": 5,
        "usage": {"input_tokens": 4000, "output_tokens": 1200},
        "started_at": 1799999700000,
        "completed_at": 1799999820000,
        "tool_calls": [
            {"id": "c3", "cmd": "pytest", "status": "failed", "exit_code": 1, "started_at": 1799999800000},
        ],
    },
    {
        "job_id": "job_cancel_4",
        "status": "cancelled",
        "cwd": proj,
        "error": "Cancelled by user",
        "started_at": 1799999600000,
        "completed_at": 1799999650000,
        "tool_calls": [],
    },
    {
        "job_id": "job_other_5",
        "label": "other-repo-job",
        "status": "running",
        "cwd": other,
        "model": "other-model",
        "started_at": 1799999950000,
        "tool_calls": [],
    },
]

srv.settimeout(10.0)
try:
    while True:
        try:
            conn, _ = srv.accept()
        except socket.timeout:
            break
        with conn:
            conn.settimeout(2.0)
            data = conn.recv(4096)
            if not data:
                continue
            req = json.loads(data.decode("utf-8").splitlines()[0])
            if req.get("method") == "status":
                resp = {"id": req.get("id", 1), "result": {"jobs": jobs}}
                conn.sendall((json.dumps(resp) + "\n").encode("utf-8"))
finally:
    srv.close()
    try:
        os.unlink(sock_path)
    except OSError:
        pass
PY
relay_srv_pid=$!
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [ -S "$relay_sock" ] && break; sleep 0.05; done
[ -S "$relay_sock" ]; ok $? "mock relayd.sock started"

# Query via RELAY_HOME hierarchy (discovers $RELAY_HOME/state/relayd.sock)
(cd "$proj" && RELAY_HOME="$relay_root" "$bin" --no-open --out "$tmp/out-relay-live" >/dev/null 2>&1); rc=$?
ok "$rc" "relay live socket: orch-status exits 0"
expect "$tmp/out-relay-live/status.js" '
  const rel = S.agents.filter(a => a.source === "relay");
  const r1 = rel.find(a => a.id === "job_run_1");
  const r2 = rel.find(a => a.id === "job_wait_2");
  const r3 = rel.find(a => a.id === "job_done_3");
  const r4 = rel.find(a => a.id === "job_cancel_4");
  rel.length === 4 &&
  !rel.some(a => a.id === "job_other_5") &&
  r1 && r1.name === "audit-auth" && r1.role === "relay" && r1.model === "swift-qwen4-35b-a3b" &&
    r1.status === "running" && r1.lastStep === "Scanning auth middleware" &&
    r1.tokens === 18400 && r1.ctx === "18k" && r1.startedAt === 1799999940000 && r1.endedAt === null &&
    r1.lastCallSec === 10 && r1.events.length === 2 &&
    r1.events[0].text === "npm test (inProgress)" && r1.events[0].kind === "info" &&
    r1.events[1].text === "rg auth src/ (exit 0)" && r1.events[1].kind === "pass" &&
  r2 && r2.name === "job_wait_2" && r2.status === "waiting" &&
    r2.lastStep === "ask_boss: Drop legacy table?" && r2.worktree.endsWith("/.worktrees/wt-relay") &&
  r3 && r3.name === "docs-pass" && r3.status === "done" && r3.model === "relay" &&
    r3.lastStep === "step 5" && r3.tokens === 5200 && r3.ctx === "5k" &&
    r3.endedAt === 1799999820000 && r3.events[0].kind === "fail" &&
  r4 && r4.status === "failed" && r4.deadNote === "Cancelled by user"
' "relay live socket: maps running, waiting_for_boss (worktree), done (subdir), cancelled, and excludes unrelated repo"

# agy mode also receives live relay jobs
(cd "$proj" && env -u CLAUDECODE -u CLAUDE_PLUGIN_ROOT JUNK_DRAWER_RUNTIME=agy ANTIGRAVITY_APP_DATA_DIR="$agy_app" JD_DATA="$agy_jd" RELAY_SOCK="$relay_sock" "$bin" --no-open --out "$tmp/out-relay-agy" >/dev/null 2>&1); rc=$?
ok "$rc" "relay live socket on agy: exits 0"
expect "$tmp/out-relay-agy/status.js" 'S.agents.filter(a => a.source === "relay").length === 4' "relay live socket on agy: includes matching relay jobs"

# Stop mock server and verify stale relay jobs in previous status.js do NOT linger when relayd is gone
kill "$relay_srv_pid" 2>/dev/null || true
wait "$relay_srv_pid" 2>/dev/null || true
rm -f "$relay_sock"
(cd "$proj" && RELAY_SOCK="$relay_sock" "$bin" --no-open --out "$tmp/out-relay-live" >/dev/null 2>&1); rc=$?
ok "$rc" "relay stopped: subsequent orch-status exits 0"
expect "$tmp/out-relay-live/status.js" '!S.agents.some(a => a.source === "relay")' "relay stopped: stale relay rows from previous status.js are not resurrected"

# Unresponsive socket (accepts connection, never sends reply) fails open within timeout
hung_sock="$relay_root/state/hung.sock"
python3 - "$hung_sock" <<'PY' &
import os, socket, sys, time
p = sys.argv[1]
if os.path.exists(p): os.unlink(p)
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.bind(p)
s.listen(4)
s.settimeout(5.0)
try:
    conn, _ = s.accept()
    time.sleep(3.0)
    conn.close()
except Exception:
    pass
finally:
    s.close()
    try: os.unlink(p)
    except OSError: pass
PY
hung_pid=$!
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [ -S "$hung_sock" ] && break; sleep 0.05; done
hung_res=$(python3 - "$bin" "$proj" "$hung_sock" "$tmp/out-relay-hung" <<'PY'
import os, subprocess, sys, time
bin_p, proj, sock, out = sys.argv[1:5]
env = dict(os.environ, RELAY_SOCK=sock, ORCH_STATUS_NO_USAGE="1")
t0 = time.monotonic()
r = subprocess.run([bin_p, "--no-open", "--out", out], cwd=proj, env=env, capture_output=True, text=True)
print(f"{r.returncode} {time.monotonic() - t0:.3f}")
PY
)
kill "$hung_pid" 2>/dev/null || true
wait "$hung_pid" 2>/dev/null || true
hung_rc=${hung_res%% *}
hung_dt=${hung_res##* }
[ "$hung_rc" = 0 ]; ok $? "unresponsive relayd.sock: orch-status fails open with exit 0"
python3 -c 'import sys; sys.exit(0 if float(sys.argv[1]) < 1.5 else 1)' "$hung_dt"; ok $? "unresponsive relayd.sock: bounded timeout (${hung_dt}s < 1.5s)"
expect "$tmp/out-relay-hung/status.js" 'S.tasks.length >= 3 && !S.agents.some(a => a.source === "relay")' "unresponsive relayd.sock: writes valid status.js without relay agents"
git -C "$proj" worktree remove --force "$relay_wt" 2>/dev/null || true

echo "orch-status tests: $pass passed, $fails failed"
[ "$fails" = 0 ] || exit 1
echo "orch-status tests passed"
