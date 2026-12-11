# mutualist

A Claude Code mod that registers two model-callable tools: `mcp__mutualist__Agent` (eager) and `mcp__mutualist__Doctor`
(deferred, read-only). `Agent` delegates self-contained coding, verification, or review subtasks to a non-Anthropic
model or external coding CLI (`builtin`, `opencode`, or `pi`), with multi-turn conversation continuity, ordered
failover, and endpoint pinning. On Claude Code, `builtin` delegates file and shell actions to Claude Code's native
built-in tools (`Read`, `Edit`, `Write`, `Grep`, `Glob`, `Bash`) gated by `$.tool.check` + `$.ui.ask` (when
`decision === "ask"`) + `$.tool.call`.

## Warning: install it on purpose

- **Prompts and file content go to the configured endpoint.** Everything the mutualist agent reads or runs (files, search
  matches, command output, environment metadata, and Handoff compaction summaries) is sent to the endpoint or CLI runner
  that serves the conversation.
- **Permission gate (`$.tool.check` + `$.ui.ask`) & limits:**
  - In `builtin`, every host tool call checks `$.tool.check` first and forwards only declared schema fields (explicitly
    dropping `dangerouslyDisableSandbox`, `run_in_background`, `tool`, `tool_use_id`, `consent`, and `agentId`).
  - Only `decision === "allow"` runs automatically. `decision === "deny"` is refused and returned to the model.
  - When `$.tool.check` returns `decision === "ask"`:
    - `Read` outside `write_root` is refused immediately without prompting (only explicit `allow` runs `Read` outside `write_root`).
    - All other `ask` decisions prompt the human directly via `$.ui.ask` with `["Allow once", "Allow for this conversation", "Deny"]`.
      Choosing `"Allow for this conversation"` caches consent in memory for that tool name and `mutualist_id` only
      (never persisted to disk and never shared across conversations). Picking `"Deny"`, dismissing, or running headless
      (`claude -p` / no interactive UI where `$.ui.ask` rejects) refuses the tool call.
  - **`Bash` permission matching & subshell isolation:** When `cwd === sessionCwd`, `Bash` runs the bare command
    verbatim. When `cwd !== sessionCwd`, `$.tool.check` inspects the bare `command` directly (so rules like
    `Bash(npm test:*)` still match cleanly), while execution runs inside `(cd '<cwd>' && <command>)` so an inner `cd`
    cannot move the caller's shell.
  - **CLI runner gate:** External CLI runners (`opencode`, `pi`) do not invoke `$.tool.check` per inner tool call, so
    every CLI runner start is gated beforehand via `$.tool.check` on a synthetic `Bash` call carrying the formatted
    command-line `argv` (prompting via `$.ui.ask` on `'ask'`, refusing on `'deny'` or headless).
  - **Limits of the gate:** `write_root` containment strictly confines `Edit` and `Write` (including normalized paths and
    symlink targets via `$.fs.stat(..., { resolve: true })`), while `Bash` commands are NOT path-confined by `write_root`
    and are gated solely by `$.tool.check` + this `$.ui.ask` confirmation (plus Claude Code's own Bash sandbox/rules).
- **Read-before-write:** `Edit` and `Write` on an existing file are refused unless that conversation has already read
  the file via `Read` (or created it in the same conversation). New non-existent files may be created with `Write`.
- **Mode persistence:** `mode` (`"write"` or `"read_only"`) is persisted in conversation history. A continuation without
  `mode` keeps the stored mode; switching from `read_only` to `write` requires explicit `mode: "write"`.

## Install & local update

Marketplace install:

```text
/plugin marketplace add Krab00/junk-drawer
/plugin install mutualist@junk-drawer
```

### Local marketplace update (`update-local.sh`)

When developing or testing a local install (`mutualist@mutualist-local` in `~/.local/share/mutualist-local`), bump
`"version"` in `plugins/mutualist/.claude-plugin/plugin.json` and run:

```bash
plugins/mutualist/scripts/update-local.sh
```

The script (`plugins/mutualist/skills/mutualist/scripts/update-local.sh`, symlinked at `plugins/mutualist/scripts/update-local.sh`)
exports `plugins/mutualist` from `HEAD` (or `--working-tree`) into `${MUTUALIST_LOCAL_DIR:-$HOME/.local/share/mutualist-local}`,
refuses a no-op if `installed_plugins.json` already matches that version, runs `claude plugin marketplace update mutualist-local`
and `claude plugin update mutualist@mutualist-local`, verifies `installed_plugins.json` reflects the new version, and
reminds you to run `/reload-plugins`.

### The `--plugin-dir` (`mutualist@inline`) trap

Do **not** load the same checkout with `--plugin-dir` while testing an installed marketplace copy. Claude Code assigns
a `--plugin-dir` load the plugin id `mutualist@inline`, whose settings live under `pluginConfigs["mutualist@inline"]`
separately from `pluginConfigs["mutualist@mutualist-local"]` or `pluginConfigs["mutualist@junk-drawer"]`. Using `--plugin-dir`
leaves your saved marketplace options empty and triggers `"no endpoint configured for mutualist@inline"`.

## Config

Set when you enable the plugin (`/plugin` or `/config`):

| Field | Type | Default | Meaning |
|-------|------|---------|---------|
| `base_url` | string | `""` | OpenAI-format API base of the `default` endpoint (`http://` or `https://`); POSTs to `<base_url>/chat/completions`. Required when `runner` is `builtin`; optional for `opencode` / `pi` |
| `api_key` | string, sensitive | `""` | Sent as `Authorization: Bearer <api_key>` for `builtin` endpoints (`api_key` is unused by `opencode` and `pi` CLI runners, which use their own credentials and never receive `ep.apiKey`); empty = no header. Kept in secure storage and redacted everywhere |
| `model` | string | `""` | Model id of the `default` endpoint (a call can override it with `model`) |
| `runner` | string (`builtin \| opencode \| pi`) | `"builtin"` | Runner for the `default` endpoint |
| `endpoints_file` | file | `""` | Absolute path of a JSON file with endpoints in preference order |
| `context_tokens` | number | `0` | Optional context window size in tokens for the `default` endpoint (`0` disables token-based compaction) |
| `compact_at_pct` | number (`1..100`) | `85` | Percentage of `context_tokens` at which mutualist trims older outputs and runs `# Handoff` compaction |
| `retention_days` | number (`>= 0`) | `30` | Days to retain `conversations/` and `outputs/` files before pruning on `session.start` (`0` disables pruning) |

Setting `mutualist.base_url` via `/config` rejects non-empty URLs lacking `http://` or `https://` immediately.

Local gateway (an OpenAI-compatible proxy on your machine, no key):

```text
base_url = http://localhost:4000/v1
api_key  =
model    = test-model
runner   = builtin
```

OpenRouter:

```text
base_url = https://openrouter.ai/api/v1
api_key  = <your OpenRouter key>
model    = vendor/model-name
runner   = builtin
```

## Several endpoints & pluggable runners

`endpoints_file` names a JSON file. The endpoint list is the `default` endpoint first (when configured), then the
file's endpoints in file order. Each entry requires `name` and `model`, plus `base_url` (`http://` or `https://`)
when `runner` is `builtin` (default). Optional entry fields: `runner` (`"builtin" | "opencode" | "pi"`),
`api_key` (`builtin` only; unused by `opencode` and `pi`), `command` (custom binary path), `args` (array of extra CLI
flags), `context_tokens`, and `compact_at_pct`. Names are unique (`default` is taken by the `/config` endpoint). The file
is read on `session.start` (for the dynamic tool description) and at every tool call.

```json
{
  "endpoints": [
    { "name": "preferred", "runner": "builtin", "base_url": "https://preferred.example.invalid/v1", "model": "vendor/model-a", "api_key": "<key>", "context_tokens": 131072, "compact_at_pct": 85 },
    { "name": "oc", "runner": "opencode", "model": "openai/gpt-4o", "args": ["--variant", "high"] },
    { "name": "pi", "runner": "pi", "model": "sonnet" }
  ]
}
```

**The file holds tokens in plain text.** Keep it outside any repository and readable only by you (`chmod 600`).

- **CLI runner argument safety (`opencode`, `pi`):** Mode flags (`--agent plan` / `--auto` for `opencode`, `--tools read,grep,find,ls` for `pi`)
  are placed **after** `ep.args` so custom flags cannot override read-only mode, `--` always precedes `prompt` for both
  `opencode` and `pi`, and conflicting mode flags in `ep.args` (`--auto`, `--agent`, `--tools`, `--dangerously-*`) are
  rejected before spawning in `read_only` mode. Exit codes `!= 0`, truncated stdout (`> 4 MiB`), and empty output return errors (never `done`).
- **Failover (new conversation):** a call without `mutualist_id` tries endpoints in order. `builtin` endpoints
  stream SSE (`stream: true`, `stream_options: { include_usage: true }`) and handle retries; `opencode` and `pi` run via
  `$.process.run(argv)` (never `bash -c`). **Post-start CLI runner errors never fail over** to avoid duplicate side effects:
  failover happens only on pre-spawn errors (such as missing binary `ENOENT`/`EACCES`). Permission denials also stop immediately.
  The first endpoint that answers is recorded (by name) and serves the rest of the conversation.
- **Pinning (later turns):** a call with `mutualist_id` stays on its recorded endpoint (and `runner_session_id` for
  `opencode` / `pi`). Failures return a typed error naming the endpoint without moving the conversation.

## Tools

### `mcp__mutualist__Agent`

At `session.start`, `Agent` is registered with a dynamic description (<= 4096 chars, zero keys) listing configured
endpoints in preference order and the host tools available via `$.tool.check` (works in normal sessions, Code Mode,
and subagents). Before the first `builtin` model request, if any mode-required host tool is unavailable (`Read`, `Grep`,
`Glob` in `read_only`; plus `Edit`, `Write`, `Bash` in `write`), the call fails immediately with a typed
`missing_tools` error without calling the model or falling back to `bash -c`.

Input:

| Field | Required | Meaning |
|-------|----------|---------|
| `prompt` | yes | The task, or the answer to a `needs_input` question (`""` allowed when `continue: true` or continuing an `incomplete` conversation) |
| `mutualist_id` | no | Continue this conversation |
| `continue` | no | Boolean; continue an incomplete conversation cleanly without pushing a spurious user turn |
| `model` | no | Model id for this call (default: endpoint's `model`) |
| `cwd` | no | Working directory for relative paths and commands (default: session directory) |
| `write_root` | no | Directory tree that `Edit` and `Write` are confined to (default: `cwd`) |
| `mode` | no | `"write"` (default on new conversation) or `"read_only"` (`Read, Grep, Glob, ask_caller` for `builtin`; `--agent plan` for `opencode`; `--tools read,grep,find,ls` for `pi`). Persisted in history across continuations |
| `reasoning` | no | `"off"` (sends `chat_template_kwargs: { enable_thinking: false }`) \| `"low"` \| `"medium"` \| `"high"` (sends `reasoning_effort` + `chat_template_kwargs: { enable_thinking: true }`) |
| `max_output_tokens` | no | Positive integer `max_tokens` per model response |
| `max_steps` | no | Integer `1..100` (default `50`) model requests per call |
| `timeout_s` | no | Number `1..600`; whole-call soft deadline checked before each model request (`incomplete` if exceeded) |
| `verify` | no | Shell command executed by the plugin after `done` via the P0.3 permission gate (`write` mode only; refused cleanly in `read_only`) |

The compact system prompt sent to the `builtin` model includes `cwd`, `write_root` (in write mode), OS/date (`$.session.info()`),
short Git branch and dirty file count (`$.vcs.detect` / `$.vcs.status`, refreshed on continuation), read-before-edit and
verification rules, and a fixed final report format (`Done`, `Files changed`, `Commands & exit codes`, `Not verified`).

Result (JSON text):

```json
{
  "status": "done",
  "mutualist_id": "<id>",
  "endpoint": "<name>",
  "endpoint_info": { "name": "<name>", "base_url_host": "api.example.invalid", "model": "<model>", "served_by": "node-1" },
  "mode": "write",
  "files_changed": [{ "path": "/work/app.ts", "change": "modified" }],
  "result": "<final answer>",
  "runner": "builtin",
  "model": "<model>",
  "steps": 2,
  "requests": 3,
  "usage": { "prompt_tokens": 120, "completion_tokens": 45, "total_tokens": 165, "cached_tokens": 64, "reasoning_tokens": 10 },
  "timing": { "wall_ms": 5840, "generation_ms": 840, "first_token_ms": 110, "tokens_per_s": 53.6 },
  "served_by": "node-1",
  "compacted": true,
  "verify": { "command": "npm test", "exit_code": 0, "output": "ok" }
}
```

- `status`: `"done"`, `"needs_input"` (returns `question` from `ask_caller`), or `"incomplete"` (`max_steps` / 50-request cap,
  `timeout_s`, `finish_reason: "length"` / `content_filter` / other non-`stop` reasons, or retry wait exceeding the
  remaining 3 s inline call budget). If reasoning consumes `max_output_tokens` with empty visible output, `incomplete`
  explicitly tells you so and advises increasing `max_output_tokens` or using `reasoning: "off"`.
- `endpoint` & `endpoint_info`: `endpoint` remains the string name of the serving endpoint for backward compatibility;
  `endpoint_info` adds structured metadata `{ name, base_url_host?, model, served_by? }`.
- `steps` vs `requests`: `steps` counts **executed inner tool calls** (`Read`, `Edit`, `Write`, `Grep`, `Glob`, `Bash`, or
  parsed CLI runner steps), **excluding** `ask_caller`; `requests` counts model completions/runner invocations attempted.
- `timing.generation_ms` & `tokens_per_s`: `generation_ms` sums model request duration only (excluding inner tool execution
  time and inline retry sleep); `tokens_per_s` divides `completion_tokens` by `generation_ms` only.
- `files_changed`: array of `{ path, change }` (`"created" | "modified" | "deleted"`) on every turn result, and included in error/deny objects if writes occurred before failure.
- `mode` / `mode_changed`: active mode on every turn result (`mode_changed: "read_only->write"` when explicitly escalated).
- Structured error denies (`{ deny }`): JSON containing `{ kind, retryable, endpoint?, mutualist_id?, files_changed?, message }`
  where `kind` is one of `validation | config | unknown_id | busy | missing_tools | permission_denied | auth | rate_limit | network | timeout | http | runner | context_too_large | aborted | internal`.

### `mcp__mutualist__Doctor` (deferred, read-only)

Registered at `session.start` with `isDeferred: true` and `isReadOnly: true`. Accepts `{ probe_model?: boolean }` and
returns JSON (never including any API key):

- `plugin_id`, `version`, `plugin_root`, `data_dir`, `config_error?`
- `endpoints`: each endpoint's `name`, `runner`, `model`, `base_url_host?`, `reachable` (`GET /models` for `builtin` or `--version` for CLI runners), `models_count?`, `sample_models?` (up to 10), `latency_ms?`, optional 1-token `probe_ok?` (when `probe_model: true`), and redacted `error?`
- `available_tools`: inner tools probed via `$.tool.check` in this session plus `ask_caller`
- `permission_sample`: `{ Read, Edit, Bash }` sample `$.tool.check` verdicts in `cwd`

## History, Spill-to-file, Compaction & Retention

- **Active window vs verbatim transcript:** Active model window lives in `<CLAUDE_PLUGIN_DATA>/conversations/<mutualist_id>.json`;
  a separate verbatim transcript lives in `<CLAUDE_PLUGIN_DATA>/conversations/<mutualist_id>.transcript.json` and is never
  overwritten by trimming or `# Handoff` compaction.
- **Spill-to-file (> 30,000 chars):** Tool outputs longer than 30,000 characters are redacted first, written in full to
  `<CLAUDE_PLUGIN_DATA>/outputs/<mutualist_id>/<n>.txt`, and replaced in the model window by head + tail (`first 15,000 + marker + last 15,000`)
  naming the saved path and line count so the inner agent can inspect ranges via `Read` (`offset`/`limit`).
- **85% `# Handoff` compaction:** When `context_tokens` is set and `last_prompt_tokens >= Math.floor(context_tokens * (compact_at_pct / 100))`:
  1. **Step 1 (lossless):** strips older `reasoning_content` and spills/replaces older large `tool` outputs in the active window with `[output saved to <path> (<lines> lines); use Read with offset/limit if needed]`.
  2. **Step 2 (`# Handoff`):** if still at/above threshold, runs one `enable_thinking: false` summary pass using the
     `junkd:handoff` sections (`# Handoff`, `## Objective`, `## Current state`, `## Completed work`, `## Files changed`,
     `## Decisions & gotchas`, `## Next actions`), stores `handoff_summary`, swaps older turns for `[system, handoff_message, ...recent_turns]`, keeps `.transcript.json` intact, and sets `compacted: true`.
- **Incremental redaction:** New messages and tool outputs are scrubbed immediately on insertion; a non-secret key-set
  fingerprint (`redacted_fp`) avoids re-scanning unchanged conversations on save while re-scrubbing whenever configured keys change.
- **File permissions & retention (D21):** `$.fs.write` in the Claude Code plugin API accepts only `{ ifVersion }`
  (`StoreCondition`) and exposes no `chmod`/mode argument, writing user-owned files under `CLAUDE_PLUGIN_DATA`. On
  `session.start`, files under `conversations/` and `outputs/` older than `retention_days` (default `30`, `0` disables)
  are best-effort pruned via `$.fs.list` / `$.fs.remove`.

## Limits & retries

- `max_steps` 1..100 model requests per tool call (default 50), plus `timeout_s` 1..600 whole-call soft deadline.
- SSE streaming (`stream: true`, `stream_options: { include_usage: true }`) with single-chunk and non-SSE JSON fallbacks:
  - A stream closing without `finish_reason` and without `[DONE]` returns an error (never `done`).
  - Pre-first-byte network errors retry once; mid-stream errors (after `sawFirstByte === true`) return immediately without re-running generation.
  - Truncated `tool_calls` on `finish_reason: "length"` are stripped before pushing so broken JSON never corrupts history; `content_filter` or unknown `finish_reason` returns `incomplete` naming the reason.
  - Completed turns strip `reasoning_content` before starting new turns; `trimToFit` (1 MB cap) strips any remaining `reasoning_content` first before replacing oldest `tool` outputs.
- HTTP `429`, `503`, and `529` retry up to 5 attempts; `504` fails immediately without retry. Total inline retry sleep
  per call is capped at **3 s** (`MAX_INLINE_RETRY_AFTER_S = 3`, shared across endpoints and staying inside the 10 s hook
  budget) — any wait exceeding the *remaining* inline budget returns `incomplete` with `retry_after_s` immediately instead of blocking.
- 600 s timeout per HTTP request or CLI runner invocation.

## Tests & live baseline

```bash
claude plugin validate plugins/mutualist
claude plugin test plugins/mutualist
bash tests/smoke.sh
```

All automated tests mock HTTP, host tools, and child processes. For opt-in testing against a real endpoint:

```bash
MUTUALIST_LIVE=1 MUTUALIST_BASE_URL=http://localhost:4000/v1 MUTUALIST_MODEL=<model> node plugins/mutualist/skills/mutualist/scripts/live-baseline.mjs
```
