# mutualist

A Claude Code mod that adds one model-callable tool, `mcp__mutualist__Agent`. The tool delegates self-contained
coding, e2e, or review subtasks to a non-Anthropic model or external coding CLI (`builtin`, `opencode`, or `pi`),
with multi-turn conversation continuity, ordered failover, and endpoint pinning. On Claude Code, `builtin`
delegates file and shell actions to Claude Code's native built-in tools (`Read`, `Edit`, `Write`, `Grep`, `Glob`,
`Bash`) gated by `$.tool.check` + `$.ui.ask` (when `decision === "ask"`) + `$.tool.call`.

## Warning: install it on purpose

- **Prompts and file content go to the configured endpoint.** Everything the mutualist agent reads (files, search
  matches, command output) is sent to the endpoint or CLI runner that serves the conversation.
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
    - **Limits of the gate:** `write_root` containment strictly confines `Edit` and `Write` (including normalized paths and
      symlink targets via `$.fs.stat(..., { resolve: true })`), while `Bash` commands are NOT path-confined by `write_root`
      and are gated solely by `$.tool.check` + this `$.ui.ask` confirmation (plus Claude Code's own Bash sandbox/rules).
      In addition, external CLI runners (`opencode`, `pi`) do not invoke `$.tool.check` per inner tool call.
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

The script (`skills/mutualist/scripts/update-local.sh`) exports `plugins/mutualist` from `HEAD` (or `--working-tree`)
into `${MUTUALIST_LOCAL_DIR:-$HOME/.local/share/mutualist-local}`, refuses a no-op if `installed_plugins.json` already
matches that version, runs `claude plugin marketplace update mutualist-local` and `claude plugin update mutualist@mutualist-local`,
verifies `installed_plugins.json` reflects the new version, and reminds you to run `/reload-plugins`.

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
| `api_key` | string, sensitive | `""` | Sent as `Authorization: Bearer <api_key>` for `builtin` endpoints (`opencode` and `pi` runners use their own auth and do not receive `api_key`); empty = no header. Kept in secure storage and redacted everywhere |
| `model` | string | `""` | Model id of the `default` endpoint (a call can override it with `model`) |
| `runner` | string (`builtin \| opencode \| pi`) | `"builtin"` | Runner for the `default` endpoint |
| `endpoints_file` | file | `""` | Absolute path of a JSON file with endpoints in preference order |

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
`api_key` (`builtin` only), `command` (custom binary path), and `args` (array of extra CLI flags). Names are unique
(`default` is taken by the `/config` endpoint). The file is read on `session.start` (for the dynamic tool description)
and at every tool call.

```json
{
  "endpoints": [
    { "name": "preferred", "runner": "builtin", "base_url": "https://preferred.example.invalid/v1", "model": "vendor/model-a", "api_key": "<key>" },
    { "name": "oc", "runner": "opencode", "model": "openai/gpt-4o", "args": ["--variant", "high"] },
    { "name": "pi", "runner": "pi", "model": "sonnet" }
  ]
}
```

**The file holds tokens in plain text.** Keep it outside any repository and readable only by you (`chmod 600`).

- **Failover (new conversation):** a call without `mutualist_id` tries endpoints in order. `builtin` endpoints
  stream SSE (`stream: true`) and handle retries; `opencode` and `pi` run via `$.process.run(argv)` (never `bash -c`).
  The first endpoint that answers is recorded (by name) and serves the rest of the conversation.
- **Pinning (later turns):** a call with `mutualist_id` stays on its recorded endpoint (and `runner_session_id` for
  `opencode` / `pi`). Failures return a tool error naming the endpoint without moving the conversation.

## Tool

At `session.start`, `Agent` is registered with a dynamic description (<= 4096 chars, zero keys) listing configured
endpoints in preference order and the host tools available via `$.tool.check` (works in normal sessions, Code Mode,
and subagents). Before the first `builtin` model request, if any mode-required host tool is unavailable (`Read`, `Grep`,
`Glob` in `read_only`; plus `Edit`, `Write`, `Bash` in `write`), the call fails immediately with a typed
`missing_tools` error without calling the model or falling back to `bash -c`.

Input:

| Field | Required | Meaning |
|-------|----------|---------|
| `prompt` | yes | The task, or the answer to a `needs_input` question |
| `mutualist_id` | no | Continue this conversation |
| `model` | no | Model id for this call (default: endpoint's `model`) |
| `cwd` | no | Working directory for relative paths and commands (default: session directory) |
| `write_root` | no | Directory tree that `Edit` and `Write` are confined to (default: `cwd`) |
| `mode` | no | `"write"` (default on new conversation) or `"read_only"` (`Read, Grep, Glob, ask_caller` for `builtin`; `--agent plan` for `opencode`; `--tools read,grep,find,ls` for `pi`). Persisted in history across continuations |
| `reasoning` | no | `"off" | "low" | "medium" | "high"` (`reasoning_effort` for `low \| medium \| high`) |
| `max_output_tokens` | no | Positive integer `max_tokens` per model response |

Result (JSON text):

```json
{
  "status": "done",
  "mutualist_id": "<id>",
  "endpoint": "<name>",
  "mode": "write",
  "files_changed": [{ "path": "/work/app.ts", "change": "modified" }],
  "result": "<final answer>",
  "runner": "builtin",
  "model": "<model>",
  "steps": 2,
  "requests": 3,
  "usage": { "prompt_tokens": 120, "completion_tokens": 45, "total_tokens": 165 },
  "timing": { "wall_ms": 840, "first_token_ms": 110, "tokens_per_s": 53.6 },
  "served_by": "node-1"
}
```

- `status`: `"done"`, `"needs_input"` (returns `question` from `ask_caller`), or `"incomplete"` (50-request cap,
  `finish_reason: "length"`, or retry wait exceeding remaining 3 s inline call budget).
- `endpoint`: string name of the serving endpoint.
- `files_changed`: array of `{ path, change }` (`"created" | "modified" | "deleted"`) on every turn result, and included in error/deny messages if writes occurred before failure.
- `mode` / `mode_changed`: active mode on every turn result (`mode_changed: "read_only->write"` when explicitly escalated).
- Inner tools (`builtin` on Claude Code): `Read`, `Edit`, `Write`, `Grep`, `Glob`, `Bash`, and `ask_caller`
  (falling back to `read_file`, `write_file`, `edit_file`, `shell`, `ask_caller` on non-Claude hosts).

## History

One JSON file per conversation: `<plugin data folder>/conversations/<mutualist_id>.json` (`CLAUDE_PLUGIN_DATA`),
holding `endpoint`, `model`, `cwd`, `write_root`, `mode`, `files_read`, `files_created`, `runner`,
`runner_session_id`, `messages`, and `pending_tool_call_id`. All configured API keys are redacted before truncation,
cutting, saving, or returning errors.

## Limits & retries

- 50 model requests per tool call, then `incomplete`.
- SSE streaming (`stream: true`) with single-chunk and non-SSE JSON fallbacks; `finish_reason === "length"` never
  returns `done` (returns `incomplete` on text; retries once on truncated tool calls then `incomplete`).
- HTTP `429`, `503`, and `529` retry up to 5 attempts; `504` fails immediately without retry; transient network
  errors retry once (unless aborted). Total inline retry sleep per call is capped at **3 s** (`MAX_INLINE_RETRY_AFTER_S = 3`,
  staying safely inside the 10 s hook budget) — any wait exceeding remaining inline budget returns `incomplete` with
  `retry_after_s` immediately instead of blocking.
- 600 s timeout per request.
- Tool outputs over 30,000 characters are truncated head + tail (`first 15000 + marker + last 15000`) after
  redacting secrets.
- O(n) `trimToFit` keeps request bodies <= 1 MB by replacing the oldest `tool` outputs.

## Tests & live baseline

```bash
claude plugin validate plugins/mutualist
claude plugin test plugins/mutualist
```

All automated tests mock HTTP, host tools, and child processes. For opt-in testing against a real endpoint:

```bash
MUTUALIST_LIVE=1 MUTUALIST_BASE_URL=http://localhost:4000/v1 MUTUALIST_MODEL=<model> node plugins/mutualist/skills/mutualist/scripts/live-baseline.mjs
```
