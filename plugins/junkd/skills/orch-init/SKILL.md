---
name: orch-init
description: Scan a repository and create the neutral .orch/config.md adapter used by the junk-drawer orchestrator. Use before the first orch run, when project commands or ports changed, or when the user asks to initialize or reconfigure orchestration.
argument-hint: "[hints for the scan, e.g. the backend]"
allowed-tools: Bash(git:*), Bash(cat:*), Bash(ls:*), Bash(test:*), Bash(cp:*), Bash(${CLAUDE_PLUGIN_ROOT}/bin/orch-state:*), Read, Write, Glob, Grep
---

# Initialize orch

Arguments: "$ARGUMENTS"

Usually none. Anything given is a hint for the scan (the backend to pick, an app to leave out); on a host that leaves the placeholder above unfilled, it is the rest of the user's request. The repository still decides every fact it holds.

Read `./commands/init.md` from this skill directory as the canonical initialization specification, with these host mappings:

- Write `.orch/config.md`, not a vendor-specific config path.
- Use your host's tool names instead of Claude frontmatter `allowed-tools`.
- Run helper scripts by paths relative to this skill: `./bin/orch-state`, `./bin/orch-worktree`, and `./bin/orch-sync`. On Claude Code use `${CLAUDE_PLUGIN_ROOT}/bin/orch-state` (and its siblings) instead, as the spec spells them. On Codex, Kimi Code, OpenCode and Antigravity CLI (`agy`) there is no plugin-root `bin/` to fall back on: only this skill's `./bin` (or the sibling `orch` skill's, see below).
- The spec's `/junkd:orch-init` is this skill and its `/junkd:orch` the sibling `orch` skill: `/junkd:orch-init` and `/junkd:orch` on Claude Code, `$orch-init` and `$orch` on Codex, `/skill:orch-init` and `/skill:orch` on Kimi Code, `/orch-init` and `/orch` on OpenCode (the command wrappers `bin/opencode-commands.sh` generates; without them, "use the orch skill"), and `/junkd:orch-init` and `/junkd:orch` on Antigravity CLI (`agy`).
- The spec's `security` block is proposed by the same scan on every host. Declared, the sibling `orch` skill ends each run with one `security-auditor` run (its `roles/security-auditor.md`, an agent type on Claude Code and Antigravity CLI (`agy`), inlined into a sub-agent elsewhere) gated by its `bin/security-gate`, so no extra skill is needed on any host. When it leaves `capabilities.security` out, state in the closing summary that the end-of-run security gate is off and how to turn it on by adding `security: { severity: high }` (or `medium` / `low`) under `capabilities:` in `.orch/config.md` (matching §3 of `./commands/init.md`).
- When you tell the user how to start (the spec's `/junkd:orch <free text>` and `/junkd:orch batch`), name the orch command of the host you run on: `/junkd:orch` on Claude Code, `$orch` on Codex, `/skill:orch` on Kimi Code, `/orch` on OpenCode, `/junkd:orch` on Antigravity CLI (`agy`).

Run the spec's "Binding rules → checks" step after the config is written: scan every CLAUDE.md/AGENTS.md for binding rules, show the table (row / covered by test / prose), write only the rows the user confirms, and offer the sibling `orch` skill's `./templates/TEST-POLICY.md` as `.orch/TEST-POLICY.md` only when that file is absent.

Run the spec's "Worktree links" step after that: detect the heavy, git-ignored install dirs, show the list, and after approval write the `AGENTS.md` "Worktrees" section and `worktree_links:` in `.orch/config.md`. Add them to `.claude/settings.json` `worktree.symlinkDirectories` only after an explicit yes, and only on Claude Code (skip `.claude/settings.json` on Antigravity CLI and other hosts because `./bin/orch-worktree` links `worktree_links:` directly).

Some plugin installers strip symlinks, so if `./bin` or `./commands` is missing from this skill directory, use the same files from the sibling `orch` skill's `bin/` and `commands/` directories.

Scan the repository before asking questions. Detect the default branch, package manager, applications, dev commands, ports, health routes, and test commands. Ask only for the real backend choice and confirmation of detected commands and ports.

Never overwrite an existing `.orch/config.md` without showing the diff and receiving confirmation. If only legacy `.claude/orch.config.md` exists, offer to migrate it while preserving its content. Create the configured task directory, then confirm `./bin/orch-state list` succeeds.
