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

export type ThinkStripKind = 'leading_block' | 'unclosed' | 'prefilled'

// r10 C3: set when extractThinkTags cut text from content (removed = the exact raw text cut, tags included).
// Never part of message, so it never goes back to the model.
export interface ThinkStrip {
  kind: ThinkStripKind
  removed: string
  blank: boolean // r10 F1: the cut text between the tags (prefilled: before the close tag) is whitespace-only
}

export interface CompletionResultBase {
  message: AssistantMessage
  finishReason?: string
  usage?: Usage
  firstTokenMs?: number
  servedBy?: string
  thinkStrip?: ThinkStrip
}

export type CompletionResult =
  | CompletionResultBase
  | {
      error: string
      retryAfterS?: number
      httpStatus?: number
      midStream?: boolean
      network?: boolean // F5: a network error before the first byte (never busy; always retryable)
      serverCode?: string
      serverMessage?: string
      modelUnavailable?: boolean
      retryable?: boolean
    }

export const TRANSIENT_503_CODES = new Set([
  'rate_limit',
  'rate_limited',
  'overloaded',
  'server_overloaded',
  'busy',
  'capacity_exceeded',
  'too_many_requests',
  'try_again',
  'service_unavailable',
  'model_loading',
])

export function parseErrorBody(body: string): { code?: string; message?: string } {
  try {
    const parsed = JSON.parse(body) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const rec = parsed as Record<string, unknown>
    const errObj = typeof rec.error === 'object' && rec.error !== null && !Array.isArray(rec.error)
      ? (rec.error as Record<string, unknown>)
      : undefined
    const rawCode = typeof errObj?.code === 'string'
      ? errObj.code
      : typeof rec.code === 'string'
        ? rec.code
        : undefined
    const rawMsg = typeof errObj?.message === 'string'
      ? errObj.message
      : typeof rec.message === 'string'
        ? rec.message
        : typeof rec.error === 'string'
          ? rec.error
          : undefined
    const code = rawCode?.trim() || undefined
    const message = rawMsg?.trim() || undefined
    return {
      ...(code ? { code } : {}),
      ...(message ? { message } : {}),
    }
  } catch {
    return {}
  }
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

const OPEN_THINK_LEADING_RE = /^\s*<think>/i
const CLOSE_THINK = '</think>'

// Index of the first </think> (any case) at or after from, searched on raw itself: an index taken from
// raw.toLowerCase() can be shifted by a character whose lower case is longer (e.g. "İ").
function indexOfCloseThink(raw: string, from = 0): number {
  const re = /<\/think>/gi
  re.lastIndex = from
  const m = re.exec(raw)
  return m ? m.index : -1
}

// Strip a leading <think>...</think> (or unclosed leading <think>... on finishReason==='length', or prefilled ...</think>) block; leave mid-text tags untouched.
export function extractThinkTags(
  raw: string,
  opts?: { finishReason?: string; prefilledThinkTag?: boolean },
): { content: string; thinking: string } {
  const m = OPEN_THINK_LEADING_RE.exec(raw)
  if (m) {
    const afterOpen = m[0].length
    const closeIdx = indexOfCloseThink(raw, afterOpen)
    if (closeIdx !== -1) {
      const thinking = raw.slice(afterOpen, closeIdx).trim()
      const rest = raw.slice(closeIdx + CLOSE_THINK.length).replace(/^(?:\r?\n)+/, '')
      return { content: rest, thinking }
    }
    if (opts?.finishReason === 'length') {
      return { content: '', thinking: raw.slice(afterOpen).trim() }
    }
    return { content: raw, thinking: '' }
  }
  if (opts?.prefilledThinkTag === true) {
    const closeIdx = indexOfCloseThink(raw)
    if (closeIdx !== -1) {
      const thinking = raw.slice(0, closeIdx).trim()
      const rest = raw.slice(closeIdx + CLOSE_THINK.length).replace(/^(?:\r?\n)+/, '')
      return { content: rest, thinking }
    }
  }
  return { content: raw, thinking: '' }
}

// r10 C3: what extractThinkTags cut from raw, or undefined when it cut nothing (content is always a suffix of raw).
function describeThinkStrip(raw: string, content: string, thinking: string): ThinkStrip | undefined {
  if (content === raw) return undefined
  const removed = raw.slice(0, raw.length - content.length)
  const m = OPEN_THINK_LEADING_RE.exec(raw)
  const kind: ThinkStripKind = m
    ? (indexOfCloseThink(raw, m[0].length) !== -1 ? 'leading_block' : 'unclosed')
    : 'prefilled'
  return { kind, removed, blank: thinking.trim() === '' }
}

function parseJsonCompletion(
  text: string,
  servedBy: string | undefined,
  snippet: (t: string) => string,
  stripThinkTags: boolean,
  prefilledThinkTag: boolean,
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
  const finishReason = typeof c0?.finish_reason === 'string' && c0.finish_reason !== '' ? c0.finish_reason : undefined
  const hasToolCalls = Array.isArray(m.tool_calls) && m.tool_calls.length > 0
  // G2: whitespace-only reasoning counts as empty (same rule as the loop's split check).
  const rc = typeof m.reasoning_content === 'string' && m.reasoning_content.trim() !== ''
    ? m.reasoning_content
    : typeof m.reasoning === 'string' && m.reasoning.trim() !== ''
      ? m.reasoning
      : ''
  let visibleContent: string | null = null
  let extractedThinking = ''
  let thinkStrip: ThinkStrip | undefined
  if (typeof m.content === 'string') {
    if (stripThinkTags && rc === '') {
      const ext = extractThinkTags(m.content, { finishReason, prefilledThinkTag })
      extractedThinking = ext.thinking
      thinkStrip = describeThinkStrip(m.content, ext.content, ext.thinking)
      visibleContent = hasToolCalls && ext.content.trim() === '' ? null : ext.content
    } else {
      visibleContent = hasToolCalls && m.content === '' ? null : m.content
    }
  }
  const out: AssistantMessage = { role: 'assistant', content: visibleContent }
  if (hasToolCalls) out.tool_calls = m.tool_calls as ToolCall[]
  const combinedRc = [rc, extractedThinking].filter(Boolean).join('\n')
  if (combinedRc !== '') out.reasoning_content = combinedRc

  const done: Extract<CompletionResult, { message: AssistantMessage }> = { message: out }
  if (finishReason !== undefined) done.finishReason = finishReason
  const usage = parseUsage(obj?.usage)
  if (usage !== undefined) done.usage = usage
  if (servedBy !== undefined) done.servedBy = servedBy
  if (thinkStrip !== undefined) done.thinkStrip = thinkStrip
  return { done, ...(generationMs !== undefined ? { generationMs } : {}) }
}

async function fetchAttempt(
  url: string,
  init: FetchInit,
  deps: Deps,
  snippet: (t: string) => string,
  stripThinkTags: boolean,
  prefilledThinkTag: boolean,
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
  return parseJsonCompletion(res.text, servedByFromHeaders(res.headers), snippet, stripThinkTags, prefilledThinkTag, genMs)
}

async function streamAttempt(
  url: string,
  init: FetchInit,
  deps: Deps,
  snippet: (t: string) => string,
  stripThinkTags: boolean,
  prefilledThinkTag: boolean,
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
  if (!sawSseData) return parseJsonCompletion(bodyText, servedBy, snippet, stripThinkTags, prefilledThinkTag, generationMs)
  if (!sawValidEvent) return { parseError: 'model reply stream had no completion events: ' + snippet(bodyText), midStream: sawFirstByte }
  if (finishReason === undefined && !sawDone) {
    return { parseError: 'model reply stream closed without finish_reason or [DONE]', midStream: sawFirstByte }
  }

  const toolCalls = [...toolCallsMap.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v)
  let msgContent: string | null = null
  let extractedThinking = ''
  let thinkStrip: ThinkStrip | undefined
  if (hasContent) {
    if (stripThinkTags && reasoningContent.trim() === '') {
      const ext = extractThinkTags(content, { finishReason, prefilledThinkTag })
      extractedThinking = ext.thinking
      thinkStrip = describeThinkStrip(content, ext.content, ext.thinking)
      msgContent = toolCalls.length > 0 && ext.content.trim() === '' ? null : ext.content
    } else {
      msgContent = toolCalls.length > 0 && content === '' ? null : content
    }
  }
  const out: AssistantMessage = { role: 'assistant', content: msgContent }
  if (toolCalls.length > 0) out.tool_calls = toolCalls
  const combinedRc = [reasoningContent, extractedThinking].filter(s => s.trim() !== '').join('\n')
  if (combinedRc !== '') out.reasoning_content = combinedRc

  const done: Extract<CompletionResult, { message: AssistantMessage }> = { message: out }
  if (finishReason !== undefined) done.finishReason = finishReason
  if (usage !== undefined) done.usage = usage
  if (firstTokenMs !== undefined) done.firstTokenMs = firstTokenMs
  if (servedBy !== undefined) done.servedBy = servedBy
  if (thinkStrip !== undefined) done.thinkStrip = thinkStrip
  return { done, generationMs }
}

// Wait before retry number attempt + 1 (attempt counts from 0): Retry-After seconds when given, else exponential.
export function backoffMs(attempt: number, retryAfter: string | undefined): number {
  const s = retryAfter?.trim() ? Number(retryAfter) : NaN
  if (Number.isFinite(s) && s >= 0) return Math.min(s, MAX_RETRY_AFTER_S) * 1000
  return 1000 * 2 ** attempt
}

// True when the request body itself switches reasoning off (enable_thinking:false or reasoning_effort "none").
// reasoning_off_mode "omit" leaves no trace in the body and "map_to_low" really reasons, so neither counts.
export function requestHasReasoningOff(body: ChatRequest): boolean {
  return body.chat_template_kwargs?.enable_thinking === false || body.reasoning_effort === 'none'
}

// POST <baseUrl>/chat/completions with streaming, retry (429/503/529, 1x pre-first-byte network retry), and 15s call-level sleep budget cap shared across endpoints.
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
  const stripThinkTags = config.stripThinkTags !== false
  // N15: a request sent with reasoning off makes the template pre-fill nothing, so the prefilled cut would eat real text.
  const prefilledThinkTag = config.prefilledThinkTag === true && !requestHasReasoningOff(body)
  let networkRetried = false

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (deps.signal?.aborted) return { error: 'interrupted: the call was aborted before the model request' }
    if (opts.stats) opts.stats.requests++
    const outcome = deps.fetchStream
      ? await streamAttempt(url, init, deps, snippet, stripThinkTags, prefilledThinkTag)
      : await fetchAttempt(url, init, deps, snippet, stripThinkTags, prefilledThinkTag)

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
            network: true,
          }
        }
        budget.remainingMs -= waitMs
        await deps.sleep(waitMs)
        continue
      }
      return { error: snippet('model request failed: ' + String(outcome.networkError)), network: true }
    }

    const { status, headers: resHeaders, bodyText } = outcome.httpError
    const parsedErr = parseErrorBody(bodyText)
    const safeCode = parsedErr.code ? scrub(parsedErr.code) : undefined
    const safeMsg = parsedErr.message ? scrub(parsedErr.message).slice(0, 500) : undefined
    const errMeta = {
      ...(safeCode !== undefined ? { serverCode: safeCode } : {}),
      ...(safeMsg !== undefined ? { serverMessage: safeMsg } : {}),
    }
    if (status === 503 && safeCode && !TRANSIENT_503_CODES.has(safeCode.toLowerCase())) {
      const detail = safeMsg ?? snippet(bodyText)
      return {
        error: `model request failed: HTTP 503 ${safeCode}: ${detail}`,
        httpStatus: 503,
        ...errMeta,
        modelUnavailable: true,
        retryable: false,
      }
    }
    if (!RETRY_STATUSES.includes(status)) {
      return { error: `model request failed: HTTP ${status}: ${snippet(bodyText)}`, httpStatus: status, ...errMeta }
    }
    if (attempt === MAX_ATTEMPTS - 1) {
      return { error: `model request failed: HTTP ${status} after ${MAX_ATTEMPTS} attempts: ${snippet(bodyText)}`, httpStatus: status, ...errMeta }
    }
    const waitMs = backoffMs(attempt, header(resHeaders, 'retry-after'))
    if (waitMs > budget.remainingMs) {
      const retryAfterS = Math.max(1, Math.ceil(waitMs / 1000))
      return {
        error: `model request failed: HTTP ${status}: retry wait ${retryAfterS}s exceeds inline limit: ${snippet(bodyText)}`,
        retryAfterS,
        httpStatus: status,
        ...errMeta,
      }
    }
    budget.remainingMs -= waitMs
    await deps.sleep(waitMs)
  }
  return { error: 'model request failed' } // not reached
}
