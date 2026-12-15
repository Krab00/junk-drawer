import { DEFAULT_CONTEXT_TOKENS } from './contract'
import type {
  Deps,
  DoctorEndpointReport,
  DoctorPermissionVerdict,
  DoctorReport,
  Endpoint,
  Settings,
} from './contract'
import {
  effectiveRunner,
  endpointHost,
  getDiscoveredContextTokens,
  getLoweredContextTokens,
  loadEndpointList,
  parseModelsList,
  parseSingleModelContext,
  redact,
  setDiscoveredContextTokens,
  unknownEndpointText,
} from './endpoints'
import type { PluginContext } from './endpoints'
import { standingPromptFor } from './instructions'
import { OPTIONAL_HOST_TOOLS, REQUIRED_HOST_TOOLS_READ_ONLY, REQUIRED_HOST_TOOLS_WRITE, toolSchemas } from './tools'

export interface DoctorHostState {
  version: string
  availableTools: string[]
  portable?: boolean
  permissionSample: {
    Read: DoctorPermissionVerdict
    Edit: DoctorPermissionVerdict
    Bash: DoctorPermissionVerdict
  }
}

export interface DoctorInput {
  probe_model?: boolean
  endpoint?: string
}

const PROBE_TIMEOUT_MS = 5000
const MAX_SAMPLE_MODELS = 10
const SNIPPET_CHARS = 200
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

export async function runDoctor(
  input: DoctorInput,
  settings: Settings,
  deps: Deps,
  pluginCtx: PluginContext,
  hostState: DoctorHostState,
): Promise<DoctorReport> {
  const now = deps.now ?? Date.now
  const keys = [settings.apiKey.trim()]
  const listed = await loadEndpointList(settings, deps, pluginCtx)
  if ('endpoints' in listed) keys.push(...listed.endpoints.map(e => e.apiKey))
  const scrub = (s: string) => redact(s, keys)

  const endpointReports: DoctorEndpointReport[] = []
  let targets: Array<{ ep: Endpoint; order: number }> = []
  let filterError: string | undefined
  let defaultName: string | undefined
  if ('endpoints' in listed) {
    defaultName = listed.defaultName
    if (input.endpoint !== undefined) {
      const idx = listed.endpoints.findIndex(e => e.name === input.endpoint)
      if (idx === -1) {
        filterError = unknownEndpointText(input.endpoint, listed.endpoints)
      } else {
        targets = [{ ep: listed.endpoints[idx]!, order: idx + 1 }]
      }
    } else {
      targets = listed.endpoints.map((ep, idx) => ({ ep, order: idx + 1 }))
    }
  }
  for (const { ep, order } of targets) {
      const runner = effectiveRunner(ep)
      const host = endpointHost(ep.baseUrl)
      const entry: DoctorEndpointReport = {
        name: ep.name,
        order,
        is_default: ep.name === defaultName,
        key_configured: ep.apiKey !== '',
        model_listed: null,
        runner,
        model: ep.model,
        ...(host ? { base_url_host: host } : {}),
        reachable: false,
        standing_prompt: standingPromptFor(ep, settings) ? 'set' : 'not set',
      }
      if (runner === 'builtin') {
        const base = ep.baseUrl.replace(/\/+$/, '')
        const headers: Record<string, string> = {}
        if (ep.apiKey) headers.authorization = 'Bearer ' + ep.apiKey
        const explicit = ep.contextTokens
        const applyDoctorContextWindow = (discovered?: number) => {
          const lowered = ep.baseUrl ? getLoweredContextTokens(ep.baseUrl, ep.model) : undefined
          if (explicit === -1) {
            entry.context_tokens_source = 'disabled'
            delete entry.context_tokens
          } else if (explicit !== undefined && explicit > 0) {
            if (lowered !== undefined && lowered < explicit) {
              entry.context_tokens = lowered
              entry.context_tokens_source = 'server_limit'
            } else {
              entry.context_tokens = explicit
              entry.context_tokens_source = 'configured'
            }
          } else {
            const disc = discovered ?? getDiscoveredContextTokens(ep.baseUrl, ep.model)
            if (lowered !== undefined && (disc === undefined || lowered <= disc)) {
              // N9: lowered from an HTTP 400 error text in this session
              entry.context_tokens = lowered
              entry.context_tokens_source = 'server_limit'
            } else if (disc !== undefined) {
              entry.context_tokens = disc
              entry.context_tokens_source = 'discovered'
            } else {
              entry.context_tokens = DEFAULT_CONTEXT_TOKENS
              entry.context_tokens_source = 'default'
            }
          }
        }
        entry.model_probed = false
        entry.reachable_note = 'reachable reflects GET /models only; the model itself was not probed (pass probe_model: true to test completion)'
        const t0 = now()
        try {
          const res = await deps.fetch(base + '/models', { method: 'GET', headers, body: '', timeoutMs: PROBE_TIMEOUT_MS })
          entry.latency_ms = Math.max(0, now() - t0)
          entry.reachable = res.ok
          if (res.ok) {
            const { ids, contexts } = parseModelsList(res.text)
            entry.model_listed = ids.includes(ep.model)
            entry.models_count = ids.length
            entry.sample_models = ids.slice(0, MAX_SAMPLE_MODELS)
            const nowMs = now()
            for (const [mId, ctxTok] of contexts) {
              setDiscoveredContextTokens(ep.baseUrl, mId, ctxTok, nowMs)
            }
            let epCtx = contexts.get(ep.model)
            if (epCtx === undefined) {
              try {
                const singleRes = await deps.fetch(`${base}/models/${encodeURIComponent(ep.model)}`, {
                  method: 'GET',
                  headers,
                  body: '',
                  timeoutMs: 2000,
                })
                if (singleRes.ok) {
                  const singleCtx = parseSingleModelContext(singleRes.text)
                  if (singleCtx !== undefined) {
                    epCtx = singleCtx
                    setDiscoveredContextTokens(ep.baseUrl, ep.model, singleCtx, now())
                  }
                }
              } catch { /* silent catch for /models/<id> probe */ }
            }
            applyDoctorContextWindow(epCtx)
            if (input.probe_model) {
              entry.model_probed = true
              entry.reachable_note = 'reachable reflects GET /models and a 1-token POST /chat/completions model probe'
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
            applyDoctorContextWindow(undefined)
            entry.error = scrub(`HTTP ${res.status}: ${res.text}`).slice(0, SNIPPET_CHARS)
          }
        } catch (err) {
          entry.latency_ms = Math.max(0, now() - t0)
          entry.reachable = false
          applyDoctorContextWindow(undefined)
          entry.error = scrub(message(err)).slice(0, SNIPPET_CHARS)
        }
        // F7: a requested model probe is skipped when GET /models failed; the note says so.
        if (input.probe_model && !entry.model_probed) {
          entry.reachable_note = 'reachable reflects GET /models only; the model probe (probe_model: true) was skipped because GET /models failed'
        }
      } else {
        const bin = ep.command || runner
        entry.model_probed = false
        entry.reachable_note = `reachable reflects gated ${runner} --version check only; the model itself was not probed`
        if (!deps.execArgv) {
          entry.reachable = false
          entry.error = 'execArgv unavailable'
        } else {
          const allowUnsandboxed = ep.allowUnsandboxedRunners ?? settings.allowUnsandboxedRunners
          if (deps.checkRunnerPermission) {
            const perm = await deps.checkRunnerPermission(runner, [bin, '--version'], {
              cwd: deps.sessionCwd,
              mode: 'read_only',
              conversationId: 'doctor',
              ...(allowUnsandboxed ? { unsandboxed: true } : {}),
            })
            if (!perm.allowed) {
              entry.reachable = false
              entry.error = scrub('permission_denied: ' + perm.reason).slice(0, SNIPPET_CHARS)
              endpointReports.push(entry)
              continue
            }
          }
          const t0 = now()
          try {
            const res = await deps.execArgv([bin, '--version'], {
              cwd: deps.sessionCwd,
              timeoutMs: 3000,
              ...(allowUnsandboxed !== undefined ? { allowUnsandboxed } : {}),
              runner,
              mode: 'read_only',
              conversationId: 'doctor',
            })
            entry.latency_ms = Math.max(0, now() - t0)
            if (res.ranUnsandboxed) {
              (entry.warnings ??= []).push(`Runner ${runner} executed without a sandbox (session sandbox unavailable; allow_unsandboxed_runners: true)`)
            }
            if (res.permissionDenied) {
              entry.reachable = false
              entry.error = scrub('permission_denied: ' + (res.stderr || res.stdout || 'denied')).slice(0, SNIPPET_CHARS)
            } else {
              entry.reachable = !res.spawnError && res.exitCode === 0
              if (entry.reachable) {
                const ver = res.stdout.trim().split(/\r?\n/)[0]?.trim()
                if (ver) entry.runner_version = scrub(ver).slice(0, 120)
              } else {
                entry.error = scrub((res.stderr || res.stdout || `exit code ${res.exitCode}`).trim()).slice(0, SNIPPET_CHARS)
              }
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

  const availableTools = hostState.portable
    ? toolSchemas(deps, 'write').map(s => s.function.name)
    : hostState.availableTools
  const configError = 'deny' in listed ? listed.deny : filterError
  const report: DoctorReport = {
    plugin_id: pluginCtx.pluginId ?? 'mutualist',
    version: hostState.version,
    ...(pluginCtx.pluginRoot ? { plugin_root: pluginCtx.pluginRoot } : {}),
    ...(deps.dataDir ? { data_dir: deps.dataDir } : {}),
    endpoints_file: listed.endpointsFile,
    ...(configError !== undefined ? { config_error: scrub(configError) } : {}),
    endpoints: endpointReports,
    available_tools: availableTools,
    missing_required_tools: hostState.portable
      ? { read_only: [], write: [] }
      : {
          read_only: REQUIRED_HOST_TOOLS_READ_ONLY.filter(t => !availableTools.includes(t)),
          write: REQUIRED_HOST_TOOLS_WRITE.filter(t => !availableTools.includes(t)),
        },
    missing_optional_tools: hostState.portable
      ? []
      : OPTIONAL_HOST_TOOLS.filter(t => !availableTools.includes(t)),
    permission_sample: hostState.permissionSample,
  }
  return JSON.parse(scrub(JSON.stringify(report))) as DoctorReport
}
