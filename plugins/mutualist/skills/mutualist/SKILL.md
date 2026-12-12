---
name: mutualist
description: When and how to call mcp__mutualist__Agent (delegate self-contained coding, verification, or review subtasks to a non-Anthropic model or opencode/pi CLI runner) and mcp__mutualist__Doctor (inspect endpoint/tool/permission health). Use when the user asks to delegate work to mutualist or another model, or diagnose mutualist configuration.
---

# mutualist (0.5.0)

`mcp__mutualist__Agent` delegates a subtask to the configured endpoint (`builtin` OpenAI-compatible loop, `opencode`, or
`pi`). `mcp__mutualist__Doctor` (deferred; contacts endpoints and permission-gates `<runner> --version`) inspects plugin
id, version, endpoint reachability, discovered context windows, missing/available tools, and sample permission verdicts
without exposing API keys.

On Claude Code, `builtin` runs these inner tools via Claude Code's built-in tools:
- `write` mode: required `Read`, `Edit`, `Write`, `Bash`; optional `Grep`, `Glob` (when enabled); plus `ask_caller`.
- `read_only` mode: required `Read`; optional `Grep`, `Glob`; plus `ask_caller` (`Edit`, `Write`, and `Bash` are hidden and refused).
  Headless `--tools` allowlists must include required tools (`--tools Bash,Read,Edit,Write,Grep,Glob,ToolSearch` for write mode).

Permission & containment gates:
- `$.tool.check` verdicts of `allow` execute automatically; `deny` is refused.
- On `ask`, `Read`, `Grep`, and `Glob` outside `write_root` are refused without prompting. Spill reads strictly inside
  `<CLAUDE_PLUGIN_DATA>/outputs/<this_mutualist_id>/` are served in-plugin (`deps.readFile`) without host `Read`.
- `Read`/`Edit`/`Write` allow conversation caching per exact target (`Allow for this target in this conversation`), and
  `Grep`/`Glob` include `pattern` (and `glob`) in both the dialog and conversation cache key. `Bash` allows caching ONLY per
  `${mutualist_id}:Bash:${cwd}:${bareCommand}` (`Allow this exact command for this conversation`) and runs in a subshell
  `( ... )` (note: an unbalanced `)` in the command can exit the wrapper early). Previews show full redacted commands/targets
  up to `4000` chars (fail-closed above).
- External CLI runners (`opencode`, `pi`) prompt `["Allow once", "Deny"]` at most once per call under `ask` (never cached),
  carrying `[UNSANDBOXED]` when `allow_unsandboxed_runners: true` (under `allow`, `allow_unsandboxed_runners: true` is the sole gate).
  They try `$.process.run(..., { sandbox: true })` first (skipping once sandbox is known off), fail closed with `sandbox_unavailable`
  unless `allow_unsandboxed_runners: true` opts in, and emit a `warnings` entry whenever running without a sandbox.

## What leaves the machine

- Prompts, environment facts (`cwd`, `write_root`, OS, date, short Git branch/dirty count), `# Handoff` compaction
  summaries, and everything the inner agent reads or outputs (`Read`, `Grep`, `Glob`, `Bash` stdout/stderr) are sent to
  the configured endpoint (`base_url` or CLI runner).
- Do not send secrets or files the user did not want to leave the machine. Configured `api_key` values are redacted before
  spilling, truncating, saving histories/transcripts, or returning errors (`api_key` is unused by `opencode` and `pi`).
  Note: `$.fs.write` sets no `0600`/`0700` file mode on `<CLAUDE_PLUGIN_DATA>` files (rely on host permissions/umask).

## When & how to call `mcp__mutualist__Agent`

- Pass `mode: "read_only"` for reviews, inspections, or searches: `builtin` exposes `Read` (plus optional `Grep`/`Glob`),
  `ask_caller`; `opencode` passes `--agent plan` and `pi` passes `--tools read,grep,find,ls` after `ep.args` (actual
  inner restrictions depend on those external CLIs' built-in agent/tool definitions), rejecting conflicting mode flags in
  `ep.args`. `mode` persists in history; switching `read_only` <-> `write` requires passing `mode` explicitly.
- Pass `cwd` (must exist as a directory) and `write_root` (in `write` mode, also verified as an existing directory before any request) to confine `Edit`/`Write` (default: `cwd`; `Bash` is gated by
  permission checks, not `write_root`). Existing files require a read before `Edit`, a full non-truncated read before
  `Write`, and a matching on-disk `mtimeMs` (stale reads are refused).
- Optional controls: `allow_questions` (`boolean`, default `true`; set `false` to disable `ask_caller`), `reasoning` (`"off" | "low" | "medium" | "high"`, persisted across continuations; strict OpenAI
  endpoints can set `send_chat_template_kwargs: false` / `reasoning_off_mode`), `max_output_tokens`, `max_steps` (`1..100`,
  default `50`), `timeout_s` (`1..600` whole-call soft deadline), `continue` (`true` to resume an `incomplete`
  conversation without a user turn; rejected on `done`), and `verify` (shell check via `bash -c` run after `done` with
  head+tail `__MUTUALIST_RC__` capture in `write` mode; `read_only` denies early with `validation`). Pass `model` only to override.

## Writing a good brief

The mutualist agent sees **zero context** from this session — include every necessary detail in `prompt`:
1. **Goal**: concrete end state in 1–2 sentences.
2. **Files & paths**: exact files/symbols to read or modify, plus `cwd` and `write_root` if narrower than the repo root.
3. **Constraints**: `mode`, invariants to preserve, and what not to change.
4. **Acceptance check**: exact command (`verify` or command to run) and expected result.
5. **Output format**: caller-requested output format/language always takes precedence over mutualist's `write`-mode default report footer (`read_only` omits the fixed footer).

## Result & limits

```json
{
  "status": "done | needs_input | incomplete",
  "mutualist_id": "<id>",
  "endpoint": "<name>",
  "endpoint_info": { "name": "<name>", "base_url_host": "<host>", "model": "<model>", "served_by": "<node>" },
  "mode": "write | read_only",
  "mode_changed": "<optional, e.g. read_only->write>",
  "files_changed": [{ "path": "<abs path>", "change": "created | modified | deleted", "source": "tool | snapshot" }],
  "files_changed_scope": "write_root",
  "context_window": { "tokens": 32768, "source": "configured | discovered | default" },
  "warnings": ["<present only when non-empty>"],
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
  "compaction": { "step1_pruned_bytes": 0, "step2_handoff": true },
  "compaction_error": "<optional>",
  "verify": { "command": "<cmd>", "exit_code": 0, "denied": false, "error": "<optional>", "output": "<trimmed output>" }
}
```

- `files_changed` combines `Edit`/`Write` tracking (`source: "tool"`) with pre/post `write_root` snapshots (fast `git status --porcelain -z -uall`
  in git repos, else directory walk up to `5000` entries) around `Bash`, CLI runners, and `verify` (`source: "snapshot"`, `"created" | "modified" | "deleted"`,
  setting `unread_overwrite: true` only for snapshot modifications of files not read earlier in the conversation and excluding `__pycache__` / `*.pyc` / `*.pyo`);
  always sets `files_changed_scope: "write_root"`. `files_changed_complete: false` indicates incomplete snapshot coverage only, whereas
  `possible_outside_write: true` + a quoted warning flags mutating `Bash`/`verify` commands referencing outside/variable paths.
  Snapshot ignores default to `.git`, `node_modules`, `.remember` (preserving `__pycache__`) plus `snapshot_ignore`.
- `steps` counts executed inner tool calls (excluding `ask_caller` and refused/blocked calls); `requests` counts model/runner requests.
  `timing.tokens_per_s` divides `completion_tokens` by `timing.generation_ms` only (excluding tool execution time).
- `needs_input`: `ask_caller` paused with `question`. Reply with `mutualist_id` and `prompt` containing the answer.
- `incomplete`: hit `max_steps`, `timeout_s`, `finish_reason` (`length` / `content_filter` / other), empty visible `stop`
  output after anchored leading `<think>...</think>` stripping, or a `Retry-After` wait exceeding the remaining 3 s inline retry budget.
  Continue with `{ mutualist_id, continue: true, prompt: "" }` (wait `retry_after_s` first; `length` continuations automatically
  nudge continuing from cutoff; raise `max_output_tokens` or adjust `reasoning` if reasoning consumed the response).
- **Hard & configured limits**:
  - `max_steps`: `1..100` (default `50` requests); `timeout_s`: `1..600`; per-request / CLI timeout: `600 s`; inline retry sleep cap: `3 s` shared per call.
  - **Spill-to-file (`> 30,000` chars)**: large non-`Read` tool outputs save to `<CLAUDE_PLUGIN_DATA>/outputs/<mutualist_id>/<n>.txt`
    and can be sliced in-plugin with `Read` (`offset`/`limit`, capped to stay under 30k without re-spilling); large/truncated workspace
    `Read` outputs never create a spill file and direct the model to slice the source file (plus `Grep` only when enabled).
  - **Context window (`1 MB` body trim & `85%` Handoff-compact)**: uses `context_tokens` (default `32768` fallback with warning / automatic
    `/models` and `/models/<id>` discovery favoring active/slot fields over `n_ctx_train` with 3-minute retry TTL; `-1` disables) plus automatic
    HTTP `400` limit lowering and 1x compaction & retry; at most one compaction per step (suppressing Step 2 loops when retained turns exceed threshold);
    and `.transcript.json` marks truncated tool outputs (`model_saw_truncated`, `model_content_chars`).
  - **Retention**: `retention_days` (default `30`, `0` disables) prunes expired conversations and outputs on `session.start`.
  - **Structured errors (`deny`)**: JSON `{ kind, retryable, endpoint?, mutualist_id?, http_status?, server_code?, files_changed?, files_changed_complete?, message }`
    (carrying `mutualist_id` whenever a valid input id was given; `model_unavailable` fast-fails on non-overload HTTP 503 like `node_unavailable`) — report instead of retrying in a loop.
