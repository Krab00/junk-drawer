# colab-gpu

Multi-host `junk-drawer` plugin (Claude Code, Antigravity CLI, Codex, Kimi Code, OpenCode) that wraps Google's official [`google-colab-cli`](https://github.com/googlecolab/google-colab-cli) to provision Colab GPUs (`G4` 96 GB, `H100`, `A100`, `L4`, `T4`), serve OpenAI-compatible models over a private local SSH tunnel (`127.0.0.1`), enforce on-demand CU/time budget guardrails, replay past runs from history/presets, and optionally sync `url`, `model`, and `api_key` into `relay` (completely optional and non-blocking) or any external OpenAI-compatible client.

## Quick Start

```bash
# 1. Install google-colab-cli into an isolated venv + link colab-gpu into ~/.local/bin
bash plugins/colab-gpu/scripts/install.sh

# 2. Authenticate with Google Colab (OAuth2) and optionally save HF_TOKEN / relay config path
colab-gpu login

# 3. Deploy Qwen4-35B-A3B FP8 on G4 (96 GB VRAM; defaults to 120 min / 20 CU auto-stop)
colab-gpu up --recipe qwen4-fp8 --gpu G4

# 4. Get url, model, api_key (or eval env vars / inspect relay entry)
colab-gpu info --json
eval "$(colab-gpu info --env)"
colab-gpu info --relay

# 5. Inspect or manually sync optional relay integration
colab-gpu relay status
colab-gpu relay sync

# 6. Replay last deployment or save as a named preset
colab-gpu preset save qwen4 last
colab-gpu replay last

# 7. Stop runtime and tunnel (stops Compute Unit burn and removes relay entry)
colab-gpu down

# Optional zero-risk fallback if CLI GPU allocation hits 30s 503s:
# Connect a GPU once at https://colab.research.google.com/, then attach without /tun/m/assign:
colab-gpu attach
```

## 503 Recovery, `attach`, & Anti-Abuse `--wait-gpu` Defaults

- **Recommended zero-risk `attach` workflow (`colab-gpu attach [endpoint]`):** when Colab CLI `new` hits 30s `503`s (`G4`/`H100`/`A100`), connect a GPU runtime once in [`https://colab.research.google.com/`](https://colab.research.google.com/) and run `colab-gpu attach` (auto-selects the sole unmanaged `[?]` GPU session, or pass `<endpoint>`). `attach` makes zero `/tun/m/assign` calls and preserves the browser VM on pre-ready errors.
- **Anti-abuse-safe `--wait-gpu` & post-503 recovery:** defaults to `wait_interval_s=180` (with progressive backoff up to `3×` / `600s` and `±20%` jitter), `wait_max_min=30`, and `wait_max_attempts=24` (`0` = unlimited). Detects and hard-stops immediately without retrying on `outcome: 5` / `DENYLISTED` / `suspected abusive activity` / `account has been blocked` / `usage limits` / HTTP `429` (and `412` active-assignment limits). After a `503` or timeout, `up` automatically checks for late-booted `[?]` server sessions and recovers them instead of re-assigning.

## On-Demand Budget Guardrails & Optional `relay` Sync

- **Strictly on-demand budget guardrails (no permanent system daemon):** deployments default to `max_runtime_min=120` and `max_cu=20` (`--max-runtime-min <N>` / `--max-cu <N>` on `up`/`wait`, `0` = unlimited). When either limit is active, `colab-gpu` spawns a lightweight per-session `_guard` watchdog that exits as soon as the session stops, plus a remote safety timer on the VM. Hitting either limit logs the reason, triggers `notify_webhook` (if configured), stops the Colab VM (`colab stop`), kills the tunnel, and cleans up the `colab-<session>` entry in `relay`. Active status shows elapsed/remaining runtime and estimated/remaining CU.
- **Loose, optional `relay` integration:** `colab-gpu` and `relay` are completely independent. If `relay` is configured (`~/.junk-drawer/relay/config.json`, `RELAY_CONFIG`/`RELAY_HOME`/`JUNK_DRAWER_HOME`, or `relay_config_file`) and `relay_sync=true`, `colab-gpu up` registers `colab-<session>` (via `relayctl models add --api-key-stdin` or atomic `0600` JSON update preserving foreign models) and `down` / `down --remote` / auto-stop removes it. If `relay` is not configured or `relay_sync=false`, `colab-gpu` skips sync with a non-blocking warning without creating any `relay` config file. Config keys: `max_runtime_min`, `max_cu`, `relay_sync`, `relay_config_file`, `relay_bin`.

## Interactive Interfaces

- **Claude Code:** `/colab-gpu` (or the `⚡ colab-gpu` prompt badge) opens the native 4-tab TSX pane (*Deploy*, *Active*, *History & Presets*, *Auth & CU*).
- **Antigravity CLI (`agy`) / Codex / Kimi / OpenCode:** `/colab-gpu:colab-gpu` opens an interactive menu or `colab-gpu web` launches an offline `127.0.0.1` 4-tab web panel (with automatic `ssh -L` instructions on headless/SSH hosts).
- **Terminal:** `colab-gpu ui` opens an interactive menu directly in your shell.

## Priority Recipes

- `qwen4-fp8` (default): `Qwen/Qwen4-35B-A3B-FP8` (~40 GB VRAM / ~56 GiB download, with ~20 GB host RAM for CPU-offloaded PLE embeddings) on `G4` / `H100` / `A100` via `vLLM` nightly (`0.35.0rc1.dev+` ahead of stable `0.36.0`, verified by `qwen4` tool-call parser presence) with `--tool-call-parser qwen4 --reasoning-parser qwen4` (plus `--kv-cache-dtype nvfp4` on G4/H100). Defaults to `drive_cache=false` even when global `drive_cache=true` to avoid Drive FUSE slowdown and quota overflow.
- `qwen4-bf16`: Full BF16 `Qwen/Qwen4-35B-A3B` (~73 GB VRAM / ~114 GiB download, ~41 GB host RAM) on `G4` / `H100` / `A100-80GB` via `vLLM` nightly (`0.35.0rc1.dev+`, parser-verified). Defaults to `drive_cache=false`.
- `qwen4-gguf`: GGUF fallback via `llama-server` with host-RAM PLE offload (`--high-mem`) for `L4` / `T4`.
- `vllm`, `sglang`, `llamacpp`, `custom`: generic recipes for any Hugging Face model or HTTP server.
