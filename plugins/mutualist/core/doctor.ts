import type {
  Deps,
  DoctorEndpointReport,
  DoctorPermissionVerdict,
  DoctorReport,
  Settings,
} from './contract'
import { effectiveRunner, endpointHost, loadEndpoints, redact } from './endpoints'
import type { PluginContext } from './endpoints'

export interface DoctorHostState {
  version: string
  availableTools: string[]
  permissionSample: {
    Read: DoctorPermissionVerdict
    Edit: DoctorPermissionVerdict
    Bash: DoctorPermissionVerdict
  }
}

export interface DoctorInput {
  probe_model?: boolean
}

const PROBE_TIMEOUT_MS = 5000
const MAX_SAMPLE_MODELS = 10
const SNIPPET_CHARS = 200
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

function parseModelIds(text: string): string[] {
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
        const rec = item as { id?: unknown; name?: unknown }
        if (typeof rec.id === 'string' && rec.id !== '') ids.push(rec.id)
        else if (typeof rec.name === 'string' && rec.name !== '') ids.push(rec.name)
      }
    }
    return ids
  } catch {
    return []
  }
}

export async function runDoctor(
  input: DoctorInput,
  settings: Settings,
  deps: Deps,
  pluginCtx: PluginContext,
  hostState: DoctorHostState,
): Promise<DoctorReport> {
  const now = deps.now ?? Date.now
  const keys = [settings.apiKey.trim()]
  const listed = await loadEndpoints(settings, deps, pluginCtx)
  if ('endpoints' in listed) keys.push(...listed.endpoints.map(e => e.apiKey))
  const scrub = (s: string) => redact(s, keys)

  const endpointReports: DoctorEndpointReport[] = []
  if ('endpoints' in listed) {
    for (const ep of listed.endpoints) {
      const runner = effectiveRunner(ep)
      const host = endpointHost(ep.baseUrl)
      const entry: DoctorEndpointReport = {
        name: ep.name,
        runner,
        model: ep.model,
        ...(host ? { base_url_host: host } : {}),
        reachable: false,
      }
      if (runner === 'builtin') {
        const base = ep.baseUrl.replace(/\/+$/, '')
        const headers: Record<string, string> = {}
        if (ep.apiKey) headers.authorization = 'Bearer ' + ep.apiKey
        const t0 = now()
        try {
          const res = await deps.fetch(base + '/models', { method: 'GET', headers, body: '', timeoutMs: PROBE_TIMEOUT_MS })
          entry.latency_ms = Math.max(0, now() - t0)
          entry.reachable = res.ok
          if (res.ok) {
            const ids = parseModelIds(res.text)
            entry.models_count = ids.length
            entry.sample_models = ids.slice(0, MAX_SAMPLE_MODELS)
            if (input.probe_model) {
              const postHeaders: Record<string, string> = { 'content-type': 'application/json', ...headers }
              try {
                const probeRes = await deps.fetch(base + '/chat/completions', {
                  method: 'POST',
                  headers: postHeaders,
                  body: JSON.stringify({
                    model: ep.model,
                    messages: [{ role: 'user', content: 'hi' }],
                    max_tokens: 1,
                    stream: false,
                  }),
                  timeoutMs: PROBE_TIMEOUT_MS,
                })
                entry.probe_ok = probeRes.ok
                if (!probeRes.ok) {
                  entry.error = scrub(`probe HTTP ${probeRes.status}: ${probeRes.text}`).slice(0, SNIPPET_CHARS)
                }
              } catch (err) {
                entry.probe_ok = false
                entry.error = scrub('probe failed: ' + message(err)).slice(0, SNIPPET_CHARS)
              }
            }
          } else {
            entry.error = scrub(`HTTP ${res.status}: ${res.text}`).slice(0, SNIPPET_CHARS)
          }
        } catch (err) {
          entry.latency_ms = Math.max(0, now() - t0)
          entry.reachable = false
          entry.error = scrub(message(err)).slice(0, SNIPPET_CHARS)
        }
      } else {
        const bin = ep.command || runner
        if (!deps.execArgv) {
          entry.reachable = false
          entry.error = 'execArgv unavailable'
        } else {
          const t0 = now()
          try {
            const res = await deps.execArgv([bin, '--version'], { cwd: deps.sessionCwd, timeoutMs: 3000 })
            entry.latency_ms = Math.max(0, now() - t0)
            entry.reachable = !res.spawnError && res.exitCode === 0
            if (!entry.reachable) {
              entry.error = scrub((res.stderr || res.stdout || `exit code ${res.exitCode}`).trim()).slice(0, SNIPPET_CHARS)
            }
          } catch (err) {
            entry.latency_ms = Math.max(0, now() - t0)
            entry.reachable = false
            entry.error = scrub(message(err)).slice(0, SNIPPET_CHARS)
          }
        }
      }
      endpointReports.push(entry)
    }
  }

  const report: DoctorReport = {
    plugin_id: pluginCtx.pluginId ?? 'mutualist',
    version: hostState.version,
    ...(pluginCtx.pluginRoot ? { plugin_root: pluginCtx.pluginRoot } : {}),
    ...(deps.dataDir ? { data_dir: deps.dataDir } : {}),
    ...('deny' in listed ? { config_error: scrub(listed.deny) } : {}),
    endpoints: endpointReports,
    available_tools: hostState.availableTools,
    permission_sample: hostState.permissionSample,
  }
  return JSON.parse(scrub(JSON.stringify(report))) as DoctorReport
}
