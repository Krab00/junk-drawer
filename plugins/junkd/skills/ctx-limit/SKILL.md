---
name: ctx-limit
description: Configure, disable, or inspect a context-window threshold enforced by a lifecycle hook. Use when the user asks for a context limit, token guard, warning near compaction, context threshold status, or a command to run when usage crosses a limit.
argument-hint: "[<tokens e.g. 300k> | on | off | status | action <block|warn|cmd> | cmd <shell>]"
---

# Context limit

Argument: "$ARGUMENTS"

Run the bundled controller with the argument (on hosts that do not fill `$ARGUMENTS` above, the text the user gave with the skill; none means `status`) and return its output verbatim:

- Codex, Kimi Code, OpenCode or any other host that is not Claude Code: run `./bin/ctx-limit <arguments>` from this skill directory (the plugin root has no `bin/` on Codex and Kimi Code: use this skill's own `./bin`). The helper detects the host; if it exits 2 saying it cannot tell, run it again with `JUNK_DRAWER_RUNTIME` set to yours: `codex`, `kimi`, `opencode` or `agy`.
- Antigravity CLI (`/junkd:ctx-limit`): run `./bin/ctx-limit <arguments>` from this skill directory (`JUNK_DRAWER_RUNTIME=agy` if needed). Default threshold on Antigravity CLI is `300000` (300k tokens for the 1M window), kept in step with `${ANTIGRAVITY_APP_DATA_DIR:-$HOME/.gemini/antigravity-cli}/junk-drawer/settings.json` (`ctx_enabled`, `ctx_threshold`, `ctx_action`, `ctx_cmd`).
- Claude Code: the junkd hooks module answers `/junkd:ctx-limit` before this text is reached (it keeps the `ctx_*` settings and the files in step). If you read this, run `${CLAUDE_PLUGIN_ROOT}/bin/ctx-limit <arguments>`.

Supported forms are `status`, `on`, `off`, `<tokens>` with optional `k` or `m`, `action <block|warn|cmd>`, and `cmd <shell command>`.

The state is three files in the host's junkd folder, read fresh each turn by the bundled `UserPromptSubmit` / `PreInvocation` hook (`./bin/ctx-limit-hook`), so a change is live:

- Claude Code: `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/junkd/ctx-limit-{threshold,action,cmd}`.
- Antigravity CLI: `${ANTIGRAVITY_APP_DATA_DIR:-$HOME/.gemini/antigravity-cli}/junk-drawer/junkd/ctx-limit-{threshold,action,cmd}` and `settings.json`, enforced by the `PreInvocation` hook (`./bin/ctx-limit-hook`).
- Codex: `${CODEX_HOME:-$HOME/.codex}/junk-drawer/junkd/ctx-limit-*`. Codex runs a plugin hook only after you trust it: a session start asks you to review the plugin's hooks.
- Kimi Code: `${KIMI_CODE_HOME:-$HOME/.kimi-code}/junk-drawer/junkd/ctx-limit-*`. The hook is the one the plugin manifest declares in its `hooks`.
- OpenCode: `${XDG_DATA_HOME:-$HOME/.local/share}/opencode/junk-drawer/junkd/ctx-limit-*`. OpenCode has no hook for it: the limit is recorded and not enforced; say so when you report the output.

The hook reads context usage from the session transcript: `token_count` events on Codex, `step.end` usage records on Kimi Code (resolved from the hook's `session_id`), `PLANNER_RESPONSE` usage (`input_tokens + cache_read_tokens`) from `.transcriptPath` (or `brain/<conversationId>/.system_generated/logs/transcript.jsonl`) on Antigravity CLI, and `transcript_path` usage blocks on Claude Code. Transcript layouts are not stable APIs, so failure to find a supported usage record fails open. Recommend the host's native context indicator as the stable visual reference.

On Antigravity CLI, `ctx-limit-hook` runs on `PreInvocation` before each user prompt. Auto Handoff handles mid-turn tool gating via `PreToolUse` when armed.

On Antigravity CLI, `warn` returns `PreInvocation` `injectSteps` with a `systemMessage`, `cmd` runs `ctx_cmd` and injects a `systemMessage`, and `block` returns `terminationBehavior: "terminate"` paired with an `injectSteps` `errorMessage`; on Codex, `block` returns structured hook JSON; on Kimi Code and Claude Code the hook blocks with exit code 2 and a stderr reason. On Codex, use `$junkd:ctx-limit off` to disable the guard or `$junkd:handoff` to save a handoff. Bare skill references and Codex picker links for ctx-limit, handoff, handon, and ahandoff also pass. On other hosts the guard allows its own disable or handoff commands: `/junkd:ctx-limit`, `/junkd:handoff`, `/junkd:handon`, `/junkd:ahandoff`, `/clear`, `/compact`, `$ctx-limit`, `$handoff`, `/skill:ctx-limit`, `/skill:handoff`, `/skill:handon`, and bare `/ctx-limit`, `/handoff`, `/handon` (plus `/ahandoff` on Antigravity CLI) always pass.
