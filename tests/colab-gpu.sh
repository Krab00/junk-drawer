#!/usr/bin/env bash
# End-to-end tests for plugins/colab-gpu: CLI lifecycle, Qwen4 recipes, history/replay,
# presets, mutualist endpoints_file merge/cleanup, config security (chmod 600), and offline web panel.
# Never touches real $HOME or network.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cli="$root/plugins/colab-gpu/bin/colab-gpu"
web="$root/plugins/colab-gpu/bin/colab-gpu-web"
inst="$root/plugins/colab-gpu/scripts/install.sh"
tmp=$(cd "$(mktemp -d "${TMPDIR:-/tmp}/colab-gpu-test-$$.XXXXXX")" && pwd -P)
trap 'rm -rf "$tmp"' EXIT

fail() { echo "colab-gpu tests: $*" >&2; exit 1; }

CFG="$tmp/cfg"
STATE="$tmp/state"
STUB="$tmp/stub"
mkdir -p "$STUB"

# Stub colab CLI recording calls (supports STUB_BUSY_GPUS="G4,A100" to simulate 503 capacity errors)
cat > "$STUB/colab" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$STUB_LOG"
case "${1:-}" in
  version) echo "google-colab-cli 0.8.1" ;;
  usage) echo "Balance: 2000.00 CU (rate: 0.00 CU/h)" ;;
  sessions) echo "No active sessions" ;;
  new)
    if [ -n "${STUB_SLOW_NEW:-}" ]; then
      sleep 30 &
      wait $!
      exit 0
    fi
    if [ -n "${STUB_HTTP_400:-}" ]; then
      echo "HTTP 400 Bad Request: invalid machine shape" >&2
      exit 1
    fi
    if [ -n "${STUB_FAIL_COUNT_FILE:-}" ] && [ -n "${STUB_FAIL_LIMIT:-}" ]; then
      cnt=0
      if [ -f "$STUB_FAIL_COUNT_FILE" ]; then cnt=$(cat "$STUB_FAIL_COUNT_FILE"); fi
      cnt=$((cnt + 1))
      echo "$cnt" > "$STUB_FAIL_COUNT_FILE"
      if [ "$cnt" -le "$STUB_FAIL_LIMIT" ]; then
        echo "HTTP 503 Service Unavailable: capacity busy (attempt $cnt)" >&2
        exit 1
      fi
    fi
    req_gpu=""
    prev=""
    for arg in "$@"; do
      if [ "$prev" = "--gpu" ]; then req_gpu="$arg"; break; fi
      prev="$arg"
    done
    if [ -n "${STUB_BUSY_GPUS:-}" ] && [ -n "$req_gpu" ]; then
      case ",$STUB_BUSY_GPUS," in
        *",$req_gpu,"*)
          echo "HTTP 503 Service Unavailable: no free $req_gpu capacity" >&2
          exit 1
          ;;
      esac
    fi
    exit 0
    ;;
  stop|drivemount) exit 0 ;;
  exec)
    if [ -n "${STUB_EXEC_RUN_PY:-}" ]; then
      echo "[colab] A new version of Colab CLI is available (0.9.0). Run: pip install -U google-colab-cli"
      python3 -
      rc=$?
      echo "[colab] Update check complete."
      exit "$rc"
    fi
    if [ -n "${STUB_EXEC_STDIN_FILE:-}" ]; then
      cat > "$STUB_EXEC_STDIN_FILE"
    else
      cat >/dev/null
    fi
    if [ -n "${STUB_EXEC_BANNER:-}" ]; then
      echo "[colab] A new version of Colab CLI is available (0.9.0). Run: pip install -U google-colab-cli"
    fi
    if [ -n "${STUB_EXEC_STDOUT_FILE:-}" ] && [ -f "$STUB_EXEC_STDOUT_FILE" ]; then
      cat "$STUB_EXEC_STDOUT_FILE"
    elif [ -n "${STUB_EXEC_STDOUT:-}" ]; then
      printf '%s\n' "$STUB_EXEC_STDOUT"
    fi
    exit "${STUB_EXEC_RC:-0}"
    ;;
  ssh)
    if [ "${2:-}" = "--proxy-mode" ]; then
      sleep 60
      exit 0
    fi
    if [ -n "${STUB_SLOW_SSH:-}" ]; then
      sleep 30 &
      wait $!
      exit 0
    fi
    cat >/dev/null
    if [ -n "${STUB_SSH_STDOUT:-}" ]; then
      printf '%s\n' "$STUB_SSH_STDOUT"
    else
      echo "STARTED_PID=99999"
    fi
    ;;
  *) exit 0 ;;
esac
EOF
chmod +x "$STUB/colab"

# Stub ssh binary: handles ControlMaster mux calls (-S) synchronously and tunnel calls (-N) by sleeping
cat > "$STUB/ssh" <<'EOF'
#!/usr/bin/env bash
printf 'SSH %s\n' "$*" >> "$STUB_LOG"
for arg in "$@"; do
  if [ "$arg" = "-S" ]; then
    if [ -n "${STUB_SSH_MUX_STDOUT:-}" ]; then
      printf '%s\n' "$STUB_SSH_MUX_STDOUT"
    else
      echo "MUX_OK"
    fi
    exit "${STUB_SSH_MUX_RC:-0}"
  fi
done
sleep 60
EOF
chmod +x "$STUB/ssh"

run_cli() {
    COLAB_GPU_CONFIG_DIR="$CFG" \
    COLAB_GPU_STATE_DIR="$STATE" \
    COLAB_GPU_COLAB_BIN="$STUB/colab" \
    COLAB_GPU_SSH_BIN="$STUB/ssh" \
    STUB_LOG="$tmp/stub.log" \
    "$cli" "$@"
}

# 1. install.sh --dry-run (direct and via `colab-gpu install --dry-run --json`)
dry_inst=$(bash "$inst" --dry-run --bin-dir "$tmp/bin" --venv-dir "$tmp/venv")
grep -q "google-colab-cli" <<<"$dry_inst" || fail "install.sh --dry-run missing package name"
cli_inst=$(run_cli install --dry-run --json)
[ "$(jq -r '.ok' <<<"$cli_inst")" = "true" ] || fail "colab-gpu install --dry-run --json failed: $cli_inst"

# 2. recipes list includes priority qwen4-fp8 first
recs=$(run_cli recipes --json)
[ "$(jq -r '.recipes[0].name' <<<"$recs")" = "qwen4-fp8" ] || fail "first recipe must be qwen4-fp8"
[ "$(jq -r '.recipes[0].default_gpu' <<<"$recs")" = "G4" ] || fail "qwen4-fp8 default gpu must be G4"
[ "$(jq -r '.recipes[0].default_model' <<<"$recs")" = "Qwen/Qwen4-35B-A3B-FP8" ] || fail "qwen4-fp8 model mismatch"

# 3. doctor passes against stubbed colab + ssh
doc=$(run_cli doctor --json)
[ "$(jq -r '.ok' <<<"$doc")" = "true" ] || fail "doctor should be ok: $doc"

# 4. dry-run up emits Qwen4 nightly vLLM recipe flags, env vars, GPU-conditional KV cache, and --api-key
for qrec in qwen4-fp8 qwen4-bf16; do
    for qgpu in G4 H100; do
        dry=$(run_cli up --recipe "$qrec" --gpu "$qgpu" --dry-run --json)
        rscript=$(jq -r '.remote_script' <<<"$dry")
        grep -q "https://wheels.vllm.ai/nightly" <<<"$rscript" || fail "$qrec/$qgpu missing nightly wheel URL"
        grep -q -- "--pre -U vllm" <<<"$rscript" || fail "$qrec/$qgpu missing --pre -U vllm"
        grep -q "tiktoken" <<<"$rscript" || fail "$qrec/$qgpu missing tiktoken"
        grep -q "export VLLM_USE_RUST_FRONTEND=1" <<<"$rscript" || fail "$qrec/$qgpu missing VLLM_USE_RUST_FRONTEND=1"
        grep -q "export VLLM_ENGINE_READY_TIMEOUT_S=3600" <<<"$rscript" || fail "$qrec/$qgpu missing VLLM_ENGINE_READY_TIMEOUT_S=3600"
        grep -q "_has_vllm_ready" <<<"$rscript" || fail "$qrec/$qgpu missing _has_vllm_ready parser check"
        grep -q -- "--pre --torch-backend=auto --force-reinstall" <<<"$rscript" || fail "$qrec/$qgpu missing direct nightly wheel fallback with deps"
        if grep -q -- "--no-deps" <<<"$rscript"; then
            fail "$qrec/$qgpu direct nightly wheel fallback must NOT pass --no-deps"
        fi
        grep -q "flashinfer download-kernels" <<<"$rscript" || fail "$qrec/$qgpu missing flashinfer post-install cmd"
        grep -q -- "--disable-flashinfer-autotune" <<<"$rscript" || fail "$qrec/$qgpu missing --disable-flashinfer-autotune"
        grep -q -- "--tool-call-parser qwen4" <<<"$rscript" || fail "$qrec/$qgpu missing --tool-call-parser qwen4"
        grep -q -- "--reasoning-parser qwen4" <<<"$rscript" || fail "$qrec/$qgpu missing --reasoning-parser qwen4"
        grep -q -- "--speculative-config" <<<"$rscript" || fail "$qrec/$qgpu missing --speculative-config"
        grep -q -- "--kv-cache-dtype nvfp4" <<<"$rscript" || fail "$qrec/$qgpu missing --kv-cache-dtype nvfp4"
        grep -q -- "--attention-config.indexer_kv_dtype fp8" <<<"$rscript" || fail "$qrec/$qgpu missing --attention-config.indexer_kv_dtype fp8"
        grep -q -- "--api-key" <<<"$rscript" || fail "$qrec/$qgpu missing --api-key"
        if grep -q "unsafe-best-match" <<<"$rscript"; then
            fail "$qrec/$qgpu must NEVER pass unsafe-best-match"
        fi
    done

    # A100 (SM80) must omit nvfp4 / fp8 indexer KV cache flags
    dry_a100=$(run_cli up --recipe "$qrec" --gpu A100 --dry-run --json)
    rscript_a100=$(jq -r '.remote_script' <<<"$dry_a100")
    if grep -q -- "--kv-cache-dtype" <<<"$rscript_a100"; then
        fail "$qrec/A100 must omit --kv-cache-dtype"
    fi
    if grep -q -- "--attention-config.indexer_kv_dtype" <<<"$rscript_a100"; then
        fail "$qrec/A100 must omit --attention-config.indexer_kv_dtype"
    fi
done

# User-supplied --kv-cache-dtype overrides gpu_extra_args on G4
dry_override=$(run_cli up --recipe qwen4-fp8 --gpu G4 --extra-arg=--kv-cache-dtype --extra-arg=fp8 --dry-run --json)
rscript_ov=$(jq -r '.remote_script' <<<"$dry_override")
grep -q -- "--kv-cache-dtype fp8" <<<"$rscript_ov" || fail "user --kv-cache-dtype fp8 missing"
if grep -q -- "--kv-cache-dtype nvfp4" <<<"$rscript_ov"; then
    fail "user --kv-cache-dtype override must suppress gpu_extra_args nvfp4"
fi
grep -q -- "--attention-config.indexer_kv_dtype fp8" <<<"$rscript_ov" || fail "non-overridden gpu_extra_args flag should be kept"

# Standard non-nightly vllm recipe stays on stable PyPI without nightly wheel index
dry_std=$(run_cli up --recipe vllm --gpu G4 --dry-run --json)
rscript_std=$(jq -r '.remote_script' <<<"$dry_std")
if grep -q "wheels.vllm.ai/nightly" <<<"$rscript_std"; then
    fail "standard vllm recipe should not use nightly wheel index"
fi

# 5. configure user mutualist endpoints file with a foreign fallback endpoint
USER_MUT="$tmp/user-mutualist.json"
cat > "$USER_MUT" <<'EOF'
{
  "endpoints": [
    { "name": "openrouter-fallback", "runner": "builtin", "base_url": "https://openrouter.ai/api/v1", "model": "qwen/qwen4", "api_key": "or-key" }
  ]
}
EOF
run_cli config set "mutualist_endpoints_file=$USER_MUT" >/dev/null

# 6. real up (--no-wait) provisions runtime, starts tunnel, records history, syncs mutualist
up_json=$(run_cli up --recipe qwen4-fp8 --gpu G4 --port 18091 --no-wait --json)
url=$(jq -r '.url' <<<"$up_json")
model=$(jq -r '.served_model' <<<"$up_json")
key=$(jq -r '.api_key' <<<"$up_json")
[ "$url" = "http://127.0.0.1:18091/v1" ] || fail "unexpected url: $url"
[ "$model" = "Qwen/Qwen4-35B-A3B-FP8" ] || fail "unexpected model: $model"
case "$key" in sk-colab-*) ;; *) fail "unexpected api_key: $key" ;; esac

# Verify colab new --gpu G4 was called (without --high-mem for single-shape large GPUs)
grep -q "new -s qwen4-fp8-g4 --gpu G4" "$tmp/stub.log" || fail "colab new args missing"

# Verify start_ssh_tunnel uses `env PYTHON_KEYRING_BACKEND=...`, targets root@colab-runtime, and enables ControlMaster multiplexing
tunnel_ssh_line=$(grep '^SSH -N ' "$tmp/stub.log" | tail -1)
grep -q "ProxyCommand=env PYTHON_KEYRING_BACKEND=keyring.backends.fail.Keyring " <<<"$tunnel_ssh_line" || fail "SSH ProxyCommand must wrap env var with 'env': $tunnel_ssh_line"
if grep -q "ProxyCommand=PYTHON_KEYRING_BACKEND=" <<<"$tunnel_ssh_line"; then
    fail "SSH ProxyCommand must never use bare VAR=val without env"
fi
grep -q "root@colab-runtime" <<<"$tunnel_ssh_line" || fail "SSH target must be root@colab-runtime"
grep -q -- "-o ControlMaster=yes" <<<"$tunnel_ssh_line" || fail "start_ssh_tunnel must set ControlMaster=yes: $tunnel_ssh_line"
grep -q -- "-o ControlPath=" <<<"$tunnel_ssh_line" || fail "start_ssh_tunnel must set ControlPath=...: $tunnel_ssh_line"
grep -q -- "-o ControlPersist=no" <<<"$tunnel_ssh_line" || fail "start_ssh_tunnel must set ControlPersist=no: $tunnel_ssh_line"
if grep -q -- "-o ControlMaster=no" <<<"$tunnel_ssh_line"; then
    fail "start_ssh_tunnel must NOT set ControlMaster=no: $tunnel_ssh_line"
fi

# Verify status (nvidia-smi) and logs route via colab exec (NOT colab ssh) while tunnel is alive without ControlMaster socket, and strip [colab] auto-update banners
STATUS_LOG="$tmp/status-logs.log"
st_live=$(STUB_LOG="$STATUS_LOG" STUB_EXEC_BANNER=1 STUB_EXEC_STDOUT="RTX PRO 6000, 1024 MiB, 98304 MiB, 5 %" COLAB_GPU_CONFIG_DIR="$CFG" COLAB_GPU_STATE_DIR="$STATE" COLAB_GPU_COLAB_BIN="$STUB/colab" COLAB_GPU_SSH_BIN="$STUB/ssh" "$cli" status --json)
[ "$(jq -r '.active[0].nvidia_smi' <<<"$st_live")" = "RTX PRO 6000, 1024 MiB, 98304 MiB, 5 %" ] || fail "status nvidia_smi mismatch (or leaked [colab] banner): $st_live"
if grep -q "new version of Colab CLI" <<<"$st_live"; then
    fail "status --json leaked [colab] auto-update banner: $st_live"
fi
logs_live=$(STUB_LOG="$STATUS_LOG" STUB_EXEC_BANNER=1 STUB_EXEC_STDOUT="[stage] vLLM ready" COLAB_GPU_CONFIG_DIR="$CFG" COLAB_GPU_STATE_DIR="$STATE" COLAB_GPU_COLAB_BIN="$STUB/colab" COLAB_GPU_SSH_BIN="$STUB/ssh" "$cli" logs -n 10)
grep -q "vLLM ready" <<<"$logs_live" || fail "logs output mismatch: $logs_live"
if grep -q "new version of Colab CLI" <<<"$logs_live"; then
    fail "logs leaked [colab] auto-update banner: $logs_live"
fi
grep -q "exec -s qwen4-fp8-g4" "$STATUS_LOG" || fail "status/logs should use colab exec when tunnel alive: $(cat "$STATUS_LOG")"
if grep -q "^ssh -s qwen4-fp8-g4" "$STATUS_LOG"; then
    fail "status/logs must NOT call colab ssh while tunnel is alive (causes HTTP 429): $(cat "$STATUS_LOG")"
fi

# Verify mutualist file has colab endpoint FIRST and preserves foreign endpoint SECOND
[ "$(jq -r '.endpoints | length' "$USER_MUT")" = "2" ] || fail "expected 2 mutualist endpoints"
[ "$(jq -r '.endpoints[0].name' "$USER_MUT")" = "colab-qwen4-fp8-g4" ] || fail "colab endpoint should be first"
[ "$(jq -r '.endpoints[0].base_url' "$USER_MUT")" = "$url" ] || fail "mutualist base_url mismatch"
[ "$(jq -r '.endpoints[0].api_key' "$USER_MUT")" = "$key" ] || fail "mutualist api_key mismatch"
[ "$(jq -r '.endpoints[1].name' "$USER_MUT")" = "openrouter-fallback" ] || fail "foreign endpoint was not preserved"

# Verify history never leaks api_key
if grep -q "$key" "$STATE/history.jsonl"; then
    fail "api_key leaked into history.jsonl!"
fi

# Verify info --json and --env
info_json=$(run_cli info --json)
[ "$(jq -r '.url' <<<"$info_json")" = "$url" ] || fail "info url mismatch"
[ "$(jq -r '.model' <<<"$info_json")" = "$model" ] || fail "info model mismatch"
[ "$(jq -r '.api_key' <<<"$info_json")" = "$key" ] || fail "info api_key mismatch"
info_env=$(run_cli info --env)
grep -q "OPENAI_BASE_URL=" <<<"$info_env" || fail "info --env missing OPENAI_BASE_URL"
grep -q "OPENAI_MODEL=" <<<"$info_env" || fail "info --env missing OPENAI_MODEL"
grep -q "OPENAI_API_KEY=" <<<"$info_env" || fail "info --env missing OPENAI_API_KEY"

# 7. presets: save from last, ls, run --dry-run
run_cli preset save q4g4 last >/dev/null
[ "$(run_cli preset ls --json | jq -r '.presets.q4g4.gpu')" = "G4" ] || fail "preset save failed"
pre_dry=$(run_cli preset run q4g4 --dry-run --json)
[ "$(jq -r '.model' <<<"$pre_dry")" = "Qwen/Qwen4-35B-A3B-FP8" ] || fail "preset run dry-run failed"

# 8. replay from history with GPU override
rep_dry=$(run_cli replay last --gpu H100 --dry-run --json)
[ "$(jq -r '.gpu' <<<"$rep_dry")" = "H100" ] || fail "replay GPU override failed"

# 9. down stops tunnel, calls colab stop, and cleans colab-* from mutualist while keeping fallback
down_json=$(run_cli down --all --json)
[ "$(jq -r '.stopped[0]' <<<"$down_json")" = "qwen4-fp8-g4" ] || fail "down did not report stopped session"
grep -q "stop -s qwen4-fp8-g4" "$tmp/stub.log" || fail "colab stop not called"
[ "$(jq -r '.endpoints | length' "$USER_MUT")" = "1" ] || fail "mutualist should only have foreign endpoint after down"
[ "$(jq -r '.endpoints[0].name' "$USER_MUT")" = "openrouter-fallback" ] || fail "foreign endpoint lost on down"

# 10. ephemeral key mode rotates key per deploy
run_cli config set api_key_mode=ephemeral >/dev/null
k1=$(run_cli up --recipe qwen4-fp8 --dry-run --json | jq -r '.api_key')
k2=$(run_cli up --recipe qwen4-fp8 --dry-run --json | jq -r '.api_key')
[ "$k1" != "$k2" ] || fail "ephemeral mode must generate distinct keys"

# 10b. AUTO GPU failover: G4 returns 503 Service Unavailable -> fails over to H100 and records G4 in gpu_busy
run_cli config set default_gpu=AUTO >/dev/null
[ "$(run_cli config get default_gpu)" = "AUTO" ] || fail "config set default_gpu=AUTO failed"
run_cli config set default_gpu=G4 >/dev/null

run_cli preset save q4auto --recipe qwen4-fp8 --gpu auto >/dev/null
[ "$(run_cli preset ls --json | jq -r '.presets.q4auto.gpu')" = "AUTO" ] || fail "preset save --gpu auto failed"

auto_json=$(STUB_BUSY_GPUS="G4" run_cli up --recipe qwen4-fp8 --gpu auto --port 18092 --no-wait --json)
[ "$(jq -r '.gpu' <<<"$auto_json")" = "H100" ] || fail "AUTO failover expected H100, got: $auto_json"
[ "$(jq -r '.session' <<<"$auto_json")" = "qwen4-fp8-h100" ] || fail "AUTO failover expected session qwen4-fp8-h100, got: $auto_json"
[ "$(jq -r '.gpu' "$STATE/active.json")" = "H100" ] || fail "active.json should record winning GPU H100"
[ "$(jq -r '.endpoints[0].name' "$USER_MUT")" = "colab-qwen4-fp8-h100" ] || fail "mutualist should use winning session colab-qwen4-fp8-h100"
[ "$(tail -n 1 "$STATE/history.jsonl" | jq -r '.gpu')" = "H100" ] || fail "history.jsonl should record winning GPU H100"

busy_perm=$(stat -c '%a' "$STATE/gpu-busy.json")
[ "$busy_perm" = "600" ] || fail "gpu-busy.json permissions should be 600, got $busy_perm"

snap_json=$(run_cli snapshot --json)
[ "$(jq -r '.gpu_busy.G4.reason' <<<"$snap_json")" = "503" ] || fail "snapshot --json missing G4 in gpu_busy: $snap_json"
prog_json=$(run_cli progress --json)
[ "$(jq -r '.gpu_busy.G4.reason' <<<"$prog_json")" = "503" ] || fail "progress --json missing G4 in gpu_busy: $prog_json"
recs_busy=$(run_cli recipes --json)
[ "$(jq -r '.gpu_busy.G4.reason' <<<"$recs_busy")" = "503" ] || fail "recipes --json missing G4 in gpu_busy: $recs_busy"

rep_auto=$(run_cli replay last --gpu auto --dry-run --json)
[ "$(jq -r '.gpu' <<<"$rep_auto")" = "AUTO" ] || fail "replay --gpu auto dry-run failed: $rep_auto"

# Deploying G4 successfully clears G4 from gpu_busy
run_cli up --recipe qwen4-fp8 --gpu G4 --port 18093 --no-wait --json >/dev/null
snap_after=$(run_cli snapshot --json)
[ "$(jq -r '.gpu_busy | has("G4")' <<<"$snap_after")" = "false" ] || fail "G4 should be cleared from gpu_busy after success: $snap_after"
run_cli down --all --json >/dev/null

# 10c. Immediate SSH tunnel failure surfaces tunnel log error cleanly
cat > "$STUB/ssh-fail" <<'EOF'
#!/usr/bin/env bash
echo "Permission denied (publickey)." >&2
exit 255
EOF
chmod +x "$STUB/ssh-fail"
if fail_out=$(COLAB_GPU_CONFIG_DIR="$CFG" COLAB_GPU_STATE_DIR="$STATE" COLAB_GPU_COLAB_BIN="$STUB/colab" COLAB_GPU_SSH_BIN="$STUB/ssh-fail" STUB_LOG="$tmp/stub.log" "$cli" up --recipe qwen4-fp8 --gpu G4 --port 18094 --no-wait --json 2>&1); then
    fail "expected up to fail when SSH tunnel dies immediately, got: $fail_out"
fi
grep -q "Permission denied (publickey)" <<<"$fail_out" || fail "expected tunnel log error to be surfaced, got: $fail_out"

# 10d. cancel --json when no deploy is active, and when a real in-flight deploy is running
cancel_empty=$(run_cli cancel --json)
[ "$(jq -r '.cancelled' <<<"$cancel_empty")" = "false" ] || fail "cancel when idle should return cancelled=false: $cancel_empty"

STUB_SLOW_NEW=1 run_cli up --recipe qwen4-fp8 --gpu G4 --port 18095 --no-wait --json > "$tmp/slow-up.out" 2>&1 &
SLOW_PID=$!
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
    if [ -f "$STATE/progress.json" ]; then break; fi
    sleep 0.1
done
[ -f "$STATE/progress.json" ] || fail "progress.json was not written during slow deploy"
prog_pid=$(jq -r '.pid' "$STATE/progress.json")
[ -n "$prog_pid" ] && [ "$prog_pid" != "null" ] && [ "$prog_pid" -gt 0 ] || fail "progress.json missing active pid: $(cat "$STATE/progress.json")"
[ "$(jq -r '.session' "$STATE/progress.json")" = "qwen4-fp8-g4" ] || fail "progress.json missing session: $(cat "$STATE/progress.json")"

cancel_active=$(run_cli cancel --json)
[ "$(jq -r '.cancelled' <<<"$cancel_active")" = "true" ] || fail "cancel when active should return cancelled=true: $cancel_active"
[ "$(jq -r '.killed' <<<"$cancel_active")" = "true" ] || fail "cancel should report killed=true: $cancel_active"
[ "$(jq -r '.session' <<<"$cancel_active")" = "qwen4-fp8-g4" ] || fail "cancel should report session: $cancel_active"
[ "$(jq -r '.session_stopped' <<<"$cancel_active")" = "false" ] || fail "cancel before colab new succeeds must NOT stop unrelated session: $cancel_active"
[ ! -e "$STATE/progress.json" ] || fail "progress.json should be cleared after cancel"
wait "$SLOW_PID" 2>/dev/null || true
if kill -0 "$prog_pid" 2>/dev/null; then
    fail "deploy process $prog_pid is still alive after cancel"
fi

# Cancel AFTER colab new succeeds (provisioned=true during slow ssh bootstrap) DOES stop session
STUB_SLOW_SSH=1 run_cli up --recipe qwen4-fp8 --gpu G4 --port 18095 --no-wait --json > "$tmp/slow-ssh.out" 2>&1 &
SLOW_SSH_PID=$!
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    if [ -f "$STATE/progress.json" ] && grep -q '"provisioned": true' "$STATE/progress.json"; then break; fi
    sleep 0.1
done
[ -f "$STATE/progress.json" ] && grep -q '"provisioned": true' "$STATE/progress.json" || fail "progress.json should set provisioned=true after colab new: $(cat "$STATE/progress.json" 2>/dev/null || true)"
cancel_prov=$(run_cli cancel --json)
[ "$(jq -r '.cancelled' <<<"$cancel_prov")" = "true" ] || fail "cancel after provisioned should return cancelled=true: $cancel_prov"
[ "$(jq -r '.session_stopped' <<<"$cancel_prov")" = "true" ] || fail "cancel after provisioned should stop session via colab stop: $cancel_prov"
wait "$SLOW_SSH_PID" 2>/dev/null || true

# 10e. run_cmd timeout kills the ENTIRE process group (no orphaned child processes)
PYTHONDONTWRITEBYTECODE=1 python3 - "$cli" "$tmp/orphan.pid" <<'PY'
import importlib.machinery, importlib.util, os, pathlib, sys, time

cli_path, pid_file = sys.argv[1], pathlib.Path(sys.argv[2])
loader = importlib.machinery.SourceFileLoader("colab_gpu_mod", cli_path)
spec = importlib.util.spec_from_loader("colab_gpu_mod", loader)
mod = importlib.util.module_from_spec(spec)
loader.exec_module(mod)

cmd = ["bash", "-c", f"sleep 30 & echo $! > {pid_file}; wait"]
res = mod.run_cmd(cmd, check=False, timeout=0.6)
assert res.returncode == 124, f"expected returncode 124, got {res.returncode}"
child_pid = int(pid_file.read_text().strip())
time.sleep(0.1)
assert not mod.pid_alive(child_pid), f"orphaned child pid {child_pid} survived run_cmd timeout"
PY

# 10f. config validation + masking for notify_webhook, wait_interval_s, wait_max_min + `wait` alias dry-run
for bad_wh in "ftp://bad.example.com" "https://" "http://169.254.169.254/latest" "https://example.com/a b"; do
    if run_cli config set "notify_webhook=$bad_wh" >/dev/null 2>&1; then
        fail "config set notify_webhook should reject invalid/blocked URL: $bad_wh"
    fi
done

SECRET_WH="https://discord.com/api/webhooks/123456789/SuperSecretWebhookToken9999"
set_wh_out=$(run_cli config set "notify_webhook=$SECRET_WH")
if grep -q "SuperSecretWebhookToken" <<<"$set_wh_out"; then
    fail "config set notify_webhook leaked raw secret token: $set_wh_out"
fi
list_wh_out=$(run_cli config list)
if grep -q "SuperSecretWebhookToken" <<<"$list_wh_out"; then
    fail "config list leaked raw webhook token: $list_wh_out"
fi
list_wh_json=$(run_cli config list --json)
if grep -q "SuperSecretWebhookToken" <<<"$list_wh_json"; then
    fail "config list --json leaked raw webhook token: $list_wh_json"
fi
[ "$(jq -r '.notify_webhook' <<<"$list_wh_json")" = "https://discord.com/...9999" ] || fail "expected masked webhook https://discord.com/...9999, got: $(jq -r '.notify_webhook' <<<"$list_wh_json")"
if grep -q "SuperSecretWebhookToken" <<<"$(run_cli config get notify_webhook)"; then
    fail "config get notify_webhook leaked raw webhook token"
fi
[ "$(run_cli config get notify_webhook --reveal)" = "$SECRET_WH" ] || fail "config get notify_webhook --reveal should return full URL"
snap_wh=$(run_cli snapshot --json)
if grep -q "SuperSecretWebhookToken" <<<"$snap_wh"; then
    fail "snapshot --json leaked raw webhook token"
fi
run_cli config set "notify_webhook=" >/dev/null
[ "$(run_cli config list --json | jq -r '.notify_webhook')" = "" ] || fail "empty notify_webhook should remain empty string"

run_cli config set wait_interval_s=5 >/dev/null
[ "$(run_cli config get wait_interval_s)" = "10" ] || fail "wait_interval_s should clamp min to 10"
run_cli config set wait_interval_s=9999 >/dev/null
[ "$(run_cli config get wait_interval_s)" = "600" ] || fail "wait_interval_s should clamp max to 600"
run_cli config set wait_interval_s=60 >/dev/null
run_cli config set wait_max_min=999 >/dev/null
[ "$(run_cli config get wait_max_min)" = "240" ] || fail "wait_max_min should clamp max to 240"
run_cli config set wait_max_min=30 >/dev/null

wait_dry=$(run_cli wait --recipe qwen4-fp8 --gpu G4 --dry-run --json)
[ "$(jq -r '.wait_gpu' <<<"$wait_dry")" = "true" ] || fail "wait alias should set wait_gpu=true: $wait_dry"

# notify-test --json works cleanly when webhook is unset
nt_unset=$(run_cli notify-test --json)
[ "$(jq -r '.ok' <<<"$nt_unset")" = "true" ] || fail "notify-test --json failed: $nt_unset"
[ "$(jq -r '.webhook_configured' <<<"$nt_unset")" = "false" ] || fail "notify-test should report webhook_configured=false: $nt_unset"

# 10g. --wait-gpu retries 503 twice, succeeds on 3rd attempt, fires local HTTP webhook with NO api_key/hf_token
HOOK_OUT="$tmp/webhook.json"
HOOK_PORT_FILE="$tmp/webhook.port"
PYTHONDONTWRITEBYTECODE=1 python3 - "$HOOK_OUT" "$HOOK_PORT_FILE" <<'PY' &
import http.server, json, pathlib, sys
out_path, port_path = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        n = int(self.headers.get("Content-Length") or "0")
        body = self.rfile.read(n).decode("utf-8", errors="replace")
        out_path.write_text(body, encoding="utf-8")
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"ok")
srv = http.server.HTTPServer(("127.0.0.1", 0), H)
port_path.write_text(str(srv.server_address[1]), encoding="utf-8")
srv.handle_request()
srv.server_close()
PY
HOOK_PID=$!
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
    if [ -s "$HOOK_PORT_FILE" ]; then break; fi
    sleep 0.1
done
HOOK_PORT=$(cat "$HOOK_PORT_FILE")
[ -n "$HOOK_PORT" ] || fail "local webhook stub did not start"

SECRET_HF="hf_supersecret_do_not_leak_999"
run_cli config set "hf_token=$SECRET_HF" >/dev/null
run_cli config set "notify_webhook=http://127.0.0.1:$HOOK_PORT/hook" >/dev/null

FAIL_CNT="$tmp/fail-count.txt"
wait_up_json=$(STUB_FAIL_COUNT_FILE="$FAIL_CNT" STUB_FAIL_LIMIT=2 run_cli up --recipe qwen4-fp8 --gpu G4 --port 18096 --wait-gpu --wait-interval 1 --wait-max-min 1 --no-wait --json)
wait "$HOOK_PID" 2>/dev/null || true

[ "$(cat "$FAIL_CNT")" = "3" ] || fail "expected 3 colab new attempts, got $(cat "$FAIL_CNT")"
[ "$(jq -r '.gpu' <<<"$wait_up_json")" = "G4" ] || fail "wait-gpu should succeed with G4: $wait_up_json"
[ "$(jq -r '.waited_rounds' <<<"$wait_up_json")" = "3" ] || fail "expected waited_rounds=3: $wait_up_json"
wait_api_key=$(jq -r '.api_key' <<<"$wait_up_json")
[ -s "$HOOK_OUT" ] || fail "webhook payload was not received"
jq -e '.session == "qwen4-fp8-g4" and .gpu == "G4"' "$HOOK_OUT" >/dev/null || fail "webhook payload missing expected metadata: $(cat "$HOOK_OUT")"
if grep -q "$wait_api_key" "$HOOK_OUT"; then
    fail "api_key leaked into webhook payload!"
fi
if grep -q "$SECRET_HF" "$HOOK_OUT"; then
    fail "hf_token leaked into webhook payload!"
fi
run_cli down --all --json >/dev/null
run_cli config set "notify_webhook=" >/dev/null
run_cli config set "hf_token=" >/dev/null

# 10h. non-capacity error (HTTP 400) does NOT retry even with --wait-gpu
t400_start=$(date +%s)
if bad_out=$(STUB_HTTP_400=1 run_cli up --recipe qwen4-fp8 --gpu G4 --port 18097 --wait-gpu --wait-interval 10 --wait-max-min 1 --no-wait --json 2>&1); then
    fail "expected HTTP 400 to fail immediately under --wait-gpu: $bad_out"
fi
t400_end=$(date +%s)
[ $((t400_end - t400_start)) -lt 5 ] || fail "HTTP 400 should fail immediately without sleeping"

# 10i. --wait-gpu cancellation mid-wait via `colab-gpu cancel --json` exits cleanly within ~2s and clears progress.json
WAIT_CANCEL_OUT="$tmp/wait-cancel.out"
STUB_BUSY_GPUS="G4" run_cli up --recipe qwen4-fp8 --gpu G4 --port 18098 --wait-gpu --wait-interval 10 --wait-max-min 2 --no-wait --json > "$WAIT_CANCEL_OUT" 2>&1 &
WAIT_PID=$!
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    if [ -f "$STATE/progress.json" ] && grep -q '"round"' "$STATE/progress.json" && grep -q '"next_retry_at"' "$STATE/progress.json"; then
        break
    fi
    sleep 0.1
done
[ -f "$STATE/progress.json" ] || fail "progress.json missing during wait-gpu sleep"
jq -e '.round == 1 and (.next_retry_at | length > 0) and (.stage | contains("retrying in"))' "$STATE/progress.json" >/dev/null || fail "progress.json missing wait metadata: $(cat "$STATE/progress.json")"

t_cancel_start=$(date +%s)
cancel_wait=$(run_cli cancel --json)
wait "$WAIT_PID" 2>/dev/null || true
t_cancel_end=$(date +%s)
[ "$(jq -r '.cancelled' <<<"$cancel_wait")" = "true" ] || fail "cancel mid-wait should return cancelled=true: $cancel_wait"
[ ! -e "$STATE/progress.json" ] || fail "progress.json should be cleared after cancel mid-wait"
[ $((t_cancel_end - t_cancel_start)) -le 3 ] || fail "cancel mid-wait took too long ($((t_cancel_end - t_cancel_start))s)"

# 10j. Python unit checks: ntfy.sh formatting, redirect blocking, stale progress.json auto-prune, and wait_max_min timeout exhaustion
PYTHONDONTWRITEBYTECODE=1 \
COLAB_GPU_CONFIG_DIR="$CFG" \
COLAB_GPU_STATE_DIR="$STATE" \
COLAB_GPU_COLAB_BIN="$STUB/colab" \
COLAB_GPU_SSH_BIN="$STUB/ssh" \
STUB_LOG="$tmp/stub.log" \
STUB_BUSY_GPUS="G4" \
python3 - "$cli" <<'PY'
import importlib.machinery, importlib.util, json, os, pathlib, subprocess, sys, urllib.request

cli_path = sys.argv[1]
loader = importlib.machinery.SourceFileLoader("colab_gpu_mod2", cli_path)
spec = importlib.util.spec_from_loader("colab_gpu_mod2", loader)
mod = importlib.util.module_from_spec(spec)
loader.exec_module(mod)

# (a) ntfy.sh request formatting (plain text + Title + Tags, no network call)
captured = {}
class DummyResp:
    status = 200
    def __enter__(self): return self
    def __exit__(self, *a): pass
class DummyOpener:
    def open(self, req, timeout=5):
        captured["url"] = req.full_url
        captured["headers"] = {k.lower(): v for k, v in req.header_items()}
        captured["body"] = req.data.decode("utf-8")
        return DummyResp()

orig_build = urllib.request.build_opener
urllib.request.build_opener = lambda *a, **kw: DummyOpener()
try:
    res = mod.send_notification("GPU Ready", "Session qwen4 on G4", {"notify_webhook": "https://ntfy.sh/my-secret-topic"})
    assert res["webhook"] is True, res
    assert captured["headers"].get("title") == "GPU Ready", captured
    assert captured["headers"].get("tags") == "rocket", captured
    assert "text/plain" in captured["headers"].get("content-type", ""), captured
    assert captured["body"] == "Session qwen4 on G4", captured
finally:
    urllib.request.build_opener = orig_build

# (b) classify_capacity_error: rc=124 takes precedence, word-boundary 400 check
assert mod.classify_capacity_error(124, "port 4000 timed out") == "timeout"
assert mod.classify_capacity_error(1, "HTTP 400 Bad Request") is None
assert mod.classify_capacity_error(1, "port 4000 returned 503") == "503"

# (c) stale progress.json auto-prune (dead PID and non-colab-gpu PID)
mod.atomic_write_json(mod.progress_path(), {"active": True, "pid": 9999999, "step": 1, "total": 4, "stage": "stale"}, mode=0o600)
assert mod.read_progress() is None, "dead PID progress.json should be auto-pruned"
assert not mod.progress_path().exists(), "stale progress.json file should be unlinked"

sleeper = subprocess.Popen(["sleep", "5"])
try:
    mod.atomic_write_json(mod.progress_path(), {"active": True, "pid": sleeper.pid, "step": 1, "total": 4, "stage": "wrong-proc"}, mode=0o600)
    assert mod.read_progress() is None, "non-colab-gpu PID progress.json should be auto-pruned"
    assert not mod.progress_path().exists()
finally:
    sleeper.terminate()
    sleeper.wait()

# (d) wait_max_min timeout exhaustion raises cleanly, clears progress.json, and writes last-deploy error
orig_mono = mod.time.monotonic
clock = {"t": 1000.0}
def fake_mono():
    clock["t"] += 40.0
    return clock["t"]
mod.time.monotonic = fake_mono
try:
    try:
        mod.deploy_up(recipe_name="qwen4-fp8", gpu="G4", local_port=18099, wait_ready=False, wait_gpu=True, wait_interval_s=0.1, wait_max_min=1)
        raise AssertionError("expected wait_max_min timeout error")
    except RuntimeError as e:
        assert "Timed out waiting for a free GPU" in str(e), str(e)
    assert not mod.progress_path().exists(), "progress.json must be cleared on wait timeout"
    ld = mod.read_last_deploy()
    assert ld and ld.get("status") == "error" and "Timed out" in ld.get("error", ""), ld
finally:
    mod.time.monotonic = orig_mono
PY

# 10k. run_remote_shell 3-path routing (Path 1 ControlMaster mux, Path 2 colab exec when tunnel alive, Path 3 colab ssh when no tunnel)
PYTHONDONTWRITEBYTECODE=1 \
COLAB_GPU_CONFIG_DIR="$CFG" \
COLAB_GPU_STATE_DIR="$STATE" \
COLAB_GPU_COLAB_BIN="$STUB/colab" \
COLAB_GPU_SSH_BIN="$STUB/ssh" \
STUB_LOG="$tmp/mux-stub.log" \
STUB_EXEC_STDIN_FILE="$tmp/exec-stdin.py" \
python3 - "$cli" "$tmp/mux-stub.log" "$tmp/exec-stdin.py" <<'PY'
import importlib.machinery, importlib.util, os, pathlib, subprocess, sys

cli_path, log_path, exec_stdin_path = sys.argv[1], pathlib.Path(sys.argv[2]), pathlib.Path(sys.argv[3])
loader = importlib.machinery.SourceFileLoader("colab_gpu_mod3", cli_path)
spec = importlib.util.spec_from_loader("colab_gpu_mod3", loader)
mod = importlib.util.module_from_spec(spec)
loader.exec_module(mod)

sess = "mux-test-session"
# Verify ControlPath stays <= 86 bytes (OpenSSH 103 - 17-byte temp suffix) even with a 70-char TMPDIR
orig_tmpdir = os.environ.get("TMPDIR")
os.environ["TMPDIR"] = "/var/folders/ab/cdefghijklmnopqrstuvwxyz012345678901234567890123456/T"
try:
    import tempfile
    tempfile.tempdir = None
    sock_long_tmp = mod.ssh_control_socket(sess)
    assert len(str(sock_long_tmp)) <= 86, f"control socket path > 86 bytes with long TMPDIR: {len(str(sock_long_tmp))} ({sock_long_tmp})"
finally:
    if orig_tmpdir is None:
        os.environ.pop("TMPDIR", None)
    else:
        os.environ["TMPDIR"] = orig_tmpdir
    tempfile.tempdir = None

sock = mod.ssh_control_socket(sess)
assert len(str(sock)) <= 86, f"control socket path > 86 bytes: {len(str(sock))} ({sock})"

# Verify _has_vllm_ready scans package directories (find_spec/submodule_search_locations) BEFORE __import__
plan_q4 = mod.deploy_up(recipe_name="qwen4-fp8", gpu="G4", dry_run=True)
rs_q4 = plan_q4["remote_script"]
idx_scan = rs_q4.index("submodule_search_locations")
idx_imp = rs_q4.index('__import__(mod, fromlist=["ToolParserManager"])')
assert idx_scan < idx_imp, "fast directory scan must run BEFORE __import__ fallback in _has_vllm_ready"

# Path 1: control socket exists -> ssh -T -S <sock> -o ControlMaster=no -o ProxyCommand=/bin/false
mod.ensure_private_dir(sock.parent)
sock.write_text("", encoding="utf-8")
log_path.write_text("", encoding="utf-8")
os.environ["STUB_SSH_MUX_STDOUT"] = "PATH1_GPU_OK"
try:
    r1 = mod.run_remote_shell(os.environ["COLAB_GPU_COLAB_BIN"], sess, "nvidia-smi", timeout=5.0)
    assert r1.returncode == 0 and "PATH1_GPU_OK" in r1.stdout, (r1.returncode, r1.stdout, r1.stderr)
    log_txt = log_path.read_text(encoding="utf-8")
    assert f"-S {sock}" in log_txt, log_txt
    assert "-o ControlMaster=no" in log_txt, log_txt
    assert "-o ProxyCommand=/bin/false" in log_txt, log_txt
    assert "exec -s" not in log_txt and "ssh -s" not in log_txt, log_txt
finally:
    mod.cleanup_ssh_control_socket(sess)
    assert not sock.exists(), "cleanup_ssh_control_socket must remove socket"

# Path 2: tunnel alive, no control socket -> colab exec via stdin (NEVER colab ssh), with sentinel extraction stripping [colab] banners + non-zero exit propagation
sleeper = subprocess.Popen(["sleep", "20"])
log_path.write_text("", encoding="utf-8")
os.environ["STUB_EXEC_STDOUT"] = "PATH2_EXEC_OK"
try:
    r2 = mod.run_remote_shell(
        os.environ["COLAB_GPU_COLAB_BIN"],
        sess,
        "echo hello 'world'",
        timeout=10.0,
        tunnel_pid=sleeper.pid,
    )
    assert r2.returncode == 0 and "PATH2_EXEC_OK" in r2.stdout, (r2.returncode, r2.stdout, r2.stderr)
    log_txt = log_path.read_text(encoding="utf-8")
    assert f"exec -s {sess} --timeout 8" in log_txt, log_txt
    assert f"ssh -s {sess}" not in log_txt, f"Path 2 must never call colab ssh: {log_txt}"
    py_stdin = exec_stdin_path.read_text(encoding="utf-8")
    compile(py_stdin, "colab_exec_stdin", "exec")
    assert "subprocess.run" in py_stdin and "echo hello 'world'" in py_stdin, py_stdin
    assert "__CG_OUT_START_" in py_stdin and "__CG_OUT_END_" in py_stdin, py_stdin

    # Real Python execution under [colab] banner pollution: sentinel extraction returns ONLY clean payload and propagates non-zero rc
    os.environ["STUB_EXEC_RUN_PY"] = "1"
    r2_real = mod.run_remote_shell(
        os.environ["COLAB_GPU_COLAB_BIN"],
        sess,
        "printf 'CLEAN_LINE_1\\nCLEAN_LINE_2\\n'",
        timeout=10.0,
        tunnel_pid=sleeper.pid,
    )
    assert r2_real.returncode == 0, (r2_real.returncode, r2_real.stdout, r2_real.stderr)
    assert r2_real.stdout == "CLEAN_LINE_1\nCLEAN_LINE_2\n", repr(r2_real.stdout)

    r2_err = mod.run_remote_shell(
        os.environ["COLAB_GPU_COLAB_BIN"],
        sess,
        "echo PARTIAL_OUT; exit 7",
        timeout=10.0,
        tunnel_pid=sleeper.pid,
    )
    assert r2_err.returncode == 7, (r2_err.returncode, r2_err.stdout, r2_err.stderr)
    assert r2_err.stdout == "PARTIAL_OUT\n", repr(r2_err.stdout)
finally:
    os.environ.pop("STUB_EXEC_RUN_PY", None)
    sleeper.terminate()
    sleeper.wait()

# Verify pre-tunnel deploy_up failure (HTTP 400) does NOT unlink an existing live session's control socket
live_sock = mod.ssh_control_socket("preexisting-live")
mod.ensure_private_dir(live_sock.parent)
live_sock.write_text("alive", encoding="utf-8")
os.environ["STUB_HTTP_400"] = "1"
try:
    try:
        mod.deploy_up(recipe_name="qwen4-fp8", gpu="G4", session_name="preexisting-live", local_port=18105, wait_ready=False)
        raise AssertionError("expected pre-tunnel HTTP 400 failure")
    except RuntimeError as e:
        assert "colab new" in str(e), str(e)
    assert live_sock.exists(), "pre-tunnel failure must NOT unlink an existing session's control socket!"
finally:
    os.environ.pop("STUB_HTTP_400", None)
    mod.cleanup_ssh_control_socket("preexisting-live")

# Path 3: no tunnel alive, no control socket -> colab ssh fallback
log_path.write_text("", encoding="utf-8")
os.environ["STUB_SSH_STDOUT"] = "PATH3_SSH_OK"
r3 = mod.run_remote_shell(os.environ["COLAB_GPU_COLAB_BIN"], sess, "uptime", timeout=10.0)
assert r3.returncode == 0 and "PATH3_SSH_OK" in r3.stdout, (r3.returncode, r3.stdout, r3.stderr)
log_txt = log_path.read_text(encoding="utf-8")
assert f"ssh -s {sess} -- uptime" in log_txt, log_txt
assert f"exec -s {sess}" not in log_txt, log_txt
PY

# 10l. deploy_up fail-fast when remote process exits (__ALIVE__=0): surfaces remote log tail, saves remote log, stops tunnel & Colab VM
FF_LOG="$tmp/failfast-stub.log"
FF_OUT="$tmp/failfast-exec.out"
FF_TUN_PID="$tmp/failfast-tunnel.pid"
cat > "$STUB/ssh-ff" <<'EOF'
#!/usr/bin/env bash
printf 'SSH %s\n' "$*" >> "$STUB_LOG"
echo "$$" > "$STUB_FF_TUN_PID"
sleep 60
EOF
chmod +x "$STUB/ssh-ff"
cat > "$FF_OUT" <<'EOF'
__ALIVE__=0
[stage] Starting vllm for Qwen/Qwen4-35B-A3B-FP8 on port 8000...
KeyError: 'invalid tool call parser: qwen4'
EOF
t_ff_start=$(date +%s)
if ff_err=$(
    COLAB_GPU_CONFIG_DIR="$CFG" \
    COLAB_GPU_STATE_DIR="$STATE" \
    COLAB_GPU_COLAB_BIN="$STUB/colab" \
    COLAB_GPU_SSH_BIN="$STUB/ssh-ff" \
    STUB_LOG="$FF_LOG" \
    STUB_FF_TUN_PID="$FF_TUN_PID" \
    STUB_EXEC_STDOUT_FILE="$FF_OUT" \
    "$cli" up --recipe qwen4-fp8 --gpu G4 --session ff-crash --port 18099 --timeout 60 --json 2>&1
); then
    fail "expected fail-fast deploy_up to fail on __ALIVE__=0, got: $ff_err"
fi
t_ff_end=$(date +%s)
[ $((t_ff_end - t_ff_start)) -lt 10 ] || fail "fail-fast deploy_up took too long ($((t_ff_end - t_ff_start))s)"
grep -q "exited before becoming ready" <<<"$ff_err" || fail "missing exited-before-ready message: $ff_err"
grep -q "invalid tool call parser: qwen4" <<<"$ff_err" || fail "missing remote crash line in error: $ff_err"
[ -f "$STATE/logs/ff-crash-remote.log" ] || fail "expected remote crash log to be saved locally"
grep -q "invalid tool call parser: qwen4" "$STATE/logs/ff-crash-remote.log" || fail "saved remote log missing crash line"
grep -q "stop -s ff-crash" "$FF_LOG" || fail "fail-fast crash must stop Colab VM via colab stop: $(cat "$FF_LOG")"
jq -e '.status == "error" and (.error | contains("invalid tool call parser: qwen4"))' "$STATE/last-deploy.json" >/dev/null || fail "last-deploy.json missing crash details: $(cat "$STATE/last-deploy.json")"
if [ -s "$FF_TUN_PID" ]; then
    ff_tpid=$(cat "$FF_TUN_PID")
    if kill -0 "$ff_tpid" 2>/dev/null; then
        fail "fail-fast crash left tunnel pid $ff_tpid alive!"
    fi
fi

# 11. offline web panel: SSH hint, GET /api/state (masked webhook), CSRF rejection, and detached POST /api/up + POST /api/cancel
run_cli config set "notify_webhook=https://discord.com/api/webhooks/111/WebSecretToken7777" >/dev/null
WEB_OUT="$tmp/web.out"
SSH_CONNECTION="1.2.3.4 1234 5.6.7.8 22" \
COLAB_GPU_CONFIG_DIR="$CFG" \
COLAB_GPU_STATE_DIR="$STATE" \
COLAB_GPU_COLAB_BIN="$STUB/colab" \
COLAB_GPU_SSH_BIN="$STUB/ssh" \
STUB_LOG="$tmp/stub.log" \
STUB_BUSY_GPUS="G4" \
"$web" --no-open --tab active > "$WEB_OUT" 2>&1 &
WEB_PID=$!
trap 'kill "$WEB_PID" 2>/dev/null || true; rm -rf "$tmp"' EXIT

for _ in 1 2 3 4 5 6 7 8 9 10; do
    if grep -q "http://127.0.0.1:" "$WEB_OUT" 2>/dev/null; then break; fi
    sleep 0.2
done
grep -q "^ssh -L " "$WEB_OUT" || fail "web panel did not print ssh -L hint under SSH_CONNECTION"
WEB_URL=$(grep "^http://127.0.0.1:" "$WEB_OUT" | head -1)
WEB_BASE="${WEB_URL%#*}"
WEB_BASE="${WEB_BASE%/}"

state_resp=$(curl -fsS "$WEB_BASE/api/state")
[ "$(jq -r '.recipes[0].name' <<<"$state_resp")" = "qwen4-fp8" ] || fail "web /api/state missing recipes"
jq -e 'has("gpu_busy") and has("last_deploy")' <<<"$state_resp" >/dev/null || fail "web /api/state missing gpu_busy or last_deploy"
if grep -q "WebSecretToken" <<<"$state_resp"; then
    fail "web /api/state leaked raw notify_webhook secret!"
fi
[ "$(jq -r '.config.notify_webhook' <<<"$state_resp")" = "https://discord.com/...7777" ] || fail "web /api/state expected masked webhook: $(jq -r '.config.notify_webhook' <<<"$state_resp")"
run_cli config set "notify_webhook=" >/dev/null

html_resp=$(curl -fsS "$WEB_BASE/")
grep -q "AUTO — first free (recommended order)" <<<"$html_resp" || fail "web HTML missing AUTO option"
grep -q "d-waitgpu" <<<"$html_resp" || fail "web HTML missing Wait until GPU free checkbox"
grep -q "c-webhook" <<<"$html_resp" || fail "web HTML missing Notification Webhook URL field"
grep -q "c-clear-webhook" <<<"$html_resp" || fail "web HTML missing Clear webhook checkbox"
grep -q "c-wait-interval" <<<"$html_resp" || fail "web HTML missing Wait interval field"
grep -q "c-wait-max" <<<"$html_resp" || fail "web HTML missing Max wait field"
grep -q "btn-cancel-deploy" <<<"$html_resp" || fail "web HTML missing Cancel Deploy button"

# POST without CSRF token must return 403
http_code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{}' "$WEB_BASE/api/rotate-key")
[ "$http_code" = "403" ] || fail "web POST without CSRF returned $http_code, expected 403"

# Detached POST /api/up with wait_gpu=true returns immediately (202) with worker pid != WEB_PID, and POST /api/cancel stops worker without killing web server
WEB_CSRF=$(sed -n 's/^const CSRF = "\([^"]*\)";$/\1/p' <<<"$html_resp" | head -1)
[ -n "$WEB_CSRF" ] || fail "could not extract CSRF token from web HTML"
up_web_out="$tmp/web-up.json"
up_web_code=$(curl -s -o "$up_web_out" -w '%{http_code}' -X POST \
    -H 'Content-Type: application/json' \
    -H "X-CSRF-Token: $WEB_CSRF" \
    -d '{"recipe":"qwen4-fp8","gpu":"G4","local_port":18100,"wait_gpu":true,"wait_interval":10,"wait_max_min":1,"no_wait":true}' \
    "$WEB_BASE/api/up")
[ "$up_web_code" = "202" ] || fail "web POST /api/up expected 202, got $up_web_code: $(cat "$up_web_out")"
[ "$(jq -r '.detached' "$up_web_out")" = "true" ] || fail "web POST /api/up expected detached=true: $(cat "$up_web_out")"
worker_pid=$(jq -r '.pid' "$up_web_out")
[ -n "$worker_pid" ] && [ "$worker_pid" != "$WEB_PID" ] || fail "detached worker pid ($worker_pid) must differ from WEB_PID ($WEB_PID)"

# Wait briefly for progress.json to be visible, then POST /api/cancel
for _ in 1 2 3 4 5 6 7 8 9 10; do
    if [ -f "$STATE/progress.json" ]; then break; fi
    sleep 0.1
done
cancel_web_resp=$(curl -fsS -X POST -H 'Content-Type: application/json' -H "X-CSRF-Token: $WEB_CSRF" -d '{}' "$WEB_BASE/api/cancel")
[ "$(jq -r '.cancelled' <<<"$cancel_web_resp")" = "true" ] || fail "web POST /api/cancel failed: $cancel_web_resp"
sleep 0.2
kill -0 "$WEB_PID" 2>/dev/null || fail "web server died after POST /api/cancel!"
if kill -0 "$worker_pid" 2>/dev/null; then
    fail "detached worker pid $worker_pid survived POST /api/cancel!"
fi
# Verify web server still serves /api/state cleanly after cancel
curl -fsS "$WEB_BASE/api/state" >/dev/null || fail "web server failed to serve /api/state after cancel"

kill "$WEB_PID" 2>/dev/null || true
wait "$WEB_PID" 2>/dev/null || true

echo "colab-gpu tests: PASS"
