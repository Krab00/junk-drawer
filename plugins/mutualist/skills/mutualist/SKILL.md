---
name: mutualist
description: When and how to call the mcp__mutualist__Agent tool, which hands a self-contained coding, e2e or review subtask to a non-Anthropic model or external CLI runner (builtin, opencode, pi). Use when the user asks to delegate work to the mutualist agent or to another model, or when a subtask should run on the configured endpoint.
---

# mutualist

`mcp__mutualist__Agent` runs an agent subtask on the configured endpoint (`builtin` OpenAI-compatible loop, `opencode`, or `pi`). On Claude Code, `builtin` delegates file and shell actions through Claude Code's own built-in tools (`Read`, `Edit`, `Write`, `Grep`, `Glob`, `Bash`, plus `ask_caller`): only `allow` runs automatically, `ask` prompts the human via `$.ui.ask` (with `Read` outside `write_root` requiring `allow`), and `deny` is refused. Everything the agent reads or produces goes to the endpoint that serves the conversation.

## When to call it

- Delegate a self-contained subtask (code a change, run an e2e check, review a diff) that the other model can finish from a written prompt alone. The prompt carries every fact the agent needs: it does not see this conversation.
- Do not send secrets or files the user did not want to leave the machine.
- Use `mode: "read_only"` for inspections, code reviews, or searches: `builtin` exposes only `Read`, `Grep`, `Glob`, `ask_caller` and refuses edits/commands; `opencode` uses `--agent plan`; `pi` restricts to `--tools read,grep,find,ls` (unless overridden by `args`). `mode` persists in history across continuations; escalating from `read_only` to `write` requires explicit `mode: "write"`.
- Pass `cwd` when the work belongs to a folder other than the session's; pass `write_root` to confine `Edit` and `Write` (default: `cwd`; `Bash` is gated by permission checks, not `write_root`). Pass `model` only to override the endpoint's model for this call.
- Existing files cannot be modified or overwritten without being read first in the conversation; instruct the agent to read before editing.
- Optionally pass `reasoning` (`"off" | "low" | "medium" | "high"`) and `max_output_tokens` (positive integer).

## The result

A successful call returns JSON text:
```json
{
  "status": "done | needs_input | incomplete",
  "mutualist_id": "<id>",
  "endpoint": "<name>",
  "mode": "write | read_only",
  "mode_changed": "<optional, e.g. read_only->write>",
  "files_changed": [{ "path": "<abs path>", "change": "created | modified | deleted" }],
  "result": "<final answer or stop reason>",
  "question": "<present when needs_input>",
  "runner": "builtin | opencode | pi",
  "model": "<model id>",
  "steps": 0,
  "requests": 1,
  "usage": { "prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0 },
  "timing": { "wall_ms": 0, "first_token_ms": 0, "tokens_per_s": 0 },
  "served_by": "<optional header>",
  "retry_after_s": 0
}
```

`endpoint` is always a string naming the configured endpoint that serves the conversation: a new conversation takes the first endpoint that answers, and later calls with its `mutualist_id` stay pinned to it (including external `runner_session_id` for `opencode` / `pi`).

- `done`: `result` is the agent's final answer.
- `needs_input`: the agent called `ask_caller` with `question`. Answer by calling the tool again with the same `mutualist_id`; that call's `prompt` is the answer. Ask the user first when only the user can answer.
- `incomplete`: the agent stopped before finishing (50-request cap, `finish_reason: "length"` output limit, or retry wait exceeding the remaining 3 s inline call budget); `result` says why. Call again with the same `mutualist_id` (waiting `retry_after_s` seconds if set) to continue.

`mutualist_id` continues a conversation across turns and sessions. A call without it starts a new conversation.

Errors (a bad config, invalid `base_url`, an unknown `mutualist_id`, an HTTP failure such as 504 or exhausted retries, every endpoint failing) come back as a tool error, not as a status. Report them; do not retry in a loop. When the pinned endpoint of a conversation fails, a new conversation (no `mutualist_id`) tries the endpoints from the top.
