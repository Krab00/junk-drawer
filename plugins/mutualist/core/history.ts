import { ID_PATTERN, MAX_BODY_BYTES, MAX_TOOL_OUTPUT_CHARS } from './contract'
import type { ChatRequest, Deps, History } from './contract'
import { redact } from './endpoints'

const ROLES = ['system', 'user', 'assistant', 'tool']
const TRIMMED = '[tool output removed to fit the request size limit]'

export function historyPath(dataDir: string, id: string): string {
  return dataDir + '/conversations/' + id + '.json'
}

function isHistory(v: unknown): v is History {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const h = v as Record<string, unknown>
  return typeof h.endpoint === 'string' && h.endpoint !== ''
    && typeof h.model === 'string'
    && typeof h.cwd === 'string'
    && Array.isArray(h.messages)
    && h.messages.every(m => typeof m === 'object' && m !== null && ROLES.includes((m as { role: unknown }).role as string))
    && (h.pending_tool_call_id === undefined || typeof h.pending_tool_call_id === 'string')
}

// An id that fails ID_PATTERN: { deny } with no fs call. A missing file: { deny } (unknown id).
export async function loadHistory(deps: Deps, id: string): Promise<{ history: History } | { deny: string }> {
  if (!ID_PATTERN.test(id)) return { deny: 'invalid mutualist_id' }
  let text: string
  try {
    text = await deps.readFile(historyPath(deps.dataDir, id))
  } catch {
    return { deny: 'unknown mutualist_id ' + id }
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { deny: 'history of mutualist_id ' + id + ' is not valid JSON' }
  }
  if (!isHistory(value)) return { deny: 'history of mutualist_id ' + id + ' has a wrong shape' }
  return { history: value }
}

// Writes the history; every occurrence of each non-empty secret (in its JSON-escaped form) is redacted before the write.
export async function saveHistory(deps: Deps, id: string, history: History, secrets: string[]): Promise<void> {
  if (!ID_PATTERN.test(id)) throw new Error('invalid mutualist_id')
  const text = redact(JSON.stringify(history), secrets.filter(Boolean).map(s => JSON.stringify(s).slice(1, -1)))
  await deps.writeFile(historyPath(deps.dataDir, id), text)
}

// Text longer than max is cut to max characters plus a marker that states the cut.
export function truncateToolOutput(text: string, max: number = MAX_TOOL_OUTPUT_CHARS): string {
  if (text.length <= max) return text
  return text.slice(0, max) + '\n[output truncated: ' + text.length + ' characters, first ' + max + ' kept]'
}

const byteLength = (body: ChatRequest) => new TextEncoder().encode(JSON.stringify(body)).length

// Replaces the oldest role:tool contents by a short marker until JSON.stringify(body) is at most limit UTF-8 bytes.
// Returns a new request (the input is not mutated), or null when it cannot fit.
export function trimToFit(body: ChatRequest, limit: number = MAX_BODY_BYTES): ChatRequest | null {
  const out: ChatRequest = { ...body, messages: body.messages.slice() }
  let next = 0
  while (byteLength(out) > limit) {
    while (next < out.messages.length && out.messages[next]!.role !== 'tool') next++
    if (next === out.messages.length) return null
    out.messages[next] = { ...out.messages[next]!, content: TRIMMED } as ChatRequest['messages'][number]
    next++
  }
  return out
}
