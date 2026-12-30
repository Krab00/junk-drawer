---
name: colab-gpu
description: Interactive list-driven Google Colab GPU deployer (G4 96GB, H100, A100, L4, T4) for Qwen4 and OpenAI-compatible models across Claude Code, Antigravity CLI, Codex, Kimi Code, and OpenCode, with on-demand CU/time budget guardrails, history/presets, and optional non-blocking relay sync.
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

- **Claude Code:** `/colab-gpu` (or the `⚡ colab-gpu` prompt badge) opens the native 4-tab vertical-list TSX panel automatically (*1:deploy*, *2:active*, *3:history*, *4:auth*) where install, login, recipe/GPU picking, budget guardrails, replay, presets, key reveal, and stop all happen by picking rows (`j`/`k` + click/Enter). Only run the list flow below if the hooks module is not active or the user passed an explicit subcommand.
- **Antigravity CLI (`agy`), Codex, Kimi Code, OpenCode:** follow the **Interactive List Flow** below immediately.

## Interactive List Flow (default when invoked with no arguments or a request)

1. **Silent preflight:** run `./bin/colab-gpu doctor --json`, `./bin/colab-gpu status --local --json`, and `./bin/colab-gpu server-status --json --max-age 15` (or `./bin/colab-gpu sessions --json`) first so the list reflects both local deployments (including runtime/CU budget remaining) and live Google Colab server state (CU balance, burn rate, and unmanaged/orphan VMs).
2. **Present the main action list** (`ask_question` on `agy` / Claude Code / Codex; numbered list on Kimi Code / OpenCode):
   - If `server-status` reports `billing_warning: true`, surface the warning prominently and offer to inspect/stop unmanaged server VMs under **Active deployments**.
   - If `google-colab-cli` check is `FAIL`, put **`(Recommended) Install google-colab-cli (isolated venv)`** first.
   - Else if `colab-auth` check is `WARN`, put **`(Recommended) Login to Google Colab (OAuth2)`** first.
   - Otherwise put **`(Recommended) Deploy a model (pick Model -> GPU)`** first.
   - Always include:
     - `Deploy a model (pick Model -> GPU)`
     - `Active deployments & Colab server assignments — view url / model / api_key, budget remaining, or stop` *(show managed + server counts)*
     - `Replay from history or run a saved preset`
     - `Check Colab server status (CU balance, burn rate & server sessions)`
     - `Setup & Auth (install CLI, login, HF token, API key mode, budget guardrails, optional relay sync)`
     - `Open 4-tab offline Web Panel (127.0.0.1)`
3. **Branch on the user's pick (stay list-driven at every step):**
   - **Install:** run `./bin/colab-gpu install --json`, report result, then offer the next list step (`Login` / `Deploy`).
   - **Login:** run `./bin/colab-gpu login` (triggers Google OAuth2 browser sign-in once), then confirm CU balance with `./bin/colab-gpu server-status --json`.
   - **Check server status:** run `./bin/colab-gpu server-status --json` (or `./bin/colab-gpu sessions --json` for server assignments only), reporting CU balance, burn rate, and any `[MANAGED]` / `[UNMANAGED]` / `[? ORPHAN]` server VMs.
   - **Deploy (2-step list picker — never ask the user for flags):**
     1. Read `./bin/colab-gpu recipes --json` and present a **Model / Recipe list** with `qwen4-fp8` (`Qwen/Qwen4-35B-A3B-FP8 · vLLM nightly · ~40 GB VRAM / ~56 GiB download`) first as `(Recommended)`, followed by `qwen4-bf16`, `qwen4-gguf`, `vllm`, `sglang`, `llamacpp`, `custom`.
     2. Present the **GPU list** from `recipes --json` (`G4 · 96 GB · ~6.5-10 CU/h` first as `(Recommended)` for Qwen4, then `H100`, `A100`, `L4`, `T4`). Optionally offer budget presets if requested (`max_runtime_min` default `120`, `max_cu` default `20`; `0` = unlimited via `--max-runtime-min` / `--max-cu`).
     3. Run `./bin/colab-gpu up --recipe <picked_recipe> --gpu <picked_gpu> --json`, then show **`url`**, **`model`**, **`api_key`**, active **auto-stop budget** (`max_runtime_min` / `max_cu`), and optional **`relay_sync`** status (`colab-<session>` alias and `config_path` if configured, or non-blocking warning if skipped).
     4. **If `G4` / `H100` / `A100` hit 30s `503`s (or `412` assignment limit):** **never tight-loop `up` / `/tun/m/assign`** (wait uses anti-abuse-safe `wait_interval_s=180`, `wait_max_attempts=24`, and hard-stops on `outcome: 5` / `DENYLISTED` / `usage limits` / `429`). Instead, offer the zero-risk browser `attach` flow: ask the user to connect a GPU once in `https://colab.research.google.com/`, then run `./bin/colab-gpu attach --recipe <picked_recipe> --json` (or `./bin/colab-gpu attach <endpoint>` if multiple unmanaged `[?]` sessions exist) — `attach` makes zero `/tun/m/assign` calls and preserves the browser VM on pre-ready errors.
   - **Replay / Presets:** read `./bin/colab-gpu preset ls --json` and `./bin/colab-gpu history -n 10 --json`, present every saved preset and recent history entry as a selectable list, and run `./bin/colab-gpu preset run <name>` or `./bin/colab-gpu replay <id>` on the picked row. Also offer `Save a history row as a preset`.
   - **Active / Stop:** list each helper-managed deployment (`session [GPU] · model · url` plus elapsed/remaining runtime and estimated/remaining CU) AND any unmanaged/orphan server assignments from `./bin/colab-gpu sessions --json`, plus `Stop all managed deployments` (`./bin/colab-gpu down --all --json` — safe default that never stops manual browser notebooks). Picking a managed deployment offers: `Show url / model / api_key & relay snippet` (`./bin/colab-gpu info <session> --relay`), `Relay status / sync` (`./bin/colab-gpu relay status` / `./bin/colab-gpu relay sync`), `Tail logs`, `Stop this deployment`. Picking an unmanaged/orphan `[?]` server assignment offers: **`Attach & serve model on this VM`** (`./bin/colab-gpu attach <endpoint> --recipe <picked_recipe> --json` — zero `/tun/m/assign` calls) or **`Stop on Colab`** (`./bin/colab-gpu down --remote <endpoint> --json`), or stop everything including remote assignments only when explicitly requested via `./bin/colab-gpu down --all --include-remote --json`.
   - **Setup & Auth:** present a selectable list of toggles/actions: `Install/update CLI`, `Google OAuth2 Login`, `Toggle API key mode (fixed / ephemeral)`, `Rotate fixed API key`, `Toggle Google Drive HF cache`, `Set HF_TOKEN`, `Set budget guardrails (max_runtime_min / max_cu)`, `Toggle optional relay sync / inspect relay status / set relay_config_file`, `Logout`.
   - **Web Panel (`web`):** start `./bin/colab-gpu-web --tab <deploy|active|history|auth>` in background (`IsDaemon: true`). On SSH/headless Linux it prints `ssh -L <port>:127.0.0.1:<port> <user>@<host>` and `http://127.0.0.1:<port>/#<tab>` — relay both verbatim.

## References (read only when needed)

- Authentication, `HF_TOKEN`, Drive cache, `fixed` vs `ephemeral` key modes: [references/auth.md](./references/auth.md)
- GPU VRAM & CU/h sizing + Qwen4 details: [references/gpus.md](./references/gpus.md)
- Optional `relay` integration (`relay status` / `relay sync`) and other OpenAI-compatible clients: [references/relay.md](./references/relay.md)
