#!/usr/bin/env bash
# End-to-end sandbox tests for the Antigravity CLI (agy) 24/7 factory supervisor
# (ahandoff-run + ahandoff-ctl) over a deterministic Python mock `agy` binary:
#   1. Physical executables, relative symlinks in skills/junkd/bin/, SKILL.md invariants
#   2. Environment scrubbing (ANTIGRAVITY_* stripped, JUNKD_FACTORY_WORKER=1 set) & non-JSON warning tolerance
#   3. Transition 1a & 1b: >=300k context threshold (stream-json & transcript.jsonl) -> /handoff -> fresh 0k /handon <id>
#   4. Transition 2: 5h quota / rate-limit sleep (reset_in_seconds + buffer) -> --resume <same_worker_id>
#   5. Transition 3a & 3b: WAITING_HUMAN answered via `ahandoff-ctl answer` AND unattended night-mode timeout auto-block
#   6. Transition 4a & 4b: Stall process-group kill -> 3 retries -> CIRCUIT_OPEN, plus retry_count reset on recovery
#   7. Detached cockpit lifecycle: ahandoff-ctl start, status (--json), threshold, pause, resume, logs, stop/off
#   8. Strict symlink rejection on .orch, .orch/factory, state.json, inbox.json, runner.pid, factory.log
#   9. Interactive arming outside Git: CLI and status, state overrides, security, and pruning
# Bash 3.2 / BSD portable.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
base_tmp="${TMPDIR:-/tmp}"
base_tmp="${base_tmp%/}"
[ -n "$base_tmp" ] || base_tmp="/tmp"
mkdir -p "$base_tmp"
tmp_raw=$(mktemp -d "$base_tmp/ahandoff-agy-$$.XXXXXX")
tmp=$(cd "$tmp_raw" && pwd -P)

mock_ls_pid=""
cleanup() {
    if [ -n "${mock_ls_pid:-}" ]; then
        kill -TERM "$mock_ls_pid" 2>/dev/null || true
    fi
    # Stop any detached supervisors that might still be alive under $tmp
    if [ -d "$tmp" ]; then
        while IFS= read -r pidf; do
            [ -f "$pidf" ] && [ ! -L "$pidf" ] || continue
            p=$(cat "$pidf" 2>/dev/null | tr -d '[:space:]') || p=""
            if [ -n "$p" ]; then
                kill -TERM "$p" 2>/dev/null || true
            fi
        done < <(find "$tmp" -name 'runner.pid' 2>/dev/null || true)
    fi
    rm -rf "$tmp"
}
trap cleanup EXIT

pass_n=0
fail() { echo "ahandoff-agy tests: FAIL: $*" >&2; exit 1; }
ok() { pass_n=$((pass_n + 1)); }

run_bin="$root/plugins/junkd/skills/ahandoff/bin/ahandoff-run"
ctl_bin="$root/plugins/junkd/skills/ahandoff/bin/ahandoff-ctl"
link_run="$root/plugins/junkd/skills/junkd/bin/ahandoff-run"
link_ctl="$root/plugins/junkd/skills/junkd/bin/ahandoff-ctl"
root_run="$root/plugins/junkd/bin/ahandoff-run"
root_ctl="$root/plugins/junkd/bin/ahandoff-ctl"
skill_md="$root/plugins/junkd/skills/ahandoff/SKILL.md"

# ---------------------------------------------------------------- 1. Layout, Symlinks & SKILL.md Invariants
[ -f "$run_bin" ] && [ ! -L "$run_bin" ] && [ -x "$run_bin" ] || fail "ahandoff-run is missing or not a real executable"
[ -f "$ctl_bin" ] && [ ! -L "$ctl_bin" ] && [ -x "$ctl_bin" ] || fail "ahandoff-ctl is missing or not a real executable"
head -1 "$run_bin" | rg -qxF '#!/usr/bin/env python3' || fail "ahandoff-run shebang must be #!/usr/bin/env python3"
head -1 "$ctl_bin" | rg -qxF '#!/usr/bin/env python3' || fail "ahandoff-ctl shebang must be #!/usr/bin/env python3"

[ -L "$link_run" ] && [ "$(readlink "$link_run")" = "../../ahandoff/bin/ahandoff-run" ] ||
    fail "skills/junkd/bin/ahandoff-run is not a relative symlink to ../../ahandoff/bin/ahandoff-run"
[ -L "$link_ctl" ] && [ "$(readlink "$link_ctl")" = "../../ahandoff/bin/ahandoff-ctl" ] ||
    fail "skills/junkd/bin/ahandoff-ctl is not a relative symlink to ../../ahandoff/bin/ahandoff-ctl"
[ "$root_run" -ef "$run_bin" ] || fail "plugins/junkd/bin/ahandoff-run does not resolve to ahandoff-run"
[ "$root_ctl" -ef "$ctl_bin" ] || fail "plugins/junkd/bin/ahandoff-ctl does not resolve to ahandoff-ctl"

if rg -q '\.\./' "$skill_md"; then
    fail "skills/ahandoff/SKILL.md contains forbidden ../"
fi
rg -q '^## Antigravity CLI$' "$skill_md" || fail "SKILL.md missing '## Antigravity CLI'"
for h in 'Claude Code' 'Codex' 'Kimi Code' 'OpenCode' 'Antigravity CLI'; do
    rg -qF "$h" "$skill_md" || fail "SKILL.md does not name $h"
done
other_ln=$(rg -n -m1 '^- Kimi Code, OpenCode or any other host' "$skill_md" | cut -d: -f1)
claude_ln=$(rg -n -m1 '^- Claude Code' "$skill_md" | cut -d: -f1)
[ -n "$other_ln" ] && [ -n "$claude_ln" ] && [ "$other_ln" -lt "$claude_ln" ] ||
    fail "SKILL.md does not place the non-Claude bullet before the Claude Code bullet"
while IFS= read -r ref; do
    [ -n "$ref" ] || continue
    [ -e "$root/plugins/junkd/skills/ahandoff/$ref" ] || fail "unresolved skill-local ref $ref in SKILL.md"
done < <(rg -o -e '\./(bin/[a-z-]+(\.sh)?|commands/[a-z-]+\.md|roles/|[a-z-]+\.sh)' "$skill_md" | sort -u)
ok

# ---------------------------------------------------------------- 2. Mock `agy` Binary Setup
fake_home="$tmp/home with space"
app_dir="$tmp/agy app dir"
jd_data="$app_dir/junk-drawer"
mock_agy="$tmp/bin with space/mock-agy"
mkdir -p "$fake_home" "$app_dir/brain" "$jd_data/handoffs" "${mock_agy%/*}"

cat > "$mock_agy" <<'PY'
#!/usr/bin/env python3
"""Deterministic scenario-driven mock `agy` CLI for sandbox factory tests."""
import json
import os
import subprocess
import sys
import time

log_file = os.environ["MOCK_AGY_CALLS"]
scenario = os.environ["MOCK_SCENARIO"]
app_dir = os.environ.get("ANTIGRAVITY_APP_DATA_DIR", "")
jd_data = os.environ.get("JD_DATA", "")

# Verify stdin is closed / DEVNULL (non-blocking empty read)
stdin_data = sys.stdin.read()

# Count call index (1-based)
calls = []
if os.path.exists(log_file):
    with open(log_file, "r", encoding="utf-8") as fh:
        for ln in fh:
            if ln.strip():
                calls.append(json.loads(ln))
call_idx = len(calls) + 1

argv = sys.argv[1:]
resume_id = ""
if "--resume" in argv:
    r_i = argv.index("--resume")
    if r_i + 1 < len(argv):
        resume_id = argv[r_i + 1]

prompt = ""
if "-p" in argv:
    p_i = argv.index("-p")
    if p_i + 1 < len(argv):
        prompt = argv[p_i + 1]

rec = {
    "call": call_idx,
    "argv": argv,
    "resume_id": resume_id,
    "prompt": prompt,
    "p_is_last": len(argv) >= 2 and argv[-2] == "-p",
    "stdin_empty": stdin_data == "",
    "env": {
        "ANTIGRAVITY_CONVERSATION_ID": os.environ.get("ANTIGRAVITY_CONVERSATION_ID"),
        "ANTIGRAVITY_TRAJECTORY_ID": os.environ.get("ANTIGRAVITY_TRAJECTORY_ID"),
        "ANTIGRAVITY_AGENT": os.environ.get("ANTIGRAVITY_AGENT"),
        "ANTIGRAVITY_SOURCE_METADATA": os.environ.get("ANTIGRAVITY_SOURCE_METADATA"),
        "JUNKD_FACTORY_WORKER": os.environ.get("JUNKD_FACTORY_WORKER"),
    },
}
with open(log_file, "a", encoding="utf-8") as fh:
    fh.write(json.dumps(rec) + "\n")


def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def emit_turn(cid, response, inp=12000, cread=3000, out=50, status="SUCCESS", error="", extra_res=None, ask_q=None, res_inp=None, res_cread=None, emit_step_usage=True):
    # Deliberate non-JSON warning line before JSON to verify parser resilience
    sys.stdout.write("warning: --mode auto is experimental in headless mode\n")
    sys.stdout.flush()
    emit({"event": "init", "conversation_id": cid, "init": {"model": "gemini-2.5-pro", "cwd": os.getcwd(), "permission_mode": "auto"}})
    emit({"event": "step_update", "step_update": {"conversation_id": cid, "step_index": 0, "state": "DONE", "step_type": "user_input"}})
    if ask_q:
        emit({
            "event": "step_update",
            "step_update": {
                "conversation_id": cid,
                "step_index": 1,
                "state": "DONE",
                "step_type": "ask_question",
                "tool_name": "ask_question",
                "questions": [{"question": ask_q, "options": ["PostgreSQL 16", "SQLite"]}],
            },
        })
    step_body = {
        "conversation_id": cid,
        "step_index": 2,
        "state": "DONE",
        "step_type": "agent_response",
        "text_delta": response,
        "duration_seconds": 0.05,
    }
    if emit_step_usage:
        step_body["usage"] = {"input_tokens": inp, "output_tokens": out, "thinking_tokens": 0, "cache_read_tokens": cread, "total_tokens": inp + cread + out}
    emit({"event": "step_update", "step_update": step_body})
    res_inp = inp if res_inp is None else res_inp
    res_cread = cread if res_cread is None else res_cread
    res_body = {
        "conversation_id": cid,
        "status": status,
        "response": response,
        "duration_seconds": 0.06,
        "num_turns": 1,
        "usage": {"input_tokens": res_inp, "output_tokens": out, "thinking_tokens": 0, "cache_read_tokens": res_cread, "total_tokens": res_inp + res_cread + out},
    }
    if error:
        res_body["error"] = error
        res_body["finished_reason"] = "error"
    if extra_res:
        res_body.update(extra_res)
    emit({"event": "result", "result": res_body})


if scenario == "rotate_300k":
    if call_idx == 1:
        # Fresh worker hits 305k >= 300k without writing handoff yet
        emit_turn("conv-w1-aaaa", "Completed wave 1, context is large.\n", inp=60000, cread=245000)
    elif call_idx == 2:
        # Resumed conv-w1-aaaa writes handoff to $JD_DATA/handoffs/
        assert resume_id == "conv-w1-aaaa", f"expected resume conv-w1-aaaa, got {resume_id}"
        assert "/junkd:handoff" in prompt, f"missing /junkd:handoff in prompt: {prompt}"
        ho_path = os.path.join(jd_data, "handoffs", "2026-11-28T03-15_a1b2c3d4.md")
        os.makedirs(os.path.dirname(ho_path), exist_ok=True)
        with open(ho_path, "w", encoding="utf-8") as hf:
            hf.write("# Wave 1 Handoff\nNext: finish wave 2\n")
        emit_turn("conv-w1-aaaa", "saved - id a1b2c3d4\n", inp=62000, cread=248000)
    elif call_idx == 3:
        # Fresh worker #2 (NO --resume!) receives /junkd:handon a1b2c3d4 and finishes
        assert resume_id == "", f"expected fresh worker without --resume, got {resume_id}"
        assert "/junkd:handon a1b2c3d4" in prompt, f"missing /junkd:handon a1b2c3d4 in prompt: {prompt}"
        emit_turn("conv-w2-bbbb", "Loaded handoff a1b2c3d4 and finished!\nBACKLOG: DRAINED\n", inp=12000, cread=3000)
    else:
        sys.exit(2)

elif scenario == "rotate_transcript_midturn":
    if call_idx == 1:
        # Stream reports only 10k, but transcript.jsonl has 315k AND worker wrote <repo>/handoffs/*.md mid-turn
        cid = "conv-tx1-1111"
        tx_dir = os.path.join(app_dir, "brain", cid, ".system_generated", "logs")
        os.makedirs(tx_dir, exist_ok=True)
        with open(os.path.join(tx_dir, "transcript.jsonl"), "w", encoding="utf-8") as tf:
            tf.write(json.dumps({
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "input_tokens": 55000,
                "cache_read_tokens": 260000,
                "output_tokens": 400,
            }) + "\n")
        repo_ho = os.path.join(os.getcwd(), "handoffs", "2026-11-28_f00dbabe.md")
        os.makedirs(os.path.dirname(repo_ho), exist_ok=True)
        with open(repo_ho, "w", encoding="utf-8") as hf:
            hf.write("# Repo Handoff\n")
        emit_turn(cid, "Wrote mid-turn handoff f00dbabe.\n", inp=8000, cread=2000)
    elif call_idx == 2:
        assert resume_id == "", f"expected fresh worker, got {resume_id}"
        assert "/junkd:handon f00dbabe" in prompt, f"missing /junkd:handon f00dbabe: {prompt}"
        emit_turn("conv-tx2-2222", "All remaining tasks blocked.\nBACKLOG: BLOCKED\n", inp=9000, cread=1000)
    else:
        sys.exit(2)

elif scenario in ("cumulative_result_with_transcript", "cumulative_result_with_transcript_before_step"):
    cid = "conv-low-transcript"
    tx_dir = os.path.join(app_dir, "brain", cid, ".system_generated", "logs")
    os.makedirs(tx_dir, exist_ok=True)
    with open(os.path.join(tx_dir, "transcript.jsonl"), "w", encoding="utf-8") as tf:
        tf.write(json.dumps({"type": "PLANNER_RESPONSE", "input_tokens": 2904, "cache_read_tokens": 69376}) + "\n")
        tf.write(json.dumps({"type": "OTHER", "usage": {"input_tokens": 556311}}) + "\n")
    if scenario == "cumulative_result_with_transcript_before_step":
        # Announce the conversation in this event so polling cannot read the transcript first.
        emit({"event": "step_update", "step_update": {
            "conversation_id": cid,
            "usage": {"input_tokens": 50000, "cache_read_tokens": 300000},
        }})
    emit_turn(cid, "BACKLOG: DRAINED\n", res_inp=56311, res_cread=500000, emit_step_usage=False)

elif scenario == "cumulative_result_with_step":
    emit_turn("conv-low-step", "BACKLOG: DRAINED\n", inp=10000, cread=70000, res_inp=56311, res_cread=500000)

elif scenario == "quota_5h":
    if call_idx == 1:
        emit_turn(
            "conv-quota-7777",
            "",
            inp=40000,
            cread=80000,
            status="ERROR",
            error="RESOURCE_EXHAUSTED: 429 5h rate limit reached, reset_in_seconds: 0.4",
        )
        sys.exit(1)
    elif call_idx == 2:
        assert resume_id == "conv-quota-7777", f"expected same session conv-quota-7777, got {resume_id}"
        emit_turn("conv-quota-7777", "Resumed after quota window!\nBACKLOG: DRAINED\n", inp=42000, cread=80000)
    else:
        sys.exit(2)

elif scenario == "question_answer":
    if call_idx == 1:
        emit_turn(
            "conv-human-3333",
            "I need clarification before running migrations.",
            ask_q="Which database should we use for session storage?",
        )
    elif call_idx == 2:
        assert resume_id == "conv-human-3333", f"expected conv-human-3333, got {resume_id}"
        assert "PostgreSQL 16" in prompt, f"answer missing from resume prompt: {prompt}"
        emit_turn("conv-human-3333", "Configured PostgreSQL 16.\nBACKLOG: DRAINED\n")
    else:
        sys.exit(2)

elif scenario == "question_night_timeout":
    if call_idx == 1:
        emit_turn(
            "conv-night-4444",
            "Task T-9 has two conflicting schemas.\nShould we drop the legacy_users column?",
        )
    elif call_idx == 2:
        assert resume_id == "conv-night-4444", f"expected conv-night-4444, got {resume_id}"
        assert "blocked" in prompt.lower(), f"expected blocked instruction in prompt: {prompt}"
        emit_turn("conv-night-4444", "Marked T-9 blocked and finished T-10.\nBACKLOG: DRAINED\n")
    else:
        sys.exit(2)

elif scenario == "stall_circuit":
    cid = resume_id or "conv-stall-5555"
    emit({"event": "init", "conversation_id": cid, "init": {"model": "gemini-2.5-pro", "cwd": os.getcwd()}})
    child_pid_file = os.environ.get("MOCK_STALL_CHILD_PIDS", "")
    sub = subprocess.Popen(["sleep", "30"])
    if child_pid_file:
        with open(child_pid_file, "a", encoding="utf-8") as pf:
            pf.write(f"{sub.pid}\n")
    time.sleep(30)

elif scenario == "crash_recover_reset":
    if call_idx == 1:
        emit({"event": "init", "conversation_id": "conv-rec-6666", "init": {"model": "gemini-2.5-pro"}})
        sys.stderr.write("fatal: transient network reset\n")
        sys.exit(1)
    elif call_idx == 2:
        assert resume_id == "conv-rec-6666", f"expected resume conv-rec-6666, got {resume_id}"
        emit_turn("conv-rec-6666", "Recovered cleanly!\nBACKLOG: DRAINED\n")
    else:
        sys.exit(2)

elif scenario == "daemon_cockpit":
    cid = resume_id or "conv-daemon-8888"
    emit({"event": "init", "conversation_id": cid, "init": {"model": "gemini-2.5-pro"}})
    # Stay active briefly so cockpit tests can exercise threshold/pause/resume/stop live
    time.sleep(8)
    emit_turn(cid, "BACKLOG: DRAINED\n")

elif scenario == "running_preserve_answer":
    if call_idx == 1:
        cid = "conv-preserve-9999"
        emit({"event": "init", "conversation_id": cid, "init": {"model": "gemini-2.5-pro"}})
        ready_file = os.environ.get("MOCK_READY_FILE", "")
        release_file = os.environ.get("MOCK_RELEASE_FILE", "")
        if ready_file:
            with open(ready_file, "w", encoding="utf-8") as rf:
                rf.write("ready\n")
        deadline = time.monotonic() + 8.0
        while release_file and not os.path.exists(release_file) and time.monotonic() < deadline:
            time.sleep(0.02)
        emit_turn(
            cid,
            "Need confirmation before deploying.",
            ask_q="Proceed with rollout?",
        )
    elif call_idx == 2:
        assert resume_id == "conv-preserve-9999", f"expected conv-preserve-9999, got {resume_id}"
        assert "YES_PRESERVED_ANSWER" in prompt, f"preserved answer missing from resume prompt: {prompt}"
        emit_turn("conv-preserve-9999", "Rollout complete.\nBACKLOG: DRAINED\n")
    else:
        sys.exit(2)
PY
chmod +x "$mock_agy"

# Deliberately pollute caller environment with cockpit ANTIGRAVITY_* vars to prove scrubbing!
dirty_env=(
    env
    -u CLAUDECODE -u CLAUDE_CONFIG_DIR -u CODEX_HOME -u KIMI_CODE_HOME -u OPENCODE
    HOME="$fake_home"
    ANTIGRAVITY_APP_DATA_DIR="$app_dir"
    JD_DATA="$jd_data"
    ANTIGRAVITY_CONVERSATION_ID="cockpit-tui-id-do-not-leak"
    ANTIGRAVITY_TRAJECTORY_ID="cockpit-traj-do-not-leak"
    ANTIGRAVITY_AGENT="1"
    ANTIGRAVITY_SOURCE_METADATA="cockpit-meta-do-not-leak"
    AHANDOFF_AGY_BIN="$mock_agy"
)

new_repo() {
    local r="$tmp/$1"
    mkdir -p "$r/.orch/tasks"
    git -C "$r" init -q
    printf '%s\n' "$r"
}

# ---------------------------------------------------------------- 3. Transition 1a & 1b: 300k Rotation + Env Scrubbing
repo1=$(new_repo "repo 1 rotate")
calls1="$tmp/calls1.jsonl"
: > "$calls1"

"${dirty_env[@]}" MOCK_SCENARIO="rotate_300k" MOCK_AGY_CALLS="$calls1" \
    "$run_bin" --repo "$repo1" --foreground --poll-interval 0.05 --prompt "/junkd:orch all"

[ ! -e "$repo1/.orch/factory/runner.pid" ] || fail "runner.pid was not cleaned after DRAINED"
jq -e '
    .phase == "DRAINED" and
    .handoff_count == 1 and
    .last_handoff_id == "a1b2c3d4" and
    .worker_conversation_id == "conv-w2-bbbb" and
    .worker_pid == 0 and
    .threshold == 300000 and
    .retry_count == 0
' "$repo1/.orch/factory/state.json" >/dev/null ||
    fail "unexpected state.json after 300k rotation: $(cat "$repo1/.orch/factory/state.json")"

[ "$(wc -l < "$calls1" | tr -d ' ')" = "3" ] || fail "expected 3 agy invocations for rotate_300k"
# Verify env scrubbing, stdin=DEVNULL, and -p last on every single worker spawn!
jq -s -e '
    all(.[];
        .p_is_last == true and
        .stdin_empty == true and
        (.argv | index("--dangerously-skip-permissions") != null) and
        .env.ANTIGRAVITY_CONVERSATION_ID == null and
        .env.ANTIGRAVITY_TRAJECTORY_ID == null and
        .env.ANTIGRAVITY_AGENT == null and
        .env.ANTIGRAVITY_SOURCE_METADATA == null and
        .env.JUNKD_FACTORY_WORKER == "1"
    ) and
    .[0].resume_id == "" and
    .[1].resume_id == "conv-w1-aaaa" and
    .[2].resume_id == "" and
    (.[2].prompt | startswith("/junkd:handon a1b2c3d4"))
' "$calls1" >/dev/null || fail "worker calls failed argv, env-scrubbing, or rotation assertions: $(cat "$calls1")"

rg -q '\[HANDOFF_DUE\]' "$repo1/.orch/factory/factory.log" || fail "factory.log missing [HANDOFF_DUE]"
rg -q '\[ROTATING\]' "$repo1/.orch/factory/factory.log" || fail "factory.log missing [ROTATING]"
rg -q '\[DRAINED\]' "$repo1/.orch/factory/factory.log" || fail "factory.log missing [DRAINED]"
ok

# 1b. Transcript-driven >= 300k + mid-turn workspace handoffs/<date>_<id>.md + BACKLOG: BLOCKED -> DRAINED
repo1b=$(new_repo "repo 1b tx")
calls1b="$tmp/calls1b.jsonl"
: > "$calls1b"

"${dirty_env[@]}" MOCK_SCENARIO="rotate_transcript_midturn" MOCK_AGY_CALLS="$calls1b" \
    "$run_bin" --repo "$repo1b" --foreground --poll-interval 0.05 --prompt "/junkd:orch all"

[ "$(wc -l < "$calls1b" | tr -d ' ')" = "2" ] || fail "expected 2 calls when handoff already written mid-turn"
jq -e '
    .phase == "DRAINED" and
    .handoff_count == 1 and
    .last_handoff_id == "f00dbabe" and
    .worker_conversation_id == "conv-tx2-2222" and
    (.last_message | contains("BACKLOG: BLOCKED"))
' "$repo1b/.orch/factory/state.json" >/dev/null ||
    fail "unexpected state.json in 1b: $(cat "$repo1b/.orch/factory/state.json")"
ok

# Cumulative result totals cannot trigger handoff when live usage is available.
for usage_case in transcript:72280 step:80000 transcript_before_step:72280; do
    source="${usage_case%:*}"
    expected_used="${usage_case#*:}"
    repo_usage=$(new_repo "repo cumulative result with $source")
    calls_usage="$tmp/calls-usage-$source.jsonl"
    "${dirty_env[@]}" MOCK_SCENARIO="cumulative_result_with_$source" MOCK_AGY_CALLS="$calls_usage" \
        "$run_bin" --repo "$repo_usage" --foreground --poll-interval 0.05 --threshold 300k

    state_usage="$repo_usage/.orch/factory/state.json"
    jq -e --argjson used "$expected_used" '.phase == "DRAINED" and .used_tokens == $used and .handoff_count == 0' \
        "$state_usage" >/dev/null || fail "unexpected $source usage state: $(cat "$state_usage")"
    jq -se 'length == 1' "$calls_usage" >/dev/null || fail "$source usage triggered another worker invocation"
    if rg -q '\[HANDOFF_DUE\]' "$repo_usage/.orch/factory/factory.log"; then
        fail "$source usage triggered HANDOFF_DUE"
    fi
    ok
done

# ---------------------------------------------------------------- 4. Transition 2: 5h Quota Sleep & Same-Worker Resume
repo2=$(new_repo "repo 2 quota")
calls2="$tmp/calls2.jsonl"
: > "$calls2"

"${dirty_env[@]}" MOCK_SCENARIO="quota_5h" MOCK_AGY_CALLS="$calls2" \
    "$run_bin" --repo "$repo2" --foreground --poll-interval 0.05 --quota-buffer-sec 0.2 --prompt "/junkd:orch all" &
sup_q_pid=$!

saw_waiting_quota=0
for _ in $(seq 80); do
    if [ -f "$repo2/.orch/factory/state.json" ]; then
        ph=$(jq -r '.phase // ""' "$repo2/.orch/factory/state.json" 2>/dev/null) || ph=""
        ra=$(jq -r '.resume_at // ""' "$repo2/.orch/factory/state.json" 2>/dev/null) || ra=""
        if [ "$ph" = "WAITING_QUOTA" ] && [ -n "$ra" ]; then
            saw_waiting_quota=1
            break
        fi
    fi
    sleep 0.03
done
wait "$sup_q_pid"
[ "$saw_waiting_quota" = "1" ] || fail "did not observe WAITING_QUOTA with non-empty resume_at"

jq -e '
    .phase == "DRAINED" and
    .handoff_count == 0 and
    .worker_conversation_id == "conv-quota-7777" and
    .resume_at == ""
' "$repo2/.orch/factory/state.json" >/dev/null ||
    fail "unexpected state after quota resume: $(cat "$repo2/.orch/factory/state.json")"
jq -s -e 'length == 2 and .[0].resume_id == "" and .[1].resume_id == "conv-quota-7777"' "$calls2" >/dev/null ||
    fail "quota resume did not reuse conv-quota-7777: $(cat "$calls2")"
ok

# ---------------------------------------------------------------- 5. Transition 3a & 3b: WAITING_HUMAN (Answer & Night Timeout)
repo3a=$(new_repo "repo 3a answer")
calls3a="$tmp/calls3a.jsonl"
: > "$calls3a"

"${dirty_env[@]}" MOCK_SCENARIO="question_answer" MOCK_AGY_CALLS="$calls3a" \
    "$run_bin" --repo "$repo3a" --foreground --poll-interval 0.05 --question-timeout-sec 10 --prompt "/junkd:orch all" &
sup_h_pid=$!

answered=0
for _ in $(seq 100); do
    if [ -f "$repo3a/.orch/factory/state.json" ]; then
        ph=$(jq -r '.phase // ""' "$repo3a/.orch/factory/state.json" 2>/dev/null) || ph=""
        if [ "$ph" = "WAITING_HUMAN" ]; then
            jq -e '(.question | contains("Which database")) and (.question_deadline_at != "")' \
                "$repo3a/.orch/factory/state.json" >/dev/null ||
                fail "WAITING_HUMAN state missing question or deadline"
            "${dirty_env[@]}" "$ctl_bin" --repo "$repo3a" answer "Use PostgreSQL 16" >/dev/null
            answered=1
            break
        fi
    fi
    sleep 0.03
done
wait "$sup_h_pid"
[ "$answered" = "1" ] || fail "never entered WAITING_HUMAN to accept answer"
jq -e '.phase == "DRAINED" and .question == null and .question_deadline_at == ""' \
    "$repo3a/.orch/factory/state.json" >/dev/null || fail "question fields not cleared after answer"
ok

# 3b. Unattended night mode: question timeout -> auto-instructs worker to mark task blocked and continue
repo3b=$(new_repo "repo 3b night")
calls3b="$tmp/calls3b.jsonl"
: > "$calls3b"

"${dirty_env[@]}" MOCK_SCENARIO="question_night_timeout" MOCK_AGY_CALLS="$calls3b" \
    "$run_bin" --repo "$repo3b" --foreground --poll-interval 0.05 --question-timeout-sec 0.35 --prompt "/junkd:orch all"

jq -e '.phase == "DRAINED" and .worker_conversation_id == "conv-night-4444"' \
    "$repo3b/.orch/factory/state.json" >/dev/null || fail "night timeout run did not drain"
jq -s -e 'length == 2 and .[1].resume_id == "conv-night-4444" and (.[1].prompt | contains("blocked"))' \
    "$calls3b" >/dev/null || fail "night timeout did not resume with blocked instruction: $(cat "$calls3b")"
rg -q '\[WAITING_HUMAN\]' "$repo3b/.orch/factory/factory.log" || fail "factory.log missing [WAITING_HUMAN]"
ok

# ---------------------------------------------------------------- 6. Transition 4a & 4b: Stall Process-Group Kill, 3 Retries -> CIRCUIT_OPEN, Recovery Reset
repo4a=$(new_repo "repo 4a stall")
calls4a="$tmp/calls4a.jsonl"
child_pids="$tmp/stall_children.txt"
: > "$calls4a"
: > "$child_pids"

set +e
"${dirty_env[@]}" MOCK_SCENARIO="stall_circuit" MOCK_AGY_CALLS="$calls4a" MOCK_STALL_CHILD_PIDS="$child_pids" \
    "$run_bin" --repo "$repo4a" --foreground --poll-interval 0.05 --stall-timeout-sec 0.25 --circuit-retries 3 --prompt "/junkd:orch all"
rc_stall=$?
set -e
[ "$rc_stall" -ne 0 ] || fail "expected non-zero exit when CIRCUIT_OPEN trips"
[ ! -e "$repo4a/.orch/factory/runner.pid" ] || fail "runner.pid left behind on CIRCUIT_OPEN"
[ "$(wc -l < "$calls4a" | tr -d ' ')" = "4" ] || fail "expected 1 initial + 3 retries = 4 spawns before CIRCUIT_OPEN"
jq -e '.phase == "CIRCUIT_OPEN" and .retry_count == 4 and .circuit_retries == 3 and .worker_pid == 0' \
    "$repo4a/.orch/factory/state.json" >/dev/null ||
    fail "unexpected CIRCUIT_OPEN state: $(cat "$repo4a/.orch/factory/state.json")"
jq -s -e '.[0].resume_id == "" and .[1].resume_id == "conv-stall-5555" and .[2].resume_id == "conv-stall-5555" and .[3].resume_id == "conv-stall-5555"' \
    "$calls4a" >/dev/null || fail "stall retries did not pass --resume conv-stall-5555"

# Verify worker process-group kill left zero grandchild `sleep 30` processes alive!
sleep 0.1
while IFS= read -r cpid; do
    [ -n "$cpid" ] || continue
    if kill -0 "$cpid" 2>/dev/null; then
        kill -9 "$cpid" 2>/dev/null || true
        fail "worker process group kill leaked grandchild pid $cpid"
    fi
done < "$child_pids"
rg -q '\[RECOVERING\]' "$repo4a/.orch/factory/factory.log" || fail "factory.log missing [RECOVERING]"
rg -q '\[CIRCUIT_OPEN\]' "$repo4a/.orch/factory/factory.log" || fail "factory.log missing [CIRCUIT_OPEN]"
ok

# 4b. Transient crash recovers and resets retry_count = 0 (also checks default prompt /junkd:orch all)
repo4b=$(new_repo "repo 4b recover")
calls4b="$tmp/calls4b.jsonl"
: > "$calls4b"

"${dirty_env[@]}" MOCK_SCENARIO="crash_recover_reset" MOCK_AGY_CALLS="$calls4b" \
    "$run_bin" --repo "$repo4b" --foreground --poll-interval 0.05 --circuit-retries 3

jq -e '.phase == "DRAINED" and .retry_count == 0 and .worker_conversation_id == "conv-rec-6666" and .prompt == "/junkd:orch all"' \
    "$repo4b/.orch/factory/state.json" >/dev/null || fail "retry_count was not reset or default prompt != /junkd:orch all"
jq -s -e '.[0].prompt == "/junkd:orch all"' "$calls4b" >/dev/null || fail "default prompt was not /junkd:orch all"
ok

# ---------------------------------------------------------------- 7. Detached Cockpit Lifecycle (`ahandoff-ctl`)
repo5=$(new_repo "repo 5 cockpit")
calls5="$tmp/calls5.jsonl"
: > "$calls5"

start_out=$("${dirty_env[@]}" MOCK_SCENARIO="daemon_cockpit" MOCK_AGY_CALLS="$calls5" \
    "$root_ctl" --repo "$repo5" start "Run wave 5" --poll-interval 0.05)
rg -qF 'ahandoff started' <<<"$start_out" || fail "unexpected start output: $start_out"
[ -f "$repo5/.orch/factory/runner.pid" ] || fail "detached start did not write runner.pid"
sup_pid=$(cat "$repo5/.orch/factory/runner.pid" | tr -d '[:space:]')
kill -0 "$sup_pid" 2>/dev/null || fail "detached supervisor pid $sup_pid is not alive"

# Wait briefly for worker init so worker_conversation_id is populated
for _ in $(seq 80); do
    wid=$(jq -r '.worker_conversation_id // ""' "$repo5/.orch/factory/state.json" 2>/dev/null) || wid=""
    [ "$wid" = "conv-daemon-8888" ] && break
    sleep 0.03
done

status_json=$("${dirty_env[@]}" "$root_ctl" --repo "$repo5" status --json)
jq -e '.supervisor_alive == true and .phase == "RUNNING" and .worker_conversation_id == "conv-daemon-8888"' \
    <<<"$status_json" >/dev/null || fail "status --json unexpected: $status_json"
status_txt=$("${dirty_env[@]}" "$root_ctl" --repo "$repo5" status)
rg -qF 'conv-daemon-8888' <<<"$status_txt" || fail "text status missing worker_conversation_id"

# Live threshold update via inbox
"${dirty_env[@]}" "$root_ctl" --repo "$repo5" threshold 250k >/dev/null
jq -e '.threshold == 250000' "$repo5/.orch/factory/state.json" >/dev/null ||
    fail "live threshold 250k did not update state.json"
# A percent (50) for the factory: a headless worker reports no window, so it is of the assumed 1M window, and the
# controller says so on stderr (it enqueues tokens, so the supervisor logs only the token count).
"${dirty_env[@]}" "$root_ctl" --repo "$repo5" threshold 50 >/dev/null 2>"$tmp/pct-err"
rg -qF 'threshold 50% read against an assumed 1000000-token window' "$tmp/pct-err" ||
    fail "ahandoff-ctl threshold 50 did not say the window is assumed: $(cat "$tmp/pct-err")"
jq -e '.threshold == 500000' "$repo5/.orch/factory/state.json" >/dev/null ||
    fail "live threshold 50 is not 50% of the assumed 1M window: $(cat "$repo5/.orch/factory/state.json")"
# The supervisor's own reading of a percent (--threshold or handoff_threshold) carries the same note into its log.
PYTHONDONTWRITEBYTECODE=1 python3 - "$run_bin" <<'PYPCT' || fail "ahandoff-run percent threshold is not of the assumed window, or carries no note"
import importlib.machinery, importlib.util, sys
loader = importlib.machinery.SourceFileLoader("ahandoff_run", sys.argv[1])
mod = importlib.util.module_from_spec(importlib.util.spec_from_loader("ahandoff_run", loader))
loader.exec_module(mod)
assert mod.assumed_window_note() == ""
assert mod.normalize_threshold_tokens("300k") == 300000 and mod.assumed_window_note() == ""
assert mod.normalize_threshold_tokens(50) == 500000
assert "assumed 1000000-token window" in mod.assumed_window_note()
PYPCT
"${dirty_env[@]}" "$root_ctl" --repo "$repo5" threshold 250k >/dev/null

# Pause -> PAUSED -> Resume -> RUNNING
"${dirty_env[@]}" "$root_ctl" --repo "$repo5" pause >/dev/null
jq -e '.phase == "PAUSED" and .worker_pid == 0' "$repo5/.orch/factory/state.json" >/dev/null ||
    fail "pause did not transition daemon to PAUSED: $(cat "$repo5/.orch/factory/state.json")"

"${dirty_env[@]}" "$root_ctl" --repo "$repo5" resume >/dev/null
jq -e '.phase == "RUNNING"' "$repo5/.orch/factory/state.json" >/dev/null ||
    fail "resume did not transition daemon back to RUNNING"

# Stop -> STOPPED, pid dead, runner.pid cleaned
"${dirty_env[@]}" "$root_ctl" --repo "$repo5" stop >/dev/null
[ ! -e "$repo5/.orch/factory/runner.pid" ] || fail "stop left runner.pid"
! kill -0 "$sup_pid" 2>/dev/null || fail "supervisor pid $sup_pid still alive after stop"
jq -e '.phase == "STOPPED" and .worker_pid == 0' "$repo5/.orch/factory/state.json" >/dev/null ||
    fail "stop did not set phase STOPPED"

# Manual takeover handback: `resume` when stopped relaunches detached supervisor with --resume-worker, then `off` stops it
"${dirty_env[@]}" MOCK_SCENARIO="daemon_cockpit" MOCK_AGY_CALLS="$calls5" \
    "$root_ctl" --repo "$repo5" resume --poll-interval 0.05 >/dev/null
[ -f "$repo5/.orch/factory/runner.pid" ] || fail "resume from STOPPED did not relaunch daemon"
"${dirty_env[@]}" "$root_ctl" --repo "$repo5" off >/dev/null
[ ! -e "$repo5/.orch/factory/runner.pid" ] || fail "off alias did not clean runner.pid"

logs_out=$("${dirty_env[@]}" "$root_ctl" --repo "$repo5" logs -n 5)
[ -n "$logs_out" ] || fail "ahandoff-ctl logs returned empty output"

# Verify `ahandoff-ctl web` delegates to `junkd-web --tab handoff --cwd <repo>` (override + real --dump-html)
mock_web_dir="$tmp/web_bin"
mkdir -p "$mock_web_dir"
cat > "$mock_web_dir/junkd-web" <<'SH'
#!/usr/bin/env bash
printf 'MOCK_JUNKD_WEB:%s\n' "$*"
SH
chmod +x "$mock_web_dir/junkd-web"
web_out=$("${dirty_env[@]}" AHANDOFF_WEB_BIN="$mock_web_dir/junkd-web" "$root_ctl" --repo "$repo5" web --port 0)
[ "$web_out" = "MOCK_JUNKD_WEB:--tab handoff --cwd $repo5 --port 0" ] || fail "unexpected web delegation: $web_out"
web_custom_cwd=$("${dirty_env[@]}" AHANDOFF_WEB_BIN="$mock_web_dir/junkd-web" "$root_ctl" --repo "$repo5" web --cwd "/custom/dir" --port 0)
[ "$web_custom_cwd" = "MOCK_JUNKD_WEB:--tab handoff --cwd /custom/dir --port 0" ] || fail "unexpected explicit --cwd web delegation: $web_custom_cwd"
"${dirty_env[@]}" "$root_ctl" --repo "$repo5" web --dump-html | rg -qF 'var INITIAL_TAB = "handoff";' ||
    fail "real junkd-web --dump-html delegation missing INITIAL_TAB = handoff"
ok

# ---------------------------------------------------------------- 8. Symlink Rejection Security Checks
victim="$tmp/victim.txt"
printf 'SAFE_CONTENT\n' > "$victim"

# 8a. Symlinked .orch directory
repo_sym1="$tmp/repo_sym_orch"
mkdir -p "$repo_sym1" "$tmp/ext_orch"
ln -s "$tmp/ext_orch" "$repo_sym1/.orch"
if "${dirty_env[@]}" "$ctl_bin" --repo "$repo_sym1" status >/dev/null 2>&1; then
    fail "accepted symlinked .orch directory"
fi
if "${dirty_env[@]}" "$run_bin" --repo "$repo_sym1" --foreground >/dev/null 2>&1; then
    fail "ahandoff-run accepted symlinked .orch directory"
fi

# 8b. Symlinked .orch/factory directory
repo_sym2="$tmp/repo_sym_factory"
mkdir -p "$repo_sym2/.orch" "$tmp/ext_factory"
ln -s "$tmp/ext_factory" "$repo_sym2/.orch/factory"
if "${dirty_env[@]}" "$ctl_bin" --repo "$repo_sym2" status >/dev/null 2>&1; then
    fail "accepted symlinked .orch/factory directory"
fi

# 8c. Individual symlinked files inside .orch/factory/
for fname in state.json inbox.json runner.pid factory.log steer.json .steer.lock live-session.json; do
    repo_symf="$tmp/repo_sym_$fname"
    mkdir -p "$repo_symf/.orch/factory"
    ln -s "$victim" "$repo_symf/.orch/factory/$fname"
    if "${dirty_env[@]}" "$ctl_bin" --repo "$repo_symf" threshold 250k >/dev/null 2>&1; then
        fail "ahandoff-ctl accepted symlinked $fname"
    fi
    case "$fname" in
        state.json|inbox.json|runner.pid|factory.log)
            if "${dirty_env[@]}" "$run_bin" --repo "$repo_symf" --foreground >/dev/null 2>&1; then
                fail "ahandoff-run accepted symlinked $fname"
            fi
            ;;
        *)
            if "${dirty_env[@]}" "$ctl_bin" --repo "$repo_symf" steer "blocked" --no-wake >/dev/null 2>&1; then
                fail "ahandoff-ctl steer accepted symlinked $fname"
            fi
            ;;
    esac
done
[ "$(cat "$victim")" = "SAFE_CONTENT" ] || fail "symlink target victim file was modified!"
ok

# ---------------------------------------------------------------- 10. Live Steering Queue & Best-Effort LS Wakeup
repo_steer=$(new_repo "repo 10 steer")

# 10a. Empty message rejected (exit 2)
ec_empty=0
"${dirty_env[@]}" "$ctl_bin" --repo "$repo_steer" steer "   " --no-wake >/dev/null 2>&1 || ec_empty=$?
[ "$ec_empty" -eq 2 ] || fail "empty steer message returned $ec_empty, expected 2"

# 10b. --no-wake queues pending entry in steer.json & --list displays it
steer_no_wake=$("${dirty_env[@]}" "$ctl_bin" --repo "$repo_steer" steer "odpal TASK-2" --no-wake --json)
jq -e '
    .ok == true and
    (.id | test("^st_[0-9a-f]{12}$")) and
    .status == "pending" and
    .delivered_via == null and
    (.path | endswith("/.orch/factory/steer.json"))
' <<<"$steer_no_wake" >/dev/null || fail "unexpected steer --no-wake --json output: $steer_no_wake"
steer_id_1=$(jq -r '.id' <<<"$steer_no_wake")

jq -e --arg id "$steer_id_1" '
    length == 1 and
    .[0].id == $id and
    .[0].msg == "odpal TASK-2" and
    .[0].source == "cli" and
    .[0].status == "pending" and
    .[0].delivered_at == null and
    .[0].delivered_via == null and
    (.[0].ts | length > 0)
' "$repo_steer/.orch/factory/steer.json" >/dev/null ||
    fail "unexpected steer.json after --no-wake: $(cat "$repo_steer/.orch/factory/steer.json")"

list_txt=$("${dirty_env[@]}" "$ctl_bin" --repo "$repo_steer" steer --list)
rg -qF "$steer_id_1" <<<"$list_txt" && rg -qF "pending" <<<"$list_txt" && rg -qF "odpal TASK-2" <<<"$list_txt" ||
    fail "steer --list missing queued entry: $list_txt"
list_json=$("${dirty_env[@]}" "$ctl_bin" --repo "$repo_steer" steer --list --json)
jq -e --arg id "$steer_id_1" '.ok == true and (.entries | length == 1) and .entries[0].id == $id' <<<"$list_json" >/dev/null ||
    fail "steer --list --json unexpected: $list_json"
ok

# 10c. Best-effort LS wakeup (HTTP 200 -> delivered via ls_wakeup; HTTP 500 & unreachable port -> pending)
ls_port_file="$tmp/mock_ls_port.txt"
ls_req_log="$tmp/mock_ls_reqs.jsonl"
ls_mode_file="$tmp/mock_ls_mode.txt"
printf '200\n' > "$ls_mode_file"
: > "$ls_req_log"

python3 - "$ls_port_file" "$ls_req_log" "$ls_mode_file" <<'PY_LS' &
import http.server
import json
import sys

port_file, req_log, mode_file = sys.argv[1], sys.argv[2], sys.argv[3]

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(length).decode("utf-8", errors="replace")
        try:
            body = json.loads(raw)
        except ValueError:
            body = {"raw": raw}
        rec = {
            "path": self.path,
            "content_type": self.headers.get("Content-Type"),
            "connect_protocol": self.headers.get("Connect-Protocol-Version"),
            "csrf": self.headers.get("x-antigravity-csrf-token"),
            "body": body,
        }
        with open(req_log, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(rec) + "\n")
        try:
            with open(mode_file, "r", encoding="utf-8") as mf:
                code = int(mf.read().strip())
        except Exception:
            code = 200
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b"{}\n")

srv = http.server.HTTPServer(("127.0.0.1", 0), Handler)
with open(port_file, "w", encoding="utf-8") as pf:
    pf.write(f"{srv.server_address[1]}\n")
srv.serve_forever()
PY_LS
mock_ls_pid=$!

ls_port=""
for _ in $(seq 80); do
    if [ -s "$ls_port_file" ]; then
        ls_port=$(tr -d '[:space:]' < "$ls_port_file")
        [ -n "$ls_port" ] && break
    fi
    sleep 0.02
done
[ -n "$ls_port" ] || fail "mock LS server did not start"

cat > "$repo_steer/.orch/factory/live-session.json" <<JSON
{
  "conversation_id": "conv-live-steer-1",
  "ls_address": "127.0.0.1:${ls_port}",
  "csrf_token": "csrf-secret-xyz",
  "pid": 12345,
  "updated_at": "2026-12-21T08:30:00Z"
}
JSON

steer_ok=$("${dirty_env[@]}" "$ctl_bin" --repo "$repo_steer" steer "dorzuc TASK-3 rownolegle" --json)
steer_id_2=$(jq -r '.id' <<<"$steer_ok")
jq -e '
    .ok == true and
    (.id | test("^st_[0-9a-f]{12}$")) and
    .status == "delivered" and
    .delivered_via == "ls_wakeup"
' <<<"$steer_ok" >/dev/null || fail "unexpected steer HTTP 200 output: $steer_ok"

jq -s -e --arg id "$steer_id_2" '
    length == 1 and
    .[0].path == "/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage" and
    .[0].content_type == "application/json" and
    .[0].connect_protocol == "1" and
    .[0].csrf == "csrf-secret-xyz" and
    .[0].body.cascadeId == "conv-live-steer-1" and
    .[0].body.deliveryStrategy == "MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION" and
    .[0].body.items == [{"text": ("STEER [" + $id + "]: dorzuc TASK-3 rownolegle")}]
' "$ls_req_log" >/dev/null || fail "mock LS received unexpected request: $(cat "$ls_req_log")"

jq -e --arg id1 "$steer_id_1" --arg id2 "$steer_id_2" '
    length == 2 and
    .[0].id == $id1 and .[0].status == "pending" and .[0].delivered_via == null and
    .[1].id == $id2 and .[1].status == "delivered" and .[1].delivered_via == "ls_wakeup" and (.[1].delivered_at != null)
' "$repo_steer/.orch/factory/steer.json" >/dev/null ||
    fail "steer.json not updated atomically after LS HTTP 200: $(cat "$repo_steer/.orch/factory/steer.json")"

# Non-200 response (HTTP 500) -> must stay pending for hook fallback
printf '500\n' > "$ls_mode_file"
steer_500=$("${dirty_env[@]}" "$ctl_bin" --repo "$repo_steer" steer "fallback po 500" --json)
steer_id_3=$(jq -r '.id' <<<"$steer_500")
jq -e '.ok == true and .status == "pending" and .delivered_via == null' <<<"$steer_500" >/dev/null ||
    fail "HTTP 500 should keep entry pending: $steer_500"

# Stop mock LS server -> unreachable port must keep entry pending
kill -TERM "$mock_ls_pid" 2>/dev/null || true
wait "$mock_ls_pid" 2>/dev/null || true
mock_ls_pid=""

steer_dead=$("${dirty_env[@]}" "$ctl_bin" --repo "$repo_steer" steer "fallback po dead port" --json)
steer_id_4=$(jq -r '.id' <<<"$steer_dead")
jq -e '.ok == true and .status == "pending" and .delivered_via == null' <<<"$steer_dead" >/dev/null ||
    fail "unreachable port should keep entry pending: $steer_dead"

jq -e --arg id3 "$steer_id_3" --arg id4 "$steer_id_4" '
    length == 4 and
    .[2].id == $id3 and .[2].status == "pending" and .[2].delivered_via == null and .[2].delivered_at == null and
    .[3].id == $id4 and .[3].status == "pending" and .[3].delivered_via == null and .[3].delivered_at == null
' "$repo_steer/.orch/factory/steer.json" >/dev/null ||
    fail "failed fallback entries did not stay pending: $(cat "$repo_steer/.orch/factory/steer.json")"
ok

# ---------------------------------------------------------------- 11. Fix drain_inbox(): Unhandled `answer` Preserved During RUNNING
repo_inbox=$(new_repo "repo 11 inbox preserve")
calls_inbox="$tmp/calls11.jsonl"
ready_inbox="$tmp/inbox_ready.flag"
release_inbox="$tmp/inbox_release.flag"
: > "$calls_inbox"

"${dirty_env[@]}" MOCK_SCENARIO="running_preserve_answer" MOCK_AGY_CALLS="$calls_inbox" \
    MOCK_READY_FILE="$ready_inbox" MOCK_RELEASE_FILE="$release_inbox" \
    "$run_bin" --repo "$repo_inbox" --foreground --poll-interval 0.05 --question-timeout-sec 10 --prompt "/junkd:orch all" &
sup_inbox_pid=$!

for _ in $(seq 100); do
    if [ -f "$ready_inbox" ] && [ -f "$repo_inbox/.orch/factory/state.json" ]; then
        wid=$(jq -r '.worker_conversation_id // ""' "$repo_inbox/.orch/factory/state.json" 2>/dev/null) || wid=""
        [ "$wid" = "conv-preserve-9999" ] && break
    fi
    sleep 0.02
done
[ -f "$ready_inbox" ] || fail "running_preserve_answer worker never became ready"

# Queue an `answer` while worker is RUNNING, then queue `set_threshold` and confirm `set_threshold` is applied
"${dirty_env[@]}" "$ctl_bin" --repo "$repo_inbox" answer "YES_PRESERVED_ANSWER" >/dev/null
"${dirty_env[@]}" "$ctl_bin" --repo "$repo_inbox" threshold 250k >/dev/null

jq -e '.phase == "RUNNING" and .threshold == 250000' "$repo_inbox/.orch/factory/state.json" >/dev/null ||
    fail "threshold update was not applied during RUNNING: $(cat "$repo_inbox/.orch/factory/state.json")"
jq -e 'length == 1 and .[0].cmd == "answer" and .[0].value == "YES_PRESERVED_ANSWER"' \
    "$repo_inbox/.orch/factory/inbox.json" >/dev/null ||
    fail "drain_inbox dropped unhandled answer during RUNNING: $(cat "$repo_inbox/.orch/factory/inbox.json")"

# Release worker so it asks its question -> WAITING_HUMAN must consume preserved answer immediately
: > "$release_inbox"
wait "$sup_inbox_pid"

jq -e '.phase == "DRAINED" and .threshold == 250000 and .question == null' \
    "$repo_inbox/.orch/factory/state.json" >/dev/null ||
    fail "unexpected final state after preserved answer delivery: $(cat "$repo_inbox/.orch/factory/state.json")"
jq -e 'length == 0' "$repo_inbox/.orch/factory/inbox.json" >/dev/null ||
    fail "inbox.json was not empty after answer delivery: $(cat "$repo_inbox/.orch/factory/inbox.json")"
jq -s -e 'length == 2 and .[1].resume_id == "conv-preserve-9999" and (.[1].prompt | contains("YES_PRESERVED_ANSWER"))' \
    "$calls_inbox" >/dev/null ||
    fail "worker did not receive preserved answer: $(cat "$calls_inbox")"
ok

# ---------------------------------------------------------------- 9. Interactive Arming Outside Git
(
    cd "$tmp"
    export GIT_CEILING_DIRECTORIES="${tmp%/*}"
    export JUNK_DRAWER_RUNTIME=agy JD_DATA="$tmp/interactive-data" ANTIGRAVITY_CONVERSATION_ID="sess-1"
    armed="$JD_DATA/handoff/armed"
    umask 022
    "$root_ctl" arm | rg -qxF 'ahandoff: armed interactive session sess-1 (threshold 300k)' ||
        fail "interactive arm failed outside Git"
    [ -f "$armed/sess-1.json" ] || fail "interactive arm state missing"
    jq -e '.armed == true and (.updated_at | type == "string")' "$armed/sess-1.json" >/dev/null ||
        fail "interactive arm state invalid"
    python3 - "$armed" <<'PY_CHECK_MODES' || fail "interactive arm permissions are not private"
import pathlib
import stat
import sys
armed = pathlib.Path(sys.argv[1])
for directory in (armed, armed.parent, armed.parent.parent):
    assert stat.S_IMODE(directory.stat().st_mode) == 0o700, directory
assert stat.S_IMODE((armed / "sess-1.json").stat().st_mode) == 0o600
PY_CHECK_MODES
    status_json=$("$root_ctl" status --json --session sess-1)
    jq -e '.interactive == {handoff_enabled:true,handoff_autoOn:false,session_id:"sess-1",
        session_armed:true,effective_armed:true,threshold:300000}' <<<"$status_json" >/dev/null ||
        fail "interactive status --json incorrect: $status_json"
    "$root_ctl" status | rg -qxF 'interactive: armed=yes (enabled=on, autoOn=off, threshold=300k, session=sess-1)' ||
        fail "interactive text status missing"
    # A percent (75) is of the window the status line recorded for the session (400k: 300k), else of the assumed 1M,
    # said in the output; status no longer prints a stderr note.
    printf '{"handoff_threshold":75}\n' > "$JD_DATA/settings.json"
    "$root_ctl" arm 2>"$tmp/arm-err" | rg -qxF 'ahandoff: armed interactive session sess-1 (threshold 750k (75% of an assumed 1000k window: no window recorded for this conversation))' ||
        fail "interactive arm with a percent and no recorded window"
    mkdir -p "$JD_DATA/ctx-window" && printf '400000\n' > "$JD_DATA/ctx-window/sess-1"
    "$root_ctl" arm | rg -qxF 'ahandoff: armed interactive session sess-1 (threshold 300k (75% of the 400k window))' ||
        fail "interactive arm with a percent of the recorded 400k window"
    "$root_ctl" status 2>"$tmp/status-err" | rg -qF 'threshold=300k (75% of the 400k window), session=sess-1' ||
        fail "interactive status with a percent of the recorded 400k window"
    [ ! -s "$tmp/arm-err" ] && [ ! -s "$tmp/status-err" ] || fail "interactive arm/status wrote a stderr note"
    rm -rf "$JD_DATA/ctx-window" "$JD_DATA/settings.json"

    printf '{"handoff_autoOn":true,"handoff_staleDays":1,"handoff_threshold":250000}
' > "$JD_DATA/settings.json"
    cp "$armed/sess-1.json" "$armed/stale.json"
    touch -t 200001010000 "$armed/stale.json"
    ln -s "$victim" "$armed/symlink-kept.json"
    "$root_ctl" disarm --session sess-1 >/dev/null
    [ ! -e "$armed/stale.json" ] && [ -L "$armed/symlink-kept.json" ] ||
        fail "interactive pruning did not remove only stale regular files"
    jq -e '.armed == false' "$armed/sess-1.json" >/dev/null || fail "interactive disarm override missing"
    "$root_ctl" status --json |
        jq -e '.interactive | .handoff_autoOn and .session_armed == false and .effective_armed == false and .threshold == 250000' >/dev/null ||
        fail "interactive override or raw threshold missing from status"

    printf '{"handoff_autoOn":false,"handoff_enabled":false}
' > "$JD_DATA/settings.json"
    exit_code=0
    "$root_ctl" arm >/dev/null 2>&1 || exit_code=$?
    [ "$exit_code" -eq 1 ] || fail "interactive arm when disabled returned $exit_code, expected 1"
    jq -e '.armed == false' "$armed/sess-1.json" >/dev/null || fail "disabled arm changed state"
    "$root_ctl" disarm >/dev/null
    [ ! -e "$armed/sess-1.json" ] || fail "interactive disarm left state with autoOn off"

    printf '{}
' > "$JD_DATA/settings.json"
    exit_code=0
    "$root_ctl" arm --session '../escaped' >/dev/null 2>&1 || exit_code=$?
    [ "$exit_code" -eq 2 ] || fail "interactive arm accepted an invalid ID"
    exit_code=0
    ANTIGRAVITY_CONVERSATION_ID='' "$root_ctl" disarm >/dev/null 2>&1 || exit_code=$?
    [ "$exit_code" -eq 2 ] || fail "interactive disarm accepted a missing ID"
    exit_code=0
    "$root_ctl" arm --session symlink-kept >/dev/null 2>&1 || exit_code=$?
    [ "$exit_code" -eq 2 ] && [ -L "$armed/symlink-kept.json" ] ||
        fail "interactive arm accepted or replaced a symlink"
    [ "$(cat "$victim")" = "SAFE_CONTENT" ] || fail "interactive arm changed the symlink target"
    mv "$armed" "$armed.saved"
    ln -s "$armed.saved" "$armed"
    exit_code=0
    "$root_ctl" disarm --session clean-id >/dev/null 2>&1 || exit_code=$?
    [ "$exit_code" -eq 2 ] || fail "interactive disarm accepted a symlinked directory"
)
ok

echo "ahandoff-agy tests passed ($pass_n/17 checks)"
