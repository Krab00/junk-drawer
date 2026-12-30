#!/usr/bin/env bash
# End-to-end tests for plugins/colab-gpu: CLI lifecycle, Qwen4 recipes, history/replay,
# presets, optional relay model sync, budget guardrails (CU/time auto-stop),
# config security (chmod 600), and offline web panel.
# Never touches real $HOME or network.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cli="$root/plugins/colab-gpu/bin/colab-gpu"
web="$root/plugins/colab-gpu/bin/colab-gpu-web"
inst="$root/plugins/colab-gpu/scripts/install.sh"
tmp=$(cd "$(mktemp -d "${TMPDIR:-/tmp}/colab-gpu-test-$$.XXXXXX")" && pwd -P)

WEB_PID=""
cleanup() {
    if [ -n "${WEB_PID:-}" ]; then
        kill "$WEB_PID" 2>/dev/null || true
    fi
    if [ -d "$tmp/state/sessions" ]; then
        for sf in "$tmp/state/sessions"/*.json; do
            [ -f "$sf" ] || continue
            for pf in guard_pid tunnel_pid; do
                p=$(jq -r ".$pf // empty" "$sf" 2>/dev/null || true)
                if [ -n "$p" ] && [ "$p" != "null" ]; then
                    kill "$p" 2>/dev/null || true
                fi
            done
        done
    fi
    rm -rf "$tmp"
}
trap cleanup EXIT

fail() { echo "colab-gpu tests: $*" >&2; exit 1; }

FAKE_HOME="$tmp/home"
JD_HOME="$tmp/jd-home"
CFG="$tmp/cfg"
STATE="$tmp/state"
STUB="$tmp/stub"
COLAB_CLI_CFG="$tmp/colab-cli-cfg"
mkdir -p "$FAKE_HOME" "$STUB" "$COLAB_CLI_CFG"
export HOME="$FAKE_HOME"
export JUNK_DRAWER_HOME="$JD_HOME"
export COLAB_CLI_CONFIG_DIR="$COLAB_CLI_CFG"
export COLAB_GPU_TEST_MOCK_CLI=1
export COLAB_GPU_RECONCILE_DELAY_S=0
export COLAB_GPU_TEST_NO_BACKOFF=1
unset RELAY_CONFIG RELAY_HOME RELAY_BIN

# Stub colab CLI recording calls (supports STUB_BUSY_GPUS="G4,A100" to simulate 503 capacity errors)
cat > "$STUB/colab" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$STUB_LOG"
case "${1:-}" in
  version) echo "google-colab-cli 0.8.1" ;;
  usage)
    if [ -n "${STUB_AUTH_ERR:-}" ]; then
      echo "Please visit this URL to authorize this application: https://accounts.google.com/o/oauth2/auth" >&2
      exit 1
    fi
    if [ -n "${STUB_USAGE_STDOUT_FILE:-}" ] && [ -f "$STUB_USAGE_STDOUT_FILE" ]; then
      cat "$STUB_USAGE_STDOUT_FILE"
    elif [ -n "${STUB_USAGE_STDOUT:-}" ]; then
      printf '%s\n' "$STUB_USAGE_STDOUT"
    else
      echo "Balance: 2000.00 CU (rate: 0.00 CU/h)"
    fi
    exit "${STUB_USAGE_RC:-0}"
    ;;
  sessions)
    if [ -n "${STUB_AUTH_ERR:-}" ]; then
      echo "Enter the authorization code:" >&2
      exit 1
    fi
    if [ -n "${STUB_SESSIONS_STDOUT_FILE:-}" ] && [ -f "$STUB_SESSIONS_STDOUT_FILE" ]; then
      cat "$STUB_SESSIONS_STDOUT_FILE"
    elif [ -n "${STUB_SESSIONS_STDOUT:-}" ]; then
      printf '%s\n' "$STUB_SESSIONS_STDOUT"
    else
      echo "No active sessions"
    fi
    exit "${STUB_SESSIONS_RC:-0}"
    ;;
  new)
    printf 'NEW_ENV retries=%s req_timeout=%s args=%s\n' "${COLAB_CLI_ASSIGN_RETRIES:-}" "${COLAB_CLI_REQUEST_TIMEOUT:-}" "$*" >> "$STUB_LOG"
    if [ -n "${STUB_NEW_COUNT_FILE:-}" ]; then
      nc=0
      if [ -f "$STUB_NEW_COUNT_FILE" ]; then nc=$(cat "$STUB_NEW_COUNT_FILE"); fi
      nc=$((nc + 1))
      echo "$nc" > "$STUB_NEW_COUNT_FILE"
    fi
    if [ -n "${STUB_NEW_APPEND_LOG:-}" ] && [ -n "${COLAB_CLI_CONFIG_DIR:-}" ]; then
      mkdir -p "$COLAB_CLI_CONFIG_DIR"
      printf '%s\n' "$STUB_NEW_APPEND_LOG" >> "$COLAB_CLI_CONFIG_DIR/colab.log"
    fi
    if [ -n "${STUB_NEW_WRITE_SESSIONS_LINE:-}" ] && [ -n "${STUB_SESSIONS_STDOUT_FILE:-}" ]; then
      printf '%s\n' "$STUB_NEW_WRITE_SESSIONS_LINE" > "$STUB_SESSIONS_STDOUT_FILE"
    fi
    if [ -n "${STUB_SLOW_NEW:-}" ]; then
      sleep 30 &
      wait $!
      exit 0
    fi
    if [ -n "${STUB_NEW_ERR_TEXT:-}" ]; then
      printf '%s\n' "$STUB_NEW_ERR_TEXT" >&2
      exit "${STUB_NEW_RC:-1}"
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
  stop)
    if [ -n "${STUB_STOP_RC:-}" ] && [ "${STUB_STOP_RC}" != "0" ]; then
      echo "HTTP 500 Internal Server Error: failed to stop" >&2
      exit "${STUB_STOP_RC}"
    fi
    exit 0
    ;;
  drivemount) exit 0 ;;
  exec)
    if [ -n "${STUB_EXEC_RUN_PY:-}" ]; then
      exec_tmp_py=$(mktemp "${TMPDIR:-/tmp}/stub-exec-$$.XXXXXX")
      cat > "$exec_tmp_py"
      if grep -q "tail -n 400" "$exec_tmp_py"; then
        printf 'EXEC_CMD tail -n 400 %s\n' "$*" >> "$STUB_LOG"
      elif grep -q "tail -n 15" "$exec_tmp_py"; then
        printf 'EXEC_CMD tail -n 15 %s\n' "$*" >> "$STUB_LOG"
      fi
      echo "[colab] A new version of Colab CLI is available (0.9.0). Run: pip install -U google-colab-cli"
      python3 "$exec_tmp_py"
      rc=$?
      rm -f "$exec_tmp_py"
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
    if [ -n "${STUB_SSH_RC:-}" ] && [ "${STUB_SSH_RC}" != "0" ]; then
      printf '%s\n' "${STUB_SSH_STDERR:-remote ssh launch failed}" >&2
      exit "${STUB_SSH_RC}"
    fi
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

# 3. doctor passes against stubbed colab + ssh (missing relay config never fails doctor)
doc=$(run_cli doctor --json)
[ "$(jq -r '.ok' <<<"$doc")" = "true" ] || fail "doctor should be ok: $doc"
jq -e '.checks[] | select(.name == "relay-sync") | .ok == true and .status == "INFO"' <<<"$doc" >/dev/null || fail "doctor relay-sync check should be ok=true INFO when relay config is missing: $doc"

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

# Low-vCPU T4/L4 VMs disable hf_xet by default (with user override preserved); G4/H100/A100 keep default hf_xet
for xet_gpu in T4 L4; do
    dry_xet=$(run_cli up --recipe vllm --gpu "$xet_gpu" --dry-run --json)
    rscript_xet=$(jq -r '.remote_script' <<<"$dry_xet")
    grep -qF 'export HF_HUB_DISABLE_XET="${HF_HUB_DISABLE_XET:-1}"' <<<"$rscript_xet" || fail "$xet_gpu remote_script missing HF_HUB_DISABLE_XET default"
    bash -n <<<"$rscript_xet" || fail "$xet_gpu remote_script failed bash -n"
done
for fast_gpu in G4 H100 A100; do
    dry_fast=$(run_cli up --recipe vllm --gpu "$fast_gpu" --dry-run --json)
    rscript_fast=$(jq -r '.remote_script' <<<"$dry_fast")
    if grep -q "HF_HUB_DISABLE_XET" <<<"$rscript_fast"; then
        fail "$fast_gpu remote_script must NOT emit HF_HUB_DISABLE_XET"
    fi
done

# 5. Optional non-blocking relay integration: missing config, symlink guard, then direct config.json setup
# 5a. Missing relay config (no ~/.junk-drawer/relay/config.json): completely non-blocking, never creates file
USER_RELAY="$JD_HOME/relay/config.json"
[ ! -e "$USER_RELAY" ] || fail "expected missing relay config at start: $USER_RELAY"

rel_miss_st=$(run_cli relay status --json)
jq -e --arg p "$USER_RELAY" '.available == false and .enabled == true and .status == "missing" and .config_path == $p and (.warning | length > 0)' <<<"$rel_miss_st" >/dev/null || fail "relay status --json missing check failed: $rel_miss_st"

rel_miss_rh=$(RELAY_HOME="$tmp/missing-rh" run_cli relay status --json)
jq -e --arg p "$tmp/missing-rh/config.json" '.available == false and .status == "missing" and .config_path == $p' <<<"$rel_miss_rh" >/dev/null || fail "RELAY_HOME resolution failed: $rel_miss_rh"

rel_miss_rc=$(RELAY_CONFIG="$tmp/missing-rc/custom.json" run_cli relay status --json)
jq -e --arg p "$tmp/missing-rc/custom.json" '.available == false and .status == "missing" and .config_path == $p' <<<"$rel_miss_rc" >/dev/null || fail "RELAY_CONFIG resolution failed: $rel_miss_rc"

rel_miss_sync=$(run_cli relay sync --json)
jq -e '.synced == false and .status == "missing" and (.warning | length > 0)' <<<"$rel_miss_sync" >/dev/null || fail "relay sync --json should exit 0 with missing status: $rel_miss_sync"
[ ! -e "$USER_RELAY" ] || fail "relay sync must NOT create missing relay config.json"

up_miss_json=$(run_cli up --recipe qwen4-fp8 --gpu G4 --session miss-rel --port 18089 --no-wait --json)
jq -e '.relay_sync.status == "missing" and .relay_sync.synced == false and (.relay_sync.warning | length > 0)' <<<"$up_miss_json" >/dev/null || fail "up with missing relay config should report relay_sync.status=missing: $up_miss_json"
[ ! -e "$USER_RELAY" ] || fail "up must NOT create missing relay config.json"
run_cli down --all --json >/dev/null

# Non-JSON up prints relay missing warning to stderr and still succeeds (exit 0)
miss_stderr="$tmp/miss-up.err"
run_cli up --recipe qwen4-fp8 --gpu G4 --session miss-rel-txt --port 18090 --no-wait >/dev/null 2>"$miss_stderr"
grep -q "warning:" "$miss_stderr" || fail "non-JSON up should print missing relay warning to stderr: $(cat "$miss_stderr")"
[ ! -e "$USER_RELAY" ] || fail "non-JSON up must NOT create missing relay config.json"
run_cli down --all --json >/dev/null

# 5b. Symlink relay config: refuses to write, returns status="warning", non-blocking exit 0
SYM_TARGET="$tmp/relay-symlink-target.json"
SYM_LINK="$tmp/relay-symlink.json"
cat > "$SYM_TARGET" <<'EOF'
{
  "model": "deepseek-41-flash",
  "models": {
    "deepseek-41-flash": { "description": "Foreign model", "model": "deepseek-41-flash", "base_url": "http://127.0.0.1:9000/v1" }
  }
}
EOF
ln -s "$SYM_TARGET" "$SYM_LINK"
sym_before=$(cat "$SYM_TARGET")

sym_st=$(RELAY_CONFIG="$SYM_LINK" run_cli relay status --json)
jq -e '.available == false and .status == "warning" and (.warning | contains("symlink"))' <<<"$sym_st" >/dev/null || fail "symlink relay status failed: $sym_st"

sym_sync=$(RELAY_CONFIG="$SYM_LINK" run_cli relay sync --json)
jq -e '.synced == false and .status == "warning" and (.warning | contains("symlink"))' <<<"$sym_sync" >/dev/null || fail "symlink relay sync should be non-blocking warning: $sym_sync"

sym_doc=$(RELAY_CONFIG="$SYM_LINK" run_cli doctor --json)
jq -e '.ok == true and (.checks[] | select(.name == "relay-sync") | .ok == true and .status == "WARN")' <<<"$sym_doc" >/dev/null || fail "doctor with symlink relay should stay ok=true with WARN: $sym_doc"

sym_up=$(RELAY_CONFIG="$SYM_LINK" run_cli up --recipe qwen4-fp8 --gpu G4 --session sym-rel --port 18090 --no-wait --json)
jq -e '.relay_sync.synced == false and .relay_sync.status == "warning" and (.relay_sync.warning | contains("symlink"))' <<<"$sym_up" >/dev/null || fail "up with symlink relay config should warn and succeed: $sym_up"
[ -L "$SYM_LINK" ] || fail "relay symlink must remain untouched"
[ "$(cat "$SYM_TARGET")" = "$sym_before" ] || fail "symlink target must NOT be modified!"
RELAY_CONFIG="$SYM_LINK" run_cli down --all --json >/dev/null

# 5c. Configure user relay config.json with foreign models and top-level default model (no relayctl)
mkdir -p "$(dirname "$USER_RELAY")"
cat > "$USER_RELAY" <<'EOF'
{
  "model": "deepseek-41-flash",
  "models": {
    "deepseek-41-flash": {
      "description": "DeepSeek 4.1 Flash",
      "model": "deepseek-41-flash",
      "base_url": "http://127.0.0.1:9000/v1"
    },
    "mistral-nano": {
      "description": "Mistral Nano",
      "model": "mistral-nano",
      "base_url": "http://127.0.0.1:9001/v1"
    }
  }
}
EOF
run_cli config set "relay_config_file=$USER_RELAY" >/dev/null

# 6. real up (--no-wait) provisions runtime, starts tunnel, records history, syncs relay config.json directly
up_json=$(run_cli up --recipe qwen4-fp8 --gpu G4 --port 18091 --no-wait --json)
url=$(jq -r '.url' <<<"$up_json")
model=$(jq -r '.served_model' <<<"$up_json")
key=$(jq -r '.api_key' <<<"$up_json")
[ "$url" = "http://127.0.0.1:18091/v1" ] || fail "unexpected url: $url"
[ "$model" = "Qwen/Qwen4-35B-A3B-FP8" ] || fail "unexpected model: $model"
case "$key" in sk-colab-*) ;; *) fail "unexpected api_key: $key" ;; esac
jq -e '.relay_sync.synced == true and .relay_sync.status == "synced" and .relay_sync.method == "direct" and .relay_sync.aliases == ["colab-qwen4-fp8-g4"]' <<<"$up_json" >/dev/null || fail "up direct relay_sync unexpected: $up_json"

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

# Verify relay config.json has colab-<session> with required schema, preserves foreign models & top-level model, and is chmod 600
jq -e --arg url "$url" --arg model "$model" --arg key "$key" '
  .model == "deepseek-41-flash" and
  .models["deepseek-41-flash"].model == "deepseek-41-flash" and
  .models["mistral-nano"].model == "mistral-nano" and
  (.models["colab-qwen4-fp8-g4"].description | type == "string" and length > 0) and
  .models["colab-qwen4-fp8-g4"].model == $model and
  .models["colab-qwen4-fp8-g4"].base_url == $url and
  .models["colab-qwen4-fp8-g4"].api_key == $key and
  .models["colab-qwen4-fp8-g4"].wire_mode == "chat_bridge" and
  .models["colab-qwen4-fp8-g4"].max_concurrent == 2
' "$USER_RELAY" >/dev/null || fail "relay config.json direct sync mismatch: $(cat "$USER_RELAY")"
relay_perm=$(python3 -c 'import os,sys; print(oct(os.stat(sys.argv[1]).st_mode & 0o777)[2:])' "$USER_RELAY")
[ "$relay_perm" = "600" ] || fail "relay config.json permissions should be 600, got $relay_perm"

# Verify history never leaks api_key
if grep -q "$key" "$STATE/history.jsonl"; then
    fail "api_key leaked into history.jsonl!"
fi

# Verify info --json, --env, and --relay
info_json=$(run_cli info --json)
[ "$(jq -r '.url' <<<"$info_json")" = "$url" ] || fail "info url mismatch"
[ "$(jq -r '.model' <<<"$info_json")" = "$model" ] || fail "info model mismatch"
[ "$(jq -r '.api_key' <<<"$info_json")" = "$key" ] || fail "info api_key mismatch"
jq -e --arg rp "$USER_RELAY" '.relay_alias == "colab-qwen4-fp8-g4" and .relay_config_path == $rp and .relay_sync == true' <<<"$info_json" >/dev/null || fail "info --json missing relay fields: $info_json"
info_relay=$(run_cli info --relay)
jq -e --arg url "$url" --arg model "$model" --arg key "$key" '
  has("colab-qwen4-fp8-g4") and
  .["colab-qwen4-fp8-g4"].base_url == $url and
  .["colab-qwen4-fp8-g4"].model == $model and
  .["colab-qwen4-fp8-g4"].api_key == $key and
  .["colab-qwen4-fp8-g4"].wire_mode == "chat_bridge" and
  .["colab-qwen4-fp8-g4"].max_concurrent == 2
' <<<"$info_relay" >/dev/null || fail "info --relay output mismatch: $info_relay"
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

# 9. down stops tunnel, calls colab stop, and removes ONLY colab-* from relay config.json while preserving foreign models
down_json=$(run_cli down --all --json)
[ "$(jq -r '.stopped[0]' <<<"$down_json")" = "qwen4-fp8-g4" ] || fail "down did not report stopped session"
grep -q "stop -s qwen4-fp8-g4" "$tmp/stub.log" || fail "colab stop not called"
jq -e '
  .model == "deepseek-41-flash" and
  (.models | has("colab-qwen4-fp8-g4") | not) and
  (.models | has("deepseek-41-flash")) and
  (.models | has("mistral-nano"))
' "$USER_RELAY" >/dev/null || fail "down should remove ONLY colab-qwen4-fp8-g4 and preserve foreign models: $(cat "$USER_RELAY")"

# 9b. Mock relayctl sync (argv/stdin secret hygiene, down rm, failure fallback, and relay_sync=false)
RELAYCTL_LOG="$tmp/relayctl.log"
RELAYCTL_STDIN_LOG="$tmp/relayctl-stdin.log"
cat > "$STUB/relayctl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'RELAY_CONFIG=%s ARGS=%s\n' "${RELAY_CONFIG:-}" "$*" >> "$STUB_RELAYCTL_LOG"
has_stdin_key=0
for a in "$@"; do
  if [ "$a" = "--api-key-stdin" ]; then has_stdin_key=1; fi
done
stdin_key=""
if [ "$has_stdin_key" = "1" ]; then
  IFS= read -r stdin_key || true
  printf '%s\n' "$stdin_key" >> "$STUB_RELAYCTL_STDIN_LOG"
fi
if [ -n "${STUB_RELAYCTL_FAIL:-}" ]; then
  echo "simulated relayctl failure" >&2
  exit 1
fi
python3 - "${RELAY_CONFIG:-}" "$stdin_key" "$@" <<'PY'
import json, pathlib, sys
cfg_path = pathlib.Path(sys.argv[1])
stdin_key = sys.argv[2]
argv = sys.argv[3:]
data = json.loads(cfg_path.read_text(encoding="utf-8"))
models = data.setdefault("models", {})
if len(argv) >= 3 and argv[0] == "models" and argv[1] == "add":
    alias = argv[2]
    entry = {}
    i = 3
    while i < len(argv):
        if argv[i] == "--description" and i + 1 < len(argv):
            entry["description"] = argv[i + 1]; i += 2
        elif argv[i] == "--model" and i + 1 < len(argv):
            entry["model"] = argv[i + 1]; i += 2
        elif argv[i] == "--base-url" and i + 1 < len(argv):
            entry["base_url"] = argv[i + 1]; i += 2
        elif argv[i] == "--wire-mode" and i + 1 < len(argv):
            entry["wire_mode"] = argv[i + 1]; i += 2
        elif argv[i] == "--max-concurrent" and i + 1 < len(argv):
            entry["max_concurrent"] = int(argv[i + 1]); i += 2
        else:
            i += 1
    if stdin_key:
        entry["api_key"] = stdin_key
    models[alias] = entry
elif len(argv) >= 3 and argv[0] == "models" and argv[1] == "rm":
    models.pop(argv[2], None)
cfg_path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
PY
echo '{"ok":true}'
EOF
chmod +x "$STUB/relayctl"

: > "$RELAYCTL_LOG"
: > "$RELAYCTL_STDIN_LOG"
run_cli config set "relay_bin=$STUB/relayctl" >/dev/null

rc_up=$(STUB_RELAYCTL_LOG="$RELAYCTL_LOG" STUB_RELAYCTL_STDIN_LOG="$RELAYCTL_STDIN_LOG" run_cli up --recipe qwen4-fp8 --gpu G4 --session rc-test --port 18091 --no-wait --json)
rc_key=$(jq -r '.api_key' <<<"$rc_up")
jq -e '.relay_sync.synced == true and .relay_sync.status == "synced" and .relay_sync.method == "relayctl"' <<<"$rc_up" >/dev/null || fail "relayctl up sync mismatch: $rc_up"
grep -q "RELAY_CONFIG=$USER_RELAY ARGS=models add colab-rc-test " "$RELAYCTL_LOG" || fail "relayctl add not called with expected RELAY_CONFIG/args: $(cat "$RELAYCTL_LOG")"
grep -q -- "--api-key-stdin" "$RELAYCTL_LOG" || fail "relayctl add must pass --api-key-stdin: $(cat "$RELAYCTL_LOG")"
if grep -q "$rc_key" "$RELAYCTL_LOG"; then
    fail "api_key leaked in relayctl argv!"
fi
grep -q "^${rc_key}$" "$RELAYCTL_STDIN_LOG" || fail "relayctl did not receive api_key on stdin!"

rc_down=$(STUB_RELAYCTL_LOG="$RELAYCTL_LOG" STUB_RELAYCTL_STDIN_LOG="$RELAYCTL_STDIN_LOG" run_cli down rc-test --json)
jq -e '.relay_sync.synced == true and .relay_sync.method == "relayctl"' <<<"$rc_down" >/dev/null || fail "relayctl down sync mismatch: $rc_down"
grep -q "RELAY_CONFIG=$USER_RELAY ARGS=models rm colab-rc-test" "$RELAYCTL_LOG" || fail "relayctl models rm colab-rc-test not called: $(cat "$RELAYCTL_LOG")"
jq -e '(.models | has("colab-rc-test") | not) and (.models | has("deepseek-41-flash"))' "$USER_RELAY" >/dev/null || fail "relayctl rm did not preserve foreign models"

# relayctl failure (exit 1) falls back cleanly to direct JSON sync and remains non-blocking (exit 0)
run_cli config set "relay_bin=" >/dev/null
rc_fail_up=$(RELAY_BIN="$STUB/relayctl" STUB_RELAYCTL_FAIL=1 STUB_RELAYCTL_LOG="$RELAYCTL_LOG" STUB_RELAYCTL_STDIN_LOG="$RELAYCTL_STDIN_LOG" run_cli up --recipe qwen4-fp8 --gpu G4 --session rc-fb --port 18091 --no-wait --json)
jq -e '.relay_sync.synced == true and .relay_sync.method == "direct"' <<<"$rc_fail_up" >/dev/null || fail "failing relayctl should fall back to direct sync and exit 0: $rc_fail_up"
jq -e '.models | has("colab-rc-fb")' "$USER_RELAY" >/dev/null || fail "fallback direct sync did not write colab-rc-fb"
RELAY_BIN="$STUB/relayctl" STUB_RELAYCTL_FAIL=1 STUB_RELAYCTL_LOG="$RELAYCTL_LOG" STUB_RELAYCTL_STDIN_LOG="$RELAYCTL_STDIN_LOG" run_cli down --all --json >/dev/null

# relayctl failure + corrupt relay config.json still succeeds (exit 0) with warning (non-blocking)
BAD_RELAY="$tmp/bad-relay.json"
printf '{not-valid-json\n' > "$BAD_RELAY"
run_cli config set "relay_config_file=" >/dev/null
rc_warn_up=$(RELAY_CONFIG="$BAD_RELAY" RELAY_BIN="$STUB/relayctl" STUB_RELAYCTL_FAIL=1 STUB_RELAYCTL_LOG="$RELAYCTL_LOG" STUB_RELAYCTL_STDIN_LOG="$RELAYCTL_STDIN_LOG" run_cli up --recipe qwen4-fp8 --gpu G4 --session rc-warn --port 18091 --no-wait --json)
jq -e '.relay_sync.synced == false and .relay_sync.status == "warning" and (.relay_sync.warning | length > 0)' <<<"$rc_warn_up" >/dev/null || fail "corrupt relay config + failing relayctl must warn and succeed: $rc_warn_up"
RELAY_CONFIG="$BAD_RELAY" run_cli down --all --json >/dev/null
run_cli config set "relay_config_file=$USER_RELAY" >/dev/null

# relay_sync=false skips cleanly without modifying config.json and without warning
run_cli config set relay_sync=false >/dev/null
relay_before_off=$(cat "$USER_RELAY")
off_err="$tmp/relay-off.err"
off_up=$(run_cli up --recipe qwen4-fp8 --gpu G4 --session rel-off --port 18091 --no-wait --json 2>"$off_err")
jq -e '.relay_sync.synced == false and .relay_sync.status == "disabled" and .relay_sync.warning == ""' <<<"$off_up" >/dev/null || fail "relay_sync=false should skip cleanly without warning: $off_up"
[ ! -s "$off_err" ] || fail "relay_sync=false should not emit stderr warning: $(cat "$off_err")"
[ "$(cat "$USER_RELAY")" = "$relay_before_off" ] || fail "relay_sync=false must NOT modify config.json!"
off_st=$(run_cli relay status --json)
jq -e '.enabled == false and .status == "disabled" and .warning == ""' <<<"$off_st" >/dev/null || fail "relay status when disabled mismatch: $off_st"
off_sync_err="$tmp/relay-off-sync.err"
run_cli relay sync >/dev/null 2>"$off_sync_err"
[ ! -s "$off_sync_err" ] || fail "relay sync when disabled should not warn on stderr: $(cat "$off_sync_err")"
off_doc=$(run_cli doctor --json)
jq -e '.ok == true and (.checks[] | select(.name == "relay-sync") | .ok == true and .status == "INFO")' <<<"$off_doc" >/dev/null || fail "doctor with relay_sync=false mismatch: $off_doc"
run_cli down --all --json >/dev/null
run_cli config set relay_sync=true >/dev/null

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
jq -e '.models | has("colab-qwen4-fp8-h100")' "$USER_RELAY" >/dev/null || fail "relay config.json should use winning session colab-qwen4-fp8-h100: $(cat "$USER_RELAY")"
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

[ "$(run_cli config get wait_interval_s)" = "180" ] || fail "default wait_interval_s should be 180"
run_cli config set wait_interval_s=5 >/dev/null
[ "$(run_cli config get wait_interval_s)" = "10" ] || fail "wait_interval_s should clamp min to 10"
run_cli config set wait_interval_s=9999 >/dev/null
[ "$(run_cli config get wait_interval_s)" = "1800" ] || fail "wait_interval_s should clamp max to 1800"
run_cli config set wait_interval_s=180 >/dev/null
run_cli config set wait_max_min=999 >/dev/null
[ "$(run_cli config get wait_max_min)" = "240" ] || fail "wait_max_min should clamp max to 240"
run_cli config set wait_max_min=30 >/dev/null
[ "$(run_cli config get wait_max_attempts)" = "24" ] || fail "default wait_max_attempts should be 24"
run_cli config set wait_max_attempts=-5 >/dev/null
[ "$(run_cli config get wait_max_attempts)" = "0" ] || fail "wait_max_attempts should clamp min to 0"
run_cli config set wait_max_attempts=999 >/dev/null
[ "$(run_cli config get wait_max_attempts)" = "200" ] || fail "wait_max_attempts should clamp max to 200"
for bad_att in notanumber nan inf; do
    if run_cli config set "wait_max_attempts=$bad_att" >/dev/null 2>&1; then
        fail "wait_max_attempts should reject invalid value: $bad_att"
    fi
done
run_cli config set wait_max_attempts=24 >/dev/null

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
jq -e 'has("gpu_busy") and has("last_deploy") and has("relay_status") and has("relay_models_json")' <<<"$state_resp" >/dev/null || fail "web /api/state missing gpu_busy, last_deploy, relay_status, or relay_models_json"
jq -e '.relay_status.available == true and .relay_status.status == "configured" and (.relay_models_json | type == "string")' <<<"$state_resp" >/dev/null || fail "web /api/state unexpected relay_status/relay_models_json: $(jq '{relay_status, relay_models_json}' <<<"$state_resp")"
if grep -q "WebSecretToken" <<<"$state_resp"; then
    fail "web /api/state leaked raw notify_webhook secret!"
fi
[ "$(jq -r '.config.notify_webhook' <<<"$state_resp")" = "https://discord.com/...7777" ] || fail "web /api/state expected masked webhook: $(jq -r '.config.notify_webhook' <<<"$state_resp")"
run_cli config set "notify_webhook=" >/dev/null

html_resp=$(curl -fsS "$WEB_BASE/")
grep -q "AUTO — first free (recommended order)" <<<"$html_resp" || fail "web HTML missing AUTO option"
grep -q "d-waitgpu" <<<"$html_resp" || fail "web HTML missing Wait until GPU free checkbox"
grep -q "d-max-runtime" <<<"$html_resp" || fail "web HTML missing Max runtime field"
grep -q "d-max-cu" <<<"$html_resp" || fail "web HTML missing Max CU field"
grep -q "c-relay-config" <<<"$html_resp" || fail "web HTML missing Relay config file field"
grep -q "c-relay-sync" <<<"$html_resp" || fail "web HTML missing Relay auto-sync checkbox"
grep -q "c-max-runtime" <<<"$html_resp" || fail "web HTML missing Default max runtime field"
grep -q "c-max-cu" <<<"$html_resp" || fail "web HTML missing Default max CU field"
grep -q "btn-sync-relay" <<<"$html_resp" || fail "web HTML missing Sync relay button"
grep -q "relay-box" <<<"$html_resp" || fail "web HTML missing relay-box container"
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

# 12. Colab Server-State Visibility (A–D): config keys, parsers, cache, billing_warning, down --remote / --include-remote, web API
# 12a. server_poll_idle_s & server_poll_active_s defaults + validation/clamping
[ "$(run_cli config get server_poll_idle_s)" = "60" ] || fail "default server_poll_idle_s should be 60"
[ "$(run_cli config get server_poll_active_s)" = "300" ] || fail "default server_poll_active_s should be 300"
run_cli config set server_poll_idle_s=5 >/dev/null
[ "$(run_cli config get server_poll_idle_s)" = "15" ] || fail "server_poll_idle_s should clamp min to 15"
run_cli config set server_poll_idle_s=9999 >/dev/null
[ "$(run_cli config get server_poll_idle_s)" = "3600" ] || fail "server_poll_idle_s should clamp max to 3600"
run_cli config set server_poll_active_s=10 >/dev/null
[ "$(run_cli config get server_poll_active_s)" = "30" ] || fail "server_poll_active_s should clamp min to 30"
run_cli config set server_poll_active_s=99999 >/dev/null
[ "$(run_cli config get server_poll_active_s)" = "7200" ] || fail "server_poll_active_s should clamp max to 7200"
if run_cli config set server_poll_idle_s=notanumber >/dev/null 2>&1; then
    fail "server_poll_idle_s should reject non-numeric input"
fi
if run_cli config set server_poll_idle_s=nan >/dev/null 2>&1; then
    fail "server_poll_idle_s should reject nan"
fi
if run_cli config set server_poll_active_s=inf >/dev/null 2>&1; then
    fail "server_poll_active_s should reject inf"
fi
run_cli config set server_poll_idle_s=60 >/dev/null
run_cli config set server_poll_active_s=300 >/dev/null

# 12b. usage --json backward-compatible + parsed fields (stub format + real colab_cli format)
usage_stub_json=$(run_cli usage --json)
jq -e '.ok == true and .balance_cu == 2000.0 and .rate_cu_hr == 0.0 and (.fetched_at | length > 0) and (.stdout | contains("2000.00"))' <<<"$usage_stub_json" >/dev/null || fail "usage --json stub parsing failed: $usage_stub_json"

REAL_USAGE_FILE="$tmp/real-usage.txt"
cat > "$REAL_USAGE_FILE" <<'EOF'
Current balance: 2973.84 compute units
Usage rate: 12.35/hr
Active assignments: 2
EOF
usage_real_json=$(STUB_USAGE_STDOUT_FILE="$REAL_USAGE_FILE" run_cli usage --json)
jq -e '.ok == true and .balance_cu == 2973.84 and .rate_cu_hr == 12.35 and .assignments_count == 2' <<<"$usage_real_json" >/dev/null || fail "usage --json real format parsing failed: $usage_real_json"

# 12c. server-status --json & sessions --json parsing (managed, unmanaged, orphan [?], keyring strip, [colab] notice strip, chmod 600 cache)
REAL_SESS_FILE="$tmp/real-sessions.txt"
cat > "$REAL_SESS_FILE" <<'EOF'
Keyring 'SecretService' warning ignored
[colab] A new version of Colab CLI is available
[COLAB] Case-insensitive notice line
[qwen4-fp8-g4] m-s-managed1 | Hardware: NVIDIA RTX PRO 6000 | Shape: Standard | Variant: GPU | Status: RUNNING
[manual-nb] m-s-manual2 | Hardware: NVIDIA L4 | Shape: High-RAM | Variant: GPU
[?] m-s-orphan3 | Hardware: NVIDIA T4 | Shape: Standard | Variant: GPU
EOF

# With 0 local sessions: all 3 are unmanaged, billing_warning=true citing 12.35 CU/hr
SRV_LOG="$tmp/srv-stub.log"
srv_json=$(
    STUB_LOG="$SRV_LOG" \
    STUB_USAGE_STDOUT_FILE="$REAL_USAGE_FILE" \
    STUB_SESSIONS_STDOUT_FILE="$REAL_SESS_FILE" \
    COLAB_GPU_CONFIG_DIR="$CFG" \
    COLAB_GPU_STATE_DIR="$STATE" \
    COLAB_GPU_COLAB_BIN="$STUB/colab" \
    COLAB_GPU_SSH_BIN="$STUB/ssh" \
    "$cli" server-status --json
)
jq -e '.ok == true and .cached == false and .count == 3 and .managed_count == 0 and .unmanaged_count == 3 and .billing_warning == true and (.billing_warning_text | contains("12.35 CU/hr")) and .sessions[2].orphan == true and .sessions[2].endpoint == "m-s-orphan3"' <<<"$srv_json" >/dev/null || fail "server-status --json unexpected: $srv_json"

srv_perm=$(python3 -c 'import os,sys; print(oct(os.stat(sys.argv[1]).st_mode & 0o777)[2:])' "$STATE/server-state.json")
[ "$srv_perm" = "600" ] || fail "server-state.json permissions should be 600, got $srv_perm"

# --cached and --max-age 60 must NOT invoke colab stub
: > "$SRV_LOG"
srv_cached=$(STUB_LOG="$SRV_LOG" COLAB_GPU_CONFIG_DIR="$CFG" COLAB_GPU_STATE_DIR="$STATE" COLAB_GPU_COLAB_BIN="$STUB/colab" COLAB_GPU_SSH_BIN="$STUB/ssh" "$cli" server-status --json --max-age 60)
jq -e '.ok == true and .cached == true and .count == 3' <<<"$srv_cached" >/dev/null || fail "server-status --max-age 60 should return cache: $srv_cached"
[ ! -s "$SRV_LOG" ] || fail "server-status --max-age 60 should NOT call colab CLI: $(cat "$SRV_LOG")"

sess_cached=$(STUB_LOG="$SRV_LOG" COLAB_GPU_CONFIG_DIR="$CFG" COLAB_GPU_STATE_DIR="$STATE" COLAB_GPU_COLAB_BIN="$STUB/colab" COLAB_GPU_SSH_BIN="$STUB/ssh" "$cli" sessions --json --cached)
jq -e '.ok == true and .cached == true and .count == 3 and .sessions[2].orphan == true' <<<"$sess_cached" >/dev/null || fail "sessions --cached failed: $sess_cached"
[ ! -s "$SRV_LOG" ] || fail "sessions --cached should NOT call colab CLI: $(cat "$SRV_LOG")"

# snapshot --json includes enriched server_state from cache without calling colab usage OR colab sessions
: > "$SRV_LOG"
snap_srv=$(STUB_LOG="$SRV_LOG" COLAB_GPU_CONFIG_DIR="$CFG" COLAB_GPU_STATE_DIR="$STATE" COLAB_GPU_COLAB_BIN="$STUB/colab" COLAB_GPU_SSH_BIN="$STUB/ssh" "$cli" snapshot --json)
jq -e '.server_state.count == 3 and .server_state.billing_warning == true and .server_state.usage.balance_cu == 2973.84' <<<"$snap_srv" >/dev/null || fail "snapshot --json missing server_state: $snap_srv"
if grep -q "^sessions" "$SRV_LOG"; then
    fail "snapshot --json must NEVER call colab sessions: $(cat "$SRV_LOG")"
fi
if grep -q "^usage" "$SRV_LOG"; then
    fail "snapshot --json must NEVER call colab usage: $(cat "$SRV_LOG")"
fi

# 12d. enrich_server_state suppresses billing_warning while deploying (progress.json active) and re-evaluates managed vs unmanaged
PYTHONDONTWRITEBYTECODE=1 \
COLAB_GPU_CONFIG_DIR="$CFG" \
COLAB_GPU_STATE_DIR="$STATE" \
COLAB_GPU_COLAB_BIN="$STUB/colab" \
COLAB_GPU_SSH_BIN="$STUB/ssh" \
python3 - "$cli" <<'PY'
import importlib.machinery, importlib.util, os, sys

cli_path = sys.argv[1]
loader = importlib.machinery.SourceFileLoader("colab_gpu_srv", cli_path)
spec = importlib.util.spec_from_loader("colab_gpu_srv", loader)
mod = importlib.util.module_from_spec(spec)
loader.exec_module(mod)

# While active progress.json exists for current process -> billing_warning suppressed
orig_check = mod.is_colab_gpu_pid
mod.is_colab_gpu_pid = lambda pid: pid == os.getpid()
try:
    mod.write_progress(1, 4, "Provisioning G4…", session="qwen4-fp8-g4", gpu="G4", pid=os.getpid())
    enr = mod.read_server_state_enriched()
    assert enr is not None and enr["billing_warning"] is False, f"expected billing_warning=False while deploying: {enr}"
finally:
    mod.clear_progress()
    mod.is_colab_gpu_pid = orig_check

# Rate=0 with unmanaged session -> billing_warning=True ("unmanaged Colab VM(s) active with 0 helper sessions")
raw_zero_rate = {
    "ok": True,
    "fetched_epoch": int(mod.time.time()),
    "usage": {"balance_cu": 1000.0, "rate_cu_hr": 0.0, "assignments_count": 1, "stdout": ""},
    "sessions": [{"name": "?", "endpoint": "m-s-z1", "hardware": "T4", "shape": "Standard", "variant": "GPU", "status": "", "orphan": True}],
}
enr2 = mod.enrich_server_state(raw_zero_rate)
assert enr2["billing_warning"] is True and "0 helper sessions" in enr2["billing_warning_text"], enr2

# Corrupt/non-numeric fields in server-state.json must not raise TypeError/ValueError
corrupt_state = {
    "ok": True,
    "fetched_epoch": "not-an-epoch",
    "sessions_fetched_epoch": float("nan"),
    "usage": {"balance_cu": "corrupt", "rate_cu_hr": "inf", "assignments_count": "bad", "stdout": ""},
    "sessions": [],
}
enr_corrupt = mod.enrich_server_state(corrupt_state)
assert enr_corrupt is not None and enr_corrupt["age_s"] is None and enr_corrupt["usage"]["balance_cu"] is None and enr_corrupt["usage"]["rate_cu_hr"] is None and enr_corrupt["usage"]["assignments_count"] is None, enr_corrupt
PY

# 12e. Transient error preserves stale usage/sessions; auth error clears sessions and sets auth_required=true
if srv_err=$(STUB_USAGE_RC=1 STUB_SESSIONS_RC=1 STUB_USAGE_STDOUT="network error" STUB_SESSIONS_STDOUT="network error" run_cli server-status --json); then
    fail "expected transient server-status failure to exit non-zero"
fi
jq -e '.ok == false and .stale == true and .auth_required == false and .count == 3 and .usage.balance_cu == 2973.84' <<<"$srv_err" >/dev/null || fail "transient failure should preserve stale server_state: $srv_err"

if srv_auth=$(STUB_AUTH_ERR=1 run_cli server-status --json); then
    fail "expected auth error server-status to exit non-zero"
fi
jq -e '.ok == false and .auth_required == true and .count == 0 and .billing_warning == false and (.error | contains("Not logged in yet"))' <<<"$srv_auth" >/dev/null || fail "auth failure should set auth_required=true and clear sessions: $srv_auth"

# Restore valid cached server state
STUB_USAGE_STDOUT_FILE="$REAL_USAGE_FILE" STUB_SESSIONS_STDOUT_FILE="$REAL_SESS_FILE" run_cli server-status --json >/dev/null

# 12f. down --remote validation + safety of down --all vs down --all --include-remote
if run_cli down --remote "-bad-flag" --json >/dev/null 2>&1; then
    fail "down --remote must reject option-like target starting with '-'"
fi
if run_cli down --remote "" --json >/dev/null 2>&1; then
    fail "down --remote must reject empty target"
fi
if run_cli down --include-remote --json >/dev/null 2>&1; then
    fail "down --include-remote without --all must fail"
fi
if run_cli down --remote m-s-orphan3 --all --json >/dev/null 2>&1; then
    fail "down --remote combined with --all must fail"
fi

# Start 1 managed session (qwen4-fp8-g4) while server also has manual-nb + orphan [?]
run_cli up --recipe qwen4-fp8 --gpu G4 --port 18102 --no-wait --json >/dev/null
STUB_USAGE_STDOUT_FILE="$REAL_USAGE_FILE" STUB_SESSIONS_STDOUT_FILE="$REAL_SESS_FILE" run_cli server-status --json >/dev/null
enr_mixed=$(run_cli server-status --json --cached)
jq -e '.managed_count == 1 and .unmanaged_count == 2 and .billing_warning == true and (.billing_warning_text | contains("2 unmanaged Colab VM(s) active on server"))' <<<"$enr_mixed" >/dev/null || fail "expected 1 managed + 2 unmanaged warning: $enr_mixed"

# Failed `down --remote` (colab stop rc=1) must exit non-zero and preserve server-state.json AND local session!
if fail_rem=$(STUB_STOP_RC=1 run_cli down --remote m-s-orphan3 --json); then
    fail "down --remote should exit non-zero when colab stop fails: $fail_rem"
fi
jq -e '.ok == false and (.stopped | length == 0)' <<<"$fail_rem" >/dev/null || fail "failed down --remote should report ok=false and stopped=[]: $fail_rem"
grep -q "m-s-orphan3" "$STATE/server-state.json" || fail "failed down --remote must preserve m-s-orphan3 in server-state.json!"
[ -f "$STATE/sessions/qwen4-fp8-g4.json" ] || fail "failed down --remote must not touch local session state!"

# Stopping a managed session via its remote endpoint (`down --remote m-s-managed1`) tears down local session + tunnel + relay entry AND prunes cache!
managed_tun_pid=$(jq -r '.tunnel_pid' "$STATE/sessions/qwen4-fp8-g4.json")
down_rem_managed=$(run_cli down --remote m-s-managed1 --json)
jq -e '.ok == true and .target == "m-s-managed1" and .stopped == ["m-s-managed1"]' <<<"$down_rem_managed" >/dev/null || fail "down --remote managed endpoint failed: $down_rem_managed"
[ ! -e "$STATE/sessions/qwen4-fp8-g4.json" ] || fail "down --remote <managed-endpoint> must remove local session file!"
if kill -0 "$managed_tun_pid" 2>/dev/null; then
    fail "down --remote <managed-endpoint> left managed tunnel pid $managed_tun_pid alive!"
fi
jq -e '(.models | has("colab-qwen4-fp8-g4") | not) and (.models | has("deepseek-41-flash")) and (.models | has("mistral-nano"))' "$USER_RELAY" >/dev/null || fail "down --remote <managed-endpoint> must remove managed relay entry (keeping foreign models): $(cat "$USER_RELAY")"
if grep -q "m-s-managed1" "$STATE/server-state.json"; then
    fail "down --remote <managed-endpoint> must prune m-s-managed1 from server-state.json!"
fi

# Re-start managed session + refresh cache to verify default `down --all` stops ONLY managed session, NEVER touches m-s-manual2 or m-s-orphan3
run_cli up --recipe qwen4-fp8 --gpu G4 --port 18102 --no-wait --json >/dev/null
STUB_USAGE_STDOUT_FILE="$REAL_USAGE_FILE" STUB_SESSIONS_STDOUT_FILE="$REAL_SESS_FILE" run_cli server-status --json >/dev/null
DOWN_SAFE_LOG="$tmp/down-safe.log"
down_safe=$(STUB_LOG="$DOWN_SAFE_LOG" STUB_SESSIONS_STDOUT_FILE="$REAL_SESS_FILE" COLAB_GPU_CONFIG_DIR="$CFG" COLAB_GPU_STATE_DIR="$STATE" COLAB_GPU_COLAB_BIN="$STUB/colab" COLAB_GPU_SSH_BIN="$STUB/ssh" "$cli" down --all --json)
jq -e '.stopped == ["qwen4-fp8-g4"] and (.stopped_remote | length == 0)' <<<"$down_safe" >/dev/null || fail "down --all must stop only managed sessions: $down_safe"
if grep -q "m-s-orphan3\|m-s-manual2" "$DOWN_SAFE_LOG"; then
    fail "down --all must NEVER stop unmanaged/orphan server sessions: $(cat "$DOWN_SAFE_LOG")"
fi

# Explicit `down --remote m-s-orphan3` stops orphan on Colab and prunes it from server-state.json
DOWN_REM_LOG="$tmp/down-rem.log"
down_rem=$(STUB_LOG="$DOWN_REM_LOG" COLAB_GPU_CONFIG_DIR="$CFG" COLAB_GPU_STATE_DIR="$STATE" COLAB_GPU_COLAB_BIN="$STUB/colab" COLAB_GPU_SSH_BIN="$STUB/ssh" "$cli" down --remote m-s-orphan3 --json)
jq -e '.ok == true and .target == "m-s-orphan3" and .stopped == ["m-s-orphan3"]' <<<"$down_rem" >/dev/null || fail "down --remote failed: $down_rem"
grep -q "stop -s m-s-orphan3" "$DOWN_REM_LOG" || fail "down --remote did not call colab stop -s m-s-orphan3: $(cat "$DOWN_REM_LOG")"
if grep -q "m-s-orphan3" "$STATE/server-state.json"; then
    fail "down --remote should prune target from server-state.json"
fi

# Explicit `down --all --include-remote` stops remaining server assignments too
DOWN_INC_LOG="$tmp/down-inc.log"
down_inc=$(STUB_LOG="$DOWN_INC_LOG" STUB_SESSIONS_STDOUT_FILE="$REAL_SESS_FILE" COLAB_GPU_CONFIG_DIR="$CFG" COLAB_GPU_STATE_DIR="$STATE" COLAB_GPU_COLAB_BIN="$STUB/colab" COLAB_GPU_SSH_BIN="$STUB/ssh" "$cli" down --all --include-remote --json)
jq -e '(.stopped_remote | index("m-s-orphan3") != null) and (.stopped_remote | index("m-s-manual2") != null)' <<<"$down_inc" >/dev/null || fail "down --all --include-remote should stop remote sessions: $down_inc"
grep -q "stop -s m-s-orphan3" "$DOWN_INC_LOG" || fail "down --all --include-remote missing colab stop -s m-s-orphan3"

# 12g. Web panel routes & HTML for server-state visibility
: > "$tmp/stub.log"
web_state_srv=$(curl -fsS "$WEB_BASE/api/state")
jq -e 'has("server_state") and .config.server_poll_idle_s == 60 and .config.server_poll_active_s == 300' <<<"$web_state_srv" >/dev/null || fail "web /api/state missing server_state or poll config: $web_state_srv"
if grep -q "^usage\|^sessions" "$tmp/stub.log"; then
    fail "web /api/state must NEVER call colab usage or sessions: $(cat "$tmp/stub.log")"
fi

web_ss=$(curl -fsS "$WEB_BASE/api/server-status?force=1")
jq -e '.ok == true and .usage.balance_cu == 2000.0' <<<"$web_ss" >/dev/null || fail "web /api/server-status failed: $web_ss"

web_sess=$(curl -fsS "$WEB_BASE/api/sessions?cached=1")
jq -e '.cached == true' <<<"$web_sess" >/dev/null || fail "web /api/sessions?cached=1 failed: $web_sess"

# POST /api/stop-remote without CSRF must fail 403; with CSRF must succeed
sr_403=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{"target":"m-s-web1"}' "$WEB_BASE/api/stop-remote")
[ "$sr_403" = "403" ] || fail "web POST /api/stop-remote without CSRF returned $sr_403, expected 403"
sr_ok=$(curl -fsS -X POST -H 'Content-Type: application/json' -H "X-CSRF-Token: $WEB_CSRF" -d '{"target":"m-s-web1"}' "$WEB_BASE/api/stop-remote")
jq -e '.ok == true and .target == "m-s-web1"' <<<"$sr_ok" >/dev/null || fail "web POST /api/stop-remote failed: $sr_ok"

# POST /api/config persists server_poll_idle_s, server_poll_active_s, max_runtime_min, max_cu, and returns relay_sync
cfg_web_ok=$(curl -fsS -X POST -H 'Content-Type: application/json' -H "X-CSRF-Token: $WEB_CSRF" -d '{"server_poll_idle_s":45,"server_poll_active_s":420,"max_runtime_min":90,"max_cu":15.5}' "$WEB_BASE/api/config")
jq -e '.ok == true and has("relay_sync")' <<<"$cfg_web_ok" >/dev/null || fail "web POST /api/config failed: $cfg_web_ok"
[ "$(run_cli config get server_poll_idle_s)" = "45" ] || fail "web POST /api/config did not persist server_poll_idle_s=45"
[ "$(run_cli config get server_poll_active_s)" = "420" ] || fail "web POST /api/config did not persist server_poll_active_s=420"
[ "$(run_cli config get max_runtime_min)" = "90" ] || fail "web POST /api/config did not persist max_runtime_min=90"
[ "$(run_cli config get max_cu)" = "15.5" ] || fail "web POST /api/config did not persist max_cu=15.5"
run_cli config set max_runtime_min=120 >/dev/null
run_cli config set max_cu=20.0 >/dev/null

# POST /api/relay/sync enforces CSRF (403 without) and succeeds with CSRF
rs_403=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{}' "$WEB_BASE/api/relay/sync")
[ "$rs_403" = "403" ] || fail "web POST /api/relay/sync without CSRF returned $rs_403, expected 403"
rs_ok=$(curl -fsS -X POST -H 'Content-Type: application/json' -H "X-CSRF-Token: $WEB_CSRF" -d '{}' "$WEB_BASE/api/relay/sync")
jq -e '.synced == true and .status == "synced"' <<<"$rs_ok" >/dev/null || fail "web POST /api/relay/sync failed: $rs_ok"

# HTML contains new server-state UI elements
grep -q "server-status-bar" <<<"$html_resp" || fail "web HTML missing #server-status-bar"
grep -q "billing-warning-banner" <<<"$html_resp" || fail "web HTML missing #billing-warning-banner"
grep -q "server-sessions-list" <<<"$html_resp" || fail "web HTML missing #server-sessions-list"
grep -q "Stop All Managed" <<<"$html_resp" || fail "web HTML missing Stop All Managed label"
grep -q "c-poll-idle" <<<"$html_resp" || fail "web HTML missing #c-poll-idle"
grep -q "c-poll-active" <<<"$html_resp" || fail "web HTML missing #c-poll-active"
grep -q "scheduleServerPoll" <<<"$html_resp" || fail "web HTML missing scheduleServerPoll"
grep -q "data-stop-remote" <<<"$html_resp" || fail "web HTML missing data-stop-remote delegated attribute"
grep -q "drive-cache-warn" <<<"$html_resp" || fail "web HTML missing #drive-cache-warn"
grep -q "isLargeCheckpoint" <<<"$html_resp" || fail "web HTML missing isLargeCheckpoint helper"
grep -q "syncRecipeDefaults" <<<"$html_resp" || fail "web HTML missing syncRecipeDefaults helper"
if grep -q 'onclick="stopRemote(' <<<"$html_resp"; then
    fail "web HTML must NOT use inline onclick=\"stopRemote(...)\" (XSS risk)"
fi

kill "$WEB_PID" 2>/dev/null || true
wait "$WEB_PID" 2>/dev/null || true

# ============================================================================
# 13. Automated Proof Tests for G4 Run Defects 1–6
# ============================================================================

# --- Defect 1 Proof: CUDA forward compatibility (_setup_cuda_compat) ---
for d1_rec in qwen4-fp8 vllm; do
    d1_dry=$(run_cli up --recipe "$d1_rec" --gpu G4 --dry-run --json)
    d1_full="$tmp/d1-${d1_rec}-full.sh"
    d1_runner="$tmp/d1-${d1_rec}-runner.sh"
    jq -r '.remote_script' <<<"$d1_dry" > "$d1_full"
    bash -n "$d1_full" || fail "Defect 1: bash -n failed on full remote script for $d1_rec"
    sed -n "/^cat > .* <<'__COLAB_GPU_RUNNER__'$/,/^__COLAB_GPU_RUNNER__$/p" "$d1_full" | sed '1d;$d' > "$d1_runner"
    [ -s "$d1_runner" ] || fail "Defect 1: failed to extract runner script for $d1_rec"
    bash -n "$d1_runner" || fail "Defect 1: bash -n failed on runner script for $d1_rec"
    grep -q "_setup_cuda_compat()" "$d1_runner" || fail "Defect 1: $d1_rec runner missing _setup_cuda_compat"
    grep -q "VLLM_ENABLE_CUDA_COMPATIBILITY=1" "$d1_runner" || fail "Defect 1: $d1_rec runner missing VLLM_ENABLE_CUDA_COMPATIBILITY=1"
    grep -q "VLLM_CUDA_COMPATIBILITY_PATH=" "$d1_runner" || fail "Defect 1: $d1_rec runner missing VLLM_CUDA_COMPATIBILITY_PATH"
done

# Extract _setup_cuda_compat from generated qwen4-fp8 runner and execute Cases A, B, C, D
D1_FN="$tmp/d1-compat-fn.sh"
sed -n '/^_setup_cuda_compat() {$/,/^}$/p' "$tmp/d1-qwen4-fp8-runner.sh" > "$D1_FN"
[ -s "$D1_FN" ] || fail "Defect 1: could not extract _setup_cuda_compat function"
bash -n "$D1_FN" || fail "Defect 1: bash -n failed on extracted _setup_cuda_compat"

D1_MOCK_BIN="$tmp/d1-mock-bin"
D1_COMPAT_ROOT="$tmp/d1-compat-root"
mkdir -p "$D1_MOCK_BIN" "$D1_COMPAT_ROOT/cuda-13.2/compat"
: > "$D1_COMPAT_ROOT/cuda-13.2/compat/libcuda.so.1"

cat > "$D1_MOCK_BIN/nvidia-smi" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "${MOCK_DRIVER_VER:-580.82.07}"
EOF
cat > "$D1_MOCK_BIN/fake-vllm-py" <<'EOF'
#!/usr/bin/env bash
case "${2:-}" in
  *"torch.version.cuda"*)
    printf '%s\n' "${MOCK_TORCH_CUDA:-13.2}"
    exit 0
    ;;
  *"torch.cuda.is_available"*)
    if [ "${MOCK_PROBE_RC:-0}" = "0" ]; then
      echo "ok"
      exit 0
    fi
    exit "${MOCK_PROBE_RC}"
    ;;
esac
exit 0
EOF
chmod +x "$D1_MOCK_BIN/nvidia-smi" "$D1_MOCK_BIN/fake-vllm-py"

run_d1_case() {
    local drv="$1" cuda="$2" probe_rc="$3"
    PATH="$D1_MOCK_BIN:$PATH" \
    MOCK_DRIVER_VER="$drv" \
    MOCK_TORCH_CUDA="$cuda" \
    MOCK_PROBE_RC="$probe_rc" \
    COLAB_GPU_CUDA_COMPAT_ROOT="$D1_COMPAT_ROOT" \
    LD_LIBRARY_PATH="/existing/lib" \
    bash -euo pipefail -c '
      . "$1"
      _setup_cuda_compat "$2"
      printf "EN=%s|PATH=%s|LD=%s\n" "${VLLM_ENABLE_CUDA_COMPATIBILITY:-}" "${VLLM_CUDA_COMPATIBILITY_PATH:-}" "${LD_LIBRARY_PATH:-}"
    ' _ "$D1_FN" "$D1_MOCK_BIN/fake-vllm-py"
}

# Case A: driver 580.82.07 + torch CUDA 13.2 -> activates compat vars & prepends LD_LIBRARY_PATH
d1_a=$(run_d1_case "580.82.07" "13.2" "0")
grep -q "EN=1|PATH=$D1_COMPAT_ROOT/cuda-13.2/compat|LD=$D1_COMPAT_ROOT/cuda-13.2/compat:/existing/lib" <<<"$d1_a" || fail "Defect 1 Case A failed: $d1_a"

# Case B: driver 595.45.04 + torch CUDA 13.2 -> no-op
d1_b=$(run_d1_case "595.45.04" "13.2" "0")
grep -q "EN=|PATH=|LD=/existing/lib" <<<"$d1_b" || fail "Defect 1 Case B failed: $d1_b"

# Case C: driver 580.82.07 + torch CUDA 13.0 -> no-op
d1_c=$(run_d1_case "580.82.07" "13.0" "0")
grep -q "EN=|PATH=|LD=/existing/lib" <<<"$d1_c" || fail "Defect 1 Case C failed: $d1_c"

# Case D: driver 580.82.07 + torch CUDA 13.2 with failing CUDA probe -> does NOT poison LD_LIBRARY_PATH
d1_d=$(run_d1_case "580.82.07" "13.2" "1")
grep -q "EN=|PATH=|LD=/existing/lib" <<<"$d1_d" || fail "Defect 1 Case D failed: $d1_d"

# --- Defect 2 Proof: Full 400-line log capture BEFORE colab stop & root-cause traceback extraction ---
D2_SESS="ff-d2-ptx-$$"
D2_REMOTE_LOG="/tmp/colab-gpu-${D2_SESS}.log"
D2_REMOTE_PID="/tmp/colab-gpu-${D2_SESS}.pid"
D2_STUB_LOG="$tmp/d2-stub.log"
D2_TUN_PID="$tmp/d2-tun.pid"
rm -f "$D2_REMOTE_LOG" "$D2_REMOTE_PID"

# Build 120-line remote log: lines 1-49 startup, lines 50-65 Traceback + cudaErrorUnsupportedPtxVersion, lines 66-120 SIGTERM noise
PYTHONDONTWRITEBYTECODE=1 python3 - "$D2_REMOTE_LOG" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
lines = []
for i in range(1, 50):
    lines.append(f"[stage] startup progress line {i:03d}")
lines += [
    "Traceback (most recent call last):",
    '  File "/tmp/colab-gpu-vllm-venv/lib/python3.12/site-packages/vllm/v1/engine/core.py", line 210, in __init__',
    "    self.model_executor = executor_class(vllm_config)",
    '  File "/tmp/colab-gpu-vllm-venv/lib/python3.12/site-packages/vllm/v1/worker/gpu_worker.py", line 142, in init_device',
    "    self._init_deep_gemm()",
    '  File "/tmp/colab-gpu-vllm-venv/lib/python3.12/site-packages/deep_gemm/jit/compiler.py", line 88, in compile_and_load',
    "    raise RuntimeError('JIT PTX load failed')",
    "torch.AcceleratorError: CUDA error: the provided PTX was compiled with an unsupported toolchain (cudaErrorUnsupportedPtxVersion)",
    "EngineCore failed to initialize worker 0",
    "frame_pad_10",
    "frame_pad_11",
    "frame_pad_12",
    "frame_pad_13",
    "frame_pad_14",
    "frame_pad_15",
    "frame_pad_16",
]
for i in range(len(lines) + 1, 121):
    lines.append(f"INFO 12-13 00:44:30 [launcher.py:99] Received SIGTERM shutdown cleanup line {i:03d}")
assert len(lines) == 120, len(lines)
p.write_text("\n".join(lines) + "\n", encoding="utf-8")
PY

if d2_err=$(
    COLAB_GPU_CONFIG_DIR="$CFG" \
    COLAB_GPU_STATE_DIR="$STATE" \
    COLAB_GPU_COLAB_BIN="$STUB/colab" \
    COLAB_GPU_SSH_BIN="$STUB/ssh-ff" \
    STUB_LOG="$D2_STUB_LOG" \
    STUB_FF_TUN_PID="$D2_TUN_PID" \
    STUB_EXEC_RUN_PY=1 \
    "$cli" up --recipe qwen4-fp8 --gpu G4 --session "$D2_SESS" --port 18110 --timeout 60 --json 2>&1
); then
    rm -f "$D2_REMOTE_LOG" "$D2_REMOTE_PID"
    fail "Defect 2: expected fail-fast deploy_up to fail, got: $d2_err"
fi
rm -f "$D2_REMOTE_LOG" "$D2_REMOTE_PID"

# 1. Assert tail -n 400 ran BEFORE stop -s <session> in D2_STUB_LOG
tail400_line=$(grep -n "^EXEC_CMD tail -n 400" "$D2_STUB_LOG" | head -1 | cut -d: -f1)
stop_line=$(grep -n "^stop -s $D2_SESS" "$D2_STUB_LOG" | head -1 | cut -d: -f1)
[ -n "$tail400_line" ] || fail "Defect 2: tail -n 400 not invoked before stop: $(cat "$D2_STUB_LOG")"
[ -n "$stop_line" ] || fail "Defect 2: stop -s $D2_SESS not invoked: $(cat "$D2_STUB_LOG")"
[ "$tail400_line" -lt "$stop_line" ] || fail "Defect 2: tail -n 400 (line $tail400_line) must run BEFORE stop (line $stop_line)"

# 2. Assert saved remote log has ALL 120 lines including Traceback & cudaErrorUnsupportedPtxVersion
D2_SAVED="$STATE/logs/${D2_SESS}-remote.log"
[ -f "$D2_SAVED" ] || fail "Defect 2: missing saved remote log $D2_SAVED"
d2_saved_lines=$(wc -l < "$D2_SAVED" | tr -d '[:space:]')
[ "$d2_saved_lines" = "120" ] || fail "Defect 2: expected 120 lines in $D2_SAVED, got $d2_saved_lines"
grep -q "Traceback (most recent call last):" "$D2_SAVED" || fail "Defect 2: saved log missing Traceback"
grep -q "cudaErrorUnsupportedPtxVersion" "$D2_SAVED" || fail "Defect 2: saved log missing cudaErrorUnsupportedPtxVersion"

# 3. Assert error output surfaces cudaErrorUnsupportedPtxVersion AND full remote log path
grep -q "cudaErrorUnsupportedPtxVersion" <<<"$d2_err" || fail "Defect 2: error output missing cudaErrorUnsupportedPtxVersion: $d2_err"
grep -q "$D2_SAVED" <<<"$d2_err" || fail "Defect 2: error output missing path $D2_SAVED: $d2_err"

# Defect 2 regression unit tests for extract_crash_summary:
#   Case A: multi-traceback vLLM log (EngineCore root cause + MainProcess wrapper)
#   Case B: 80-line Python 3.13 traceback with ~~~~^^^ caret lines
PYTHONDONTWRITEBYTECODE=1 python3 - "$cli" <<'PY'
import importlib.machinery, importlib.util, sys

loader = importlib.machinery.SourceFileLoader("colab_gpu_d2_reg", sys.argv[1])
spec = importlib.util.spec_from_loader("colab_gpu_d2_reg", loader)
mod = importlib.util.module_from_spec(spec)
loader.exec_module(mod)

# Case A: (EngineCore pid=2200) cudaErrorUnsupportedPtxVersion followed by unrelated logs & MainProcess wrapper
case_a_lines = [
    "(EngineCore pid=2200) INFO 12-13 00:44:11 [core.py:88] Initializing DeepGEMM",
    "(EngineCore pid=2200) Traceback (most recent call last):",
    '(EngineCore pid=2200)   File "/tmp/colab-gpu-vllm-venv/lib/python3.13/site-packages/vllm/v1/engine/core.py", line 210, in __init__',
    "(EngineCore pid=2200)     self.model_executor = executor_class(vllm_config)",
    '(EngineCore pid=2200)   File "/tmp/colab-gpu-vllm-venv/lib/python3.13/site-packages/deep_gemm/jit/compiler.py", line 88, in compile_and_load',
    "(EngineCore pid=2200)     raise RuntimeError('JIT PTX load failed')",
    "(EngineCore pid=2200) torch.AcceleratorError: CUDA error: the provided PTX was compiled with an unsupported toolchain (cudaErrorUnsupportedPtxVersion)",
    "(APIServer pid=763) INFO 12-13 00:44:29 [launcher.py:55] waiting for engine startup...",
    "(APIServer pid=763) INFO 12-13 00:44:29 [launcher.py:56] unrelated heartbeat log line",
    "Traceback (most recent call last):",
    '  File "/tmp/colab-gpu-vllm-venv/lib/python3.13/site-packages/vllm/v1/engine/utils.py", line 1511, in wait_for_engine_startup',
    "    raise RuntimeError(",
    "    ...<8 lines>...",
    "    )",
    "RuntimeError: Engine core initialization failed. See root cause above. Failed core proc(s): {}",
    "(RustFrontend pid=2291) INFO 12-13 00:44:30 [cmd/src/main.rs:77] received shutdown signal (SIGTERM), shutting down...",
    "(MainProcess pid=763) INFO 12-13 00:44:30 [utils.py:753] [shutdown] Process manager: send sigterm to process EngineCore",
]
sum_a = mod.extract_crash_summary("\n".join(case_a_lines), max_lines=25)
assert "cudaErrorUnsupportedPtxVersion" in sum_a, f"Case A must surface EngineCore root cause:\n{sum_a}"
assert "Engine core initialization failed" not in sum_a, f"Case A must NOT select MainProcess wrapper:\n{sum_a}"
assert "wait_for_engine_startup" not in sum_a, f"Case A must NOT leak MainProcess wrapper traceback frames:\n{sum_a}"

# Case B: 80-line Python 3.13 traceback with ~~~~^^^ caret lines ending in cudaErrorUnsupportedPtxVersion
case_b_lines = ["Traceback (most recent call last):"]
for i in range(1, 27):
    case_b_lines.append(f'  File "/tmp/colab-gpu-vllm-venv/lib/python3.13/site-packages/vllm/mod_{i}.py", line {100 + i}, in fn_{i}')
    case_b_lines.append(f"    result = call_next_layer_{i}(x, y)")
    case_b_lines.append("             ~~~~~~~~~~~~~~~~~~~^^^^^^")
case_b_lines.append("torch.AcceleratorError: CUDA error: the provided PTX was compiled with an unsupported toolchain (cudaErrorUnsupportedPtxVersion)")
assert len(case_b_lines) == 80, len(case_b_lines)
sum_b = mod.extract_crash_summary("\n".join(case_b_lines), max_lines=25)
assert "Traceback (most recent call last):" in sum_b, f"Case B must keep Traceback header:\n{sum_b}"
assert "..." in sum_b, f"Case B must apply head+...+tail truncation:\n{sum_b}"
assert "cudaErrorUnsupportedPtxVersion" in sum_b, f"Case B must preserve bottom exception line:\n{sum_b}"
assert len(sum_b.splitlines()) <= 25, f"Case B must respect max_lines=25: {len(sum_b.splitlines())}"
PY

# --- Defect 3 Proof: assign timeouts & COLAB_CLI_ASSIGN_RETRIES=0 ---
PYTHONDONTWRITEBYTECODE=1 python3 - "$cli" <<'PY'
import importlib.machinery, importlib.util, sys
loader = importlib.machinery.SourceFileLoader("colab_gpu_d3", sys.argv[1])
spec = importlib.util.spec_from_loader("colab_gpu_d3", loader)
mod = importlib.util.module_from_spec(spec)
loader.exec_module(mod)
assert mod.ASSIGN_ATTEMPT_TIMEOUT_AUTO_S > mod.ASSIGN_REQUEST_TIMEOUT_AUTO_S + 15, (mod.ASSIGN_ATTEMPT_TIMEOUT_AUTO_S, mod.ASSIGN_REQUEST_TIMEOUT_AUTO_S)
assert mod.ASSIGN_ATTEMPT_TIMEOUT_SINGLE_S > mod.ASSIGN_REQUEST_TIMEOUT_SINGLE_S + 15, (mod.ASSIGN_ATTEMPT_TIMEOUT_SINGLE_S, mod.ASSIGN_REQUEST_TIMEOUT_SINGLE_S)
assert mod.ASSIGN_ATTEMPT_TIMEOUT_SINGLE_S >= 90, mod.ASSIGN_ATTEMPT_TIMEOUT_SINGLE_S
PY

# Single GPU 503 -> passes COLAB_CLI_ASSIGN_RETRIES=0 and COLAB_CLI_REQUEST_TIMEOUT=75, records "503" (not "timeout")
D3_LOG_SINGLE="$tmp/d3-single.log"
rm -f "$STATE/gpu-busy.json"
if STUB_LOG="$D3_LOG_SINGLE" STUB_BUSY_GPUS="G4" COLAB_GPU_CONFIG_DIR="$CFG" COLAB_GPU_STATE_DIR="$STATE" COLAB_GPU_COLAB_BIN="$STUB/colab" COLAB_GPU_SSH_BIN="$STUB/ssh" "$cli" up --recipe qwen4-fp8 --gpu G4 --port 18111 --no-wait --json >/dev/null 2>&1; then
    fail "Defect 3: expected G4 503 failure"
fi
grep -q "^NEW_ENV retries=0 req_timeout=75 " "$D3_LOG_SINGLE" || fail "Defect 3: single GPU must pass retries=0 req_timeout=75: $(cat "$D3_LOG_SINGLE")"
[ "$(jq -r '.G4.reason' "$STATE/gpu-busy.json")" = "503" ] || fail "Defect 3: gpu-busy.json must record '503' (not timeout): $(cat "$STATE/gpu-busy.json")"

# AUTO GPU failover -> passes COLAB_CLI_ASSIGN_RETRIES=0 and COLAB_CLI_REQUEST_TIMEOUT=60
D3_LOG_AUTO="$tmp/d3-auto.log"
STUB_LOG="$D3_LOG_AUTO" STUB_BUSY_GPUS="G4" COLAB_GPU_CONFIG_DIR="$CFG" COLAB_GPU_STATE_DIR="$STATE" COLAB_GPU_COLAB_BIN="$STUB/colab" COLAB_GPU_SSH_BIN="$STUB/ssh" "$cli" up --recipe qwen4-fp8 --gpu AUTO --port 18112 --no-wait --json >/dev/null
grep -q "^NEW_ENV retries=0 req_timeout=60 " "$D3_LOG_AUTO" || fail "Defect 3: AUTO GPU must pass retries=0 req_timeout=60: $(cat "$D3_LOG_AUTO")"
[ "$(jq -r '.G4.reason' "$STATE/gpu-busy.json")" = "503" ] || fail "Defect 3: AUTO 503 must record '503' in gpu-busy.json: $(cat "$STATE/gpu-busy.json")"
run_cli down --all --json >/dev/null

# --- Defect 4 Proof: accurate vLLM nightly version claim (0.35.0rc1.dev+, parser-verified, never claiming nightly >= 0.36) ---
recs_d45=$(run_cli recipes --json)
jq -e '.recipes[] | select(.name == "qwen4-fp8") | (.notes | contains("0.35.0rc1.dev+") and contains("qwen4"))' <<<"$recs_d45" >/dev/null || fail "Defect 4: qwen4-fp8 notes missing accurate 0.35.0rc1.dev+ / parser note"
jq -e '.recipes[] | select(.name == "qwen4-bf16") | (.notes | contains("0.35.0rc1.dev+") and contains("qwen4"))' <<<"$recs_d45" >/dev/null || fail "Defect 4: qwen4-bf16 notes missing accurate 0.35.0rc1.dev+ / parser note"
if grep -rnE "nightly\s*>=\s*0\.36|vLLM\s*>=\s*0\.36" "$root/plugins/colab-gpu"; then
    fail "Defect 4: found inaccurate 'nightly >= 0.36' claim in plugins/colab-gpu"
fi

# --- Defect 5 Proof: accurate checkpoint download size (56 GiB for FP8, 114 GiB for BF16) ---
jq -e '.recipes[] | select(.name == "qwen4-fp8") | (.checkpoint_gb == 56) and (.default_drive_cache == false) and (.description | contains("56 GiB")) and (.notes | contains("56 GiB"))' <<<"$recs_d45" >/dev/null || fail "Defect 5: qwen4-fp8 checkpoint_gb/56 GiB check failed"
jq -e '.recipes[] | select(.name == "qwen4-bf16") | (.checkpoint_gb == 114) and (.default_drive_cache == false) and (.description | contains("114 GiB")) and (.notes | contains("114 GiB"))' <<<"$recs_d45" >/dev/null || fail "Defect 5: qwen4-bf16 checkpoint_gb/114 GiB check failed"

# --- Defect 6 Proof: large checkpoints skip global drive_cache=true unless --drive-cache is passed ---
run_cli config set drive_cache=true >/dev/null

# 6a. qwen4-fp8 skips global drive_cache=true
d6_q4=$(run_cli up --recipe qwen4-fp8 --gpu G4 --dry-run --json)
[ "$(jq -r '.drive_cache' <<<"$d6_q4")" = "false" ] || fail "Defect 6: qwen4-fp8 must skip global drive_cache=true: $d6_q4"
if jq -r '.remote_script' <<<"$d6_q4" | grep -q "HF_HOME=/content/drive"; then
    fail "Defect 6: qwen4-fp8 remote_script must NOT mount HF_HOME=/content/drive when skipped"
fi
jq -e '.drive_cache_notice | contains("56 GiB")' <<<"$d6_q4" >/dev/null || fail "Defect 6: qwen4-fp8 drive_cache_notice must cite 56 GiB: $d6_q4"

# 6b. qwen4-fp8 with explicit --drive-cache enables it and emits Drive FUSE/quota warning
d6_q4_force=$(run_cli up --recipe qwen4-fp8 --gpu G4 --drive-cache --dry-run --json)
[ "$(jq -r '.drive_cache' <<<"$d6_q4_force")" = "true" ] || fail "Defect 6: --drive-cache override must enable drive_cache: $d6_q4_force"
jq -r '.remote_script' <<<"$d6_q4_force" | grep -q "HF_HOME=/content/drive" || fail "Defect 6: --drive-cache override must set HF_HOME=/content/drive"
jq -e '.drive_cache_notice | contains("FUSE") and contains("quota")' <<<"$d6_q4_force" >/dev/null || fail "Defect 6: --drive-cache override must warn about Drive FUSE/quota: $d6_q4_force"

# 6c. standard vllm recipe STILL inherits global drive_cache=true
d6_vllm=$(run_cli up --recipe vllm --gpu G4 --dry-run --json)
[ "$(jq -r '.drive_cache' <<<"$d6_vllm")" = "true" ] || fail "Defect 6: generic vllm recipe must still inherit global drive_cache=true: $d6_vllm"
jq -r '.remote_script' <<<"$d6_vllm" | grep -q "HF_HOME=/content/drive" || fail "Defect 6: generic vllm recipe must set HF_HOME=/content/drive when config drive_cache=true"

run_cli config set drive_cache=false >/dev/null

# ============================================================================
# 14. Budget Guardrails (CU / Time Auto-Stop)
# ============================================================================

# 14a. Config defaults & clamping (max_runtime_min: 0..1440, default 120; max_cu: 0..500, default 20.0)
[ "$(run_cli config get max_runtime_min)" = "120" ] || fail "default max_runtime_min should be 120"
[ "$(run_cli config get max_cu)" = "20.0" ] || fail "default max_cu should be 20.0"

run_cli config set max_runtime_min=-5 >/dev/null
[ "$(run_cli config get max_runtime_min)" = "0" ] || fail "max_runtime_min should clamp min to 0"
run_cli config set max_runtime_min=9999 >/dev/null
[ "$(run_cli config get max_runtime_min)" = "1440" ] || fail "max_runtime_min should clamp max to 1440"
for bad_rt in notanumber nan inf; do
    if run_cli config set "max_runtime_min=$bad_rt" >/dev/null 2>&1; then
        fail "max_runtime_min should reject invalid value: $bad_rt"
    fi
done

run_cli config set max_cu=-5 >/dev/null
[ "$(run_cli config get max_cu)" = "0.0" ] || fail "max_cu should clamp min to 0.0"
run_cli config set max_cu=9999 >/dev/null
[ "$(run_cli config get max_cu)" = "500.0" ] || fail "max_cu should clamp max to 500.0"
for bad_cu in notanumber nan inf; do
    if run_cli config set "max_cu=$bad_cu" >/dev/null 2>&1; then
        fail "max_cu should reject invalid value: $bad_cu"
    fi
done

run_cli config set max_runtime_min=120 >/dev/null
run_cli config set max_cu=20.0 >/dev/null

# 14b. up --dry-run --json with budget flags vs unlimited (0)
bg_dry=$(run_cli up --recipe qwen4-fp8 --gpu G4 --max-runtime-min 30 --max-cu 5 --dry-run --json)
jq -e '.max_runtime_min == 30 and .max_cu == 5.0' <<<"$bg_dry" >/dev/null || fail "dry-run budget fields mismatch: $bg_dry"
bg_rscript=$(jq -r '.remote_script' <<<"$bg_dry")
printf '%s\n' "$bg_rscript" > "$tmp/bg-dry.sh"
bash -n "$tmp/bg-dry.sh" || fail "budget dry-run remote_script failed bash -n"
grep -q "sleep 1860" <<<"$bg_rscript" || fail "dry-run --max-runtime-min 30 remote_script must contain 'sleep 1860' (30*60+60)"
grep -q 'SERVER_PID=\$\$' <<<"$bg_rscript" || fail "dry-run --max-runtime-min 30 remote_script missing SERVER_PID safety timer"

bg_zero_dry=$(run_cli up --recipe qwen4-fp8 --gpu G4 --max-runtime-min 0 --max-cu 0 --dry-run --json)
jq -e '.max_runtime_min == 0 and .max_cu == 0.0' <<<"$bg_zero_dry" >/dev/null || fail "dry-run unlimited budget fields mismatch: $bg_zero_dry"
bg_zero_script=$(jq -r '.remote_script' <<<"$bg_zero_dry")
if grep -q 'SERVER_PID=\$\$' <<<"$bg_zero_script" || grep -q "sleep [0-9]" <<<"$bg_zero_script"; then
    fail "unlimited (--max-runtime-min 0 --max-cu 0) remote_script must NOT emit safety timer"
fi

# Live up with --max-runtime-min 0 --max-cu 0 spawns NO _guard process
bg_zero_up=$(run_cli up --recipe qwen4-fp8 --gpu G4 --session guard-off --port 18119 --max-runtime-min 0 --max-cu 0 --no-wait --json)
jq -e '.max_runtime_min == 0 and .max_cu == 0.0 and .guard_pid == null' <<<"$bg_zero_up" >/dev/null || fail "unlimited up must not spawn _guard: $bg_zero_up"
bg_zero_st=$(run_cli status guard-off --local --json)
jq -e '.active[0].max_runtime_min == 0 and .active[0].remaining_min == null and .active[0].max_cu == 0.0 and .active[0].remaining_cu == null and .active[0].guard_pid == null and .active[0].guard_alive == false' <<<"$bg_zero_st" >/dev/null || fail "status --json for unlimited session mismatch: $bg_zero_st"
run_cli down guard-off --json >/dev/null

# 14c. status --json exposes budget fields & manual down kills guard_pid (no orphan process)
bg_life_up=$(run_cli up --recipe qwen4-fp8 --gpu G4 --session guard-life --port 18120 --max-runtime-min 45 --max-cu 12.5 --no-wait --json)
life_gpid=$(jq -r '.guard_pid' <<<"$bg_life_up")
[ -n "$life_gpid" ] && [ "$life_gpid" != "null" ] && [ "$life_gpid" -gt 0 ] || fail "up with budget limits must spawn _guard: $bg_life_up"
kill -0 "$life_gpid" 2>/dev/null || fail "guard_pid $life_gpid is not alive right after up"

bg_life_st=$(run_cli status guard-life --local --json)
jq -e --argjson gpid "$life_gpid" '
  .active[0].elapsed_min >= 0 and
  .active[0].max_runtime_min == 45 and
  (.active[0].remaining_min > 0 and .active[0].remaining_min <= 45) and
  .active[0].max_cu == 12.5 and
  .active[0].est_cu_spent >= 0 and
  (.active[0].remaining_cu >= 0 and .active[0].remaining_cu <= 12.5) and
  .active[0].guard_pid == $gpid and
  .active[0].guard_alive == true
' <<<"$bg_life_st" >/dev/null || fail "status --json budget fields mismatch: $bg_life_st"

run_cli down guard-life --json >/dev/null
sleep 0.1
if kill -0 "$life_gpid" 2>/dev/null; then
    fail "manual down left orphan guard_pid $life_gpid alive!"
fi

# 14d. _guard auto-stop on max_runtime_min
rt_up=$(run_cli up --recipe qwen4-fp8 --gpu G4 --session guard-rt --port 18121 --max-runtime-min 0 --max-cu 0 --no-wait --json)
rt_tun_pid=$(jq -r '.tunnel_pid' <<<"$rt_up")
jq -e '.models | has("colab-guard-rt")' "$USER_RELAY" >/dev/null || fail "expected colab-guard-rt in relay config before guard auto-stop"

# Backdate started_at and set max_runtime_min=1 on guard-rt session state
PYTHONDONTWRITEBYTECODE=1 python3 - "$STATE/sessions/guard-rt.json" "$STATE/active.json" <<'PY'
import json, pathlib, sys
for p_str in sys.argv[1:]:
    p = pathlib.Path(p_str)
    data = json.loads(p.read_text(encoding="utf-8"))
    data["started_at"] = "2020-01-01T00:00:00Z"
    data["max_runtime_min"] = 1
    data["max_cu"] = 0.0
    p.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
PY

GUARD_RT_LOG="$tmp/guard-rt-stub.log"
: > "$GUARD_RT_LOG"
STUB_LOG="$GUARD_RT_LOG" \
COLAB_GPU_CONFIG_DIR="$CFG" \
COLAB_GPU_STATE_DIR="$STATE" \
COLAB_GPU_COLAB_BIN="$STUB/colab" \
COLAB_GPU_SSH_BIN="$STUB/ssh" \
"$cli" _guard --session guard-rt --poll-interval 0.2 || fail "_guard max_runtime_min exited non-zero"

grep -q "stop -s guard-rt" "$GUARD_RT_LOG" || fail "_guard max_runtime_min did not call colab stop -s guard-rt: $(cat "$GUARD_RT_LOG")"
if kill -0 "$rt_tun_pid" 2>/dev/null; then
    fail "_guard max_runtime_min left tunnel pid $rt_tun_pid alive"
fi
[ ! -e "$STATE/sessions/guard-rt.json" ] || fail "_guard max_runtime_min did not remove session state"
jq -e '(.models | has("colab-guard-rt") | not) and (.models | has("deepseek-41-flash")) and (.models | has("mistral-nano"))' "$USER_RELAY" >/dev/null || fail "_guard max_runtime_min did not clean colab-guard-rt from relay config: $(cat "$USER_RELAY")"
[ -f "$STATE/logs/guard-rt-guard.log" ] || fail "_guard max_runtime_min did not write guard log"
grep -q "max_runtime_min reached" "$STATE/logs/guard-rt-guard.log" || fail "guard-rt log missing max_runtime_min reached: $(cat "$STATE/logs/guard-rt-guard.log")"
jq -s -e '[.[] | select(.session == "guard-rt")] | last | .status == "stopped" and (.stop_reason | contains("max_runtime_min reached"))' "$STATE/history.jsonl" >/dev/null || fail "history.jsonl missing max_runtime_min stop_reason: $(tail -n 3 "$STATE/history.jsonl")"

# 14e. _guard auto-stop on max_cu (balance drop exceeding max_cu)
cu_up=$(run_cli up --recipe qwen4-fp8 --gpu G4 --session guard-cu --port 18122 --max-runtime-min 0 --max-cu 0 --no-wait --json)
cu_tun_pid=$(jq -r '.tunnel_pid' <<<"$cu_up")
jq -e '.models | has("colab-guard-cu")' "$USER_RELAY" >/dev/null || fail "expected colab-guard-cu in relay config before guard auto-stop"

PYTHONDONTWRITEBYTECODE=1 python3 - "$STATE/sessions/guard-cu.json" "$STATE/active.json" <<'PY'
import json, pathlib, sys
for p_str in sys.argv[1:]:
    p = pathlib.Path(p_str)
    data = json.loads(p.read_text(encoding="utf-8"))
    data["max_runtime_min"] = 0
    data["max_cu"] = 5.0
    data["start_balance_cu"] = 2000.0
    p.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
PY

GUARD_CU_USAGE="$tmp/guard-cu-usage.txt"
cat > "$GUARD_CU_USAGE" <<'EOF'
Current balance: 1990.00 compute units
Usage rate: 10.00/hr
Active assignments: 1
EOF

GUARD_CU_LOG="$tmp/guard-cu-stub.log"
: > "$GUARD_CU_LOG"
STUB_LOG="$GUARD_CU_LOG" \
STUB_USAGE_STDOUT_FILE="$GUARD_CU_USAGE" \
COLAB_GPU_CONFIG_DIR="$CFG" \
COLAB_GPU_STATE_DIR="$STATE" \
COLAB_GPU_COLAB_BIN="$STUB/colab" \
COLAB_GPU_SSH_BIN="$STUB/ssh" \
"$cli" _guard --session guard-cu --poll-interval 0.2 || fail "_guard max_cu (balance drop) exited non-zero"

grep -q "stop -s guard-cu" "$GUARD_CU_LOG" || fail "_guard max_cu did not call colab stop -s guard-cu: $(cat "$GUARD_CU_LOG")"
if kill -0 "$cu_tun_pid" 2>/dev/null; then
    fail "_guard max_cu left tunnel pid $cu_tun_pid alive"
fi
[ ! -e "$STATE/sessions/guard-cu.json" ] || fail "_guard max_cu did not remove session state"
jq -e '(.models | has("colab-guard-cu") | not) and (.models | has("deepseek-41-flash")) and (.models | has("mistral-nano"))' "$USER_RELAY" >/dev/null || fail "_guard max_cu did not clean colab-guard-cu from relay config: $(cat "$USER_RELAY")"
[ -f "$STATE/logs/guard-cu-guard.log" ] || fail "_guard max_cu did not write guard log"
grep -q "max_cu reached" "$STATE/logs/guard-cu-guard.log" || fail "guard-cu log missing max_cu reached: $(cat "$STATE/logs/guard-cu-guard.log")"
jq -s -e '[.[] | select(.session == "guard-cu")] | last | .status == "stopped" and (.stop_reason | contains("max_cu reached"))' "$STATE/history.jsonl" >/dev/null || fail "history.jsonl missing max_cu stop_reason: $(tail -n 3 "$STATE/history.jsonl")"

# 14f. _guard auto-stop on max_cu via burn-rate estimate (balance unchanged / multi-assignment)
rate_up=$(run_cli up --recipe qwen4-fp8 --gpu H100 --session guard-rate --port 18123 --max-runtime-min 0 --max-cu 0 --no-wait --json)
PYTHONDONTWRITEBYTECODE=1 python3 - "$STATE/sessions/guard-rate.json" "$STATE/active.json" <<'PY'
import json, pathlib, sys
from datetime import datetime, timedelta, timezone
backdated = (datetime.now(timezone.utc) - timedelta(minutes=35)).strftime("%Y-%m-%dT%H:%M:%SZ")
for p_str in sys.argv[1:]:
    p = pathlib.Path(p_str)
    data = json.loads(p.read_text(encoding="utf-8"))
    data["started_at"] = backdated
    data["max_runtime_min"] = 0
    data["max_cu"] = 5.0
    data["start_balance_cu"] = 2000.0
    p.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
PY

GUARD_RATE_USAGE="$tmp/guard-rate-usage.txt"
cat > "$GUARD_RATE_USAGE" <<'EOF'
Current balance: 2000.00 compute units
Usage rate: 12.00/hr
Active assignments: 2
EOF

GUARD_RATE_LOG="$tmp/guard-rate-stub.log"
: > "$GUARD_RATE_LOG"
STUB_LOG="$GUARD_RATE_LOG" \
STUB_USAGE_STDOUT_FILE="$GUARD_RATE_USAGE" \
COLAB_GPU_CONFIG_DIR="$CFG" \
COLAB_GPU_STATE_DIR="$STATE" \
COLAB_GPU_COLAB_BIN="$STUB/colab" \
COLAB_GPU_SSH_BIN="$STUB/ssh" \
"$cli" _guard --session guard-rate --poll-interval 0.2 || fail "_guard max_cu (burn rate) exited non-zero"

grep -q "stop -s guard-rate" "$GUARD_RATE_LOG" || fail "_guard burn-rate max_cu did not call colab stop: $(cat "$GUARD_RATE_LOG")"
[ ! -e "$STATE/sessions/guard-rate.json" ] || fail "_guard burn-rate max_cu did not remove session state"
jq -e '(.models | has("colab-guard-rate") | not) and (.models | has("deepseek-41-flash"))' "$USER_RELAY" >/dev/null || fail "_guard burn-rate max_cu did not clean relay config"
grep -q "max_cu reached" "$STATE/logs/guard-rate-guard.log" || fail "guard-rate log missing max_cu reached"
jq -s -e '[.[] | select(.session == "guard-rate")] | last | .status == "stopped" and (.stop_reason | contains("max_cu reached"))' "$STATE/history.jsonl" >/dev/null || fail "history.jsonl missing burn-rate max_cu stop_reason"

# ============================================================================
# 15. Anti-Abuse Hard-Stop, Safe Retry Limits, Backoff, 412, Orphan Recovery, Attach
# ============================================================================

# 15a. Anti-abuse immediate hard-stop (Case A: outcome: 5 in colab.log + generic 503 on stderr)
ABUSE_CNT="$tmp/abuse-a.cnt"
rm -f "$ABUSE_CNT" "$COLAB_CLI_CFG/colab.log"
printf 'prior benign log line\n' > "$COLAB_CLI_CFG/colab.log"
if abuse_a_out=$(
    STUB_NEW_COUNT_FILE="$ABUSE_CNT" \
    STUB_NEW_APPEND_LOG='{"outcome": 5, "reason": "blocked"}' \
    STUB_NEW_ERR_TEXT="HTTP 503 Service Unavailable: capacity busy" \
    run_cli up --recipe qwen4-fp8 --gpu G4 --port 18130 --wait-gpu --wait-interval 1 --wait-max-min 1 --no-wait --json 2>&1
); then
    fail "15a Case A: expected anti-abuse outcome=5 to abort immediately, got: $abuse_a_out"
fi
[ "$(cat "$ABUSE_CNT")" = "1" ] || fail "15a Case A: expected exactly 1 assign attempt (zero second attempt), got $(cat "$ABUSE_CNT" 2>/dev/null || echo missing)"
grep -qi "anti-abuse" <<<"$abuse_a_out" || fail "15a Case A: expected anti-abuse error message, got: $abuse_a_out"
grep -q "outcome=5" <<<"$abuse_a_out" || fail "15a Case A: expected outcome=5 in error message, got: $abuse_a_out"
rm -f "$COLAB_CLI_CFG/colab.log"

# 15a Case B: DENYLISTED / usage limits / 429 on stderr -> immediate abort after 1 attempt
for abuse_err in \
    "HTTP 503 Service Unavailable: DENYLISTED" \
    "Cannot connect to GPU backend due to usage limits in Colab." \
    "HTTP 429 Too Many Requests"
do
    ABUSE_B_CNT="$tmp/abuse-b.cnt"
    rm -f "$ABUSE_B_CNT"
    if abuse_b_out=$(
        STUB_NEW_COUNT_FILE="$ABUSE_B_CNT" \
        STUB_NEW_ERR_TEXT="$abuse_err" \
        run_cli up --recipe qwen4-fp8 --gpu G4 --port 18130 --wait-gpu --wait-interval 1 --wait-max-min 1 --no-wait --json 2>&1
    ); then
        fail "15a Case B: expected immediate abort for '$abuse_err', got: $abuse_b_out"
    fi
    [ "$(cat "$ABUSE_B_CNT")" = "1" ] || fail "15a Case B: expected 1 attempt for '$abuse_err', got $(cat "$ABUSE_B_CNT" 2>/dev/null || echo missing)"
    grep -q "do NOT retry" <<<"$abuse_b_out" || fail "15a Case B: expected clear anti-abuse/do-not-retry message for '$abuse_err', got: $abuse_b_out"
done

# 15b. wait_max_attempts cap: always-503 stops after exact 3 attempts with attach/anti-abuse message
CAP_CNT="$tmp/cap-attempts.cnt"
rm -f "$CAP_CNT"
if cap_out=$(
    STUB_NEW_COUNT_FILE="$CAP_CNT" \
    STUB_NEW_ERR_TEXT="HTTP 503 Service Unavailable: no free G4 capacity" \
    run_cli up --recipe qwen4-fp8 --gpu G4 --port 18131 --wait-gpu --wait-interval 0.1 --wait-max-min 5 --wait-max-attempts 3 --no-wait --json 2>&1
); then
    fail "15b: expected --wait-max-attempts 3 to abort after 3 attempts, got: $cap_out"
fi
[ "$(cat "$CAP_CNT")" = "3" ] || fail "15b: expected exact assign call count 3, got $(cat "$CAP_CNT" 2>/dev/null || echo missing)"
grep -q "attach" <<<"$cap_out" || fail "15b: abort message must mention attach: $cap_out"
grep -qi "anti-abuse" <<<"$cap_out" || fail "15b: abort message must mention anti-abuse: $cap_out"

# 15c. Progressive backoff (compute_wait_backoff_s) with COLAB_GPU_TEST_NO_BACKOFF unset
env -u COLAB_GPU_TEST_NO_BACKOFF PYTHONDONTWRITEBYTECODE=1 python3 - "$cli" <<'PY'
import importlib.machinery, importlib.util, os, sys

assert "COLAB_GPU_TEST_NO_BACKOFF" not in os.environ
loader = importlib.machinery.SourceFileLoader("colab_gpu_backoff", sys.argv[1])
spec = importlib.util.spec_from_loader("colab_gpu_backoff", loader)
mod = importlib.util.module_from_spec(spec)
loader.exec_module(mod)

# Deterministic scaling verification (jitter fixed to 1.0)
orig_uniform = mod.random.uniform
mod.random.uniform = lambda a, b: 1.0
try:
    assert mod.compute_wait_backoff_s(180, 1) == 180.0
    assert mod.compute_wait_backoff_s(180, 2) == 270.0
    assert mod.compute_wait_backoff_s(180, 3) == 360.0
    assert mod.compute_wait_backoff_s(180, 5) == 540.0
    # 600s cap verified (300 * 2.0 = 600, 300 * 3.0 = 900 -> capped at 600)
    assert mod.compute_wait_backoff_s(300, 1) == 300.0
    assert mod.compute_wait_backoff_s(300, 2) == 450.0
    assert mod.compute_wait_backoff_s(300, 3) == 600.0
    assert mod.compute_wait_backoff_s(300, 5) == 600.0
finally:
    mod.random.uniform = orig_uniform

# Live jitter bounds (±20%) across multiple samples
expected_scaled = {1: 180.0, 2: 270.0, 3: 360.0, 5: 540.0}
for rnd, sc in expected_scaled.items():
    for _ in range(10):
        v = mod.compute_wait_backoff_s(180, rnd)
        assert sc * 0.8 - 1e-6 <= v <= sc * 1.2 + 1e-6, (rnd, v, sc)
for _ in range(10):
    v_cap = mod.compute_wait_backoff_s(300, 5)
    assert 600.0 * 0.8 - 1e-6 <= v_cap <= 600.0 * 1.2 + 1e-6, v_cap

# Also confirm 412 is never classified as a retryable capacity error
assert mod.classify_capacity_error(1, "HTTP 412 Precondition Failed: too many assignments") is None
PY

# 15d. 412 Precondition Failed: no blind retry when no late-booted orphan appears
CNT_412="$tmp/err412.cnt"
rm -f "$CNT_412"
if out_412=$(
    STUB_NEW_COUNT_FILE="$CNT_412" \
    STUB_NEW_ERR_TEXT="HTTP 412 Precondition Failed: too many assignments" \
    STUB_SESSIONS_STDOUT="No active sessions" \
    run_cli up --recipe qwen4-fp8 --gpu G4 --port 18132 --wait-gpu --wait-interval 1 --wait-max-min 1 --no-wait --json 2>&1
); then
    fail "15d: expected HTTP 412 to fail without retrying, got: $out_412"
fi
[ "$(cat "$CNT_412")" = "1" ] || fail "15d: HTTP 412 must NOT blindly retry (expected 1 attempt, got $(cat "$CNT_412" 2>/dev/null || echo missing))"
grep -q "412" <<<"$out_412" || fail "15d: expected 412 in error output: $out_412"
grep -q "attach" <<<"$out_412" || fail "15d: expected attach hint in 412 error output: $out_412"

# 15e. Post-503 [?] orphan reconciliation: claims late-booted G4, writes sessions.json (0600), no 2nd colab new, syncs relay
ORPHAN_CNT="$tmp/orphan-rec.cnt"
ORPHAN_SESS_FILE="$tmp/orphan-rec-sessions.txt"
rm -f "$ORPHAN_CNT" "$COLAB_CLI_CFG/sessions.json"
printf 'No active sessions\n' > "$ORPHAN_SESS_FILE"

orphan_up=$(
    STUB_NEW_COUNT_FILE="$ORPHAN_CNT" \
    STUB_NEW_ERR_TEXT="HTTP 503 Service Unavailable: backend transient error" \
    STUB_SESSIONS_STDOUT_FILE="$ORPHAN_SESS_FILE" \
    STUB_NEW_WRITE_SESSIONS_LINE="[?] gpu-g4-s-late123 | Hardware: G4 | Shape: Standard | Variant: GPU | Status: running" \
    run_cli up --recipe qwen4-fp8 --gpu G4 --port 18133 --no-wait --json
)
jq -e '.recovered_orphan == true and .endpoint == "gpu-g4-s-late123" and .gpu == "G4" and .session == "qwen4-fp8-g4" and .relay_sync.synced == true' <<<"$orphan_up" >/dev/null || fail "15e: post-503 orphan recovery JSON mismatch: $orphan_up"
[ "$(cat "$ORPHAN_CNT")" = "1" ] || fail "15e: must NOT call colab new a second time (expected 1, got $(cat "$ORPHAN_CNT" 2>/dev/null || echo missing))"
[ -f "$COLAB_CLI_CFG/sessions.json" ] || fail "15e: expected $COLAB_CLI_CFG/sessions.json to be written"
sess_perm=$(python3 -c 'import os,sys; print(oct(os.stat(sys.argv[1]).st_mode & 0o777)[2:])' "$COLAB_CLI_CFG/sessions.json")
[ "$sess_perm" = "600" ] || fail "15e: sessions.json permissions must be 600, got $sess_perm"
jq -e '.["qwen4-fp8-g4"].endpoint == "gpu-g4-s-late123" and .["qwen4-fp8-g4"].accelerator == "G4"' "$COLAB_CLI_CFG/sessions.json" >/dev/null || fail "15e: sessions.json entry mismatch: $(cat "$COLAB_CLI_CFG/sessions.json")"
jq -e '.models | has("colab-qwen4-fp8-g4")' "$USER_RELAY" >/dev/null || fail "15e: relay config not synced after orphan recovery: $(cat "$USER_RELAY")"
run_cli down --all --json >/dev/null

# 15f. colab-gpu attach: 0 unmanaged, 2 unmanaged, 1 auto-picked, explicit <endpoint>, pre-ready failure keeps VM alive, symlink refusal
# 15f-1. 0 unmanaged sessions -> non-zero with colab.research.google.com instructions, zero colab new calls
ATT0_CNT="$tmp/att0.cnt"
rm -f "$ATT0_CNT"
if att0_out=$(
    STUB_NEW_COUNT_FILE="$ATT0_CNT" \
    STUB_SESSIONS_STDOUT="No active sessions" \
    run_cli attach --recipe qwen4-fp8 --port 18134 --no-wait --json 2>&1
); then
    fail "15f-1: expected attach with 0 unmanaged sessions to fail, got: $att0_out"
fi
[ ! -f "$ATT0_CNT" ] || fail "15f-1: attach must NEVER call colab new (got $(cat "$ATT0_CNT"))"
grep -q "colab.research.google.com" <<<"$att0_out" || fail "15f-1: error must mention colab.research.google.com: $att0_out"

# 15f-2. 2 unmanaged sessions -> non-zero listing both endpoints, zero colab new calls
ATT2_SESS="$tmp/att2-sessions.txt"
cat > "$ATT2_SESS" <<'EOF'
[?] gpu-g4-s-aaa111 | Hardware: G4 | Shape: Standard | Variant: GPU | Status: running
[?] gpu-h100-s-bbb222 | Hardware: H100 | Shape: Standard | Variant: GPU | Status: running
EOF
ATT2_CNT="$tmp/att2.cnt"
rm -f "$ATT2_CNT"
if att2_out=$(
    STUB_NEW_COUNT_FILE="$ATT2_CNT" \
    STUB_SESSIONS_STDOUT_FILE="$ATT2_SESS" \
    run_cli attach --recipe qwen4-fp8 --port 18134 --no-wait --json 2>&1
); then
    fail "15f-2: expected attach with 2 unmanaged sessions to fail, got: $att2_out"
fi
[ ! -f "$ATT2_CNT" ] || fail "15f-2: attach must NEVER call colab new (got $(cat "$ATT2_CNT"))"
grep -q "gpu-g4-s-aaa111" <<<"$att2_out" || fail "15f-2: error must list first endpoint gpu-g4-s-aaa111: $att2_out"
grep -q "gpu-h100-s-bbb222" <<<"$att2_out" || fail "15f-2: error must list second endpoint gpu-h100-s-bbb222: $att2_out"

# 15f-3. 1 unmanaged [?] GPU session (auto-picked without positional arg)
ATT1_CNT="$tmp/att1.cnt"
rm -f "$ATT1_CNT" "$COLAB_CLI_CFG/sessions.json"
att1_json=$(
    STUB_NEW_COUNT_FILE="$ATT1_CNT" \
    STUB_SESSIONS_STDOUT="[?] gpu-g4-s-auto777 | Hardware: G4 | Shape: Standard | Variant: GPU | Status: running" \
    run_cli attach --recipe qwen4-fp8 --port 18134 --no-wait --json
)
[ ! -f "$ATT1_CNT" ] || fail "15f-3: attach auto-pick must NEVER call colab new (got $(cat "$ATT1_CNT"))"
jq -e '.attached == true and .endpoint == "gpu-g4-s-auto777" and .gpu == "G4" and .session == "qwen4-fp8-g4" and .relay_sync.synced == true' <<<"$att1_json" >/dev/null || fail "15f-3: attach auto-pick JSON mismatch: $att1_json"
att1_perm=$(python3 -c 'import os,sys; print(oct(os.stat(sys.argv[1]).st_mode & 0o777)[2:])' "$COLAB_CLI_CFG/sessions.json")
[ "$att1_perm" = "600" ] || fail "15f-3: sessions.json permissions must be 600, got $att1_perm"
jq -e '.["qwen4-fp8-g4"].endpoint == "gpu-g4-s-auto777"' "$COLAB_CLI_CFG/sessions.json" >/dev/null || fail "15f-3: sessions.json missing gpu-g4-s-auto777: $(cat "$COLAB_CLI_CFG/sessions.json")"
jq -e '.models | has("colab-qwen4-fp8-g4")' "$USER_RELAY" >/dev/null || fail "15f-3: relay not synced after attach auto-pick: $(cat "$USER_RELAY")"
run_cli down --all --json >/dev/null

# 15f-4. Explicit <endpoint> arg picks target out of 2 unmanaged sessions
ATT_EXP_CNT="$tmp/att-exp.cnt"
rm -f "$ATT_EXP_CNT" "$COLAB_CLI_CFG/sessions.json"
att_exp_json=$(
    STUB_NEW_COUNT_FILE="$ATT_EXP_CNT" \
    STUB_SESSIONS_STDOUT_FILE="$ATT2_SESS" \
    run_cli attach gpu-h100-s-bbb222 --recipe qwen4-fp8 --port 18135 --no-wait --json
)
[ ! -f "$ATT_EXP_CNT" ] || fail "15f-4: explicit attach must NEVER call colab new (got $(cat "$ATT_EXP_CNT"))"
jq -e '.attached == true and .endpoint == "gpu-h100-s-bbb222" and .gpu == "H100" and .session == "qwen4-fp8-h100" and .relay_sync.synced == true' <<<"$att_exp_json" >/dev/null || fail "15f-4: explicit attach JSON mismatch: $att_exp_json"
att_exp_perm=$(python3 -c 'import os,sys; print(oct(os.stat(sys.argv[1]).st_mode & 0o777)[2:])' "$COLAB_CLI_CFG/sessions.json")
[ "$att_exp_perm" = "600" ] || fail "15f-4: sessions.json permissions must be 600, got $att_exp_perm"
jq -e '.["qwen4-fp8-h100"].endpoint == "gpu-h100-s-bbb222" and .["qwen4-fp8-h100"].accelerator == "H100"' "$COLAB_CLI_CFG/sessions.json" >/dev/null || fail "15f-4: sessions.json entry mismatch: $(cat "$COLAB_CLI_CFG/sessions.json")"
jq -e '.models | has("colab-qwen4-fp8-h100")' "$USER_RELAY" >/dev/null || fail "15f-4: relay not synced after explicit attach: $(cat "$USER_RELAY")"
run_cli down --all --json >/dev/null

# 15f-5. Pre-ready failure during attach must NOT call colab stop on the user's browser-allocated VM
#   (a) Remote bootstrap script failure (colab ssh rc=1)
ATT_FAIL_SSH_LOG="$tmp/att-fail-ssh.log"
: > "$ATT_FAIL_SSH_LOG"
if att_ssh_err=$(
    STUB_LOG="$ATT_FAIL_SSH_LOG" \
    STUB_SESSIONS_STDOUT="[?] gpu-g4-s-keepvm1 | Hardware: G4 | Shape: Standard | Variant: GPU | Status: running" \
    STUB_SSH_RC=1 \
    STUB_SSH_STDERR="simulated remote bootstrap failure" \
    COLAB_GPU_CONFIG_DIR="$CFG" \
    COLAB_GPU_STATE_DIR="$STATE" \
    COLAB_GPU_COLAB_BIN="$STUB/colab" \
    COLAB_GPU_SSH_BIN="$STUB/ssh" \
    "$cli" attach --recipe qwen4-fp8 --session att-keep-ssh --port 18136 --no-wait --json 2>&1
); then
    fail "15f-5a: expected attach remote launch failure to exit non-zero, got: $att_ssh_err"
fi
if grep -q "^stop " "$ATT_FAIL_SSH_LOG"; then
    fail "15f-5a: attach pre-ready remote failure MUST NOT call colab stop: $(cat "$ATT_FAIL_SSH_LOG")"
fi
grep -q "kept attached remote Colab VM alive" <<<"$att_ssh_err" || fail "15f-5a: expected warning that attached VM was kept alive: $att_ssh_err"

#   (b) Healthcheck crash (__ALIVE__=0) during attach
ATT_FAIL_HC_LOG="$tmp/att-fail-hc.log"
ATT_FAIL_HC_OUT="$tmp/att-fail-hc.out"
ATT_FAIL_TUN_PID="$tmp/att-fail-tun.pid"
: > "$ATT_FAIL_HC_LOG"
rm -f "$ATT_FAIL_TUN_PID"
cat > "$ATT_FAIL_HC_OUT" <<'EOF'
__ALIVE__=0
RuntimeError: simulated vLLM crash during attach
EOF
if att_hc_err=$(
    STUB_LOG="$ATT_FAIL_HC_LOG" \
    STUB_SESSIONS_STDOUT="[?] gpu-g4-s-keepvm2 | Hardware: G4 | Shape: Standard | Variant: GPU | Status: running" \
    STUB_FF_TUN_PID="$ATT_FAIL_TUN_PID" \
    STUB_EXEC_STDOUT_FILE="$ATT_FAIL_HC_OUT" \
    COLAB_GPU_CONFIG_DIR="$CFG" \
    COLAB_GPU_STATE_DIR="$STATE" \
    COLAB_GPU_COLAB_BIN="$STUB/colab" \
    COLAB_GPU_SSH_BIN="$STUB/ssh-ff" \
    "$cli" attach --recipe qwen4-fp8 --session att-keep-hc --port 18137 --timeout 60 --json 2>&1
); then
    fail "15f-5b: expected attach healthcheck crash to exit non-zero, got: $att_hc_err"
fi
if grep -q "^stop " "$ATT_FAIL_HC_LOG"; then
    fail "15f-5b: attach healthcheck crash MUST NOT call colab stop: $(cat "$ATT_FAIL_HC_LOG")"
fi
grep -q "exited before becoming ready" <<<"$att_hc_err" || fail "15f-5b: expected exited-before-ready crash error: $att_hc_err"
if [ -s "$ATT_FAIL_TUN_PID" ]; then
    att_tpid=$(cat "$ATT_FAIL_TUN_PID")
    if kill -0 "$att_tpid" 2>/dev/null; then
        fail "15f-5b: attach healthcheck crash left local tunnel pid $att_tpid alive"
    fi
fi

# 15f-6. Symlink refusal on $COLAB_CLI_CONFIG_DIR/sessions.json
SESS_SYM_TARGET="$tmp/sessions-sym-target.json"
printf '{"keep":"untouched"}\n' > "$SESS_SYM_TARGET"
rm -f "$COLAB_CLI_CFG/sessions.json"
ln -s "$SESS_SYM_TARGET" "$COLAB_CLI_CFG/sessions.json"
ATT_SYM_CNT="$tmp/att-sym.cnt"
rm -f "$ATT_SYM_CNT"
if att_sym_out=$(
    STUB_NEW_COUNT_FILE="$ATT_SYM_CNT" \
    STUB_SESSIONS_STDOUT="[?] gpu-g4-s-auto777 | Hardware: G4 | Shape: Standard | Variant: GPU | Status: running" \
    run_cli attach --recipe qwen4-fp8 --port 18138 --no-wait --json 2>&1
); then
    fail "15f-6: expected symlink sessions.json to be refused, got: $att_sym_out"
fi
[ ! -f "$ATT_SYM_CNT" ] || fail "15f-6: attach must NEVER call colab new"
grep -qi "symlink" <<<"$att_sym_out" || fail "15f-6: expected symlink refusal message: $att_sym_out"
[ -L "$COLAB_CLI_CFG/sessions.json" ] || fail "15f-6: sessions.json symlink must remain untouched"
[ "$(cat "$SESS_SYM_TARGET")" = '{"keep":"untouched"}' ] || fail "15f-6: symlink target must NOT be modified!"
rm -f "$COLAB_CLI_CFG/sessions.json"

echo "colab-gpu tests: PASS"
