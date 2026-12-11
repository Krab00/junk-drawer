---
name: colab-gpu
description: Interactive list-driven Google Colab GPU deployer (G4 96GB, H100, A100, L4, T4) for Qwen4 and OpenAI-compatible models across Claude Code, Antigravity CLI, Codex, Kimi Code, and OpenCode, with history/presets and automatic mutualist sync.
argument-hint: "[deploy | active | history | auth | web]"
---

# colab-gpu

Arguments: "$ARGUMENTS"

**Core rule: always drive this skill through selectable lists — never ask the user to type or memorize CLI commands.** The user picks from interactive lists (using `ask_question` where available, or a numbered list on hosts without `ask_question`), and you run the underlying helper (`./bin/colab-gpu`) for them.

Helper paths (all bundled inside this skill directory):
- CLI engine: `./bin/colab-gpu`
- Offline web panel: `./bin/colab-gpu-web`
- Installer: `./scripts/install.sh`
- Built-in recipes: `./recipes/*.json` (`qwen4-fp8`, `qwen4-bf16`, `qwen4-gguf`, `vllm`, `sglang`, `llamacpp`, `custom`)

## Per-host entry point

- **Claude Code:** `/colab-gpu` (or the `⚡ colab-gpu` prompt badge) opens the native 4-tab vertical-list TSX panel automatically (*1:deploy*, *2:active*, *3:history*, *4:auth*) where install, login, recipe/GPU picking, replay, presets, key reveal, and stop all happen by picking rows (`j`/`k` + click/Enter). Only run the list flow below if the hooks module is not active or the user passed an explicit subcommand.
- **Antigravity CLI (`agy`), Codex, Kimi Code, OpenCode:** follow the **Interactive List Flow** below immediately.

## Interactive List Flow (default when invoked with no arguments or a request)

1. **Silent preflight:** run `./bin/colab-gpu doctor --json` and `./bin/colab-gpu status --local --json` first so the list reflects live state.
2. **Present the main action list** (`ask_question` on `agy` / Claude Code / Codex; numbered list on Kimi Code / OpenCode):
   - If `google-colab-cli` check is `FAIL`, put **`(Recommended) Install google-colab-cli (isolated venv)`** first.
   - Else if `colab-auth` check is `WARN`, put **`(Recommended) Login to Google Colab (OAuth2)`** first.
   - Otherwise put **`(Recommended) Deploy a model (pick Model -> GPU)`** first.
   - Always include:
     - `Deploy a model (pick Model -> GPU)`
     - `Active deployments — view url / model / api_key or stop` *(show active count)*
     - `Replay from history or run a saved preset`
     - `Check Colab Compute Units balance`
     - `Setup & Auth (install CLI, login, HF token, API key mode, mutualist sync)`
     - `Open 4-tab offline Web Panel (127.0.0.1)`
3. **Branch on the user's pick (stay list-driven at every step):**
   - **Install:** run `./bin/colab-gpu install --json`, report result, then offer the next list step (`Login` / `Deploy`).
   - **Login:** run `./bin/colab-gpu login` (triggers Google OAuth2 browser sign-in once), then confirm CU balance with `./bin/colab-gpu usage`.
   - **Deploy (2-step list picker — never ask the user for flags):**
     1. Read `./bin/colab-gpu recipes --json` and present a **Model / Recipe list** with `qwen4-fp8` (`Qwen/Qwen4-35B-A3B-FP8 · vLLM · ~40 GB`) first as `(Recommended)`, followed by `qwen4-bf16`, `qwen4-gguf`, `vllm`, `sglang`, `llamacpp`, `custom`.
     2. Present the **GPU list** from `recipes --json` (`G4 · 96 GB · ~6.5-10 CU/h` first as `(Recommended)` for Qwen4, then `H100`, `A100`, `L4`, `T4`).
     3. Run `./bin/colab-gpu up --recipe <picked_recipe> --gpu <picked_gpu> --json`, then show **`url`**, **`model`**, **`api_key`**, and the synced **`mutualist_endpoints_file`** path.
   - **Replay / Presets:** read `./bin/colab-gpu preset ls --json` and `./bin/colab-gpu history -n 10 --json`, present every saved preset and recent history entry as a selectable list, and run `./bin/colab-gpu preset run <name>` or `./bin/colab-gpu replay <id>` on the picked row. Also offer `Save a history row as a preset`.
   - **Active / Stop:** list each active deployment (`session [GPU] · model · url`) plus `Stop all active deployments`. Picking a deployment offers a short action list: `Show url / model / api_key`, `Sync mutualist`, `Tail logs`, `Stop this deployment`.
   - **Setup & Auth:** present a selectable list of toggles/actions: `Install/update CLI`, `Google OAuth2 Login`, `Toggle API key mode (fixed / ephemeral)`, `Rotate fixed API key`, `Toggle Google Drive HF cache`, `Set HF_TOKEN`, `Set mutualist endpoints_file`, `Logout`.
   - **Web Panel (`web`):** start `./bin/colab-gpu-web --tab <deploy|active|history|auth>` in background (`IsDaemon: true`). On SSH/headless Linux it prints `ssh -L <port>:127.0.0.1:<port> <user>@<host>` and `http://127.0.0.1:<port>/#<tab>` — relay both verbatim.

## References (read only when needed)

- Authentication, `HF_TOKEN`, Drive cache, `fixed` vs `ephemeral` key modes: [references/auth.md](./references/auth.md)
- GPU VRAM & CU/h sizing + Qwen4 details: [references/gpus.md](./references/gpus.md)
- Connecting `mutualist` (`endpoints_file` hot-reload) and other OpenAI-compatible plugins: [references/mutualist.md](./references/mutualist.md)
