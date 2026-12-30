# relay (0.3.6)

Non-blocking async subagent orchestration plugin (`relayd` / `relayctl`) multiplexing **one** `codex app-server` child process across concurrent worker threads, with a built-in streaming `/v1/responses <-> /v1/chat/completions` SSE bridge for any OpenAI-compatible API endpoint, 3-layer `Repo > Plugin > Global` Skill & MCP Hub discovery, a fail-closed Trust Gate, and native host workflows for **Claude Code**, **Antigravity CLI (`agy`)**, and **Codex CLI**.

## Installation

### Claude Code

```text
/plugin marketplace add Krab00/junk-drawer
/plugin install relay@junk-drawer
/reload-plugins
```

Or install in one step on Claude Code 2.1.275+:

```text
/plugin install relay --marketplace Krab00/junk-drawer
```

For local checkout development, use `/plugin marketplace add /abs/path/to/junk-drawer` then `/plugin install relay@junk-drawer`. Configure `base_url`, `api_key`, `model`, `max_concurrent`, and `wire_mode` in `/config` under `relay` (backed by `.claude-plugin/plugin.json` `userConfig`) or via environment variables.

### Antigravity CLI (`agy`)

Build and install the dereferenced native `agy` package (`.antigravity-plugin/plugin.json` + `skills/relay:relay/` + root `hooks.json`) into `${AGY_PLUGINS_DIR:-~/.gemini/config/plugins}`:

```bash
bin/agy-plugin.sh --plugin relay --validate
```

Pass `--out <dir>` (or `--dest <dir>`) to stage into a custom directory and validate strictly with `agy plugin validate <dir>/relay --strict`. Invoke the skill as `/relay:relay`.

### Codex CLI

```bash
codex plugin marketplace add Krab00/junk-drawer
codex plugin add relay@junk-drawer
```

For a local checkout, run `codex plugin marketplace add .` from the repo root, then `codex plugin add relay@junk-drawer`. Invoke the skill as `$relay`.

> **Note:** Codex drops plugin-root symlinks (`plugins/relay/bin`) during installation, while preserving real files under `skills/relay/bin/`. Both `SKILL.md` and Codex invocations always execute `./bin/relayctl` directly inside the skill directory.

### Skills-only (`npx skills`)

```bash
npx skills add Krab00/junk-drawer --skill relay
```

`skills/relay/` is self-contained (zero `../` references, zero external npm dependencies).

---

## Setup & Configuration

`relay` works with any OpenAI-compatible `/v1/chat/completions` (default `wire_mode = "chat_bridge"`) or `/v1/responses` (`wire_mode = "responses"`) endpoint (for example a local gateway at `http://localhost:4000/v1`, `https://openrouter.ai/api/v1`, or `https://api.openai.com/v1`). `base_url` is unset by default and fails closed on worker launch or `--probe` until configured.

Initialize the unified `~/.junk-drawer/relay/` home (directories `0700`, `config.json` written atomically with `0600`) and inspect or update settings with `relayctl init` and `relayctl config`:

```bash
# Initialize ~/.junk-drawer/relay/ reading the API key safely from stdin (never touches shell history/argv):
printf '%s\n' "$RELAY_API_KEY" | ./plugins/relay/skills/relay/bin/relayctl init \
  --base-url "http://localhost:4000/v1" --model "coder-35b" --api-key-stdin --json

# Or inspect / update individual config keys later:
./plugins/relay/skills/relay/bin/relayctl config path
./plugins/relay/skills/relay/bin/relayctl config show --json
./plugins/relay/skills/relay/bin/relayctl config set base_url "http://localhost:4000/v1"
./plugins/relay/skills/relay/bin/relayctl config set max_concurrent 8
./plugins/relay/skills/relay/bin/relayctl config set api_key --stdin < ./relay.key

# Verify Node, codex app-server, relayd socket, and GET <base_url>/models:
./plugins/relay/skills/relay/bin/relayctl doctor --probe --json
```

Or use environment overrides per shell (`RELAY_BASE_URL`, `RELAY_API_KEY`, `RELAY_MODEL`, `RELAY_HOME`, `JUNK_DRAWER_HOME`).

### Unified Home & Configuration Precedence (highest to lowest)

1. **Per-call CLI / RPC / Mod flags**: CLI/RPC flags `--base-url`, `--api-key`, `--model`, `--reasoning-effort`, `--max-concurrent`, `--wire-mode` (or `WorkerStart` arguments `base_url`, `model`, `reasoning_effort`, `max_concurrent`, `wire_mode`, `sandbox` — `api_key` is never a `WorkerStart` argument and is resolved strictly from Claude Code `userConfig`, matched model profile, environment variables, or `config.json`).
2. **Matched model profile (`config.json` `models.<name>`)**: When the selected model matches an alias in `models`, its `model` ID and any profile-level `base_url`, `api_key` / `api_key_file`, `wire_mode`, and `reasoning_effort` override environment and top-level defaults.
3. **Environment variables**:
   - `base_url`: `RELAY_BASE_URL` -> config file `base_url` -> `""` (unset; fails closed until configured)
   - `api_key`: `RELAY_API_KEY` -> config file `api_key` -> config file `api_key_file` -> `""` (optional for unauthenticated local gateways)
   - `model`: `RELAY_MODEL` -> config file `model` -> `""`
   - `reasoning_effort`: `RELAY_REASONING_EFFORT` -> config file `reasoning_effort` -> unset (`none` | `minimal` | `low` | `medium` | `high` | `xhigh`; per-call overrides always win, and unset omits `model_reasoning_effort` / `effort`)
   - `max_concurrent`: `RELAY_MAX_CONCURRENT` -> config file `max_concurrent` -> `8` (validated integer `1..64`; when explicitly set in `config.json`, acts as a hard upper ceiling for per-call `--max-concurrent`, `RELAY_MAX_CONCURRENT`, `WorkerStart`, and daemon `start` RPC overrides)
   - `wire_mode`: `RELAY_WIRE_MODE` -> config file `wire_mode` -> `"chat_bridge"` (`"chat_bridge"` | `"responses"`)
4. **Top-level config file & Claude Code `userConfig`**: `${RELAY_CONFIG:-<relay_home>/config.json}` where `<relay_home>` is `${RELAY_HOME:-${JUNK_DRAWER_HOME:-~/.junk-drawer}/relay}` (Claude Code Mod options pass through when set).

Example `~/.junk-drawer/relay/config.json` (`0600` permissions):

```json
{
  "base_url": "http://localhost:4000/v1",
  "api_key_file": "./relay.key",
  "model": "coder-35b",
  "max_concurrent": 8,
  "wire_mode": "chat_bridge"
}
```

Supported `relayctl config` keys: `base_url`, `api_key`, `api_key_file`, `model`, `reasoning_effort`, `max_concurrent`, `wire_mode`, `retry_max_attempts`, `retry_max_wait_ms`, `mcp_idle_ttl_ms`, `mcp_idle_ttl_s`, `mcp_direct_tool_limit`.

> **Security**: `api_key` is kept strictly in process memory (`RELAY_API_KEY` is scrubbed before spawning `codex app-server` and MCP servers), stored only in `0600` `config.json` (or `api_key_file`), strictly redacted (`<redacted>`) by `init` / `config show` / `config get` / `config set` / `models` / `doctor` / `status`, and never written to `codex-home/config.toml`. `api_key` inheritance is origin-bound — overriding `base_url` or using a custom-endpoint profile with a different origin never forwards another endpoint's key — and embedded URL credentials (`user:pass@host`) in `base_url` are rejected.

### Multiple Models & Descriptions (`models` catalog)

Define named model aliases in `~/.junk-drawer/relay/config.json` under `models` so orchestrating agents can pick the right model for each subtask (including per-model endpoints, credentials, or wire modes):

```json
{
  "base_url": "http://localhost:4000/v1",
  "api_key_file": "./relay.key",
  "model": "fast",
  "max_concurrent": 8,
  "wire_mode": "chat_bridge",
  "models": {
    "fast": {
      "model": "coder-fast",
      "description": "Fast local model for read-only audits, search, and small edits",
      "base_url": "http://127.0.0.1:8000/v1"
    },
    "deep": {
      "model": "reasoning-large",
      "description": "Stronger reasoning model for complex refactors and architecture reviews",
      "base_url": "https://api.example.com/v1",
      "api_key_file": "./deep.key",
      "wire_mode": "responses"
    }
  }
}
```

Manage the catalog from the CLI:

```bash
# List configured model aliases, descriptions, and default marker
./plugins/relay/skills/relay/bin/relayctl models list

# Add or update a model profile (optional --base-url, --api-key-file/--api-key-stdin, --wire-mode, --reasoning-effort/--clear-reasoning-effort, --max-concurrent/--clear-max-concurrent, --default)
./plugins/relay/skills/relay/bin/relayctl models add fast \
  --model "coder-fast" \
  --description "Fast local model for read-only audits, search, and small edits" \
  --base-url "http://127.0.0.1:8000/v1" \
  --reasoning-effort low \
  --max-concurrent 2

# Set the default alias or remove an entry
./plugins/relay/skills/relay/bin/relayctl models default deep
./plugins/relay/skills/relay/bin/relayctl models rm fast
```

- **Precedence**: explicit CLI/tool flag (`--base-url`, `--wire-mode`, `--reasoning-effort`, `--api-key`) > matched `models.<name>` profile > environment variables (`RELAY_*`) > top-level `config.json` defaults. Raw model IDs not listed in `models` still pass through unchanged.
- **Per-model concurrency & live updates**: optional `models.<name>.max_concurrent` (`1..64`) caps concurrent turns for that model independently (with non-head-of-line-blocking FIFO queueing so a saturated model never blocks another model with free slots). When global `max_concurrent` is not explicitly set in `config.json`, per-model limits combine naturally (e.g. `2 + 1 = 3`); when global `max_concurrent` IS set in `config.json`, it acts as an additional outer ceiling. Running `relayctl config set/unset max_concurrent` (or `reasoning_effort`) and `relayctl models add/rm` reloads a running `relayd` live without restarting or killing in-flight jobs (and never spawns `relayd` when stopped).
- **Updating profiles**: `relayctl models add <existing>` updates the named profile while preserving omitted optional fields (`base_url`, `api_key` / `api_key_file`, `wire_mode`, `reasoning_effort`, `max_concurrent`).
- **How each host surfaces model descriptions**:
  - **Claude Code**: dynamically embeds the configured model catalog and descriptions into the `mcp__relay__WorkerStart` tool description so the agent sees every alias and its purpose when launching workers.
  - **Antigravity CLI (`agy`)**: injects the configured model catalog at session startup via the packaged root `hooks.json` `SessionStart` hook (`./skills/relay:relay/bin/relayctl agy-hook SessionStart`), paired with `SKILL.md`.
  - **Codex CLI**: guided by `SKILL.md` to run `./bin/relayctl models` to inspect available aliases and descriptions before calling `./bin/relayctl start --model <name>`.

---

## Architecture

1. **Single-daemon multiplexer (`relayd`)**:
   - Zero external npm dependencies (Node.js `>= 22.15` built-ins only).
   - Listens on a `0600` Unix domain socket (`${RELAY_SOCK:-${RELAY_STATE_DIR:-<relay_home>/state}/relayd.sock}` inside a `0700` state directory under `${RELAY_HOME:-${JUNK_DRAWER_HOME:-~/.junk-drawer}/relay}/state`), guarded by `relayd.lock` / `relayd.pid` and auto-spawned on demand by `relayctl`.
   - Runs **one** `codex app-server --listen stdio://` child process (`capabilities: { experimentalApi: true }`) with an isolated `CODEX_HOME="${RELAY_STATE_DIR:-<relay_home>/state}/codex-home"` so your personal `~/.codex` sessions are never mutated.
   - Enforces a strict FIFO concurrency semaphore (`max_concurrent`, `1..64`, default `8`, plus optional per-model `models.<name>.max_concurrent` caps): excess jobs return `{ status: "queued" }` immediately and promote in non-head-of-line-blocking FIFO order as slots free. Explicit `config.json` `max_concurrent` acts as a hard ceiling for per-call overrides; `relayctl config set/unset max_concurrent` and `relayctl models add/rm` live-reload `relayd` without restarting or interrupting in-flight jobs.
2. **Built-in `/v1/responses <-> /v1/chat/completions` streaming SSE bridge (`bridge.mjs`)**:
   - In `wire_mode = "chat_bridge"` (default), `relayd` starts an internal loopback HTTP server on `127.0.0.1:0` protected by a per-process 256-bit `RELAY_BRIDGE_TOKEN`.
   - Translates `codex app-server` `POST /v1/responses` requests (`instructions`, `input` messages, `function_call`, `function_call_output`, `tools`, `reasoning.effort`) into `POST <base_url>/chat/completions` with `stream: true` and `stream_options: { include_usage: true }` for any OpenAI-compatible backend.
   - Translates streaming Chat Completions chunks (`delta.content`, `delta.reasoning_content` / `delta.reasoning`, incremental `delta.tool_calls`, `usage`, `finish_reason`) back into Responses API SSE events (`response.created`, `response.in_progress`, `response.output_item.added`, `response.output_text.delta`, `response.reasoning_summary_text.delta`, `response.function_call_arguments.delta`, `response.output_item.done`, `response.completed`).
   - Honors HTTP `429`, `503` (except non-transient errors such as `error.code === "model_not_loaded"`), and `529` `Retry-After` headers (integer seconds or HTTP-date) with bounded jittered backoff (`RELAY_RETRY_MAX_ATTEMPTS`, `RELAY_RETRY_MAX_WAIT_MS`).
   - In `wire_mode = "responses"`, forwards `/v1/responses` directly to `<base_url>/responses`.
3. **Job state machine & `ask_boss`**:
   - States: `queued` -> `running` <-> `waiting_for_boss` -> `done` | `failed` | `cancelled`.
   - `send` on `running` calls `turn/steer` mid-turn; `send` on `waiting_for_boss` resolves the open `ask_boss` `item/tool/call` RPC and resumes execution; `send` on terminal jobs (`done` / `failed` / `cancelled`) starts a follow-up `turn/start` on the same `thread_id`.

---

## Non-Blocking Host Workflows

### Claude Code (`hosts/claude-code/register.ts`)

Loaded via `hooks/hooks.json`, the Claude Code Mod registers five concurrency-safe tools (`isConcurrencySafe: true`):

- `mcp__relay__WorkerStart`: Launches a worker asynchronously and returns `{ job_id, thread_id, status }` immediately.
- `mcp__relay__WorkerSend`: Steers a `running` turn, answers `waiting_for_boss` (`ask_boss`), or starts a follow-up turn.
- `mcp__relay__WorkerStatus`: Inspects job progress, active step/tool, pending question, and output.
- `mcp__relay__WorkerCancel`: Interrupts an active or queued worker.
- `mcp__relay__WorkerDoctor`: Checks `node`, `codex`, `relayd`, redacted config, and optional `/models` probe.

#### Interactive UI: `/ctasks`, `Ctrl+X T`, and Native `/tasks`

`relay` integrates with Claude Code's UI using a hybrid model:

- **`/ctasks` & `Ctrl+X T` (dedicated Relay Agents panel)**: Press `Ctrl+X T` from the prompt or run `/ctasks` to toggle an interactive pane dedicated exclusively to your `relay` workers. Each row shows status (`●` running, `❓` `waiting_for_boss`, `⏳` queued, `✓` done, `✗` failed/cancelled), task label, upstream model badge, human-readable current step (e.g., `bash: ls plugins/`, `mcp: okf/search`, `thinking...`, `writing answer...`), elapsed timer, and token count. Select a worker with `↑`/`↓` (`Enter` expands output & recent tool calls, `x` cancels the selected worker, `f` cycles `All | Active | Done`, `r` refreshes from `relayd`, `q` closes the pane).
- **Native `/tasks` ("Agents") integration**: Every main-loop relay worker is mirrored as a zero-token background subagent (`relay:runner`, hidden from the model's `Agent` picker) so it appears natively under the prompt (`Shift+↓`) and inside `/tasks` with customized `AgentRow` progress (`● relay: <label> [<model>] · <step> · <elapsed>`). Press `Enter` in `/tasks` to inspect the live step transcript, or press `x` (`Ctrl+X Ctrl+K` for all) to stop the underlying `relayd` worker immediately.
- **Automatic wakeup (zero polling)**: Terminal completions deliver natively to the main loop via `SubagentHandback` (or fall back to non-blocking prompt submission in headless/unsupported hosts), while mid-turn `ask_boss` pauses wake the main loop immediately so you can reply via `WorkerSend` while the worker remains live in `/tasks`. CC subagent callers receive wakeups directly via agent messaging (falling back to the main loop if unreachable). State and open panels survive `/clear` and `/resume`.

### Antigravity CLI (`agy`)

Invoke `/relay:relay` (staged under `skills/relay:relay/`). Use `./bin/relayctl` from the skill directory:

```bash
# 0. Inspect configured model catalog (also auto-injected by the agy SessionStart hook)
./bin/relayctl models

# 1. Start workers non-blocking (returns immediately with job_id + thread_id)
./bin/relayctl start --read-only --cwd /path/to/repo --caller-host agy --model fast --prompt "Audit auth flow"
./bin/relayctl start --read-only --cwd /path/to/repo --caller-host agy --prompt "Audit test gaps"

# 2. Launch reactive wait in background via run_command (WaitMsBeforeAsync: 500; NO sleep loops)
./bin/relayctl wait --any <job_1> <job_2> --timeout 60s

# 3. When woken on waiting_for_boss or running steer (--job/--message or -- safely handles leading "-"):
./bin/relayctl send --job <job_id> --message "Proceed with option B"

# 4. Inspect compact worker table (non-spawning), drain events, or check full status:
./bin/relayctl ps [--all | --active | --done] [--limit 20] [--json]
./bin/relayctl inbox
./bin/relayctl status <job_id>
```

### Codex CLI (`$relay`)

Invoke `$relay` and run `./bin/relayctl` inside the installed skill directory (`skills/relay/`):

```bash
# Inspect configured models and their descriptions, then launch non-blocking worker(s)
./bin/relayctl models
./bin/relayctl start --read-only --cwd /path/to/repo --caller-host codex --model fast --prompt "Review module boundaries"

# Block reactively until any worker needs ask_boss or completes
./bin/relayctl wait --any <job_id> --timeout 60s

# Steer mid-turn, answer ask_boss, or run a follow-up turn on the same thread (safe even for leading "-")
./bin/relayctl send --job <job_id> --message "Use the strict validator"

# Inspect compact table (non-spawning) / full status / drain / cancel
./bin/relayctl ps [--all | --active | --done] [--limit 20] [--json]
./bin/relayctl status [job_id]
./bin/relayctl inbox [--peek]
./bin/relayctl cancel <job_id>
```

---

## 3-Layer Discovery (`Repo > Plugin > Global`), Trust Gate & Pooled MCP Hub

Every job resolves Skills and MCP servers through `resolveWorkspaceContext(cwd, callerHost)` with strict **`Repo > Plugin > Global`** precedence:

- **Skills**:
  - **Global**: `~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`, `~/.gemini/config/skills`
  - **Enabled Plugins**: Claude Code (`~/.claude/settings.json` + `installed_plugins.json`), Codex (`~/.codex/config.toml` + `plugins/cache`), `agy` (`~/.gemini/config/plugins/*/.in_use` or `.antigravity-plugin/plugin.json`)
  - **Repo**: Walks git top-level down to `cwd` collecting `.{agents,claude,codex,gemini}/skills`
  - Deduplicated by skill `name`; shadowed global/plugin skills are disabled per thread via `skills.config`.
- **MCP Sources**:
  - **Global / Plugin (`scope_key = "global"`)**: `~/.claude.json` (`mcpServers`), `~/.codex/config.toml` (`[mcp_servers.*]`), `~/.gemini/config/mcp_config.json`, and enabled plugin MCP configs.
  - **Repo (`scope_key = canonicalRepoRoot`)**: `~/.claude.json` (`projects[repo].mcpServers`), `<repo>/.mcp.json`, `<repo>/.codex/config.toml`, `<repo>/.agents/mcp_config.json`.
- **Fail-Closed Trust Gate**:
  - **Claude Code**: `projects[repo].hasTrustDialogAccepted === true`; `.mcp.json` servers must appear in `enabledMcpjsonServers` (or `enableAllProjectMcpServers === true`) and never in `disabledMcpjsonServers`.
  - **Antigravity CLI (`agy`)**: `<repo>` (or ancestor) must be listed in `${ANTIGRAVITY_APP_DATA_DIR:-~/.gemini/antigravity-cli}/settings.json` (`trustedWorkspaces`).
  - **Codex CLI**: `[projects."<repo>"]` must have `trust_level = "trusted"` in `~/.codex/config.toml`.
  - Untrusted repo stdio MCP commands are **never executed** and appear under `blocked_mcp_servers`.
- **Pooled MCP Hub (`mcp-hub.mjs`)**:
  - Supports `stdio` (NDJSON) and `Streamable HTTP` (`POST` + SSE/JSON) servers, pooled by `(scope_key, server_name)` so many concurrent workers share **1** MCP server PID.
  - Repo-scoped connections shut down cleanly after idle TTL (`RELAY_MCP_IDLE_TTL_S`, default `600s`).
  - Exposes `mcp_list_tools` + `mcp_call_tool` (plus direct `mcp_<server>__<tool>` when total tools <= `RELAY_MCP_DIRECT_TOOL_LIMIT`, default `16`, or native `deferLoading: true` namespaces in `responses` mode on `gpt-5*`).
  - **Read-only workers disable MCP hub tools**: jobs started with `read_only: true` or `sandbox: "read-only"` receive no MCP hub tools (`dynamicTools` has no MCP entries and `<workspace_mcp_servers>` is omitted from developer instructions), and all MCP calls (`mcp_list_tools`, `mcp_call_tool`, direct `mcp_<server>__<tool>`, and namespaced calls) are refused with an explicit error without reaching the hub.

Inspect discovery, Trust Gate status, and live pooled connections at any time:

```bash
./plugins/relay/skills/relay/bin/relayctl context --cwd . --caller-host auto
./plugins/relay/skills/relay/bin/relayctl mcp
```

---

## Troubleshooting (`doctor`)

Run the diagnostic command (or `mcp__relay__WorkerDoctor` in Claude Code):

```bash
./plugins/relay/skills/relay/bin/relayctl doctor --probe --json
```

Common checks and fixes:

- **`node.ok: false`**: Upgrade Node.js to `>= 22.15.0` (only Node built-ins are required; `npm install` is never needed).
- **`codex.ok: false`**: Install `codex-cli >= 0.145.0` on `PATH` or set `RELAY_CODEX_BIN=/path/to/codex`.
- **`base_url_configured: false` / `probe.ok: false` / HTTP `401`**: Configure `base_url` via `relayctl init --base-url <url>`, `relayctl config set base_url <url>`, or `RELAY_BASE_URL`, verify `RELAY_API_KEY` (if required by your gateway), and confirm `<base_url>/models` is reachable.
- **Stale daemon or socket error**: Inspect `${RELAY_STATE_DIR:-${RELAY_HOME:-${JUNK_DRAWER_HOME:-~/.junk-drawer}/relay}/state}/relayd.log`, then run `relayctl shutdown` to stop `relayd` cleanly; the next `relayctl` call respawns it.
- **Repo MCP server missing (`blocked_mcp_servers`)**: Run `relayctl context --cwd <repo> --caller-host <claude|codex|agy>` to see which host Trust Gate check rejected it.
- **Rate limits (`429` / `529`)**: Tune `RELAY_RETRY_MAX_ATTEMPTS` (default `4`, `0..10`) and `RELAY_RETRY_MAX_WAIT_MS` (default `60000`, `0..300000`).
- **Linux sandbox (`bwrap` vs Landlock)**: On Linux, `relayd` automatically probes `codex sandbox -- /bin/true` and falls back to `features.use_legacy_landlock = true` when AppArmor/userns blocks bubblewrap (`bwrap`); check `daemon.linux_sandbox` in `relayctl doctor` or override via `RELAY_LINUX_SANDBOX=auto|bwrap|landlock`. While legacy Landlock fallback mode is active, `workspace-write` (the default) fails in Codex (exit `101` for both shell commands and `apply_patch`), so `relayd`/`WorkerStart` rejects `workspace-write` immediately and `relayctl doctor`/`WorkerDoctor` reports a warning that `workspace-write` is unavailable; `read-only` jobs still run (pass `read_only: true` / `--read-only` or `sandbox: "read-only"`), or repair `bwrap` to leave fallback mode.
