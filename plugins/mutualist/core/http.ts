import { MAX_ATTEMPTS, MAX_INLINE_RETRY_AFTER_S, REQUEST_TIMEOUT_MS, RETRY_STATUSES } from './contract'
import type { AssistantMessage, ChatRequest, Config, Deps, FetchInit, ToolCall, Usage } from './contract'
import { redact } from './endpoints'

const MAX_RETRY_AFTER_S = 600
const SNIPPET_CHARS = 200
const MAX_ERROR_BODY_CHARS = 16_384

export interface RetryBudget {
  remainingMs: number
}

export interface RequestOptions {
  budget?: RetryBudget
  stats?: { requests: number; generationMs?: number }
}

export type CompletionResult =
  | {
      message: AssistantMessage
      finishReason?: string
      usage?: Usage
      firstTokenMs?: number
      servedBy?: string
    }
  | {
      error: string
      retryAfterS?: number
      httpStatus?: number
      midStream?: boolean
    }

type AttemptOutcome =
  | { done: Extract<CompletionResult, { message: AssistantMessage }>; generationMs?: number }
  | { httpError: { status: number; headers: Record<string, string>; bodyText: string } }
  | { parseError: string; midStream?: boolean }
  | { networkError: unknown; sawFirstByte: boolean }

function header(headers: Record<string, string>, name: string): string | undefined {
  const direct = headers[name]
  if (direct !== undefined) return direct
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v
  }
  return undefined
}

function servedByFromHeaders(headers: Record<string, string>): string | undefined {
  const v = header(headers, 'x-served-by') ?? header(headers, 'x-cluster-node')
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
}

function parseUsage(v: unknown): Usage | undefined {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return undefined
  const u = v as Record<string, unknown>
  const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : undefined)
  const prompt = num(u.prompt_tokens) ?? num(u.input_tokens)
  const completion = num(u.completion_tokens) ?? num(u.output_tokens)
  const total = num(u.total_tokens)
  if (prompt === undefined && completion === undefined && total === undefined) return undefined
  const p = prompt ?? 0
  const c = completion ?? 0
  const out: Usage = { prompt_tokens: p, completion_tokens: c, total_tokens: total ?? p + c }
  const pDetails = typeof u.prompt_tokens_details === 'object' && u.prompt_tokens_details !== null && !Array.isArray(u.prompt_tokens_details)
    ? (u.prompt_tokens_details as Record<string, unknown>)
    : undefined
  const cDetails = typeof u.completion_tokens_details === 'object' && u.completion_tokens_details !== null && !Array.isArray(u.completion_tokens_details)
    ? (u.completion_tokens_details as Record<string, unknown>)
    : undefined
  const cached = num(pDetails?.cached_tokens) ?? num(u.cached_tokens)
  const reasoning = num(cDetails?.reasoning_tokens) ?? num(u.reasoning_tokens)
  if (cached !== undefined) out.cached_tokens = cached
  if (reasoning !== undefined) out.reasoning_tokens = reasoning
  return out
}

const OPEN_THINK = '<think>'
const CLOSE_THINK = '</think>'

export function extractThinkTags(raw: string): { content: string; thinking: string } {
  const lower = raw.toLowerCase()
  if (!lower.includes(OPEN_THINK) && !lower.includes(CLOSE_THINK)) {
    return { content: raw, thinking: '' }
  }
  const thinkingParts: string[] = []
  const visibleParts: string[] = []
  let pos = 0

  while (pos < raw.length) {
    const openIdx = lower.indexOf(OPEN_THINK, pos)
    const closeIdx = lower.indexOf(CLOSE_THINK, pos)

    if (pos === 0 && closeIdx !== -1 && (openIdx === -1 || closeIdx < openIdx)) {
      const thought = raw.slice(0, closeIdx).trim()
      if (thought) thinkingParts.push(thought)
      pos = closeIdx + CLOSE_THINK.length
      continue
    }

    if (openIdx === -1) {
      visibleParts.push(raw.slice(pos))
      break
    }

    if (openIdx > pos) {
      visibleParts.push(raw.slice(pos, openIdx))
    }

    const afterOpen = openIdx + OPEN_THINK.length
    const matchClose = lower.indexOf(CLOSE_THINK, afterOpen)
    if (matchClose === -1) {
      const thought = raw.slice(afterOpen).trim()
      if (thought) thinkingParts.push(thought)
      pos = raw.length
      break
    }

    const thought = raw.slice(afterOpen, matchClose).trim()
    if (thought) thinkingParts.push(thought)
    pos = matchClose + CLOSE_THINK.length
  }

  return {
    content: visibleParts.join('').trim(),
    thinking: thinkingParts.join('\n'),
  }
}

function parseJsonCompletion(
  text: string,
  servedBy: string | undefined,
  snippet: (t: string) => string,
  generationMs?: number,
): AttemptOutcome {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { parseError: 'model reply is not JSON: ' + snippet(text) }
  }
  const obj = parsed as { choices?: Array<{ message?: unknown; finish_reason?: unknown }>; usage?: unknown } | null
  const c0 = obj?.choices?.[0]
  const message = c0?.message
  if (!message || typeof message !== 'object') {
    return { parseError: 'model reply has no choices[0].message: ' + snippet(text) }
  }
  const m = message as { content?: unknown; tool_calls?: unknown; reasoning_content?: unknown; reasoning?: unknown }
  const hasToolCalls = Array.isArray(m.tool_calls) && m.tool_calls.length > 0
  let visibleContent: string | null = null
  let extractedThinking = ''
  if (typeof m.content === 'string') {
    const ext = extractThinkTags(m.content)
    extractedThinking = ext.thinking
    visibleContent = hasToolCalls && ext.content === '' ? null : ext.content
  }
  const out: AssistantMessage = { role: 'assistant', content: visibleContent }
  if (hasToolCalls) out.tool_calls = m.tool_calls as ToolCall[]
  const rc = typeof m.reasoning_content === 'string' && m.reasoning_content !== ''
    ? m.reasoning_content
    : typeof m.reasoning === 'string' && m.reasoning !== ''
      ? m.reasoning
      : ''
  const combinedRc = [rc, extractedThinking].filter(Boolean).join('\n')
  if (combinedRc !== '') out.reasoning_content = combinedRc

  const done: Extract<CompletionResult, { message: AssistantMessage }> = { message: out }
  if (typeof c0?.finish_reason === 'string' && c0.finish_reason !== '') done.finishReason = c0.finish_reason
  const usage = parseUsage(obj?.usage)
  if (usage !== undefined) done.usage = usage
  if (servedBy !== undefined) done.servedBy = servedBy
  return { done, ...(generationMs !== undefined ? { generationMs } : {}) }
}

async function fetchAttempt(
  url: string,
  init: FetchInit,
  deps: Deps,
  snippet: (t: string) => string,
): Promise<AttemptOutcome> {
  const now = deps.now ?? Date.now
  const t0 = now()
  let res
  try {
    res = await deps.fetch(url, init)
  } catch (err) {
    return { networkError: err, sawFirstByte: false }
  }
  const genMs = Math.max(0, now() - t0)
  if (!res.ok) return { httpError: { status: res.status, headers: res.headers, bodyText: res.text } }
  return parseJsonCompletion(res.text, servedByFromHeaders(res.headers), snippet, genMs)
}

async function streamAttempt(
  url: string,
  init: FetchInit,
  deps: Deps,
  snippet: (t: string) => string,
): Promise<AttemptOutcome> {
  const now = deps.now ?? Date.now
  const reqStartMs = now()
  const feed = deps.fetchStream!(url, init)
  feed.result.catch(() => {}) // prevent unhandled rejection if chunk iteration rejects early

  let lineBuf = ''
  let rawAccum = ''
  let sawFirstByte = false
  let sawSseData = false
  let sawValidEvent = false
  let sawDone = false
  let streamError: string | undefined
  let content = ''
  let hasContent = false
  let reasoningContent = ''
  let finishReason: string | undefined
  let usage: Usage | undefined
  let firstTokenMs: number | undefined
  let fallbackIdx = 0
  const toolCallsMap = new Map<number, ToolCall>()

  const handleLine = (line: string) => {
    if (!line.startsWith('data:')) return
    sawSseData = true
    const payload = line.slice(5).trim()
    if (payload === '') return
    if (payload === '[DONE]') {
      sawDone = true
      return
    }
    let ev: unknown
    try {
      ev = JSON.parse(payload)
    } catch {
      return
    }
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return
    const obj = ev as Record<string, unknown>
    if (obj.error) {
      const errObj = typeof obj.error === 'object' && obj.error !== null ? (obj.error as Record<string, unknown>) : undefined
      streamError = typeof obj.error === 'string'
        ? obj.error
        : typeof errObj?.message === 'string'
          ? errObj.message
          : JSON.stringify(obj.error)
      return
    }
    const parsedUsage = parseUsage(obj.usage)
    if (parsedUsage !== undefined) usage = parsedUsage
    const choices = Array.isArray(obj.choices) ? obj.choices : undefined
    const choice = choices?.[0] as Record<string, unknown> | undefined
    if (!choice || typeof choice !== 'object') return

    if (typeof choice.finish_reason === 'string' && choice.finish_reason !== '') {
      finishReason = choice.finish_reason
      sawValidEvent = true
    }
    const delta = (typeof choice.delta === 'object' && choice.delta !== null ? choice.delta : undefined)
      ?? (typeof choice.message === 'object' && choice.message !== null ? choice.message : undefined)
    if (!delta || typeof delta !== 'object') return
    sawValidEvent = true
    const d = delta as Record<string, unknown>

    if (typeof d.content === 'string') {
      if (d.content.length > 0 && firstTokenMs === undefined) firstTokenMs = Math.max(0, now() - reqStartMs)
      content += d.content
      hasContent = true
    }
    const rDelta = typeof d.reasoning_content === 'string'
      ? d.reasoning_content
      : typeof d.reasoning === 'string'
        ? d.reasoning
        : undefined
    if (rDelta !== undefined && rDelta.length > 0) {
      if (firstTokenMs === undefined) firstTokenMs = Math.max(0, now() - reqStartMs)
      reasoningContent += rDelta
    }
    if (Array.isArray(d.tool_calls)) {
      for (const rawTc of d.tool_calls) {
        if (!rawTc || typeof rawTc !== 'object') continue
        const tc = rawTc as Record<string, unknown>
        if (firstTokenMs === undefined) firstTokenMs = Math.max(0, now() - reqStartMs)
        const idx = typeof tc.index === 'number'
          ? tc.index
          : typeof tc.id === 'string' && tc.id !== ''
            ? fallbackIdx++
            : Math.max(0, fallbackIdx - 1)
        if (idx >= fallbackIdx) fallbackIdx = idx + 1
        const entry = toolCallsMap.get(idx) ?? { id: '', type: 'function', function: { name: '', arguments: '' } }
        if (typeof tc.id === 'string' && tc.id !== '') entry.id = tc.id
        const fn = typeof tc.function === 'object' && tc.function !== null ? (tc.function as Record<string, unknown>) : undefined
        if (fn) {
          if (typeof fn.name === 'string') entry.function.name += fn.name
          if (typeof fn.arguments === 'string') entry.function.arguments += fn.arguments
        }
        toolCallsMap.set(idx, entry)
      }
    }
  }

  let res
  try {
    for await (const chunk of feed) {
      if (chunk.length > 0) sawFirstByte = true
      if (!sawSseData || rawAccum.length < MAX_ERROR_BODY_CHARS) {
        rawAccum += chunk
      }
      lineBuf += chunk
      let nl: number
      while ((nl = lineBuf.indexOf('\n')) !== -1) {
        const line = lineBuf.slice(0, nl).replace(/\r$/, '')
        lineBuf = lineBuf.slice(nl + 1)
        handleLine(line)
      }
    }
    if (lineBuf.length > 0) handleLine(lineBuf.replace(/\r$/, ''))
    res = await feed.result
  } catch (err) {
    return { networkError: err, sawFirstByte }
  }

  const generationMs = Math.max(0, now() - reqStartMs)
  const servedBy = servedByFromHeaders(res.headers)
  const bodyText = rawAccum || res.text
  if (!res.ok) return { httpError: { status: res.status, headers: res.headers, bodyText } }
  if (streamError !== undefined) return { parseError: 'model stream error: ' + snippet(streamError), midStream: sawFirstByte }
  if (!sawSseData) return parseJsonCompletion(bodyText, servedBy, snippet, generationMs)
  if (!sawValidEvent) return { parseError: 'model reply stream had no completion events: ' + snippet(bodyText), midStream: sawFirstByte }
  if (finishReason === undefined && !sawDone) {
    return { parseError: 'model reply stream closed without finish_reason or [DONE]', midStream: sawFirstByte }
  }

  const toolCalls = [...toolCallsMap.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v)
  let msgContent: string | null = null
  let extractedThinking = ''
  if (hasContent) {
    const ext = extractThinkTags(content)
    extractedThinking = ext.thinking
    msgContent = toolCalls.length > 0 && ext.content === '' ? null : ext.content
  }
  const out: AssistantMessage = { role: 'assistant', content: msgContent }
  if (toolCalls.length > 0) out.tool_calls = toolCalls
  const combinedRc = [reasoningContent, extractedThinking].filter(Boolean).join('\n')
  if (combinedRc !== '') out.reasoning_content = combinedRc

  const done: Extract<CompletionResult, { message: AssistantMessage }> = { message: out }
  if (finishReason !== undefined) done.finishReason = finishReason
  if (usage !== undefined) done.usage = usage
  if (firstTokenMs !== undefined) done.firstTokenMs = firstTokenMs
  if (servedBy !== undefined) done.servedBy = servedBy
  return { done, generationMs }
}

// Wait before retry number attempt + 1 (attempt counts from 0): Retry-After seconds when given, else exponential.
export function backoffMs(attempt: number, retryAfter: string | undefined): number {
  const s = retryAfter?.trim() ? Number(retryAfter) : NaN
  if (Number.isFinite(s) && s >= 0) return Math.min(s, MAX_RETRY_AFTER_S) * 1000
  return 1000 * 2 ** attempt
}

// POST <baseUrl>/chat/completions with streaming, retry (429/503/529, 1x pre-first-byte network retry), and 3s call-level sleep budget cap shared across endpoints.
// Never throws; an error text holds neither config.apiKey nor any of secrets.
export async function requestCompletion(
  config: Config,
  body: ChatRequest,
  deps: Deps,
  secrets: string[] = [],
  opts: RequestOptions = {},
): Promise<CompletionResult> {
  const scrub = (t: string) => redact(t, [config.apiKey, ...secrets])
  const snippet = (t: string) => scrub(t).slice(0, SNIPPET_CHARS)
  const url = config.baseUrl.replace(/\/+$/, '') + '/chat/completions'
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (config.apiKey) headers.authorization = 'Bearer ' + config.apiKey
  const payload = deps.fetchStream ? { ...body, stream: true, stream_options: { include_usage: true } } : body
  const init: FetchInit = { method: 'POST', headers, body: JSON.stringify(payload), timeoutMs: REQUEST_TIMEOUT_MS }
  const budget = opts.budget ?? { remainingMs: MAX_INLINE_RETRY_AFTER_S * 1000 }
  let networkRetried = false

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (deps.signal?.aborted) return { error: 'interrupted: the call was aborted before the model request' }
    if (opts.stats) opts.stats.requests++
    const outcome = deps.fetchStream
      ? await streamAttempt(url, init, deps, snippet)
      : await fetchAttempt(url, init, deps, snippet)

    if ('done' in outcome) {
      if (opts.stats && outcome.generationMs !== undefined) {
        opts.stats.generationMs = (opts.stats.generationMs ?? 0) + outcome.generationMs
      }
      return outcome.done
    }
    if ('parseError' in outcome) return { error: outcome.parseError, ...(outcome.midStream ? { midStream: true } : {}) }
    if ('networkError' in outcome) {
      if (deps.signal?.aborted) return { error: 'interrupted: the call was aborted during the model request' }
      if (outcome.sawFirstByte) {
        return { error: snippet('model stream failed mid-response: ' + String(outcome.networkError)), midStream: true }
      }
      if (!networkRetried && attempt < MAX_ATTEMPTS - 1) {
        networkRetried = true
        const waitMs = backoffMs(attempt, undefined)
        if (waitMs > budget.remainingMs) {
          return {
            error: snippet('model request failed: ' + String(outcome.networkError)),
            retryAfterS: Math.max(1, Math.ceil(waitMs / 1000)),
          }
        }
        budget.remainingMs -= waitMs
        await deps.sleep(waitMs)
        continue
      }
      return { error: snippet('model request failed: ' + String(outcome.networkError)) }
    }

    const { status, headers: resHeaders, bodyText } = outcome.httpError
    if (!RETRY_STATUSES.includes(status)) {
      return { error: `model request failed: HTTP ${status}: ${snippet(bodyText)}`, httpStatus: status }
    }
    if (attempt === MAX_ATTEMPTS - 1) {
      return { error: `model request failed: HTTP ${status} after ${MAX_ATTEMPTS} attempts: ${snippet(bodyText)}`, httpStatus: status }
    }
    const waitMs = backoffMs(attempt, header(resHeaders, 'retry-after'))
    if (waitMs > budget.remainingMs) {
      const retryAfterS = Math.max(1, Math.ceil(waitMs / 1000))
      return {
        error: `model request failed: HTTP ${status}: retry wait ${retryAfterS}s exceeds inline limit: ${snippet(bodyText)}`,
        retryAfterS,
        httpStatus: status,
      }
    }
    budget.remainingMs -= waitMs
    await deps.sleep(waitMs)
  }
  return { error: 'model request failed' } // not reached
}
