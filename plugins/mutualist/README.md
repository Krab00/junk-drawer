# mutualist

A Claude Code mod that adds one model-callable tool, `mcp__mutualist__Agent`. The tool runs its own agent loop on a
non-Anthropic model through an OpenAI-format `chat/completions` endpoint: a local gateway or OpenRouter. Claude Code
agent files accept only Anthropic models; this plugin lets the main model hand a coding, e2e or review subtask to
another model and keep talking to it over several turns. The skill `mutualist` tells the main model when to call it.

## Warning: install it on purpose

- **Prompts and file content go to the configured endpoint.** Everything the mutualist agent reads (files, shell
  output) is sent to the endpoint that serves the conversation.
- **The agent can write files and run shell commands** in its working directory (the `cwd` input, else the session
  directory), with **no sandbox** and with network access (it may run `gh`, for example). Claude Code's permission
  rules apply to the `Agent` tool call, not to each command the agent runs inside it.

## Install

```text
/plugin marketplace add Krab00/junk-drawer
/plugin install mutualist@junk-drawer
```

## Config

Set when you enable the plugin (`/plugin`):

| Field | Type | Required | Meaning |
|-------|------|----------|---------|
| `base_url` | string | no | OpenAI-format API base of the endpoint named `default`; the tool POSTs to `<base_url>/chat/completions` |
| `api_key` | string, sensitive | no | Sent as `Authorization: Bearer <api_key>`; empty = no header. Kept in secure storage |
| `model` | string | no | Model id of the `default` endpoint; a call can override it with `model` |
| `endpoints_file` | file | no | Absolute path of a JSON file with more endpoints, in preference order |

The `default` endpoint exists when `base_url` and `model` are both set. At least one endpoint must be configured.

Local gateway (an OpenAI-compatible proxy on your machine, no key):

```text
base_url = http://localhost:4000/v1
api_key  =
model    = test-model
```

OpenRouter:

```text
base_url = https://openrouter.ai/api/v1
api_key  = <your OpenRouter key>
model    = vendor/model-name
```

## Several endpoints

`endpoints_file` names a JSON file. The endpoint list is the `default` endpoint first (when set), then the file's
endpoints in file order. Each entry needs `name`, `base_url` and `model`; `api_key` is optional. Names are unique
(`default` is taken by the config endpoint). The file is read at each call, so an edit needs no reload.

```json
{
  "endpoints": [
    { "name": "preferred", "base_url": "https://preferred.example.invalid/v1", "model": "vendor/model-a", "api_key": "<key>" },
    { "name": "fallback", "base_url": "https://fallback.example.invalid/v1", "model": "vendor/model-b" }
  ]
}
```

**The file holds tokens in plain text.** Keep it outside any repository and readable only by you (`chmod 600`).

- **Failover (new conversation):** a call without `mutualist_id` tries the endpoints in order, each with its own
  `base_url`, `api_key` and `model` (a `model` input replaces the model on every endpoint tried). An endpoint
  fails on an error after the retries (429/503/504/529), on any other non-2xx status, on a network error or timeout,
  or on a 2xx body that is not a chat completion; the next endpoint gets the same messages. The first endpoint that
  answers is recorded (by name) and serves the rest of the conversation. When every endpoint fails, the tool error
  lists each one with its failure, and no history is kept.
- **Pinning (later turns):** a call with `mutualist_id` uses only the recorded endpoint, its `base_url` and
  `api_key` looked up again by name. When it fails, the tool error names it; the conversation does not move, and a
  new conversation reaches the next endpoint. An endpoint name the config no longer has is a tool error.

## Tool

Input:

| Field | Required | Meaning |
|-------|----------|---------|
| `prompt` | yes | The task, or the answer to a `needs_input` question |
| `mutualist_id` | no | Continue this conversation |
| `model` | no | Model id for this call (default: the configured `model`; a continued conversation keeps its own) |
| `cwd` | no | Working directory for relative paths and the shell |

Result (JSON text):

```json
{ "status": "done", "mutualist_id": "<id>", "endpoint": "<name>", "result": "<final answer>" }
{ "status": "needs_input", "mutualist_id": "<id>", "endpoint": "<name>", "question": "<question for the caller>" }
{ "status": "incomplete", "mutualist_id": "<id>", "endpoint": "<name>", "result": "<why it stopped>" }
```

- `needs_input`: the agent called `ask_caller`. Call again with the id; the new `prompt` is the answer.
- `incomplete`: the request limit of one call was reached. Call again with the id to continue.
- `endpoint`: the name of the endpoint that serves the conversation.
- An error (bad input, unknown or malformed id, HTTP failure, a bad endpoints file) is a tool error (`deny`), never
  with an api key in it.

Agent tools: `read_file`, `write_file`, `edit_file` (exact single-match replace), `shell` (`bash -c`, default
timeout 120 s, at most 600 s) and `ask_caller`. Grep and glob go through `shell`. A failing agent tool goes back to
the model as its tool result and does not end the turn.

## History

One JSON file per conversation: `<plugin data folder>/conversations/<mutualist_id>.json` (the folder Claude Code
gives as `CLAUDE_PLUGIN_DATA`), holding the endpoint name (never a URL or key), the model, the cwd, the messages
and a pending `ask_caller` call. A
conversation survives a restart. Delete the files to forget conversations.

## Limits

- 50 model requests per tool call, then `incomplete`.
- HTTP 429, 503, 504 and 529 are retried up to 5 attempts, waiting `Retry-After` seconds when given, else an
  exponential backoff. Any other non-2xx status fails at once.
- 600 s timeout per request.
- A tool output over 30000 characters is cut, with a marker that says so.
- Before each request, when the JSON body exceeds 1 MB, the oldest tool results are replaced by a short marker.

## Scope of v1

- No streaming, no background run: the call blocks until the turn ends.
- Claude Code only (Kimi and Codex have no mods); listed in the Claude marketplace only.

## Tests

```bash
claude plugin validate plugins/mutualist
claude plugin test plugins/mutualist
```

The tests mock every HTTP request and process; none reaches a real endpoint.
