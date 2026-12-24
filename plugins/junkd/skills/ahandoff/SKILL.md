---
name: ahandoff
description: Arm or disarm Codex interactive checkpoint requests or the Antigravity CLI interactive TUI gate and control the 24/7 auto handoff loop (context-threshold rotation via handoff and handon, 5h rate-limit sleep and resume, question handling, and stall recovery): detached supervisor cockpit on Antigravity CLI (agy) and hooks module pane on Claude Code.
argument-hint: "[arm | disarm | start [prompt] | status | answer <text> | steer <msg> | pause | resume | stop | off | threshold <tokens> | logs | web | panel]"
---

# Auto handoff

Argument: "$ARGUMENTS"

Choose the behavior for the host running this skill:

- Codex: resolve the absolute installed helper path from this SKILL.md and invoke `<absolute-skill-dir>/bin/ahandoff-ctl --repo <project> <action>`, keeping the user's project as `--repo`. The controller detects the current harness; a confirmed Codex session can set `JUNK_DRAWER_RUNTIME=codex` if its tool environment lacks host identity. No argument means status. Only an explicit `start` launches a factory: `$junkd:ahandoff start [--base <branch>]` runs a fresh worker with `$junkd:orch all`. Pass `--task <id>` for a single task. Start and resume launch detached by default; pass `--foreground` to wait. `status` (also `factory status`) shows factory state and the current interactive thread's arming status. `pause` (also `stop` or `off`) stops the active worker for later `resume`. When a completed worker reports BACKLOG: WAITING, `answer "<text>"` resumes its recorded thread with the operator's answer. Approval failures require interactive handling. The factory samples the active thread, checkpoints its progress at the configured threshold, and launches a fresh worker to continue. DRAINED requires a successful worker report and all canonical tasks done. Inspect WAITING_HUMAN, BLOCKED and FAILED before retrying. `resume --task <id> --fresh <checkpoint-id>` replaces a selected worker with its saved checkpoint. A successful turn with an unfinished task remains resumable. If a worker stopped before recording its thread ID, resolve the cause and retry start. From an external shell, the helper also accepts the explicit `codex <action>` prefix.
- Codex interactive checkpoint requests: `$junkd:ahandoff arm`, `disarm` and `interactive status` control the current thread through the same helper. With trusted CLI hooks and `handoff_enabled=true`, an armed root thread requests `$junkd:handoff checkpoint` at the configured context threshold or displays a checkpoint reminder at compaction. The default threshold is 300k tokens, whatever the model's window; normal Codex compaction can occur sooner. Use `$junkd:ctx-tokens` for current usage. To inspect or configure the threshold, invoke the installed junkd skill's `bin/junkd-cfg` by absolute path with `--codex get handoff_threshold` or `--codex set handoff_threshold=200`. In a guarded Astra root, run interactive controls in the current project with its absolute path as `--repo`. Delegate factory start, pause, resume and answer to a child. Values above 100 are thousands of tokens (200 = 200k); values up to 100 are legacy percentages of the context window the Codex transcript reports (`model_context_window`; with none, of an assumed 1M window, said on stderr). Open a fresh thread yourself and invoke `$junkd:handon <id>` to load a manual checkpoint. Codex CLI does not implement automatic quota sleep or recovery. Desktop behavior is unverified.
- Kimi Code, OpenCode or any other host that is not Claude Code or Antigravity CLI: tell the user in one line that the auto handoff loop requires Antigravity CLI (`agy`) or Claude Code, and that the `handoff` and `handon` skills save and resume handoffs by hand; do nothing else.
- Antigravity CLI: follow the **Antigravity CLI** cockpit instructions below using `./bin/ahandoff-ctl` (and `./bin/ahandoff-run`).
- Claude Code: the junkd plugin's hooks module answers `/junkd:ahandoff` before this text is reached (a prompt or nothing arms the loop and runs the prompt, `off` disarms it, `panel` toggles the handoff pane, `status` prints the loop's state, the last measurement and the log path). If you read this on Claude Code, the hooks module is not loaded: tell the user in one line to run `/reload-plugins` after enabling `junkd@junk-drawer`, and do nothing else.

## Antigravity CLI

- **Interactive TUI gate.** On Antigravity CLI (`agy`), `ctx-limit-hook` runs on `PreInvocation` before each user prompt. Auto Handoff gates tools mid-turn at the context threshold via `PreToolUse`. With master enable (`handoff_enabled`) on, `handoff_autoOn` arms each interactive session at start. Use `/junkd:ahandoff arm` or `/junkd:ahandoff disarm` for the current session.
- **24/7 detached factory.** The supervisor (`./bin/ahandoff-run`, controlled via `./bin/ahandoff-ctl`) drives headless `agy -p --mode auto --output-format stream-json` workers across terminal closures. Use `start`, `pause`, `resume`, and `stop` to control the factory.

- **No argument (`/junkd:ahandoff`) — Arrow-key Cockpit menu:**
  1. Run `./bin/ahandoff-ctl status --json` from this skill directory to inspect `interactive.effective_armed` and the current factory `phase`, `used_tokens`, `threshold`, `worker_conversation_id`, and any pending `question`.
  2. Call `ask_question` with concise options matched to the live state (for example: `(Recommended) Show factory status & recent logs`, `Arm interactive session` or `Disarm interactive session`, `Start 24/7 factory (/junkd:orch all)`, `Answer pending worker question` when `phase` is `WAITING_HUMAN`, `Pause factory` or `Resume factory`, `Stop factory`, `Change context threshold`, `Open web panel`).
  3. Run the corresponding `./bin/ahandoff-ctl` subcommand and report the result concisely.

- **Direct subcommands (run from this skill directory):**
  - `./bin/ahandoff-ctl arm` / `./bin/ahandoff-ctl disarm` (optional `--session <id>`): arm or disarm the current interactive TUI session's mid-turn gate.
  - `./bin/ahandoff-ctl start "<prompt>"` (for example `/junkd:ahandoff start "/junkd:orch all"` or `/junkd:ahandoff /junkd:orch all` — treat a bare prompt that is not a subcommand keyword as `start "<prompt>"`): launches `./bin/ahandoff-run --daemon` detached with `setsid` and clean environment (`ANTIGRAVITY_*` session variables scrubbed, `JUNKD_FACTORY_WORKER=1` set). Note: when sandboxed execution prevents spawning detached background `agy` workers with network access, run the `start` or `resume` command outside the sandbox (`BypassSandbox: true`).
  - `./bin/ahandoff-ctl status` (or `--json`): prints the interactive arming state, factory `phase`, supervisor liveness, `worker_conversation_id`, `used_tokens / threshold`, `handoff_count`, `resume_at`, any pending `question`, and log path.
  - `./bin/ahandoff-ctl answer "<text>"`: queues an answer in `.orch/factory/inbox.json` when `phase` is `WAITING_HUMAN` so the worker resumes immediately; if unanswered past `question_timeout_minutes` (default 10m in unattended night mode), the supervisor instructs the worker to mark the task `blocked` with that question and advance to the next ready task.
  - `./bin/ahandoff-ctl steer "<message>" [--no-wake] [--json]` (and `./bin/ahandoff-ctl steer --list [--json]`): atomically appends a live steering directive (`status: pending`) to `.orch/factory/steer.json` under `.steer.lock`. Unless `--no-wake` is set, attempts a best-effort local Language Server wakeup via `.orch/factory/live-session.json` (`SendUserCascadeMessage`) and marks the entry `delivered` (`delivered_via: ls_wakeup`) only on HTTP 200 (at-most-once); otherwise it remains `pending` for `orch-agy-hook` (`PreInvocation`/`Stop`) to inject.
  - `./bin/ahandoff-ctl pause` / `./bin/ahandoff-ctl resume`: pauses the active worker cleanly or resumes from `PAUSED` / `STOPPED`.
  - `./bin/ahandoff-ctl stop` (alias `off`): stops the supervisor and active worker cleanly and removes `.orch/factory/runner.pid`.
  - `./bin/ahandoff-ctl threshold <tokens>`: updates the context rotation threshold live (default `300k` = `300000` tokens; accepts `250k` or `250000`; a value up to 100 is a percent of an assumed 1M window, since a headless factory worker draws no status line to report one, and the command says so on stderr; an interactive session's percent in `arm` and `status` is of the window its status line recorded).
  - `./bin/ahandoff-ctl logs -n 50`: tails `.orch/factory/factory.log`.
  - `./bin/ahandoff-ctl web`: opens the local Handoff / 24/7 Factory tab in `junkd-web` (with automatic terminal/SSH tunnel fallback when headless).

- **Manual takeover & handback:**
  1. Stop the supervisor: `./bin/ahandoff-ctl stop`
  2. Enter the live interactive worker session directly in your terminal:
     `agy --resume "$(jq -r .worker_conversation_id .orch/factory/state.json)"`
  3. Hand control back when ready: `./bin/ahandoff-ctl resume`

- **State & safety contract (`.orch/factory/`):**
  - `state.json`: live telemetry (`IDLE`, `RUNNING`, `HANDOFF_DUE`, `ROTATING`, `WAITING_QUOTA`, `WAITING_HUMAN`, `PAUSED`, `RECOVERING`, `CIRCUIT_OPEN`, `DRAINED`, `STOPPED`).
  - `inbox.json`: atomic lock-protected command queue (`pause`, `resume`, `stop`, `answer`, `set_threshold`); unhandled commands for the current phase (such as `answer` during `RUNNING`) remain queued.
  - `steer.json` & `live-session.json`: atomic lock-protected live steering queue (`.steer.lock`) and active session metadata written by `orch-agy-hook` for best-effort LS wakeup with hook-delivery fallback.
  - `runner.pid` & `factory.log`: detached supervisor PID and timestamped transition log (`>= 300k` `/junkd:handoff` -> fresh 0k `/junkd:handon <id>` rotation, 5h quota sleep + `--resume <worker_id>`, stall recovery + 3-retry `CIRCUIT_OPEN`, and `BACKLOG: DRAINED` / `BACKLOG: BLOCKED` completion). Symlinks inside `.orch/factory/` are strictly rejected.
