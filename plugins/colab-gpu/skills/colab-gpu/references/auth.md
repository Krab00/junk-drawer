# Authentication & Secrets (`colab-gpu`)

## 1. Install `google-colab-cli` (isolated venv)

```bash
bash ./scripts/install.sh
colab-gpu doctor
```

`install.sh` creates an isolated venv under `~/.local/share/colab-gpu/venv` (using `uv` if present, otherwise `python3 -m venv`), installs `google-colab-cli`, and links `colab`, `colab-gpu`, and `colab-gpu-web` into `~/.local/bin`.

## 2. Google Colab Login

- **Default (OAuth2):** run `colab-gpu login` (calls `colab sessions` and opens the Google sign-in flow once).
- **Verify Compute Unit balance:** `colab-gpu usage`.
- **Sign out / switch account:** `colab-gpu logout`.

## 3. Optional Hugging Face Token & Drive Cache

- Needed only for gated models (e.g., Llama, Gemma). Qwen4-35B-A3B is Apache-2.0 and does not require a gated token, though a token avoids HF download rate limits.
- Set via env (`export HF_TOKEN=hf_...`) or store privately (`chmod 600` in `~/.config/colab-gpu/config.json`):
  ```bash
  colab-gpu login --no-browser --hf-token hf_...
  ```
- Enable Google Drive model cache (avoids re-downloading smaller weights on restart):
  ```bash
  colab-gpu config set drive_cache=true
  ```
  Note: large checkpoints (`>= 40 GiB` or `default_drive_cache: false`, including `qwen4-fp8` ~56 GiB and `qwen4-bf16` ~114 GiB) automatically skip global `drive_cache=true` to avoid Drive FUSE slowdowns and Drive quota overflow; pass `--drive-cache` explicitly to override.

## 4. API Key Flexibility (`fixed` vs `ephemeral`)

- **`fixed` (default):** generates a random `sk-colab-...` key once and reuses it across restarts so external plugins do not need reconfiguration. Rotate anytime with `colab-gpu config rotate-key`.
- **`ephemeral`:** generates a fresh random key on every `colab-gpu up`:
  ```bash
  colab-gpu config set api_key_mode=ephemeral
  ```
- Secrets (`api_key`, `hf_token`) are **never** written to `history.jsonl` or `presets.json`; config and state files are created with `chmod 600`.
