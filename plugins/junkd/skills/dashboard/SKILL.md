---
name: dashboard
description: Open the orch dashboard, a local HTML page with the task board, the agents' timeline and recent events, fed by a status.js written beside it; `close` stops the writes. Use when the user runs /junkd:dashboard or /junkd:orch dashboard, or asks to see the orch run in a browser.
argument-hint: "[open | close]"
---

# dashboard

Arguments: "$ARGUMENTS"

Nothing (or `open`) opens the dashboard; `close` stops writing its data. On a host that leaves the placeholder above unfilled, the argument is the rest of the user's request.

In Claude Code the junkd hooks module answers this command before this text is reached: it writes `status.js`, copies the page beside it, opens it and keeps the file current while the dashboard is open. If you read this, the module did not answer:

- Codex: resolve the absolute installed helper path `./bin/orch-status` relative to this SKILL.md, then run it with `JUNK_DRAWER_RUNTIME=codex` and `--open` in the user’s repository as the working directory. If `./bin` is missing, resolve the sibling `orch` skill’s `./bin/orch-status` instead. Select the current thread via `CODEX_THREAD_ID` or override with `ORCH_SESSION`. Re-run the same absolute helper with the same session and without `--open` to refresh its separate snapshot. Agents show Codex spawn edge status (open or closed) and Git metadata for the recorded launch cwd. Native Codex `spawn_agent` has no cwd argument, so the recorded cwd may differ from the logical worker checkout specified in its task. A closed child recorded at a removed orch-owned `.worktrees/<id>` checkout remains visible with missing worktree state and an unknown branch. The watchdog reads this same metadata via the absolute helper path `./bin/orch-watch` resolved the same way, with `JUNK_DRAWER_RUNTIME=codex` and `--once`, or polls it without `--once`. A missing session or unavailable database yields an empty agent list. Snapshots do not run a background writer.
- Kimi Code, OpenCode or any other host that is not Claude Code: run `./bin/orch-status --open` from this skill directory, with the user's repository as the working directory, and tell the user the path it prints. The file is a snapshot: run it again to refresh what the page shows. For `close`, there is nothing to stop on these hosts; say so in one line. If `./bin` is missing (some installers strip symlinks), use the sibling `orch` skill's `./bin/orch-status`.
- Antigravity CLI (`agy`, `/junkd:dashboard`): run `./bin/orch-status --open` from this skill directory with the user's repository as the working directory, and tell the user the path it prints (`${ANTIGRAVITY_APP_DATA_DIR:-~/.gemini/antigravity-cli}/junk-drawer/orch/dashboard/<hash>/index.html`, fed by `status.js` beside it and subagent records from `${ANTIGRAVITY_APP_DATA_DIR:-~/.gemini/antigravity-cli}/junk-drawer/orch/_agents/`; over SSH or headless Linux it skips launching a browser and prints the path). Re-run `./bin/orch-status` to refresh the snapshot; for `close`, say in one line that snapshots do not run a background writer.
- Claude Code: the hooks module is not loaded (a mod needs function hooks). Run `${CLAUDE_PLUGIN_ROOT}/bin/orch-status --open` for a one-off snapshot, tell the user the path it prints, and tell them in one line to run `/reload-plugins` after enabling `junkd@junk-drawer` for the live dashboard.
