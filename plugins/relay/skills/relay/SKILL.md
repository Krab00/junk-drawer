---
name: relay
description: Spawn, steer, monitor, pause/answer (ask_boss), and resume concurrent background worker jobs. Use when delegating non-blocking subtasks to parallel workers via relayctl and relayd.
argument-hint: "[start | send | status | wait | inbox | cancel | subscribe | doctor]"
---

# relay (0.1.0)

`relay` runs concurrent, non-blocking worker sessions multiplexed over a single `codex app-server` daemon (`./bin/relayd`) driven by `./bin/relayctl`. It bridges OpenAI Responses API traffic to `/v1/chat/completions` gateways such as `asv2.5` (`https://llm.elibra.ai/v1`) or passes `/v1/responses` through directly.

## Host Workflows

- **Codex (`$relay`) / Antigravity CLI (`agy`) / OpenCode / generic shell**:
  Run `./bin/relayctl` directly from this skill directory (auto-spawns `./bin/relayd` on demand).
  - **Non-blocking launch**: `./bin/relayctl start --cwd <dir> --prompt "<task>"` (add `--read-only` for inspection/reviews; `--max-concurrent <1..64>` to throttle). Returns `{ job_id, thread_id, status }` immediately (`"running"` or `"queued"`).
  - **Reactive wait (never busy-poll)**: `./bin/relayctl wait --any <job_ids...> --timeout 60s` (on Antigravity CLI, run via `run_command` with `WaitMsBeforeAsync: 500` so the system wakes you when any worker finishes or enters `waiting_for_boss`).
  - **Mid-turn steer / `ask_boss` answer / follow-up**:
    `./bin/relayctl send <job_id> "<message>"`
    - When `running`: injects instructions mid-turn via `turn/steer`.
    - When `waiting_for_boss`: resolves the worker's open `ask_boss` tool call and resumes execution.
    - When `done` / `failed` / `cancelled`: starts a follow-up turn on the same `thread_id`.
  - **Inspect & drain**:
    - `./bin/relayctl status [job_id]`
    - `./bin/relayctl inbox [--peek]`
    - `./bin/relayctl cancel <job_id>`
    - `./bin/relayctl subscribe [job_id] [--until-terminal]`
    - `./bin/relayctl doctor [--probe]`
- **Claude Code**:
  In `0.1.0`, use `./bin/relayctl` from the skill directory (or plugin `bin/relayctl`).

## Configuration & Precedence

- `base_url`: `--base-url` -> `RELAY_BASE_URL` -> `ASV_BASE_URL` -> `${XDG_CONFIG_HOME:-~/.config}/relay/config.json` -> `"https://llm.elibra.ai/v1"`
- `api_key`: `--api-key` -> `ASV_API_KEY` -> `RELAY_API_KEY` -> `config.json` `api_key` -> empty (for unauthenticated local gateways)
- `model`: `--model` -> `RELAY_MODEL` -> `ASV_MODEL` -> `config.json` `model`
- `max_concurrent`: `--max-concurrent` -> `RELAY_MAX_CONCURRENT` -> `config.json` `max_concurrent` -> `8` (FIFO semaphore, `1..64`)
- `wire_mode`: `--wire-mode` -> `RELAY_WIRE_MODE` -> `config.json` `wire_mode` -> `"chat_bridge"` (`"chat_bridge"` | `"responses"`)

## Worker Rules

1. Concurrent write workers **must** target disjoint working directories (for example separate git worktrees via `--cwd`); concurrent `--read-only` workers may share a directory.
2. Always run `./bin/relayctl doctor` if daemon startup or upstream connectivity is unclear.
3. Never echo or log API keys in prompts, transcripts, or config files inside repositories.
