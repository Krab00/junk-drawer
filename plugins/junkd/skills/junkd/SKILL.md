---
name: junkd
description: Configure junkd settings across core, handoff, orch, tldr, ctx-limit, statusline, tools and EGM, open the 6-tab control panel, or run junkd-doctor diagnostics. Use when the user runs /junkd or /junkd:junkd, asks to view or change junkd settings, or opens the junkd web panel.
argument-hint: "[web | list | get <key> | set <key> <value> | reset | doctor]"
---

# junkd

Arguments: "$ARGUMENTS"

In Claude Code the junkd hooks module opens or closes the pane on this command before this text is reached. If you read this, follow the section for the user's host:

- Codex: follow **Codex CLI** below.
- Kimi Code, OpenCode or any other host that is not Claude Code or Antigravity CLI: tell the user in one line that the junkd pane is a Claude Code and Antigravity CLI feature and this host has none, and do nothing else.
- Antigravity CLI (`agy`): follow **Antigravity CLI (Duet UI)** below.
- Claude Code: the hooks module is not loaded (a mod needs function hooks). Tell the user in one line to run `/reload-plugins` after enabling `junkd@junk-drawer`, and do nothing else.

## Codex CLI

Use the absolute installed path to this skill’s `bin/junkd-cfg` with `--codex list`, `--codex get <key>`, `--codex set <key>=<value>` or `--codex reset [<key>... | --all]` to manage settings under `${CODEX_HOME:-$HOME/.codex}/junk-drawer/settings.json`. With no arguments, show the EGM settings; `$junkd set egm_enabled=true` opts in to automatic EGM drafting before the orch criteria freeze (default false). Explicit `$task-draft` works in either state. For `$junkd doctor`, run `./bin/junkd-doctor --codex` and relay the inventory results, including unknown when the host inventory is unavailable. On a guarded root, delegate that call to a child. The inventory comes from read-only app-server `hooks/list`; it shows listed registration, enabled counts and trust status, which cannot establish successful execution. The Codex CLI has no junkd pane or web panel, and Desktop parity is unverified.

The Codex backlog factory uses `gpt-6.3-astra` by default for workers and checkpoint summaries. Use `$junkd:junkd set factory_model=<model-id>` to select a model for the next start or resume, or `$junkd:junkd reset factory_model` to restore the default.

## Antigravity CLI (Duet UI)

On Antigravity CLI (`agy`), `/junkd:junkd` provides a **Duet UI** backed by `${ANTIGRAVITY_APP_DATA_DIR:-$HOME/.gemini/antigravity-cli}/junk-drawer/settings.json` (`core_output_style` defaults to `"off"` so English STE rules are never forced unless enabled):

1. **Direct CLI subcommands (`/junkd:junkd list`, `/junkd:junkd get <key>`, `/junkd:junkd set <key> <val>`, `/junkd:junkd reset`, `/junkd:junkd doctor`)**:
   - Run `./bin/junkd-cfg` from this skill directory (`./bin/junkd-cfg list`, `./bin/junkd-cfg get <key>`, `./bin/junkd-cfg set <key>=<val>`, or `./bin/junkd-cfg reset [<key>... | --all]`) and report the result concisely.
   - For `doctor`, run `./bin/junkd-doctor --agy` from this skill directory and show its `PASS`/`FAIL`/`INFO` lines.

2. **Default interactive TUI arrow-key menu (`/junkd:junkd` with no arguments)**:
   - Works everywhere, including remote SSH sessions without a browser.
   - First read current settings via `./bin/junkd-cfg list`.
   - Present an interactive arrow-key menu with the native `ask_question` tool so the user can pick a settings group or action:
     - `(Recommended) Quick toggles (Output style, TL;DR terse, Context limit, Auto-handoff threshold)`
     - `Orchestrator & Watchdog (orch_enabled, orch_guard, implementer cap, stall minutes)`
     - `Statusline segments (wire on/off or toggle ctx, branch, worktree, model, effort, limits)`
     - `EGM & Task-Draft (egm_enabled, egm_models, egm_answers)`
     - `Open 6-tab Web Control Panel (junkd-web on 127.0.0.1)`
     - `Run junkd-doctor diagnostics`
   - Apply the chosen change via `./bin/junkd-cfg set <key>=<value>` (or `./bin/statusline-setup --agy on|off` when wiring the status line) and confirm the saved value in one line.

3. **6-Tab Localhost Web Panel (`/junkd:junkd web` or `/junkd:junkd web <tab>`)**:
   - Launch `./bin/junkd-web --web --tab <tab>` (default tab `junkd`; tabs: `junkd`, `handoff`, `orch`, `statusline`, `tools`, `egm`) with the user's repository as working directory (`IsDaemon: true` or background task).
   - `junkd-web` binds strictly to `127.0.0.1` with 100% offline HTML/CSS/JS (zero external assets) and edits `settings.json`, `$JD_DATA/egm/models.json`, and `<repo>/.orch/factory/inbox.json` live.
   - **Automatic SSH / Headless fallback**: when `SSH_CONNECTION`, `SSH_TTY`, or headless Linux (empty `DISPLAY` and `WAYLAND_DISPLAY`) is detected, `junkd-web` never calls `open` or `xdg-open`; instead it prints a ready-to-copy `ssh -L <port>:127.0.0.1:<port> <user>@<host>` tunnel command and the `http://127.0.0.1:<port>/?token=<token>#<tab>` URL. Relay both lines verbatim to the user.
