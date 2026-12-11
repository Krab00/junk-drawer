import { AGENT_MODES, ID_PATTERN, MAX_BODY_BYTES, MAX_TOOL_OUTPUT_CHARS } from './contract'
import type { ChatRequest, Deps, History } from './contract'
import { isRunnerKind, redact } from './endpoints'

const ROLES = ['system', 'user', 'assistant', 'tool']
const TRIMMED = '[tool output removed to fit the request size limit]'
const encoder = new TextEncoder()
const utf8Bytes = (s: string) => encoder.encode(s).length
const TRIMMED_JSON_BYTES = utf8Bytes(JSON.stringify(TRIMMED))

export function historyPath(dataDir: string, id: string): string {
  return dataDir + '/conversations/' + id + '.json'
}

function isHistory(v: unknown): v is History {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const h = v as Record<string, unknown>
  return typeof h.endpoint === 'string' && h.endpoint !== ''
    && typeof h.model === 'string'
    && typeof h.cwd === 'string'
    && (h.write_root === undefined || typeof h.write_root === 'string')
    && (h.mode === undefined || (typeof h.mode === 'string' && (AGENT_MODES as readonly string[]).includes(h.mode)))
    && (h.files_read === undefined || (Array.isArray(h.files_read) && h.files_read.every(x => typeof x === 'string')))
    && (h.files_created === undefined || (Array.isArray(h.files_created) && h.files_created.every(x => typeof x === 'string')))
    && Array.isArray(h.messages)
    && h.messages.every(m => typeof m === 'object' && m !== null && ROLES.includes((m as { role: unknown }).role as string))
    && (h.pending_tool_call_id === undefined || typeof h.pending_tool_call_id === 'string')
    && (h.runner === undefined || isRunnerKind(h.runner))
    && (h.runner_session_id === undefined || typeof h.runner_session_id === 'string')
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

// Writes the history; every non-empty secret is redacted (redact reads the history text as JSON) before the write.
export async function saveHistory(deps: Deps, id: string, history: History, secrets: string[]): Promise<void> {
  if (!ID_PATTERN.test(id)) throw new Error('invalid mutualist_id')
  const text = redact(JSON.stringify(history), secrets)
  await deps.writeFile(historyPath(deps.dataDir, id), text)
}

// Text longer than max is cut to head + marker + tail (first max/2 + marker + last max/2).
export function truncateToolOutput(text: string, max: number = MAX_TOOL_OUTPUT_CHARS): string {
  if (text.length <= max) return text
  const head = Math.floor(max / 2)
  const tail = max - head
  const marker = '\n[output truncated: ' + text.length + ' characters, first ' + head + ' and last ' + tail + ' kept]\n'
  return text.slice(0, head) + marker + (tail > 0 ? text.slice(text.length - tail) : '')
}

// Replaces the oldest role:tool contents by a short marker in O(n) until JSON.stringify(body) is at most limit UTF-8 bytes.
// Returns a new request (the input is not mutated), or null when it cannot fit.
export function trimToFit(body: ChatRequest, limit: number = MAX_BODY_BYTES): ChatRequest | null {
  const out: ChatRequest = { ...body, messages: body.messages.slice() }
  let totalBytes = utf8Bytes(JSON.stringify(out))
  for (let next = 0; totalBytes > limit && next < out.messages.length; next++) {
    const msg = out.messages[next]!
    if (msg.role !== 'tool' || msg.content === TRIMMED) continue
    const replaced = { ...msg, content: TRIMMED } as ChatRequest['messages'][number]
    if (typeof msg.content === 'string') {
      totalBytes += TRIMMED_JSON_BYTES - utf8Bytes(JSON.stringify(msg.content))
    } else {
      totalBytes += utf8Bytes(JSON.stringify(replaced)) - utf8Bytes(JSON.stringify(msg))
    }
    out.messages[next] = replaced
  }
  return totalBytes <= limit ? out : null
}
