import { AGENT_MODES, ID_PATTERN, MAX_BODY_BYTES, MAX_TOOL_OUTPUT_CHARS, REASONING_LEVELS } from './contract'
import type { AssistantMessage, ChatRequest, Deps, FileReadEntry, FsDirEntry, History, Message, Transcript } from './contract'
import { isRunnerKind, redact, redactMessage } from './endpoints'

const ROLES = ['system', 'user', 'assistant', 'tool']
const TRIMMED = '[tool output removed to fit the request size limit]'
const encoder = new TextEncoder()
export const utf8Bytes = (s: string) => encoder.encode(s).length
const TRIMMED_JSON_BYTES = utf8Bytes(JSON.stringify(TRIMMED))

const msgByteCache = new WeakMap<object, number>()
export function messageJsonBytes(msg: Message): number {
  let n = msgByteCache.get(msg)
  if (n === undefined) {
    n = utf8Bytes(JSON.stringify(msg))
    msgByteCache.set(msg, n)
  }
  return n
}

export function historyPath(dataDir: string, id: string): string {
  return dataDir + '/conversations/' + id + '.json'
}

export function transcriptPath(dataDir: string, id: string): string {
  return dataDir + '/conversations/' + id + '.transcript.json'
}

export function spilledOutputPath(dataDir: string, id: string, seq: number): string {
  return dataDir + '/outputs/' + id + '/' + seq + '.txt'
}

function isValidOutputRefs(v: unknown): boolean {
  if (v === undefined) return true
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  for (const val of Object.values(v)) {
    if (typeof val !== 'object' || val === null || Array.isArray(val)) return false
    const rec = val as Record<string, unknown>
    if (typeof rec.path !== 'string' || typeof rec.lines !== 'number' || !Number.isFinite(rec.lines)) return false
  }
  return true
}

function isValidFileReadEntry(x: unknown): boolean {
  if (typeof x === 'string') return true
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return false
  const rec = x as Record<string, unknown>
  return typeof rec.path === 'string'
    && typeof rec.full === 'boolean'
    && (rec.mtimeMs === undefined || (typeof rec.mtimeMs === 'number' && Number.isFinite(rec.mtimeMs)))
}

export function normalizeFilesRead(entries?: Array<string | FileReadEntry>): Map<string, { full: boolean; mtimeMs?: number }> {
  const map = new Map<string, { full: boolean; mtimeMs?: number }>()
  if (!entries) return map
  for (const entry of entries) {
    if (typeof entry === 'string') {
      map.set(entry, { full: true })
    } else {
      map.set(entry.path, { full: entry.full, ...(entry.mtimeMs !== undefined ? { mtimeMs: entry.mtimeMs } : {}) })
    }
  }
  return map
}

export function serializeFilesRead(map: Map<string, { full: boolean; mtimeMs?: number }>): FileReadEntry[] {
  return [...map.entries()].map(([path, v]) => ({
    path,
    full: v.full,
    ...(v.mtimeMs !== undefined ? { mtimeMs: v.mtimeMs } : {}),
  }))
}

function isHistory(v: unknown): v is History {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const h = v as Record<string, unknown>
  return typeof h.endpoint === 'string' && h.endpoint !== ''
    && typeof h.model === 'string'
    && typeof h.cwd === 'string'
    && (h.cwd_explicit === undefined || typeof h.cwd_explicit === 'boolean')
    && (h.write_root === undefined || typeof h.write_root === 'string')
    && (h.mode === undefined || (typeof h.mode === 'string' && (AGENT_MODES as readonly string[]).includes(h.mode)))
    && (h.reasoning === undefined || (typeof h.reasoning === 'string' && (REASONING_LEVELS as readonly string[]).includes(h.reasoning)))
    && (h.files_read === undefined || (Array.isArray(h.files_read) && h.files_read.every(isValidFileReadEntry)))
    && (h.files_ever_read === undefined || (Array.isArray(h.files_ever_read) && h.files_ever_read.every(x => typeof x === 'string')))
    && (h.files_created === undefined || (Array.isArray(h.files_created) && h.files_created.every(x => typeof x === 'string')))
    && Array.isArray(h.messages)
    && h.messages.every(m => typeof m === 'object' && m !== null && ROLES.includes((m as { role: unknown }).role as string))
    && (h.pending_tool_call_id === undefined || typeof h.pending_tool_call_id === 'string')
    && (h.allow_questions === undefined || typeof h.allow_questions === 'boolean')
    && (h.question_invited === undefined || typeof h.question_invited === 'boolean')
    && (h.prompt_think_tag === undefined || typeof h.prompt_think_tag === 'boolean')
    && (h.runner === undefined || isRunnerKind(h.runner))
    && (h.runner_session_id === undefined || typeof h.runner_session_id === 'string')
    && (h.last_status === undefined || h.last_status === 'done' || h.last_status === 'needs_input' || h.last_status === 'incomplete' || h.last_status === 'verify_failed')
    && (h.last_incomplete_reason === undefined || ['length', 'max_steps', 'timeout', 'rate_limit', 'aborted', 'other'].includes(h.last_incomplete_reason as string))
    && (h.last_prompt_tokens === undefined || (typeof h.last_prompt_tokens === 'number' && Number.isFinite(h.last_prompt_tokens) && h.last_prompt_tokens >= 0))
    && (h.handoff_summary === undefined || typeof h.handoff_summary === 'string')
    && (h.next_output_seq === undefined || (typeof h.next_output_seq === 'number' && Number.isInteger(h.next_output_seq) && h.next_output_seq >= 0))
    && (h.redacted_fp === undefined || typeof h.redacted_fp === 'string')
    && isValidOutputRefs(h.tool_output_refs)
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

// Writes the history; scrubs metadata fields and relies on caller incremental message redaction when alreadyRedacted is true.
export async function saveHistory(
  deps: Deps,
  id: string,
  history: History,
  secrets: string[],
  opts?: { alreadyRedacted?: boolean },
): Promise<void> {
  if (!ID_PATTERN.test(id)) throw new Error('invalid mutualist_id')
  const safeMeta = opts?.alreadyRedacted ? redactHistoryMetadata(history, secrets) : history
  const raw = JSON.stringify(safeMeta)
  const text = opts?.alreadyRedacted ? raw : redact(raw, secrets)
  await deps.writeFile(historyPath(deps.dataDir, id), text, { mode: 0o600 })
}

export async function loadTranscript(deps: Deps, id: string, fallbackMessages: Message[]): Promise<Message[]> {
  if (!ID_PATTERN.test(id)) return fallbackMessages.slice()
  try {
    const text = await deps.readFile(transcriptPath(deps.dataDir, id))
    const parsed = JSON.parse(text) as { messages?: unknown }
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.messages)) {
      return parsed.messages as Message[]
    }
  } catch { /* missing or unreadable transcript falls back to active history messages */ }
  return fallbackMessages.slice()
}

export async function saveTranscript(
  deps: Deps,
  id: string,
  transcript: Transcript,
  secrets: string[],
  opts?: { alreadyRedacted?: boolean },
): Promise<void> {
  if (!ID_PATTERN.test(id)) throw new Error('invalid mutualist_id')
  const safeMeta = opts?.alreadyRedacted ? redactTranscriptMetadata(transcript, secrets) : transcript
  const raw = JSON.stringify(safeMeta)
  const text = opts?.alreadyRedacted ? raw : redact(raw, secrets)
  await deps.writeFile(transcriptPath(deps.dataDir, id), text, { mode: 0o600 })
}

// Text longer than max is cut to head + marker + tail (first max/2 + marker + last max/2).
// When spill metadata is supplied, the marker names the spilled file path and line count for ranged Read.
export function truncateToolOutput(
  text: string,
  max: number = MAX_TOOL_OUTPUT_CHARS,
  spill?: { path: string; lines: number; readTool?: 'Read' | 'read_file' },
): string {
  if (text.length <= max) return text
  const head = Math.floor(max / 2)
  const tail = max - head
  const spillNote = spill
    ? `; full output saved to ${spill.path} (${spill.lines} lines); use ${spill.readTool ?? 'Read'} with offset/limit to inspect`
    : ''
  const marker = '\n[output truncated: ' + text.length + ' characters, first ' + head + ' and last ' + tail + ' kept' + spillNote + ']\n'
  return text.slice(0, head) + marker + (tail > 0 ? text.slice(text.length - tail) : '')
}

// Strip reasoning_content from completed assistant turns while preserving an active in-turn tool-calling chain when requested.
export function stripCompletedReasoning(messages: Message[], keepActiveChain: boolean): Message[] {
  let lastUserIdx = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      lastUserIdx = i
      break
    }
  }
  let changed = false
  const out = messages.map((msg, idx) => {
    if (msg.role !== 'assistant' || msg.reasoning_content === undefined) return msg
    const inActiveToolChain = keepActiveChain && idx > lastUserIdx && Boolean(msg.tool_calls?.length)
    if (inActiveToolChain) return msg
    changed = true
    const copy: AssistantMessage = { ...msg }
    delete copy.reasoning_content
    return copy
  })
  return changed ? out : messages
}

// Strips reasoning_content first, then replaces oldest role:tool contents by a short marker until JSON.stringify(body) <= limit UTF-8 bytes.
export function trimToFit(body: ChatRequest, limit: number = MAX_BODY_BYTES): ChatRequest | null {
  const out: ChatRequest = { ...body, messages: body.messages.slice() }
  const framingBytes = utf8Bytes(JSON.stringify({ ...body, messages: [] }))
  const sepBytes = Math.max(0, out.messages.length - 1)
  let totalBytes = framingBytes + sepBytes
  for (const m of out.messages) totalBytes += messageJsonBytes(m)

  // Step 1: trim reasoning_content from oldest assistant messages first.
  for (let i = 0; totalBytes > limit && i < out.messages.length; i++) {
    const msg = out.messages[i]!
    if (msg.role !== 'assistant' || msg.reasoning_content === undefined) continue
    const before = messageJsonBytes(msg)
    const stripped: AssistantMessage = { ...msg }
    delete stripped.reasoning_content
    totalBytes += messageJsonBytes(stripped) - before
    out.messages[i] = stripped
  }

  // Step 2: replace oldest tool outputs with short marker.
  for (let next = 0; totalBytes > limit && next < out.messages.length; next++) {
    const msg = out.messages[next]!
    if (msg.role !== 'tool' || msg.content === TRIMMED) continue
    const before = messageJsonBytes(msg)
    const replaced = { ...msg, content: TRIMMED } as ChatRequest['messages'][number]
    if (typeof msg.content === 'string') {
      totalBytes += TRIMMED_JSON_BYTES - utf8Bytes(JSON.stringify(msg.content))
    } else {
      totalBytes += messageJsonBytes(replaced) - before
    }
    out.messages[next] = replaced
  }
  return totalBytes <= limit ? out : null
}

// Lossless Step 1 context reduction before model-based Handoff-compact:
// 1) strip reasoning_content from older turns;
// 2) spill and replace oldest large tool outputs in active window with file references.
export async function applyStep1ContextReduction(
  deps: Deps,
  id: string,
  history: History,
  keys: string[],
  opts?: { minToolChars?: number },
): Promise<{ removedBytes: number; modified: boolean }> {
  const minChars = opts?.minToolChars ?? 500
  const readTool = deps.execHostTool || deps.callHostTool ? 'Read' : 'read_file'
  let removedBytes = 0
  let modified = false

  // Strip older reasoning_content first
  const stripped = stripCompletedReasoning(history.messages, true)
  if (stripped !== history.messages) {
    for (let i = 0; i < history.messages.length; i++) {
      if (stripped[i] !== history.messages[i]) {
        removedBytes += Math.max(0, messageJsonBytes(history.messages[i]!) - messageJsonBytes(stripped[i]!))
      }
    }
    history.messages = stripped
    modified = true
  }

  // Keep the most recent user message index so we spill/replace only turns strictly before the current turn
  let lastUserIdx = -1
  for (let i = history.messages.length - 1; i >= 0; i--) {
    if (history.messages[i]?.role === 'user') {
      lastUserIdx = i
      break
    }
  }

  const processToolAt = async (idx: number) => {
    const msg = history.messages[idx]
    if (!msg || msg.role !== 'tool') return
    if (typeof msg.content !== 'string' || msg.content.length <= minChars) return
    if (msg.content === TRIMMED || msg.content.startsWith('[output saved to ')) return

    let ref = history.tool_output_refs?.[msg.tool_call_id]
    if (!ref) {
      const clean = redact(msg.content, keys)
      const seq = (history.next_output_seq ?? 0) + 1
      history.next_output_seq = seq
      const path = spilledOutputPath(deps.dataDir, id, seq)
      const lines = clean === '' ? 0 : clean.split('\n').length
      await deps.writeFile(path, clean, { mode: 0o600 })
      ref = { path, lines }
      history.tool_output_refs ??= {}
      history.tool_output_refs[msg.tool_call_id] = ref
    }
    const marker = `[output saved to ${ref.path} (${ref.lines} lines); use ${readTool} with offset/limit if needed]`
    if (marker.length >= msg.content.length) return
    const updated: Message = { ...msg, content: marker }
    removedBytes += Math.max(0, messageJsonBytes(msg) - messageJsonBytes(updated))
    history.messages[idx] = updated
    modified = true
  }

  for (let i = 0; i < lastUserIdx; i++) {
    await processToolAt(i)
  }

  return { removedBytes, modified }
}

// Partition active messages into [system], [initialTask], oldMessages (to summarize into Handoff), and recentMessages (to retain verbatim).
// Always preserves the first user task prompt (initialTaskMessage) verbatim and never breaks an assistant(tool_calls) + tool response group.
export function partitionForHandoff(messages: Message[]): {
  systemMessage?: Message
  initialTaskMessage?: Message
  oldMessages: Message[]
  recentMessages: Message[]
} {
  const systemMessage = messages[0]?.role === 'system' ? messages[0] : undefined
  const bodyStart = systemMessage ? 1 : 0
  let firstUserIdx = -1
  for (let i = bodyStart; i < messages.length; i++) {
    if (messages[i]?.role === 'user') {
      firstUserIdx = i
      break
    }
  }
  const initialTaskMessage = firstUserIdx !== -1 ? messages[firstUserIdx] : undefined
  const summarizeStart = firstUserIdx !== -1 ? firstUserIdx + 1 : bodyStart

  if (messages.length - summarizeStart < 2) {
    return {
      systemMessage,
      initialTaskMessage,
      oldMessages: [],
      recentMessages: messages.slice(summarizeStart),
    }
  }

  // Prefer keeping from the latest user turn after the initial task prompt.
  let splitIdx = -1
  for (let i = messages.length - 1; i >= summarizeStart; i--) {
    if (messages[i]?.role === 'user') {
      splitIdx = i
      break
    }
  }
  // Single-turn long tool chain (or only prior handoff summary at summarizeStart): keep the latest assistant+tool step verbatim.
  if (splitIdx <= summarizeStart) {
    const lastRole = messages.at(-1)?.role
    splitIdx = lastRole === 'tool'
      ? Math.max(summarizeStart, messages.length - 2)
      : Math.max(summarizeStart, messages.length - 1)
    while (splitIdx > summarizeStart && messages[splitIdx]?.role === 'tool') {
      splitIdx--
    }
  }
  // Never start recentMessages on a tool message or in the middle of an assistant(tool_calls) group.
  while (splitIdx < messages.length && messages[splitIdx]?.role === 'tool') {
    splitIdx++
  }
  if (splitIdx <= summarizeStart) {
    return {
      systemMessage,
      initialTaskMessage,
      oldMessages: [],
      recentMessages: messages.slice(summarizeStart),
    }
  }
  return {
    systemMessage,
    initialTaskMessage,
    oldMessages: messages.slice(summarizeStart, splitIdx),
    recentMessages: messages.slice(splitIdx),
  }
}

export function redactHistoryMetadata(history: History, keys: string[]): History {
  const active = keys.filter(Boolean)
  if (!active.length) return history
  const scrub = (s: string) => redact(s, active)
  const out: History = {
    ...history,
    endpoint: scrub(history.endpoint),
    model: scrub(history.model),
    cwd: scrub(history.cwd),
  }
  if (history.write_root !== undefined) out.write_root = scrub(history.write_root)
  if (history.files_read !== undefined) {
    out.files_read = history.files_read.map(e => (typeof e === 'string' ? scrub(e) : { ...e, path: scrub(e.path) }))
  }
  if (history.files_ever_read !== undefined) out.files_ever_read = history.files_ever_read.map(scrub)
  if (history.files_created !== undefined) out.files_created = history.files_created.map(scrub)
  if (history.pending_tool_call_id !== undefined) out.pending_tool_call_id = scrub(history.pending_tool_call_id)
  if (history.handoff_summary !== undefined) out.handoff_summary = scrub(history.handoff_summary)
  if (history.runner_session_id !== undefined) out.runner_session_id = scrub(history.runner_session_id)
  if (history.instructions !== undefined) out.instructions = JSON.parse(scrub(JSON.stringify(history.instructions))) // MUT-15
  if (history.tool_output_refs !== undefined) {
    const refs: Record<string, { path: string; lines: number }> = {}
    for (const [k, v] of Object.entries(history.tool_output_refs)) {
      refs[scrub(k)] = { ...v, path: scrub(v.path) }
    }
    out.tool_output_refs = refs
  }
  return out
}

export function redactTranscriptMetadata(transcript: Transcript, keys: string[]): Transcript {
  const active = keys.filter(Boolean)
  if (!active.length) return transcript
  const scrub = (s: string) => redact(s, active)
  return {
    ...transcript,
    id: scrub(transcript.id),
    endpoint: scrub(transcript.endpoint),
    model: scrub(transcript.model),
    cwd: scrub(transcript.cwd),
  }
}

export function redactHistoryMessages(history: History, keys: string[]): void {
  const active = keys.filter(Boolean)
  if (!active.length) return
  Object.assign(history, redactHistoryMetadata(history, active))
  history.messages = history.messages.map(m => redactMessage(m, active))
}

// Best-effort retention pruning for expired conversation and output files older than retentionDays.
export async function pruneExpiredData(
  deps: Pick<Deps, 'dataDir' | 'listDir' | 'removeFile'>,
  retentionDays: number,
  nowMs: number = Date.now(),
): Promise<{ removedFiles: number; removedDirs: number }> {
  if (!deps.listDir || !deps.removeFile || !Number.isFinite(retentionDays) || retentionDays <= 0) {
    return { removedFiles: 0, removedDirs: 0 }
  }
  const cutoffMs = nowMs - retentionDays * 86_400_000
  let removedFiles = 0
  let removedDirs = 0

  const convDir = deps.dataDir + '/conversations'
  try {
    const entries = await deps.listDir(convDir)
    for (const ent of entries) {
      if (ent.kind !== 'file') continue
      if (ent.mtimeMs > 0 && ent.mtimeMs < cutoffMs) {
        try {
          await deps.removeFile(convDir + '/' + ent.name)
          removedFiles++
        } catch { /* ignore individual removal errors */ }
      }
    }
  } catch { /* missing dir or unavailable listDir */ }

  const outDir = deps.dataDir + '/outputs'
  try {
    const idDirs = await deps.listDir(outDir)
    for (const dirEnt of idDirs) {
      const subPath = outDir + '/' + dirEnt.name
      if (dirEnt.kind === 'file') {
        if (dirEnt.mtimeMs > 0 && dirEnt.mtimeMs < cutoffMs) {
          try {
            await deps.removeFile(subPath)
            removedFiles++
          } catch { /* ignore */ }
        }
        continue
      }
      if (dirEnt.kind !== 'dir') continue
      try {
        const children = await deps.listDir(subPath)
        let kept = 0
        for (const child of children) {
          if (child.kind === 'file' && child.mtimeMs > 0 && child.mtimeMs < cutoffMs) {
            try {
              await deps.removeFile(subPath + '/' + child.name)
              removedFiles++
            } catch {
              kept++
            }
          } else {
            kept++
          }
        }
        if (kept === 0) {
          try {
            await deps.removeFile(subPath)
            removedDirs++
          } catch { /* ignore non-empty or denied dir */ }
        }
      } catch { /* ignore */ }
    }
  } catch { /* missing dir or unavailable listDir */ }

  return { removedFiles, removedDirs }
}

export async function countPinnedConversations(
  deps: Pick<Deps, 'dataDir' | 'listDir' | 'readFile' | 'fileExists'>,
  name: string,
): Promise<number | undefined> {
  if (!deps.dataDir || !deps.listDir) return undefined
  const convDir = deps.dataDir + '/conversations'
  if (deps.fileExists) {
    try {
      if (!(await deps.fileExists(convDir))) return 0
    } catch {
      return undefined
    }
  }
  let entries: FsDirEntry[]
  try {
    entries = await deps.listDir(convDir)
  } catch {
    return undefined
  }
  const convFiles = entries.filter(
    e => e.kind === 'file' && e.name.endsWith('.json') && !e.name.endsWith('.transcript.json'),
  )
  if (convFiles.length > 2000) return undefined
  let count = 0
  for (const ent of convFiles) {
    try {
      const text = await deps.readFile(convDir + '/' + ent.name)
      const v: unknown = JSON.parse(text)
      if (
        typeof v === 'object' &&
        v !== null &&
        Object.prototype.hasOwnProperty.call(v, 'endpoint') &&
        (v as { endpoint?: unknown }).endpoint === name
      ) {
        count++
      }
    } catch { /* skip unreadable or unparsable file */ }
  }
  return count
}
