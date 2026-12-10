import { DEFAULT_ENDPOINT } from './contract'
import type { Deps, Endpoint, Settings } from './contract'

// The ordered endpoint list: the /config endpoint (when base_url and model are set), then the endpoints file in
// file order. The file is read at every call. A deny never quotes the file's content (it holds keys).
export async function loadEndpoints(settings: Settings, deps: Deps): Promise<{ endpoints: Endpoint[] } | { deny: string }> {
  const list: Endpoint[] = []
  if (settings.baseUrl && settings.model) {
    list.push({ name: DEFAULT_ENDPOINT, baseUrl: settings.baseUrl, apiKey: settings.apiKey, model: settings.model })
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
      list.push({ name: e.name as string, baseUrl: e.base_url as string, model: e.model as string, apiKey: (e.api_key as string | undefined) ?? '' })
    }
  }
  if (!list.length) return { deny: 'no endpoint configured: set base_url and model in /config, or endpoints_file' }
  const names = list.map(e => e.name)
  const dup = names.find((n, i) => names.indexOf(n) !== i)
  if (dup !== undefined) return { deny: 'two endpoints are named ' + dup }
  return { endpoints: list }
}

// The one redaction: removes every non-empty key from a text, the longest first (a key inside another key cannot
// break it). Call it before any cut, so no part of a key survives.
export function redact(text: string, keys: string[]): string {
  return keys.filter(Boolean).sort((a, b) => b.length - a.length).reduce((s, k) => s.split(k).join('[redacted]'), text)
}
