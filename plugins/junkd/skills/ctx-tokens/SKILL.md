---
name: ctx-tokens
description: Check current context-window usage for this Codex, Kimi Code, Antigravity CLI, or Claude Code session. Use when the user asks how many tokens are used or left, how full the context is, or whether to compact, hand off, or start a fresh session.
---

# Check context usage

Remember the active project directory, then run the bundled command and pass that directory explicitly:

- Codex, Kimi Code, OpenCode or any other host that is not Claude Code: on Codex, run the absolute path to this skill's `bin/ctx-tokens -h` from the active project directory. When `CODEX_THREAD_ID` is set, the helper reads that thread. In a guarded Astra root, run the helper in the active directory for current-thread usage. Delegate other project queries and transcript overrides. In other Codex sessions, use `--cwd <dir>` to query a different project (paths within the active project keep the current thread), or `--transcript <file>` to read a specific transcript. On the other hosts, run `./bin/ctx-tokens --cwd <project-dir> -h` from this skill directory (the plugin root has no `bin/` on Codex and Kimi Code: use this skill's own `./bin`). The helper detects the host; if it reads the wrong host's transcript or finds none, run it again with the flag for yours (`--codex`, `--kimi`, or `--agy`), or with `JUNK_DRAWER_RUNTIME` set to `codex`, `kimi`, or `agy`. OpenCode keeps no transcript this helper reads: say so and point to OpenCode's own context indicator.
- Antigravity CLI (`/junkd:ctx-tokens`): run `./bin/ctx-tokens --cwd <project-dir> -h` (or `./bin/ctx-tokens --agy -h`) from this skill directory. Reads `${ANTIGRAVITY_APP_DATA_DIR:-$HOME/.gemini/antigravity-cli}/brain/${ANTIGRAVITY_CONVERSATION_ID}/.system_generated/logs/transcript.jsonl` (falling back to the newest matching transcript under `brain/*/.system_generated/logs/transcript.jsonl`), reporting `input_tokens + cache_read_tokens`. The window is the one Antigravity's status line reported for the conversation (recorded by the junkd status line under `<junkd data>/ctx-window/<conversation id>`); with none recorded (no junkd status line, or a headless worker), an assumed 1,000,000 tokens, marked `(assumed)`.
- Claude Code: run `${CLAUDE_PLUGIN_ROOT}/bin/ctx-tokens -h` (or `ctx-tokens -h`: the plugin's `bin/` is on the Bash tool's PATH).

The forms, on every host:

- `ctx-tokens -h` → human form (e.g. `ctx 61k (61951) | out 562`, with `remaining` and `window` where the window is known: Codex from the transcript, Claude Code from the live window the junkd hooks module records; on Antigravity CLI the window its status line recorded, else an assumed 1,000,000, marked `(assumed)`).
- `ctx-tokens` → current input-context tokens as a bare number (e.g. `61951`).
- `ctx-tokens --json` → structured JSON object (`context_tokens`, `input_tokens`, `output_tokens`, plus `context_window` and `remaining_tokens` when known).
- `ctx-tokens --cwd <dir>` → the session of that project directory; `--codex`, `--kimi`, `--claude`, `--agy` pick the host and override the detection.
- `ctx-tokens <file.jsonl>` (or `--transcript <file.jsonl>`) → a specific transcript (e.g. a hook's `transcript_path` / `transcriptPath`); its content tells the format unless a flag says.

`context` is the most recent turn's input side. Codex transcripts expose this in `token_count` events,
Kimi Code wire files in `step.end` usage records, Antigravity CLI transcripts in `PLANNER_RESPONSE` records (`input_tokens + cache_read_tokens`), and Claude Code transcripts in usage blocks. The
script supports all observed formats.

Codex, Kimi, and Antigravity CLI transcript formats are not stable APIs. If parsing fails, fail openly and direct the
user to the host's native context indicator rather than guessing.
