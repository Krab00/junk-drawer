import type { EngineInterface, Register, ToolCallArgs } from 'claude-code'
import { DEFAULT_RETENTION_DAYS, DOCTOR_INPUT_SCHEMA, ID_PATTERN, INPUT_SCHEMA } from '../../core/contract'
import type {
  AgentInput,
  Deps,
  DoctorPermissionVerdict,
  EnvContext,
  FileChange,
  RunnerKind,
  Settings,
} from '../../core/contract'
import { runDoctor } from '../../core/doctor'
import { buildToolDescription, loadEndpoints, redact, validateBaseUrl } from '../../core/endpoints'
import type { PluginContext } from '../../core/endpoints'
import { pruneExpiredData } from '../../core/history'
import { runAgent } from '../../core/loop'
import { pickHostToolArgs, resolvePath } from '../../core/tools'

// Claude Code adapter: registers Agent and deferred Doctor tools and serves calls with the core over $.
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))
const ALL_HOST_TOOLS = ['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash'] as const
const isSpawnErrMsg = (msg: string) => /\b(ENOENT|EACCES|EPERM|EISDIR|ENOEXEC|ENOTDIR|spawn)\b|cannot start|not found/i.test(msg)

function decodeBase64Utf8(b64: string): string {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new TextDecoder().decode(bytes)
}

function resolvePluginId(pluginName: string, pluginRoot: string | undefined, dataDir: string | undefined): string {
  const base = dataDir ? dataDir.replace(/\/+$/, '').split('/').pop() ?? '' : ''
  if (base === `${pluginName}-inline`) return `${pluginName}@inline`
  if (base.startsWith(`${pluginName}-`) && base.length > pluginName.length + 1) {
    return `${pluginName}@${base.slice(pluginName.length + 1)}`
  }
  if (pluginRoot) {
    const cacheMatch = new RegExp(`/plugins/cache/([^/]+)/${pluginName}/[^/]+/?$`).exec(pluginRoot)
    if (cacheMatch?.[1]) return `${pluginName}@${cacheMatch[1]}`
    const mktMatch = /\/plugins\/marketplaces\/([^/]+)\//.exec(pluginRoot)
    if (mktMatch?.[1]) return `${pluginName}@${mktMatch[1]}`
    return `${pluginName}@inline`
  }
  return pluginName
}

function minimalProbeInput(name: string, cwd: string): Record<string, unknown> {
  const probePath = resolvePath(cwd, '.mutualist-probe')
  switch (name) {
    case 'Read': return { file_path: probePath }
    case 'Edit': return { file_path: probePath, old_string: 'a', new_string: 'b' }
    case 'Write': return { file_path: probePath, content: '' }
    case 'Grep': return { pattern: 'x', path: cwd }
    case 'Glob': return { pattern: '*', path: cwd }
    case 'Bash': return { command: 'true' }
    default: return {}
  }
}

async function probeAvailableHostTools(
  $: EngineInterface,
  names: readonly string[],
  cwd: string,
): Promise<string[]> {
  const probed = await Promise.all(names.map(async name => {
    try {
      await $.tool.check({ tool: name, input: minimalProbeInput(name, cwd) })
      return name
    } catch {
      return undefined
    }
  }))
  return probed.filter((n): n is string => n !== undefined)
}

function extractCallText(res: { text?: unknown; content?: unknown; result?: unknown }): string {
  if (typeof res.text === 'string') return res.text
  if (Array.isArray(res.content) && res.content.length > 0) {
    return res.content
      .map(b => (typeof b === 'object' && b !== null && 'text' in b && typeof (b as { text?: unknown }).text === 'string'
        ? (b as { text: string }).text
        : JSON.stringify(b)))
      .join('\n')
  }
  if (typeof res.result === 'string') return res.result
  if (res.result === undefined) return ''
  return JSON.stringify(res.result)
}

function formatArgvForCheck(argv: readonly string[]): string {
  return argv
    .map(a => (/^[A-Za-z0-9_./:=+-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`))
    .join(' ')
}

async function readEnvContext($: EngineInterface, cwd: string): Promise<EnvContext> {
  const date = new Date().toISOString().slice(0, 10)
  let os: string | undefined
  try {
    const info = await $.session.info()
    os = info?.platform
  } catch { /* unavailable in minimal mocks */ }
  let git: string | undefined
  try {
    const repo = await $.vcs.detect({ path: cwd })
    if (repo) {
      const label = repo.branch ?? repo.revision ?? 'detached'
      let dirty = ''
      try {
        const st = await $.vcs.status({ path: repo.root, vcs: repo.vcs })
        if (st && !('unknown' in st && st.unknown !== undefined)) {
          const n = st.changes?.length ?? 0
          dirty = n > 0 ? ` (dirty: ${n})` : ' (clean)'
        }
      } catch { /* ignore */ }
      git = label + dirty
    }
  } catch { /* unavailable */ }
  return { ...(os ? { os } : {}), date, ...(git ? { git } : {}) }
}

async function readPluginVersion($: EngineInterface): Promise<string> {
  try {
    const root = $.plugin.root
    if (!root) return '0.2.0'
    const raw = await $.fs.read(`${root.replace(/\/+$/, '')}/.claude-plugin/plugin.json`)
    const parsed = JSON.parse(raw) as { version?: unknown }
    if (typeof parsed.version === 'string' && parsed.version !== '') return parsed.version
  } catch { /* fallback to manifest constant */ }
  return '0.2.0'
}

export const register: Register = (on, options) => {
  const str = (v: unknown) => (v ? String(v) : '')
  const numOpt = (v: unknown): number | undefined => {
    if (typeof v === 'number' && Number.isFinite(v)) return v
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v)
      if (Number.isFinite(n)) return n
    }
    return undefined
  }
  const runnerOpt = str(options.runner)
  const ctxTok = numOpt(options.context_tokens)
  const pctOpt = numOpt(options.compact_at_pct)
  const retOpt = numOpt(options.retention_days)
  const retentionDays = retOpt !== undefined && retOpt >= 0 ? retOpt : DEFAULT_RETENTION_DAYS
  const config: Settings = {
    baseUrl: str(options.base_url),
    apiKey: str(options.api_key).trim(),
    model: str(options.model),
    endpointsFile: str(options.endpoints_file),
    retentionDays,
    ...(runnerOpt ? { runner: runnerOpt as RunnerKind } : {}),
    ...(ctxTok !== undefined && ctxTok > 0 ? { contextTokens: ctxTok } : {}),
    ...(pctOpt !== undefined && pctOpt > 0 && pctOpt <= 100 ? { compactAtPct: pctOpt } : {}),
  }

  // Per-conversation in-memory approvals for 'ask' verdicts; never persisted or shared across conversations.
  const conversationApprovals = new Set<string>()
  // One-shot bridge so a user-approved $.ui.ask decision applies only to this plugin's matching $.tool.call.
  const pendingApprovedCalls = new Map<string, number>()
  const canonicalPendingKey = (tool: string, input: unknown): string => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return tool + ':' + JSON.stringify(input)
    const rec = input as Record<string, unknown>
    const ordered: Record<string, unknown> = {}
    for (const k of Object.keys(rec).sort()) ordered[k] = rec[k]
    return tool + ':' + JSON.stringify(ordered)
  }
  const activeCalls = new Map<string, { id: string; saved: boolean; filesChanged: FileChange[] }>()

  const formatCallSuffix = (state: { id: string; saved: boolean; filesChanged: FileChange[] } | undefined): string => {
    if (!state) return ''
    const parts: string[] = []
    if (state.filesChanged.length > 0) parts.push('files_changed: ' + JSON.stringify(state.filesChanged))
    if (state.saved) parts.push('mutualist_id ' + state.id)
    return parts.length ? ' (' + parts.join('; ') + ')' : ''
  }

  on('config.set', { key: 'mutualist.base_url' }, (_$, e, next) => {
    if (typeof e.value === 'string' && e.value !== '' && !validateBaseUrl(e.value)) {
      return { deny: 'mutualist: base_url must start with http:// or https://' }
    }
    return next(e)
  }).catch((_$, e, next) => (next.called ? next(e) : { deny: 'mutualist: invalid base_url' }))

  on('tool.check', async ($, e, next) => {
    const verdict = await next(e)
    if (
      e.tool_use_id
      && next.origin.plugin === $.plugin.name
      && verdict.decision === 'ask'
      && e.ceiling !== 'deny'
      && verdict.ceiling !== 'deny'
    ) {
      const k = canonicalPendingKey(e.tool, e.input)
      const count = pendingApprovedCalls.get(k) ?? 0
      if (count > 0) {
        if (count === 1) pendingApprovedCalls.delete(k)
        else pendingApprovedCalls.set(k, count - 1)
        return { decision: 'allow' }
      }
    }
    return verdict
  }).catch((_$, _e, next) => (next.called ? undefined : { decision: 'deny' }))

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    const env = await $.process.hookEnv().catch(() => undefined)
    const dataDir = env?.CLAUDE_PLUGIN_DATA
    if (dataDir && retentionDays > 0) {
      await pruneExpiredData(
        {
          dataDir,
          listDir: p => $.fs.list(p),
          removeFile: p => $.fs.remove(p),
        },
        retentionDays,
      ).catch(() => undefined)
    }
    const pluginCtx: PluginContext = {
      pluginId: resolvePluginId($.plugin.name || 'mutualist', $.plugin.root, dataDir),
      pluginRoot: $.plugin.root,
    }
    const listed = await loadEndpoints(config, { readFile: (p: string) => $.fs.read(p) } as Deps, pluginCtx)
      .catch((err: unknown) => ({ deny: message(err) }))
    const cwd = (await $.session.cwd().catch(() => undefined)) || e.cwd || '/'
    const availableHostTools = await probeAvailableHostTools($, ALL_HOST_TOOLS, cwd)
    await $.tool.register({
      name: 'Agent', // TOOL_NAME, spelled as a literal for validate
      description: buildToolDescription(config, listed, { usesHostTools: true, availableHostTools }),
      isDeferred: false,
      isDestructive: true,
      runsCode: true,
      inputSchema: INPUT_SCHEMA,
    })
    await $.tool.register({
      name: 'Doctor', // DOCTOR_TOOL_NAME, spelled as a literal for validate
      description: 'Inspect mutualist plugin configuration, endpoint reachability, model list, optional 1-token model probe, inner host tools, and sample permission verdicts (Read, Edit, Bash). Never exposes API keys.',
      isDeferred: true,
      isReadOnly: true,
      inputSchema: DOCTOR_INPUT_SCHEMA,
    })
    return started
  })

  on('tool.run', { tool: 'mcp__mutualist__Doctor' }, async ($, e) => {
    const ev = e as unknown as { probe_model?: unknown }
    const probeModel = ev.probe_model === true
    const env = await $.process.hookEnv().catch(() => undefined)
    const dataDir = env?.CLAUDE_PLUGIN_DATA ?? ''
    const cwd = (await $.session.cwd().catch(() => undefined)) || '/'
    const pluginCtx: PluginContext = {
      pluginId: resolvePluginId($.plugin.name || 'mutualist', $.plugin.root, dataDir),
      pluginRoot: $.plugin.root,
    }
    const version = await readPluginVersion($)
    const availHost = await probeAvailableHostTools($, ALL_HOST_TOOLS, cwd)
    const sampleVerdict = async (tool: 'Read' | 'Edit' | 'Bash'): Promise<DoctorPermissionVerdict> => {
      try {
        const res = await $.tool.check({ tool, input: minimalProbeInput(tool, cwd) })
        return { decision: res.decision, ...(res.reason ? { reason: res.reason } : {}) }
      } catch (err) {
        return { decision: 'unavailable', reason: message(err) }
      }
    }
    const [readV, editV, bashV] = await Promise.all([
      sampleVerdict('Read'),
      sampleVerdict('Edit'),
      sampleVerdict('Bash'),
    ])
    const deps: Deps = {
      fetch: async (url, init) => {
        const r = await $.http.fetch(url, {
          method: init.method,
          headers: init.headers,
          ...(init.method !== 'GET' && init.body !== undefined ? { body: init.body } : {}),
          timeoutMs: init.timeoutMs,
        })
        return { status: r.status, ok: r.ok, headers: r.headers, text: r.text }
      },
      sleep: ms => $.clock.sleep(ms),
      readFile: p => $.fs.read(p),
      writeFile: (p, t) => $.fs.write(p, t),
      exec: async () => ({ exitCode: 1, stdout: '', stderr: 'disabled' }),
      execArgv: async (argv, opts) => {
        try {
          const r = await $.process.run(argv, { cwd: opts.cwd, timeoutMs: opts.timeoutMs })
          return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr }
        } catch (err) {
          const msg = message(err)
          return { exitCode: -1, stdout: '', stderr: msg, spawnError: isSpawnErrMsg(msg) }
        }
      },
      newId: () => crypto.randomUUID(),
      dataDir,
      sessionCwd: cwd,
    }
    const report = await runDoctor({ probe_model: probeModel }, config, deps, pluginCtx, {
      version,
      availableTools: [...availHost, 'ask_caller'],
      permissionSample: { Read: readV, Edit: editV, Bash: bashV },
    })
    return { result: JSON.stringify(report) }
  }).catch(() => ({ deny: 'mutualist: Doctor check failed or ran past its time budget' }))

  on('tool.run', { tool: 'mcp__mutualist__Agent' }, async ($, e, next) => {
    const ev = e as unknown as {
      tool_use_id?: unknown
      prompt?: unknown
      mutualist_id?: unknown
      continue?: unknown
      model?: unknown
      cwd?: unknown
      write_root?: unknown
      mode?: unknown
      reasoning?: unknown
      max_output_tokens?: unknown
      max_steps?: unknown
      timeout_s?: unknown
      verify?: unknown
    }
    const tuKey = typeof ev.tool_use_id === 'string' ? ev.tool_use_id : ''
    const validInputId = typeof ev.mutualist_id === 'string' && ID_PATTERN.test(ev.mutualist_id) ? ev.mutualist_id : undefined
    const activeId = validInputId ?? crypto.randomUUID()
    if (tuKey) {
      if (activeCalls.size > 100) activeCalls.clear()
      activeCalls.set(tuKey, { id: activeId, saved: Boolean(validInputId), filesChanged: [] })
    }
    try {
      const dataDir = (await $.process.hookEnv()).CLAUDE_PLUGIN_DATA
      if (!dataDir) {
        if (tuKey) activeCalls.delete(tuKey)
        return { deny: 'mutualist: CLAUDE_PLUGIN_DATA is not set' }
      }
      const pluginCtx: PluginContext = {
        pluginId: resolvePluginId($.plugin.name || 'mutualist', $.plugin.root, dataDir),
        pluginRoot: $.plugin.root,
      }
      const signal = next.signal
      const sessionCwd = await $.session.cwd()
      const {
        prompt,
        mutualist_id,
        continue: cont,
        model,
        cwd,
        write_root,
        mode,
        reasoning,
        max_output_tokens,
        max_steps,
        timeout_s,
        verify,
      } = ev as unknown as AgentInput
      const effectiveCwd = typeof cwd === 'string' && cwd !== ''
        ? resolvePath(sessionCwd, cwd)
        : sessionCwd

      const knownKeys = [config.apiKey]
      if (mutualist_id === undefined || validInputId !== undefined) {
        const listedForKeys = await loadEndpoints(config, { readFile: (p: string) => $.fs.read(p) } as Deps, pluginCtx).catch(() => undefined)
        if (listedForKeys && 'endpoints' in listedForKeys) knownKeys.push(...listedForKeys.endpoints.map(x => x.apiKey))
      }

      const envContext = await readEnvContext($, effectiveCwd)

      const realPath = async (targetPath: string): Promise<string | undefined> => {
        const norm = resolvePath(sessionCwd, targetPath)
        const segments: string[] = []
        let cur = norm
        while (true) {
          try {
            const st = await $.fs.stat(cur, { resolve: true })
            if (!st.realPath) return undefined
            const base = st.realPath === '/' ? '' : st.realPath.replace(/\/+$/, '')
            return segments.length ? `${base}/${segments.join('/')}` : (st.realPath || '/')
          } catch (err) {
            const msg = message(err)
            if (!/ENOENT|not found|no such file/i.test(msg)) return undefined
            if (cur === '/') return undefined
            const slash = cur.lastIndexOf('/')
            const seg = cur.slice(slash + 1)
            if (!seg || seg === '.' || seg === '..') return undefined
            segments.unshift(seg)
            cur = slash <= 0 ? '/' : cur.slice(0, slash)
          }
        }
      }

      const fileExists = async (targetPath: string): Promise<boolean> => {
        const norm = resolvePath(sessionCwd, targetPath)
        try {
          return await $.fs.exists(norm)
        } catch {
          return true // fail closed if fs.exists is refused
        }
      }

      const promptAskConsent = async (
        cacheKey: string,
        question: string,
        denyLabel: string,
        reason?: string,
      ): Promise<{ ok: true } | { ok: false; text: string }> => {
        if (conversationApprovals.has(cacheKey)) return { ok: true }
        let choice: string
        try {
          choice = await $.ui.ask(question, ['Allow once', 'Allow for this conversation', 'Deny'])
        } catch {
          return {
            ok: false,
            text: `error: ${denyLabel} requires permission approval (ask)${reason ? ': ' + reason : ''}; user prompt dismissed or unavailable`,
          }
        }
        if (choice === 'Allow for this conversation') {
          conversationApprovals.add(cacheKey)
          return { ok: true }
        }
        if (choice === 'Allow once') return { ok: true }
        return {
          ok: false,
          text: `error: ${denyLabel} denied by user (${choice || 'dismissed'})${reason ? ': ' + reason : ''}`,
        }
      }

      const checkRunnerPermission = async (
        runner: 'opencode' | 'pi',
        argv: string[],
        opts: { cwd: string; mode: 'read_only' | 'write'; conversationId: string },
      ): Promise<{ allowed: true } | { allowed: false; reason: string }> => {
        const cmdDisplay = redact(formatArgvForCheck(argv), knownKeys)
        const chk = await $.tool.check({ tool: 'Bash', input: { command: cmdDisplay } })
        if (chk.decision === 'allow') return { allowed: true }
        if (chk.decision === 'ask') {
          const safeCmd = cmdDisplay.slice(0, 140)
          const cacheKey = `${opts.conversationId || activeId}:runner:${runner}:${opts.mode}`
          const askRes = await promptAskConsent(
            cacheKey,
            `Allow mutualist ${runner} runner (${opts.mode}): ${safeCmd}?`,
            `runner ${runner}`,
            chk.reason,
          )
          if (askRes.ok) return { allowed: true }
          return { allowed: false, reason: askRes.text }
        }
        return {
          allowed: false,
          reason: `error: runner ${runner} denied by permission policy${chk.reason ? ': ' + chk.reason : ''}`,
        }
      }

      const execHostTool = async (
        name: string,
        input: Record<string, unknown>,
        opts?: { outsideWriteRoot?: boolean; conversationId?: string; checkCommand?: string },
      ): Promise<{ text: string; ok: boolean }> => {
        const picked = pickHostToolArgs(name, input)
        if ('error' in picked) return { text: picked.error, ok: false }
        const resolved = picked.args
        for (const k of ['file_path', 'path'] as const) {
          const v = resolved[k]
          if (typeof v === 'string' && v !== '') {
            resolved[k] = resolvePath(effectiveCwd, v)
          }
        }
        const checkInput = name === 'Bash' && opts?.checkCommand !== undefined
          ? { ...resolved, command: opts.checkCommand }
          : resolved
        const chk = await $.tool.check({ tool: name, input: checkInput })
        let approvedViaAsk = false
        if (chk.decision === 'ask') {
          if (name === 'Read' && opts?.outsideWriteRoot) {
            return {
              text: `error: tool ${name} requires permission approval (ask)${chk.reason ? ': ' + chk.reason : ''} (Read outside write_root requires explicit allow)`,
              ok: false,
            }
          }
          const convId = opts?.conversationId ?? activeId
          const cacheKey = `${convId}:${name}`
          const targetRaw = name === 'Bash'
            ? String(checkInput.command ?? '')
            : String(resolved.file_path ?? resolved.path ?? resolved.pattern ?? '')
          const safeTarget = redact(targetRaw, knownKeys).slice(0, 140)
          const askRes = await promptAskConsent(
            cacheKey,
            `Allow mutualist ${name}${safeTarget ? ': ' + safeTarget : ''}?`,
            `tool ${name}`,
            chk.reason,
          )
          if (!askRes.ok) return { text: askRes.text, ok: false }
          approvedViaAsk = true
        } else if (chk.decision !== 'allow') {
          return {
            text: `error: tool ${name} denied by permission policy${chk.reason ? ': ' + chk.reason : ''}`,
            ok: false,
          }
        }

        const pKey = approvedViaAsk ? canonicalPendingKey(name, resolved) : ''
        if (approvedViaAsk) pendingApprovedCalls.set(pKey, (pendingApprovedCalls.get(pKey) ?? 0) + 1)
        let res: Awaited<ReturnType<typeof $.tool.call>>
        try {
          res = await $.tool.call({ ...resolved, tool: name } as ToolCallArgs)
        } finally {
          if (approvedViaAsk) {
            const rem = pendingApprovedCalls.get(pKey) ?? 0
            if (rem <= 1) pendingApprovedCalls.delete(pKey)
            else pendingApprovedCalls.set(pKey, rem - 1)
          }
        }
        if ('deny' in res && typeof res.deny === 'string') {
          return { text: `error: tool ${name} denied: ${res.deny}`, ok: false }
        }
        if ('isError' in res && res.isError) {
          const detail = typeof res.text === 'string'
            ? res.text
            : typeof res.result === 'string'
              ? res.result
              : JSON.stringify(res.result ?? 'tool failed')
          return { text: detail.toLowerCase().startsWith('error') ? detail : `error: ${detail}`, ok: false }
        }
        return { text: extractCallText(res), ok: true }
      }

      const deps: Deps = {
        fetch: async (url, init) => {
          const r = await $.http.fetch(url, {
            method: init.method,
            headers: init.headers,
            ...(init.method !== 'GET' && init.body !== undefined ? { body: init.body } : {}),
            timeoutMs: init.timeoutMs,
          })
          return { status: r.status, ok: r.ok, headers: r.headers, text: r.text }
        },
        fetchStream: (url, init) => {
          const stream = $.http.stream(
            url,
            {
              method: init.method,
              headers: init.headers,
              ...(init.body !== undefined ? { body: init.body } : {}),
              timeoutMs: init.timeoutMs,
            },
            { signal },
          )
          const resultPromise = stream.result.then(r => ({ status: r.status, ok: r.ok, headers: r.headers, text: r.text }))
          resultPromise.catch(() => {})
          async function* chunks(): AsyncIterable<string> {
            for await (const chunk of stream) {
              if (chunk.text !== undefined) yield chunk.text
              else if (chunk.base64 !== undefined) yield decodeBase64Utf8(chunk.base64)
            }
          }
          const iter = chunks()
          return {
            [Symbol.asyncIterator]: () => iter[Symbol.asyncIterator](),
            result: resultPromise,
          }
        },
        // An abort ends the wait; the core then sees signal.aborted and sends nothing more.
        sleep: ms => $.clock.sleep(ms, { signal }).catch(err => { if (!signal.aborted) throw err }),
        readFile: path => $.fs.read(path),
        writeFile: (path, text) => $.fs.write(path, text), // creates missing folders
        fileExists,
        realPath,
        listDir: path => $.fs.list(path),
        removeFile: path => $.fs.remove(path),
        exec: async () => {
          throw new Error('portable bash -c fallback is disabled on Claude Code')
        },
        execArgv: async (argv, opts) => {
          try {
            const r = await $.process.run(argv, { cwd: opts.cwd, timeoutMs: opts.timeoutMs })
            return {
              exitCode: r.exitCode,
              stdout: r.stdout,
              stderr: r.stderr,
              stdoutTruncated: r.isStdoutTruncated,
              stderrTruncated: r.isStderrTruncated,
            }
          } catch (err) {
            const msg = message(err)
            return { exitCode: -1, stdout: '', stderr: msg, spawnError: isSpawnErrMsg(msg) }
          }
        },
        probeHostTools: tools => probeAvailableHostTools($, tools, effectiveCwd),
        execHostTool,
        callHostTool: async (name, input) => (await execHostTool(name, input)).text,
        checkRunnerPermission,
        envContext,
        onConversationUpdate: info => {
          if (!tuKey) return
          activeCalls.set(tuKey, { id: info.id, saved: info.saved, filesChanged: info.filesChanged })
        },
        newId: () => activeId,
        dataDir,
        sessionCwd,
        signal,
      }
      const result = await runAgent(
        {
          prompt,
          mutualist_id,
          continue: cont,
          model,
          cwd,
          write_root,
          mode,
          reasoning,
          max_output_tokens,
          max_steps,
          timeout_s,
          verify,
        },
        config,
        deps,
        pluginCtx,
      )
      if (tuKey) activeCalls.delete(tuKey)
      return result
    } catch (err) {
      // A hook that throws is skipped by the engine: answer with the error instead, never with a key of any endpoint.
      const state = tuKey ? activeCalls.get(tuKey) : undefined
      if (tuKey) activeCalls.delete(tuKey)
      const keys = [config.apiKey]
      const listed = await loadEndpoints(config, { readFile: (p: string) => $.fs.read(p) } as Deps).catch(() => undefined)
      if (listed && 'endpoints' in listed) keys.push(...listed.endpoints.map(x => x.apiKey))
      return { deny: redact('mutualist: ' + String(err) + formatCallSuffix(state), keys) }
    }
  }).catch((_$, e) => {
    const ev = e as unknown as { tool_use_id?: unknown; mutualist_id?: unknown }
    const tuKey = typeof ev.tool_use_id === 'string' ? ev.tool_use_id : ''
    const state = tuKey ? activeCalls.get(tuKey) : undefined
    if (tuKey) activeCalls.delete(tuKey)
    const fallbackId = !state && typeof ev.mutualist_id === 'string' && ID_PATTERN.test(ev.mutualist_id)
      ? ` (mutualist_id ${ev.mutualist_id})`
      : ''
    return { deny: 'mutualist: the tool call failed or ran past its time budget' + (formatCallSuffix(state) || fallbackId) }
  })
}
