import type { CommandRunResult, EngineInterface, Register, ToolCallArgs } from 'claude-code'
import { DEFAULT_MAX_CONCURRENT, DEFAULT_RETENTION_DAYS, DOCTOR_INPUT_SCHEMA, ID_PATTERN, INPUT_SCHEMA, MAX_ASK_PREVIEW_CHARS } from '../../core/contract'
import type {
  AgentInput,
  Deps,
  DoctorPermissionVerdict,
  EnvContext,
  ExecResult,
  FileChange,
  Settings,
} from '../../core/contract'
import { createSemaphore, SemaphoreAbortError } from '../../core/concurrency'
import { runDoctor } from '../../core/doctor'
import {
  buildToolDescription,
  discoverContextTokens,
  loadEndpointList,
  parseSnapshotIgnore,
  redact,
  validateBaseUrl,
} from '../../core/endpoints'
import type { HostText, PluginContext } from '../../core/endpoints'
import { pruneExpiredData } from '../../core/history'
import { runAgent } from '../../core/loop'
import { settingsFromOptions } from '../../core/settings'
import { hasKeyOption, maskKeyOptions, runSourceCommand } from '../../core/source-command'
import type { SourceCommandEnv } from '../../core/source-command'
import { pickHostToolArgs, realPathOf, resolvePath } from '../../core/tools'
import { MUTUALIST_VERSION } from '../../core/version'

// Claude Code adapter: registers Agent and deferred Doctor tools and serves calls with the core over $.
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))
const T14_ANSWER: CommandRunResult = {
  text: 'mutualist: /mutualist:source failed',
  isTextDisplayOnly: true,
  exitCode: 1,
}

async function readConfigDir($: EngineInterface): Promise<string | undefined> {
  try {
    const xdg = await $.env.get("XDG_CONFIG_HOME")
    if (typeof xdg === 'string' && xdg.startsWith('/')) {
      const base = xdg.replace(/\/+$/, '') || '/'
      return (base === '/' ? '' : base) + '/mutualist'
    }
    const home = await $.env.get("HOME")
    if (typeof home === 'string' && home.startsWith('/')) {
      const base = home.replace(/\/+$/, '') || '/'
      return (base === '/' ? '' : base) + '/.config/mutualist'
    }
  } catch { /* missing $.env or denied env.get -> no shared file */ }
  return undefined
}

async function listEndpoints(
  $: EngineInterface,
  config: Settings,
  pluginCtx: PluginContext,
) {
  try {
    return await loadEndpointList(
      config,
      {
        readFile: (p: string) => $.fs.read(p),
        endpointsFileExists: (p: string) => $.fs.exists(p).catch(() => false),
      } as Deps,
      pluginCtx,
    )
  } catch (err) {
    return { deny: message(err), endpointsFile: { source: 'none' as const } }
  }
}
const ALL_HOST_TOOLS = ['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash'] as const
const DOCTOR_BASH_SAMPLE_CMD = "python3 -c 'print(1)'"
const isSpawnErrMsg = (msg: string) => /\b(ENOENT|EACCES|EPERM|EISDIR|ENOEXEC|ENOTDIR|spawn)\b|cannot start|not found/i.test(msg)
const isSandboxUnavailableErrMsg = (msg: string) => /sandbox.*(off|not available|unavailable|disabled)|the sandbox is off/i.test(msg)

function decodeBase64Utf8(b64: string): string {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new TextDecoder().decode(bytes)
}

export function claudeCodeHostText(pluginId: string | undefined): HostText {
  const isInline = pluginId?.endsWith('@inline')
  const noEndpointHint = isInline
    ? ` (loaded via --plugin-dir; options live under pluginConfigs["${pluginId}"] separately from installed marketplace plugins such as mutualist@mutualist-local or mutualist@junk-drawer)`
    : pluginId
      ? ` (options live under pluginConfigs["${pluginId}"] via /plugin or /config; --plugin-dir loads as mutualist@inline with separate empty options)`
      : ''
  return {
    settingsName: '/config',
    noEndpointHint,
    commandName: '/mutualist:source',
    reloadHint: 'The next Agent call uses it; the Agent tool description shows it after /reload-plugins or in a new session.',
  }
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

function createCheckRunnerPermission(
  $: EngineInterface,
  knownKeys: readonly string[],
): NonNullable<Deps['checkRunnerPermission']> {
  return async (runner, argv, opts) => {
    const cmdDisplay = redact(formatArgvForCheck(argv), [...knownKeys])
    const chk = await $.tool.check({ tool: 'Bash', input: { command: cmdDisplay } })
    if (chk.decision === 'allow') return { allowed: true }
    if (chk.decision === 'ask') {
      if (cmdDisplay.length > MAX_ASK_PREVIEW_CHARS) {
        return {
          allowed: false,
          reason: `error: runner ${runner} refused: command exceeds safe approval preview length (${cmdDisplay.length} > ${MAX_ASK_PREVIEW_CHARS} chars)`,
        }
      }
      const unsandboxedTag = opts.unsandboxed ? ' [UNSANDBOXED]' : ''
      const question = `Allow mutualist ${runner} runner (${opts.mode}, allow once only)${unsandboxedTag}: ${cmdDisplay}?`
      let choice: string
      try {
        // N6: CLI runners NEVER cache conversation approval — Allow once or Deny only.
        choice = await $.ui.ask(question, ['Allow once', 'Deny'])
      } catch {
        return {
          allowed: false,
          reason: `error: runner ${runner} requires permission approval (ask)${chk.reason ? ': ' + chk.reason : ''}; user prompt dismissed or unavailable`,
        }
      }
      if (choice === 'Allow once') return { allowed: true }
      return {
        allowed: false,
        reason: `error: runner ${runner} denied by user (${choice || 'dismissed'})${chk.reason ? ': ' + chk.reason : ''}`,
      }
    }
    return {
      allowed: false,
      reason: `error: runner ${runner} denied by permission policy${chk.reason ? ': ' + chk.reason : ''}`,
    }
  }
}

interface SandboxState {
  isOff: () => boolean
  markOff: () => void
}

function createExecArgv(
  $: EngineInterface,
  config: Settings,
  sandboxState: SandboxState,
): NonNullable<Deps['execArgv']> {
  return async (argv, opts) => {
    const allowUnsandboxed = opts.allowUnsandboxed ?? config.allowUnsandboxedRunners ?? false
    if (sandboxState.isOff() && allowUnsandboxed) {
      try {
        const rDirect = await $.process.run(argv, { cwd: opts.cwd, timeoutMs: opts.timeoutMs })
        return {
          exitCode: rDirect.exitCode,
          stdout: rDirect.stdout,
          stderr: rDirect.stderr,
          stdoutTruncated: rDirect.isStdoutTruncated,
          stderrTruncated: rDirect.isStderrTruncated,
          ranUnsandboxed: true,
        }
      } catch (errDirect) {
        const msgDirect = message(errDirect)
        return { exitCode: -1, stdout: '', stderr: msgDirect, spawnError: isSpawnErrMsg(msgDirect), ranUnsandboxed: true }
      }
    }
    try {
      const r = await $.process.run(argv, { cwd: opts.cwd, timeoutMs: opts.timeoutMs, sandbox: true })
      return {
        exitCode: r.exitCode,
        stdout: r.stdout,
        stderr: r.stderr,
        stdoutTruncated: r.isStdoutTruncated,
        stderrTruncated: r.isStderrTruncated,
      }
    } catch (err) {
      const msg = message(err)
      if (!isSandboxUnavailableErrMsg(msg)) {
        return { exitCode: -1, stdout: '', stderr: msg, spawnError: isSpawnErrMsg(msg) }
      }
      sandboxState.markOff()
      if (!allowUnsandboxed) {
        return {
          exitCode: -1,
          stdout: '',
          stderr: `sandbox_unavailable: ${msg} (enable session sandbox or set allow_unsandboxed_runners: true)`,
          spawnError: true,
          sandboxUnavailable: true,
        }
      }
      try {
        const r2 = await $.process.run(argv, { cwd: opts.cwd, timeoutMs: opts.timeoutMs })
        return {
          exitCode: r2.exitCode,
          stdout: r2.stdout,
          stderr: r2.stderr,
          stdoutTruncated: r2.isStdoutTruncated,
          stderrTruncated: r2.isStderrTruncated,
          ranUnsandboxed: true,
        }
      } catch (err2) {
        const msg2 = message(err2)
        return { exitCode: -1, stdout: '', stderr: msg2, spawnError: isSpawnErrMsg(msg2), ranUnsandboxed: true }
      }
    }
  }
}

function doctorDeps(
  $: EngineInterface,
  config: Settings,
  sandboxState: SandboxState,
  cwd: string,
  dataDir: string,
  knownKeys: readonly string[],
): Deps {
  return {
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
    endpointsFileExists: p => $.fs.exists(p).catch(() => false),
    exec: async () => ({ exitCode: 1, stdout: '', stderr: 'disabled' }),
    execArgv: createExecArgv($, config, sandboxState),
    checkRunnerPermission: createCheckRunnerPermission($, knownKeys),
    newId: () => crypto.randomUUID(),
    dataDir,
    sessionCwd: cwd,
  }
}

export const register: Register = (on, options) => {
  const config = settingsFromOptions(options as Record<string, unknown>)
  const retentionDays = config.retentionDays ?? DEFAULT_RETENTION_DAYS
  const semaphore = createSemaphore(config.maxConcurrent ?? DEFAULT_MAX_CONCURRENT)

  // Per-conversation in-memory approvals for 'ask' verdicts and per-session sandbox state.
  let sandboxKnownOff = false
  const sandboxState: SandboxState = {
    isOff: () => sandboxKnownOff,
    markOff: () => { sandboxKnownOff = true },
  }
  const conversationApprovals = new Set<string>()
  const activeCalls = new Map<string, { id: string; saved: boolean; filesChanged: FileChange[]; filesChangedComplete?: boolean }>()

  const formatCallSuffix = (state: { id: string; saved: boolean; filesChanged: FileChange[]; filesChangedComplete?: boolean } | undefined): string => {
    if (!state) return ''
    const parts: string[] = []
    if (state.filesChanged.length > 0) parts.push('files_changed: ' + JSON.stringify(state.filesChanged))
    if (state.filesChangedComplete === false) parts.push('files_changed_complete: false')
    if (state.saved) parts.push('mutualist_id ' + state.id)
    return parts.length ? ' (' + parts.join('; ') + ')' : ''
  }

  on('config.set', { key: 'mutualist.base_url' }, (_$, e, next) => {
    if (typeof e.value === 'string' && e.value !== '' && !validateBaseUrl(e.value)) {
      return { deny: 'mutualist: base_url must start with http:// or https://' }
    }
    return next(e)
  }).catch((_$, e, next) => (next.called ? next(e) : { deny: 'mutualist: invalid base_url' }))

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
    const configDir = await readConfigDir($)
    const pluginId = resolvePluginId($.plugin.name || 'mutualist', $.plugin.root, dataDir)
    const pluginCtx: PluginContext = {
      pluginId,
      pluginRoot: $.plugin.root,
      ...(configDir !== undefined ? { configDir } : {}),
      hostText: claudeCodeHostText(pluginId),
    }
    const listed = await listEndpoints($, config, pluginCtx)
    const cwd = (await $.session.cwd().catch(() => undefined)) || e.cwd || '/'
    const availableHostTools = await probeAvailableHostTools($, ALL_HOST_TOOLS, cwd)
    await $.tool.register({
      name: 'Agent', // TOOL_NAME, spelled as a literal for validate
      description: buildToolDescription(config, listed, { usesHostTools: true, availableHostTools }, listed),
      isDeferred: false,
      isConcurrencySafe: true,
      isDestructive: true,
      runsCode: true,
      inputSchema: INPUT_SCHEMA,
    })
    await $.tool.register({
      name: 'Doctor', // DOCTOR_TOOL_NAME, spelled as a literal for validate
      description: 'Inspect mutualist configuration (all endpoints, or one with the endpoint input), endpoint reachability (GET /models, optional 1-token POST), gated CLI runner --version checks, available host tools, missing required/optional tools, and sample permission verdicts (Read, Edit, Bash). Never exposes API keys.',
      isDeferred: true,
      inputSchema: DOCTOR_INPUT_SCHEMA,
    })
    return started
  })

  on('tool.run', { tool: 'mcp__mutualist__Doctor' }, async ($, e) => {
    const ev = e as unknown as { probe_model?: unknown; endpoint?: unknown }
    const probeModel = ev.probe_model === true
    const endpointFilter = typeof ev.endpoint === 'string' ? ev.endpoint : undefined
    const env = await $.process.hookEnv().catch(() => undefined)
    const dataDir = env?.CLAUDE_PLUGIN_DATA ?? ''
    const cwd = (await $.session.cwd().catch(() => undefined)) || '/'
    const configDir = await readConfigDir($)
    const pluginId = resolvePluginId($.plugin.name || 'mutualist', $.plugin.root, dataDir)
    const pluginCtx: PluginContext = {
      pluginId,
      pluginRoot: $.plugin.root,
      ...(configDir !== undefined ? { configDir } : {}),
      hostText: claudeCodeHostText(pluginId),
    }
    const version = MUTUALIST_VERSION
    const availHost = await probeAvailableHostTools($, ALL_HOST_TOOLS, cwd)
    const doctorKnownKeys = [config.apiKey]
    const listedKeys = await listEndpoints($, config, pluginCtx)
    if ('endpoints' in listedKeys) doctorKnownKeys.push(...listedKeys.endpoints.map(x => x.apiKey))

    const sampleVerdict = async (tool: 'Read' | 'Edit' | 'Bash'): Promise<DoctorPermissionVerdict> => {
      const probeInput = tool === 'Bash' ? { command: DOCTOR_BASH_SAMPLE_CMD } : minimalProbeInput(tool, cwd)
      const sample = tool === 'Bash' ? DOCTOR_BASH_SAMPLE_CMD : String(probeInput.file_path ?? '')
      try {
        const res = await $.tool.check({ tool, input: probeInput })
        return { decision: res.decision, ...(res.reason ? { reason: res.reason } : {}), sample }
      } catch (err) {
        return { decision: 'unavailable', reason: message(err), sample }
      }
    }
    const [readV, editV, bashV] = await Promise.all([
      sampleVerdict('Read'),
      sampleVerdict('Edit'),
      sampleVerdict('Bash'),
    ])
    const deps = doctorDeps($, config, sandboxState, cwd, dataDir, doctorKnownKeys)
    const report = await runDoctor({ probe_model: probeModel, ...(endpointFilter !== undefined ? { endpoint: endpointFilter } : {}) }, config, deps, pluginCtx, {
      version,
      availableTools: [...availHost, 'ask_caller'],
      permissionSample: { Read: readV, Edit: editV, Bash: bashV },
    })
    return { result: JSON.stringify(report) }
  }).catch(() => ({ deny: 'mutualist: Doctor check failed or ran past its time budget' }))

  on('command.run', ($, e, next) =>
    next(e.command === 'mutualist:source' && hasKeyOption(e.args)
      ? { ...e, args: maskKeyOptions(e.args) }
      : e),
  ).catch(($, e, next) =>
    e.command !== 'mutualist:source' || next.called ? next(e) : T14_ANSWER)

  on('command.run', { command: 'mutualist:source' }, async ($, e) => {
    const configDir = await readConfigDir($)
    const env = await $.process.hookEnv().catch(() => undefined)
    const dataDir = env?.CLAUDE_PLUGIN_DATA ?? ''
    const cwd = (await $.session.cwd().catch(() => undefined)) || '/'
    const pluginId = resolvePluginId($.plugin.name || 'mutualist', $.plugin.root, dataDir)
    const pluginCtx: PluginContext = {
      pluginId,
      pluginRoot: $.plugin.root,
      ...(configDir !== undefined ? { configDir } : {}),
      hostText: claudeCodeHostText(pluginId),
    }
    const deps: Deps = {
      dataDir,
      sessionCwd: cwd,
      readFile: p => $.fs.read(p),
      writeFile: (p, t) => $.fs.write(p, t),
      renameFile: (a, b) => $.fs.rename(a, b),
      removeFile: p => $.fs.remove(p),
      fileExists: p => $.fs.exists(p),
      statFile: (path, o) =>
        (o?.resolve !== undefined ? $.fs.stat(path, { resolve: o.resolve }) : $.fs.stat(path)),
      listDir: p => $.fs.list(p),
      newId: () => crypto.randomUUID(),
      fetch: () => Promise.reject(new Error('no network in /mutualist:source')),
      sleep: ms => $.clock.sleep(ms),
      exec: () => Promise.reject(new Error('no exec in /mutualist:source')),
    }
    const commandEnv: SourceCommandEnv = {
      settings: config,
      ...(configDir !== undefined ? { configDir } : {}),
      hostText: pluginCtx.hostText,
      byPerson: e.origin?.kind === 'composer' || e.origin?.kind === 'bridge',
      deps,
      doctor: async input => {
        const version = MUTUALIST_VERSION
        const keys = [config.apiKey]
        const listed = await listEndpoints($, config, pluginCtx)
        if ('endpoints' in listed) keys.push(...listed.endpoints.map(x => x.apiKey))
        const docDeps = doctorDeps($, config, sandboxState, cwd, dataDir, keys)
        const u: DoctorPermissionVerdict = { decision: 'unavailable', reason: 'not checked by /mutualist:source test' }
        return runDoctor(input, config, docDeps, pluginCtx, {
          version,
          availableTools: [],
          permissionSample: { Read: u, Edit: u, Bash: u },
        })
      },
    }
    const res = await runSourceCommand(e.args, commandEnv)
    return {
      text: res.text,
      isTextDisplayOnly: true,
      ...(res.failed ? { exitCode: 1 } : {}),
    }
  }).catch(() => T14_ANSWER)

  on('tool.run', { tool: 'mcp__mutualist__Agent' }, async ($, e, next) => {
    const ev = e as unknown as {
      tool_use_id?: unknown
      prompt?: unknown
      mutualist_id?: unknown
      continue?: unknown
      endpoint?: unknown
      model?: unknown
      cwd?: unknown
      write_root?: unknown
      mode?: unknown
      reasoning?: unknown
      allow_questions?: unknown
      max_output_tokens?: unknown
      max_steps?: unknown
      timeout_s?: unknown
      verify?: unknown
      verify_retries?: unknown
      report_path?: unknown
      hooks?: unknown
      instructions?: unknown
      skills?: unknown
    }
    const tuKey = typeof ev.tool_use_id === 'string' ? ev.tool_use_id : ''
    const validInputId = typeof ev.mutualist_id === 'string' && ID_PATTERN.test(ev.mutualist_id) ? ev.mutualist_id : undefined
    const activeId = validInputId ?? crypto.randomUUID()
    const signal = next.signal
    let release: (() => void) | undefined
    try {
      release = await semaphore.acquire(signal)
      if (signal?.aborted) {
        return {
          deny: JSON.stringify({
            kind: 'aborted',
            retryable: false,
            ...(validInputId ? { mutualist_id: validInputId } : {}),
            message: 'interrupted: the call was aborted while waiting for a concurrency slot',
          }),
        }
      }
      if (tuKey) {
        if (activeCalls.size > 100) activeCalls.clear()
        activeCalls.set(tuKey, { id: activeId, saved: Boolean(validInputId), filesChanged: [] })
      }
      const dataDir = (await $.process.hookEnv()).CLAUDE_PLUGIN_DATA
      if (!dataDir) {
        if (tuKey) activeCalls.delete(tuKey)
        return { deny: 'mutualist: CLAUDE_PLUGIN_DATA is not set' }
      }
      const configDir = await readConfigDir($)
      const pluginId = resolvePluginId($.plugin.name || 'mutualist', $.plugin.root, dataDir)
      const pluginCtx: PluginContext = {
        pluginId,
        pluginRoot: $.plugin.root,
        ...(configDir !== undefined ? { configDir } : {}),
        hostText: claudeCodeHostText(pluginId),
      }
      const sessionCwd = await $.session.cwd()
      const homeEnv = await Promise.resolve().then(() => $.env.get('HOME')).catch(() => undefined) // MUT-15: ~/.claude/skills
      const {
        prompt,
        mutualist_id,
        continue: cont,
        endpoint,
        model,
        cwd,
        write_root,
        mode,
        reasoning,
        allow_questions,
        max_output_tokens,
        max_steps,
        timeout_s,
        verify,
        verify_retries,
        report_path,
        hooks,
        instructions,
        skills,
      } = ev as unknown as AgentInput
      const effectiveCwd = typeof cwd === 'string' && cwd !== ''
        ? resolvePath(sessionCwd, cwd)
        : sessionCwd

      const knownKeys = [config.apiKey]
      if (mutualist_id === undefined || validInputId !== undefined) {
        const listedForKeys = await listEndpoints($, config, pluginCtx)
        if ('endpoints' in listedForKeys) knownKeys.push(...listedForKeys.endpoints.map(x => x.apiKey))
      }

      const envContext = await readEnvContext($, effectiveCwd)

      const realPath = (targetPath: string) =>
        realPathOf((p, o) => (o?.resolve !== undefined ? $.fs.stat(p, { resolve: o.resolve }) : $.fs.stat(p)), sessionCwd, targetPath)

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
        allowConvOption: string,
        denyLabel: string,
        reason?: string,
      ): Promise<{ ok: true } | { ok: false; text: string }> => {
        if (conversationApprovals.has(cacheKey)) return { ok: true }
        let choice: string
        try {
          choice = await $.ui.ask(question, ['Allow once', allowConvOption, 'Deny'])
        } catch {
          return {
            ok: false,
            text: `error: ${denyLabel} requires permission approval (ask)${reason ? ': ' + reason : ''}; user prompt dismissed or unavailable`,
          }
        }
        if (choice === allowConvOption) {
          conversationApprovals.add(cacheKey)
          return { ok: true }
        }
        if (choice === 'Allow once') return { ok: true }
        return {
          ok: false,
          text: `error: ${denyLabel} denied by user (${choice || 'dismissed'})${reason ? ': ' + reason : ''}`,
        }
      }

      const checkRunnerPermission = createCheckRunnerPermission($, knownKeys)

      const execHostTool = async (
        name: string,
        input: Record<string, unknown>,
        opts?: { outsideWriteRoot?: boolean; conversationId?: string; checkCommand?: string; cwd?: string },
      ): Promise<{ text: string; ok: boolean; denied?: boolean }> => {
        const picked = pickHostToolArgs(name, input)
        if ('error' in picked) return { text: picked.error, ok: false, denied: true }
        const resolved = picked.args
        const toolCwd = opts?.cwd ?? effectiveCwd
        for (const k of ['file_path', 'path'] as const) {
          const v = resolved[k]
          if (typeof v === 'string' && v !== '') {
            resolved[k] = resolvePath(toolCwd, v)
          }
        }
        const checkInput = name === 'Bash' && opts?.checkCommand !== undefined
          ? { ...resolved, command: opts.checkCommand }
          : resolved
        const chk = await $.tool.check({ tool: name, input: checkInput })
        if (chk.decision === 'ask') {
          if ((name === 'Read' || name === 'Grep' || name === 'Glob') && opts?.outsideWriteRoot) {
            return {
              text: `error: tool ${name} requires permission approval (ask)${chk.reason ? ': ' + chk.reason : ''} (${name} outside write_root requires explicit allow)`,
              ok: false,
              denied: true,
            }
          }
          const convId = opts?.conversationId ?? activeId
          let targetRaw: string
          if (name === 'Bash') {
            targetRaw = String(checkInput.command ?? '')
          } else if (name === 'Grep' || name === 'Glob') {
            const searchPath = String(resolved.path ?? toolCwd)
            const pat = String(resolved.pattern ?? '')
            const glob = typeof resolved.glob === 'string' && resolved.glob !== '' ? resolved.glob : ''
            targetRaw = `${searchPath} pattern=${pat}${glob ? ' glob=' + glob : ''}`
          } else {
            targetRaw = String(resolved.file_path ?? resolved.path ?? toolCwd)
          }
          const safeTarget = redact(targetRaw, knownKeys)
          if (safeTarget.length > MAX_ASK_PREVIEW_CHARS) {
            return {
              text: `error: tool ${name} refused: command/target exceeds safe approval preview length (${safeTarget.length} > ${MAX_ASK_PREVIEW_CHARS} chars)`,
              ok: false,
              denied: true,
            }
          }
          const cacheKey = name === 'Bash'
            ? `${convId}:Bash:${toolCwd}:${targetRaw}`
            : `${convId}:${name}:${targetRaw}`
          const allowOption = name === 'Bash'
            ? 'Allow this exact command for this conversation'
            : 'Allow for this target in this conversation'
          const question = name === 'Bash'
            ? `Allow mutualist Bash exact command (in ${toolCwd}): ${safeTarget}?`
            : `Allow mutualist ${name} (target: ${safeTarget})?`
          const askRes = await promptAskConsent(
            cacheKey,
            question,
            allowOption,
            `tool ${name}`,
            chk.reason,
          )
          if (!askRes.ok) return { text: askRes.text, ok: false, denied: true }
        } else if (chk.decision !== 'allow') {
          return {
            text: `error: tool ${name} denied by permission policy${chk.reason ? ': ' + chk.reason : ''}`,
            ok: false,
            denied: true,
          }
        }

        const res = await $.tool.call({ ...resolved, tool: name } as ToolCallArgs)
        if ('deny' in res && typeof res.deny === 'string') {
          return { text: `error: tool ${name} denied: ${res.deny}`, ok: false, denied: true }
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

      // hooks: "repo": a hook runs as a plain process (like a Claude Code settings hook), with a clean environment:
      // `env -i` plus PATH, HOME, locale and TMPDIR of the session and the variables the core hands over. The plugin's
      // api key and every other plugin option never reach it.
      const execHook: NonNullable<Deps['execHook']> = async (command, o) => {
        const base: string[] = []
        const vars: [string, unknown][] = [
          ['PATH', await $.env.get('PATH').catch(() => undefined)],
          ['HOME', await $.env.get('HOME').catch(() => undefined)],
          ['LANG', await $.env.get('LANG').catch(() => undefined)],
          ['LC_ALL', await $.env.get('LC_ALL').catch(() => undefined)],
          ['TMPDIR', await $.env.get('TMPDIR').catch(() => undefined)],
        ]
        for (const [k, v] of vars) if (typeof v === 'string' && v !== '') base.push(`${k}=${v}`)
        if (!base.some(a => a.startsWith('PATH='))) base.push('PATH=/usr/local/bin:/usr/bin:/bin')
        const argv = ['env', '-i', ...base, ...Object.entries(o.env).map(([k, v]) => `${k}=${v}`), 'bash', '-c', command]
        const t0 = await $.clock.now().catch(() => Date.now())
        const attempt = async (sandbox: boolean): Promise<ExecResult> => {
          const r = await $.process.run(argv, { cwd: o.cwd, timeoutMs: o.timeoutMs, stdin: o.stdin, ...(sandbox ? { sandbox: true as const } : {}) })
          return {
            exitCode: r.exitCode,
            stdout: r.stdout,
            stderr: r.stderr,
            stdoutTruncated: r.isStdoutTruncated,
            stderrTruncated: r.isStderrTruncated,
          }
        }
        try {
          // The same policy as the Bash tool: inside the session sandbox when it is on, plain when it is off or unavailable.
          if (!sandboxState.isOff()) {
            try {
              return await attempt(true)
            } catch (err) {
              if (!isSandboxUnavailableErrMsg(message(err))) throw err
              sandboxState.markOff()
            }
          }
          return await attempt(false)
        } catch (err) {
          const msg = message(err)
          const elapsed = (await $.clock.now().catch(() => Date.now())) - t0
          if (/time(d)? ?out/i.test(msg) || elapsed >= o.timeoutMs) {
            return { exitCode: -1, stdout: '', stderr: msg, timedOut: true }
          }
          return { exitCode: -1, stdout: '', stderr: msg, spawnError: true }
        }
      }

      // The one permission request of a conversation: the Bash permission path, judged for EACH command on its own (the
      // joined text is not what runs), then one request to the user with the full list when any command needs asking.
      const askHooksPermission: NonNullable<Deps['askHooksPermission']> = async (commands, o) => {
        let needAsk = false
        for (const command of commands) {
          let chk: { decision: string; reason?: string }
          try {
            chk = await $.tool.check({ tool: 'Bash', input: { command } })
          } catch (err) {
            return { allowed: false, reason: message(err) }
          }
          if (chk.decision === 'allow') continue
          if (chk.decision !== 'ask') {
            return { allowed: false, reason: `denied by permission policy${chk.reason ? ': ' + chk.reason : ''}` }
          }
          needAsk = true
        }
        if (!needAsk) return { allowed: true }
        const preview = redact(commands.map(c => '  ' + c).join('\n'), knownKeys)
        if (preview.length > MAX_ASK_PREVIEW_CHARS) {
          return { allowed: false, reason: `the hook command list exceeds the safe approval preview length (${preview.length} > ${MAX_ASK_PREVIEW_CHARS} chars)` }
        }
        const allow = 'Allow these hooks for this conversation'
        let choice: string
        try {
          choice = await $.ui.ask(
            `Allow mutualist to run these ${commands.length} repo hook command(s) from ${o.root}/.claude/settings.json and settings.local.json (in ${o.cwd})? They run for the whole conversation without a new request. A script file a command names is trusted as it is at run time: the model can edit it.\n${preview}`,
            [allow, 'Deny'],
          )
        } catch {
          return { allowed: false, reason: 'user prompt dismissed or unavailable' }
        }
        return choice === allow ? { allowed: true } : { allowed: false, reason: `denied by user (${choice || 'dismissed'})` }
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
        endpointsFileExists: p => $.fs.exists(p).catch(() => false),
        statFile: (path, opts) => (opts?.resolve !== undefined ? $.fs.stat(path, { resolve: opts.resolve }) : $.fs.stat(path)),
        realPath,
        listDir: path => $.fs.list(path),
        removeFile: path => $.fs.remove(path),
        snapshotIgnore: parseSnapshotIgnore(config.snapshotIgnore),
        exec: async () => {
          throw new Error('portable bash -c fallback is disabled on Claude Code')
        },
        execArgv: createExecArgv($, config, sandboxState),
        probeHostTools: tools => probeAvailableHostTools($, tools, effectiveCwd),
        execHostTool,
        callHostTool: async (name, input) => (await execHostTool(name, input)).text,
        checkRunnerPermission,
        execHook,
        askHooksPermission,
        discoverContextTokens: ep =>
          discoverContextTokens(
            {
              fetch: async (url, init) => {
                const r = await $.http.fetch(url, {
                  method: init.method,
                  headers: init.headers,
                  ...(init.method !== 'GET' && init.body !== undefined ? { body: init.body } : {}),
                  timeoutMs: init.timeoutMs,
                })
                return { status: r.status, ok: r.ok, headers: r.headers, text: r.text }
              },
            },
            () => $.clock.now().catch(() => Date.now()),
            ep,
          ),
        envContext,
        onConversationUpdate: info => {
          if (!tuKey) return
          activeCalls.set(tuKey, {
            id: info.id,
            saved: info.saved,
            filesChanged: info.filesChanged,
            ...(info.filesChangedComplete === false ? { filesChangedComplete: false } : {}),
          })
        },
        newId: () => activeId,
        dataDir,
        sessionCwd,
        signal,
        ...(typeof homeEnv === 'string' && homeEnv.startsWith('/') ? { homeDir: homeEnv } : {}),
      }
      const result = await runAgent(
        {
          prompt,
          mutualist_id,
          continue: cont,
          endpoint,
          model,
          cwd,
          write_root,
          mode,
          reasoning,
          allow_questions,
          max_output_tokens,
          max_steps,
          timeout_s,
          verify,
          verify_retries,
          report_path,
          hooks,
          instructions,
          skills,
        },
        config,
        deps,
        pluginCtx,
      )
      if (tuKey) activeCalls.delete(tuKey)
      return result
    } catch (err) {
      if (err instanceof SemaphoreAbortError) {
        return {
          deny: JSON.stringify({
            kind: 'aborted',
            retryable: false,
            ...(validInputId ? { mutualist_id: validInputId } : {}),
            message: err.message,
          }),
        }
      }
      // A hook that throws is skipped by the engine: answer with the error instead, never with a key of any endpoint.
      const state = tuKey ? activeCalls.get(tuKey) : undefined
      if (tuKey) activeCalls.delete(tuKey)
      const keys = [config.apiKey]
      const configDir = await readConfigDir($)
      const catchPluginId = resolvePluginId($.plugin.name || 'mutualist', $.plugin.root, undefined)
      const catchCtx: PluginContext = {
        pluginId: catchPluginId,
        pluginRoot: $.plugin.root,
        ...(configDir !== undefined ? { configDir } : {}),
        hostText: claudeCodeHostText(catchPluginId),
      }
      const listed = await listEndpoints($, config, catchCtx)
      if ('endpoints' in listed) keys.push(...listed.endpoints.map(x => x.apiKey))
      return { deny: redact('mutualist: ' + String(err) + formatCallSuffix(state), keys) }
    } finally {
      release?.()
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
