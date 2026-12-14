# colab-gpu

Multi-host `junk-drawer` plugin (Claude Code, Antigravity CLI, Codex, Kimi Code, OpenCode) that wraps Google's official [`google-colab-cli`](https://github.com/googlecolab/google-colab-cli) to provision Colab GPUs (`G4` 96 GB, `H100`, `A100`, `L4`, `T4`), serve OpenAI-compatible models over a private local SSH tunnel (`127.0.0.1`), replay past runs from history/presets, and automatically sync `url`, `model`, and `api_key` into `mutualist` or any external plugin.

## Quick Start

```bash
# 1. Install google-colab-cli into an isolated venv + link colab-gpu into ~/.local/bin
bash plugins/colab-gpu/scripts/install.sh

# 2. Authenticate with Google Colab (OAuth2) and optionally save HF_TOKEN / mutualist path
colab-gpu login

# 3. Deploy Qwen4-35B-A3B FP8 on G4 (96 GB VRAM)
colab-gpu up --recipe qwen4-fp8 --gpu G4

# 4. Get url, model, api_key (or eval env vars)
colab-gpu info --json
eval "$(colab-gpu info --env)"

# 5. Replay last deployment or save as a named preset
colab-gpu preset save qwen4 last
colab-gpu replay last

# 6. Stop runtime and tunnel (stops Compute Unit burn)
colab-gpu down
```

## Interactive Interfaces

- **Claude Code:** `/colab-gpu` (or the `⚡ colab-gpu` prompt badge) opens the native 4-tab TSX pane (*Deploy*, *Active*, *History & Presets*, *Auth & CU*).
- **Antigravity CLI (`agy`) / Codex / Kimi / OpenCode:** `/colab-gpu:colab-gpu` opens an interactive menu or `colab-gpu web` launches an offline `127.0.0.1` 4-tab web panel (with automatic `ssh -L` instructions on headless/SSH hosts).
- **Terminal:** `colab-gpu ui` opens an interactive menu directly in your shell.

## Priority Recipes

- `qwen4-fp8` (default): `Qwen/Qwen4-35B-A3B-FP8` (~40 GB VRAM / ~56 GiB download, with ~20 GB host RAM for CPU-offloaded PLE embeddings) on `G4` / `H100` / `A100` via `vLLM` nightly (`0.35.0rc1.dev+` ahead of stable `0.36.0`, verified by `qwen4` tool-call parser presence) with `--tool-call-parser qwen4 --reasoning-parser qwen4` (plus `--kv-cache-dtype nvfp4` on G4/H100). Defaults to `drive_cache=false` even when global `drive_cache=true` to avoid Drive FUSE slowdown and quota overflow.
- `qwen4-bf16`: Full BF16 `Qwen/Qwen4-35B-A3B` (~73 GB VRAM / ~114 GiB download, ~41 GB host RAM) on `G4` / `H100` / `A100-80GB` via `vLLM` nightly (`0.35.0rc1.dev+`, parser-verified). Defaults to `drive_cache=false`.
- `qwen4-gguf`: GGUF fallback via `llama-server` with host-RAM PLE offload (`--high-mem`) for `L4` / `T4`.
- `vllm`, `sglang`, `llamacpp`, `custom`: generic recipes for any Hugging Face model or HTTP server.
