# mutualist (0.4.0)

A Claude Code mod that registers two model-callable tools: `mcp__mutualist__Agent` (eager) and `mcp__mutualist__Doctor`
(deferred; contacts configured endpoints and permission-gates `<runner> --version` spawns). `Agent` delegates
self-contained coding, verification, or review subtasks to a non-Anthropic model or external coding CLI (`builtin`,
`opencode`, or `pi`), with multi-turn conversation continuity, ordered failover, and endpoint pinning. On Claude Code,
`builtin` delegates file and shell actions to Claude Code's native built-in tools (`Read`, `Edit`, `Write`, `Bash`, plus
optional `Grep` and `Glob` when enabled), gated by `$.tool.check` + `$.ui.ask` (when `decision === "ask"`) + `$.tool.call`.

## Warning: install it on purpose

- **Prompts and file content go to the configured endpoint.** Everything the mutualist agent reads or runs (files, search
  matches, command output, environment metadata, and `# Handoff` compaction summaries) is sent to the endpoint or CLI runner
  that serves the conversation.
- **Permission gate (`$.tool.check` + `$.ui.ask`) & limits:**
  - In `builtin`, every host tool call checks `$.tool.check` first and forwards only declared schema fields (explicitly
    dropping `dangerouslyDisableSandbox`, `run_in_background`, `tool`, `tool_use_id`, `consent`, and `agentId`).
  - Only `decision === "allow"` runs automatically. `decision === "deny"` is refused and returned to the model.
  - Because `$.tool.call` internally turns `'ask'` into `'allow'` without opening a user dialog, mutualist enforces `ask`
    in-plugin via `$.ui.ask` before calling `$.tool.call` (with no redundant `tool.check` hook bridge):
    - `Read`, `Grep`, and `Glob` targeting paths outside `write_root` on `decision === "ask"` are refused immediately without
      prompting (only explicit `allow` reads/searches outside `write_root`).
    - File tools (`Read`, `Edit`, `Write`, `Grep`, `Glob`) inside `write_root` prompt via `$.ui.ask` with
      `["Allow once", "Allow for this target in this conversation", "Deny"]`, caching consent in memory ONLY for
      `${mutualist_id}:${tool}:${resolvedTarget}` (`Read`/`Edit`/`Write`), or `${mutualist_id}:${tool}:${searchPath} pattern=${pattern}${glob ? ' glob=' + glob : ''}`
      for `Grep`/`Glob` so both the dialog and conversation cache scope to path + pattern (never blanket per tool, never persisted to disk).
    - `Bash` prompts via `$.ui.ask` with `["Allow once", "Allow this exact command for this conversation", "Deny"]`, caching
      consent in memory ONLY for `${mutualist_id}:Bash:${cwd}:${bareCommand}` (exact command and `cwd` only).
    - **Full preview, fail-closed cap:** Approval prompts display the full redacted command or target up to
      `MAX_ASK_PREVIEW_CHARS` (`4000` chars). If a command/target exceeds `4000` chars on `ask`, it is refused fail-closed
      instead of truncating.
    - Picking `"Deny"`, dismissing, or running headless (`claude -p` / no interactive UI where `$.ui.ask` rejects) refuses the call.
  - **`Bash` permission matching & subshell isolation:** `$.tool.check` always inspects the bare `command` (so rules like
    `Bash(npm test:*)` still match cleanly), while execution wraps in a subshell `( ... )` — even when
    `cwd === sessionCwd`, and `(cd '<cwd>' && ...)` when `cwd !== sessionCwd` — so a normal inner `cd` does not move the
    caller's shell. *Caveat:* a command containing an unbalanced `)` (e.g. `cd sub ) ; ( true`) closes the subshell wrapper
    early; this is not a permission bypass because `$.tool.check` and `$.ui.ask` always see the bare command.
  - **CLI runner gate & sandbox:** External CLI runners (`opencode`, `pi`) do not invoke `$.tool.check` per inner tool call.
    Every runner invocation (including `Doctor`'s `<runner> --version` check) is gated beforehand via `$.tool.check` on a
    synthetic `Bash` call carrying the formatted `argv`:
    - `decision === "ask"` prompts with `["Allow once", "Deny"]` **only** — CLI runner approvals are **never** cached across turns.
    - Execution always tries `$.process.run(argv, { cwd, timeoutMs, sandbox: true })` first. When the session sandbox is off or
      unavailable, `$.process.run` rejects and mutualist fails closed with `sandbox_unavailable` (treating the runner as unstarted so
      new conversations fail over cleanly, and `Doctor` reports `reachable: false, error: "sandbox_unavailable: ..."`). Setting
      `allow_unsandboxed_runners: true` (in plugin config or per endpoint in `endpoints_file`) opts in to an unsandboxed fallback
      after `sandbox_unavailable`, which still enforces the P0.3 permission gate (labeled `[UNSANDBOXED]` in `$.ui.ask`) before
      calling `$.process.run(argv, { cwd, timeoutMs })` without `sandbox: true`.
  - **Limits of the gate:** `write_root` containment strictly confines `Edit` and `Write` (including normalized paths and
    resolved symlink targets via `$.fs.stat(..., { resolve: true })`), and `Read`/`Grep`/`Glob` against `ask` outside `write_root`.
    `Bash` commands are NOT path-confined by `write_root` and are gated solely by `$.tool.check` + this `$.ui.ask` confirmation
    (plus Claude Code's own Bash rules/sandbox).
- **Read-before-write & staleness guard:**
  - `Edit` requires the existing target file to have been read (or created) in the same conversation and checks the current
    `mtimeMs` against the recorded `mtimeMs` before editing (refusing stale reads if the file changed externally).
  - `Write` on an existing file requires a **full**, non-truncated, non-ranged `Read` (without `offset`/`limit`/`pages`) and a
    matching `mtimeMs` (or having created the file earlier in that conversation). New non-existent files may be created with `Write`.
- **Mode persistence:** `mode` (`"write"` or `"read_only"`) is persisted in conversation history. A continuation without
  `mode` keeps the stored mode; switching between `read_only` and `write` requires passing `mode` explicitly.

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
| `endpoints_file` | file | `""` | Absolute path of a JSON file with endpoints in preference order (also supports `send_chat_template_kwargs`, `reasoning_off_mode`, `allow_unsandboxed_runners`, `strip_think_tags`, and `snapshot_ignore`) |
| `context_tokens` | number | `0` | Context window size in tokens (`0`/unset discovers from `/models` once per endpoint per session in `Agent` and `Doctor`, or uses `32768` fallback; `-1` disables token-based compaction) |
| `compact_at_pct` | number (`1..100`) | `85` | Percentage of `context_tokens` at which mutualist trims older outputs and runs `# Handoff` compaction |
| `retention_days` | number (`>= 0`) | `30` | Days to retain `conversations/` and `outputs/` files before pruning on `session.start` (`0` disables pruning) |
| `send_chat_template_kwargs` | boolean | `true` | Send `chat_template_kwargs.enable_thinking` on compatible endpoints (`false` omits it on normal and compaction requests) |
| `reasoning_off_mode` | string | `"chat_template_kwargs"` | How `reasoning: "off"` is serialized (`chat_template_kwargs \| reasoning_effort_none \| map_to_low \| omit`) |
| `allow_unsandboxed_runners` | boolean | `false` | Allow `opencode`/`pi` (and `Doctor`) to fall back to unsandboxed execution when session sandbox is off (`[UNSANDBOXED]` permission gate still enforced) |
| `strip_think_tags` | boolean | `true` | Strip a leading `<think>...</think>` block into `reasoning_content` when separate `reasoning_content` is absent |
| `snapshot_ignore` | string | `""` | Comma-separated extra directory/file names or relative globs to ignore in `write_root` snapshots (added to `.git`, `node_modules`, `.remember`) |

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
when `runner` is `builtin` (default). Optional entry fields:
- `runner`: `"builtin" | "opencode" | "pi"`
- `api_key`: `builtin` only (unused by `opencode` and `pi`)
- `command`: custom binary path for `opencode` / `pi`
- `args`: array of extra CLI flags
- `context_tokens`: token window override (`-1` disables)
- `compact_at_pct`: `1..100`
- `send_chat_template_kwargs`: boolean (default `true`; set `false` on strict OpenAI endpoints so neither normal requests nor `# Handoff` compaction send non-standard `chat_template_kwargs`)
- `reasoning_off_mode`: `"chat_template_kwargs" | "reasoning_effort_none" | "map_to_low" | "omit"` (default `"chat_template_kwargs"`, controlling how `reasoning: "off"` is serialized)
- `allow_unsandboxed_runners`: boolean (default `false`; opt in per endpoint or globally to allow unsandboxed CLI runner fallback with `[UNSANDBOXED]` permission confirmation when session sandbox is unavailable)
- `strip_think_tags`: boolean (default `true`; set `false` to disable leading `<think>` tag extraction)
- `snapshot_ignore`: string or string array of extra snapshot ignore names/globs (also supported at top level of `endpoints_file`)

Names are unique (`default` is taken by the `/config` endpoint). The file is read on `session.start` (for the dynamic tool
description) and at every tool call.

```json
{
  "endpoints": [
    { "name": "preferred", "runner": "builtin", "base_url": "https://preferred.example.invalid/v1", "model": "vendor/model-a", "api_key": "<key>", "context_tokens": 131072, "compact_at_pct": 85, "send_chat_template_kwargs": true, "reasoning_off_mode": "chat_template_kwargs" },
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
  *Caveat:* whether `opencode --agent plan` or `pi --tools read,grep,find,ls` blocks all writes internally depends on those
  external CLIs' own built-in agent/tool definitions; always verify with your installed CLI version.
- **Failover (new conversation):** a call without `mutualist_id` tries endpoints in order. `builtin` endpoints
  stream SSE (`stream: true`, `stream_options: { include_usage: true }`) and handle retries; `opencode` and `pi` run via
  `$.process.run(argv, { cwd, timeoutMs, sandbox: true })` (never `bash -c`, with optional unsandboxed fallback only when
  `allow_unsandboxed_runners: true`). **Post-start CLI runner errors never fail over**
  to avoid duplicate side effects: failover happens only on pre-spawn errors (such as missing binary `ENOENT`/`EACCES`, or
  `sandbox_unavailable` when `allow_unsandboxed_runners` is false).
  Permission denials also stop immediately. The first endpoint that answers is recorded (by name) and serves the rest of the conversation.
- **Pinning (later turns):** a call with `mutualist_id` stays on its recorded endpoint (and `runner_session_id` for
  `opencode` / `pi`). Failures return a typed error naming the endpoint without moving the conversation.

## Tools

### `mcp__mutualist__Agent`

At `session.start`, `Agent` is registered with a dynamic description (<= 4096 chars, zero keys) listing configured
endpoints in preference order and the host tools available via `$.tool.check` probing. (Note: `$.tool.check` probing
is designed for standard sessions, Code Mode, and subagents, and is tested against the mock Claude Code test harness;
headless runs using `--tools` must include at least `--tools Bash,Read,Edit,Write,Grep,Glob,ToolSearch` when write
tools are needed.) Before the first `builtin` model request:
- `cwd` is verified to exist and be a directory via `statFile` (invalid/missing `cwd` fails with `kind: "validation"`; if host rules return the refused-stat sentinel, `listDir(cwd)` is tried as a fallback with a warning or fails with `"cwd stat was refused by host permission rules"`).
- Required host tools are checked by mode: `Read` for `read_only`, and `Read, Edit, Write, Bash` for `write`. `Grep` and
  `Glob` are **optional** (only tools reported available by the host are exposed in `tools`). If any required host tool is
  unavailable, the call fails immediately with a typed `missing_tools` error naming the `--tools ...` flag workaround,
  without calling the model or falling back to `bash -c`.

Input:

| Field | Required | Meaning |
|-------|----------|---------|
| `prompt` | yes | The task, or the answer to a `needs_input` question (`""` allowed when `continue: true` on an `incomplete` conversation) |
| `mutualist_id` | no | Continue this conversation |
| `continue` | no | Boolean; continue an `incomplete` conversation cleanly without pushing a spurious user turn (rejected with `validation` if the conversation's last status is `done`) |
| `model` | no | Model id for this call (default: endpoint's `model`) |
| `cwd` | no | Working directory for relative paths and commands (default: session directory; validated before first request) |
| `write_root` | no | Directory tree that `Edit` and `Write` are confined to and where `Read`/`Grep`/`Glob` allow `ask` refusal (default: `cwd`) |
| `mode` | no | `"write"` (default on new conversation) or `"read_only"` (`Read` + optional `Grep`/`Glob` + `ask_caller` for `builtin`; `--agent plan` for `opencode`; `--tools read,grep,find,ls` for `pi`). Persisted in history |
| `reasoning` | no | `"off"` \| `"low"` \| `"medium"` \| `"high"`. Persisted in history across continuations; `"off"` respects endpoint `reasoning_off_mode` and `send_chat_template_kwargs` |
| `max_output_tokens` | no | Positive integer `max_tokens` per model response |
| `max_steps` | no | Integer `1..100` (default `50`) model requests per call |
| `timeout_s` | no | Number `1..600`; whole-call soft deadline checked before each model request (`incomplete` if exceeded) |
| `verify` | no | Shell command executed by the plugin after `done` via the P0.3 permission gate and subshell `__MUTUALIST_RC__` exit-code wrapper (`write` mode only; refused cleanly in `read_only`) |

The concise system prompt sent to the `builtin` model includes `cwd`, `write_root` (in write mode, with an explicit rule
to try file tools rather than self-refusing), OS/date (`$.session.info()`), short Git branch and dirty file count
(`$.vcs.detect` / `$.vcs.status`, refreshed on continuation), read-before-edit and large-file rules (suggesting `Grep` only
when enabled, otherwise ranged `Read`), and `timeout_s`/`max_steps`. In `write` mode, it includes a brief report footer
guideline (`Done`, `Files changed`, `Commands & exit codes`, `Not verified`); in `read_only` mode, it explicitly notes that
direct text answers are always allowed and `ask_caller` is only for genuinely missing data (the fixed footer is omitted), and
in both modes caller-requested format and language explicitly take precedence.

#### `reasoning: "off"` caveats

- **`chat_template_kwargs` is backend-dependent:** By default, `reasoning: "off"` sends
  `chat_template_kwargs: { enable_thinking: false }` (and omits/sets `reasoning_effort` depending on `reasoning_off_mode`).
  OpenAI-compatible backends that ignore `chat_template_kwargs` will still run thinking mode; strict endpoints that reject
  unknown body fields may return HTTP `400` unless configured with `send_chat_template_kwargs: false`.
- **Thinking-model instability with `"off"`:** Some local/thinking models behave unreliably when forced into `reasoning: "off"`
  or when an endpoint ignores `enable_thinking: false` — symptoms include empty/thinking-only `stop` responses, thinking
  leakage (such as stray `</think>` or unclosed `<think>` blocks), erratic or mixed-language output, or spurious `needs_input`
  (`ask_caller`) pauses.
- **Recommended settings:** Prefer `reasoning: "low"` on thinking models, or configure per-endpoint `reasoning_off_mode`
  (`"map_to_low"` to map `"off"` cleanly to `reasoning_effort: "low"`, `"reasoning_effort_none"`, or `"omit"`) alongside
  `send_chat_template_kwargs: false` for strict OpenAI servers. When `strip_think_tags` is enabled (default `true`) and the
  endpoint did not return separate `reasoning_content`, mutualist strips only a `<think>...</think>` (or unclosed `<think>...`)
  block anchored at the very start of `content` into `reasoning_content` (leaving mid-text `<think>` and standalone `</think>`
  tags untouched) and converts empty visible `stop` replies into `incomplete` rather than returning silent `done`.

Result (JSON text):

```json
{
  "status": "done",
  "mutualist_id": "<id>",
  "endpoint": "<name>",
  "endpoint_info": { "name": "<name>", "base_url_host": "api.example.invalid", "model": "<model>", "served_by": "node-1" },
  "mode": "write",
  "files_changed": [{ "path": "/work/app.ts", "change": "modified", "source": "tool" }],
  "files_changed_scope": "write_root",
  "warnings": [],
  "result": "<final answer>",
  "runner": "builtin",
  "model": "<model>",
  "steps": 2,
  "requests": 3,
  "usage": { "prompt_tokens": 120, "completion_tokens": 45, "total_tokens": 165, "cached_tokens": 64, "reasoning_tokens": 10 },
  "timing": { "wall_ms": 5840, "generation_ms": 840, "first_token_ms": 110, "tokens_per_s": 53.6 },
  "served_by": "node-1",
  "compacted": true,
  "compaction": { "step1_pruned_bytes": 12400, "step2_handoff": true },
  "verify": { "command": "npm test", "exit_code": 0, "output": "ok" }
}
```

- `status`: `"done"`, `"needs_input"` (returns `question` from `ask_caller`), or `"incomplete"` (`max_steps` / 50-request cap,
  `timeout_s`, `finish_reason: "length"` / `content_filter` / other non-`stop` reasons, empty/whitespace visible `stop`
  output after `<think>...</think>` stripping, or retry wait exceeding the remaining 3 s inline call budget). Continuing
  after `finish_reason: "length"` nudges the model to resume directly from the exact cutoff point without restarting.
- `endpoint` & `endpoint_info`: `endpoint` remains the string name of the serving endpoint; `endpoint_info` provides `{ name, base_url_host?, model, served_by? }`.
- `steps` vs `requests`: `steps` counts **executed inner tool calls** (calls that ran after passing validation, mode, path,
  read-before-write, and permission gates; **excluding** `ask_caller` and refused/blocked calls); `requests` counts model
  completions/runner invocations attempted.
- `timing.generation_ms` & `tokens_per_s`: `generation_ms` sums model request duration only (excluding inner tool execution
  time and inline retry sleep); `tokens_per_s` divides `completion_tokens` by `generation_ms` only.
- `files_changed`, `files_changed_scope`, `files_changed_complete`, & `warnings`: tracks `Edit`/`Write` changes (`source: "tool"`)
  **plus** pre/post `write_root` snapshots (skipping `.git`, `node_modules`, `.remember`, and configured `snapshot_ignore` entries,
  preserving `__pycache__`, up to `5000` entries by default) around every `Bash` execution, CLI runner invocation, and `verify`
  command (`source: "snapshot"`, emitting `"created" | "modified" | "deleted"` and setting `unread_overwrite: true` when a
  snapshot modifies an existing file not in `files_read`/`files_created`). Always reports `files_changed_scope: "write_root"`.
  Sets `files_changed_complete: false` if any snapshot fails, hits the entry cap, encounters a refused-stat sentinel on a
  subdirectory, lacks `statFile`/`listDir`, runs a CLI runner, or executes a `Bash`/`verify` command that may reference paths
  outside `write_root` (`..` escaping `write_root`, `~`, `$HOME`, `$TMPDIR`, or absolute paths outside `write_root` other than
  `/dev/null`). When `cwd` was omitted (defaulting to `sessionCwd`) and a snapshot ran or truncated, `warnings` notes it.
  Also included on error/deny payloads when writes occurred.
- `compacted`, `compaction`, `compaction_error`: `compacted: true` is set whenever Step 1 lossless pruning or Step 2 `# Handoff`
  runs; `compaction` reports `{ step1_pruned_bytes?, step2_handoff?, error? }`, and Step 2 failures surface in `compaction_error`
  instead of failing silently.
- `verify`: `{ command, exit_code: number | null, denied?: boolean, error?: string, output }` — redirects stdout+stderr to a
  temp file (`mktemp`), prints the last `6000` bytes (`tail -c 6000`), cleans up, and appends `__MUTUALIST_RC__` so non-zero exit
  codes are preserved even on huge outputs. If the end marker is missing for any reason, sets `exit_code: null` with `error`
  (never falling back to `0`). Appends a `[verify]` entry to `.transcript.json`; when refused by `read_only` or permission
  policy, sets `exit_code: null, denied: true`.
- `mode` / `mode_changed`: active mode on every turn result (`mode_changed: "read_only->write"` when explicitly escalated).
- Structured error denies (`{ deny }`): JSON containing `{ kind, retryable, endpoint?, mutualist_id?, files_changed?, files_changed_complete?, message }`
  where `kind` is one of `validation | config | unknown_id | busy | missing_tools | permission_denied | auth | rate_limit | network | timeout | http | runner | context_too_large | aborted | internal`. Every validation, config, or other deny carrying a valid input `mutualist_id` includes `mutualist_id` in the payload.

### `mcp__mutualist__Doctor` (deferred)

Registered at `session.start` with `isDeferred: true` (omits `isReadOnly` because it contacts configured endpoints and
runs permission-gated `--version` probes). Accepts `{ probe_model?: boolean }` and returns JSON (never including any API key):

- `plugin_id`, `version` (manifest version or `"unknown"` if unreadable), `plugin_root`, `data_dir`, `config_error?`
- `endpoints`: each endpoint's `name`, `runner`, `model`, `base_url_host?`, `reachable` (`GET /models` for `builtin` or
  P0.3 permission-gated + `sandbox: true` `--version` for CLI runners, returning `reachable: false, error: "permission_denied: ..."` or `"sandbox_unavailable: ..."` unless `allow_unsandboxed_runners: true` is enabled),
  `models_count?`, `context_tokens?` (discovered from `/models` metadata and cached for the session), `sample_models?` (up to 10),
  `runner_version?` (for reachable CLI runners), `latency_ms?`, optional 1-token `probe_ok?` (when `probe_model: true`), and redacted `error?`
- `available_tools`, `missing_required_tools: { read_only, write }`, `missing_optional_tools`
- `permission_sample`: `{ Read, Edit, Bash }` verdicts in `cwd` including `{ decision, reason?, sample }` (`Bash` probes `"python3 -c 'print(1)'"`)

## History, Spill-to-file, Compaction & Retention

- **Active window vs verbatim transcript:** Active model window lives in `<CLAUDE_PLUGIN_DATA>/conversations/<mutualist_id>.json`;
  a separate verbatim transcript lives in `<CLAUDE_PLUGIN_DATA>/conversations/<mutualist_id>.transcript.json` and is never
  overwritten by trimming or `# Handoff` compaction. Inside the tool loop, `history.json` is saved after every tool-executing
  iteration (preserving `files_read`/`files_created`/messages across mid-turn kills), while `.transcript.json` is checkpointed
  on step 1, every 5th model request, and always on turn completion, error, or abort.
- **Spill-to-file (> 30,000 chars) & in-plugin spill reads:**
  - Non-`Read` tool outputs (e.g. `Bash`, `Grep`, `Glob`) longer than 30,000 characters are redacted, written in full to
    `<CLAUDE_PLUGIN_DATA>/outputs/<mutualist_id>/<n>.txt`, and replaced in the model window by head + tail naming that spill path.
    When the agent calls `Read` targeting a file strictly inside its own `<CLAUDE_PLUGIN_DATA>/outputs/<this_mutualist_id>/`
    directory (checked lexically and via `realPath` to reject traversal/escaping symlinks and other conversations' outputs),
    mutualist serves bounded line slices (`offset`/`limit`, capped at `400` lines when `limit` is omitted and `25,000` chars)
    **in-plugin** via `$.fs.read` without hitting host `Read` / `write_root` limits and without re-spilling.
  - When `Read` on a workspace file returns host-truncated (checked only on non-numbered host envelope lines and line count vs
    source file) or `> 30,000`-char output, mutualist does NOT write a spill file, states the full source file was NOT saved to
    spill (noting source line/byte count when readable), and instructs slicing the source file with `Read` (`offset`/`limit`)
    (plus `Grep` only when enabled).
- **85% `# Handoff` compaction & HTTP 400 recovery:** Default context threshold uses configured `context_tokens`, `/models`
  metadata discovered once per endpoint per session by `Agent` or `Doctor`, or a safe default of `32768` (`-1` disables
  token-based compaction). When `last_prompt_tokens >= Math.floor(context_tokens * (compact_at_pct / 100))`:
  1. **Step 1 (lossless):** strips older `reasoning_content` and spills/replaces older turns' large `tool` outputs (`< lastUserIdx`,
     never stubbing current-turn tool outputs).
  2. **Step 2 (`# Handoff`):** if still at/above threshold, runs one summary pass (with `enable_thinking: false` unless
     `send_chat_template_kwargs: false`) using `# Handoff` sections while **always preserving the initial user task prompt
     verbatim**, keeps `.transcript.json` intact, and sets `compacted: true` (surfacing any summary failure in
     `compaction_error` / `compaction.error`).
  - Additionally, if a model returns HTTP `400` matching a context-length overflow message, mutualist runs forced compaction
    and **retries once** automatically.
- **Incremental redaction:** New messages and tool outputs are scrubbed immediately on insertion; a non-secret key-set
  fingerprint (`redacted_fp`) re-scrubs stored histories/transcripts whenever configured keys change.
- **File permissions & retention (D21):** `$.fs.write` in the Claude Code plugin API accepts only `{ ifVersion }`
  (`StoreCondition`) and exposes no `chmod`/mode argument, writing files using the process umask under `CLAUDE_PLUGIN_DATA`
  (do not treat `<CLAUDE_PLUGIN_DATA>` as `0600`/`0700`-protected on shared multi-user hosts). On `session.start`, files
  under `conversations/` and `outputs/` older than `retention_days` (default `30`, `0` disables) are best-effort pruned via
  `$.fs.list` / `$.fs.remove`.

## Limits & retries

- `max_steps` 1..100 model requests per tool call (default 50), plus `timeout_s` 1..600 whole-call soft deadline.
- SSE streaming (`stream: true`, `stream_options: { include_usage: true }`) with single-chunk and non-SSE JSON fallbacks:
  - Strips leading `<think>...</think>` or unclosed leading `<think>...` tags into `reasoning_content` (when `strip_think_tags` is
    not `false` and separate `reasoning_content` is absent; mid-text `<think>` and standalone `</think>` stay intact) before evaluating
    final visible text; empty/whitespace-only `stop` responses return `incomplete` rather than `done`.
  - A stream closing without `finish_reason` and without `[DONE]` returns an error (never `done`).
  - Pre-first-byte network errors retry once; mid-stream errors (after `sawFirstByte === true`) return immediately without re-running generation.
  - Truncated `tool_calls` on `finish_reason: "length"` are stripped before pushing so broken JSON never corrupts history; `content_filter` or unknown `finish_reason` returns `incomplete` naming the reason.
  - Completed turns strip `reasoning_content` before starting new turns; `trimToFit` (1 MB cap) strips remaining `reasoning_content` first before trimming oldest `tool` outputs.
- HTTP `429`, `503`, and `529` retry up to 5 attempts; `504` fails immediately without retry. Total inline retry sleep
  per call is capped at **3 s** (`MAX_INLINE_RETRY_AFTER_S = 3`, shared across endpoints) to avoid blocking synchronous caller
  turns on multi-second backoffs — any wait exceeding the *remaining* inline budget returns `incomplete` with `retry_after_s` immediately.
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
