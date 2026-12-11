---
name: mutualist
description: When and how to call mcp__mutualist__Agent (delegate self-contained coding, verification, or review subtasks to a non-Anthropic model or opencode/pi CLI runner) and mcp__mutualist__Doctor (inspect endpoint/tool/permission health). Use when the user asks to delegate work to mutualist or another model, or diagnose mutualist configuration.
---

# mutualist

`mcp__mutualist__Agent` delegates a subtask to the configured endpoint (`builtin` OpenAI-compatible loop, `opencode`, or
`pi`). `mcp__mutualist__Doctor` (deferred, read-only) inspects plugin id, version, endpoint reachability, available
inner tools, and sample permission verdicts without exposing API keys.

On Claude Code, `builtin` runs these exact inner tools via Claude Code's built-in tools:
- `write` mode: `Read`, `Edit`, `Write`, `Grep`, `Glob`, `Bash`, plus `ask_caller`.
- `read_only` mode: `Read`, `Grep`, `Glob`, plus `ask_caller` (`Edit`, `Write`, and `Bash` are hidden and refused).

Only `$.tool.check` verdicts of `allow` execute automatically. `ask` prompts the user via `$.ui.ask` (with `Read` outside
`write_root` refused automatically unless `allow`). `deny` is refused. External CLI runners (`opencode`, `pi`) do not check
inner tool calls, so every CLI runner invocation is gated beforehand via `$.tool.check` on a synthetic `Bash` call.

## What leaves the machine

- Prompts, environment facts (`cwd`, `write_root`, OS, date, short Git branch/dirty count), `# Handoff` compaction
  summaries, and everything the inner agent reads or outputs (`Read`, `Grep`, `Glob`, `Bash` stdout/stderr) are sent to
  the configured endpoint (`base_url` or CLI runner).
- Do not send secrets or files the user did not want to leave the machine. Configured `api_key` values are redacted before
  spilling, truncating, saving histories/transcripts, or returning errors (`api_key` is unused by `opencode` and `pi`).

## When & how to call `mcp__mutualist__Agent`

- Pass `mode: "read_only"` for reviews, inspections, or searches: `builtin` exposes `Read`, `Grep`, `Glob`, `ask_caller`;
  `opencode` runs with `--agent plan`; `pi` restricts to `--tools read,grep,find,ls`. Mode flags follow `ep.args`, and
  conflicting flags in `ep.args` (`--auto`, `--agent`, `--tools`, `--dangerously-*`) are refused in `read_only` mode.
  `mode` persists in history; escalating `read_only` to `write` requires explicit `mode: "write"`.
- Pass `cwd` when working in another directory and `write_root` to confine `Edit`/`Write` (default: `cwd`; `Bash` is
  gated by permission checks, not `write_root`). Existing files must be read via `Read` before editing.
- Optional controls: `reasoning` (`"off" | "low" | "medium" | "high"`), `max_output_tokens`, `max_steps` (`1..100`, default
  `50`), `timeout_s` (`1..600` whole-call soft deadline), `continue` (`true` to resume an `incomplete` conversation without
  a spurious user turn; `prompt: ""` is accepted), and `verify` (shell command executed after `done` via the permission
  gate in `write` mode; refused in `read_only`). Pass `model` only to override the endpoint's model.

## Writing a good brief

The mutualist agent sees **zero context** from this session — include every necessary detail in `prompt`:
1. **Goal**: concrete end state in 1–2 sentences.
2. **Files & paths**: exact files/symbols to read or modify, plus `cwd` and `write_root` if narrower than the repo root.
3. **Constraints**: `mode`, invariants to preserve, and what not to change.
4. **Acceptance check**: exact command (`verify` or command to run) and expected result.
5. **Output format**: summarize what changed, commands + exit codes, and anything unverified.

## Result & limits

```json
{
  "status": "done | needs_input | incomplete",
  "mutualist_id": "<id>",
  "endpoint": "<name>",
  "endpoint_info": { "name": "<name>", "base_url_host": "<host>", "model": "<model>", "served_by": "<node>" },
  "mode": "write | read_only",
  "mode_changed": "<optional, e.g. read_only->write>",
  "files_changed": [{ "path": "<abs path>", "change": "created | modified | deleted" }],
  "result": "<final answer or stop reason>",
  "question": "<present when needs_input>",
  "runner": "builtin | opencode | pi",
  "model": "<model id>",
  "steps": 0,
  "requests": 1,
  "usage": { "prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0, "cached_tokens": 0, "reasoning_tokens": 0 },
  "timing": { "wall_ms": 0, "generation_ms": 0, "first_token_ms": 0, "tokens_per_s": 0 },
  "served_by": "<optional header>",
  "retry_after_s": 0,
  "compacted": true,
  "verify": { "command": "<cmd>", "exit_code": 0, "output": "<trimmed output>" }
}
```

- `endpoint` is a string naming the serving endpoint (`endpoint_info` gives structured host/model/`served_by`). New
  conversations use the first endpoint that answers and stay pinned to it; post-start CLI runner errors do not fail over.
- `steps` counts executed inner tool calls excluding `ask_caller`; `requests` counts model/runner requests.
  `timing.tokens_per_s` divides `completion_tokens` by `timing.generation_ms` only (excluding tool execution time).
- `needs_input`: `ask_caller` paused with `question`. Reply with `mutualist_id` and `prompt` containing the answer.
- `incomplete`: hit `max_steps`, `timeout_s`, `finish_reason` (`length` / `content_filter` / other), or a `Retry-After`
  wait exceeding the remaining 3 s inline retry budget. Continue with `{ mutualist_id, continue: true, prompt: "" }` (wait
  `retry_after_s` seconds first if present; if reasoning exhausted `max_output_tokens`, raise `max_output_tokens` or pass
  `reasoning: "off"`).
- **Hard & configured limits**:
  - `max_steps`: `1..100` (default `50` requests); `timeout_s`: `1..600`; per-request / CLI timeout: `600 s`; inline retry sleep cap: `3 s` shared per call.
  - **Spill-to-file (`> 30,000` chars)**: large redacted tool outputs save to `<CLAUDE_PLUGIN_DATA>/outputs/<mutualist_id>/<n>.txt` with path and line count noted so the agent can `Read` slices.
  - **Context window (`1 MB` body trim & `85%` Handoff-compact)**: when `context_tokens` is configured and `prompt_tokens` hits `compact_at_pct%` (default `85%`), older reasoning/tool outputs spill losslessly first, then `# Handoff` compaction summarizes older turns while keeping `conversations/<id>.transcript.json` verbatim on disk.
  - **Retention**: `retention_days` (default `30`, `0` disables) prunes expired conversations and outputs on `session.start`.
  - **Structured errors (`deny`)**: returned as JSON `{ kind, retryable, endpoint?, mutualist_id?, files_changed?, message }` — report instead of retrying in a loop.
