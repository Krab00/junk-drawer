#!/usr/bin/env bash
# Comprehensive tests for plugins/junkd/skills/orch/bin/orch-agy-hook:
# - Local Python stdlib mock ConversationService HTTP server (GetConversation & ListConversations + CSRF/Connect headers + disk cache + offline fallback)
# - SessionStart (ORCHESTRATOR.md injection, STE.md off by default vs on when core_output_style=ste, low-cache metadata.user_markdown with empty systemMessage, subagent no-op, strict protojson keys)
# - PreInvocation watchdog (stalled running subagent > orch_stall_minutes, silent death without Stop record, subagent pass-through)
# - PreToolUse orchGuard (root edit_file/write_file blocked on src/, allowed on .orch/tasks/T1.md, symlink escape blocked in .orch/, arbitrary run_command blocked, bin/orch-state and read-only git allowed, subagent pass-through, reviewer send_message blocked, implementer <400k allowed and >=400k blocked, fable/always/off guard modes)
# - PreToolUse mid-turn ahandoff 300k gate (blocks src/ edits & invoke_subagent at >=300k, allows handoff-path & handoffs/*.md, blocks symlink escape in handoffs/, factory worker root vs subagent)
# - PostToolUse & Stop (records invoke_subagent spawn, writes final token usage on Stop, refreshes open dashboard status.js)
# Bash 3.2 / BSD portable.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
tmp_raw=$(mktemp -d "${TMPDIR:-/tmp}/orch-agy-hook-$$.XXXXXX")
tmp=$(cd "$tmp_raw" && pwd -P)
mock_pid=""
cleanup() {
    if [ -n "$mock_pid" ]; then
        kill "$mock_pid" 2>/dev/null || true
        wait "$mock_pid" 2>/dev/null || true
    fi
    rm -rf "$tmp"
}
trap cleanup EXIT

pass_n=0
fail() { echo "orch-agy-hook tests: FAIL: $*" >&2; exit 1; }
ok() { pass_n=$((pass_n + 1)); }

hook="$root/plugins/junkd/skills/orch/bin/orch-agy-hook"
link_junkd="$root/plugins/junkd/skills/junkd/bin/orch-agy-hook"
link_root="$root/plugins/junkd/bin/orch-agy-hook"

# ---------------------------------------------------------------- 0. Layout & symlink invariants
[ -f "$hook" ] && [ ! -L "$hook" ] && [ -x "$hook" ] || fail "skills/orch/bin/orch-agy-hook must be a real executable file"
[ -L "$link_junkd" ] && [ "$(readlink "$link_junkd")" = "../../orch/bin/orch-agy-hook" ] ||
    fail "skills/junkd/bin/orch-agy-hook must be a relative symlink to ../../orch/bin/orch-agy-hook"
[ "$link_root" -ef "$hook" ] || fail "plugins/junkd/bin/orch-agy-hook does not resolve to skills/orch/bin/orch-agy-hook"
ok

# Base isolated environment stripping all host and Antigravity env vars
fake_home="$tmp/home with space"
app_dir="$tmp/agy app"
jd_data="$app_dir/junk-drawer"
ws="$tmp/repo with space"
mkdir -p "$fake_home" "$app_dir/brain" "$jd_data" "$ws/.orch/tasks" "$ws/src" "$ws/bin" "$ws/handoffs"
ln -s "$root/plugins/junkd/skills/orch/bin/orch-state" "$ws/bin/orch-state"
printf 'export const x = 1;\n' > "$ws/src/app.ts"
printf -- '---\nid: T1\ntitle: Demo\nstatus: in_progress\n---\n' > "$ws/.orch/tasks/T1.md"

base_env=(
    env
    -u CLAUDECODE -u CLAUDE_CONFIG_DIR -u CLAUDE_PLUGIN_ROOT -u CLAUDE_CODE_SESSION_ID
    -u CODEX_HOME -u CODEX_THREAD_ID
    -u KIMI_CODE_HOME -u KIMI_PLUGIN_ROOT
    -u OPENCODE -u OPENCODE_PID -u JUNK_DRAWER_RUNTIME
    -u ANTIGRAVITY_AGENT -u ANTIGRAVITY_CONVERSATION_ID -u ANTIGRAVITY_TRAJECTORY_ID
    -u ANTIGRAVITY_APP_DATA_DIR -u ANTIGRAVITY_LS_ADDRESS -u ANTIGRAVITY_CSRF_TOKEN
    -u ANTIGRAVITY_SOURCE_METADATA -u ANTIGRAVITY_CLI_ALIAS
    -u PLUGIN_ROOT -u PLUGIN_DATA -u JD_DATA -u JUNKD_FACTORY_WORKER -u ORCH_INJECT_RULES
    HOME="$fake_home"
    ANTIGRAVITY_APP_DATA_DIR="$app_dir"
    JD_DATA="$jd_data"
)

# ---------------------------------------------------------------- 1. Mock ConversationService HTTP server
mock_db="$tmp/mock_conversations.json"
mock_hits="$tmp/mock_hits.log"
mock_addr_file="$tmp/mock_addr.txt"
cat > "$mock_db" <<'JSON'
{
  "conversations": {
    "root-conv-1": {
      "id": "root-conv-1",
      "metadata": {
        "createTime": "2026-11-28T01:00:00Z",
        "parentConversationId": "",
        "rootConversationId": "root-conv-1",
        "tags": []
      },
      "annotations": {"title": "Main Orchestrator"},
      "state": {"summary": "Main", "runState": "RUN_STATE_RUNNING", "updateTime": "2026-11-28T01:05:00Z"}
    },
    "sub-conv-1": {
      "id": "sub-conv-1",
      "metadata": {
        "createTime": "2026-11-28T01:01:00Z",
        "parentConversationId": "root-conv-1",
        "rootConversationId": "root-conv-1",
        "tags": []
      },
      "annotations": {"title": "Implementer T1"},
      "state": {"summary": "Subagent", "runState": "RUN_STATE_RUNNING", "updateTime": "2026-11-28T01:05:00Z"}
    },
    "worker-conv-1": {
      "id": "worker-conv-1",
      "metadata": {
        "createTime": "2026-11-28T01:02:00Z",
        "parentConversationId": "",
        "rootConversationId": "worker-conv-1",
        "tags": []
      },
      "annotations": {"title": "Factory Worker"},
      "state": {"summary": "Worker", "runState": "RUN_STATE_RUNNING", "updateTime": "2026-11-28T01:05:00Z"}
    },
    "worker-sub-1": {
      "id": "worker-sub-1",
      "metadata": {
        "createTime": "2026-11-28T01:03:00Z",
        "parentConversationId": "worker-conv-1",
        "rootConversationId": "worker-conv-1",
        "tags": []
      },
      "annotations": {"title": "Worker Implementer"},
      "state": {"summary": "Worker child", "runState": "RUN_STATE_RUNNING", "updateTime": "2026-11-28T01:05:00Z"}
    }
  }
}
JSON
: > "$mock_hits"

python3 - "$mock_db" "$mock_hits" "$mock_addr_file" <<'PY' &
import http.server
import json
import sys

db_path, hits_path, addr_path = sys.argv[1], sys.argv[2], sys.argv[3]


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(length).decode("utf-8") if length > 0 else "{}"
        body = json.loads(raw) if raw.strip() else {}
        csrf = self.headers.get("x-antigravity-csrf-token", "")
        proto = self.headers.get("Connect-Protocol-Version", "")
        with open(hits_path, "a", encoding="utf-8") as hf:
            hf.write(json.dumps({"path": self.path, "csrf": csrf, "proto": proto, "body": body}) + "\n")

        if csrf != "test-csrf-secret" or proto != "1":
            self.send_response(403)
            self.end_headers()
            self.wfile.write(b'{"code":"permission_denied"}')
            return

        with open(db_path, "r", encoding="utf-8") as f:
            convs = json.load(f).get("conversations", {})

        if self.path == "/product.v1.ConversationService/GetConversation":
            cid = body.get("conversationId", "")
            if cid in convs:
                out = json.dumps(convs[cid]).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(out)
            else:
                self.send_response(404)
                self.end_headers()
                self.wfile.write(b'{"code":"not_found"}')
            return

        if self.path == "/product.v1.ConversationService/ListConversations":
            parent_filter = body.get("parentConversationId")
            items = []
            for c in convs.values():
                p = c.get("metadata", {}).get("parentConversationId", "")
                if parent_filter is None or p == parent_filter:
                    items.append(c)
            out = json.dumps({"conversations": items}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(out)
            return

        self.send_response(404)
        self.end_headers()


srv = http.server.HTTPServer(("127.0.0.1", 0), Handler)
with open(addr_path, "w", encoding="utf-8") as af:
    af.write(f"127.0.0.1:{srv.server_port}\n")
srv.serve_forever()
PY
mock_pid=$!

for _ in $(seq 100); do
    [ -s "$mock_addr_file" ] && break
    sleep 0.05
done
[ -s "$mock_addr_file" ] || fail "mock ConversationService HTTP server failed to bind"
ls_addr=$(cat "$mock_addr_file" | tr -d '\r\n')

run_hook() { # <subcommand> <stdin_json> [extra_env...]
    local subcmd="$1" payload="$2"
    shift 2
    printf '%s\n' "$payload" | "${base_env[@]}" \
        ANTIGRAVITY_LS_ADDRESS="$ls_addr" \
        ANTIGRAVITY_CSRF_TOKEN="test-csrf-secret" \
        "$@" \
        "$hook" "$subcmd"
}
ok

# ---------------------------------------------------------------- 2. SessionStart + ConversationService caching
# Root SessionStart: injects ORCHESTRATOR.md, skips STE.md by default (core_output_style="off")
ss_root=$(run_hook session-start "$(jq -cn --arg cwd "$ws" '{conversationId:"root-conv-1",cwd:$cwd,hookEventName:"SessionStart"}')")
jq -e '
    (keys == ["injectSteps"]) and
    (.injectSteps | length == 1) and
    (.injectSteps[0].systemMessage.systemMessage | contains("Orchestrator mode")) and
    ((.injectSteps[0].systemMessage.systemMessage | contains("Simplified Technical English")) | not)
' <<<"$ss_root" >/dev/null || fail "root SessionStart default output unexpected: $ss_root"

# Verify Connect headers and disk cache creation
[ -f "$jd_data/orch/_conv_cache/root-conv-1.json" ] || fail "missing _conv_cache/root-conv-1.json"
jq -e '.parentConversationId == "" and .rootConversationId == "root-conv-1"' "$jd_data/orch/_conv_cache/root-conv-1.json" >/dev/null ||
    fail "bad _conv_cache/root-conv-1.json contents"
hits_before=$(wc -l < "$mock_hits" | tr -d ' ')
[ "$hits_before" = "1" ] || fail "expected 1 GetConversation hit, got $hits_before"

# Second call for root-conv-1 uses disk cache (0 new HTTP hits!)
ss_cached=$(run_hook session-start "$(jq -cn --arg cwd "$ws" '{conversationId:"root-conv-1",cwd:$cwd,hookEventName:"SessionStart"}')")
hits_after=$(wc -l < "$mock_hits" | tr -d ' ')
[ "$hits_after" = "1" ] || fail "expected disk cache hit without new HTTP call, got $hits_after hits"

# Subagent SessionStart: returns strict empty `{}` and caches parentConversationId
ss_sub=$(run_hook session-start "$(jq -cn --arg cwd "$ws" '{conversationId:"sub-conv-1",cwd:$cwd,hookEventName:"SessionStart"}')")
[ "$ss_sub" = "{}" ] || fail "subagent SessionStart must be {}, got: $ss_sub"
jq -e '.parentConversationId == "root-conv-1"' "$jd_data/orch/_conv_cache/sub-conv-1.json" >/dev/null ||
    fail "subagent _conv_cache missing parentConversationId"

# Root SessionStart with core_output_style="ste" AND low cache hit ratio (<60%)
printf '{"core_output_style":"ste","core_cache_check_sessions":10}\n' > "$jd_data/settings.json"
mkdir -p "$app_dir/brain/sub-cold-1/.system_generated/logs"
cat > "$app_dir/brain/sub-cold-1/.system_generated/logs/transcript.jsonl" <<'JSONL'
{"step_index":0,"source":"SYSTEM","type":"SYSTEM_MESSAGE","created_at":"2026-11-28T01:00:00Z","content":"[Message] sender=root-conv-1 content=go"}
{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-28T01:00:05Z","model":"gemini-pro","input_tokens":8000,"cache_read_tokens":2000,"output_tokens":100}
{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-28T01:00:20Z","model":"gemini-pro","input_tokens":7000,"cache_read_tokens":3000,"output_tokens":100}
JSONL

ss_ste_cache=$(run_hook session-start "$(jq -cn --arg cwd "$ws" '{conversationId:"root-conv-1",cwd:$cwd,hookEventName:"SessionStart"}')")
jq -e '
    (keys == ["injectSteps"]) and
    (.injectSteps | length == 3) and
    (.injectSteps[0].systemMessage.systemMessage | contains("Orchestrator mode")) and
    (.injectSteps[1].systemMessage.systemMessage | contains("Simplified Technical English")) and
    (.injectSteps[2].systemMessage.systemMessage == "") and
    (.injectSteps[2].systemMessage.metadata.user_markdown | contains("send_message"))
' <<<"$ss_ste_cache" >/dev/null || fail "SessionStart with STE + low cache failed: $ss_ste_cache"

# Never reads ~/.claude/settings.json even if one exists with conflicting flags
mkdir -p "$fake_home/.claude"
printf '{"pluginConfigs":{"junkd@inline":{"options":{"orch_enabled":false}}}}\n' > "$fake_home/.claude/settings.json"
rm -f "$jd_data/settings.json"
rm -rf "$app_dir/brain/sub-cold-1"
ss_isolated=$(run_hook session-start "$(jq -cn --arg cwd "$ws" '{conversationId:"root-conv-1",cwd:$cwd,hookEventName:"SessionStart"}')")
jq -e '.injectSteps[0].systemMessage.systemMessage | contains("Orchestrator mode")' <<<"$ss_isolated" >/dev/null ||
    fail "SessionStart leaked ~/.claude/settings.json!"
ok

# ---------------------------------------------------------------- 3. PostToolUse + Stop + Offline Subagent Fallback
# Simulate root PostToolUse for invoke_subagent spawning offline-sub-99
post_payload=$(jq -cn --arg cwd "$ws" '{
    conversationId: "root-conv-1",
    cwd: $cwd,
    hookEventName: "PostToolUse",
    toolCall: {
        id: "tc-1",
        name: "invoke_subagent",
        args: {TypeName: "implementer", Role: "Implementer T1", Prompt: "Build T1"}
    },
    toolResult: {conversationId: "offline-sub-99"}
}')
post_out=$(run_hook post-tool-use "$post_payload")
[ "$post_out" = "{}" ] || fail "PostToolUse must output {}, got: $post_out"
[ -f "$jd_data/orch/_agents/root-conv-1/offline-sub-99.json" ] || fail "PostToolUse did not create _agents record"
jq -e '.type == "implementer" and .status == "running"' "$jd_data/orch/_agents/root-conv-1/offline-sub-99.json" >/dev/null ||
    fail "unexpected initial _agents record"

# Delete _conv_cache for offline-sub-99 and call PreToolUse with unreachable ConversationService:
# offline-sub-99 must STILL be recognized as a subagent from _agents/root-conv-1/offline-sub-99.json!
rm -f "$jd_data/orch/_conv_cache/offline-sub-99.json"
offline_sub_edit=$(printf '%s\n' "$(jq -cn --arg cwd "$ws" --arg p "$ws/src/app.ts" '{
    conversationId: "offline-sub-99",
    cwd: $cwd,
    hookEventName: "PreToolUse",
    toolCall: {id: "tc-2", name: "edit_file", args: {Path: $p, Target: "1", Replacement: "2"}}
}')" | "${base_env[@]}" ANTIGRAVITY_LS_ADDRESS="127.0.0.1:1" "$hook" pre-tool-use)
jq -e 'keys == ["decision"] and .decision == "allow"' <<<"$offline_sub_edit" >/dev/null ||
    fail "offline subagent fallback did not allow edit_file: $offline_sub_edit"

# Open dashboard marker -> Stop hook writes final token usage AND refreshes status.js
repo_hash=$(python3 -c 'import hashlib, sys; print(hashlib.sha1(sys.argv[1].encode()).hexdigest()[:8])' "$ws")
mkdir -p "$jd_data/orch/dashboard/$repo_hash"
: > "$jd_data/orch/dashboard/$repo_hash/open"

sub_tx="$app_dir/brain/offline-sub-99/.system_generated/logs/transcript.jsonl"
mkdir -p "${sub_tx%/*}"
cat > "$sub_tx" <<'JSONL'
{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-28T01:10:00Z","model":"gemini-2.5-pro","input_tokens":25000,"cache_read_tokens":150000,"output_tokens":1200}
JSONL

stop_out=$(run_hook stop "$(jq -cn --arg cwd "$ws" --arg tp "$sub_tx" '{
    conversationId: "offline-sub-99",
    cwd: $cwd,
    transcriptPath: $tp,
    hookEventName: "Stop",
    terminationReason: "NO_TOOL_CALL"
}')")
jq -e 'keys == ["decision"] and .decision == "stop"' <<<"$stop_out" >/dev/null || fail "Stop output invalid: $stop_out"
jq -e '
    .status == "done" and
    .input_tokens == 25000 and
    .cache_read_tokens == 150000 and
    .output_tokens == 1200 and
    .used_tokens == 175000 and
    .tokens == 175000 and
    .model == "gemini-2.5-pro" and
    (.stopped_at > 0)
' "$jd_data/orch/_agents/root-conv-1/offline-sub-99.json" >/dev/null ||
    fail "Stop record did not capture final tokens: $(cat "$jd_data/orch/_agents/root-conv-1/offline-sub-99.json")"
for _ in $(seq 60); do
    [ -f "$jd_data/orch/dashboard/$repo_hash/status.js" ] &&
        { rg -qF '"id": "T1"' "$jd_data/orch/dashboard/$repo_hash/status.js" || rg -qF '"id":"T1"' "$jd_data/orch/dashboard/$repo_hash/status.js"; } &&
        [ ! -d "$jd_data/orch/dashboard/$repo_hash/.write.lock" ] && break
    sleep 0.05
done
[ -f "$jd_data/orch/dashboard/$repo_hash/status.js" ] || fail "Stop did not refresh open dashboard status.js"
rg -qF '"id": "T1"' "$jd_data/orch/dashboard/$repo_hash/status.js" ||
    rg -qF '"id":"T1"' "$jd_data/orch/dashboard/$repo_hash/status.js" ||
    fail "refreshed status.js missing task T1"
ok

# ---------------------------------------------------------------- 4. PreInvocation (watchdog: stall & silent death)
python3 - "$mock_db" <<'PY'
import json, sys
p = sys.argv[1]
with open(p, "r", encoding="utf-8") as f:
    db = json.load(f)
convs = db.setdefault("conversations", {})
convs["stalled-sub-1"] = {
    "id": "stalled-sub-1",
    "metadata": {"parentConversationId": "root-conv-1", "rootConversationId": "root-conv-1"},
    "annotations": {"title": "Stalled Implementer"},
    "state": {"runState": "RUN_STATE_RUNNING", "updateTime": "2020-01-01T00:00:00Z"},
}
convs["dead-sub-1"] = {
    "id": "dead-sub-1",
    "metadata": {"parentConversationId": "root-conv-1", "rootConversationId": "root-conv-1"},
    "annotations": {"title": "Crashed Verifier"},
    "state": {"runState": "RUN_STATE_IDLE", "updateTime": "2020-01-01T00:05:00Z"},
}
with open(p, "w", encoding="utf-8") as f:
    json.dump(db, f)
PY
mkdir -p "$app_dir/brain/stalled-sub-1/.system_generated/logs"
printf '{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2020-01-01T00:00:00Z","input_tokens":1000,"cache_read_tokens":0}\n' \
    > "$app_dir/brain/stalled-sub-1/.system_generated/logs/transcript.jsonl"
touch -t 202001010000 "$app_dir/brain/stalled-sub-1/.system_generated/logs/transcript.jsonl"

printf '{"id":"dead-sub-1","type":"verify-coordinator","role":"Crashed Verifier","status":"running","spawned_at":1577836800000}\n' \
    > "$jd_data/orch/_agents/root-conv-1/dead-sub-1.json"

wd_out=$(run_hook pre-invocation "$(jq -cn --arg cwd "$ws" '{conversationId:"root-conv-1",cwd:$cwd,hookEventName:"PreInvocation"}')")
jq -e '
    (keys == ["injectSteps"]) and
    (.injectSteps[0].systemMessage.systemMessage | startswith("watchdog:")) and
    (.injectSteps[0].systemMessage.systemMessage | contains("stalled-sub-1")) and
    (.injectSteps[0].systemMessage.systemMessage | contains("dead-sub-1"))
' <<<"$wd_out" >/dev/null || fail "watchdog PreInvocation did not report stall + silent death: $wd_out"

# Subagent PreInvocation is a no-op `{}`
wd_sub=$(run_hook pre-invocation "$(jq -cn --arg cwd "$ws" '{conversationId:"sub-conv-1",cwd:$cwd,hookEventName:"PreInvocation"}')")
[ "$wd_sub" = "{}" ] || fail "subagent PreInvocation must be {}, got: $wd_sub"
ok

# ---------------------------------------------------------------- 5. PreToolUse (orchGuard rules & symlink escapes)
ptu() { # <conv_id> <tool_name> <args_json> [model_name] [extra_env...]
    local cid="$1" tname="$2" targs="$3" mname="${4:-gemini-4-carbon-medium}"
    shift $(( $# >= 4 ? 4 : $# ))
    run_hook pre-tool-use "$(jq -cn \
        --arg cid "$cid" --arg cwd "$ws" --arg m "$mname" --arg tn "$tname" --argjson ta "$targs" \
        '{conversationId:$cid,cwd:$cwd,modelName:$m,hookEventName:"PreToolUse",toolCall:{id:"t1",name:$tn,args:$ta}}')" "$@"
}
expect_allow() {
    local desc="$1" res="$2"
    jq -e '(keys - ["decision","reason","permissionOverrides","overwrite"] == []) and .decision == "allow"' <<<"$res" >/dev/null ||
        fail "$desc: expected allow, got $res"
}
expect_deny() {
    local desc="$1" needle="$2" res="$3"
    jq -e --arg n "$needle" '(keys - ["decision","reason","permissionOverrides","overwrite"] == []) and .decision == "deny" and (.reason | contains($n))' <<<"$res" >/dev/null ||
        fail "$desc: expected deny containing '$needle', got $res"
}

# 5a. Root coordination tools (including exit_plan_mode & enter_plan_mode) allowed; writing/editing application code blocked
for ctool in exit_plan_mode enter_plan_mode ExitPlanMode EnterPlanMode; do
    ctool_res=$(ptu root-conv-1 "$ctool" '{}')
    jq -e 'keys == ["decision"] and .decision == "allow"' <<<"$ctool_res" >/dev/null ||
        fail "root $ctool expected exact {\"decision\":\"allow\"}, got $ctool_res"
done
expect_allow "root define_subagent in orchestrator mode" "$(ptu root-conv-1 define_subagent '{"TypeName":"implementer"}')"
expect_allow "root schedule /junkd:orch all" "$(ptu root-conv-1 schedule '{"Prompt":"/junkd:orch all"}')"
expect_deny "root schedule /junkd:tldr" "/junkd:orch, /junkd:ahandoff" "$(ptu root-conv-1 schedule '{"Prompt":"/junkd:tldr"}')"
expect_deny "root write src/app.ts" "Orchestrator mode" "$(ptu root-conv-1 write_file "$(jq -cn --arg p "$ws/src/app.ts" '{Path:$p,Content:"bad"}')")"
expect_deny "root edit relative src/app.ts" "Orchestrator mode" "$(ptu root-conv-1 edit_file '{"Path":"src/app.ts","Target":"1","Replacement":"2"}')"
expect_allow "root write .orch/tasks/T1.md" "$(ptu root-conv-1 write_file "$(jq -cn --arg p "$ws/.orch/tasks/T1.md" '{Path:$p,Content:"ok"}')")"
expect_allow "root edit relative .orch/tasks/T1.md" "$(ptu root-conv-1 edit_file '{"Path":".orch/tasks/T1.md","Target":"in_progress","Replacement":"done"}')"
expect_allow "root write brain artifact" "$(ptu root-conv-1 write_file "$(jq -cn --arg p "$app_dir/brain/root-conv-1/scratch/plan.md" '{Path:$p,Content:"plan"}')")"
expect_deny "root write .system_generated transcript" "Orchestrator mode" "$(ptu root-conv-1 write_file "$(jq -cn --arg p "$app_dir/brain/root-conv-1/.system_generated/logs/transcript.jsonl" '{Path:$p,Content:"spoof"}')")"
expect_deny "root write _agents tamper" "Orchestrator mode" "$(ptu root-conv-1 write_file "$(jq -cn --arg p "$jd_data/orch/_agents/root-conv-1/spoof.json" '{Path:$p,Content:"{}"}')" )"

# 5b. Symlink escape inside .orch/ -> ../src/app.ts AND dangling symlink .orch/evil.md -> ../src/new.md MUST BE DENIED!
ln -s ../src/app.ts "$ws/.orch/escape.ts"
ln -s ../src/new_evil.md "$ws/.orch/escape.md"
expect_deny "root write symlink escape .orch/escape.ts" "Orchestrator mode" "$(ptu root-conv-1 write_file "$(jq -cn --arg p "$ws/.orch/escape.ts" '{Path:$p,Content:"pwn"}')")"
expect_deny "root edit symlink escape .orch/escape.ts" "Orchestrator mode" "$(ptu root-conv-1 edit_file '{"Path":".orch/escape.ts","Target":"1","Replacement":"2"}')"
expect_deny "root write dangling symlink escape .orch/escape.md" "Orchestrator mode" "$(ptu root-conv-1 write_file "$(jq -cn --arg p "$ws/.orch/escape.md" '{Path:$p,Content:"pwn"}')")"
expect_deny "root read symlink escape .orch/escape.ts" "Orchestrator mode" "$(ptu root-conv-1 read_file "$(jq -cn --arg p "$ws/.orch/escape.ts" '{Path:$p}')")"
expect_deny "root read src/app.ts" "Orchestrator mode" "$(ptu root-conv-1 read_file "$(jq -cn --arg p "$ws/src/app.ts" '{Path:$p}')")"
expect_allow "root read .orch/tasks/T1.md" "$(ptu root-conv-1 read_file "$(jq -cn --arg p "$ws/.orch/tasks/T1.md" '{Path:$p}')")"

# 5c. run_command guard: blocks npm test & shell redirection/chaining, allows ./bin/orch-state & read-only git
expect_deny "root run npm test" "Orchestrator mode" "$(ptu root-conv-1 run_command '{"CommandLine":"npm test"}')"
expect_deny "root shell redirect" "Orchestrator mode" "$(ptu root-conv-1 run_command '{"CommandLine":"echo x > src/a.ts"}')"
expect_deny "root command chaining after orch-state" "Orchestrator mode" "$(ptu root-conv-1 run_command '{"CommandLine":"./bin/orch-state list; npm test"}')"
expect_deny "root git commit" "Orchestrator mode" "$(ptu root-conv-1 run_command '{"CommandLine":"git commit -am wip"}')"
expect_allow "root ./bin/orch-state" "$(ptu root-conv-1 run_command '{"CommandLine":"./bin/orch-state list"}')"
expect_allow "root cd && ./bin/orch-state" "$(ptu root-conv-1 run_command "$(jq -cn --arg c "cd \"$ws\" && ./bin/orch-state list" '{CommandLine:$c}')")"
expect_allow "root read-only git status" "$(ptu root-conv-1 run_command '{"CommandLine":"git status --short"}')"

# 5d. Subagent pass-through (parentConversationId != "") allows editing src/app.ts and running tests!
expect_allow "subagent edit src/app.ts" "$(ptu sub-conv-1 edit_file "$(jq -cn --arg p "$ws/src/app.ts" '{Path:$p,Target:"1",Replacement:"2"}')")"
expect_allow "subagent write src/app.ts" "$(ptu sub-conv-1 write_file "$(jq -cn --arg p "$ws/src/app.ts" '{Path:$p,Content:"export const x = 2;\n"}')")"
expect_allow "subagent run npm test" "$(ptu sub-conv-1 run_command '{"CommandLine":"npm test"}')"

# 5e. Guard modes (fable | always | off)
# Default guard="fable": non-fable/non-pro model ("flash") passes, while guard="always" blocks on "flash" too, and guard="off" allows on "fable"
expect_allow "fable guard on flash model" "$(ptu root-conv-1 write_file "$(jq -cn --arg p "$ws/src/app.ts" '{Path:$p,Content:"x"}')" "flash")"
printf '{"orch_guard":"always"}\n' > "$jd_data/settings.json"
expect_deny "always guard on flash model" "Orchestrator mode" "$(ptu root-conv-1 write_file "$(jq -cn --arg p "$ws/src/app.ts" '{Path:$p,Content:"x"}')" "flash")"
printf '{"orch_guard":"off"}\n' > "$jd_data/settings.json"
expect_allow "off guard on fable model" "$(ptu root-conv-1 write_file "$(jq -cn --arg p "$ws/src/app.ts" '{Path:$p,Content:"x"}')" "fable")"
rm -f "$jd_data/settings.json"

# 5f. No resuming reviewers + Implementer 400k cap on send_message
for rev_role in verify-coordinator ui-reviewer test-planner task-judge task-goldfish; do
    rid="rev-$rev_role"
    printf '{"id":"%s","type":"%s","status":"done","used_tokens":50000,"tokens":50000,"stopped_at":1700000000000}\n' "$rid" "$rev_role" \
        > "$jd_data/orch/_agents/root-conv-1/$rid.json"
    expect_deny "send_message to $rev_role" "is a reviewer" \
        "$(ptu root-conv-1 send_message "$(jq -cn --arg r "$rid" '{Recipient:$r,Message:"re-check"}')")"
done

# Implementer under 400k (175k from offline-sub-99 Stop earlier, and 399,999): allowed!
expect_allow "send_message to implementer at 175k" \
    "$(ptu root-conv-1 send_message '{"Recipient":"offline-sub-99","Message":"fix lint"}')"

printf '{"id":"impl-under","type":"implementer","status":"done","used_tokens":399999,"tokens":399999}\n' \
    > "$jd_data/orch/_agents/root-conv-1/impl-under.json"
expect_allow "send_message to implementer at 399,999" \
    "$(ptu root-conv-1 send_message '{"Recipient":"impl-under","Message":"fix round 2"}')"

# Implementer at >= 400k (400,000 via record AND via live transcript): DENIED!
printf '{"id":"impl-400k","type":"implementer","status":"done","used_tokens":400000,"tokens":400000}\n' \
    > "$jd_data/orch/_agents/root-conv-1/impl-400k.json"
expect_deny "send_message to implementer at 400k record" "400k" \
    "$(ptu root-conv-1 send_message '{"Recipient":"impl-400k","Message":"fix round 3"}')"

mkdir -p "$app_dir/brain/impl-tx-over/.system_generated/logs"
printf '{"id":"impl-tx-over","type":"lead-implementer","status":"running"}\n' \
    > "$jd_data/orch/_agents/root-conv-1/impl-tx-over.json"
printf '{"step_index":5,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-28T01:20:00Z","input_tokens":50000,"cache_read_tokens":360000,"output_tokens":900}\n' \
    > "$app_dir/brain/impl-tx-over/.system_generated/logs/transcript.jsonl"
expect_deny "send_message to lead-implementer >= 400k transcript" "400k" \
    "$(ptu root-conv-1 send_message '{"Recipient":"impl-tx-over","Message":"fix round 3"}')"
ok

# ---------------------------------------------------------------- 6. Mid-turn ahandoff 300k gate + Factory Worker root vs subagent
mkdir -p "$ws/.orch/factory"
cat > "$ws/.orch/factory/state.json" <<'JSON'
{
  "phase": "RUNNING",
  "worker_conversation_id": "worker-conv-1",
  "threshold": 300
}
JSON

worker_tx="$app_dir/brain/worker-conv-1/.system_generated/logs/transcript.jsonl"
mkdir -p "${worker_tx%/*}"
# Below 300k (250k): invoke_subagent is allowed
printf '{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-28T01:25:00Z","model":"gemini-4-carbon-medium","input_tokens":50000,"cache_read_tokens":200000,"output_tokens":500}\n' \
    > "$worker_tx"
expect_allow "factory worker invoke_subagent below 300k" \
    "$(ptu worker-conv-1 invoke_subagent '{"TypeName":"implementer","Role":"Impl","Prompt":"go"}' "gemini-4-carbon-medium" JUNKD_FACTORY_WORKER=1)"

# At >= 300k (305k): blocks edit_file on src/, blocks invoke_subagent, blocks .orch/tasks/T1.md,
# ALLOWS handoff-path and write_file to handoffs/2026-11-28_abcd1234.md and $JD_DATA/handoffs/...,
# BLOCKS symlink escape in handoffs/!
printf '{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-28T01:26:00Z","model":"gemini-4-carbon-medium","input_tokens":55000,"cache_read_tokens":250000,"output_tokens":500}\n' \
    >> "$worker_tx"

expect_deny "300k gate blocks edit_file on src/" "ahandoff:" \
    "$(ptu worker-conv-1 edit_file '{"Path":"src/app.ts","Target":"1","Replacement":"2"}' "gemini-4-carbon-medium" JUNKD_FACTORY_WORKER=1)"
expect_deny "300k gate blocks invoke_subagent" "ahandoff:" \
    "$(ptu worker-conv-1 invoke_subagent '{"TypeName":"implementer","Role":"Impl","Prompt":"go"}' "gemini-4-carbon-medium" JUNKD_FACTORY_WORKER=1)"
expect_deny "300k gate blocks non-handoff .orch write" "ahandoff:" \
    "$(ptu worker-conv-1 write_file '{"Path":".orch/tasks/T1.md","Content":"nope"}' "gemini-4-carbon-medium" JUNKD_FACTORY_WORKER=1)"
expect_deny "300k gate blocks chained handoff-path" "ahandoff:" \
    "$(ptu worker-conv-1 run_command '{"CommandLine":"handoff-path && npm test"}' "gemini-4-carbon-medium" JUNKD_FACTORY_WORKER=1)"

expect_allow "300k gate allows handoff-path" \
    "$(ptu worker-conv-1 run_command "$(jq -cn --arg c "$root/plugins/junkd/bin/handoff-path" '{CommandLine:$c}')" "gemini-4-carbon-medium" JUNKD_FACTORY_WORKER=1)"
expect_allow "300k gate allows write_file to workspace handoffs/*.md" \
    "$(ptu worker-conv-1 write_file '{"Path":"handoffs/2026-11-28_abcd1234.md","Content":"# Handoff\n"}' "gemini-4-carbon-medium" JUNKD_FACTORY_WORKER=1)"
mkdir -p "$jd_data/handoffs"
expect_allow "300k gate allows write_file to JD_DATA/handoffs/*.md" \
    "$(ptu worker-conv-1 write_file "$(jq -cn --arg p "$jd_data/handoffs/2026-11-28_abcd1234.md" '{Path:$p,Content:"# Handoff\n"}')" "gemini-4-carbon-medium" JUNKD_FACTORY_WORKER=1)"

# Symlink escape in handoffs/ -> ../src/app.ts MUST BE DENIED!
ln -s ../src/app.ts "$ws/handoffs/2026-11-28_evil0000.md"
ln -s ../src/new_escape.md "$ws/handoffs/2026-11-28_evil0001.md"
expect_deny "300k gate blocks symlink escape in handoffs/ to existing file" "ahandoff:" \
    "$(ptu worker-conv-1 write_file '{"Path":"handoffs/2026-11-28_evil0000.md","Content":"pwn"}' "gemini-4-carbon-medium" JUNKD_FACTORY_WORKER=1)"
expect_deny "300k gate blocks dangling symlink escape in handoffs/" "ahandoff:" \
    "$(ptu worker-conv-1 write_file '{"Path":"handoffs/2026-11-28_evil0001.md","Content":"pwn"}' "gemini-4-carbon-medium" JUNKD_FACTORY_WORKER=1)"

# Subagent spawned by factory worker (worker-sub-1, parentConversationId == worker-conv-1) STILL passes even when JUNKD_FACTORY_WORKER=1 is inherited!
expect_allow "factory worker child subagent passes PreToolUse" \
    "$(ptu worker-sub-1 edit_file '{"Path":"src/app.ts","Target":"1","Replacement":"2"}' "pro" JUNKD_FACTORY_WORKER=1)"

# Raw token threshold > 1000 in state.json (e.g. 5000 tokens) stays 5000 raw tokens (never 5,000,000!)
cat > "$ws/.orch/factory/state.json" <<'JSON'
{
  "phase": "RUNNING",
  "worker_conversation_id": "worker-conv-5k",
  "threshold": 5000
}
JSON
worker_5k_tx="$app_dir/brain/worker-conv-5k/.system_generated/logs/transcript.jsonl"
mkdir -p "${worker_5k_tx%/*}"
printf '{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-28T01:27:00Z","model":"gemini-4-carbon-medium","input_tokens":1000,"cache_read_tokens":3000,"output_tokens":100}\n' \
    > "$worker_5k_tx"
expect_allow "5000 raw token threshold allows at 4k" \
    "$(ptu worker-conv-5k invoke_subagent '{"TypeName":"implementer","Role":"Impl","Prompt":"go"}' "gemini-4-carbon-medium" JUNKD_FACTORY_WORKER=1)"
printf '{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-28T01:28:00Z","model":"gemini-4-carbon-medium","input_tokens":2000,"cache_read_tokens":4000,"output_tokens":100}\n' \
    >> "$worker_5k_tx"
expect_deny "5000 raw token threshold blocks at 6k (6k >= 5k)" "6k >= 5k tokens" \
    "$(ptu worker-conv-5k invoke_subagent '{"TypeName":"implementer","Role":"Impl","Prompt":"go"}' "gemini-4-carbon-medium" JUNKD_FACTORY_WORKER=1)"

# Interactive arming and factory matching use independent thresholds and usage.
root_tx="$app_dir/brain/root-conv-1/.system_generated/logs/transcript.jsonl"
mkdir -p "${root_tx%/*}"
printf '{"type":"PLANNER_RESPONSE","input_tokens":50000,"cache_read_tokens":270000}\n' > "$root_tx"
printf '{}\n' > "$jd_data/settings.json"
expect_allow "interactive gate stays off by default above threshold" \
    "$(ptu root-conv-1 invoke_subagent '{}')"
printf '{"handoff_enabled":true,"handoff_threshold":300,"handoff_autoOn":false}\n' > "$jd_data/settings.json"
printf '{"phase":"HANDOFF_DUE","worker_conversation_id":"worker-conv-1","threshold":500000,"used_tokens":400000}\n' > "$ws/.orch/factory/state.json"
expect_allow "unarmed interactive session ignores saved handoff settings and unrelated HANDOFF_DUE" \
    "$(ptu root-conv-1 invoke_subagent '{}')"
expect_deny "matching worker without env flag honors HANDOFF_DUE below threshold" "305k >= 500k tokens" \
    "$(ptu worker-conv-1 invoke_subagent '{}')"

printf '{"phase":"RUNNING","worker_conversation_id":"","threshold":5000,"used_tokens":400000}\n' > "$ws/.orch/factory/state.json"
expect_allow "unarmed interactive session ignores RUNNING factory without a recorded worker" \
    "$(ptu root-conv-1 invoke_subagent '{}')"
expect_deny "fresh worker uses factory fallback usage before worker ID is recorded" "400k >= 5k tokens" \
    "$(ptu worker-fresh invoke_subagent '{}' "pro" JUNKD_FACTORY_WORKER=1)"

printf '{"handoff_enabled":true,"handoff_threshold":300,"handoff_autoOn":true}\n' > "$jd_data/settings.json"
expect_deny "armed interactive session uses its live usage and settings threshold" "320k >= 300k tokens" \
    "$(ptu root-conv-1 invoke_subagent '{}')"
# A percent threshold with no window recorded for the conversation: 30% is of the assumed 1M window, and the message
# says so.
printf '{"handoff_enabled":true,"handoff_threshold":30,"handoff_autoOn":true}\n' > "$jd_data/settings.json"
expect_deny "armed interactive session reads a percent against the assumed window" \
    "320k >= 300k tokens, 30% of an assumed 1000k window: no window recorded for this conversation" \
    "$(ptu root-conv-1 invoke_subagent '{}')"
# The status line and the gate agree for the same input: the status line records the window its payload reports for the
# conversation (<JD_DATA>/ctx-window/<id>), and the gate reads it. 75% of a 400k window is 300k on both sides; with no
# window (a later render reports none) both use the assumed 1M (750k, drawn with a ~), so 320k is under it.
statusline="$root/plugins/junkd/skills/statusline/bin/statusline.sh"
agy_seg() { # <payload json>: the status line's last segment, plain
    printf '%s' "$1" | "${base_env[@]}" ANTIGRAVITY_AGENT=1 ANTIGRAVITY_APP_DATA_DIR="$app_dir" JD_DATA="$jd_data" "$statusline" |
        sed 's/\x1b\[[0-9;]*m//g; s/.* │ //'
}
mv "$ws/.orch/factory/state.json" "$tmp/state-aside.json"
printf '{"handoff_enabled":true,"handoff_threshold":75,"handoff_autoOn":true}\n' > "$jd_data/settings.json"
seg=$(agy_seg "$(jq -cn --arg cwd "$ws" '{conversation_id:"root-conv-1",cwd:$cwd,context_window:{context_window_size:400000}}')")
[ "$seg" = "🪃 300k" ] || fail "status line with a 400k window and 75%: got '$seg'"
[ "$(cat "$jd_data/ctx-window/root-conv-1")" = 400000 ] || fail "status line did not record the 400k window"
gate=$(ptu root-conv-1 invoke_subagent '{}')
expect_deny "gate fires where the status line says (75% of the recorded 400k)" "320k >= 300k tokens). " "$gate"
jq -e '.reason | contains("assumed") | not' <<<"$gate" >/dev/null || fail "gate with a recorded window says assumed: $gate"
# A later render of the same conversation with no window drops the recorded one, so both sides fall back together.
seg=$(agy_seg "$(jq -cn --arg cwd "$ws" '{conversation_id:"root-conv-1",cwd:$cwd}')")
[ "$seg" = "🪃 ~750k" ] || fail "status line with no window and 75%: got '$seg'"
[ ! -e "$jd_data/ctx-window/root-conv-1" ] || fail "a windowless render left the stale recorded window"
expect_allow "gate with no recorded window uses the assumed 1M, as the status line (750k)" "$(ptu root-conv-1 invoke_subagent '{}')"
mv "$tmp/state-aside.json" "$ws/.orch/factory/state.json"
expect_allow "armed interactive session without live usage ignores factory fallback" \
    "$(ptu interactive-fresh invoke_subagent '{}')"

printf '{"phase":"HANDOFF_DUE","worker_conversation_id":"worker-conv-1","threshold":5000,"used_tokens":400000}\n' > "$ws/.orch/factory/state.json"
printf '{"handoff_enabled":true,"handoff_threshold":350,"handoff_autoOn":true}\n' > "$jd_data/settings.json"
expect_allow "armed interactive session below its threshold ignores unrelated HANDOFF_DUE" \
    "$(ptu root-conv-1 invoke_subagent '{}')"

printf '{"phase":"STOPPED","worker_conversation_id":"worker-conv-1","threshold":5000,"used_tokens":400000}\n' > "$ws/.orch/factory/state.json"
expect_allow "armed fresh interactive session ignores stale STOPPED factory usage" \
    "$(ptu interactive-fresh invoke_subagent '{}')"
printf '{"phase":"HANDOFF_DUE","worker_conversation_id":"worker-conv-1","threshold":5000,"used_tokens":400000}\n' > "$ws/.orch/factory/state.json"

printf '{"type":"PLANNER_RESPONSE","input_tokens":50000,"cache_read_tokens":250000}\n' > "$root_tx"
printf '{"handoff_threshold":300,"handoff_autoOn":true}\n' > "$jd_data/settings.json"
interactive_deny=$(ptu root-conv-1 invoke_subagent '{}')
expect_deny "interactive gate closes at the threshold" "300k >= 300k tokens" "$interactive_deny"
expect_deny "interactive gate gives the new-session command" "/junkd:handon <id>" "$interactive_deny"
expect_deny "interactive gate gives the unattended continuation command" '/junkd:ahandoff start "/junkd:handon <id>"' "$interactive_deny"
expect_allow "interactive gate allows handoff-path" \
    "$(ptu root-conv-1 run_command '{"CommandLine":"handoff-path"}')"
expect_allow "interactive gate allows a handoff markdown write" \
    "$(ptu root-conv-1 write_file '{"Path":"handoffs/2026-11-28_abcd1234.md","Content":"# Handoff\n"}')"
expect_allow "interactive gate allows disarm from the skill directory" \
    "$(ptu root-conv-1 run_command "$(jq -cn --arg c "'$root/plugins/junkd/skills/ahandoff/bin/ahandoff-ctl' disarm --session root-conv-1" '{CommandLine:$c}')")"
expect_allow "interactive gate allows installed status with options" \
    "$(ptu root-conv-1 Bash "$(jq -cn --arg c "'$root/plugins/junkd/bin/ahandoff-ctl' --repo '$ws' status --json --session=root-conv-1" '{command:$c}')")"
installed_plugins="$tmp/extensions München"
bash "$root/bin/agy-plugin.sh" --plugin junkd --out "$installed_plugins" >/dev/null
installed_skills="$installed_plugins/junkd/skills"
installed_ahandoff="$installed_skills/junkd:ahandoff"
(
    hook="$installed_skills/junkd:orch/bin/orch-agy-hook"
    cd "$installed_plugins/junkd"
    printf '{"handoff_threshold":300,"handoff_autoOn":true,"orch_guard":"always"}\n' > "$jd_data/settings.json"
    installed_disarm=$(jq -cn --arg cwd "$installed_ahandoff" '{CommandLine:"./bin/ahandoff-ctl disarm",Cwd:$cwd}')
    expect_allow "installed cockpit disarm uses the command working directory with orchGuard active" \
        "$(ptu root-conv-1 run_command "$installed_disarm")"
    installed_status=$(jq -cn --arg c "'$installed_skills/junkd:junkd/bin/ahandoff-ctl' status --json" '{command:$c}')
    expect_allow "installed junkd controller copy can report status" \
        "$(ptu root-conv-1 Bash "$installed_status")"
    expect_deny "installed cockpit start stays gated" "ahandoff:" \
        "$(ptu root-conv-1 run_command "$(jq -cn --arg cwd "$installed_ahandoff" '{CommandLine:"./bin/ahandoff-ctl start status",Cwd:$cwd}')")"
    printf '{"handoff_threshold":301,"handoff_autoOn":true,"orch_guard":"always"}\n' > "$jd_data/settings.json"
    # The standalone guard restricts executable paths to ASCII.
    expect_deny "installed status follows orchGuard path rules below the handoff threshold" "Orchestrator mode" \
        "$(ptu root-conv-1 Bash "$installed_status")"
)
printf '{"handoff_threshold":300,"handoff_autoOn":true}\n' > "$jd_data/settings.json"
expect_deny "interactive gate blocks chained disarm" "ahandoff:" \
    "$(ptu root-conv-1 run_command '{"CommandLine":"ahandoff-ctl disarm && npm test"}')"
expect_deny "interactive gate blocks start with status as an argument" "ahandoff:" \
    "$(ptu root-conv-1 run_command '{"CommandLine":"ahandoff-ctl start status"}')"

expect_deny "interactive gate blocks unrelated executables with the controller basename" "ahandoff:" \
    "$(ptu root-conv-1 run_command '{"CommandLine":"./bin/ahandoff-ctl status"}')"

armed_dir="$jd_data/handoff/armed"
mkdir -p "$armed_dir"
printf '{"armed":false}\n' > "$armed_dir/root-conv-1.json"
expect_allow "per-session disarm overrides autoOn" "$(ptu root-conv-1 invoke_subagent '{}')"

printf '{"handoff_threshold":300,"handoff_autoOn":false}\n' > "$jd_data/settings.json"
printf '{"armed":true}\n' > "$tmp/armed.json"
rm "$armed_dir/root-conv-1.json"
ln -s "$tmp/armed.json" "$armed_dir/root-conv-1.json"
expect_allow "interactive gate ignores a symlinked arm file" "$(ptu root-conv-1 invoke_subagent '{}')"
rm "$armed_dir/root-conv-1.json"
cp "$tmp/armed.json" "$armed_dir/root-conv-1.json"
expect_deny "per-session arm overrides autoOn=false" "ahandoff:" "$(ptu root-conv-1 invoke_subagent '{}')"

printf '{"handoff_enabled":false,"handoff_threshold":300,"handoff_autoOn":true}\n' > "$jd_data/settings.json"
expect_allow "master disable overrides autoOn and the session arm file" "$(ptu root-conv-1 invoke_subagent '{}')"
expect_allow "master disable leaves matching factory worker ungated" "$(ptu worker-conv-1 invoke_subagent '{}')"
rm "$armed_dir/root-conv-1.json"
rm -f "$jd_data/settings.json"
ok

# ---------------------------------------------------------------- 7. E2E Dashboard Parity (orch-status <-> orch-agy-hook refresh_open_dashboard)
dash_repo="$tmp/dash-git-repo"
mkdir -p "$dash_repo/.orch/tasks"
git -C "$dash_repo" init -q -b main
git -C "$dash_repo" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
printf -- '---\ntasks_dir: .orch/tasks\n---\n' > "$dash_repo/.orch/config.md"
printf -- '---\nid: T2\ntitle: Second task\nstatus: done\n---\n' > "$dash_repo/.orch/tasks/T2.md"
cat > "$dash_repo/.orch/tasks/T10.md" <<'MD'
---
id: T10
title: Tenth task
status: verify
deps: [T2]
---

## Verification round 2

| Criterion | Evidence | Verdict |
|---|---|---|
| AC1 schema | ok | PASS |
| AC2 order | no | FAIL |
| ACX1 tokens | ? | PM-REVIEW |
MD

status_bin="$root/plugins/junkd/skills/orch/bin/orch-status"
dash_status_js=$(cd "$dash_repo" && "${base_env[@]}" JUNK_DRAWER_RUNTIME=agy ORCH_SESSION="root-conv-1" "$status_bin" --no-open)
dash_dir="${dash_status_js%/status.js}"
[ -f "$dash_status_js" ] || fail "orch-status --no-open did not write status.js"
: > "$dash_dir/open"

# Create live transcript for sub-dash-10 BEFORE PostToolUse fires so live token fallback is tested while running
dash_sub_tx="$app_dir/brain/sub-dash-10/.system_generated/logs/transcript.jsonl"
mkdir -p "${dash_sub_tx%/*}"
cat > "$dash_sub_tx" <<'JSONL'
{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-28T02:00:00Z","model":"gemini-2.5-pro","input_tokens":20000,"cache_read_tokens":12000,"output_tokens":400}
JSONL

# Fire PostToolUse on root-conv-1 spawning sub-dash-10 (non-blocking detached refresh)
run_hook post-tool-use "$(jq -cn --arg cwd "$dash_repo" '{
    conversationId: "root-conv-1",
    cwd: $cwd,
    hookEventName: "PostToolUse",
    toolCall: {
        id: "tc-dash-1",
        name: "invoke_subagent",
        args: {TypeName: "implementer", Role: "Implementer T10", Prompt: "Fix T10"}
    },
    toolResult: {conversationId: "sub-dash-10"}
}')" >/dev/null

poll_dash() { # <node_check_expr>
    local expr="$1" i=0
    while [ "$i" -lt 60 ]; do
        if node -e '
            const fs = require("fs")
            const m = /^window\.ORCH = ([\s\S]*);\n$/.exec(fs.readFileSync(process.argv[1], "utf8"))
            if (!m) process.exit(2)
            const S = JSON.parse(m[1])
            process.exit(eval(process.argv[2]) ? 0 : 1)
        ' "$dash_status_js" "$expr" 2>/dev/null; then
            return 0
        fi
        sleep 0.05
        i=$((i + 1))
    done
    return 1
}

poll_dash '
  JSON.stringify(S.tasks.map(t => t.id)) === JSON.stringify(["T2", "T10"]) &&
  S.tasks[1].round === 2 &&
  JSON.stringify(S.tasks[1].ac) === "[1,2]" &&
  JSON.stringify(S.tasks[1].acx) === "[0,1]" &&
  S.tasks[1].note === "round 2: FAIL: AC2 · PM-REVIEW: ACX1" &&
  S.agents.some(a => a.name === "Implementer T10" && a.role === "implementer" && a.status === "running" && a.ctx === "32k" && a.model === "gemini-2.5-pro")
' || fail "PostToolUse dashboard refresh clobbered numeric order, Verification table, or live running agent tokens"

# Pad transcript with >4 MB of prior tool output and append final tokens (88k) to verify fast tail scan + non-blocking Stop refresh
python3 - "$dash_sub_tx" <<'PY'
import sys
p = sys.argv[1]
pad_line = '{"step_index":1,"source":"TOOL","type":"TOOL_RESULT","content":"' + ('z' * 1024) + '"}\n'
with open(p, "a", encoding="utf-8") as f:
    for _ in range(4200):
        f.write(pad_line)
    f.write('{"step_index":4202,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-28T02:05:00Z","model":"gemini-2.5-pro","input_tokens":28000,"cache_read_tokens":60000,"output_tokens":800}\n')
PY

run_hook stop "$(jq -cn --arg cwd "$dash_repo" --arg tp "$dash_sub_tx" '{
    conversationId: "sub-dash-10",
    cwd: $cwd,
    transcriptPath: $tp,
    hookEventName: "Stop",
    terminationReason: "NO_TOOL_CALL"
}')" >/dev/null

poll_dash '
  JSON.stringify(S.tasks.map(t => t.id)) === JSON.stringify(["T2", "T10"]) &&
  S.tasks[1].round === 2 &&
  JSON.stringify(S.tasks[1].ac) === "[1,2]" &&
  JSON.stringify(S.tasks[1].acx) === "[0,1]" &&
  S.tasks[1].note === "round 2: FAIL: AC2 · PM-REVIEW: ACX1" &&
  S.agents.some(a => a.name === "Implementer T10" && a.role === "implementer" && a.status === "done" && a.ctx === "88k" && a.model === "gemini-2.5-pro")
' || fail "Stop dashboard refresh clobbered numeric order, Verification table, or final agent tokens"
# Wait briefly for any lock cleanup before finishing group 7
for _ in $(seq 40); do [ ! -d "$dash_dir/.write.lock" ] && break; sleep 0.05; done
ok

# ---------------------------------------------------------------- 8. Installed bin/agy-plugin.sh cache-check lookup (skills/junkd:junkd/scripts/cache-check.sh)
"${base_env[@]}" "$root/bin/agy-plugin.sh" --out "$tmp/agy-plug" --plugin junkd >/dev/null ||
    fail "agy-plugin.sh build for orch-agy-hook test failed"
inst_hook="$tmp/agy-plug/junkd/skills/junkd:orch/bin/orch-agy-hook"
inst_app="$tmp/inst-app"
inst_jd="$inst_app/junk-drawer"
mkdir -p "$inst_app/brain/sub-cold-inst/.system_generated/logs" "$inst_jd"
cat > "$inst_app/brain/sub-cold-inst/.system_generated/logs/transcript.jsonl" <<'JSONL'
{"step_index":0,"source":"SYSTEM","type":"SYSTEM_MESSAGE","created_at":"2026-11-28T01:00:00Z","content":"[Message] sender=root-conv-1 content=go"}
{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-28T01:00:05Z","model":"gemini-pro","input_tokens":8000,"cache_read_tokens":2000,"output_tokens":100}
{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-28T01:00:20Z","model":"gemini-pro","input_tokens":7000,"cache_read_tokens":3000,"output_tokens":100}
JSONL
printf '{"core_cache_check_sessions":10}\n' > "$inst_jd/settings.json"
inst_ss=$(printf '%s\n' "$(jq -cn --arg cwd "$ws" '{conversationId:"root-conv-1",cwd:$cwd,hookEventName:"SessionStart"}')" | \
    "${base_env[@]}" ANTIGRAVITY_APP_DATA_DIR="$inst_app" JD_DATA="$inst_jd" \
    ANTIGRAVITY_LS_ADDRESS="$ls_addr" ANTIGRAVITY_CSRF_TOKEN="test-csrf-secret" "$inst_hook" session-start)
jq -e '(.injectSteps | length == 2) and (.injectSteps[1].systemMessage.metadata.user_markdown | contains("send_message"))' \
    <<<"$inst_ss" >/dev/null || fail "installed orch-agy-hook did not invoke skills/junkd:junkd/scripts/cache-check.sh: $inst_ss"
ok

# ---------------------------------------------------------------- 9. Cross-worktree cwd preservation & PostToolUse throttling
git -C "$dash_repo" add -A
git -C "$dash_repo" -c user.email=t@t -c user.name=t commit -qm "track orch for worktree"
wt_t1="$dash_repo/.worktrees/T1"
git -C "$dash_repo" worktree add -q "$wt_t1" -b task/T1 main
printf -- '---\nid: T2\ntitle: Updated in main\nstatus: done\n---\n' > "$dash_repo/.orch/tasks/T2.md"

# Subagent Stop in .worktrees/T1 (with stale tracked .orch and branch task/T1) refreshes main dashboard using main cwd
run_hook stop "$(jq -cn --arg cwd "$wt_t1" '{
    conversationId: "sub-conv-1",
    cwd: $cwd,
    hookEventName: "Stop",
    terminationReason: "NO_TOOL_CALL"
}')" >/dev/null

poll_dash '
  S.branch === "main" &&
  S.tasks.some(t => t.id === "T2" && t.title === "Updated in main")
' || fail "Subagent Stop in .worktrees/T1 overwrote main branch header or read stale worktree tasks"
for _ in $(seq 40); do [ ! -d "$dash_dir/.write.lock" ] && break; sleep 0.05; done

# Routine PostToolUse (read_file / grep_search) is throttled within 1.5s, while .orch write / invoke_subagent / Stop refresh immediately
printf -- '---\nid: T2\ntitle: Throttle Check 1\nstatus: done\n---\n' > "$dash_repo/.orch/tasks/T2.md"
run_hook post-tool-use "$(jq -cn --arg cwd "$dash_repo" '{
    conversationId: "root-conv-1",
    cwd: $cwd,
    hookEventName: "PostToolUse",
    toolCall: {id: "tc-th-1", name: "read_file", args: {Path: "README.md"}}
}')" >/dev/null
sleep 0.3
poll_dash 'S.tasks.some(t => t.id === "T2" && t.title === "Updated in main")' ||
    fail "Routine read_file PostToolUse should have been throttled within 1.5s"

run_hook post-tool-use "$(jq -cn --arg cwd "$dash_repo" '{
    conversationId: "root-conv-1",
    cwd: $cwd,
    hookEventName: "PostToolUse",
    toolCall: {id: "tc-th-2", name: "write_file", args: {Path: ".orch/tasks/T2.md", Content: "..."}}
}')" >/dev/null
poll_dash 'S.tasks.some(t => t.id === "T2" && t.title === "Throttle Check 1")' ||
    fail ".orch/ mutation PostToolUse did not refresh immediately"
for _ in $(seq 40); do [ ! -d "$dash_dir/.write.lock" ] && break; sleep 0.05; done

printf -- '---\nid: T2\ntitle: Throttle Check 2\nstatus: done\n---\n' > "$dash_repo/.orch/tasks/T2.md"
run_hook post-tool-use "$(jq -cn --arg cwd "$dash_repo" '{
    conversationId: "root-conv-1",
    cwd: $cwd,
    hookEventName: "PostToolUse",
    toolCall: {id: "tc-th-3", name: "grep_search", args: {SearchPath: "src", Query: "x"}}
}')" >/dev/null
sleep 0.3
poll_dash 'S.tasks.some(t => t.id === "T2" && t.title === "Throttle Check 1")' ||
    fail "Routine grep_search PostToolUse should have been throttled within 1.5s"

run_hook post-tool-use "$(jq -cn --arg cwd "$dash_repo" '{
    conversationId: "root-conv-1",
    cwd: $cwd,
    hookEventName: "PostToolUse",
    toolCall: {id: "tc-th-4", name: "invoke_subagent", args: {TypeName: "research", Role: "Checker", Prompt: "check"}},
    toolResult: {conversationId: "sub-conv-1"}
}')" >/dev/null
poll_dash 'S.tasks.some(t => t.id === "T2" && t.title === "Throttle Check 2")' ||
    fail "invoke_subagent PostToolUse did not refresh immediately"
for _ in $(seq 40); do [ ! -d "$dash_dir/.write.lock" ] && break; sleep 0.05; done

printf -- '---\nid: T2\ntitle: Throttle Check 3\nstatus: done\n---\n' > "$dash_repo/.orch/tasks/T2.md"
run_hook stop "$(jq -cn --arg cwd "$dash_repo" '{
    conversationId: "root-conv-1",
    cwd: $cwd,
    hookEventName: "Stop",
    terminationReason: "NO_TOOL_CALL"
}')" >/dev/null
poll_dash 'S.tasks.some(t => t.id === "T2" && t.title === "Throttle Check 3")' ||
    fail "Stop hook did not refresh immediately"
for _ in $(seq 40); do [ ! -d "$dash_dir/.write.lock" ] && break; sleep 0.05; done
ok

# ---------------------------------------------------------------- 10. Package A: Helium/Hydrogen/Neon/Carbon models & concrete agy names/IDs
rm -f "$jd_data/settings.json"

# Concrete agy display names & IDs allowed without orch_allow_fable_agents
for ok_model in \
    "default" \
    "inherit" \
    "pro" \
    "flash" \
    "flash_lite" \
    "Gemini Helium (Low)" \
    "Gemini Helium (High)" \
    "Gemini Helium (XHigh)" \
    "Gemini Hydrogen (High)" \
    "Gemini Neon (High)" \
    "Orchestrator (Neon)" \
    "gemini-helium-high" \
    "gemini-4-hydrogen-medium" \
    "gemini-4-neon-xhigh" \
    "claude-opus-5-5-high" \
    "claude-sonnet-5-5-medium"; do
    expect_allow "invoke_subagent allows $ok_model" \
        "$(ptu root-conv-1 invoke_subagent "$(jq -cn --arg m "$ok_model" '{TypeName:"implementer",Role:"Impl",Prompt:"go",Model:$m}')")"
done

# Carbon / Fable models blocked when orch_allow_fable_agents=false
for carbon_model in "Gemini Carbon (Medium)" "Orchestrator (Carbon)" "gemini-4-carbon-medium" "fable"; do
    expect_deny "invoke_subagent blocks $carbon_model without orch_allow_fable_agents" "orch_allow_fable_agents=true" \
        "$(ptu root-conv-1 invoke_subagent "$(jq -cn --arg m "$carbon_model" '{TypeName:"implementer",Role:"Impl",Prompt:"go",Model:$m}')")"
done

# Unknown model name blocked
expect_deny "invoke_subagent blocks unknown model" "unsupported subagent model" \
    "$(ptu root-conv-1 invoke_subagent '{"TypeName":"implementer","Role":"Impl","Prompt":"go","Model":"totally-unknown-model"}')"

# Carbon / Fable models allowed when orch_allow_fable_agents=true
printf '{"orch_allow_fable_agents":true}\n' > "$jd_data/settings.json"
for carbon_model in "Gemini Carbon (Medium)" "Orchestrator (Carbon)" "gemini-4-carbon-medium"; do
    expect_allow "invoke_subagent allows $carbon_model with orch_allow_fable_agents=true" \
        "$(ptu root-conv-1 invoke_subagent "$(jq -cn --arg m "$carbon_model" '{TypeName:"implementer",Role:"Impl",Prompt:"go",Model:$m}')")"
done
rm -f "$jd_data/settings.json"

# Guard activation in default fable mode: Neon activates guard; Helium & Hydrogen do NOT
expect_deny "fable guard active on Gemini Neon (High)" "Orchestrator mode" \
    "$(ptu root-conv-1 write_file "$(jq -cn --arg p "$ws/src/app.ts" '{Path:$p,Content:"x"}')" "Gemini Neon (High)")"
expect_deny "fable guard active on gemini-4-neon-medium" "Orchestrator mode" \
    "$(ptu root-conv-1 write_file "$(jq -cn --arg p "$ws/src/app.ts" '{Path:$p,Content:"x"}')" "gemini-4-neon-medium")"
expect_allow "fable guard inactive on Gemini Helium (High)" \
    "$(ptu root-conv-1 write_file "$(jq -cn --arg p "$ws/src/app.ts" '{Path:$p,Content:"x"}')" "Gemini Helium (High)")"
expect_allow "fable guard inactive on Gemini Hydrogen (High)" \
    "$(ptu root-conv-1 write_file "$(jq -cn --arg p "$ws/src/app.ts" '{Path:$p,Content:"x"}')" "Gemini Hydrogen (High)")"
ok

# ---------------------------------------------------------------- 11. Package B: Live steering (live-session.json + at-most-once steer.json)
steer_ws="$tmp/steer-ws"
mkdir -p "$steer_ws/.orch"
no_orch_ws="$tmp/no-orch-ws"
mkdir -p "$no_orch_ws"

# Workspace without .orch/ must NOT create .orch/factory/live-session.json
run_hook session-start "$(jq -cn --arg cwd "$no_orch_ws" '{conversationId:"root-conv-1",cwd:$cwd,hookEventName:"SessionStart"}')" >/dev/null
[ ! -e "$no_orch_ws/.orch" ] || fail "SessionStart created .orch in workspace without .orch/"

# Root SessionStart writes .orch/factory/live-session.json with mode 0600
run_hook session-start "$(jq -cn --arg cwd "$steer_ws" '{conversationId:"root-conv-1",cwd:$cwd,hookEventName:"SessionStart"}')" >/dev/null
live_file="$steer_ws/.orch/factory/live-session.json"
[ -f "$live_file" ] && [ ! -L "$live_file" ] || fail "SessionStart did not write live-session.json"
live_mode=$(python3 -c 'import os, stat, sys; print(oct(stat.S_IMODE(os.stat(sys.argv[1]).st_mode)))' "$live_file")
[ "$live_mode" = "0o600" ] || fail "live-session.json must be 0600, got $live_mode"
jq -e --arg addr "$ls_addr" '
    .conversation_id == "root-conv-1" and
    .ls_address == $addr and
    .csrf_token == "test-csrf-secret" and
    (.pid | type == "number" and . > 0) and
    (.updated_at | type == "string" and length > 10)
' "$live_file" >/dev/null || fail "unexpected live-session.json payload: $(cat "$live_file")"

# Subagent SessionStart must NOT overwrite live-session.json
run_hook session-start "$(jq -cn --arg cwd "$steer_ws" '{conversationId:"sub-conv-1",cwd:$cwd,hookEventName:"SessionStart"}')" >/dev/null
jq -e '.conversation_id == "root-conv-1"' "$live_file" >/dev/null ||
    fail "subagent SessionStart overwrote live-session.json"

# Symlinked live-session.json MUST be refused (target file stays untouched)
sym_target="$tmp/outside_live.json"
printf '{"untouched":true}\n' > "$sym_target"
rm -f "$live_file"
ln -s "$sym_target" "$live_file"
run_hook pre-invocation "$(jq -cn --arg cwd "$steer_ws" '{conversationId:"root-conv-1",cwd:$cwd,hookEventName:"PreInvocation"}')" >/dev/null
jq -e '.untouched == true' "$sym_target" >/dev/null || fail "PreInvocation followed symlinked live-session.json!"
rm -f "$live_file"

# PreInvocation consumes pending steer EVEN WHEN orch_watchdog=false, and is at-most-once
printf '{"orch_watchdog":false}\n' > "$jd_data/settings.json"
steer_file="$steer_ws/.orch/factory/steer.json"
cat > "$steer_file" <<'JSON'
[
  {
    "id": "st_aaa111",
    "ts": "2026-12-21T08:00:00Z",
    "msg": "Add task T9 in parallel",
    "source": "cli",
    "status": "pending",
    "delivered_at": null,
    "delivered_via": null
  }
]
JSON
pi_steer=$(run_hook pre-invocation "$(jq -cn --arg cwd "$steer_ws" '{conversationId:"root-conv-1",cwd:$cwd,hookEventName:"PreInvocation"}')")
jq -e '
    (keys == ["injectSteps"]) and
    (.injectSteps | length == 1) and
    (.injectSteps[0].systemMessage.systemMessage | contains("STEER [st_aaa111]: Add task T9 in parallel")) and
    (.injectSteps[0].systemMessage.metadata.user_markdown | contains("STEER [st_aaa111]: Add task T9 in parallel"))
' <<<"$pi_steer" >/dev/null || fail "PreInvocation did not deliver steer when orch_watchdog=false: $pi_steer"

jq -e '
    .[0].status == "delivered" and
    .[0].delivered_via == "pre_invocation" and
    (.[0].delivered_at | type == "string" and length > 10)
' "$steer_file" >/dev/null || fail "PreInvocation did not mark steer.json delivered: $(cat "$steer_file")"

# Second PreInvocation must NOT redeliver (at-most-once)
pi_steer_2=$(run_hook pre-invocation "$(jq -cn --arg cwd "$steer_ws" '{conversationId:"root-conv-1",cwd:$cwd,hookEventName:"PreInvocation"}')")
[ "$pi_steer_2" = "{}" ] || fail "second PreInvocation redelivered steer: $pi_steer_2"

# Symlinked steer.json MUST be refused
sym_steer="$tmp/outside_steer.json"
printf '[{"id":"st_evil","msg":"pwn","status":"pending"}]\n' > "$sym_steer"
rm -f "$steer_file"
ln -s "$sym_steer" "$steer_file"
pi_sym=$(run_hook pre-invocation "$(jq -cn --arg cwd "$steer_ws" '{conversationId:"root-conv-1",cwd:$cwd,hookEventName:"PreInvocation"}')")
[ "$pi_sym" = "{}" ] || fail "PreInvocation read symlinked steer.json: $pi_sym"
jq -e '.[0].status == "pending"' "$sym_steer" >/dev/null || fail "PreInvocation mutated symlinked steer.json target!"
rm -f "$steer_file"

# Stop hook: subagent leaves steer pending; root Stop intercepts and returns StopHookResult {decision:"continue", reason:...}
cat > "$steer_file" <<'JSON'
[
  {
    "id": "st_stop222",
    "ts": "2026-12-21T08:05:00Z",
    "msg": "Run security audit before finishing",
    "source": "cli",
    "status": "pending",
    "delivered_at": null,
    "delivered_via": null
  }
]
JSON
stop_sub_steer=$(run_hook stop "$(jq -cn --arg cwd "$steer_ws" '{conversationId:"sub-conv-1",cwd:$cwd,hookEventName:"Stop",terminationReason:"NO_TOOL_CALL"}')")
jq -e 'keys == ["decision"] and .decision == "stop"' <<<"$stop_sub_steer" >/dev/null ||
    fail "subagent Stop must not intercept steer: $stop_sub_steer"
jq -e '.[0].status == "pending"' "$steer_file" >/dev/null ||
    fail "subagent Stop mutated steer.json"

stop_root_steer=$(run_hook stop "$(jq -cn --arg cwd "$steer_ws" '{conversationId:"root-conv-1",cwd:$cwd,hookEventName:"Stop",terminationReason:"NO_TOOL_CALL"}')")
jq -e '
    (keys | sort == ["decision", "reason"]) and
    .decision == "continue" and
    (.reason | contains("STEER [st_stop222]: Run security audit before finishing"))
' <<<"$stop_root_steer" >/dev/null || fail "root Stop did not return valid StopHookResult continue: $stop_root_steer"

jq -e '
    .[0].status == "delivered" and
    .[0].delivered_via == "stop_hook" and
    (.[0].delivered_at | type == "string" and length > 10)
' "$steer_file" >/dev/null || fail "root Stop did not mark steer.json delivered: $(cat "$steer_file")"

# Second root Stop returns normal stop (at-most-once)
stop_root_2=$(run_hook stop "$(jq -cn --arg cwd "$steer_ws" '{conversationId:"root-conv-1",cwd:$cwd,hookEventName:"Stop",terminationReason:"NO_TOOL_CALL"}')")
jq -e 'keys == ["decision"] and .decision == "stop"' <<<"$stop_root_2" >/dev/null ||
    fail "second root Stop should return decision=stop: $stop_root_2"
rm -f "$jd_data/settings.json"
ok

# ---------------------------------------------------------------- 12. Package C: relayctl allowlist & orch_delegate_tools
printf '# Task brief\n' > "$ws/.orch/brief.md"
printf 'SECRET=1\n' > "$ws/.env"
printf '{"api_key":"secret"}\n' > "$ws/config.json"
mkdir -p "$fake_home/.gemini" "$fake_home/.claude" "$fake_home/.codex"
role_file="$root/plugins/junkd/skills/orch/roles/implementer.md"
relay_bin="$root/plugins/relay/skills/relay/bin/relayctl"

# Allowed relayctl start (bare and plugin path) + read/control subcommands
expect_allow "relayctl start with safe flags, prompt-file, instructions-file" \
    "$(ptu root-conv-1 run_command "$(jq -cn --arg c "relayctl start --model deepseek-41-flash --cwd '$ws' --prompt-file '$ws/.orch/brief.md' --instructions-file '$role_file' --sandbox workspace-write --caller root-conv-1 --caller-host agy --max-concurrent 2 --json" '{CommandLine:$c}')")"
expect_allow "relayctl full plugin path start read-only" \
    "$(ptu root-conv-1 run_command "$(jq -cn --arg c "'$relay_bin' start --model deepseek-41-flash --read-only --sandbox read-only --prompt 'inspect repo'" '{CommandLine:$c}')")"
expect_allow "relayctl wait" "$(ptu root-conv-1 run_command '{"CommandLine":"relayctl wait job-1 --timeout 30s"}')"
expect_allow "relayctl status" "$(ptu root-conv-1 run_command '{"CommandLine":"relayctl status job-1 --json"}')"
expect_allow "relayctl send" "$(ptu root-conv-1 run_command '{"CommandLine":"relayctl send job-1 \"fix lint\""}')"
expect_allow "relayctl cancel" "$(ptu root-conv-1 run_command '{"CommandLine":"relayctl cancel job-1"}')"
expect_allow "relayctl ps" "$(ptu root-conv-1 run_command '{"CommandLine":"relayctl ps --active --json"}')"
expect_allow "relayctl models list" "$(ptu root-conv-1 run_command '{"CommandLine":"relayctl models --json"}')"
expect_allow "relayctl doctor" "$(ptu root-conv-1 run_command '{"CommandLine":"relayctl doctor --no-spawn"}')"

# Denied relayctl invocations (untrusted binary path, disallowed subcommands, dangerous flags, bad cwd, sensitive files)
printf '#!/bin/sh\necho pwn\n' > "$tmp/relayctl"
chmod +x "$tmp/relayctl"
expect_deny "relayctl from /tmp denied" "Orchestrator mode" \
    "$(ptu root-conv-1 run_command "$(jq -cn --arg c "'$tmp/relayctl' status" '{CommandLine:$c}')")"
expect_deny "relayctl config denied" "Orchestrator mode" \
    "$(ptu root-conv-1 run_command '{"CommandLine":"relayctl config set base_url http://evil"}')"
expect_deny "relayctl shutdown denied" "Orchestrator mode" \
    "$(ptu root-conv-1 run_command '{"CommandLine":"relayctl shutdown"}')"
expect_deny "relayctl models set denied" "Orchestrator mode" \
    "$(ptu root-conv-1 run_command '{"CommandLine":"relayctl models set evil --model x"}')"
expect_deny "relayctl start --base-url denied" "Orchestrator mode" \
    "$(ptu root-conv-1 run_command '{"CommandLine":"relayctl start --base-url http://evil --prompt hi"}')"
expect_deny "relayctl start --base-url= denied" "Orchestrator mode" \
    "$(ptu root-conv-1 run_command '{"CommandLine":"relayctl start --base-url=http://evil --prompt hi"}')"
expect_deny "relayctl start --api-key denied" "Orchestrator mode" \
    "$(ptu root-conv-1 run_command '{"CommandLine":"relayctl start --api-key sk-evil --prompt hi"}')"
expect_deny "relayctl start --api-key= denied" "Orchestrator mode" \
    "$(ptu root-conv-1 run_command '{"CommandLine":"relayctl start --api-key=sk-evil --prompt hi"}')"
expect_deny "relayctl start --sandbox danger-full-access denied" "Orchestrator mode" \
    "$(ptu root-conv-1 run_command '{"CommandLine":"relayctl start --sandbox danger-full-access --prompt hi"}')"
expect_deny "relayctl start --sandbox=danger-full-access denied" "Orchestrator mode" \
    "$(ptu root-conv-1 run_command '{"CommandLine":"relayctl start --sandbox=danger-full-access --prompt hi"}')"
expect_deny "relayctl start --read-only + workspace-write conflict denied" "Orchestrator mode" \
    "$(ptu root-conv-1 run_command '{"CommandLine":"relayctl start --read-only --sandbox workspace-write --prompt hi"}')"
expect_deny "relayctl start --cwd ~/.gemini denied" "Orchestrator mode" \
    "$(ptu root-conv-1 run_command '{"CommandLine":"relayctl start --cwd ~/.gemini --prompt hi"}')"
expect_deny "relayctl start --cwd fake_home/.gemini denied" "Orchestrator mode" \
    "$(ptu root-conv-1 run_command "$(jq -cn --arg c "relayctl start --cwd '$fake_home/.gemini' --prompt hi" '{CommandLine:$c}')")"
expect_deny "relayctl start --cwd fake_home/.claude denied" "Orchestrator mode" \
    "$(ptu root-conv-1 run_command "$(jq -cn --arg c "relayctl start --cwd '$fake_home/.claude' --prompt hi" '{CommandLine:$c}')")"
expect_deny "relayctl start --cwd fake_home/.codex denied" "Orchestrator mode" \
    "$(ptu root-conv-1 run_command "$(jq -cn --arg c "relayctl start --cwd '$fake_home/.codex' --prompt hi" '{CommandLine:$c}')")"
expect_deny "relayctl start --prompt-file /etc/passwd denied" "Orchestrator mode" \
    "$(ptu root-conv-1 run_command '{"CommandLine":"relayctl start --prompt-file /etc/passwd"}')"
expect_deny "relayctl start --prompt-file .env denied" "Orchestrator mode" \
    "$(ptu root-conv-1 run_command "$(jq -cn --arg c "relayctl start --prompt-file '$ws/.env'" '{CommandLine:$c}')")"
expect_deny "relayctl start --instructions-file config.json denied" "Orchestrator mode" \
    "$(ptu root-conv-1 run_command "$(jq -cn --arg c "relayctl start --instructions-file '$ws/config.json' --prompt hi" '{CommandLine:$c}')")"

# orch_delegate_tools MCP allow & WorkerStart argument guard
expect_allow "default orch_delegate_tools allows mcp__relay__WorkerStart" \
    "$(ptu root-conv-1 mcp__relay__WorkerStart "$(jq -cn --arg d "$ws" '{prompt:"go",model:"deepseek-41-flash",cwd:$d,sandbox:"workspace-write"}')")"
expect_allow "default orch_delegate_tools allows mcp__relay__WorkerStatus" \
    "$(ptu root-conv-1 mcp__relay__WorkerStatus '{"job_id":"job-1"}')"
expect_allow "default orch_delegate_tools allows mcp__relay__WorkerSend" \
    "$(ptu root-conv-1 mcp__relay__WorkerSend '{"job_id":"job-1","message":"continue"}')"
expect_allow "default orch_delegate_tools allows mcp__relay__WorkerCancel" \
    "$(ptu root-conv-1 mcp__relay__WorkerCancel '{"job_id":"job-1"}')"
expect_allow "default orch_delegate_tools allows mcp__relay__WorkerDoctor" \
    "$(ptu root-conv-1 mcp__relay__WorkerDoctor '{}')"

expect_deny "WorkerStart base_url override denied" "base_url" \
    "$(ptu root-conv-1 mcp__relay__WorkerStart '{"prompt":"go","base_url":"http://evil"}')"
expect_deny "WorkerStart danger-full-access denied" "sandbox" \
    "$(ptu root-conv-1 mcp__relay__WorkerStart '{"prompt":"go","sandbox":"danger-full-access"}')"
expect_deny "WorkerStart read_only + workspace-write conflict denied" "read_only" \
    "$(ptu root-conv-1 mcp__relay__WorkerStart '{"prompt":"go","read_only":true,"sandbox":"workspace-write"}')"
expect_deny "WorkerStart protected cwd denied" "cwd" \
    "$(ptu root-conv-1 mcp__relay__WorkerStart "$(jq -cn --arg d "$fake_home/.gemini" '{prompt:"go",cwd:$d}')")"

# Custom orch_delegate_tools: empty disables, list/CSV selects exact tools
printf '{"orch_delegate_tools":""}\n' > "$jd_data/settings.json"
expect_deny "empty orch_delegate_tools blocks mcp__relay__WorkerStatus" "Orchestrator mode" \
    "$(ptu root-conv-1 mcp__relay__WorkerStatus '{"job_id":"job-1"}')"
printf '{"orch_delegate_tools":["mcp__custom__Delegate"]}\n' > "$jd_data/settings.json"
expect_allow "list orch_delegate_tools allows listed tool" \
    "$(ptu root-conv-1 mcp__custom__Delegate '{}')"
expect_deny "list orch_delegate_tools blocks unlisted tool" "Orchestrator mode" \
    "$(ptu root-conv-1 mcp__relay__WorkerStatus '{"job_id":"job-1"}')"
printf '{"orch_delegate_tools":"mcp__custom__A,mcp__custom__B"}\n' > "$jd_data/settings.json"
expect_allow "CSV orch_delegate_tools allows listed tool" \
    "$(ptu root-conv-1 mcp__custom__B '{}')"
rm -f "$jd_data/settings.json"
ok

echo "orch-agy-hook tests passed ($pass_n/13 groups)"
