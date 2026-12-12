import { DEFAULT_ENDPOINT, MAX_DESCRIPTION_CHARS, REASONING_OFF_MODES, RUNNER_KINDS } from './contract'
import type { AssistantMessage, Deps, Endpoint, Message, ReasoningOffMode, RunnerKind, Settings } from './contract'

export function isRunnerKind(v: unknown): v is RunnerKind {
  return typeof v === 'string' && (RUNNER_KINDS as readonly string[]).includes(v)
}

export function isReasoningOffMode(v: unknown): v is ReasoningOffMode {
  return typeof v === 'string' && (REASONING_OFF_MODES as readonly string[]).includes(v)
}

export function isValidSnapshotIgnore(v: unknown): v is string | string[] {
  return typeof v === 'string' || (Array.isArray(v) && v.every(x => typeof x === 'string'))
}

export function parseSnapshotIgnore(v: unknown): string[] {
  if (typeof v === 'string') {
    return v.split(',').map(s => s.trim()).filter(Boolean)
  }
  if (Array.isArray(v)) {
    return v.filter((x): x is string => typeof x === 'string').map(s => s.trim()).filter(Boolean)
  }
  return []
}

export function effectiveRunner(ep: Pick<Endpoint, 'runner'>): RunnerKind {
  return ep.runner ?? 'builtin'
}

export function validateBaseUrl(url: string): boolean {
  return /^https?:\/\/[^/\s]+/.test(url) && !/\s/.test(url)
}

export function endpointHost(baseUrl: string): string | undefined {
  if (!baseUrl) return undefined
  try {
    return new URL(baseUrl).host || undefined
  } catch {
    return undefined
  }
}

export interface PluginContext {
  pluginId?: string
  pluginRoot?: string
}

// The ordered endpoint list: the /config endpoint (when configured), then the endpoints file in
// file order. The file is read at every call. A deny never quotes the file's content (it holds keys).
export async function loadEndpoints(
  settings: Settings,
  deps: Deps,
  pluginContext?: PluginContext,
): Promise<{ endpoints: Endpoint[]; snapshotIgnore?: string[] } | { deny: string }> {
  if (settings.runner !== undefined && !isRunnerKind(settings.runner)) {
    return { deny: 'runner must be builtin, opencode, or pi' }
  }
  if (settings.baseUrl !== '' && !validateBaseUrl(settings.baseUrl)) {
    return { deny: 'default: base_url must start with http:// or https://' }
  }
  if (settings.contextTokens !== undefined && (typeof settings.contextTokens !== 'number' || !Number.isFinite(settings.contextTokens) || (settings.contextTokens < 0 && settings.contextTokens !== -1))) {
    return { deny: 'default: context_tokens must be -1 (disable), 0 (auto/default), or a positive number' }
  }
  if (settings.compactAtPct !== undefined && (typeof settings.compactAtPct !== 'number' || !Number.isFinite(settings.compactAtPct) || settings.compactAtPct <= 0 || settings.compactAtPct > 100)) {
    return { deny: 'default: compact_at_pct must be a number between 1 and 100' }
  }
  if (settings.sendChatTemplateKwargs !== undefined && typeof settings.sendChatTemplateKwargs !== 'boolean') {
    return { deny: 'default: send_chat_template_kwargs must be a boolean' }
  }
  if (settings.reasoningOffMode !== undefined && !isReasoningOffMode(settings.reasoningOffMode)) {
    return { deny: 'default: reasoning_off_mode must be chat_template_kwargs, reasoning_effort_none, map_to_low, or omit' }
  }
  if (settings.allowUnsandboxedRunners !== undefined && typeof settings.allowUnsandboxedRunners !== 'boolean') {
    return { deny: 'default: allow_unsandboxed_runners must be a boolean' }
  }
  if (settings.stripThinkTags !== undefined && typeof settings.stripThinkTags !== 'boolean') {
    return { deny: 'default: strip_think_tags must be a boolean' }
  }
  if (settings.prefilledThinkTag !== undefined && typeof settings.prefilledThinkTag !== 'boolean') {
    return { deny: 'default: prefilled_think_tag must be a boolean' }
  }
  if (settings.snapshotIgnore !== undefined && !isValidSnapshotIgnore(settings.snapshotIgnore)) {
    return { deny: 'default: snapshot_ignore must be a string or array of strings' }
  }
  const defaultRunner = settings.runner ?? 'builtin'
  const parsedDefIgnore = parseSnapshotIgnore(settings.snapshotIgnore)
  const list: Endpoint[] = []
  const hasDefault = defaultRunner === 'builtin'
    ? Boolean(settings.baseUrl && settings.model)
    : Boolean(settings.model)
  if (hasDefault) {
    const def: Endpoint = {
      name: DEFAULT_ENDPOINT,
      baseUrl: settings.baseUrl ?? '',
      apiKey: settings.apiKey.trim(),
      model: settings.model,
    }
    if (settings.runner !== undefined) def.runner = settings.runner
    if (settings.command !== undefined) def.command = settings.command
    if (settings.args !== undefined) def.args = settings.args
    if (settings.contextTokens !== undefined && (settings.contextTokens === -1 || settings.contextTokens > 0)) def.contextTokens = settings.contextTokens
    if (settings.compactAtPct !== undefined) def.compactAtPct = settings.compactAtPct
    if (settings.sendChatTemplateKwargs !== undefined) def.sendChatTemplateKwargs = settings.sendChatTemplateKwargs
    if (settings.reasoningOffMode !== undefined) def.reasoningOffMode = settings.reasoningOffMode
    if (settings.allowUnsandboxedRunners !== undefined) def.allowUnsandboxedRunners = settings.allowUnsandboxedRunners
    if (settings.stripThinkTags !== undefined) def.stripThinkTags = settings.stripThinkTags
    if (settings.prefilledThinkTag !== undefined) def.prefilledThinkTag = settings.prefilledThinkTag
    if (parsedDefIgnore.length > 0) def.snapshotIgnore = parsedDefIgnore
    list.push(def)
  }
  const path = settings.endpointsFile
  let fileSnapshotIgnore: string[] | undefined
  if (path) {
    const where = 'endpoints_file ' + path
    if (!path.startsWith('/')) return { deny: where + ': the path must be absolute' }
    let text: string
    try {
      text = await deps.readFile(path)
    } catch {
      return { deny: where + ' cannot be read' }
    }
    let data: unknown
    try {
      data = JSON.parse(text)
    } catch {
      return { deny: where + ' is not valid JSON' }
    }
    const entries = (data as { endpoints?: unknown } | null)?.endpoints
    if (typeof data !== 'object' || data === null || !Array.isArray(entries)) {
      return { deny: where + ': expected { "endpoints": [ ... ] }' }
    }
    const topSnapIgnore = (data as { snapshot_ignore?: unknown }).snapshot_ignore
    if (topSnapIgnore !== undefined) {
      if (!isValidSnapshotIgnore(topSnapIgnore)) {
        return { deny: where + ': snapshot_ignore must be a string or array of strings' }
      }
      const parsed = parseSnapshotIgnore(topSnapIgnore)
      if (parsed.length > 0) fileSnapshotIgnore = parsed
    }
    for (const [i, raw] of entries.entries()) {
      const at = where + ': entry ' + (i + 1)
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { deny: at + ' is not an object' }
      const e = raw as Record<string, unknown>
      if (typeof e.name !== 'string' || e.name === '') return { deny: at + ' needs a non-empty string name' }
      if (e.runner !== undefined && !isRunnerKind(e.runner)) {
        return { deny: at + ': runner must be builtin, opencode, or pi' }
      }
      const runner: RunnerKind = (e.runner as RunnerKind | undefined) ?? 'builtin'
      if (typeof e.model !== 'string' || e.model === '') return { deny: at + ' needs a non-empty string model' }
      if (runner === 'builtin') {
        if (typeof e.base_url !== 'string' || e.base_url === '') return { deny: at + ' needs a non-empty string base_url' }
        if (!validateBaseUrl(e.base_url)) return { deny: at + ': base_url must start with http:// or https://' }
      } else if (e.base_url !== undefined) {
        if (typeof e.base_url !== 'string') return { deny: at + ': base_url must be a string' }
        if (e.base_url !== '' && !validateBaseUrl(e.base_url)) return { deny: at + ': base_url must start with http:// or https://' }
      }
      if (e.api_key !== undefined && typeof e.api_key !== 'string') return { deny: at + ': api_key must be a string' }
      if (e.command !== undefined && (typeof e.command !== 'string' || e.command.trim() === '')) {
        return { deny: at + ': command must be a non-empty string' }
      }
      if (e.args !== undefined && (!Array.isArray(e.args) || !e.args.every(a => typeof a === 'string'))) {
        return { deny: at + ': args must be an array of strings' }
      }
      if (e.context_tokens !== undefined && (typeof e.context_tokens !== 'number' || !Number.isFinite(e.context_tokens) || (e.context_tokens < 0 && e.context_tokens !== -1))) {
        return { deny: at + ': context_tokens must be -1 (disable), 0 (auto/default), or a positive number' }
      }
      if (e.compact_at_pct !== undefined && (typeof e.compact_at_pct !== 'number' || !Number.isFinite(e.compact_at_pct) || e.compact_at_pct <= 0 || e.compact_at_pct > 100)) {
        return { deny: at + ': compact_at_pct must be a number between 1 and 100' }
      }
      if (e.send_chat_template_kwargs !== undefined && typeof e.send_chat_template_kwargs !== 'boolean') {
        return { deny: at + ': send_chat_template_kwargs must be a boolean' }
      }
      if (e.reasoning_off_mode !== undefined && !isReasoningOffMode(e.reasoning_off_mode)) {
        return { deny: at + ': reasoning_off_mode must be chat_template_kwargs, reasoning_effort_none, map_to_low, or omit' }
      }
      if (e.allow_unsandboxed_runners !== undefined && typeof e.allow_unsandboxed_runners !== 'boolean') {
        return { deny: at + ': allow_unsandboxed_runners must be a boolean' }
      }
      if (e.strip_think_tags !== undefined && typeof e.strip_think_tags !== 'boolean') {
        return { deny: at + ': strip_think_tags must be a boolean' }
      }
      if (e.prefilled_think_tag !== undefined && typeof e.prefilled_think_tag !== 'boolean') {
        return { deny: at + ': prefilled_think_tag must be a boolean' }
      }
      if (e.snapshot_ignore !== undefined && !isValidSnapshotIgnore(e.snapshot_ignore)) {
        return { deny: at + ': snapshot_ignore must be a string or array of strings' }
      }
      const ep: Endpoint = {
        name: e.name,
        baseUrl: typeof e.base_url === 'string' ? e.base_url : '',
        model: e.model,
        apiKey: ((e.api_key as string | undefined) ?? '').trim(),
      }
      if (e.runner !== undefined) ep.runner = runner
      if (typeof e.command === 'string') ep.command = e.command
      if (e.args !== undefined) ep.args = e.args as string[]
      if (typeof e.context_tokens === 'number' && (e.context_tokens === -1 || e.context_tokens > 0)) ep.contextTokens = e.context_tokens
      if (typeof e.compact_at_pct === 'number') ep.compactAtPct = e.compact_at_pct
      if (typeof e.send_chat_template_kwargs === 'boolean') ep.sendChatTemplateKwargs = e.send_chat_template_kwargs
      else if (settings.sendChatTemplateKwargs !== undefined) ep.sendChatTemplateKwargs = settings.sendChatTemplateKwargs
      if (isReasoningOffMode(e.reasoning_off_mode)) ep.reasoningOffMode = e.reasoning_off_mode
      else if (settings.reasoningOffMode !== undefined) ep.reasoningOffMode = settings.reasoningOffMode
      if (typeof e.allow_unsandboxed_runners === 'boolean') ep.allowUnsandboxedRunners = e.allow_unsandboxed_runners
      else if (settings.allowUnsandboxedRunners !== undefined) ep.allowUnsandboxedRunners = settings.allowUnsandboxedRunners
      if (typeof e.strip_think_tags === 'boolean') ep.stripThinkTags = e.strip_think_tags
      else if (settings.stripThinkTags !== undefined) ep.stripThinkTags = settings.stripThinkTags
      if (typeof e.prefilled_think_tag === 'boolean') ep.prefilledThinkTag = e.prefilled_think_tag
      else if (settings.prefilledThinkTag !== undefined) ep.prefilledThinkTag = settings.prefilledThinkTag
      if (e.snapshot_ignore !== undefined) {
        const parsedEpIgnore = parseSnapshotIgnore(e.snapshot_ignore)
        if (parsedEpIgnore.length > 0) ep.snapshotIgnore = parsedEpIgnore
      } else if (parsedDefIgnore.length > 0) {
        ep.snapshotIgnore = parsedDefIgnore
      }
      list.push(ep)
    }
  }
  if (!list.length) {
    const who = pluginContext?.pluginId ? ` for ${pluginContext.pluginId}` : ''
    const isInline = pluginContext?.pluginId?.endsWith('@inline')
    const hint = isInline
      ? ` (loaded via --plugin-dir; options live under pluginConfigs["${pluginContext!.pluginId}"] separately from installed marketplace plugins such as mutualist@mutualist-local or mutualist@junk-drawer)`
      : pluginContext?.pluginId
        ? ` (options live under pluginConfigs["${pluginContext.pluginId}"] via /plugin or /config; --plugin-dir loads as mutualist@inline with separate empty options)`
        : ''
    const rootHint = pluginContext?.pluginRoot ? ` [root: ${pluginContext.pluginRoot}]` : ''
    return { deny: `no endpoint configured${who}: set base_url and model in /config, or endpoints_file${hint}${rootHint}` }
  }
  const names = list.map(e => e.name)
  const dup = names.find((n, i) => names.indexOf(n) !== i)
  if (dup !== undefined) return { deny: 'two endpoints are named ' + dup }
  return {
    endpoints: list,
    ...(fileSnapshotIgnore !== undefined ? { snapshotIgnore: fileSnapshotIgnore } : {}),
  }
}

export type HostToolsInfo = boolean | { usesHostTools: boolean; availableHostTools?: readonly string[] }

// Concise tool description built at session.start; never contains any api_key and stays <= 4096 chars.
export function buildToolDescription(
  settings: Settings,
  listed: { endpoints: Endpoint[] } | { deny: string },
  hostToolsInfo: HostToolsInfo,
): string {
  const usesHostTools = typeof hostToolsInfo === 'boolean' ? hostToolsInfo : hostToolsInfo.usesHostTools
  const availableHostTools = typeof hostToolsInfo === 'boolean' ? undefined : hostToolsInfo.availableHostTools
  const keys = [settings.apiKey.trim()]
  let epLine: string
  if ('endpoints' in listed) {
    keys.push(...listed.endpoints.map(e => e.apiKey))
    epLine = 'Configured endpoints (in order): ' +
      listed.endpoints.map(e => `${e.name} (${effectiveRunner(e)}, ${e.model})`).join(', ') + '.'
  } else {
    epLine = 'Configured endpoints: none ready (' + listed.deny + ').'
  }
  const allHost = ['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash']
  const presentHost = availableHostTools ? allHost.filter(t => availableHostTools.includes(t)) : allHost
  const readOnlyHost = ['Read', 'Grep', 'Glob'].filter(t => presentHost.includes(t))
  const missingWrite = allHost.filter(t => !presentHost.includes(t))
  const toolsLine = usesHostTools
    ? missingWrite.length === 0
      ? 'Builtin runner tools: Read, Edit, Write, Grep, Glob, Bash, ask_caller (mode="read_only" allows only Read, Grep, Glob, ask_caller; Grep and Glob are optional). External runners (opencode, pi) are gated like Bash and restricted in mode="read_only" (mode flags win over args).'
      : `Builtin runner tools available: ${[...presentHost, 'ask_caller'].join(', ')} (mode="read_only": ${[...readOnlyHost, 'ask_caller'].join(', ')}; unavailable for write: ${missingWrite.join(', ')}). External runners (opencode, pi) are gated like Bash and restricted in mode="read_only" (mode flags win over args).`
    : 'Builtin runner tools: read_file, write_file, edit_file, shell, ask_caller (mode="read_only" allows only read_file, ask_caller).'
  const tail = [
    'Inputs: prompt (required; "" allowed with continue=true or incomplete mutualist_id), mutualist_id, continue, model, cwd, write_root (Edit/Write root, default cwd), mode ("write" | "read_only"), reasoning ("off" | "low" | "medium" | "high"), allow_questions (boolean; omitted = allowed with the read_only first-question guard, true = always deliver questions, false = no ask_caller), max_output_tokens, max_steps (1..100), timeout_s (1..600), verify (shell check after done in write mode).',
    'Returns JSON { status, mutualist_id, endpoint, endpoint_info, mode, files_changed, files_changed_scope, files_changed_complete?, possible_outside_write?, context_window?, warnings?, result | question, runner, model, steps, requests, usage, timing, served_by?, retry_after_s?, compacted?, verify? }: status done, needs_input (answer with mutualist_id) or incomplete (continue with mutualist_id).',
  ].join(' ')
  const fixed = toolsLine + ' ' + tail
  const maxEp = Math.max(40, MAX_DESCRIPTION_CHARS - fixed.length - 1)
  let safeEp = redact(epLine, keys)
  if (safeEp.length > maxEp) safeEp = safeEp.slice(0, Math.max(0, maxEp - 3)) + '...'
  const out = redact(safeEp + ' ' + fixed, keys)
  return out.length <= MAX_DESCRIPTION_CHARS ? out : out.slice(0, MAX_DESCRIPTION_CHARS)
}

const REDACTED = '[redacted]'

// A key as it appears raw, JSON-escaped, and escaped again (JSON text inside a JSON string, and so on).
function forms(key: string): string[] {
  const out = [key]
  for (let i = 0; i < 3; i++) out.push(JSON.stringify(out[i]).slice(1, -1))
  return out
}

// Every string of a parsed JSON value (property names too) through redact.
function redactValue(v: unknown, keys: string[]): unknown {
  if (typeof v === 'string') return redact(v, keys)
  if (Array.isArray(v)) return v.map(x => redactValue(x, keys))
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [redact(k, keys), redactValue(x, keys)]))
  return v
}

// The one redaction: removes every non-empty key from a text. A text that is a JSON object or array is redacted
// value by value (its strings, nested JSON texts and unicode escapes included) and written again only when a key was
// found. Then every match of every form of every key in the text is found, overlapping or touching matches are
// merged, and each merged span is replaced once. Call it before any cut, so no part of a key survives.
export function redact(text: string, keys: string[]): string {
  keys = keys.filter(Boolean)
  if (!keys.length) return text
  if (/^\s*[[{]/.test(text)) {
    try {
      const v = JSON.parse(text)
      const r = JSON.stringify(redactValue(v, keys))
      if (r !== JSON.stringify(v)) text = r
    } catch { /* not JSON: the text search below still runs */ }
  }
  const spans: [number, number][] = []
  for (const f of keys.flatMap(forms)) for (let i = text.indexOf(f); i !== -1; i = text.indexOf(f, i + 1)) spans.push([i, i + f.length])
  if (!spans.length) return text
  spans.sort((a, b) => a[0] - b[0])
  let out = ''
  let at = 0
  let [start, end] = spans[0]!
  for (const [s, e] of spans) {
    if (s <= end) { end = Math.max(end, e); continue }
    out += text.slice(at, start) + REDACTED
    at = end
    start = s
    end = e
  }
  return out + text.slice(at, start) + REDACTED + text.slice(end)
}

export function redactMessage<T extends Message>(msg: T, keys: string[]): T {
  const active = keys.filter(Boolean)
  if (!active.length) return msg
  if (msg.role === 'assistant') {
    const out: AssistantMessage = { ...msg }
    if (typeof out.content === 'string') out.content = redact(out.content, active)
    if (typeof out.reasoning_content === 'string') out.reasoning_content = redact(out.reasoning_content, active)
    if (Array.isArray(out.tool_calls)) {
      out.tool_calls = out.tool_calls.map(tc => {
        if (!tc || typeof tc !== 'object') return tc
        return {
          ...tc,
          ...(typeof tc.id === 'string' ? { id: redact(tc.id, active) } : {}),
          ...(tc.function && typeof tc.function === 'object'
            ? {
                function: {
                  ...(typeof tc.function.name === 'string' ? { name: redact(tc.function.name, active) } : {}),
                  ...(typeof tc.function.arguments === 'string' ? { arguments: redact(tc.function.arguments, active) } : {}),
                },
              }
            : {}),
        } as typeof tc
      })
    }
    return out as T
  }
  if (msg.role === 'tool') {
    return {
      ...msg,
      tool_call_id: redact(msg.tool_call_id, active),
      content: typeof msg.content === 'string' ? redact(msg.content, active) : msg.content,
    }
  }
  return {
    ...msg,
    content: typeof msg.content === 'string' ? redact(msg.content, active) : msg.content,
  }
}

// Non-reversible fingerprint of the active sorted secret set (holds zero key characters).
export function keysFingerprint(keys: string[]): string {
  const uniq = [...new Set(keys.filter(Boolean))].sort()
  if (uniq.length === 0) return 'none'
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (const k of uniq) {
    for (let i = 0; i < k.length; i++) {
      const c = k.charCodeAt(i)
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
      h2 = Math.imul(h2 ^ (c + 1), 0x85ebca6b) >>> 0
    }
    h1 = Math.imul(h1 ^ 0xff, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ 0xfe, 0x85ebca6b) >>> 0
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
}

export const DISCOVERY_RETRY_TTL_MS = 180_000

const discoveredContextCache = new Map<string, number>()
const loweredContextCache = new Map<string, number>()
const discoveredContextAttemptedAt = new Map<string, number>()

function ctxCacheKey(baseUrl: string, model: string): string {
  return `${baseUrl.replace(/\/+$/, '')}::${model}`
}

export function setDiscoveredContextTokens(
  baseUrl: string,
  model: string,
  contextTokens: number,
  nowMs: number = Date.now(),
  opts?: { lowered?: boolean },
): void {
  if (!baseUrl || !model || !Number.isFinite(contextTokens) || contextTokens <= 0) return
  const key = ctxCacheKey(baseUrl, model)
  const val = Math.floor(contextTokens)
  discoveredContextCache.set(key, val)
  discoveredContextAttemptedAt.set(key, nowMs)
  if (opts?.lowered) {
    const prev = loweredContextCache.get(key)
    loweredContextCache.set(key, prev !== undefined ? Math.min(prev, val) : val)
  }
}

export function getDiscoveredContextTokens(baseUrl: string, model: string): number | undefined {
  if (!baseUrl || !model) return undefined
  return discoveredContextCache.get(ctxCacheKey(baseUrl, model))
}

export function getLoweredContextTokens(baseUrl: string, model: string): number | undefined {
  if (!baseUrl || !model) return undefined
  return loweredContextCache.get(ctxCacheKey(baseUrl, model))
}

export function markContextDiscoveryAttempted(baseUrl: string, model: string, nowMs: number = Date.now()): void {
  if (!baseUrl || !model) return
  discoveredContextAttemptedAt.set(ctxCacheKey(baseUrl, model), nowMs)
}

export function hasAttemptedContextDiscovery(baseUrl: string, model: string, nowMs: number = Date.now()): boolean {
  if (!baseUrl || !model) return false
  const key = ctxCacheKey(baseUrl, model)
  if (discoveredContextCache.has(key)) return true
  const ts = discoveredContextAttemptedAt.get(key)
  if (ts === undefined) return false
  return nowMs - ts < DISCOVERY_RETRY_TTL_MS
}

export function clearDiscoveredContextTokens(): void {
  discoveredContextCache.clear()
  loweredContextCache.clear()
  discoveredContextAttemptedAt.clear()
}

export function parseSingleModelContext(text: string): number | undefined {
  try {
    const data = JSON.parse(text) as unknown
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined
    const rec = data as Record<string, unknown>
    const direct = extractModelContextTokens(rec)
    if (direct !== undefined) return direct
    if (typeof rec.model === 'object' && rec.model !== null && !Array.isArray(rec.model)) {
      const m = extractModelContextTokens(rec.model as Record<string, unknown>)
      if (m !== undefined) return m
    }
    if (typeof rec.data === 'object' && rec.data !== null && !Array.isArray(rec.data)) {
      return extractModelContextTokens(rec.data as Record<string, unknown>)
    }
    return undefined
  } catch {
    return undefined
  }
}

export function parseContextLimitFrom400(msg: string): number | undefined {
  const patterns = [
    /maximum context length is (\d+)/i,
    /available context size \((\d+)(?:\s*tokens?)?\)/i,
    /n_ctx[=:\s]+(\d+)/i,
    /context (?:window|limit)(?: of| is)? (\d+)/i,
  ]
  for (const re of patterns) {
    const m = re.exec(msg)
    if (m?.[1]) {
      const n = Number(m[1])
      if (Number.isFinite(n) && n > 0) return Math.floor(n)
    }
  }
  return undefined
}

// D3: the prompt size an overflow error names (OpenAI, vLLM and llama.cpp wordings); undefined when it names none.
export function parsePromptTokensFrom400(msg: string): number | undefined {
  const patterns = [
    /your messages resulted in (\d+) tokens/i,
    /\((\d+) in the messages/i,
    /prompt contains at least (\d+) input tokens/i,
    /request \((\d+) tokens\) exceeds/i,
    /prompt (?:has|is|contains) (\d+) tokens/i,
  ]
  for (const re of patterns) {
    const m = re.exec(msg)
    if (m?.[1]) {
      const n = Number(m[1])
      if (Number.isFinite(n) && n > 0) return Math.floor(n)
    }
  }
  return undefined
}

export function parseModelsList(text: string): { ids: string[]; contexts: Map<string, number> } {
  const contexts = new Map<string, number>()
  try {
    const data = JSON.parse(text) as unknown
    const rawList = Array.isArray(data)
      ? data
      : data && typeof data === 'object'
        ? (Array.isArray((data as { data?: unknown }).data)
          ? (data as { data: unknown[] }).data
          : Array.isArray((data as { models?: unknown }).models)
            ? (data as { models: unknown[] }).models
            : [])
        : []
    const ids: string[] = []
    for (const item of rawList) {
      if (typeof item === 'string' && item !== '') ids.push(item)
      else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>
        const id = typeof rec.id === 'string' && rec.id !== ''
          ? rec.id
          : typeof rec.name === 'string' && rec.name !== ''
            ? rec.name
            : undefined
        if (id) {
          ids.push(id)
          const ctx = extractModelContextTokens(rec)
          if (ctx !== undefined) contexts.set(id, ctx)
        }
      }
    }
    return { ids, contexts }
  } catch {
    return { ids: [], contexts }
  }
}

export function extractModelContextTokens(rec: Record<string, unknown>): number | undefined {
  const meta = typeof rec.meta === 'object' && rec.meta !== null && !Array.isArray(rec.meta)
    ? (rec.meta as Record<string, unknown>)
    : undefined
  const activeFieldNames = [
    'slot_context_length',
    'n_ctx_slot',
    'n_ctx',
    'effective_context_length',
    'context_length',
    'max_model_len',
    'context_window',
    'max_context_length',
    'max_input_tokens',
    'max_position_embeddings',
  ] as const
  const candidates: unknown[] = []
  for (const field of activeFieldNames) candidates.push(rec[field])
  if (meta) {
    for (const field of activeFieldNames) candidates.push(meta[field])
  }
  candidates.push(meta?.n_ctx_train, rec.n_ctx_train)
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c) && c > 0) return Math.floor(c)
  }
  return undefined
}
