# mutualist (0.5.0)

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
    - `decision === "ask"` prompts with **at most one** `$.ui.ask` dialog per call (`["Allow once", "Deny"]` — CLI runner
      approvals are **never** cached across turns). When `allow_unsandboxed_runners: true` is set, that single dialog is labeled
      `[UNSANDBOXED]`.
    - `decision === "allow"` (for example bypass/allow rules) runs automatically without a dialog; in that mode,
      `allow_unsandboxed_runners: true` is the sole gate for unsandboxed fallback.
    - Execution tries `$.process.run(argv, { cwd, timeoutMs, sandbox: true })` first (skipping that doomed attempt on later
      calls in the same session once the sandbox is known to be off). When the session sandbox is off or unavailable, mutualist
      fails closed with `sandbox_unavailable` unless `allow_unsandboxed_runners: true` is enabled, in which case it runs
      `$.process.run(argv, { cwd, timeoutMs })` without `sandbox: true` and always adds a `warnings` entry to the `Agent` result
      or `Doctor` endpoint report.
  - **Limits of the gate:** `write_root` containment strictly confines `Edit` and `Write` (including normalized paths and
    resolved symlink targets via `$.fs.stat(..., { resolve: true })`), and `Read`/`Grep`/`Glob` against `ask` outside `write_root`.
    The Claude Code host API exposes no parameter on `$.tool.call` (`Bash`) or `$.process.run` to restrict shell filesystem writes
    to an arbitrary per-call `write_root` directory; `Bash` is gated solely by `$.tool.check` + `$.ui.ask` (plus Claude Code's own
    Bash rules/sandbox).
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
| `endpoints_file` | file | `""` | Absolute path of a JSON file with endpoints in preference order (top-level `snapshot_ignore` supported; global plugin settings below inherit into entries unless overridden per endpoint) |
| `context_tokens` | number | `0` | Context window size in tokens (`0`/unset discovers from `/models` and `/models/<id>` prioritizing active/slot fields over `n_ctx_train` with a 3-minute retry TTL on failure, or uses `32768` fallback; `-1` disables token-based compaction) |
| `compact_at_pct` | number (`1..100`) | `85` | Percentage of `context_tokens` at which mutualist trims older outputs and runs `# Handoff` compaction |
| `retention_days` | number (`>= 0`) | `30` | Days to retain `conversations/` and `outputs/` files before pruning on `session.start` (`0` disables pruning) |
| `send_chat_template_kwargs` | boolean | `true` | Send `chat_template_kwargs.enable_thinking` on compatible endpoints (`false` omits it on normal and compaction requests; inherits into `endpoints_file`) |
| `reasoning_off_mode` | string | `"chat_template_kwargs"` | How `reasoning: "off"` is serialized (`chat_template_kwargs \| reasoning_effort_none \| map_to_low \| omit`; inherits into `endpoints_file`) |
| `allow_unsandboxed_runners` | boolean | `false` | Allow `opencode`/`pi` (and `Doctor`) to fall back to unsandboxed execution when session sandbox is off (adds `[UNSANDBOXED]` tag under `ask`; sole gate under `allow`; emits a `warnings` entry; inherits into `endpoints_file`) |
| `strip_think_tags` | boolean | `true` | Strip a leading `<think>...</think>` block into `reasoning_content` when separate `reasoning_content` is absent (unclosed leading `<think>` is treated as reasoning only on `finish_reason: "length"`; inherits into `endpoints_file`) |
| `prefilled_think_tag` | boolean | `false` | For endpoints whose chat template pre-fills `<think>` without returning `reasoning_content`: move leading text up to the first `</think>` into `reasoning_content` (unless `strip_think_tags: false`; inherits into `endpoints_file`) |
| `snapshot_ignore` | string | `""` | Comma-separated extra directory/file names or relative globs to ignore in `write_root` snapshots (added to `.git`, `node_modules`, `.remember`; inherits into `endpoints_file`) |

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
- `send_chat_template_kwargs`: boolean (default `true`; inherits global plugin setting unless overridden)
- `reasoning_off_mode`: `"chat_template_kwargs" | "reasoning_effort_none" | "map_to_low" | "omit"` (default `"chat_template_kwargs"`; inherits global plugin setting unless overridden)
- `allow_unsandboxed_runners`: boolean (default `false`; opt in globally or per endpoint to allow unsandboxed fallback with `[UNSANDBOXED]` dialog under `ask` or warning under `allow`; inherits global plugin setting)
- `strip_think_tags`: boolean (default `true`; inherits global plugin setting unless overridden)
- `prefilled_think_tag`: boolean (default `false`; move leading `...</think>` into reasoning for endpoints that pre-fill `<think>`; inherits global plugin setting unless overridden)
- `snapshot_ignore`: string or string array of extra snapshot ignore names/globs (also supported at top level of `endpoints_file`; inherits global plugin setting unless overridden)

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
- `cwd` is verified to exist and be a directory via `statFile` (invalid/missing `cwd` fails with `kind: "validation"`; if host rules return the refused-stat sentinel, `listDir(cwd)` is tried as a fallback with a warning or fails with `"cwd stat was refused by host permission rules"`). In `write` mode, `write_root` is similarly verified to exist and be a directory before any request. Passing `verify` with `mode: "read_only"` fails immediately with `kind: "validation"` before any request.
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
| `allow_questions` | no | Boolean (default `true`); set `false` to omit `ask_caller` from model tools and force direct answers |
| `max_output_tokens` | no | Positive integer `max_tokens` per model response |
| `max_steps` | no | Integer `1..100` (default `50`) model requests per call |
| `timeout_s` | no | Number `1..600`; whole-call soft deadline checked before each model request (`incomplete` if exceeded) |
| `verify` | no | Shell command executed by the plugin via `bash -c` after `done` (P0.3 permission-gated, 60-line head+tail `__MUTUALIST_RC__` wrapper; `write` mode only — refused with `validation` in `read_only`) |

The concise system prompt sent to the `builtin` model includes `cwd`, `write_root` (in write mode, with an explicit rule
to try file tools rather than self-refusing), OS/date (`$.session.info()`), short Git branch and dirty file count
(`$.vcs.detect` / `$.vcs.status`, refreshed on continuation), read-before-edit and large-file rules (suggesting `Grep` only
when enabled, otherwise ranged `Read`), and `timeout_s`/`max_steps`. In `write` mode, it includes a brief report footer
guideline (`Done`, `Files changed`, `Commands & exit codes`, `Not verified`); in `read_only` mode, allowed capabilities
(direct plain-text answers and read tools) are stated first, the fixed footer is omitted, and a first-action `ask_caller`
auto-answer guard prevents spurious pauses unless another tool ran first, `ask_caller` is called a second time in the same turn,
or the caller prompt explicitly asks to invoke `ask_caller`. In both modes caller-requested format and language take precedence.

#### `reasoning: "off"` caveats

- **`chat_template_kwargs` is backend-dependent:** By default, `reasoning: "off"` sends
  `chat_template_kwargs: { enable_thinking: false }` (and omits/sets `reasoning_effort` depending on `reasoning_off_mode`).
  OpenAI-compatible backends that ignore `chat_template_kwargs` will still run thinking mode; strict endpoints that reject
  unknown body fields may return HTTP `400` unless configured with `send_chat_template_kwargs: false`.
- **Thinking-model instability with `"off"`:** Some local/thinking models behave unreliably when forced into `reasoning: "off"`
  or when an endpoint ignores `enable_thinking: false` — symptoms include empty/thinking-only `stop` responses, thinking
  leakage (such as stray `</think>` or unclosed `<think>` blocks), erratic or mixed-language output, or spurious `needs_input`
  (`ask_caller`) pauses.
- **Recommended settings & suspect `</think>` split recovery:** Prefer `reasoning: "low"` on thinking models, or configure
  per-endpoint `reasoning_off_mode` (`"map_to_low"` to map `"off"` cleanly to `reasoning_effort: "low"`, `"reasoning_effort_none"`,
  or `"omit"`) alongside `send_chat_template_kwargs: false` for strict OpenAI servers. When `strip_think_tags` is enabled (default `true`)
  and separate `reasoning_content` is absent, mutualist strips only a closed `<think>...</think>` block anchored at the start of `content`
  (leaving unclosed `<think>` visible on `finish_reason: "stop"`, moving it to reasoning only on `"length"`, and leaving mid-text
  `<think>` / standalone `</think>` untouched), or leading `...</think>` when `prefilled_think_tag: true`. When an endpoint returns
  both non-empty `reasoning_content` and a literal `</think>` inside `content` (an endpoint-side reasoning split), mutualist retries
  once with reasoning `"off"` (keeping persisted `history.reasoning` unchanged) and adds a `warnings` entry instead of silently cutting text.
  Empty visible `stop` replies convert into `incomplete` rather than silent `done`.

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
  "context_window": { "tokens": 131072, "source": "configured" },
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
- `context_window`: `{ tokens, source }` where `source` is `"configured"`, `"discovered"`, or `"default"` (`omitted` when `-1` disables compaction or on CLI runners).
- `steps` vs `requests`: `steps` counts **executed inner tool calls** (calls that ran after passing validation, mode, path,
  read-before-write, and permission gates; **excluding** `ask_caller` and refused/blocked calls); `requests` counts model
  completions/runner invocations attempted.
- `timing.generation_ms` & `tokens_per_s`: `generation_ms` sums model request duration only (excluding inner tool execution
  time and inline retry sleep); `tokens_per_s` divides `completion_tokens` by `generation_ms` only.
- `files_changed`, `files_changed_scope`, `files_changed_complete`, `possible_outside_write`, & `warnings`: tracks `Edit`/`Write`
  changes (`source: "tool"`) **plus** pre/post `write_root` snapshots (using fast `git status --porcelain -z -uall` when in a
  git repository, otherwise bounded directory walks up to `5000` entries caching cap hits per call; skipping `.git`, `node_modules`,
  `.remember`, and `snapshot_ignore`) around every `Bash` execution, CLI runner invocation, and `verify` command (`source: "snapshot"`,
  emitting `"created" | "modified" | "deleted"`). Any file read earlier in the conversation stays recorded in `files_ever_read` so repeated
  `Bash` modifications keep `unread_overwrite` off while `Edit`/`Write` staleness checks remain enforced, and `__pycache__` / `*.pyc` / `*.pyo`
  never emit `unread_overwrite: true`. Always reports `files_changed_scope: "write_root"`.
  - `files_changed_complete: false` is set ONLY when snapshot coverage is incomplete (snapshot error, entry cap exceeded, refused-stat
    sentinel, missing `statFile`/`listDir`, or a CLI runner execution).
  - `possible_outside_write: true` + a `warnings` entry quoting the redacted command is set when `commandMayWriteOutsideWriteRoot`
    detects a mutating shell command or redirection targeting `..` escaping `write_root`, variable/expansion-built write paths
    (`$PWD`, `$OLDPWD`, `$HOME`, `$TMPDIR`, `${...}`, `$(...)`, `~`), or outside absolute paths (read-only commands like `cat /etc/hostname`
    or `cd /tmp && pwd`, comments, and `/dev/null` are ignored). *Heuristic limitation:* runtime-computed paths inside child scripts or
    obfuscated shell strings cannot be statically inspected.
  - When `cwd` was omitted on a new conversation (not explicit `cwd_explicit`) and a snapshot ran or truncated, `warnings` notes it;
    default-window compaction and unsandboxed CLI runner execution also append entries to `warnings` (omitted when empty).
- `compacted`, `compaction`, `compaction_error`: `compacted: true` is set whenever Step 1 lossless pruning or Step 2 `# Handoff`
  runs; `compaction` reports `{ step1_pruned_bytes?, step2_handoff?, error? }`, at most one compaction runs per step, and if
  the retained prompt stays at/above threshold after Step 2, further Step 2 summary loops in that turn are suppressed with a warning/`compaction_error`.
- `verify`: `{ command, exit_code: number | null, denied?: boolean, error?: string, output }` — executes `bash -c <quotedCommand>`
  into a temp file (`mktemp` with `${TMPDIR:-/tmp}` fallback), preserves BOTH the first 60 lines and last 60 lines when long
  (never keeping only tail, suppressing internal wrapper text if aborted/truncated before `__MUTUALIST_RC__`), and appends `[verify]`
  to `.transcript.json`.
- `mode` / `mode_changed`: active mode on every turn result (`mode_changed: "read_only->write"` when explicitly escalated).
- Structured error denies (`{ deny }`): JSON containing `{ kind, retryable, endpoint?, mutualist_id?, http_status?, server_code?, files_changed?, files_changed_complete?, message }`
  where `kind` is one of `validation | config | unknown_id | busy | missing_tools | permission_denied | auth | rate_limit | model_unavailable | network | timeout | http | runner | context_too_large | aborted | internal`. Every validation, config, or other deny carrying a valid input `mutualist_id` includes `mutualist_id` in the payload.

### `mcp__mutualist__Doctor` (deferred)

Registered at `session.start` with `isDeferred: true` (omits `isReadOnly` because it contacts configured endpoints and
runs permission-gated `--version` probes). Accepts `{ probe_model?: boolean }` and returns JSON (never including any API key):

- `plugin_id`, `version` (manifest version or `"unknown"` if unreadable), `plugin_root`, `data_dir`, `config_error?`
- `endpoints`: each endpoint's `name`, `runner`, `model`, `base_url_host?`, `reachable` (`GET /models` for `builtin` or
  permission-gated `--version` for CLI runners), `model_probed` (`true` only when `probe_model: true` actually sent `POST /chat/completions`),
  `reachable_note` (one-line explanation of what `reachable` measured), `models_count?`, `context_tokens?`, `context_tokens_source`
  (`configured | discovered | default | disabled`), `sample_models?` (up to 10), `runner_version?`, `warnings?` (when unsandboxed),
  `latency_ms?`, optional `probe_ok?`, and redacted `error?`
- `available_tools`, `missing_required_tools: { read_only, write }`, `missing_optional_tools`
- `permission_sample`: `{ Read, Edit, Bash }` verdicts in `cwd` including `{ decision, reason?, sample }` (`Bash` probes `"python3 -c 'print(1)'"`)

## History, Spill-to-file, Compaction & Retention

- **Active window vs verbatim transcript:** Active model window lives in `<CLAUDE_PLUGIN_DATA>/conversations/<mutualist_id>.json`;
  a separate verbatim transcript lives in `<CLAUDE_PLUGIN_DATA>/conversations/<mutualist_id>.transcript.json` and is never
  overwritten by trimming or `# Handoff` compaction. Inside the tool loop, `history.json` is written immediately when file/spill state
  changes (`files_read`, `files_created`, `files_changed`, `files_ever_read`, or spill refs), while `.transcript.json` and non-mutating
  history steps checkpoint on step 1, every 5th model request, and on completion, error, or abort. When a tool output sent to the model
  was truncated, `.transcript.json` keeps the full output in `content` and marks `model_saw_truncated: true` + `model_content_chars`.
- **Spill-to-file (> 30,000 chars) & in-plugin spill reads:**
  - Non-`Read` tool outputs (e.g. `Bash`, `Grep`, `Glob`) longer than 30,000 characters are redacted, written in full to
    `<CLAUDE_PLUGIN_DATA>/outputs/<mutualist_id>/<n>.txt`, and replaced in the model window by head + tail naming that spill path.
    When the agent calls `Read` targeting a file strictly inside its own `<CLAUDE_PLUGIN_DATA>/outputs/<this_mutualist_id>/`
    directory (checked lexically and via `realPath` to reject traversal/escaping symlinks and other conversations' outputs),
    mutualist serves bounded line slices (`offset`/`limit`, capped at `400` lines when `limit` is omitted and `25,000` chars)
    **in-plugin** via `$.fs.read` without hitting host `Read` / `write_root` limits and without re-spilling.
  - When `Read` on a workspace file returns host-truncated (checked on non-numbered lines, source line counts, and UTF-8 content bytes for
    huge single lines `> 30 KB`) or `> 30,000`-char output, mutualist does NOT write a spill file, states the full source file was NOT saved
    to spill (labeling output chars vs source file lines/bytes clearly), and instructs slicing the source file with `Read` (`offset`/`limit`)
    (plus `Grep` only when enabled).
- **85% `# Handoff` compaction & HTTP 400 recovery:** Default context threshold uses configured `context_tokens`, `/models`
  (and `/models/<id>`) metadata prioritizing active/slot fields over `n_ctx_train` (retrying misses after 3 minutes), or a safe default
  of `32768` (`-1` disables token-based compaction; default-window compaction appends a `warnings` entry naming `context_tokens`).
  When `last_prompt_tokens >= Math.floor(context_tokens * (compact_at_pct / 100))`:
  1. **Step 1 (lossless):** strips older `reasoning_content` and spills/replaces older turns' large `tool` outputs (`< lastUserIdx`,
     never stubbing current-turn tool outputs).
  2. **Step 2 (`# Handoff`):** if still at/above threshold (and Step 2 did not already prove retained turns remain `>= threshold`),
     runs one summary pass (at most one compaction per step, with `enable_thinking: false` unless `send_chat_template_kwargs: false`)
     using `# Handoff` sections while **always preserving the initial user task prompt verbatim**, keeps `.transcript.json` intact,
     and sets `compacted: true`.
  - Additionally, if a model returns HTTP `400` matching a context-length overflow message, mutualist extracts any numeric limit from the
    error to lower the session window, runs forced compaction, and **retries once** automatically.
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
- HTTP `429`, `529`, and `503` with empty body or transient overload codes (`rate_limit`, `overloaded`, `busy`, etc.) retry up to
  5 attempts; HTTP `503` with non-transient codes (e.g. `node_unavailable`, `upstream_unavailable`, `model_not_loaded`) fails fast after
  **1 request** with `kind: "model_unavailable"` (failing over to healthy endpoints on a new conversation without ever pinning an
  endpoint that never answered, and surfacing `http_status`, `server_code`, and redacted server message); `504` fails immediately.
  Total inline retry sleep per call is capped at **3 s** (`MAX_INLINE_RETRY_AFTER_S = 3`, shared across endpoints) — any wait exceeding
  the *remaining* inline budget returns `incomplete` with `retry_after_s` immediately (or fails over on multi-endpoint new conversations).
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
