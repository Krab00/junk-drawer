---
name: relay
description: Spawn, steer, monitor, pause/answer (ask_boss), and resume concurrent background worker jobs. Use when delegating non-blocking subtasks to parallel workers via relayctl/relayd or Claude Code WorkerStart/WorkerSend tools.
argument-hint: "[init | config | models | ps | start | send | status | wait | inbox | cancel | subscribe | context | mcp | doctor | shutdown]"
---

# relay (0.3.6)

`relay` orchestrates concurrent, non-blocking background workers multiplexed over a single `codex app-server` daemon (`./bin/relayd`) driven by `./bin/relayctl`. Its built-in loopback HTTP bridge translates OpenAI Responses API calls (`POST /v1/responses`) into streaming `/v1/chat/completions` SSE for any configured OpenAI-compatible gateway or passes `/v1/responses` through directly (`wire_mode = "responses"`).

## Host Workflows (Non-Blocking)

### Claude Code

Use the registered concurrency-safe Mod tools (`isConcurrencySafe: true`) instead of shell polling:

1. **Preflight**: Call `mcp__relay__WorkerDoctor` (`{ probe: true }`) if endpoint or `codex` health is unverified.
2. **Launch non-blocking**: Call `mcp__relay__WorkerStart` (`{ prompt, cwd, read_only, sandbox, model, reasoning_effort, base_url, wire_mode, max_concurrent, instructions }`). Configured models and their descriptions from `~/.junk-drawer/relay/config.json` are automatically shown in `WorkerStart`, and `model` accepts either an alias from the catalog or a raw model ID. `reasoning_effort` (`none|minimal|low|medium|high|xhigh`) overrides any configured default per call. Returns `{ job_id, thread_id, status }` (`"running"` or `"queued"`) immediately.
3. **Monitor & stop natively**:
   - Press **`Ctrl+X T`** or run **`/ctasks`** to open the dedicated interactive Relay Agents panel (shows only `relay` workers with true model badge, human-readable step, elapsed time, token usage, `ask_boss` question box, tool call history, and output preview; hotkeys: `↑`/`↓` select, `Enter` expand, `x` cancel, `f` filter, `r` refresh, `q` close).
   - Main-loop workers also appear natively in **`/tasks`** and under the prompt (**`Shift+↓`**) via zero-token mirror subagents; press **`Enter`** to view live steps or **`x`** to stop a worker immediately.
4. **Wait via automatic wakeup**: End your turn or continue independent work — never poll in a loop. Terminal completions hand back automatically via native subagent handback (with non-blocking prompt fallback when puppets are unavailable), mid-turn `ask_boss` pauses wake the main loop immediately, and CC subagent callers receive direct agent messages.
5. **Steer / answer / continue**: Call `mcp__relay__WorkerSend` (`{ job_id, message }`) to steer a `running` turn (`turn/steer`), answer a `waiting_for_boss` `ask_boss` pause, or start a follow-up turn on a finished thread. Use `mcp__relay__WorkerStatus` to inspect full output and `mcp__relay__WorkerCancel` to interrupt a job.

### Antigravity CLI (`agy`)

Invoke `./bin/relayctl` directly from this skill directory (`/relay:relay`, where `./bin/relayctl` and `./bin/relayd` are staged without symlinks). When `models` are configured in `~/.junk-drawer/relay/config.json`, the `SessionStart` hook automatically injects the model catalog and descriptions into session context (and `./bin/relayctl models` inspects or updates it anytime):

1. **Launch non-blocking**:
   ```bash
   ./bin/relayctl start --cwd <dir> --caller-host agy --model <name> --prompt "<task>"
   ```
   Pass `--model <name>` (a catalog alias or raw model ID; omit to use the configured default), `--reasoning-effort <none|minimal|low|medium|high|xhigh>` to override the configured default per call, `--read-only` for parallel audits/reviews in a shared directory, or `--max-concurrent <1..64>` to throttle. For multi-line briefs or role instructions without shell metacharacters, use `--prompt-file <path>` (mutually exclusive with `--prompt`) and `--instructions-file <path>` (mutually exclusive with `--instructions`).
2. **Reactive wakeup (never `sleep`-poll)**:
   Run the barrier in the background with `run_command` setting `WaitMsBeforeAsync: 500`:
   ```bash
   ./bin/relayctl wait --any <active_job_ids...> --timeout 60s
   ```
   End your turn (or work on other tasks) while it waits; the system wakes you as soon as any worker finishes or calls `ask_boss` (`status: "waiting_for_boss"`).
3. **Respond & resume**:
   - If `triggered.status === "waiting_for_boss"`, reply via `./bin/relayctl send --job <job_id> --message "<answer>"` (or `./bin/relayctl send <job_id> -- "<answer>"`; positional messages starting with `-` are also handled safely), then launch another background `./bin/relayctl wait --any <remaining_job_ids...> --timeout 60s` (`WaitMsBeforeAsync: 500`).
   - While `running`, steer mid-turn anytime via `./bin/relayctl send --job <job_id> --message "<directive>"`.
   - After `done`/`failed`/`cancelled`, send a follow-up turn on the same `thread_id` via `./bin/relayctl send --job <job_id> --message "<prompt>"`.
4. **Inspect & drain**:
   - `./bin/relayctl ps [--all | --active | --done] [--limit <N>] [--json]` — compact, aligned worker table (`ID`, `STATE`, `MODEL`, `STEP/ACTIVITY`, `AGE`, `TOKENS`) ready to paste or inspect in chat; **non-spawning** by default (returns `No active relay workers.` when `relayd` is stopped).
   - `./bin/relayctl status [job_id]`
   - `./bin/relayctl inbox [--peek]`
   - `./bin/relayctl cancel <job_id>`
   - `./bin/relayctl subscribe [job_id] [--until-terminal]`
   - `./bin/relayctl doctor --probe --json`

### Codex CLI (`$relay`)

Codex drops plugin-root symlinks on install, so always run `./bin/relayctl` directly from this skill directory:

1. **Check configured models & launch non-blocking**:
   Run `./bin/relayctl models` first to see configured models and what each is for, then pass `--model <name>` (alias or raw model ID; omit for default) to `start`:
   ```bash
   ./bin/relayctl models
   ./bin/relayctl start --cwd <dir> --caller-host codex --model <name> --prompt "<task>"
   ```
   (`--read-only` or `--sandbox read-only` for safe parallel read-only tasks; read-only workers receive no MCP hub tools and cannot execute MCP tools; returns `{ job_id, thread_id, status }` immediately.)
2. **Reactive wait & inbox**:
   - `./bin/relayctl wait --any <active_job_ids...> --timeout 60s` — returns as soon as any target worker reaches `waiting_for_boss`, `done`, `failed`, or `cancelled`.
   - `./bin/relayctl inbox` (or `--peek`) — read and drain queued `ask_boss` questions and completion notifications.
3. **Steer / answer / follow up / inspect / cancel**:
   - `./bin/relayctl send --job <job_id> --message "<message>"` (or `./bin/relayctl send <job_id> -- "<message>"`, safe even when `<message>` begins with `-`) — mid-turn `turn/steer` when `running`, `ask_boss` answer when `waiting_for_boss`, or follow-up `turn/start` after completion.
   - `./bin/relayctl ps [--all | --active | --done] [--limit <N>] [--json]` — compact aligned worker table (`ID`, `STATE`, `MODEL`, `STEP/ACTIVITY`, `AGE`, `TOKENS`), non-spawning when `relayd` is idle.
   - `./bin/relayctl status [job_id]`, `./bin/relayctl cancel <job_id>`, `./bin/relayctl doctor [--probe --json]`, `./bin/relayctl shutdown`.

## 3-Layer Discovery, Trust Gate & Pooled MCP Hub

Every worker resolves Skills and MCP servers with **`Repo > Plugin > Global`** precedence:
- **Skills**: Global (`~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`, `~/.gemini/config/skills`) < Enabled Plugins < Repo (`.{agents,claude,codex,gemini}/skills`), deduplicated by skill name.
- **Pooled MCP Hub & Trust Gate**: Repo MCP sources (`.mcp.json`, `~/.claude.json` project servers, `.codex/config.toml`, `.agents/mcp_config.json`) are gated fail-closed by the caller host's workspace trust (`hasTrustDialogAccepted` + `enabledMcpjsonServers` for Claude Code, `trustedWorkspaces` for `agy`, `trust_level = "trusted"` for Codex). Trusted servers share 1 pooled stdio/HTTP connection per `(scope_key, server_name)`. (Note: Read-only jobs have all MCP hub tools disabled.)
- Inspect resolved workspace context and live MCP pool stats with:
  - `./bin/relayctl context --cwd <dir> [--caller-host <auto|claude|codex|agy>]`
  - `./bin/relayctl mcp`

## Configuration & Unified Home (`~/.junk-drawer/relay/`)

Initialize or manage `${RELAY_HOME:-${JUNK_DRAWER_HOME:-~/.junk-drawer}/relay}` (`0700` home/state dirs, `0600` atomic `config.json`) via `./bin/relayctl`:

- `./bin/relayctl init [--base-url <url>] [--model <id>] [--max-concurrent <1..64>] [--wire-mode <chat_bridge|responses>] [--api-key-stdin | --api-key-file <path>] [--json]`
- `./bin/relayctl config path [--json]` / `show [--json]` / `get <key> [--json]` / `set <key> <value>` / `set api_key --stdin` / `unset <key>` (strictly redacts `api_key` in all output; `set`/`unset max_concurrent` and `reasoning_effort` live-reload a running `relayd` without restarting or killing in-flight jobs)
- `./bin/relayctl models [list] [--json]` / `add <name> --model <id> --description "<text>" [--base-url <url>] [--api-key-file <path> | --api-key-stdin] [--wire-mode <chat_bridge|responses>] [--reasoning-effort <none|minimal|low|medium|high|xhigh> | --clear-reasoning-effort] [--max-concurrent <1..64> | --clear-max-concurrent] [--default]` / `rm <name>` / `default <name>` (live-reloads a running `relayd` when present without spawning one if stopped)
  Example: `./bin/relayctl models add fast --model "coder-fast" --description "Quick audits and small edits" --base-url "http://127.0.0.1:8000/v1"` (or `--base-url "https://api.example.com/v1"`).

Precedence (highest to lowest — explicit flag > matched model profile > env var > top-level `config.json` default):

- `base_url`: `--base-url` -> matched `models.<name>.base_url` -> `RELAY_BASE_URL` -> `${RELAY_CONFIG:-${RELAY_HOME:-${JUNK_DRAWER_HOME:-~/.junk-drawer}/relay}/config.json}` -> `""` (unset; fails closed on worker launch or `--probe` until configured, e.g. `http://localhost:4000/v1` or `https://openrouter.ai/api/v1`)
- `api_key`: `--api-key` -> matched `models.<name>.api_key` / `api_key_file` -> `RELAY_API_KEY` -> `config.json` `api_key` / `api_key_file` -> empty (for unauthenticated local gateways)
- `model`: `--model` -> `RELAY_MODEL` -> `config.json` `model` (resolved via `models.<name>.model` when `<name>` matches a catalog alias, or passed through as a raw model ID returned by `GET <base_url>/models`)
- `reasoning_effort`: `--reasoning-effort` / `WorkerStart` `reasoning_effort` / `start` RPC `params.reasoning_effort` -> matched `models.<name>.reasoning_effort` -> `RELAY_REASONING_EFFORT` -> `config.json` `reasoning_effort` -> unset (omits `model_reasoning_effort` and `effort`). Allowed values: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`.
- `max_concurrent`: `--max-concurrent` -> `RELAY_MAX_CONCURRENT` -> `config.json` `max_concurrent` -> `8` (FIFO semaphore, `1..64`). When `config.json` explicitly sets `max_concurrent`, it acts as a hard upper ceiling for per-call overrides (raising above it fails fast with an error pointing to `relayctl config set max_concurrent <N>`). Optional `models.<name>.max_concurrent` sets per-model caps enforced alongside the global cap with non-blocking FIFO queueing (when global `max_concurrent` is unset in `config.json`, per-model caps combine naturally without needing a manual global bump). `relayctl config set/unset max_concurrent` and `relayctl models add/rm` update a running `relayd` live without restarting or killing in-flight jobs.
- `wire_mode`: `--wire-mode` -> matched `models.<name>.wire_mode` -> `RELAY_WIRE_MODE` -> `config.json` `wire_mode` -> `"chat_bridge"` (`"chat_bridge"` | `"responses"`)
- State & socket: `${RELAY_STATE_DIR:-<relay_home>/state}` (`0700`) holding `relayd.sock` (`0600`), `relayd.pid`/`lock`/`log`, and isolated `codex-home/` (on Linux, auto-falls back to `features.use_legacy_landlock = true` when AppArmor/userns blocks `bwrap`; override with `RELAY_LINUX_SANDBOX=auto|bwrap|landlock`). While legacy Landlock fallback mode is active, `workspace-write` (the default) is unavailable (Codex exits `101` for commands and `apply_patch`), so `WorkerStart`/`relayctl start` rejects it immediately and `WorkerDoctor`/`relayctl doctor` warns; `read-only` jobs still run (`read_only: true` / `--read-only` or `sandbox: "read-only"`), or repair `bwrap`.

## Worker Rules

1. Concurrent write workers **must** target disjoint working directories (such as separate git worktrees via `--cwd`); concurrent `--read-only` workers may share a directory.
2. Never busy-poll with `sleep`; rely on Claude Code Mod auto-wakeup, background `wait --any` (`WaitMsBeforeAsync: 500` on `agy`), or blocking `wait --any` on Codex.
3. Run `./bin/relayctl doctor --probe --json` (or `WorkerDoctor`) whenever daemon startup, `codex` binary availability, or upstream gateway connectivity is unclear.
4. Never echo, log, or commit `RELAY_API_KEY` in prompts, transcripts, or repository files.
