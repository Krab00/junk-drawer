# Optional `relay` Integration & Other OpenAI-Compatible Clients

`colab-gpu` and `relay` are **completely independent**: using `relay` does not require `colab-gpu`, and using `colab-gpu` does not require `relay`. When both are present, `colab-gpu` provides loose, non-blocking sync into `relay`'s `models` catalog.

Every deployment exposes three fields needed by `relay` and other OpenAI-compatible clients:
- **`url` / `base_url`:** `http://127.0.0.1:<port>/v1` (tunneled privately over `colab ssh --proxy-mode`)
- **`model`:** served model id (e.g. `Qwen/Qwen4-35B-A3B-FP8`)
- **`api_key`:** bearer token (`sk-colab-...`)

## Automatic Optional `relay` Sync

`colab-gpu` resolves the `relay` config file in order:
1. `relay_config_file` in `colab-gpu` config (`colab-gpu config set relay_config_file=/path/to/config.json`)
2. `RELAY_CONFIG` environment variable
3. `$RELAY_HOME/config.json`
4. `${JUNK_DRAWER_HOME:-~/.junk-drawer}/relay/config.json` (default: `~/.junk-drawer/relay/config.json`)

When `relay_sync=true` (default) and an existing regular `config.json` is present:
- **On `colab-gpu up`:** registers `colab-<session>` in `relay`'s `models` catalog (`wire_mode: "chat_bridge"`, `max_concurrent: 2`, `base_url`, `model`, `description`, `api_key`). Uses `relayctl models add --api-key-stdin` if `relayctl` is found (via `relay_bin`, `RELAY_BIN`, `PATH`, or standard plugin locations), or performs an atomic `0600` JSON update preserving all foreign (non-`colab-*`) models.
- **On `colab-gpu down`, `down --remote`, or auto-stop:** removes the stopped `colab-<session>` entry cleanly (`relayctl models rm` or atomic `0600` JSON update).

When `relay` is **not** installed/configured (no existing `config.json`) or `relay_sync=false`:
- `colab-gpu` emits a non-blocking warning (or stays quiet when `relay_sync=false`) and skips relay sync cleanly.
- It **never** creates `~/.junk-drawer/relay/config.json` on its own and **never** fails deploy or stop.

## `relay` CLI Commands & Config Keys

```bash
# Inspect relay integration status, resolved config path, relayctl binary, and synced aliases
colab-gpu relay status

# Print the models JSON snippet for active colab-gpu sessions
colab-gpu relay show

# Manually sync active sessions (optionally setting relay_config_file first)
colab-gpu relay sync [--config /path/to/relay/config.json]

# Print the relay model entry for an active session
colab-gpu info --relay

# Disable/enable sync or override paths
colab-gpu config set relay_sync=false
colab-gpu config set relay_config_file=/path/to/relay/config.json
colab-gpu config set relay_bin=/path/to/relayctl
```

## Connecting Any Other Client or Script

- **JSON:** `colab-gpu info --json` (or read `~/.local/state/colab-gpu/active.json`, `chmod 600`)
- **Shell env:** `eval "$(colab-gpu info --env)"` (`OPENAI_BASE_URL`, `OPENAI_MODEL`, `OPENAI_API_KEY`)
