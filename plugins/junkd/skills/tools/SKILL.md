---
name: tools
description: Inspect this session's subagents across the repo's git worktrees, transcript tool-call and token/cache metrics, MCP calls, and installed skills and agents; or open the Tools tab of the web panel. Use when the user runs /tools or /junkd:tools, or asks what agents, worktrees, and tools the session used.
argument-hint: "[agents | tools | mcp | skills | web]"
---

# tools

Arguments: "$ARGUMENTS"

In Claude Code the junkd hooks module opens, closes or switches the pane on this command before this text is reached. If you read this, follow the section for the user's host:

- Codex, Kimi Code, OpenCode or any other host that is not Claude Code or Antigravity CLI: tell the user in one line that the tools pane is a Claude Code and Antigravity CLI feature and this host has none, and do nothing else.
- Antigravity CLI (`agy`): follow **Antigravity CLI** below.
- Claude Code: the hooks module is not loaded (a mod needs function hooks). Tell the user in one line to run `/reload-plugins` after enabling `junkd@junk-drawer`, and do nothing else.

## Antigravity CLI

On Antigravity CLI (`agy`), `/junkd:tools` inspects git worktrees, session subagents (`$JD_DATA/orch/_agents/<rootId>/` and live `ConversationService` state when available), tool-call counts and prompt-cache hit ratios from `transcript.jsonl`, and installed `junkd` skills and native `agy` agents:

- **Default terminal view (`/junkd:tools`, `/junkd:tools agents`, `/junkd:tools tools`, `/junkd:tools mcp`, `/junkd:tools skills`)**:
  Run `./bin/junkd-tools [agents|tools|mcp|skills]` from this skill directory with the user's repository as working directory, and show its tree and summary tables directly in the terminal (works cleanly over SSH without a browser; add `--json` when structured output is needed).
- **Web view (`/junkd:tools web`)**:
  Run `./bin/junkd-tools --web` from this skill directory with the user's repository as working directory (`IsDaemon: true` or background task). It opens the 6-tab localhost panel on the **Tools** tab (`127.0.0.1`), automatically printing an `ssh -L <port>:127.0.0.1:<port>` tunnel command instead of launching a browser when running over SSH or headless Linux.
