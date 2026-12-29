---
name: security-audit
description: Audit the repo for vulnerabilities an attacker can use, source to sink, with the security-auditor role and the security-gate verdict. full audits the whole repo in parallel units; last audits only what changed since the committed checkpoint; --resume continues an incomplete run over its files_unread list. Use when the user asks for a security audit of the repo or of the recent changes.
argument-hint: "[full|last] [--budget N] [--from <ref>] [--resume <run dir|latest>] [--severity low|medium|high] [<path>...]"
allowed-tools: Bash(${CLAUDE_PLUGIN_ROOT}/bin/security-checkpoint:*), Bash(${CLAUDE_PLUGIN_ROOT}/bin/security-gate:*), Bash(git:*), Agent, Read, Glob, Grep
---

# Security audit

Arguments: "$ARGUMENTS"

These are the mode (`full` or `last`; none: `last`), `--budget N`, `--from <ref>`, `--resume <run dir|latest>`, `--severity low|medium|high` and trailing paths. On a host that leaves the placeholder above unfilled, they are the rest of the user's request.

Read `./commands/security-audit.md` from this skill directory completely before acting. It is the canonical specification. The command is `/junkd:security-audit` on Claude Code, `$security-audit` on Codex, `/skill:security-audit` on Kimi Code and `/security-audit` on OpenCode (the command wrapper `bin/opencode-commands.sh` generates), and `/junkd:security-audit` on Antigravity CLI, or "use the security-audit skill"; when you tell the user a command, name the one of the host you run on. Host mappings:

- Codex, Kimi Code, OpenCode or any other host: the spec's `<bin>` is the absolute path of `./bin/` inside this skill (`./bin/security-checkpoint`, `./bin/security-gate`). The auditor is the role file `./roles/security-auditor.md`: read it and inline its text (without the frontmatter) into one read-only sub-agent per unit with your host's mechanism. A host with no sub-agents runs the units itself, one after the other, within the same budget. Where a sub-agent cannot spawn its own helpers (Codex without `agents.max_depth >= 2`, OpenCode), the auditor's refuter step cannot run: a candidate at or above the threshold stays unrefuted and the run is INCOMPLETE, never a pass; say so in the reply.
- Antigravity CLI: `<bin>` is `skills/junkd:security-audit/bin` inside the installed `junkd` plugin. One parallel `invoke_subagent(TypeName="security-auditor")` per unit when `bin/agy-plugin.sh` installed the agent types, else `TypeName="self"` with `./roles/security-auditor.md` inlined into `Prompt`.
- Claude Code: `<bin>` is `${CLAUDE_PLUGIN_ROOT}/bin`. Each unit is an `Agent` call with `subagent_type: "junkd:security-auditor"` and `model: "opus"` set explicitly, all units in one message so they run in parallel. On a main loop that the junkd guard holds (Fable), run the git reads through `junkd:orch-ops` with `model: "haiku"`.

The audit is read-only on the code. It writes only under `.orch/security/`: the local run dir, and the checkpoint after a run that qualifies (gate PASS, not path-restricted). It never stages, commits or pushes.

Attribution: the audit method is inspired by cloudflare/security-audit-skill (MIT).
