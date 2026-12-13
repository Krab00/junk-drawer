# GPU Selection & Qwen4 Sizing Guide

Google AI Ultra includes **2,000 Colab Compute Units / month** (Google AI Pro: 200 CU/mo). Check live balance anytime with `colab-gpu usage`.

| GPU | VRAM | Approx. CU/h | Hours per 2,000 CU | Recommended Use |
| :--- | :--- | :--- | :--- | :--- |
| **G4** (RTX PRO 6000 Blackwell) | **96 GB** | ~6.5 – 10 | ~200 – 300 h | **Best for Qwen4-35B-A3B FP8 (~40 GB VRAM / ~56 GiB download) & BF16 (~73 GB VRAM / ~114 GiB download)** — huge KV cache at lowest large-GPU CU rate |
| **H100** | 80 GB | ~18 – 20+ | ~100 – 110 h | Peak throughput FP8/BF16 when G4 is busy |
| **A100** | 40 / 80 GB | ~10 – 15 | ~130 – 200 h | General 32B–70B models, fine-tuning |
| **L4** | 22.5 GB | ~3 – 5 | ~400 – 650 h | 7B–14B models, **Qwen4 GGUF fallback** with `--high-mem` (PLE in RAM) |
| **T4** | 15 GB | ~1.5 – 2 | ~1,000 – 1,300 h | Small models, embeddings, Whisper, smoke tests |

## Qwen4-35B-A3B Recipes

- **`qwen4-fp8` (default):** `Qwen/Qwen4-35B-A3B-FP8` (~40 GB GPU VRAM + ~20 GB host RAM for CPU-offloaded PLE embeddings; ~56 GiB HF checkpoint download) via `vLLM` nightly (`0.35.0rc1.dev+` ahead of stable `0.36.0`, verified by `qwen4` tool-call parser presence) with `--trust-remote-code --enable-prefix-caching --enable-auto-tool-choice --tool-call-parser qwen4 --reasoning-parser qwen4` (plus `--kv-cache-dtype nvfp4` on G4/H100). Fits on `G4` with ~55 GB free for KV cache. Skips global `drive_cache=true` by default to avoid Drive FUSE slowdown and quota overflow.
- **`qwen4-bf16`:** Full BF16 `Qwen/Qwen4-35B-A3B` (~73 GB GPU VRAM + ~41 GB host RAM; ~114 GiB HF checkpoint download) on `G4`, `A100-80GB`, or `H100` via `vLLM` nightly (`0.35.0rc1.dev+`, parser-verified). Skips global `drive_cache=true` by default.
- **`qwen4-gguf`:** `llama-server` with GGUF (`unsloth/Qwen4-35B-A3B-GGUF:Q4_K_M`) + `--high-mem` so the 20.5B PLE table maps in host RAM while active layers run on `L4` / `T4`.

> **Colab ToS reminder:** Intended for interactive personal dev, prototyping, and on-demand agent runs (`up` → work → `down`), not 24/7 commercial public API hosting. Always run `colab-gpu down` when done.
