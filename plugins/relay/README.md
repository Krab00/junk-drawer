# relay (0.1.0)

Non-blocking async subagent orchestration plugin (`relayd` / `relayctl`) multiplexing **one** `codex app-server` child process across concurrent worker threads, with a built-in streaming `/v1/responses <-> /v1/chat/completions` SSE bridge for `asv2.5` (`https://llm.elibra.ai/v1`).

## Features

- **Single-daemon multiplexer (`relayd`)**: Listens on a `0600` Unix domain socket (`${RELAY_SOCK:-${XDG_STATE_HOME:-~/.local/state}/relay/relayd.sock}` inside a `0700` state directory), auto-spawned on demand by `relayctl` with a `relayd.lock` guard and isolated `CODEX_HOME`.
- **Non-blocking launch & FIFO semaphore**: `start` returns immediately with `{ job_id, thread_id, status }` (`"running"` or `"queued"` when throttled at `max_concurrent`, `1..64`, default `8`).
- **Bidirectional mid-turn communication (`send`)**:
  - `running` -> `turn/steer` injects guidance into the active turn.
  - `waiting_for_boss` -> answers the worker's open `ask_boss` dynamic tool call and resumes the turn.
  - `done` / `failed` / `cancelled` -> starts a follow-up `turn/start` on the same `thread_id`.
- **Built-in `asv2.5` streaming SSE bridge**:
  - Ephemeral `127.0.0.1:0` HTTP server protected by a per-process 256-bit bearer token.
  - Translates OpenAI Responses API `POST /v1/responses` (`instructions`, `input` messages, `function_call`, `function_call_output`, `tools`) to `POST <base_url>/chat/completions` with `stream: true`, streaming reasoning, assistant text, and incremental tool calls back as Responses SSE events.
  - Honors HTTP `429` and `529` `Retry-After` headers (seconds or HTTP-date) with bounded retry/backoff.
  - Supports `wire_mode = "responses"` for direct `/v1/responses` pass-through.

## Configuration

Resolution precedence (highest to lowest):

1. CLI / RPC flags (`--base-url`, `--api-key`, `--model`, `--max-concurrent`, `--wire-mode`)
2. Environment variables:
   - `base_url`: `RELAY_BASE_URL` -> `ASV_BASE_URL` -> `config.json` -> `"https://llm.elibra.ai/v1"`
   - `api_key`: `ASV_API_KEY` -> `RELAY_API_KEY` -> `config.json` `api_key` -> empty
   - `model`: `RELAY_MODEL` -> `ASV_MODEL` -> `config.json` `model`
   - `max_concurrent`: `RELAY_MAX_CONCURRENT` -> `config.json` `max_concurrent` -> `8`
   - `wire_mode`: `RELAY_WIRE_MODE` -> `config.json` `wire_mode` -> `"chat_bridge"`
3. Config file: `${XDG_CONFIG_HOME:-~/.config}/relay/config.json`

## Quick Start

```bash
export ASV_API_KEY="..."
export RELAY_MODEL="gpt-5.6-sol"

# Verify codex binary, daemon health, and upstream connectivity
./plugins/relay/bin/relayctl doctor --probe

# Start two workers non-blocking
./plugins/relay/bin/relayctl start --read-only --cwd . --prompt "Audit auth module"
./plugins/relay/bin/relayctl start --read-only --cwd . --prompt "Review test coverage"

# Wait for whichever finishes or asks a question first
./plugins/relay/bin/relayctl wait --any --timeout 60s

# Answer ask_boss or steer mid-turn
./plugins/relay/bin/relayctl send <job_id> "Focus on session validation"

# Drain notifications or shut down daemon
./plugins/relay/bin/relayctl inbox
./plugins/relay/bin/relayctl shutdown
```

## Troubleshooting

- **`codex` binary missing**: Ensure `codex` (`codex-cli >= 0.145.0`) is installed and on `PATH` (or set `RELAY_CODEX_BIN`).
- **Socket or daemon issues**: Run `relayctl doctor` or check `${XDG_STATE_HOME:-~/.local/state}/relay/relayd.log`. Use `relayctl shutdown` to stop a stale daemon cleanly.
- **Rate limits (`429` / `529`)**: Tune `RELAY_RETRY_MAX_ATTEMPTS` (default `4`) and `RELAY_RETRY_MAX_WAIT_MS` (default `60000`).
