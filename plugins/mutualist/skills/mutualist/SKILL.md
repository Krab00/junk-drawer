---
name: mutualist
description: When and how to call the mcp__mutualist__Agent tool, which hands a self-contained coding, e2e or review subtask to a non-Anthropic model. Use when the user asks to delegate work to the mutualist agent or to another model, or when a subtask should run on the configured non-Anthropic model.
---

# mutualist

`mcp__mutualist__Agent` runs an agent loop on the non-Anthropic model that the plugin's config names. That agent
reads and writes files and runs shell commands in its working directory, with no sandbox, and everything it reads
goes to the configured endpoint.

## When to call it

- Delegate a self-contained subtask (code a change, run an e2e check, review a diff) that the other model can finish
  from a written prompt alone. The prompt carries every fact the agent needs: it does not see this conversation.
- Do not send secrets or files the user did not want to leave the machine.
- Pass `cwd` when the work belongs to a folder other than the session's; pass `model` only to override the
  configured default for this call.

## The result

A successful call returns JSON text: `{"status": ..., "mutualist_id": ..., "endpoint": ..., "result" | "question": ...}`.
`endpoint` names the configured endpoint that serves the conversation: a new conversation takes the first endpoint
that answers, and later calls with its `mutualist_id` stay on it.

- `done`: `result` is the agent's final answer.
- `needs_input`: the agent asks you `question`. Answer by calling the tool again with the same `mutualist_id`;
  that call's `prompt` is the answer. Ask the user first when only the user can answer.
- `incomplete`: the agent hit the request limit of one call before it finished; `result` says why. Call again with
  the same `mutualist_id` (and a prompt such as "continue") to go on.

`mutualist_id` continues a conversation: a call with it sends the earlier messages plus the new prompt, also in a
later session. A call without it starts a new conversation.

Errors (a bad config, an unknown `mutualist_id`, an HTTP failure after the retries, every endpoint failing) come back as a tool error,
not as a status. Report them; do not retry in a loop. When the endpoint of a conversation fails, a new conversation
(no `mutualist_id`) goes to the next endpoint.
