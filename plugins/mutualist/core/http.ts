import { MAX_ATTEMPTS, REQUEST_TIMEOUT_MS, RETRY_STATUSES } from './contract'
import type { AssistantMessage, ChatRequest, Config, Deps } from './contract'
import { redact } from './endpoints'

const MAX_RETRY_AFTER_S = 600
const SNIPPET_CHARS = 200

// Wait before retry number attempt + 1 (attempt counts from 0): Retry-After seconds when given, else exponential.
export function backoffMs(attempt: number, retryAfter: string | undefined): number {
  const s = retryAfter?.trim() ? Number(retryAfter) : NaN
  if (Number.isFinite(s) && s >= 0) return Math.min(s, MAX_RETRY_AFTER_S) * 1000
  return 1000 * 2 ** attempt
}

// POST <baseUrl>/chat/completions with retry and backoff. Never throws; an error text holds neither config.apiKey
// nor any of secrets (the keys of the other endpoints): they are removed before the text is cut.
// Returns { error } when the signal is aborted before an attempt.
export async function requestCompletion(
  config: Config,
  body: ChatRequest,
  deps: Deps,
  secrets: string[] = [],
): Promise<{ message: AssistantMessage } | { error: string }> {
  const scrub = (t: string) => redact(t, [config.apiKey, ...secrets])
  const snippet = (t: string) => scrub(t).slice(0, SNIPPET_CHARS)
  const url = config.baseUrl.replace(/\/+$/, '') + '/chat/completions'
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (config.apiKey) headers.authorization = 'Bearer ' + config.apiKey
  const init = { method: 'POST' as const, headers, body: JSON.stringify(body), timeoutMs: REQUEST_TIMEOUT_MS }

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (deps.signal?.aborted) return { error: 'interrupted: the call was aborted before the model request' }
    let res
    try {
      res = await deps.fetch(url, init)
    } catch (err) {
      return { error: snippet('model request failed: ' + String(err)) }
    }
    if (res.ok) {
      let message: unknown
      try {
        message = JSON.parse(res.text)?.choices?.[0]?.message
      } catch {
        return { error: 'model reply is not JSON: ' + snippet(res.text) }
      }
      if (!message || typeof message !== 'object') return { error: 'model reply has no choices[0].message: ' + snippet(res.text) }
      const m = message as { content?: unknown; tool_calls?: unknown }
      const out: AssistantMessage = { role: 'assistant', content: typeof m.content === 'string' ? m.content : null }
      if (Array.isArray(m.tool_calls) && m.tool_calls.length) out.tool_calls = m.tool_calls
      return { message: out }
    }
    if (!RETRY_STATUSES.includes(res.status)) return { error: `model request failed: HTTP ${res.status}: ${snippet(res.text)}` }
    if (attempt === MAX_ATTEMPTS - 1) {
      return { error: `model request failed: HTTP ${res.status} after ${MAX_ATTEMPTS} attempts: ${snippet(res.text)}` }
    }
    await deps.sleep(backoffMs(attempt, res.headers['retry-after']))
  }
  return { error: 'model request failed' } // not reached
}
