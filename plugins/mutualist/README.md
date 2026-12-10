# mutualist

A Claude Code mod that adds one model-callable tool, `mcp__mutualist__Agent`. The tool delegates self-contained
coding, e2e, or review subtasks to a non-Anthropic model or external coding CLI (`builtin`, `opencode`, or `pi`),
with multi-turn conversation continuity, ordered failover, and endpoint pinning. On Claude Code, `builtin`
delegates file and shell actions to Claude Code's native built-in tools (`Read`, `Edit`, `Write`, `Grep`, `Glob`,
`Bash`) guarded by `$.tool.check` + `$.tool.call`.

## Warning: install it on purpose

- **Prompts and file content go to the configured endpoint.** Everything the mutualist agent reads (files, search
  matches, command output) is sent to the endpoint or CLI runner that serves the conversation.
- **Permission policy & mode:** in `builtin`, every tool call checks `$.tool.check` first (permission policy denies
  are returned to the model without calling `$.tool.call`). Pass `mode: "read_only"` to restrict the agent to
  read/search/ask actions.

## Install

```text
/plugin marketplace add Krab00/junk-drawer
/plugin install mutualist@junk-drawer
```

## Config

Set when you enable the plugin (`/plugin` or `/config`):

| Field | Type | Default | Meaning |
|-------|------|---------|---------|
| `base_url` | string | `""` | OpenAI-format API base of the `default` endpoint (`http://` or `https://`); POSTs to `<base_url>/chat/completions`. Required when `runner` is `builtin`; optional for `opencode` / `pi` |
| `api_key` | string, sensitive | `""` | Sent as `Authorization: Bearer <api_key>`; empty = no header. Kept in secure storage and redacted everywhere |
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
`api_key`, `command` (custom binary path), and `args` (array of extra CLI flags). Names are unique (`default` is
taken by the `/config` endpoint). The file is read on `session.start` (for the dynamic tool description) and at
every tool call.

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
endpoints in preference order and active inner tools.

Input:

| Field | Required | Meaning |
|-------|----------|---------|
| `prompt` | yes | The task, or the answer to a `needs_input` question |
| `mutualist_id` | no | Continue this conversation |
| `model` | no | Model id for this call (default: endpoint's `model`) |
| `cwd` | no | Working directory for relative paths and commands (default: session directory) |
| `mode` | no | `"write"` (default) or `"read_only"` (`Read, Grep, Glob, ask_caller` for `builtin`; `--agent plan` for `opencode`; `--tools read,grep,find,ls` for `pi`) |
| `reasoning` | no | `"off" | "low" | "medium" | "high"` (`reasoning_effort` for `low \| medium \| high`) |
| `max_output_tokens` | no | Positive integer `max_tokens` per model response |

Result (JSON text):

```json
{
  "status": "done",
  "mutualist_id": "<id>",
  "endpoint": "<name>",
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
  `finish_reason: "length"`, or `retry_after_s` > 15 s).
- `endpoint`: string name of the serving endpoint.
- Inner tools (`builtin` on Claude Code): `Read`, `Edit`, `Write`, `Grep`, `Glob`, `Bash`, and `ask_caller`
  (falling back to `read_file`, `write_file`, `edit_file`, `shell`, `ask_caller` on non-Claude hosts).

## History

One JSON file per conversation: `<plugin data folder>/conversations/<mutualist_id>.json` (`CLAUDE_PLUGIN_DATA`),
holding `endpoint`, `model`, `cwd`, `runner`, `runner_session_id`, `messages`, and `pending_tool_call_id`. All
configured API keys are redacted before truncation, cutting, saving, or returning errors.

## Limits & retries

- 50 model requests per tool call, then `incomplete`.
- SSE streaming (`stream: true`) with single-chunk and non-SSE JSON fallbacks; `finish_reason === "length"` never
  returns `done` (returns `incomplete` on text; retries once on truncated tool calls then `incomplete`).
- HTTP `429`, `503`, and `529` retry up to 5 attempts; `504` fails immediately without retry; transient network
  errors retry once (unless aborted). Total inline retry sleep per call is capped at 15 s — longer `Retry-After`
  waits return `incomplete` with `retry_after_s` immediately instead of blocking.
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
MUTUALIST_LIVE=1 MUTUALIST_BASE_URL=http://localhost:4000/v1 MUTUALIST_MODEL=<model> node plugins/mutualist/scripts/live-baseline.mjs
```
