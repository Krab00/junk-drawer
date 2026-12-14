# Connecting `mutualist` and Other Plugins

Every deployment exposes three fields needed by OpenAI-compatible clients and `mutualist`:
- **`url` / `base_url`:** `http://127.0.0.1:<port>/v1` (tunneled privately over `colab ssh --proxy-mode`)
- **`model`:** served model id (e.g. `Qwen/Qwen4-35B-A3B-FP8`)
- **`api_key`:** bearer token (`sk-colab-...`)

## Automatic `mutualist` Integration (Zero-Restart Hot Reload)

`mutualist` reads its `endpoints_file` on `session.start` **and on every tool call**.

### Option 1: Point `mutualist.endpoints_file` directly at `colab-gpu`'s managed file
Set `mutualist.endpoints_file` in `/config` to:
```text
/home/<user>/.local/state/colab-gpu/mutualist-endpoints.json
```
(Print the exact absolute path via `colab-gpu mutualist path`.)

### Option 2: Merge into an existing `mutualist` `endpoints.json` (keeps OpenRouter/opencode/pi fallbacks)
```bash
colab-gpu config set mutualist_endpoints_file=/path/to/your/endpoints.json
```
- On `colab-gpu up`: prepends `{ "name": "colab-<session>", "runner": "builtin", "base_url": "...", "model": "...", "api_key": "..." }` while preserving all non-`colab-*` endpoints behind it for automatic failover.
- On `colab-gpu down`: removes only the stopped `colab-*` entry cleanly.

## Connecting Any Other Plugin or Script

- **JSON:** `colab-gpu info --json` (or read `~/.local/state/colab-gpu/active.json`, `chmod 600`)
- **Shell env:** `eval "$(colab-gpu info --env)"` (`OPENAI_BASE_URL`, `OPENAI_MODEL`, `OPENAI_API_KEY`)
- **Snippet for `mutualist`:** `colab-gpu info --mutualist`
