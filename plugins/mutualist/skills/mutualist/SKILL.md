---
name: mutualist
description: When and how to call mcp__mutualist__Agent (delegate self-contained coding, verification, or review subtasks to a non-Anthropic model or opencode/pi CLI runner) and mcp__mutualist__Doctor (inspect endpoint/tool/permission health). Use when the user asks to delegate work to mutualist or another model, or diagnose mutualist configuration.
---

**Host check:** If no mutualist Agent tool is available in this session, mutualist is not available on this host. Say so in one sentence and call no mutualist tool. On Claude Code the tool is `mcp__mutualist__Agent` and can be deferred behind tool search; search for it before you decide.

# mutualist (0.8.4)

`mcp__mutualist__Agent` delegates a subtask to the configured endpoint (`builtin` OpenAI-compatible loop, `opencode`, or
`pi`). `mcp__mutualist__Doctor` (deferred; contacts endpoints and permission-gates `<runner> --version`) inspects plugin
id, version, `endpoints_file`, endpoint try order/reachability (`order`, `is_default`, `key_configured`, `model_listed`), discovered context windows, missing/available tools, and sample permission verdicts
without exposing API keys (`endpoint` filters to one endpoint). `probe_model: true` probes only endpoints whose `GET /models` succeeded.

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
  carrying `[UNSANDBOXED]` when `allow_unsandboxed_runners: true` (the run may be unsandboxed; shown whenever the opt-in is set, also when the sandbox works) (under `allow`, `allow_unsandboxed_runners: true` is the sole gate).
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
- **Parallel calls (`isConcurrencySafe: true`):** Multiple `Agent` calls run concurrently up to `max_concurrent` (default `8`, integer `1..64`; excess calls wait in FIFO order and release their slot cleanly on abort). Concurrent `read_only` calls can share a directory; concurrent `write` or `verify` calls **must** each pass an isolated `write_root` (e.g., separate worktrees or subdirectories) and a unique `report_path` to avoid file races or report overwrites.
- Optional controls: `allow_questions` (`boolean`; omit it for questions allowed with the `read_only` auto-answer guard, `true` to receive every question also in `read_only`, `false` to disable `ask_caller`; an explicit value is persisted across continuations), `reasoning` (`"off" | "low" | "medium" | "high"`, persisted across continuations; strict OpenAI
  endpoints can set `send_chat_template_kwargs: false` / `reasoning_off_mode`), `max_output_tokens`, `max_steps` (`1..100`,
  default `50`), `timeout_s` (`1..1800` whole-call soft deadline), `continue` (`true` to resume an `incomplete`
  conversation without a user turn; rejected on `done` and `verify_failed`), `verify` (shell check run in a fresh non-interactive `bash` (no caller aliases/functions) after the final answer with
  head+tail `__MUTUALIST_RC__` capture in `write` mode; `read_only` denies early with `validation`; not subject to `deny_commands`; the model is told the exact command and the work is complete only at exit code `0`),
  `verify_retries` (`0..5`, default `2`: repair rounds after a failing `verify`, with the exit code and the last 80 lines of output sent to the model; none left: `status: "verify_failed"`), `report_path`
  (a Markdown report file the plugin writes itself on `done`, `verify_failed` or `incomplete`: status, endpoint, model, steps, result, `files_changed`, `verify`, and a unified diff per file changed by `Edit`/`Write`; resolved against `cwd`, must be inside `write_root`; works in `read_only` too; replaces an existing file; `report_written` in the result says whether it was written),
  and `hooks` (`"off"` default or `"repo"`: run the repo's `.claude/settings.json` / `settings.local.json` `PreToolUse` and `PostToolUse` command hooks around `Edit`, `Write` and `Bash`; `write` mode only, fixed when the conversation starts, needs `allow_shell` on Node).
- **`deny_commands`** (plugin option, per-endpoint key, or `config.json` key): comma-separated regular expressions; a `Bash`/`shell` command that matches is refused before the permission gate and before any hook, for example `\bgit\s+(add|commit|push|checkout|reset|stash)\b,\bsed\s+-i`. A guard rail, not a security boundary: a pattern list does not stop a determined bypass such as `bash -c`.
- **Repo hooks (`hooks: "repo"`)**: one permission request lists every hook command and covers the whole conversation; a denial turns hooks off for it. A hook can only refuse a call (exit code 2 or a `deny` decision); `allow`, `ask` and `updatedInput` are ignored. Not supported: other events, other hook types, the Claude Code transcript at `transcript_path`, hooks from user settings or plugins, the `opencode`/`pi` runners. Approval covers the command text, not the content of a script file a hook names: the model can edit that file afterwards and the next run uses it. A file changed after the model's own write gets the notice `[mutualist] File changed after the write: <path>. Read it again before the next edit.`
- **Repo rules, skills and the standing prompt** (`builtin` runner, first call of a conversation): `instructions` (`"auto"` default, `"off"`, or an array of paths relative to `cwd`) loads the repo's `AGENTS.md` and `CLAUDE.md` from the git root down to `cwd` (with their `@path` imports), then the rules in `.claude/rules/`, as labelled sections in a user message before your prompt; your prompt wins when they conflict, so you need not repeat the repo rules in the brief. `skills` (1 to 8 names) sends the full `SKILL.md` of each named skill (`<git root>/.claude/skills`, `<git root>/.agents/skills`, then `~/.claude/skills`; a missing name is a `validation` error). The `standing_prompt` plugin option (or the key of an `endpoints_file` entry) adds endpoint-specific text to the system prompt. The result field `instructions_loaded` lists what was loaded and what was skipped (with the reason), never the standing prompt text.
  - The default `"auto"` changes the request for existing callers in a repo that has instruction files. Pass `instructions: "off"` to keep the old request.
  - A rule without `paths:` is loaded at the start; a rule with `paths:` is appended to the result of the first built-in file tool call on a matching file. No new runtime dependency is added for the glob matching of `paths:`; the matcher of the `write_root` snapshot ignores is reused.
  - On a continuation call `instructions` and `skills` are ignored with an entry in `warnings`.
  - For the `opencode` and `pi` runners `instructions`, `skills` and `standing_prompt` have no effect and `instructions_loaded` is an empty list.
  - Doctor shows `standing_prompt: set` or `not set` for each endpoint, never the text.
- **Source selection, order, routing, and key files:**
  - Endpoints follow **try order**: the entry with `"default": true` first, then ascending integer `priority`, then entries without `priority` in file order (with the `/config` endpoint `default` first when no entry has `"default": true`, else last).
  - Pass `endpoint` to choose one named source (`only that endpoint, no failover`; on a continuation it must equal the pinned `endpoint`; `endpoint: "default"` picks the `/config` endpoint; omit `endpoint` for the `[default]` choice and failover).
  - Pass `model` only to override; without `endpoint`, **model routing** tries only endpoints listing that id in `model` or `"models"` (in try order), or all endpoints if none lists it.
  - Keys can live in `api_key_file` (trimmed single-line ASCII, read at call time); with an empty `endpoints_file` setting, mutualist loads `<config home>/mutualist/endpoints.json` (`$XDG_CONFIG_HOME`, else `~/.config`) when present (shared-file `api_key_file` must stay inside `<config home>/mutualist/`, with no `command`/`args`/`allow_unsandboxed_runners: true`).
  - Example entry: `{ "name": "preferred", "runner": "builtin", "base_url": "https://preferred.example.invalid/v1", "model": "vendor/m1", "models": ["vendor/m2"], "default": true, "priority": 1, "api_key_file": "/home/u/.config/mutualist/keys/preferred" }`
  - `mcp__mutualist__Doctor` accepts `{ probe_model?: boolean, endpoint?: string }` to filter to one endpoint and reports `order`, `is_default`, `key_configured`, `model_listed`, and `endpoints_file`.
  - To add, edit, remove, default, prioritize, or test sources, tell the user to run `/mutualist:source` (`list`, `add`, `edit`, `remove`, `default`, `priority`, `test`). Never ask the user to type an API key in chat or in a command; keys belong in a file passed with `--key-file`.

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
  "status": "done | needs_input | incomplete | verify_failed",
  "mutualist_id": "<id>",
  "endpoint": "<name>",
  "endpoint_info": { "name": "<name>", "base_url_host": "<host>", "model": "<model>", "served_by": "<node>" },
  "mode": "write | read_only",
  "mode_changed": "<optional, e.g. read_only->write>",
  "files_changed": [{ "path": "<abs path>", "change": "created | modified | deleted", "source": "tool | snapshot" }],
  "files_changed_scope": "write_root",
  "context_window": { "tokens": 32768, "source": "configured | discovered | server_limit | default" },
  "warnings": ["<present only when non-empty>"],
  "result": "<final answer or stop reason>",
  "question": "<present when needs_input>",
  "auto_answered_question": "<present only when the read_only guard answered the first ask_caller itself>",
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
  "verify": { "command": "<cmd>", "exit_code": 0, "denied": "<true only when refused; then exit_code is null>", "error": "<optional>", "output": "<trimmed output>" },
  "verify_attempts": 1,
  "report_path": "<abs path, present with the report_path input>",
  "report_written": true,
  "hooks_run": [{ "event": "PreToolUse", "matcher": "Bash", "type": "command", "command": "<cmd, redacted, <=120 chars>", "runs": 0, "blocked": 0, "failed": 0, "timed_out": 0, "skipped": "<reason, only when it never runs>" }],
  "instructions_loaded": { "entries": [{ "path": "AGENTS.md", "kind": "instructions | rule | skill", "tokens": 0, "when": "start | lazy", "skipped": "<reason, only when not loaded>", "matched_path": "<rule appended lazily>" }, { "kind": "standing_prompt", "source": "plugin option | <endpoint name>", "tokens": 0 }], "total_tokens": 0 }
}
```

- `files_changed` combines `Edit`/`Write` tracking (`source: "tool"`) with pre/post `write_root` snapshots (a directory walk comparing size and mtime that runs no git or other process; gitignored files,
  dirty-to-clean and HEAD moves are seen by stat; up to `5000` entries, hidden folders queued last; at the cap the remaining folders (and one that cannot be listed) are reported as not tracked in one warning, with `files_changed_complete: false`, and nothing below them is listed, the rest still is: add large folders to `snapshot_ignore`; links are not followed) around `Bash`, CLI runners, and `verify` (`source: "snapshot"`, `"created" | "modified" | "deleted"`,
  setting `unread_overwrite: true` only for snapshot modifications of files not read earlier in the conversation and excluding `__pycache__` / `*.pyc` / `*.pyo`);
  always sets `files_changed_scope: "write_root"`. `files_changed_complete: false` indicates incomplete snapshot coverage only (with a `warnings` entry starting
  `files_changed may be incomplete:` naming the reason: check those files yourself; `git reset --soft`/`rm --cached`, `chmod`-only and same-size same-mtime rewrites are not listed), whereas `possible_outside_write: true` + a quoted warning
  flags a redirect or writing command (also behind `sudo`/`xargs`/`find -exec`) whose target leaves `write_root` (also: unresolved expansion in a target, inline interpreter code naming an outside path even if it only reads, a command over 20000 chars, unchecked; set by a write through a symbolic link to outside `write_root` (creating the link alone only gives an informational warning; `rm`, `unlink` and `mv` of the link do not count), by `--out*` options and a small table of tools (`gcc -o`, `make -C`, `npm install --prefix`, `pip install --target`, `cargo --target-dir`, `cmake -B`, `patch -d`, ...), also for scripts run through an interpreter or a shell, and `python -m pip`; awk programs and remote or container commands are not inspected).
  Snapshot ignores default to `.git`, `node_modules`, `.remember` (preserving `__pycache__`) plus `snapshot_ignore`.
- `steps` counts executed inner tool calls (excluding `ask_caller` and refused/blocked calls); `requests` counts model/runner requests.
  `timing.tokens_per_s` divides `completion_tokens` by `timing.generation_ms` only (excluding tool execution time).
- `verify_failed`: `verify` still exits non-zero (or was refused) after the last repair round; `verify` holds the last run and `verify_attempts` the number of runs. The step loop repairs a failing check up to `verify_retries` times before this status. `done` is never returned with a non-zero `verify.exit_code`.
- `needs_input`: `ask_caller` paused with `question`. Reply with `mutualist_id` and `prompt` containing the answer. In `read_only`, a needless
  first `ask_caller` may be auto-answered instead (`auto_answered_question` shows it, and one warning says so: `read_only: a question from the worker was auto-answered (see auto_answered_question); pass allow_questions: true to receive questions`; the worker is told not to ask again and to read the task literally, outputting exact text character for character when asked); to make sure the worker's questions reach you in `read_only`, pass `allow_questions: true` (stored for continuations). Otherwise the prompt can invite them; that check is lexical and best effort. A trigger word (`ask`, `ask_caller`, `pytaj`, `zapytaj`, `dopytaj`, `spytaj`, `pytać`, `zapytać`, `dopytać`, `spytać`, also without the final `ć`) invites unless a negator (`not`, `don't`, `don’t`, `dont`, `never`, `cannot`, `can't`, `can’t`, `cant`, `no`, `nie`) stands directly before it, with at most 2 filler words (`to`, `ever`, `just`, `even`, `please`, `use`, `call`, `the`, `need`, `have`, `się`, `mnie`, `musisz`, `trzeba`, `wolno`, `ci`), and only spaces or markup (backtick, `*`, `"`, `“`, `”`, `„`) between them; any other character breaks the negation (`Do not, under any circumstances, ask me` invites). Only fenced code blocks are left out (each one, an unclosed one runs to the end, is replaced by one space; quotes and inline code are read), and a prompt over 4000 characters after that replacement is checked only in its first and last 2000. An invitation also covers later `continue: true` calls.
- Think-split retry (unverified answers): a result with a `warnings` entry that starts with `This answer comes from a retry with reasoning off, after reasoning text leaked into the first answer. The model can go off-task on this path: check that the answer matches the task.` (match it by "starts with", not by an exact comparison: with a lowered or omitted reasoning mapping one more sentence follows) is unverified: check that the answer is about your task (for an exact-text task, compare it with the text you asked for) before you use it, and send the task again when it is not. After a reasoning leak the retry runs with reasoning off and, when the discarded answer held no tool call, offers only the tools that change nothing (read, search, ask; in `read_only` mode that is the usual set), also for the rest of that call; in `write` mode the same warning then ends with ` No tool that changes files or runs commands was offered for the rest of this call: check files_changed, and continue with continue: true if the task still needs changes.` — the task may be unfinished; the transcript entry `[think_split_retry]` records the set in `retry_tools` (`all`, or `read_tools` in `write` mode). A call to another tool on this path is not executed: the result is `incomplete` with the warning `The retry returned a tool call that was not offered; it was not executed.`, has no answer and no retry-answer warning; a continuation (`continue: true` on the same `mutualist_id`) has the normal tools again.
- Literal text and think tags: the worker prompt says that text the task asks to repeat, quote or output is literal data (verbatim, tags and final punctuation included). A leading `<think>` block that mutualist moves to reasoning is kept in the transcript as `[think_block_stripped]`; one warning says so when a sent caller prompt of the conversation holds a think tag, or reasoning was off and the block was not empty (the removed text may belong to the answer). A `done` answer starting with a literal `</think>` without reasoning is kept as returned with a warning (unless a think-split retry warning was already given). When the endpoint returns reasoning although reasoning was off, one warning says a literal `<think>` block of the answer may have been moved into reasoning (content unchanged).
- `incomplete`: hit `max_steps`, `timeout_s`, `finish_reason` (`length` / `content_filter` / other), empty visible `stop`
  output after anchored leading `<think>...</think>` stripping, or a `Retry-After` wait exceeding the remaining 15 s inline retry budget.
  `incomplete` with `retry_after_s` also means every endpoint was busy (429/529/transient 503; a network error never counts, except that on a continuation pinned to one endpoint a network error whose retry backoff exceeds the remaining wait budget also returns it; a warning lists other failures). Continue with `{ mutualist_id, continue: true, prompt: "" }` (wait `retry_after_s` first; `length` continuations automatically
  nudge continuing from cutoff; raise `max_output_tokens` or adjust `reasoning` if reasoning consumed the response).
- **Hard & configured limits**:
  - `max_steps`: `1..100` (default `50` requests); `timeout_s`: `1..1800`; per-request / CLI timeout: `600 s`; inline retry sleep cap: `15 s` shared per call.
  - **Spill-to-file (`> 30,000` chars)**: large non-`Read` tool outputs save to `<CLAUDE_PLUGIN_DATA>/outputs/<mutualist_id>/<n>.txt`
    and can be sliced in-plugin with `Read` (`offset`/`limit`, capped to stay under 30k without re-spilling); large/truncated workspace
    `Read` outputs never create a spill file and direct the model to slice the source file (plus `Grep` only when enabled).
  - **Context window (`1 MB` body trim & `85%` Handoff-compact)**: uses `context_tokens` (default `32768` fallback with warning / automatic
    `/models` and `/models/<id>` discovery favoring active/slot fields over `n_ctx_train` with 3-minute retry TTL; `-1` disables) plus automatic
    HTTP `400` limit lowering (`server_limit`), a 1x smaller-`max_tokens` retry when the output budget caused the overflow (warning `max_output_tokens lowered to ...`),
    otherwise 1x compaction & retry; at most one summary request per step (suppressing Step 2 loops when retained turns exceed threshold); `/models` discovery also on the first call (the result and compaction wait for it at most once per call, 1.5 s; no compaction against the default while it is pending, so a short call may report `default`);
    and `.transcript.json` marks truncated tool outputs (`model_saw_truncated`, `model_content_chars`).
  - **Retention & concurrency**: `retention_days` (default `30`, `0` disables) prunes expired conversations and outputs on `session.start`; `max_concurrent` (integer `1..64`, default `8`) caps simultaneous in-process `Agent` executions via a FIFO queue.
  - **Structured errors (`deny`)**: JSON `{ kind, retryable, endpoint?, mutualist_id?, http_status?, server_code?, files_changed?, files_changed_complete?, message }`
    (carrying `mutualist_id` whenever a valid input id was given; `model_unavailable` fast-fails on non-overload HTTP 503 like `node_unavailable`) — report instead of retrying in a loop.
