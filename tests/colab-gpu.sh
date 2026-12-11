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
  ssh)
    if [ "${2:-}" = "--proxy-mode" ]; then
      sleep 60
      exit 0
    fi
    cat >/dev/null
    echo "STARTED_PID=99999"
    ;;
  *) exit 0 ;;
esac
EOF
chmod +x "$STUB/colab"

# Stub ssh binary that sleeps (simulating an open background tunnel)
cat > "$STUB/ssh" <<'EOF'
#!/usr/bin/env bash
printf 'SSH %s\n' "$*" >> "$STUB_LOG"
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

# 4. dry-run up emits Qwen4 day-0 vllm flags and --api-key
dry=$(run_cli up --recipe qwen4-fp8 --gpu G4 --dry-run --json)
jq -r '.remote_script' <<<"$dry" | grep -q -- '--tool-call-parser qwen4' || fail "missing --tool-call-parser qwen4"
jq -r '.remote_script' <<<"$dry" | grep -q -- '--reasoning-parser qwen4' || fail "missing --reasoning-parser qwen4"
jq -r '.remote_script' <<<"$dry" | grep -q -- '--api-key' || fail "missing --api-key"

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

# 11. offline web panel: SSH hint, GET /api/state, and CSRF rejection on POST without token
WEB_OUT="$tmp/web.out"
SSH_CONNECTION="1.2.3.4 1234 5.6.7.8 22" \
COLAB_GPU_CONFIG_DIR="$CFG" \
COLAB_GPU_STATE_DIR="$STATE" \
COLAB_GPU_COLAB_BIN="$STUB/colab" \
COLAB_GPU_SSH_BIN="$STUB/ssh" \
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
jq -e 'has("gpu_busy")' <<<"$state_resp" >/dev/null || fail "web /api/state missing gpu_busy"
html_resp=$(curl -fsS "$WEB_BASE/")
grep -q "AUTO — first free (recommended order)" <<<"$html_resp" || fail "web HTML missing AUTO option"

# POST without CSRF token must return 403
http_code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{}' "$WEB_BASE/api/rotate-key")
[ "$http_code" = "403" ] || fail "web POST without CSRF returned $http_code, expected 403"

kill "$WEB_PID" 2>/dev/null || true
wait "$WEB_PID" 2>/dev/null || true

echo "colab-gpu tests: PASS"
