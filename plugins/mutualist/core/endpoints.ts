import { DEFAULT_ENDPOINT, MAX_DESCRIPTION_CHARS, RUNNER_KINDS } from './contract'
import type { Deps, Endpoint, RunnerKind, Settings } from './contract'

export function isRunnerKind(v: unknown): v is RunnerKind {
  return typeof v === 'string' && (RUNNER_KINDS as readonly string[]).includes(v)
}

export function effectiveRunner(ep: Pick<Endpoint, 'runner'>): RunnerKind {
  return ep.runner ?? 'builtin'
}

export function validateBaseUrl(url: string): boolean {
  return /^https?:\/\/[^/\s]+/.test(url) && !/\s/.test(url)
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
): Promise<{ endpoints: Endpoint[] } | { deny: string }> {
  if (settings.runner !== undefined && !isRunnerKind(settings.runner)) {
    return { deny: 'runner must be builtin, opencode, or pi' }
  }
  if (settings.baseUrl !== '' && !validateBaseUrl(settings.baseUrl)) {
    return { deny: 'default: base_url must start with http:// or https://' }
  }
  const defaultRunner = settings.runner ?? 'builtin'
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
    list.push(def)
  }
  const path = settings.endpointsFile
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
      const ep: Endpoint = {
        name: e.name,
        baseUrl: typeof e.base_url === 'string' ? e.base_url : '',
        model: e.model,
        apiKey: ((e.api_key as string | undefined) ?? '').trim(),
      }
      if (e.runner !== undefined) ep.runner = runner
      if (typeof e.command === 'string') ep.command = e.command
      if (e.args !== undefined) ep.args = e.args as string[]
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
  return { endpoints: list }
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
      ? 'Builtin runner tools: Read, Edit, Write, Grep, Glob, Bash, ask_caller (mode="read_only" allows only Read, Grep, Glob, ask_caller). External runners (opencode, pi) execute autonomously in cwd (mode="read_only" restricts to read-only tools).'
      : `Builtin runner tools available: ${[...presentHost, 'ask_caller'].join(', ')} (mode="read_only": ${[...readOnlyHost, 'ask_caller'].join(', ')}; unavailable for write: ${missingWrite.join(', ')}). External runners (opencode, pi) execute autonomously in cwd (mode="read_only" restricts to read-only tools).`
    : 'Builtin runner tools: read_file, write_file, edit_file, shell, ask_caller (mode="read_only" allows only read_file, ask_caller).'
  const tail = [
    'Inputs: prompt (required), mutualist_id (continue conversation), model (override), cwd (working directory), write_root (Edit/Write root, default cwd), mode ("write" | "read_only"), reasoning ("off" | "low" | "medium" | "high"), max_output_tokens.',
    'Returns JSON { status, mutualist_id, endpoint, mode, files_changed, result | question, runner, model, steps, requests, usage, timing, served_by?, retry_after_s? }: status done, needs_input (answer with mutualist_id) or incomplete (continue with mutualist_id).',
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
