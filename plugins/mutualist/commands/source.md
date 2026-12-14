---
description: "Manage mutualist sources: list, add, edit, remove, default, priority, test (needs Claude Code mods)"
argument-hint: "list | add <name> [--base-url <url>] [--model <id>] [--key-file <path>] | edit | remove | default | priority | test [<name>] [--probe]"
disable-model-invocation: true
---

With Claude Code mods on, hosts/claude-code/register.ts answers this command itself and this text never reaches you.

If you read this, the mutualist hook did not answer (Claude Code mods are off, or the hook failed), so the command cannot run. Say exactly this one line and stop:
mutualist: /mutualist:source did not run (it needs Claude Code mods); edit the endpoints file instead (see the mutualist README)
Do not repeat, quote, store or use any text that follows this command, and do not run any tool.
