import { DEFAULT_ENDPOINT } from './contract'
import type { Deps, Endpoint, Settings } from './contract'

// The ordered endpoint list: the /config endpoint (when base_url and model are set), then the endpoints file in
// file order. The file is read at every call. A deny never quotes the file's content (it holds keys).
export async function loadEndpoints(settings: Settings, deps: Deps): Promise<{ endpoints: Endpoint[] } | { deny: string }> {
  const list: Endpoint[] = []
  if (settings.baseUrl && settings.model) {
    list.push({ name: DEFAULT_ENDPOINT, baseUrl: settings.baseUrl, apiKey: settings.apiKey.trim(), model: settings.model })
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
      for (const k of ['name', 'base_url', 'model']) {
        if (typeof e[k] !== 'string' || e[k] === '') return { deny: at + ' needs a non-empty string ' + k }
      }
      if (e.api_key !== undefined && typeof e.api_key !== 'string') return { deny: at + ': api_key must be a string' }
      list.push({ name: e.name as string, baseUrl: e.base_url as string, model: e.model as string, apiKey: ((e.api_key as string | undefined) ?? '').trim() })
    }
  }
  if (!list.length) return { deny: 'no endpoint configured: set base_url and model in /config, or endpoints_file' }
  const names = list.map(e => e.name)
  const dup = names.find((n, i) => names.indexOf(n) !== i)
  if (dup !== undefined) return { deny: 'two endpoints are named ' + dup }
  return { endpoints: list }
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
