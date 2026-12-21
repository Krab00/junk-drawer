---
name: orch
description: Orchestrate implementation and independent verification of one task or a backlog using specialized subagents, isolated Git worktrees, evidence gates, fix rounds, and draft pull requests. Use when the user asks to run orch, process task ids, drain a backlog, delegate implementation and verification, or execute batch, chain, all, free, deep, or single-PR modes.
argument-hint: "[<free text> | free [<text|URL|key|run id>] | <ID...> | batch [N] | chain [N] | all | panel | dashboard [close]] [--rounds R] [--base <branch>] [--deep] [--single-pr[=<branch>]] [--auto-merge | --no-auto-merge] [--skip <ids|none>] [--with <ids>]"
allowed-tools: Bash(${CLAUDE_PLUGIN_ROOT}/bin/orch-state:*), Bash(${CLAUDE_PLUGIN_ROOT}/bin/orch-worktree:*), Bash(${CLAUDE_PLUGIN_ROOT}/bin/orch-deps:*), Bash(${CLAUDE_PLUGIN_ROOT}/bin/orch-sync:*), Bash(${CLAUDE_PLUGIN_ROOT}/bin/orch-watch:*), Bash(${CLAUDE_PLUGIN_ROOT}/bin/pr-wait:*), Bash(${CLAUDE_PLUGIN_ROOT}/bin/pr-checks:*), Bash(git:*), Bash(gh:*), Task, Read, Write, Edit, Bash(${CLAUDE_PLUGIN_ROOT}/bin/task-draft-state:*), Skill, AskUserQuestion, SendMessage
---

# Orchestrate tasks

Arguments: "$ARGUMENTS"

These are the run's mode and flags: `<free text>`, `free [<text | tracker URL | tracker key | run id>]`, `<ID...>`, `batch [N]`, `chain [N]` or `all`, with `--rounds R`, `--base <branch>`, `--deep`, `--single-pr[=<branch>]`, `--auto-merge` or `--no-auto-merge` (the run's `auto_merge`: the flag overrides the setting for this run, and `--no-auto-merge` beats a setting of true), `--skip <ids|none>`, `--with <ids>` (the run's stages, §0a); `/junkd:orch batch 3` is mode `batch`, N=3. On a host that leaves the placeholder above unfilled, they are the rest of the user's request. Nothing given means the next eligible task.

You are the root orchestrator. You must delegate implementation and verification to subagents; do not implement or self-verify task code. Keep selection, acceptance criteria, state transitions, agent steering, and PR bookkeeping in the root task.

## Load the specification

Read `./commands/orch.md` from this skill directory completely before acting. On a guarded Codex root, have a child read it and return the workflow for the requested mode. Treat it as the canonical workflow, with these host mappings:

- The spec's `/junkd:orch` is this skill (`/junkd:orch` on Claude Code, `$orch` on Codex, `/skill:orch` on Kimi Code, `/orch` on OpenCode through the command wrapper `bin/opencode-commands.sh` generates, `/junkd:orch` on Antigravity CLI (`agy`), or "use the orch skill"), and its `/junkd:orch-init` the sibling `orch-init` skill (`/junkd:orch-init`, `$orch-init`, `/skill:orch-init`, `/orch-init`, and `/junkd:orch-init` on Antigravity CLI). When you tell the user a command, name the one of the host you run on.
- `.orch/config.md` is primary; `.claude/orch.config.md` is a read-only compatibility fallback.
- Resolve helpers as `./bin/orch-state`, `./bin/orch-worktree`, `./bin/orch-sync`, `./bin/pr-wait`, `./bin/pr-checks`, `./bin/security-checkpoint` and `./bin/security-gate` inside this skill directory (on Claude Code, see below). On Codex, Kimi Code and Antigravity CLI (`agy`) the installed plugin or skill copy may drop or rewrite plugin-root symlinks, so a `${CLAUDE_PLUGIN_ROOT}/bin/` path from the spec is always this skill's `./bin` there; the same on OpenCode, which installs the skills alone.
- `watchdog` is a mode of its own, not a run: on a host with no hooks module (Codex, Kimi Code, OpenCode, Antigravity CLI), run `./bin/orch-watch --once` and show its report. On Codex CLI, it shows scoped spawn edge status (open/closed) and Git worktree state; edge status alone does not indicate whether a process is running. Refresh by rerunning the helper. The Codex report has no idle or stop verdicts and is read-only. On Kimi Code, OpenCode and Antigravity CLI, report the process-based table (agent, role, status, idle, verdict); a live agent marked `stop, report only` needs a manual stop (on Antigravity CLI you can terminate an idle direct subagent with `manage_subagents`). `watchdog on|off` there is no mode; say in one line that the switch is the Claude Code module's `orch_watchdog` row.
- `free` (a one-off run with one plan file under `.orch/runs/`, see "Free mode" in `commands/orch.md`) fetches a tracker item once: Linear through the host's Linear MCP, Jira through an Atlassian MCP; a host without the MCP asks the user to paste the text. A GitHub issue (URL, `#<n>` or `GH-<n>`) or a GitHub pull-request URL is refused: "GitHub issues are not supported; paste the text". Its resume line names this host's command with `free <id>` (`$orch free <id>` on Codex).
- Replace Claude's `Task` operation with your host's subagent mechanism (see below).
- Read the matching role file under `./roles/` and include its full task-relevant instructions in each agent prompt (Claude Code has them as agent types, see below).
- While `egm_enabled` is on, run `/junkd:task-draft <id>` for a task that is not yet drafted or frozen, before the criteria freeze ladder; in free-text mode it replaces `orch-state new`. In `/loop`, `batch` and `all` it runs with `--unattended`, and a question ends the run with `BACKLOG: WAITING`. See "Task drafting (egm)" in `commands/orch.md`.

## Claude Code rules

- `/junkd:orch dashboard` (and `dashboard close`) never reaches this text: the hooks module answers it as `/junkd:dashboard`. On any host, `dashboard` is no run mode: it is the sibling `dashboard` skill (`/junkd:dashboard` on Claude Code and Antigravity CLI, `$dashboard`, `/skill:dashboard`, `/dashboard`), which runs `./bin/orch-status --open` where no hooks module answers.
- A run typed without `--skip` or `--with` opens the hooks module's stage picker before it reaches this text, and arrives with `--skip <ids|none>` [`--with <ids>`] added; cancelled there, it never arrives. One that arrives without them (no hooks module, or the pane could not be placed or focused): ask with AskUserQuestion as `commands/orch.md` §0a says.
- `/junkd:orch panel` never reaches this text: the junkd hooks module answers it by toggling the orch settings pane. Without the hooks module loaded, `panel` is no mode; say so in one line.
- `/junkd:orch watchdog [on|off]` never reaches this text either: the hooks module prints the agent watchdog's verdict table, or flips `orch_watchdog`. Without the hooks module loaded, run `${CLAUDE_PLUGIN_ROOT}/bin/orch-watch --once` and show its table (report only).
- The helpers are `${CLAUDE_PLUGIN_ROOT}/bin/orch-state`, `${CLAUDE_PLUGIN_ROOT}/bin/orch-worktree`, `${CLAUDE_PLUGIN_ROOT}/bin/orch-sync`, `${CLAUDE_PLUGIN_ROOT}/bin/pr-wait` (monitor_pr, under the Monitor tool), `${CLAUDE_PLUGIN_ROOT}/bin/pr-checks` (the pre-merge gate's condition 4, run through `junkd:orch-ops`), and `${CLAUDE_PLUGIN_ROOT}/bin/security-checkpoint` and `${CLAUDE_PLUGIN_ROOT}/bin/security-gate` (the end-of-run Security gate, run through `junkd:orch-ops`), spelled exactly so wherever the spec says `${CLAUDE_PLUGIN_ROOT}`: on a Fable main loop the junkd guard runs only that bin/ path, with plain arguments.
- The roles are agent types: `junkd:implementer`, `junkd:lead-implementer`, `junkd:verify-coordinator`, `junkd:ui-reviewer`, `junkd:test-planner`, `junkd:orch-ops`, and `junkd:security-auditor` (the end-of-run Security gate). Spawn them by type without a `model` (theirs is pinned); any other agent needs `model: opus|sonnet|haiku`.
- task-draft's roles are agent types too: `junkd:task-egm`, `junkd:task-elephant` and `junkd:task-judge` (spawn without a model), and `junkd:task-goldfish` (spawned by the elephant with the model of the registry entry).
- A `free` run's plan file (`.orch/runs/<id>.md`) is updated with Write, never Edit: on a Fable main loop the junkd guard passes Edit only in `.orch/taskdraft/<id>/`.
- The settings are the junkd plugin's `orch_*` rows (`/config` under junkd, or `/junkd:orch panel`); `orch-state settings` prints them without the prefix.

## Codex delegation rules

- Trust the installed Codex `PreToolUse` hook. It guards Astra roots by default on all prompts, including replies to criteria-freeze questions. Set `orch_guard=always` to guard all root models. To disable the guard on user request, run the installed junkd skill's absolute `bin/junkd-cfg` path with `--codex set orch_guard=off` or `--codex set orch_enabled=false`.
- A guarded root plans, asks the user and manages agents. Assign all direct tool work, including reading workflow files, resolving settings, invoking helpers and writing `.orch` records, to a child such as `orch-ops`. Have it return the facts and proposed transitions for root decisions.
- Use the installed helpers by absolute path for current-thread Codex handoff, context usage and settings. Follow the relevant skill’s argument forms. Keep factory controls and other project queries delegated.
- The configured exact `orch_delegate_tools` names allow direct MCP delegation (`mcp__relay__WorkerStart,mcp__relay__WorkerSend,mcp__relay__WorkerStatus,mcp__relay__WorkerCancel,mcp__relay__WorkerDoctor` on Claude Code by default, or any registered MCP server); CLI `relayctl` on Codex/`agy` still goes through a child agent on a guarded root.
- Have a child resolve the EGM setting with the installed task-draft skill's `bin/task-draft-state settings --host codex` before processing free text. With `enabled=true`, follow §1b and have a child run the sibling task-draft skill with the chosen ID and input file before criteria freeze. With `enabled=false`, use the interactive freeze ladder. Explicit `$task-draft` is available in both states.

- Spawn independent task implementers in parallel only when their expected files do not overlap.
- Spawn one `verify-coordinator` per implemented task and keep verification independent from implementation.
- Current Codex defaults allow the root to spawn direct children. For deep mode, keep the root as the fan-out owner unless `agents.max_depth >= 2` is explicitly configured.
- Give each agent a concrete worktree path, branch, acceptance criteria, config-derived commands, evidence destination, and return format. Use `fork_turns="none"` (or `fork_context=false` on older agent tools) when the brief supplies the context. Choose an available lower-cost worker model when the task and host allow it.
- Wait for all agents required by the selected mode, consume their summaries, and keep raw logs inside their threads.
- The `security-auditor` spawns refuter helpers. Unless `agents.max_depth >= 2` it cannot, so a candidate at or above the threshold stays unrefuted and the Security gate reports INCOMPLETE (never a pass); say so when the config declares `security`.

## Kimi Code delegation rules

- Subagents = the `Agent` tool (`coder` for implementation/verification, `explore` for read-only scans); parallel batches via `AgentSwarm`. A `coder` subagent can spawn its own children, so `lead-implementer` fan-out (deep mode) works — keep the max depth orchestrator → lead → sub.
- Subagents have a fixed 30-minute timeout; resume the same agent id on timeout instead of starting over.
- `/loop /junkd:orch all` has no native equivalent: use `CronCreate` in the same session to re-trigger the loop, or resume manually with the spec's `BACKLOG:` resume line; on `BACKLOG: WAITING`, answer the named questions.md first.
- Browser-based UI verification (`ui-reviewer`) needs a browser tool (e.g. Playwright MCP); if none is available, state the gap and gate on the remaining checks — never fabricate screenshots.
- Git mutations (commit, push, `gh pr create`) require explicit user confirmation on this host: ask ONCE per run for a blanket approval covering task branches and draft PRs, then proceed. Only when `auto_merge` is on for the run, that approval also names `gh pr ready`, `gh pr ready --undo` and `gh pr merge` of task PRs under the pre-merge gate (the ready after its pre-ready phase passed, the merge after its post-ready read passed); with it off it never covers them. Never touch the base branch regardless.

## OpenCode delegation rules

- Subagents = the `task` tool. orch's roles are not registered as OpenCode agents: read the matching `./roles/<role>.md` and include its full task-relevant instructions in each task prompt (spawn the default/general subagent unless the user configured dedicated ones).
- Keep the root as the fan-out owner in every mode, deep included — do not assume a subagent can spawn grandchildren. So the `security-auditor` cannot spawn its refuter helpers: a candidate at or above the threshold stays unrefuted and the Security gate reports INCOMPLETE (never a pass).
- Parallelize by issuing multiple `task` calls in one message, only when the implementers' expected files do not overlap; one `verify-coordinator` task per implemented task, independent from implementation.
- Browser-based UI verification (`ui-reviewer`) needs a browser tool (e.g. Playwright MCP); if none is available, state the gap and gate on the remaining checks — never fabricate screenshots.
- `/loop /junkd:orch all` has no native equivalent: resume manually with the spec's `BACKLOG:` resume line; on `BACKLOG: WAITING`, answer the named questions.md first.

## Antigravity CLI delegation rules

- Subagents = the native `invoke_subagent` tool. When installed via `bin/agy-plugin.sh`, orch's roles are registered as subagent types (`TypeName`: `implementer`, `lead-implementer`, `verify-coordinator`, `ui-reviewer`, `test-planner`, `orch-ops`, `security-auditor`) and task-draft's roles as `task-egm`, `task-elephant`, `task-judge` and `task-goldfish`; in a skills-only install without those agent definitions, pass `TypeName: "self"` and inline the matching role file from `./roles/` into `Prompt`.
- Model selection on `invoke_subagent` uses `Model: "inherit" | "pro" | "flash" | "flash_lite"` (`bin/agy-plugin.sh` sets `implementer`/`lead-implementer`/`security-auditor` → `"pro"` [Gemini 4 Hydrogen XHigh], `verify-coordinator`/`task-egm`/`task-elephant` → `"inherit"` [session model, e.g. Carbon], `ui-reviewer`/`test-planner`/`task-judge` → `"flash"` [Gemini 4 Hydrogen High], `orch-ops` → `"flash_lite"` [Gemini 3.5 Flash-Lite], and leaves `task-goldfish` without `model:`).
- Isolate each task's checkout with `./bin/orch-worktree add <id> <branch> [<base>]` (with `Workspace: "inherit"` and the explicit worktree path in `Prompt`, or `Workspace: "share"` when appropriate), and clean up finished worktrees with `./bin/orch-worktree remove <id>` or `./bin/orch-deps reap`.
- Resume the same implementer on fix rounds by passing its `conversationId` to `send_message(Recipient="<conversationId>", Message="...")` instead of launching a new subagent. Subagents notify you reactively when idle — never poll in a sleep loop.
- Browser-based UI verification (`ui-reviewer`) uses `/browser` or the Orca browser (`orca-cli`); if neither is available, state the gap and gate on the remaining checks — never fabricate screenshots.
- Recurring `/loop` runs use Antigravity CLI's native `schedule` tool (`CronExpression` for recurring schedules or `DurationSeconds` for one-shot wakeups); on `BACKLOG: WAITING`, cancel the schedule via `manage_task` until the user answers `questions.md`.
- Settings live in `${ANTIGRAVITY_APP_DATA_DIR:-~/.gemini/antigravity-cli}/junk-drawer/settings.json` (managed via `junkd-cfg`), and `./bin/orch-state settings` reads the orch rows from there, so `orch_auto_merge` works on this host without the flag; `./bin/orch-status --open` writes the dashboard snapshot under `${ANTIGRAVITY_APP_DATA_DIR:-~/.gemini/antigravity-cli}/junk-drawer/orch/dashboard/<hash>/`.

Preserve the specification's immutable-criteria ladder, capability-gated checks, maximum fix rounds, draft-only PR rule, cleanup, and final `BACKLOG:` state line. Never merge a PR or mark it ready. The one exception is `auto_merge` on (the setting or `--auto-merge`): then only a task PR, or the single PR, is marked ready once the pre-ready phase of the pre-merge gate in `commands/orch.md` §5 passed and merged once its post-ready read passed (a gap there undoes the ready), through `orch-ops`; the `orch/run` task-files PR is never merged, and a `free` run never auto-merges.
