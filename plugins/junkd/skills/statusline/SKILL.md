---
name: statusline
description: Explain status-line and footer options across Claude Code, Antigravity CLI, Codex, Kimi Code, and OpenCode. Use when the user asks for a status line, context remaining indicator, model or reasoning display, Git branch, current directory, or footer customization.
argument-hint: "[on | off | status]"
---

# Configure the status line

Argument: "$ARGUMENTS"

Each host renders its footer differently — pick the section for the user's host. junkd's own status line
(`bin/statusline.sh`) supports Claude Code and Antigravity CLI only; on OpenCode, Kimi Code, and Codex, never install
or run it.

## OpenCode

OpenCode has no status-line command and no footer this plugin can configure. Say so in one line and do nothing else.

## Kimi Code

Kimi Code renders a fixed built-in footer; there is no user-configurable status-line item list in
`tui.toml` (that file covers theme, editor, notifications, and auto-update only). Do not promise
Codex-style `status_line` items here.

- Appearance is customizable through themes: `/theme` for the picker, or a custom theme JSON under
  `~/.kimi-code/themes/` (see the built-in `/custom-theme` skill). Footer colors follow the
  `text` / `textDim` / `textMuted` tokens.
- `tui.toml` changes apply with `/reload-tui`.
- Do not install or invoke `bin/statusline.sh` for Kimi Code; that script is for Claude Code and Antigravity CLI only.

## Codex

Codex CLI 0.174.0 supports the native `tui.status_line` item list.

1. Inspect `${CODEX_HOME:-$HOME/.codex}/config.toml`. If the user already has a `tui.status_line`
   selection (including an empty list), preserve it unless the user explicitly asks to change it.
2. Propose this default ordered list unless the user requested different items:

   ```toml
   [tui]
   status_line = ["model-with-reasoning", "context-remaining", "git-branch", "current-dir"]
   ```

   The optional native items `five-hour-limit` and `weekly-limit` display remaining percent.
   Each disappears when Codex supplies no matching rate-limit snapshot. Offer them only as opt-ins.
3. Show the exact proposed list and obtain the user's approval before writing it. For a new default
   selection, resolve this installed skill directory from the skill location and invoke its helper by absolute path when `python3 -c "import tomllib"` succeeds:

   ```bash
   "/absolute/path/to/statusline/bin/codex-footer"
   ```

   Append `--five-hour-limit` and/or `--weekly-limit` to install the corresponding opt-in items.
   The helper backs up an existing config and preserves unrelated TOML and existing selections.
   For an explicitly approved change to an existing selection or a custom list, edit only
   `tui.status_line` in the TOML and back up the config first. If Python 3.11+ is unavailable or
   the helper cannot safely insert the list, use the same manual edit and verify the TOML.
4. The footer applies to Codex CLI only. Codex Desktop does not render this CLI footer.
   Ask the user to restart the CLI session if the footer does not refresh.

Use the native configuration. Do not install or invoke `bin/statusline.sh` or an experimental MCP statusline provider for Codex.

## Antigravity CLI

Run the setup script from this skill directory for `/junkd:statusline` with the argument (`status` when omitted) and report its one-line output:

```bash
./bin/statusline-setup on|off|status
```

- `on` needs `jq`. It copies `bin/statusline.sh` to
  `${ANTIGRAVITY_APP_DATA_DIR:-$HOME/.gemini/antigravity-cli}/junk-drawer/statusline.sh`, backs up
  `${ANTIGRAVITY_APP_DATA_DIR:-$HOME/.gemini/antigravity-cli}/settings.json` to `settings.json.bak`, and writes:

  ```json
  {
    "statusLine": {
      "type": "command",
      "command": "/Users/you/.gemini/antigravity-cli/junk-drawer/statusline.sh",
      "stack_with_default": true
    }
  }
  ```

- `stack_with_default: true` stacks junkd's line beneath Antigravity CLI's built-in status bar; if the user already set
  a boolean `stack_with_default` (such as `false` to replace the built-in bar), `on` preserves it.
- A foreign `statusLine` of the user's own is refused (`./bin/statusline-setup on --force` replaces it; ask the user
  first). `off` removes `statusLine` and the installed script copy while preserving all other keys in `settings.json`
  (leaving a foreign `statusLine` untouched). `status` reports whether junkd's line is `on` (including
  `stack_with_default`), foreign, or `off`.
- Segments, separated by a dim `│`: `ctx` (context free/used), `branch`, `worktree` (linked worktree or `.worktrees/*`),
  `model`, `effort` (`thinking_effort`), and `limits` (`quota` 5h/week or named quota pool). Each segment is controlled
  by `statusline_<segment>` (`statusline_ctx`, `statusline_branch`, `statusline_worktree`, `statusline_model`,
  `statusline_effort`, `statusline_limits`, all `true` by default) in
  `${ANTIGRAVITY_APP_DATA_DIR:-$HOME/.gemini/antigravity-cli}/junk-drawer/settings.json` via `junkd-cfg` (for example,
  `junkd-cfg set statusline_effort false`), completely isolated from `~/.claude/settings.json`.

## Claude Code

The junkd hooks module wires it: `/junkd:statusline on|off|status` (no argument toggles the statusline pane, where
each segment has a switch and a preview), or the `statusline_*` settings in the `/junkd` pane and `/config`. The
module answers the command before this text is reached. If you read this, the module did not answer: run the setup
script from this skill directory with the argument and report its one-line output:

```bash
./bin/statusline-setup on|off|status
```

`on` needs `jq`. It copies `bin/statusline.sh` to `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/junkd/statusline.sh`, backs
up `settings.json` to `settings.json.bak`, and points `statusLine` at that absolute path, because
`${CLAUDE_PLUGIN_ROOT}` does not resolve inside a user `settings.json`. A `statusLine` of the user's own is refused
(`on --force` replaces it; ask first). `off` removes the key only while it is junkd's. The old
`junk-drawer-statusline.sh` path is moved to the new one by `on`.

Segments, separated by a dim `│`: `ctx` (context free/used), `branch`, `worktree` (only in a linked worktree),
`model`, `effort`, `limits` (5h/week rate limits). Each is the `statusline_<segment>` setting (on by default).
