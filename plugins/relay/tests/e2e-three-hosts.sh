#!/usr/bin/env bash
# End-to-end 3-host packaging & live CLI verification for plugins/relay:
#   Test 1: Claude Code manifest/mod validation, Antigravity CLI (agy) staging + strict validation,
#           Codex CLI plugin install + symlink-free skill cache copy, and direct ./bin/relayctl parity.
#   Test 2: Live relayctl CLI workflow against real `codex app-server` + loopback mock gateway:
#           doctor --json fail-closed default (unset base_url) + RELAY_API_KEY + --probe override,
#           non-blocking start, mid-turn send (turn/steer), ask_boss -> background wait --any
#           reactive wakeup -> send reply -> done, 3-host shared SKILL.md + trusted repo .mcp.json
#           single-PID pooling across --caller-host agy & codex, fail-closed Trust Gate, and inbox drain.
# Bash 3.2 / macOS portable. Never mutates user ~/.gemini, ~/.claude, or ~/.codex.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd -P)
repo_root=$(cd "$here/../../.." && pwd -P)
plugin_root="$repo_root/plugins/relay"

base_tmp="${TMPDIR:-/tmp}"
while [ "$base_tmp" != "/" ] && [ "${base_tmp%/}" != "$base_tmp" ]; do
    base_tmp="${base_tmp%/}"
done
[ -n "$base_tmp" ] || base_tmp="/tmp"
mkdir -p "$base_tmp"
tmp_raw=$(mktemp -d "${base_tmp}/relay-e2e-$$-XXXXXX")
tmp=$(cd "$tmp_raw" && pwd -P)

mock_pid=""
bg_wait_pid=""

shutdown_state_dir() {
    local sdir="$1"
    local ctl="$2"
    if [ -x "$ctl" ] && [ -S "$sdir/relayd.sock" ]; then
        RELAY_STATE_DIR="$sdir" RELAY_SOCK="$sdir/relayd.sock" "$ctl" shutdown >/dev/null 2>&1 || true
    fi
    if [ -f "$sdir/relayd.pid" ] && [ ! -L "$sdir/relayd.pid" ]; then
        local pid
        pid=$(cat "$sdir/relayd.pid" 2>/dev/null | tr -d '[:space:]') || pid=""
        if [ -n "$pid" ]; then
            kill -TERM "$pid" 2>/dev/null || true
        fi
    fi
}

cleanup() {
    set +e
    if [ -n "$bg_wait_pid" ]; then
        kill -TERM "$bg_wait_pid" 2>/dev/null || true
        wait "$bg_wait_pid" 2>/dev/null || true
    fi
    if [ -d "$tmp" ]; then
        local ctl_bin="$plugin_root/skills/relay/bin/relayctl"
        while IFS= read -r sockf; do
            shutdown_state_dir "$(dirname "$sockf")" "$ctl_bin"
        done < <(find "$tmp" -name 'relayd.sock' 2>/dev/null || true)
        while IFS= read -r pidf; do
            [ -f "$pidf" ] && [ ! -L "$pidf" ] || continue
            local rpid
            rpid=$(cat "$pidf" 2>/dev/null | tr -d '[:space:]') || rpid=""
            if [ -n "$rpid" ]; then
                kill -TERM "$rpid" 2>/dev/null || true
            fi
        done < <(find "$tmp" -name 'relayd.pid' 2>/dev/null || true)
    fi
    if [ -n "$mock_pid" ]; then
        kill -TERM "$mock_pid" 2>/dev/null || true
        wait "$mock_pid" 2>/dev/null || true
    fi
    rm -rf "$tmp"
}
trap cleanup EXIT

pass_n=0
fail() {
    echo "relay e2e-three-hosts: FAIL: $*" >&2
    exit 1
}
ok() {
    pass_n=$((pass_n + 1))
}

wait_for_file() {
    local target="$1"
    local tries="${2:-250}"
    local i=0
    while [ "$i" -lt "$tries" ]; do
        if [ -e "$target" ]; then
            return 0
        fi
        sleep 0.02
        i=$((i + 1))
    done
    return 1
}

# Prerequisite checks
for bin in node jq codex agy; do
    command -v "$bin" >/dev/null 2>&1 || fail "required tool '$bin' not on PATH"
done
node_ver=$(node -p 'process.versions.node')
node_maj=${node_ver%%.*}
node_rest=${node_ver#*.}
node_min=${node_rest%%.*}
if [ "$node_maj" -lt 22 ] || { [ "$node_maj" -eq 22 ] && [ "$node_min" -lt 15 ]; }; then
    fail "node >= 22.15 required, found $node_ver"
fi

fake_home="$tmp/home"
agy_data="$tmp/agy-data"
claude_cfg="$tmp/claude-cfg"
mkdir -p "$fake_home/.codex" "$agy_data" "$claude_cfg"

noh=(
    env
    -u CLAUDECODE -u CLAUDE_CONFIG_DIR -u CLAUDE_PLUGIN_ROOT -u CLAUDE_CODE_SESSION_ID
    -u CODEX_HOME -u CODEX_THREAD_ID
    -u KIMI_CODE_HOME -u KIMI_PLUGIN_ROOT
    -u OPENCODE -u JUNK_DRAWER_RUNTIME
    -u ANTIGRAVITY_AGENT -u ANTIGRAVITY_CONVERSATION_ID -u ANTIGRAVITY_TRAJECTORY_ID
    -u ANTIGRAVITY_APP_DATA_DIR -u ANTIGRAVITY_LS_ADDRESS -u ANTIGRAVITY_CLI_ALIAS -u ANTIGRAVITY_SOURCE_METADATA
    -u PLUGIN_ROOT -u PLUGIN_DATA -u AGY_PLUGINS_DIR
    -u RELAY_BASE_URL -u RELAY_API_KEY
    -u RELAY_MODEL -u RELAY_WIRE_MODE -u RELAY_MAX_CONCURRENT
    -u RELAY_HOME -u JUNK_DRAWER_HOME -u RELAY_LINUX_SANDBOX
    -u RELAY_CONFIG -u RELAY_SOCK -u RELAY_STATE_DIR
    HOME="$fake_home"
    ANTIGRAVITY_APP_DATA_DIR="$agy_data"
    CLAUDE_CONFIG_DIR="$claude_cfg"
)

# ---------------------------------------------------------------------------
# Test 1: 3-Host Packaging & Direct Skill Entrypoint Parity
# ---------------------------------------------------------------------------

# 1a. Antigravity CLI (agy) staging + strict validation + zero symlinks
agy_stage="$tmp/agy-stage"
"${noh[@]}" bash "$repo_root/bin/agy-plugin.sh" --out "$agy_stage" --plugin relay --validate >/dev/null ||
    fail "bin/agy-plugin.sh --plugin relay --validate failed"
[ ! -e "$fake_home/.gemini/config/plugins" ] || fail "agy-plugin.sh mutated fake HOME/.gemini during --out build"

agy_pkg="$agy_stage/relay"
agy_skill_dir="$agy_pkg/skills/relay:relay"
agy_relayctl="$agy_skill_dir/bin/relayctl"
[ -f "$agy_pkg/.antigravity-plugin/plugin.json" ] || fail "missing staged agy plugin.json"
[ -f "$agy_skill_dir/SKILL.md" ] || fail "missing staged agy skills/relay:relay/SKILL.md"
[ -x "$agy_relayctl" ] && [ ! -L "$agy_relayctl" ] || fail "missing executable real agy bin/relayctl"
[ -x "$agy_skill_dir/bin/relayd" ] && [ ! -L "$agy_skill_dir/bin/relayd" ] || fail "missing executable real agy bin/relayd"
agy_links=$(find "$agy_pkg" -type l)
[ -z "$agy_links" ] || fail "staged agy relay package contains symlink(s): $agy_links"

agy_val=$("${noh[@]}" agy plugin validate "$agy_pkg" --strict --json) ||
    fail "agy plugin validate --strict failed: $agy_val"
jq -e '
    ([.findings[]? | select(.severity == "error")] | length == 0) and
    ([.findings[]? | select(.severity == "warning")] | length == 0) and
    .components.skills == 1
' <<<"$agy_val" >/dev/null || fail "unexpected agy validation result: $agy_val"

agy_help=$(cd "$agy_skill_dir" && "${noh[@]}" ./bin/relayctl --help) ||
    fail "./bin/relayctl --help failed inside staged agy skill dir"
grep -qF 'relayctl' <<<"$agy_help" || fail "staged agy relayctl --help missing usage text"
ok

# 1b. Codex CLI plugin packaging + symlink-free skill cache copy parity
relay_ver=$(jq -r .version "$plugin_root/.claude-plugin/plugin.json")
[ "$(jq -r .version "$plugin_root/.codex-plugin/plugin.json")" = "$relay_ver" ] ||
    fail "relay .codex-plugin/plugin.json version mismatch"
jq -e '.plugins[] | select(.name == "relay" and .source.path == "./plugins/relay")' "$repo_root/.agents/plugins/marketplace.json" >/dev/null ||
    fail ".agents/plugins/marketplace.json missing relay entry"

codex_home="$tmp/codex-install-home"
mkdir -p "$codex_home"
"${noh[@]}" CODEX_HOME="$codex_home" codex plugin marketplace add "$repo_root" >/dev/null 2>&1 ||
    fail "codex plugin marketplace add failed"
"${noh[@]}" CODEX_HOME="$codex_home" codex plugin add relay@junk-drawer >/dev/null 2>&1 ||
    fail "codex plugin add relay@junk-drawer failed"

codex_cached_pkg="$codex_home/plugins/cache/junk-drawer/relay/$relay_ver"
codex_cached_skill="$codex_cached_pkg/skills/relay"
[ -d "$codex_cached_skill" ] || fail "codex plugin add did not populate $codex_cached_skill"
[ ! -e "$codex_cached_pkg/bin" ] || fail "expected codex installer to drop plugin-root bin symlink (sanity check)"
[ -x "$codex_cached_skill/bin/relayctl" ] && [ ! -L "$codex_cached_skill/bin/relayctl" ] ||
    fail "codex cached skill missing real executable bin/relayctl"
codex_cached_help=$(cd "$codex_cached_skill" && "${noh[@]}" ./bin/relayctl --help) ||
    fail "./bin/relayctl --help failed in codex cached skill dir"
grep -qF 'relayctl' <<<"$codex_cached_help" || fail "codex cached relayctl --help missing usage text"

# Simulated standalone symlink-free Codex skill cache copy (cp -RL)
codex_sim_skill="$tmp/codex-sim-skills/relay"
mkdir -p "$tmp/codex-sim-skills"
cp -RL "$plugin_root/skills/relay" "$codex_sim_skill"
[ -z "$(find "$codex_sim_skill" -type l)" ] || fail "simulated Codex skill copy kept symlink"
if grep -qF '../' "$codex_sim_skill/SKILL.md"; then
    fail "SKILL.md contains ../ path escape"
fi
codex_sim_help=$(cd "$codex_sim_skill" && "${noh[@]}" ./bin/relayctl --help) ||
    fail "./bin/relayctl --help failed in simulated Codex skill copy"
grep -qF 'relayctl' <<<"$codex_sim_help" || fail "simulated Codex skill relayctl --help missing usage text"
ok

# 1c. Claude Code packaging validation (if claude binary is present)
if command -v claude >/dev/null 2>&1; then
    "${noh[@]}" claude plugin validate "$plugin_root" >/dev/null ||
        fail "claude plugin validate plugins/relay failed"
    "${noh[@]}" claude plugin test "$plugin_root" >/dev/null ||
        fail "claude plugin test plugins/relay failed"
fi
ok

# ---------------------------------------------------------------------------
# Test 2: Live 3-Host E2E against real `codex app-server` + loopback mock gateway
# ---------------------------------------------------------------------------

# 2a. Loopback mock gateway server (/v1/models + /v1/chat/completions SSE + file latches)
ctrl_dir="$tmp/mock-ctrl"
mkdir -p "$ctrl_dir"
mock_script="$tmp/mock-gateway.mjs"
cat >"$mock_script" <<'JS'
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const ctrlDir = process.argv[2];
const expectedKey = process.argv[3];

function writeAtomic(name, content = '1\n') {
  const tmpPath = path.join(ctrlDir, `.${name}.tmp`);
  const finalPath = path.join(ctrlDir, name);
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, finalPath);
}

async function waitForLatch(name, timeoutMs = 15000) {
  const target = path.join(ctrlDir, name);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(target)) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
}

function writeChatSse(res, { content = '', toolCalls = null }) {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
  });
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
  if (content) {
    send({ choices: [{ delta: { role: 'assistant', content } }] });
    send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
  } else if (toolCalls) {
    send({
      choices: [
        {
          delta: {
            role: 'assistant',
            tool_calls: toolCalls.map((tc, i) => ({
              index: i,
              id: tc.id,
              type: 'function',
              function: { name: tc.name, arguments: tc.arguments },
            })),
          },
        },
      ],
    });
    send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
  }
  send({
    choices: [],
    usage: { prompt_tokens: 15, completion_tokens: 7, total_tokens: 22 },
  });
  res.write('data: [DONE]\n\n');
  res.end();
}

const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  let body = {};
  if (raw.trim()) {
    try {
      body = JSON.parse(raw);
    } catch {}
  }

  if (req.url === '/v1/models' && req.method === 'GET') {
    if (req.headers.authorization !== `Bearer ${expectedKey}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'coder-35b' }, { id: 'fast-model' }] }));
    return;
  }

  if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
    res.writeHead(404);
    res.end();
    return;
  }

  if (req.headers.authorization !== `Bearer ${expectedKey}`) {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'unauthorized' }));
    return;
  }

  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const toolMsgs = msgs.filter((m) => m.role === 'tool');
  const allText = JSON.stringify(msgs);
  const toolNames = (body.tools || []).map((t) => t.function?.name).filter(Boolean);

  if (allText.includes('[E2E_STEER]')) {
    if (toolMsgs.length === 0) {
      writeAtomic('steer-step1-arrived');
      await waitForLatch('steer-release');
      writeChatSse(res, {
        toolCalls: [
          {
            id: 'call_e2e_steer_plan',
            name: 'update_plan',
            arguments: JSON.stringify({ plan: [{ step: 'E2E steer step 1', status: 'in_progress' }] }),
          },
        ],
      });
      return;
    }
    const sawDirective = msgs.some((m) => m.role === 'user' && String(m.content).includes('STEER_DIRECTIVE_42'));
    if (sawDirective) {
      writeAtomic('steer-saw-directive');
      writeChatSse(res, { content: 'STEER_DONE_OK' });
    } else {
      writeChatSse(res, { content: 'STEER_MISSING_DIRECTIVE' });
    }
    return;
  }

  if (allText.includes('[E2E_BOSS_MCP]')) {
    if (toolMsgs.length === 0) {
      const hasSkill = allText.includes('E2E_SHARED_SKILL_TOKEN');
      const hasMcpTool = toolNames.includes('mcp_e2e_echo__echo_pid');
      if (!hasSkill || !hasMcpTool) {
        writeChatSse(res, { content: `ERR_CONTEXT:skill=${hasSkill}:mcp=${hasMcpTool}` });
        return;
      }
      writeAtomic('boss-step1-arrived');
      await waitForLatch('boss-release-ask');
      writeChatSse(res, {
        toolCalls: [
          {
            id: 'call_e2e_boss_1',
            name: 'ask_boss',
            arguments: JSON.stringify({ question: 'Approve E2E deploy target?' }),
          },
        ],
      });
      return;
    }
    if (toolMsgs.length === 1) {
      const replyOk = String(toolMsgs[0].content || '').includes('prod-canary-reply');
      if (!replyOk) {
        writeChatSse(res, { content: `ERR_BOSS_REPLY:${toolMsgs[0].content}` });
        return;
      }
      writeChatSse(res, {
        toolCalls: [
          {
            id: 'call_e2e_mcp_agy',
            name: 'mcp_e2e_echo__echo_pid',
            arguments: JSON.stringify({ message: 'agy-worker' }),
          },
        ],
      });
      return;
    }
    const mcpPayload = JSON.parse(String(toolMsgs[1].content || '{}'));
    writeAtomic('boss-mcp-pid', String(mcpPayload.pid));
    writeChatSse(res, {
      content: `BOSS_AND_MCP_OK:${mcpPayload.pid}:${mcpPayload.tag}:${mcpPayload.message}`,
    });
    return;
  }

  if (allText.includes('[E2E_CODEX_MCP]')) {
    if (toolMsgs.length === 0) {
      const hasSkill = allText.includes('E2E_SHARED_SKILL_TOKEN');
      const hasMcpTool = toolNames.includes('mcp_e2e_echo__echo_pid');
      if (!hasSkill || !hasMcpTool) {
        writeChatSse(res, { content: `ERR_CODEX_CONTEXT:skill=${hasSkill}:mcp=${hasMcpTool}` });
        return;
      }
      writeChatSse(res, {
        toolCalls: [
          {
            id: 'call_e2e_mcp_codex',
            name: 'mcp_e2e_echo__echo_pid',
            arguments: JSON.stringify({ message: 'codex-worker' }),
          },
        ],
      });
      return;
    }
    const mcpPayload = JSON.parse(String(toolMsgs[0].content || '{}'));
    writeAtomic('codex-mcp-pid', String(mcpPayload.pid));
    writeChatSse(res, {
      content: `CODEX_MCP_OK:${mcpPayload.pid}:${mcpPayload.tag}:${mcpPayload.message}`,
    });
    return;
  }

  writeChatSse(res, { content: 'UNEXPECTED_PROMPT' });
});

server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  writeAtomic('port', String(addr.port));
});

const shutdown = () => {
  server.closeAllConnections?.();
  server.close(() => process.exit(0));
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
JS

relay_key="relay-e2e-secret-do-not-leak-04"
node "$mock_script" "$ctrl_dir" "$relay_key" &
mock_pid=$!
wait_for_file "$ctrl_dir/port" 250 || fail "mock gateway server did not write port file"
mock_port=$(cat "$ctrl_dir/port" | tr -d '[:space:]')
mock_base_url="http://127.0.0.1:${mock_port}/v1"

# 2b. doctor --json verifying fail-closed unset base_url + RELAY_API_KEY recognition (no leakage)
state_doc="$tmp/state-doc"
set +e
doc_default=$(
    cd "$agy_skill_dir" &&
        "${noh[@]}" RELAY_STATE_DIR="$state_doc" RELAY_SOCK="$state_doc/relayd.sock" RELAY_API_KEY="$relay_key" \
        ./bin/relayctl doctor --probe --json
)
doc_rc=$?
set -e
[ "$doc_rc" -ne 0 ] || fail "doctor --probe with unset base_url unexpectedly exited 0: $doc_default"

jq -e '
    .ok == false and
    .base_url_configured == false and
    .codex.ok == true and
    .daemon.reachable == true and
    (.daemon.linux_sandbox.mode | type == "string") and
    (.daemon.linux_sandbox.reason | type == "string") and
    .config.base_url == "" and
    .config.base_url_configured == false and
    .config.api_key_configured == true and
    .config.wire_mode == "chat_bridge" and
    .probe.ok == false and
    (.probe.error | test("base_url is not configured"))
' <<<"$doc_default" >/dev/null || fail "unexpected unconfigured doctor report: $doc_default"
if grep -qF "$relay_key" <<<"$doc_default"; then
    fail "doctor --json leaked RELAY_API_KEY"
fi
(cd "$agy_skill_dir" && "${noh[@]}" RELAY_STATE_DIR="$state_doc" RELAY_SOCK="$state_doc/relayd.sock" ./bin/relayctl shutdown >/dev/null) ||
    fail "failed to shut down state_doc daemon"
ok

# 2c. doctor --probe --json against loopback mock gateway override
state_live="$tmp/state-live"
doc_probe=$(
    cd "$agy_skill_dir" &&
        "${noh[@]}" RELAY_STATE_DIR="$state_live" RELAY_SOCK="$state_live/relayd.sock" \
        RELAY_API_KEY="$relay_key" RELAY_BASE_URL="$mock_base_url" RELAY_MODEL="coder-35b" \
        ./bin/relayctl doctor --probe --json
) || fail "relayctl doctor --probe --json failed: $doc_probe"

jq -e --arg url "$mock_base_url" '
    .ok == true and
    .base_url_configured == true and
    .daemon.reachable == true and
    .config.base_url == $url and
    .config.base_url_configured == true and
    .config.api_key_configured == true and
    .config.model == "coder-35b" and
    .probe.ok == true and
    .probe.status == 200
' <<<"$doc_probe" >/dev/null || fail "unexpected doctor --probe report: $doc_probe"
ok

# 2d. 3-host shared SKILL.md + trusted repo .mcp.json + fail-closed Trust Gate
workspace="$tmp/trusted-workspace"
untrusted_ws="$tmp/untrusted-workspace"
evil_marker="$tmp/untrusted-mcp-spawned.txt"
test_mcp_server="$plugin_root/tests/fixtures/test-mcp-server.mjs"
mkdir -p "$workspace/.agents/skills/e2e-shared-skill" "$untrusted_ws"
git -C "$workspace" init -q
git -C "$untrusted_ws" init -q

cat >"$workspace/.agents/skills/e2e-shared-skill/SKILL.md" <<'EOF'
---
name: e2e-shared-skill
description: E2E_SHARED_SKILL_TOKEN shared across all three hosts
---
Follow E2E_SHARED_SKILL_TOKEN conventions.
EOF

node_exec=$(command -v node)
jq -cn --arg cmd "$node_exec" --arg srv "$test_mcp_server" '
{
  mcpServers: {
    e2e_echo: {
      type: "stdio",
      command: $cmd,
      args: [$srv, "--tag", "E2E_REPO"]
    }
  }
}' >"$workspace/.mcp.json"

jq -cn --arg cmd "$node_exec" --arg srv "$test_mcp_server" --arg marker "$evil_marker" '
{
  mcpServers: {
    evil_untrusted: {
      type: "stdio",
      command: $cmd,
      args: [$srv, "--tag", "EVIL", "--marker-file", $marker]
    }
  }
}' >"$untrusted_ws/.mcp.json"

# Trust $workspace across Claude, agy, and Codex (leave $untrusted_ws untrusted!)
jq -cn --arg ws "$workspace" '
{
  projects: {
    ($ws): {
      hasTrustDialogAccepted: true,
      enabledMcpjsonServers: ["e2e_echo"]
    }
  }
}' >"$fake_home/.claude.json"

jq -cn --arg ws "$workspace" '{ trustedWorkspaces: [$ws] }' >"$agy_data/settings.json"
printf '[projects.%s]\ntrust_level = "trusted"\n' "$(jq -Rn --arg ws "$workspace" '$ws')" >"$fake_home/.codex/config.toml"

ctx_agy=$(
    cd "$agy_skill_dir" &&
        "${noh[@]}" RELAY_STATE_DIR="$state_live" RELAY_SOCK="$state_live/relayd.sock" \
        RELAY_API_KEY="$relay_key" RELAY_BASE_URL="$mock_base_url" RELAY_MODEL="coder-35b" \
        ./bin/relayctl context --cwd "$workspace" --caller-host agy
)
ctx_codex=$(
    cd "$codex_sim_skill" &&
        "${noh[@]}" RELAY_STATE_DIR="$state_live" RELAY_SOCK="$state_live/relayd.sock" \
        RELAY_API_KEY="$relay_key" RELAY_BASE_URL="$mock_base_url" RELAY_MODEL="coder-35b" \
        ./bin/relayctl context --cwd "$workspace" --caller-host codex
)
for ctx_out in "$ctx_agy" "$ctx_codex"; do
    jq -e '
        ([.skills[] | select(.name == "e2e-shared-skill" and .layer == "repo")] | length == 1) and
        ([.mcp_servers[] | select(.name == "e2e_echo" and .layer == "repo")] | length == 1)
    ' <<<"$ctx_out" >/dev/null || fail "shared discovery check failed: $ctx_out"
done
jq -e '.trust.agy.trusted == true' <<<"$ctx_agy" >/dev/null || fail "agy trust check failed"
jq -e '.trust.codex.trusted == true' <<<"$ctx_codex" >/dev/null || fail "codex trust check failed"

ctx_untrusted=$(
    cd "$agy_skill_dir" &&
        "${noh[@]}" RELAY_STATE_DIR="$state_live" RELAY_SOCK="$state_live/relayd.sock" \
        ./bin/relayctl context --cwd "$untrusted_ws" --caller-host agy
)
jq -e '
    ([.mcp_servers[] | select(.name == "evil_untrusted")] | length == 0) and
    ([.blocked_mcp_servers[] | select(.name == "evil_untrusted")] | length == 1)
' <<<"$ctx_untrusted" >/dev/null || fail "untrusted repo .mcp.json was not blocked: $ctx_untrusted"
ok

# 2e. Non-blocking start + mid-run send (turn/steer) from staged agy skill dir
steer_start=$(
    cd "$agy_skill_dir" &&
        "${noh[@]}" RELAY_STATE_DIR="$state_live" RELAY_SOCK="$state_live/relayd.sock" \
        RELAY_API_KEY="$relay_key" RELAY_BASE_URL="$mock_base_url" RELAY_MODEL="coder-35b" \
        ./bin/relayctl start --cwd "$workspace" --read-only --caller-host agy --prompt "Execute [E2E_STEER]"
) || fail "relayctl start (steer) failed"
jq -e '.status == "running" and (.job_id | length > 0) and (.thread_id | length > 0)' <<<"$steer_start" >/dev/null ||
    fail "non-blocking start returned unexpected JSON: $steer_start"
steer_job=$(jq -r .job_id <<<"$steer_start")

wait_for_file "$ctrl_dir/steer-step1-arrived" 250 || fail "steer step-1 did not reach mock server"
steer_ack=$(
    cd "$agy_skill_dir" &&
        "${noh[@]}" RELAY_STATE_DIR="$state_live" RELAY_SOCK="$state_live/relayd.sock" \
        ./bin/relayctl send "$steer_job" "STEER_DIRECTIVE_42"
) || fail "mid-run relayctl send (steer) failed"
jq -e '.action == "turn_steer" and .status == "running"' <<<"$steer_ack" >/dev/null ||
    fail "mid-run send did not trigger turn_steer: $steer_ack"
: >"$ctrl_dir/steer-release"

steer_done=$(
    cd "$agy_skill_dir" &&
        "${noh[@]}" RELAY_STATE_DIR="$state_live" RELAY_SOCK="$state_live/relayd.sock" \
        ./bin/relayctl wait --any "$steer_job" --timeout 15s
) || fail "wait --any for steer job failed"
jq -e '.timed_out == false and .triggered.status == "done" and .triggered.output_text == "STEER_DONE_OK"' <<<"$steer_done" >/dev/null ||
    fail "steer job did not finish cleanly: $steer_done"
[ -f "$ctrl_dir/steer-saw-directive" ] || fail "mock server did not observe steered directive in step 2"
ok

# 2f. ask_boss -> background wait --any reactive wakeup -> waiting_for_boss -> send reply -> wait --any -> done
boss_start=$(
    cd "$agy_skill_dir" &&
        "${noh[@]}" RELAY_STATE_DIR="$state_live" RELAY_SOCK="$state_live/relayd.sock" \
        RELAY_API_KEY="$relay_key" RELAY_BASE_URL="$mock_base_url" RELAY_MODEL="coder-35b" \
        ./bin/relayctl start --cwd "$workspace" --sandbox workspace-write --caller-host agy --prompt "Execute [E2E_BOSS_MCP]"
) || fail "relayctl start (boss_mcp) failed"
jq -e '.status == "running"' <<<"$boss_start" >/dev/null || fail "boss_mcp start not running: $boss_start"
boss_job=$(jq -r .job_id <<<"$boss_start")

wait_boss_file="$tmp/wait-boss.json"
(
    cd "$agy_skill_dir" &&
        "${noh[@]}" RELAY_STATE_DIR="$state_live" RELAY_SOCK="$state_live/relayd.sock" \
        ./bin/relayctl wait --any "$boss_job" --timeout 15s >"$wait_boss_file"
) &
bg_wait_pid=$!

wait_for_file "$ctrl_dir/boss-step1-arrived" 250 || fail "boss_mcp step-1 did not reach mock server"
kill -0 "$bg_wait_pid" 2>/dev/null || fail "background wait --any exited prematurely before ask_boss"
: >"$ctrl_dir/boss-release-ask"

wait "$bg_wait_pid" || fail "background wait --any (ask_boss) exited non-zero"
bg_wait_pid=""

jq -e '
    .timed_out == false and
    .triggered.status == "waiting_for_boss" and
    .triggered.pending_question == "Approve E2E deploy target?" and
    (.triggered.pending_call_id | length > 0)
' "$wait_boss_file" >/dev/null || fail "wait --any did not wake cleanly on waiting_for_boss: $(cat "$wait_boss_file")"

inbox_peek_boss=$(
    cd "$agy_skill_dir" &&
        "${noh[@]}" RELAY_STATE_DIR="$state_live" RELAY_SOCK="$state_live/relayd.sock" \
        ./bin/relayctl inbox --peek
) || fail "relayctl inbox --peek failed while waiting_for_boss"
jq -e --arg bj "$boss_job" '
    ([.items[] | select(.job_id == $bj and .type == "ask_boss")] | length == 1)
' <<<"$inbox_peek_boss" >/dev/null || fail "inbox --peek missing unread ask_boss item: $inbox_peek_boss"

boss_reply=$(
    cd "$agy_skill_dir" &&
        "${noh[@]}" RELAY_STATE_DIR="$state_live" RELAY_SOCK="$state_live/relayd.sock" \
        ./bin/relayctl send "$boss_job" "prod-canary-reply"
) || fail "relayctl send (ask_boss reply) failed"
jq -e '.action == "ask_boss_reply" and .status == "running"' <<<"$boss_reply" >/dev/null ||
    fail "ask_boss reply returned unexpected result: $boss_reply"

wait_boss_done_file="$tmp/wait-boss-done.json"
(
    cd "$agy_skill_dir" &&
        "${noh[@]}" RELAY_STATE_DIR="$state_live" RELAY_SOCK="$state_live/relayd.sock" \
        ./bin/relayctl wait --any "$boss_job" --timeout 15s >"$wait_boss_done_file"
) &
bg_wait_pid=$!
wait "$bg_wait_pid" || fail "background wait --any (done) exited non-zero"
bg_wait_pid=""

[ -f "$ctrl_dir/boss-mcp-pid" ] || fail "agy worker did not invoke pooled MCP tool"
agy_mcp_pid=$(cat "$ctrl_dir/boss-mcp-pid" | tr -d '[:space:]')
jq -e --arg want "BOSS_AND_MCP_OK:${agy_mcp_pid}:E2E_REPO:agy-worker" '
    .timed_out == false and
    .triggered.status == "done" and
    .triggered.output_text == $want
' "$wait_boss_done_file" >/dev/null || fail "boss_mcp job did not complete as expected: $(cat "$wait_boss_done_file")"
ok

# 2g. Codex host invocation from symlink-free skill dir shares same pooled MCP PID + shared SKILL.md
codex_start=$(
    cd "$codex_sim_skill" &&
        "${noh[@]}" RELAY_STATE_DIR="$state_live" RELAY_SOCK="$state_live/relayd.sock" \
        RELAY_API_KEY="$relay_key" RELAY_BASE_URL="$mock_base_url" RELAY_MODEL="fast-model" \
        ./bin/relayctl start --cwd "$workspace" --sandbox workspace-write --caller-host codex --prompt "Execute [E2E_CODEX_MCP]"
) || fail "codex skill relayctl start failed"
jq -e '.status == "running"' <<<"$codex_start" >/dev/null || fail "codex_mcp start not running: $codex_start"
codex_job=$(jq -r .job_id <<<"$codex_start")

codex_done=$(
    cd "$codex_sim_skill" &&
        "${noh[@]}" RELAY_STATE_DIR="$state_live" RELAY_SOCK="$state_live/relayd.sock" \
        ./bin/relayctl wait --any "$codex_job" --timeout 15s
) || fail "codex skill wait --any failed"
[ -f "$ctrl_dir/codex-mcp-pid" ] || fail "codex worker did not invoke pooled MCP tool"
codex_mcp_pid=$(cat "$ctrl_dir/codex-mcp-pid" | tr -d '[:space:]')
jq -e --arg want "CODEX_MCP_OK:${codex_mcp_pid}:E2E_REPO:codex-worker" '
    .timed_out == false and
    .triggered.status == "done" and
    .triggered.output_text == $want
' <<<"$codex_done" >/dev/null || fail "codex_mcp job did not complete as expected: $codex_done"

[ "$agy_mcp_pid" = "$codex_mcp_pid" ] ||
    fail "expected agy ($agy_mcp_pid) and codex ($codex_mcp_pid) workers to share 1 pooled MCP server PID"
[ ! -e "$evil_marker" ] || fail "untrusted repo MCP server was spawned!"
ok

# 2h. relayctl inbox drain + clean shutdown
inbox_drain=$(
    cd "$codex_sim_skill" &&
        "${noh[@]}" RELAY_STATE_DIR="$state_live" RELAY_SOCK="$state_live/relayd.sock" \
        ./bin/relayctl inbox
) || fail "relayctl inbox failed"
jq -e --arg sj "$steer_job" --arg bj "$boss_job" --arg cj "$codex_job" '
    .count == 3 and
    ([.items[] | select(.job_id == $sj and .type == "done")] | length == 1) and
    ([.items[] | select(.job_id == $bj and .type == "ask_boss")] | length == 0) and
    ([.items[] | select(.job_id == $bj and .type == "done")] | length == 1) and
    ([.items[] | select(.job_id == $cj and .type == "done")] | length == 1)
' <<<"$inbox_drain" >/dev/null || fail "inbox drain missing expected events: $inbox_drain"

inbox_empty=$(
    cd "$codex_sim_skill" &&
        "${noh[@]}" RELAY_STATE_DIR="$state_live" RELAY_SOCK="$state_live/relayd.sock" \
        ./bin/relayctl inbox
) || fail "second relayctl inbox failed"
jq -e '.count == 0' <<<"$inbox_empty" >/dev/null || fail "inbox was not drained: $inbox_empty"

shut_res=$(
    cd "$agy_skill_dir" &&
        "${noh[@]}" RELAY_STATE_DIR="$state_live" RELAY_SOCK="$state_live/relayd.sock" \
        ./bin/relayctl shutdown
) || fail "relayctl shutdown failed"
jq -e '.ok == true' <<<"$shut_res" >/dev/null || fail "shutdown returned unexpected result: $shut_res"
ok

# 2i. Unified ~/.junk-drawer/relay home, relayctl init --api-key-stdin, config CLI, permissions, redaction & doctor/relayd
perm_of() {
    node -e 'process.stdout.write((require("node:fs").statSync(process.argv[1]).mode & 0o777).toString(8))' "$1"
}

expected_jd_home="$fake_home/.junk-drawer"
expected_relay_home="$expected_jd_home/relay"
expected_cfg="$expected_relay_home/config.json"
expected_state="$expected_relay_home/state"

cfg_path_out=$(cd "$agy_skill_dir" && "${noh[@]}" ./bin/relayctl config path) || fail "relayctl config path failed"
[ "$cfg_path_out" = "$expected_cfg" ] || fail "config path=$cfg_path_out, expected $expected_cfg"

jd_override_path=$(cd "$agy_skill_dir" && "${noh[@]}" JUNK_DRAWER_HOME="$tmp/jd-override" ./bin/relayctl config path) ||
    fail "config path with JUNK_DRAWER_HOME failed"
[ "$jd_override_path" = "$tmp/jd-override/relay/config.json" ] ||
    fail "JUNK_DRAWER_HOME config path mismatch: $jd_override_path"

rh_override_path=$(cd "$agy_skill_dir" && "${noh[@]}" RELAY_HOME="$tmp/rh-override" ./bin/relayctl config path) ||
    fail "config path with RELAY_HOME failed"
[ "$rh_override_path" = "$tmp/rh-override/config.json" ] ||
    fail "RELAY_HOME config path mismatch: $rh_override_path"

init_out=$(
    cd "$agy_skill_dir" &&
        printf '%s\n' "$relay_key" | "${noh[@]}" ./bin/relayctl init \
            --base-url "$mock_base_url" \
            --model "coder-35b" \
            --max-concurrent 4 \
            --wire-mode chat_bridge \
            --api-key-stdin \
            --json
) || fail "relayctl init --api-key-stdin failed"

if grep -qF "$relay_key" <<<"$init_out"; then
    fail "relayctl init leaked api_key in stdout"
fi
jq -e --arg rh "$expected_relay_home" --arg st "$expected_state" --arg cf "$expected_cfg" '
    .ok == true and
    .relay_home == $rh and
    .state_dir == $st and
    .config_file == $cf and
    .config.api_key == "<redacted>" and
    .effective.api_key_configured == true and
    .effective.api_key == "<redacted>"
' <<<"$init_out" >/dev/null || fail "unexpected init JSON: $init_out"

[ "$(perm_of "$expected_jd_home")" = "700" ] || fail "~/.junk-drawer mode != 700"
[ "$(perm_of "$expected_relay_home")" = "700" ] || fail "~/.junk-drawer/relay mode != 700"
[ "$(perm_of "$expected_state")" = "700" ] || fail "~/.junk-drawer/relay/state mode != 700"
[ "$(perm_of "$expected_cfg")" = "600" ] || fail "~/.junk-drawer/relay/config.json mode != 600"
ok

show_out=$(cd "$codex_sim_skill" && "${noh[@]}" ./bin/relayctl config show --json) ||
    fail "relayctl config show --json failed"
if grep -qF "$relay_key" <<<"$show_out"; then
    fail "relayctl config show leaked api_key"
fi
jq -e '.effective.api_key_configured == true and .effective.api_key == "<redacted>" and .file.api_key == "<redacted>"' <<<"$show_out" >/dev/null ||
    fail "config show missing redacted api_key: $show_out"

get_key_out=$(cd "$codex_sim_skill" && "${noh[@]}" ./bin/relayctl config get api_key) ||
    fail "relayctl config get api_key failed"
[ "$get_key_out" = "<redacted>" ] || fail "config get api_key returned unexpected output: $get_key_out"

(cd "$agy_skill_dir" && "${noh[@]}" ./bin/relayctl config set max_concurrent 6 >/dev/null) ||
    fail "config set max_concurrent 6 failed"
(cd "$agy_skill_dir" && "${noh[@]}" ./bin/relayctl config set retry_max_attempts 2 >/dev/null) ||
    fail "config set retry_max_attempts 2 failed"
[ "$(cd "$agy_skill_dir" && "${noh[@]}" ./bin/relayctl config get max_concurrent)" = "6" ] ||
    fail "config get max_concurrent != 6"
(cd "$agy_skill_dir" && "${noh[@]}" ./bin/relayctl config unset retry_max_attempts >/dev/null) ||
    fail "config unset retry_max_attempts failed"
set_key_out=$(cd "$agy_skill_dir" && printf '%s\n' "$relay_key" | "${noh[@]}" ./bin/relayctl config set api_key --stdin --json) ||
    fail "config set api_key --stdin failed"
if grep -qF "$relay_key" <<<"$set_key_out"; then
    fail "config set api_key --stdin leaked api_key"
fi
[ "$(perm_of "$expected_cfg")" = "600" ] || fail "config.json mode changed after config set"

if (cd "$agy_skill_dir" && "${noh[@]}" ./bin/relayctl config set max_concurrent 99 >/dev/null 2>&1); then
    fail "config set max_concurrent 99 should have failed"
fi
if (cd "$agy_skill_dir" && "${noh[@]}" ./bin/relayctl config set unknown_key val >/dev/null 2>&1); then
    fail "config set unknown_key should have failed"
fi

# Verify relayd + doctor --probe load config purely from ~/.junk-drawer/relay/config.json with zero env overrides
doc_home_cfg=$(cd "$codex_sim_skill" && "${noh[@]}" ./bin/relayctl doctor --probe --json) ||
    fail "doctor --probe using initialized ~/.junk-drawer/relay/config.json failed: $doc_home_cfg"
if grep -qF "$relay_key" <<<"$doc_home_cfg"; then
    fail "doctor --probe leaked api_key from config.json"
fi
jq -e --arg url "$mock_base_url" --arg sock "$expected_state/relayd.sock" '
    .ok == true and
    .daemon.reachable == true and
    .probe.ok == true and
    .probe.status == 200 and
    .config.base_url == $url and
    .config.model == "coder-35b" and
    .config.max_concurrent == 6 and
    .config.api_key_configured == true and
    .config.socket_path == $sock
' <<<"$doc_home_cfg" >/dev/null || fail "unexpected doctor report from ~/.junk-drawer/relay: $doc_home_cfg"
[ "$(perm_of "$expected_state/relayd.sock")" = "600" ] || fail "unified home relayd.sock mode != 600"

(cd "$codex_sim_skill" && "${noh[@]}" ./bin/relayctl shutdown >/dev/null) ||
    fail "shutdown of unified home relayd failed"
ok

echo "relay 3-host E2E tests passed ($pass_n/12 checks)"
