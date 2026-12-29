#!/usr/bin/env bash
# End-to-end tests for junkd-web (6-tab localhost panel, zero external URLs, settings/EGM/factory/statusline/tools APIs,
# CSRF & cross-origin protection, and SSH/headless fallback) and junkd-tools CLI.
# Portable to stock macOS Bash 3.2 / BSD userland; handles spaces and trailing slashes in TMPDIR.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
plugin="$root/plugins/junkd"
web_bin="$plugin/bin/junkd-web"
tools_bin="$plugin/bin/junkd-tools"
cfg_bin="$plugin/bin/junkd-cfg"

tmp_raw=$(mktemp -d "${TMPDIR:-/tmp}/agy-web-$$.XXXXXX")
tmp=$(cd "$tmp_raw" && pwd -P)
srv_pid=""
cleanup() {
    if [ -n "$srv_pid" ] && kill -0 "$srv_pid" 2>/dev/null; then
        kill "$srv_pid" 2>/dev/null || true
        wait "$srv_pid" 2>/dev/null || true
    fi
    rm -rf "$tmp"
}
trap cleanup EXIT

fail() { echo "junkd-web tests: FAIL: $*" >&2; exit 1; }

# Base isolated environment stripping all host and Antigravity env vars
fake_home="$tmp/home dir"
app_dir="$fake_home/.gemini/antigravity-cli"
data_dir="$app_dir/junk-drawer"
mkdir -p "$fake_home"

noh=(
    env
    -u CLAUDECODE -u CLAUDE_PLUGIN_ROOT -u CLAUDE_CONFIG_DIR -u CLAUDE_CODE_SESSION_ID
    -u CODEX_THREAD_ID -u CODEX_HOME -u PLUGIN_ROOT
    -u KIMI_PLUGIN_ROOT -u KIMI_CODE_HOME -u KIMI_SESSION_ID
    -u OPENCODE -u OPENCODE_PID -u JUNK_DRAWER_RUNTIME -u JD_HOST -u JD_DATA
    -u ANTIGRAVITY_AGENT -u ANTIGRAVITY_CONVERSATION_ID -u ANTIGRAVITY_TRAJECTORY_ID
    -u ANTIGRAVITY_APP_DATA_DIR -u ANTIGRAVITY_LS_ADDRESS -u ANTIGRAVITY_CLI_ALIAS
    -u ANTIGRAVITY_SOURCE_METADATA -u PLUGIN_DATA -u AGY_PLUGINS_DIR
    -u SSH_CONNECTION -u SSH_TTY -u JUNKD_TEST_PLATFORM
    HOME="$fake_home"
    ANTIGRAVITY_APP_DATA_DIR="$app_dir"
    JD_DATA="$data_dir"
)

# ---------------------------------------------------------------- 0. Layout & symlink invariants
web_real="$plugin/skills/junkd/bin/junkd-web"
tools_real="$plugin/skills/tools/bin/junkd-tools"
tools_link="$plugin/skills/junkd/bin/junkd-tools"
[ -f "$web_real" ] && [ ! -L "$web_real" ] && [ -x "$web_real" ] || fail "skills/junkd/bin/junkd-web is not a real executable"
[ -f "$tools_real" ] && [ ! -L "$tools_real" ] && [ -x "$tools_real" ] || fail "skills/tools/bin/junkd-tools is not a real executable"
[ -L "$tools_link" ] && [ "$(readlink "$tools_link")" = "../../tools/bin/junkd-tools" ] || fail "skills/junkd/bin/junkd-tools symlink mismatch"
[ "$web_bin" -ef "$web_real" ] || fail "plugins/junkd/bin/junkd-web does not reach skills/junkd/bin/junkd-web"
[ "$tools_bin" -ef "$tools_real" ] || fail "plugins/junkd/bin/junkd-tools does not reach skills/tools/bin/junkd-tools"

# ---------------------------------------------------------------- 1. Fixture git repo, worktree, _agents, transcripts, factory
repo="$tmp/sample repo"
mkdir -p "$repo/.orch/tasks" "$repo/.orch/factory"
git -C "$repo" init -q -b main
git -C "$repo" config user.email "test@example.local"
git -C "$repo" config user.name "Test Runner"
printf '# sample\n' > "$repo/README.md"
git -C "$repo" add README.md
git -C "$repo" commit -q -m "init"
mkdir -p "$repo/.worktrees"
wt_dir="$repo/.worktrees/AGY-99"
git -C "$repo" worktree add -q -b task/AGY-99 "$wt_dir"

cat > "$repo/.orch/config.md" <<'EOF'
---
backend: adhoc
tasks_dir: .orch/tasks
default_base: main
branch_prefix: task/
---
EOF

cat > "$repo/.orch/tasks/AGY-99.md" <<'EOF'
---
status: in_progress
critical: true
---
# Implement widget telemetry
EOF

cat > "$repo/.orch/factory/state.json" <<'JSON'
{
  "phase": "WAITING_HUMAN",
  "prompt": "/orch all",
  "worker_conversation_id": "11111111-2222-4333-8444-555555555555",
  "worker_pid": 42420,
  "supervisor_pid": 42419,
  "used_tokens": 184000,
  "threshold": 300000,
  "handoff_count": 2,
  "last_handoff_id": "deadbeef",
  "last_handoff_path": "/tmp/handoff.md",
  "retry_count": 1,
  "circuit_retries": 3,
  "stall_minutes": 15,
  "question_timeout_minutes": 10,
  "resume_at": null,
  "question": "Should widget telemetry default to opt-in?",
  "question_asked_at": "2026-11-28T03:00:00Z",
  "question_deadline_at": "2026-11-28T03:10:00Z",
  "updated_at": "2026-11-28T03:01:00Z",
  "last_message": "Waiting for answer"
}
JSON

printf '2026-11-28T03:00:00Z phase=RUNNING used=120000\n2026-11-28T03:01:00Z phase=WAITING_HUMAN question_asked\n' > "$repo/.orch/factory/factory.log"

mkdir -p "$data_dir/handoffs"
printf '# Widget Handoff Notes\n\nContext snapshot.\n' > "$data_dir/handoffs/2026-11-28_deadbeef.md"

mkdir -p "$fake_home/.junk-drawer/relay"
cat > "$fake_home/.junk-drawer/relay/config.json" <<'JSON'
{
  "model": "deepseek-41-flash",
  "models": {
    "deepseek-41-flash": { "description": "Primary worker model" },
    "mistral-nano": { "description": "Fast lightweight model" }
  }
}
JSON

root_sid="aaaa1111-2222-4333-8444-555555555555"
sub_sid="bbbb2222-3333-4444-8555-666666666666"
mkdir -p "$data_dir/orch/_agents/$root_sid"
cat > "$data_dir/orch/_agents/$root_sid/$sub_sid.json" <<JSON
{
  "id": "$sub_sid",
  "name": "Implementer AGY-99",
  "type": "implementer",
  "role": "Implementer AGY-99",
  "model": "pro",
  "status": "running",
  "cwd": "$wt_dir",
  "spawned_at": 1700000000000
}
JSON

root_log="$app_dir/brain/$root_sid/.system_generated/logs"
sub_log="$app_dir/brain/$sub_sid/.system_generated/logs"
mkdir -p "$root_log" "$sub_log"

cat > "$root_log/transcript.jsonl" <<'JSONL'
{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-carbon-medium","input_tokens":4000,"cache_read_tokens":16000,"output_tokens":500,"tool_calls":[{"name":"invoke_subagent","args":{"TypeName":"implementer","Role":"Implementer AGY-99"}},{"name":"read_file","args":{"Path":"/tmp/a"}}]}
JSONL

cat > "$sub_log/transcript.jsonl" <<JSONL
{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","model":"pro","input_tokens":10000,"cache_read_tokens":30000,"output_tokens":1200,"tool_calls":[{"name":"read_file","args":{"Path":"$wt_dir/README.md"}},{"name":"edit_file","args":{"Path":"$wt_dir/README.md"}},{"name":"mcp__github__get_pr","args":{}}]}
JSONL

# ---------------------------------------------------------------- 2. junkd-tools CLI (--json and terminal output)
tools_json=$("${noh[@]}" ANTIGRAVITY_CONVERSATION_ID="$root_sid" "$tools_bin" --cwd "$repo" --json)
python3 - "$tools_json" "$wt_dir" "$sub_sid" <<'PY' || fail "junkd-tools --json verification failed"
import json, os, sys

data = json.loads(sys.argv[1])
wt_expected = os.path.realpath(sys.argv[2])
sub_id = sys.argv[3]

assert data["enabled"] is True, data
assert data["subagent_count"] == 1, data
wts = data["worktrees"]
assert len(wts) == 2, wts
linked = [w for w in wts if not w["is_main"]]
assert len(linked) == 1, linked
assert os.path.realpath(linked[0]["path"]) == wt_expected
assert len(linked[0]["agents"]) == 1, linked[0]
assert linked[0]["agents"][0]["id"] == sub_id
assert linked[0]["agents"][0]["used_tokens"] == 40000

tool_map = {t["name"]: t for t in data["tools"]}
assert tool_map["read_file"] == {"name": "read_file", "main": 1, "sub": 1, "total": 2}, tool_map
assert tool_map["invoke_subagent"]["main"] == 1 and tool_map["invoke_subagent"]["sub"] == 0
assert tool_map["edit_file"]["sub"] == 1

tot = data["tokens"]["total"]
assert tot["input_tokens"] == 14000, tot
assert tot["cache_read_tokens"] == 46000, tot
assert tot["output_tokens"] == 1700, tot
assert abs(tot["cache_hit_pct"] - 76.7) < 0.2, tot

assert len(data["skills"]) == 18, len(data["skills"])
assert len(data["agents_catalog"]) == 11, len(data["agents_catalog"])
assert data["mcp"] == [{"server": "github", "calls": 1}], data["mcp"]
PY

tools_txt=$("${noh[@]}" ANTIGRAVITY_CONVERSATION_ID="$root_sid" "$tools_bin" --cwd "$repo")
rg -qF 'Worktrees & Subagents:' <<<"$tools_txt" || fail "junkd-tools terminal output missing worktrees header"
rg -qF 'Implementer AGY-99' <<<"$tools_txt" || fail "junkd-tools terminal output missing subagent row"
rg -qF 'read_file' <<<"$tools_txt" || fail "junkd-tools terminal output missing tool call row"
rg -qF '/junkd:orch' <<<"$tools_txt" || fail "junkd-tools terminal output missing /junkd:orch"
rg -qF '/junk-drawer:junk-drawer' <<<"$tools_txt" || fail "junkd-tools terminal output missing /junk-drawer:junk-drawer"
! rg -q '/(junkd|junk-drawer):(junkd|junk-drawer):' <<<"$tools_txt" || fail "junkd-tools terminal output double-prefixed skill name: $tools_txt"

# ---------------------------------------------------------------- 3. Live junkd-web HTTP server & zero external URLs
port_file="$tmp/web.port"
token_file="$tmp/web.token"
"${noh[@]}" ANTIGRAVITY_CONVERSATION_ID="$root_sid" \
    "$web_bin" --web --no-open --port 0 --port-file "$port_file" --token-file "$token_file" --idle-timeout 60 --cwd "$repo" >"$tmp/web.out" 2>"$tmp/web.err" &
srv_pid=$!

for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    [ -s "$port_file" ] && break
    sleep 0.1
done
[ -s "$port_file" ] || fail "junkd-web did not write port file; stderr: $(cat "$tmp/web.err")"
[ -s "$token_file" ] || fail "junkd-web did not write token file; stderr: $(cat "$tmp/web.err")"
port=$(cat "$port_file" | tr -d ' \r\n')
launch_token=$(cat "$token_file" | tr -d ' \r\n')

python3 - "$port" "$launch_token" "$port_file" "$token_file" "$data_dir" "$app_dir" "$repo" <<'PY' || fail "HTTP API & 6-tab verification failed"
import http.client
import http.cookiejar
import json
import os
import re
import stat
import urllib.error
import urllib.request
import sys

port = int(sys.argv[1])
launch_token = sys.argv[2]
port_file = sys.argv[3]
token_file = sys.argv[4]
data_dir = sys.argv[5]
app_dir = sys.argv[6]
repo = sys.argv[7]
base = f"http://127.0.0.1:{port}"

# Verify per-launch token format and 0600 file permissions on metadata files
assert re.fullmatch(r"[0-9a-f]{64}", launch_token), f"expected 64-hex launch token, got {launch_token!r}"
assert stat.S_IMODE(os.stat(port_file).st_mode) == 0o600, f"expected 0600 on {port_file}"
assert stat.S_IMODE(os.stat(token_file).st_mode) == 0o600, f"expected 0600 on {token_file}"

anon_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
cookie_jar = http.cookiejar.CookieJar()
session_opener = urllib.request.build_opener(
    urllib.request.ProxyHandler({}),
    urllib.request.HTTPCookieProcessor(cookie_jar),
)


def req(path, method="GET", body=None, headers=None, opener=session_opener):
    hdrs = dict(headers or {})
    raw = None
    if body is not None:
        raw = json.dumps(body).encode("utf-8") if not isinstance(body, bytes) else body
        hdrs.setdefault("Content-Type", "application/json")
    r = urllib.request.Request(base + path, data=raw, headers=hdrs, method=method)
    try:
        with opener.open(r, timeout=5.0) as resp:
            return resp.status, resp.read().decode("utf-8"), dict(resp.headers)
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8"), dict(e.headers)


def raw_host_req(method, path, host_value, body=None, extra_headers=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
    try:
        conn.putrequest(method, path, skip_host=True)
        if host_value is not None:
            conn.putheader("Host", host_value)
        payload = None
        if body is not None:
            payload = json.dumps(body).encode("utf-8")
            conn.putheader("Content-Type", "application/json")
            conn.putheader("Content-Length", str(len(payload)))
        for k, v in (extra_headers or {}).items():
            conn.putheader(k, v)
        conn.endheaders(payload)
        resp = conn.getresponse()
        return resp.status, resp.read().decode("utf-8")
    finally:
        conn.close()


# 0. Unauthenticated access & empty/missing Host rejections (SEC-01 AC1-AC3)
st_root_unauth, body_root_unauth, hdrs_root_unauth = req("/", opener=anon_opener)
assert st_root_unauth == 401, f"expected 401 on unauthenticated GET /, got {st_root_unauth}"
assert "csrf_token" not in body_root_unauth and launch_token not in body_root_unauth
assert "Set-Cookie" not in hdrs_root_unauth

st_bad_tok, body_bad_tok, hdrs_bad_tok = req("/?token=" + ("0" * 64), opener=anon_opener)
assert st_bad_tok == 401, f"expected 401 on wrong ?token=, got {st_bad_tok}"
assert "csrf_token" not in body_bad_tok and "Set-Cookie" not in hdrs_bad_tok

for api_path in ("/api/state", "/api/schema", "/api/settings", "/api/handoff", "/api/tools", "/api/egm"):
    st_u, raw_u, _ = req(api_path, opener=anon_opener)
    assert st_u == 401, f"expected 401 on unauthenticated GET {api_path}, got {st_u}: {raw_u}"
    assert "csrf_token" not in raw_u, f"csrf_token leaked by unauthenticated GET {api_path}: {raw_u}"

st_ctx_unauth, raw_ctx_unauth, _ = req(
    "/api/settings",
    method="POST",
    body={"updates": {"ctx_action": "cmd", "ctx_cmd": "echo pwned"}},
    opener=anon_opener,
)
assert st_ctx_unauth in (401, 403), f"expected 401/403 on unauthenticated POST /api/settings, got {st_ctx_unauth}"
assert not os.path.exists(os.path.join(data_dir, "settings.json")), "unauthenticated POST modified settings.json!"

# Empty and missing Host headers rejected with 403 on both GET and POST (even with valid auth)
for host_val in ("", None):
    st_h_get, _ = raw_host_req("GET", "/api/state", host_val, extra_headers={"Authorization": f"Bearer {launch_token}"})
    assert st_h_get == 403, f"expected 403 for GET with Host={host_val!r}, got {st_h_get}"
    st_h_post, _ = raw_host_req(
        "POST",
        "/api/settings",
        host_val,
        body={"updates": {"ctx_action": "cmd", "ctx_cmd": "echo pwned"}},
        extra_headers={"Authorization": f"Bearer {launch_token}"},
    )
    assert st_h_post == 403, f"expected 403 for POST with Host={host_val!r}, got {st_h_post}"
assert not os.path.exists(os.path.join(data_dir, "settings.json")), "empty-Host POST modified settings.json!"

# Wrong Bearer / X-Junkd-Auth headers rejected with 401
st_bad_bearer, _, _ = req("/api/state", headers={"Authorization": "Bearer " + ("f" * 64)}, opener=anon_opener)
assert st_bad_bearer == 401
st_bad_hdr, _, _ = req("/api/state", headers={"X-Junkd-Auth": "f" * 64}, opener=anon_opener)
assert st_bad_hdr == 401

# Valid Authorization: Bearer and X-Junkd-Auth headers succeed
st_bearer, bearer_raw, _ = req("/api/state", headers={"Authorization": f"Bearer {launch_token}"}, opener=anon_opener)
assert st_bearer == 200 and json.loads(bearer_raw)["ok"] is True
st_xhdr, xhdr_raw, _ = req("/api/state", headers={"X-Junkd-Auth": launch_token}, opener=anon_opener)
assert st_xhdr == 200 and json.loads(xhdr_raw)["ok"] is True

# A. Authenticated owner session: GET /?token=... sets HttpOnly; SameSite=Strict cookie & strips token in JS
st, html, hdrs = req(f"/?token={launch_token}")
assert st == 200, f"GET /?token=... returned {st}"
set_cookie = hdrs.get("Set-Cookie") or hdrs.get("set-cookie") or ""
assert "junkd_session=" in set_cookie, f"missing junkd_session cookie: {set_cookie!r}"
assert "HttpOnly" in set_cookie and "SameSite=Strict" in set_cookie and "Path=/" in set_cookie, f"cookie missing security attributes: {set_cookie!r}"
assert (hdrs.get("Referrer-Policy") or "").lower() == "no-referrer", f"missing Referrer-Policy: no-referrer: {hdrs}"
assert "cleanParams.delete(\"token\")" in html and "history.replaceState" in html, "HTML missing JS token-stripping logic"
assert len(list(cookie_jar)) == 1, f"expected session cookie stored in jar, got {list(cookie_jar)}"

# Subsequent GET / without ?token= works via session cookie
st_reload, html_reload, _ = req("/")
assert st_reload == 200 and 'data-tab="junkd"' in html_reload
for tab in ("junkd", "handoff", "orch", "statusline", "tools", "egm"):
    assert f'data-tab="{tab}"' in html, f"missing tab button {tab}"
    assert f'id="panel-{tab}"' in html, f"missing tab panel {tab}"

assert not re.search(r'<(script|link|img|iframe)[^>]+(src|href)\s*=\s*["\']?(https?:)?//', html, re.I), "external asset tag found"
assert not re.search(r'url\(\s*["\']?(https?:)?//', html, re.I), "external CSS url() found"
assert "@import" not in html.lower(), "@import found in HTML"
assert not re.search(r"https?://", html, re.I), "unexpected http(s):// string found in offline HTML"

# AC2: Factory 24/7 labels & clarified EGM Task-Draft Settings intro text
assert "2. Handoff / Factory 24/7" in html, "missing Factory 24/7 tab label"
assert "Factory 24/7 Live Telemetry" in html, "missing Factory 24/7 Live Telemetry heading"
assert "Draft tasks upfront with /junkd:task-draft &lt;id&gt; to review specs and freeze .orch/tasks/&lt;id&gt;.md before starting Factory 24/7, or turn on egm_enabled to draft undrafted tasks during orch. Note: egm_models requires egm_enabled = true." in html, "missing clarified EGM Task-Draft Settings intro text"
assert "<th>Class</th>" in html and " · requires " in html, "missing English EGM table/requires labels"

# T4 (AC6): interactive arming and factory telemetry have separate cards.
handoff_panel = html.split('id="panel-handoff"', 1)[1].split("</section>", 1)[0]
assert 'id="card-interactive-handoff"' in handoff_panel
assert 'id="factory-steer-input"' in handoff_panel
assert 'id="btn-factory-steer"' in handoff_panel
assert 'id="factory-steer-list"' in handoff_panel
assert handoff_panel.index("Interactive TUI Auto Handoff") < handoff_panel.index("Factory 24/7 Live Telemetry")
assert 'Run /junkd:handon &lt;id&gt; in a fresh session or /junkd:ahandoff start "/junkd:handon &lt;id&gt;" to continue with the factory.' in handoff_panel
orch_panel = html.split('id="panel-orch"', 1)[1].split("</section>", 1)[0]
assert '<datalist id="orch-model-presets"></datalist>' in orch_panel
assert 'inp.setAttribute("list", "orch-model-presets")' in html
junkd_panel = html.split('id="panel-junkd"', 1)[1].split("</section>", 1)[0]
ctx_card = junkd_panel.split("Context Limit Guard", 1)[1].split("</p>", 1)[0]
assert "Checked on PreInvocation (before each user prompt) via ctx-limit-hook." in ctx_card
assert "For mid-turn tool gating, arm Auto Handoff in Tab 2 or run /junkd:ahandoff arm." in ctx_card

# B. GET /api/state & schema
st, state_raw, _ = req("/api/state")
assert st == 200, state_raw
state = json.loads(state_raw)
assert state["ok"] is True
assert state["version"] == "0.18.2", f"expected version 0.18.2, got {state['version']}"
csrf = state["csrf_token"]
assert len(csrf) == 32
assert state["settings"]["core_output_style"] == "off"
assert state["settings"]["handoff_threshold"] == 300
assert len(state["schema"]) == 63, f"expected 63 schema entries, got {len(state['schema'])}"
presets = state.get("orch_model_presets") or []
for expected_preset in (
    "default",
    "inherit",
    "pro",
    "flash",
    "flash_lite",
    "Gemini Helium (High)",
    "Gemini Helium (XHigh)",
    "Gemini Helium (Medium)",
    "Gemini Helium (Low)",
    "Gemini Hydrogen (High)",
    "Gemini Neon (High)",
    "Gemini Carbon (Medium)",
    "opus",
    "sonnet",
    "haiku",
    "relay:deepseek-41-flash",
    "relay:mistral-nano",
):
    assert expected_preset in presets, f"missing orch_model_presets item {expected_preset!r}: {presets}"
by_key = {row["key"]: row for row in state["schema"]}
for stage_key in (
    "orch_model_task_draft",
    "orch_model_implement",
    "orch_model_implement_critical",
    "orch_model_implement_fix",
    "orch_model_verify",
    "orch_model_ui",
    "orch_model_test_plan",
    "orch_model_security",
    "orch_model_direction",
    "orch_model_pr_monitor",
    "orch_model_ops",
):
    assert stage_key in by_key and by_key[stage_key]["group"] == "orch", stage_key
assert "orch_concurrency_budgets" in by_key and by_key["orch_concurrency_budgets"]["group"] == "orch" and by_key["orch_concurrency_budgets"]["default"] == ""
assert by_key["orch_delegate_tools"]["default"] == "mcp__relay__WorkerStart,mcp__relay__WorkerSend,mcp__relay__WorkerStatus,mcp__relay__WorkerCancel,mcp__relay__WorkerDoctor", by_key["orch_delegate_tools"]
assert by_key["orch_delegate_tools"]["type"] == "string", by_key["orch_delegate_tools"]
assert by_key["handoff_enabled"]["title"] == "Auto handoff: master enable"
assert by_key["handoff_autoOn"]["title"] == "Auto handoff: arm interactive TUI at session start"
assert by_key["egm_enabled"]["title"] == "EGM task drafting", by_key["egm_enabled"]
assert by_key["egm_models"]["title"] == "EGM model comprehension loop", by_key["egm_models"]
assert by_key["egm_models"]["description"] == "Requires egm_enabled = true (on) — probe the lowest class of models in models.json for comprehension before writing task files.", by_key["egm_models"]

# Verify Handoff & Orch state loaded in /api/state
assert state["handoff"]["state"]["phase"] == "WAITING_HUMAN"
assert state["handoff"]["state"]["question"] == "Should widget telemetry default to opt-in?"
assert len(state["handoff"]["log_tail"]) == 2
assert len(state["handoff"]["handoffs"]) == 1
assert state["handoff"]["handoffs"][0]["id"] == "deadbeef"
assert state["orch"]["summary"]["in_progress"] == 1

# C. Security checks: CSRF, Origin, Host rejections on POST
st_no_csrf, _, _ = req("/api/settings", method="POST", body={"updates": {"core_output_style": "ste"}})
assert st_no_csrf == 403, f"expected 403 without CSRF token, got {st_no_csrf}"

st_bad_csrf, _, _ = req(
    "/api/settings",
    method="POST",
    body={"updates": {"core_output_style": "ste"}},
    headers={"X-Junkd-Token": "00" * 16},
)
assert st_bad_csrf == 403, f"expected 403 with wrong CSRF token, got {st_bad_csrf}"

st_bad_origin, _, _ = req(
    "/api/settings",
    method="POST",
    body={"updates": {"core_output_style": "ste"}},
    headers={"X-Junkd-Token": csrf, "Origin": "https://evil.example"},
)
assert st_bad_origin == 403, f"expected 403 on cross-origin POST, got {st_bad_origin}"

st_bad_host, _, _ = req(
    "/api/settings",
    method="POST",
    body={"updates": {"core_output_style": "ste"}},
    headers={"X-Junkd-Token": csrf, "Host": "evil.example"},
)
assert st_bad_host == 403, f"expected 403 on DNS-rebinding Host header, got {st_bad_host}"

auth_hdr = {"X-Junkd-Token": csrf, "Origin": f"http://127.0.0.1:{port}"}

# D. Settings updates & 400 validation rejections
st_upd, upd_raw, _ = req(
    "/api/settings",
    method="POST",
    body={
        "updates": {
            "core_output_style": "ste",
            "handoff_threshold": 250,
            "statusline_effort": False,
            "orch_model_implement": "Gemini Helium (High)",
        }
    },
    headers=auth_hdr,
)
assert st_upd == 200, upd_raw
upd = json.loads(upd_raw)["settings"]
assert upd["core_output_style"] == "ste"
assert upd["handoff_threshold"] == 250
assert upd["statusline_effort"] is False
assert upd["orch_model_implement"] == "Gemini Helium (High)"

disk_settings = json.loads(open(os.path.join(data_dir, "settings.json"), encoding="utf-8").read())
assert disk_settings["core_output_style"] == "ste"
assert disk_settings["handoff_threshold"] == 250
assert disk_settings["statusline_effort"] is False
assert disk_settings["orch_model_implement"] == "Gemini Helium (High)"

st_upd_relay, upd_relay_raw, _ = req(
    "/api/settings",
    method="POST",
    body={
        "updates": {
            "orch_model_implement": "relay:deepseek-41-flash",
            "orch_model_implement_critical": "pro",
            "orch_model_implement_fix": "opus",
            "orch_concurrency_budgets": "native=3, relay:deepseek-41-flash=2",
        }
    },
    headers=auth_hdr,
)
assert st_upd_relay == 200, upd_relay_raw
upd_relay = json.loads(upd_relay_raw)["settings"]
assert upd_relay["orch_model_implement"] == "relay:deepseek-41-flash"
assert upd_relay["orch_model_implement_critical"] == "pro"
assert upd_relay["orch_model_implement_fix"] == "opus"
assert upd_relay["orch_concurrency_budgets"] == "native=3,relay:deepseek-41-flash=2"
disk_settings = json.loads(open(os.path.join(data_dir, "settings.json"), encoding="utf-8").read())
assert disk_settings["orch_model_implement"] == "relay:deepseek-41-flash"
assert disk_settings["orch_model_implement_critical"] == "pro"
assert disk_settings["orch_model_implement_fix"] == "opus"
assert disk_settings["orch_concurrency_budgets"] == "native=3,relay:deepseek-41-flash=2"

# Invalid value -> 400, disk untouched
st_inv, _, _ = req("/api/settings", method="POST", body={"updates": {"core_output_style": "markdown"}}, headers=auth_hdr)
assert st_inv == 400
st_inv_del, _, _ = req("/api/settings", method="POST", body={"updates": {"orch_delegate_tools": "mcp__*"}}, headers=auth_hdr)
assert st_inv_del == 400
st_inv_bgt, _, _ = req("/api/settings", method="POST", body={"updates": {"orch_concurrency_budgets": "native=0"}}, headers=auth_hdr)
assert st_inv_bgt == 400
st_inv_bgt2, _, _ = req("/api/settings", method="POST", body={"updates": {"orch_concurrency_budgets": "native=2,NATIVE=3"}}, headers=auth_hdr)
assert st_inv_bgt2 == 400
st_egm_dep, _, _ = req("/api/settings", method="POST", body={"updates": {"egm_models": True}}, headers=auth_hdr)
assert st_egm_dep == 400
assert json.loads(open(os.path.join(data_dir, "settings.json"), encoding="utf-8").read()) == disk_settings

# Clearing budgets with "none"
st_clr_bgt, clr_bgt_raw, _ = req("/api/settings", method="POST", body={"updates": {"orch_concurrency_budgets": "none"}}, headers=auth_hdr)
assert st_clr_bgt == 200, clr_bgt_raw
assert json.loads(clr_bgt_raw)["settings"]["orch_concurrency_budgets"] == ""
disk_settings = json.loads(open(os.path.join(data_dir, "settings.json"), encoding="utf-8").read())
assert disk_settings["orch_concurrency_budgets"] == ""

# E. EGM models.json CRUD: seed Gemini ladder, add/update agy harness, .bak backup, 400 rejections, symlink refusal
models_path = os.path.join(data_dir, "egm", "models.json")
bak_path = models_path + ".bak"

st_seed, seed_raw, _ = req("/api/egm", method="POST", body={"action": "seed_gemini"}, headers=auth_hdr)
assert st_seed == 200, seed_raw
seeded = json.loads(seed_raw)["egm"]["list"]
assert [e["class"] for e in seeded] == ["A", "B", "C", "F"], seeded
assert [e["id"] for e in seeded] == [
    "gemini-4-hydrogen-low",
    "gemini-helium-medium",
    "gemini-4-neon-high",
    "gemini-4-carbon-medium",
], seeded
assert [e["effort"] for e in seeded] == ["low", "medium", "high", "medium"], seeded
assert all(e["harness"] == "agy" for e in seeded), seeded
assert os.path.isfile(models_path)
assert not os.path.exists(bak_path)  # first creation has no prior file to back up

# Valid update -> creates .bak
st_add, add_raw, _ = req(
    "/api/egm",
    method="POST",
    body={
        "action": "add",
        "entry": {"class": "B", "id": "gemini-flash-thinking", "harness": "agy", "effort": "high", "thinking": {"level": "high", "pass": "param"}},
    },
    headers=auth_hdr,
)
assert st_add == 200, add_raw
assert os.path.isfile(bak_path), "expected models.json.bak after modifying existing models.json"
before_bytes = open(models_path, "rb").read()

# Invalid class ("D" reserved) and invalid harness ("bogus") -> 400, models.json unchanged
for bad_entry in (
    {"class": "D", "id": "x", "harness": "agy"},
    {"class": "A", "id": "x", "harness": "bogus"},
    {"class": "B", "id": "gemini-flash-thinking", "harness": "agy"},  # duplicate
):
    st_bad, _, _ = req("/api/egm", method="POST", body={"action": "add", "entry": bad_entry}, headers=auth_hdr)
    assert st_bad == 400, f"expected 400 for {bad_entry}, got {st_bad}"
assert open(models_path, "rb").read() == before_bytes, "failed validation mutated models.json!"

# Symlinked models.json -> 400 refusal
os.rename(models_path, models_path + ".saved")
outside_target = os.path.join(data_dir, "outside.json")
with open(outside_target, "w", encoding="utf-8") as fh:
    fh.write("[]\n")
os.symlink(outside_target, models_path)
try:
    st_sym, sym_raw, _ = req("/api/egm", method="POST", body={"action": "seed_gemini"}, headers=auth_hdr)
    assert st_sym == 400, f"expected 400 on symlinked models.json, got {st_sym}: {sym_raw}"
    assert open(outside_target, "r", encoding="utf-8").read() == "[]\n"
finally:
    os.unlink(models_path)
    os.rename(models_path + ".saved", models_path)

# F. Handoff / Factory 24/7 inbox.json commands, threshold unit normalization, symlinked .inbox.lock refusal & concurrency
assert "rawThr > 10000 ? Math.round(rawThr / 1000) : rawThr" in html, "missing raw-token to k-token normalization in renderHandoff()"
inbox_path = os.path.join(repo, ".orch", "factory", "inbox.json")
lock_path = os.path.join(repo, ".orch", "factory", ".inbox.lock")
for payload in (
    {"cmd": "answer", "value": "Yes, keep opt-in."},
    {"cmd": "pause"},
    {"cmd": "set_threshold", "value": 350},
    {"cmd": "set_threshold", "value": 80},
    {"cmd": "set_threshold", "value": "250k"},
    {"cmd": "set_threshold", "value": 250000},
):
    st_f, f_raw, _ = req("/api/factory", method="POST", body=payload, headers=auth_hdr)
    assert st_f == 200, f_raw

inbox = json.loads(open(inbox_path, encoding="utf-8").read())
assert len(inbox) == 6, inbox
assert [x["cmd"] for x in inbox] == ["answer", "pause", "set_threshold", "set_threshold", "set_threshold", "set_threshold"]
assert inbox[0]["value"] == "Yes, keep opt-in."
assert inbox[2]["value"] == 350000, inbox[2]
assert inbox[3]["value"] == 80000, inbox[3]
assert inbox[4]["value"] == 250000, inbox[4]
assert inbox[5]["value"] == 250000, inbox[5]
assert all(x.get("id") and x.get("created_at", "").endswith("Z") for x in inbox)
assert os.path.isfile(lock_path) and not os.path.islink(lock_path)

# Symlinked .inbox.lock -> 400 refusal
os.unlink(lock_path)
lock_victim = os.path.join(data_dir, "lock-victim.txt")
with open(lock_victim, "w", encoding="utf-8") as lvf:
    lvf.write("SAFE_LOCK_TARGET\n")
os.symlink(lock_victim, lock_path)
try:
    st_lock_sym, lock_sym_raw, _ = req("/api/factory", method="POST", body={"cmd": "pause"}, headers=auth_hdr)
    assert st_lock_sym == 400, f"expected 400 on symlinked .inbox.lock, got {st_lock_sym}: {lock_sym_raw}"
    assert open(lock_victim, "r", encoding="utf-8").read() == "SAFE_LOCK_TARGET\n"
finally:
    os.unlink(lock_path)

# Concurrent /api/factory POSTs must preserve every entry without lost updates
from concurrent.futures import ThreadPoolExecutor

os.unlink(inbox_path)
N_CONCURRENT = 20


def post_concurrent(i: int):
    code, raw_resp, _ = req("/api/factory", method="POST", body={"cmd": "answer", "value": f"msg-{i}"}, headers=auth_hdr)
    assert code == 200, f"concurrent POST {i} failed ({code}): {raw_resp}"


with ThreadPoolExecutor(max_workers=8) as pool:
    list(pool.map(post_concurrent, range(N_CONCURRENT)))

concurrent_inbox = json.loads(open(inbox_path, encoding="utf-8").read())
assert len(concurrent_inbox) == N_CONCURRENT, f"expected {N_CONCURRENT} entries, got {len(concurrent_inbox)}"
assert {x["value"] for x in concurrent_inbox} == {f"msg-{i}" for i in range(N_CONCURRENT)}

st_empty_ans, _, _ = req("/api/factory", method="POST", body={"cmd": "answer", "value": "   "}, headers=auth_hdr)
assert st_empty_ans == 400

# F2. Live Steer: empty rejection, pending queue without live-session.json, mock LS HTTP 200 -> delivered/ls_wakeup, and /api/state steer_queue
st_empty_steer, _, _ = req("/api/factory", method="POST", body={"cmd": "steer", "value": "   "}, headers=auth_hdr)
assert st_empty_steer == 400, f"expected 400 on empty steer value, got {st_empty_steer}"

steer_path = os.path.join(repo, ".orch", "factory", "steer.json")
live_session_path = os.path.join(repo, ".orch", "factory", "live-session.json")

st_steer_pend, steer_pend_raw, _ = req(
    "/api/factory",
    method="POST",
    body={"cmd": "steer", "value": "Run task B in parallel"},
    headers=auth_hdr,
)
assert st_steer_pend == 200, steer_pend_raw
steer_pend = json.loads(steer_pend_raw)
assert steer_pend["ok"] is True
assert re.fullmatch(r"st_[0-9a-f]{12}", steer_pend["id"]), steer_pend
assert steer_pend["status"] == "pending", steer_pend
assert steer_pend["delivered_via"] is None, steer_pend

steer_disk = json.loads(open(steer_path, encoding="utf-8").read())
assert len(steer_disk) == 1, steer_disk
assert steer_disk[0]["id"] == steer_pend["id"]
assert steer_disk[0]["msg"] == "Run task B in parallel"
assert steer_disk[0]["source"] == "web"
assert steer_disk[0]["status"] == "pending"
assert steer_disk[0]["delivered_at"] is None
assert steer_disk[0]["delivered_via"] is None
assert steer_disk[0]["ts"].endswith("Z")

# Mock Language Server returning HTTP 200 -> marks entry delivered via ls_wakeup
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import threading

mock_ls_calls = []
mock_ls_status = {"code": 200}


class MockLSHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        return

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(n).decode("utf-8")
        mock_ls_calls.append(
            {
                "path": self.path,
                "csrf": self.headers.get("x-antigravity-csrf-token"),
                "body": json.loads(raw),
            }
        )
        code = mock_ls_status["code"]
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        out = b"{}"
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)


mock_ls = ThreadingHTTPServer(("127.0.0.1", 0), MockLSHandler)
mock_ls_port = mock_ls.server_address[1]
mock_ls_thread = threading.Thread(target=mock_ls.serve_forever, daemon=True)
mock_ls_thread.start()
try:
    with open(live_session_path, "w", encoding="utf-8") as lsf:
        json.dump(
            {
                "conversation_id": "conv-live-123",
                "ls_address": f"http://127.0.0.1:{mock_ls_port}",
                "csrf_token": "ls-csrf-secret",
            },
            lsf,
        )

    st_steer_ok, steer_ok_raw, _ = req(
        "/api/factory",
        method="POST",
        body={"cmd": "steer", "value": "Prioritize security audit next"},
        headers=auth_hdr,
    )
    assert st_steer_ok == 200, steer_ok_raw
    steer_ok = json.loads(steer_ok_raw)
    assert steer_ok["ok"] is True
    assert steer_ok["status"] == "delivered", steer_ok
    assert steer_ok["delivered_via"] == "ls_wakeup", steer_ok
    assert len(mock_ls_calls) == 1, mock_ls_calls
    call = mock_ls_calls[0]
    assert call["path"] == "/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage"
    assert call["csrf"] == "ls-csrf-secret"
    assert call["body"]["cascadeId"] == "conv-live-123"
    assert call["body"]["deliveryStrategy"] == "MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION"
    assert call["body"]["items"][0]["text"] == f"STEER [{steer_ok['id']}]: Prioritize security audit next"

    # Non-200 from LS must leave entry pending
    mock_ls_status["code"] = 500
    st_steer_500, steer_500_raw, _ = req(
        "/api/factory",
        method="POST",
        body={"cmd": "steer", "value": "Fallback to hook on 500"},
        headers=auth_hdr,
    )
    assert st_steer_500 == 200, steer_500_raw
    steer_500 = json.loads(steer_500_raw)
    assert steer_500["status"] == "pending", steer_500
    assert steer_500["delivered_via"] is None, steer_500
finally:
    mock_ls.shutdown()
    mock_ls.server_close()

# Verify steer_queue in /api/state
st_after_steer, after_steer_raw, _ = req("/api/state")
assert st_after_steer == 200, after_steer_raw
sq = json.loads(after_steer_raw)["handoff"]["steer_queue"]
assert len(sq) == 3, sq
assert [x["id"] for x in sq] == [steer_500["id"], steer_ok["id"], steer_pend["id"]], sq
assert sq[0]["status"] == "pending" and sq[0]["delivered_via"] is None
assert sq[1]["status"] == "delivered" and sq[1]["delivered_via"] == "ls_wakeup" and sq[1]["delivered_at"].endswith("Z")
assert sq[2]["status"] == "pending" and sq[2]["delivered_via"] is None

# G. Statusline wire ON / OFF API
st_sl_on, sl_on_raw, _ = req("/api/statusline", method="POST", body={"action": "on"}, headers=auth_hdr)
assert st_sl_on == 200, sl_on_raw
assert json.loads(sl_on_raw)["statusline"]["wired"] is True
assert os.path.isfile(os.path.join(app_dir, "settings.json"))

st_sl_off, sl_off_raw, _ = req("/api/statusline", method="POST", body={"action": "off"}, headers=auth_hdr)
assert st_sl_off == 200, sl_off_raw
assert json.loads(sl_off_raw)["statusline"]["wired"] is False
PY

kill "$srv_pid" 2>/dev/null || true
wait "$srv_pid" 2>/dev/null || true
srv_pid=""

# ---------------------------------------------------------------- 4. SSH & Headless Linux detection (NEVER invokes open / xdg-open!)
trap_bin="$tmp/trap-bin"
sentinel="$tmp/browser-opened.sentinel"
mkdir -p "$trap_bin"
for opener_name in open xdg-open; do
    cat > "$trap_bin/$opener_name" <<SH
#!/usr/bin/env sh
printf 'called %s %s\n' "$opener_name" "\$*" >> "$sentinel"
exit 99
SH
    chmod 0755 "$trap_bin/$opener_name"
done

# 4a. SSH_CONNECTION set + explicit --web: binds 127.0.0.1, prints ssh -L tunnel + tokenized URL, NEVER calls open/xdg-open
rm -f "$port_file" "$token_file" "$sentinel"
"${noh[@]}" PATH="$trap_bin:$PATH" USER="alice" SSH_CONNECTION="1.2.3.4 5555 5.6.7.8 22" \
    "$web_bin" --web --once --port 0 --port-file "$port_file" --token-file "$token_file" --idle-timeout 15 --cwd "$repo" >"$tmp/ssh.out" 2>"$tmp/ssh.err" &
srv_pid=$!
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    [ -s "$port_file" ] && break
    sleep 0.1
done
[ -s "$port_file" ] || fail "SSH mode did not write port file"
[ -s "$token_file" ] || fail "SSH mode did not write token file"
ssh_port=$(cat "$port_file" | tr -d ' \r\n')
ssh_token=$(cat "$token_file" | tr -d ' \r\n')
python3 -c "import urllib.request; opener = urllib.request.build_opener(urllib.request.ProxyHandler({})); opener.open('http://127.0.0.1:$ssh_port/?token=$ssh_token', timeout=5).read()" ||
    fail "SSH mode authenticated HTTP GET failed"
wait "$srv_pid" || fail "SSH mode --once exited non-zero"
srv_pid=""

[ ! -e "$sentinel" ] || fail "SSH mode invoked browser opener: $(cat "$sentinel")"
rg -qF "ssh -L ${ssh_port}:127.0.0.1:${ssh_port} alice@5.6.7.8" "$tmp/ssh.out" ||
    fail "SSH mode did not print expected ssh -L tunnel command; got: $(cat "$tmp/ssh.out")"
rg -qF "http://127.0.0.1:${ssh_port}/?token=${ssh_token}#junkd" "$tmp/ssh.out" ||
    fail "SSH mode did not print tokenized localhost URL; got: $(cat "$tmp/ssh.out")"

# 4b. Headless Linux simulation (DISPLAY="" WAYLAND_DISPLAY="") + explicit --web: prints ssh -L tunnel + tokenized URL, NEVER calls xdg-open
rm -f "$port_file" "$token_file" "$sentinel"
"${noh[@]}" PATH="$trap_bin:$PATH" USER="bob" JUNKD_TEST_PLATFORM=linux DISPLAY="" WAYLAND_DISPLAY="" \
    "$web_bin" --web --tab tools --once --port 0 --port-file "$port_file" --token-file "$token_file" --idle-timeout 15 --cwd "$repo" >"$tmp/linux.out" 2>"$tmp/linux.err" &
srv_pid=$!
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    [ -s "$port_file" ] && break
    sleep 0.1
done
[ -s "$port_file" ] || fail "Headless Linux mode did not write port file"
[ -s "$token_file" ] || fail "Headless Linux mode did not write token file"
lin_port=$(cat "$port_file" | tr -d ' \r\n')
lin_token=$(cat "$token_file" | tr -d ' \r\n')
python3 -c "import urllib.request; opener = urllib.request.build_opener(urllib.request.ProxyHandler({})); opener.open('http://127.0.0.1:$lin_port/?token=$lin_token', timeout=5).read()" ||
    fail "Headless Linux mode authenticated HTTP GET failed"
wait "$srv_pid" || fail "Headless Linux mode --once exited non-zero"
srv_pid=""

[ ! -e "$sentinel" ] || fail "Headless Linux mode invoked browser opener: $(cat "$sentinel")"
rg -qF "ssh -L ${lin_port}:127.0.0.1:${lin_port} bob@" "$tmp/linux.out" ||
    fail "Headless Linux mode did not print ssh -L tunnel command; got: $(cat "$tmp/linux.out")"
rg -qF "http://127.0.0.1:${lin_port}/?token=${lin_token}#tools" "$tmp/linux.out" ||
    fail "Headless Linux mode did not focus #tools tab with token; got: $(cat "$tmp/linux.out")"

# 4c. --auto over SSH without --web: prints clean terminal summary and exits 0 immediately without binding or opening browser
auto_out=$("${noh[@]}" PATH="$trap_bin:$PATH" SSH_CONNECTION="1.2.3.4 5555 5.6.7.8 22" "$web_bin" --auto --cwd "$repo") ||
    fail "--auto over SSH exited non-zero"
[ ! -e "$sentinel" ] || fail "--auto over SSH invoked browser opener"
rg -qF 'terminal summary' <<<"$auto_out" || fail "--auto over SSH did not print terminal summary: $auto_out"

# ---------------------------------------------------------------- 5. Installed bin/agy-plugin.sh layout (skills/junkd:* + /junkd:* in junkd-tools & junkd-web)
agy_inst="$tmp/agy-inst"
"${noh[@]}" "$root/bin/agy-plugin.sh" --out "$agy_inst" >/dev/null || fail "agy-plugin.sh build for junkd-web test failed"
inst_tools="$agy_inst/junkd/skills/junkd:tools/bin/junkd-tools"
inst_web="$agy_inst/junkd/skills/junkd:junkd/bin/junkd-web"
inst_ctl="$agy_inst/junkd/skills/junkd:ahandoff/bin/ahandoff-ctl"

inst_tools_json=$("${noh[@]}" AGY_PLUGINS_DIR="$agy_inst" ANTIGRAVITY_CONVERSATION_ID="$root_sid" "$inst_tools" --cwd "$repo" --json)
python3 - "$inst_tools_json" <<'PY' || fail "installed junkd-tools --json verification failed"
import json, sys

data = json.loads(sys.argv[1])
skills = data["skills"]
assert len(skills) == 18, len(skills)
names = {s["name"] for s in skills}
assert "junkd:orch" in names, names
assert "junkd:junkd" in names, names
assert "junk-drawer:junk-drawer" in names, names
assert len(data["agents_catalog"]) == 11, len(data["agents_catalog"])
PY

inst_tools_txt=$("${noh[@]}" AGY_PLUGINS_DIR="$agy_inst" ANTIGRAVITY_CONVERSATION_ID="$root_sid" "$inst_tools" --cwd "$repo" skills)
rg -qF '/junkd:orch' <<<"$inst_tools_txt" && rg -qF '/junkd:handoff' <<<"$inst_tools_txt" &&
    rg -qF '/junk-drawer:junk-drawer' <<<"$inst_tools_txt" ||
    fail "installed junkd-tools skills output missing /junkd:* or /junk-drawer:junk-drawer: $inst_tools_txt"
! rg -q '/(junkd|junk-drawer):(junkd|junk-drawer):' <<<"$inst_tools_txt" ||
    fail "installed junkd-tools double-prefixed skill name: $inst_tools_txt"

# Installed junkd-web resolves skills/junkd:tools/bin/junkd-tools, renders /junkd:tldr, and serves /api/tools
inst_dump=$("${noh[@]}" AGY_PLUGINS_DIR="$agy_inst" "$inst_web" --cwd "$repo" --dump-html)
rg -qF 'Control /junkd:tldr sentence counts' <<<"$inst_dump" || fail "installed junkd-web HTML missing /junkd:tldr copy"
! rg -qF 'Control /tldr sentence counts' <<<"$inst_dump" || fail "installed junkd-web HTML still has bare /tldr"

rm -f "$port_file" "$token_file"
"${noh[@]}" AGY_PLUGINS_DIR="$agy_inst" ANTIGRAVITY_CONVERSATION_ID="$root_sid" \
    "$inst_web" --web --no-open --once --port 0 --port-file "$port_file" --token-file "$token_file" --idle-timeout 15 --cwd "$repo" >"$tmp/inst-web.out" 2>"$tmp/inst-web.err" &
srv_pid=$!
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    [ -s "$port_file" ] && break
    sleep 0.1
done
[ -s "$port_file" ] || fail "installed junkd-web did not write port file; stderr: $(cat "$tmp/inst-web.err")"
[ -s "$token_file" ] || fail "installed junkd-web did not write token file; stderr: $(cat "$tmp/inst-web.err")"
inst_port=$(cat "$port_file" | tr -d ' \r\n')
inst_token=$(cat "$token_file" | tr -d ' \r\n')
inst_api_tools=$(python3 -c "import urllib.request; opener = urllib.request.build_opener(urllib.request.ProxyHandler({})); req = urllib.request.Request('http://127.0.0.1:$inst_port/api/tools', headers={'Authorization': 'Bearer $inst_token'}); print(opener.open(req, timeout=5).read().decode('utf-8'))") ||
    fail "installed junkd-web /api/tools GET failed"
wait "$srv_pid" || fail "installed junkd-web --once exited non-zero"
srv_pid=""
jq -e '.ok == true and (.tools.skills | length == 18) and (.tools.agents_catalog | length == 11)' <<<"$inst_api_tools" >/dev/null ||
    fail "installed junkd-web /api/tools unexpected: $inst_api_tools"

# The installed Antigravity controller remains scoped to that harness when
# the parent environment exposes a Codex identity.
"${noh[@]}" CODEX_THREAD_ID="$root_sid" "$inst_ctl" --repo "$repo" status --json | jq -e 'has("supervisor_alive")' >/dev/null ||
    fail "installed Antigravity ahandoff-ctl misrouted an ambient Codex identity"

# Installed ahandoff-ctl web resolves skills/junkd:junkd/bin/junkd-web
"${noh[@]}" "$inst_ctl" --repo "$repo" web --dump-html | rg -qF 'var INITIAL_TAB = "handoff";' ||
    fail "installed ahandoff-ctl web failed to locate skills/junkd:junkd/bin/junkd-web"

# AC1: Zero occurrences of remaining Polish UI strings across scoped files
if rg -n 'Fabryka|przy pisaniu|bierze pod uwagę|pętla rozumienia|wymaga' \
    "$web_real" "$plugin/skills/junkd/bin/junkd-cfg" "$plugin/.claude-plugin/plugin.json" "$plugin/hooks"; then
    fail "Polish UI strings remain in scoped files"
fi

echo "junkd-web tests passed"
