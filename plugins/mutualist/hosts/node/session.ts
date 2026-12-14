import { randomUUID } from 'node:crypto'
import { realpathSync, unlinkSync } from 'node:fs'
import { mkdir, open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_RETENTION_DAYS, ID_PATTERN } from '../../core/contract'
import type { AgentInput, Deps, Settings } from '../../core/contract'
import { runDoctor } from '../../core/doctor'
import type { PluginContext } from '../../core/endpoints'
import { loadEndpointList, redact } from '../../core/endpoints'
import { countPinnedConversations, pruneExpiredData } from '../../core/history'
import { runAgent } from '../../core/loop'
import { runSourceCommandTokens } from '../../core/source-command'
import { realPathOf } from '../../core/tools'
import { MUTUALIST_VERSION } from '../../core/version'
import { loadNodeConfig, NODE_HOST_TEXT, readConfigDir } from './config'
import { fileExistsNode, listDirNode, makeNodeDeps, removeFileNode, statFileNode } from './deps'
import { allDataDirs, dataDirFor, detectHost } from './host'
import type { HostName } from './host'
import { checkPolicy, checkWriteRootOverlap, permissionSample, policyDenyJson } from './policy'
import type { Policy } from './policy'
import { defaultHomeSecretPaths, probeSandbox } from './sandbox'

export interface CliIo {
  env: Record<string, string | undefined>
  cwd: string
  selfPath: string
  isTTY: boolean
  readStdin(): Promise<string>
  readKeyFromTty?: (prompt: string) => Promise<{ key: string } | { interrupted: true }>
}

export interface CliResult {
  stdout: string
  stderr?: string
  exitCode: 0 | 1 | 2
}

export interface PreparedSession {
  host: HostName
  dataDir: string
  configDir?: string
  home?: string
  dataDirs: string[]
  pluginRoot: string
  settings: Settings
  policy: Policy
  pluginCtx: PluginContext
}

export interface PreparedConfigError {
  host: HostName
  dataDir: string
  configDir?: string
  dataDirs: string[]
  pluginRoot: string
  configError: string
}

export type SessionOutcome =
  | PreparedSession
  | PreparedConfigError
  | { error: string; exitCode: 2 }

const PLUGIN_ROOT = realpathSync(fileURLToPath(new URL('../..', import.meta.url)))
const PRUNE_INTERVAL_MS = 86_400_000

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export async function prepareSession(io: Pick<CliIo, 'env' | 'selfPath'>): Promise<SessionOutcome> {
  const h = detectHost(io.env, io.selfPath)
  if ('error' in h) return { error: h.error, exitCode: 2 }

  const d = dataDirFor(h.host, io.env)
  if ('error' in d) return { error: d.error, exitCode: 2 }

  const configDir = readConfigDir(io.env)
  const home = typeof io.env.HOME === 'string' && io.env.HOME.startsWith('/') ? io.env.HOME : undefined
  const dataDirs = allDataDirs(io.env)

  const cfg = await loadNodeConfig(
    io.env,
    { ...(configDir !== undefined ? { configDir } : {}), dataDirs, pluginRoot: PLUGIN_ROOT },
    { readFile: p => readFile(p, 'utf8'), realPath: p => realPathOf(statFileNode, '/', p) },
  )
  if ('error' in cfg) {
    return {
      host: h.host,
      dataDir: d.dataDir,
      ...(configDir !== undefined ? { configDir } : {}),
      dataDirs,
      pluginRoot: PLUGIN_ROOT,
      configError: cfg.error,
    }
  }

  const pluginCtx: PluginContext = {
    pluginId: 'mutualist',
    pluginRoot: PLUGIN_ROOT,
    ...(configDir !== undefined ? { configDir } : {}),
    hostText: NODE_HOST_TEXT,
  }

  return {
    host: h.host,
    dataDir: d.dataDir,
    ...(configDir !== undefined ? { configDir } : {}),
    ...(home !== undefined ? { home } : {}),
    dataDirs,
    pluginRoot: PLUGIN_ROOT,
    settings: cfg.settings,
    policy: cfg.policy,
    pluginCtx,
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

async function acquireConvLock(lockPath: string, onAcquire: () => void): Promise<boolean> {
  const tryCreate = async (): Promise<boolean> => {
    try {
      const fh = await open(lockPath, 'wx', 0o600)
      onAcquire()
      try {
        await fh.writeFile(String(process.pid), 'utf8')
      } finally {
        await fh.close()
      }
      return true
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') return false
      throw err
    }
  }

  if (await tryCreate()) return true

  let lockText = ''
  try {
    lockText = await readFile(lockPath, 'utf8')
  } catch {
    lockText = ''
  }
  const trimmed = lockText.trim()
  const pid = /^[1-9][0-9]*$/.test(trimmed) ? Number(trimmed) : NaN
  if (Number.isInteger(pid) && pid > 0 && isPidAlive(pid)) {
    return false
  }
  await rm(lockPath, { force: true }).catch(() => undefined)
  return await tryCreate()
}

export async function runOnce(
  input: AgentInput,
  session: PreparedSession | PreparedConfigError,
  io: Pick<CliIo, 'cwd'>,
): Promise<CliResult> {
  const rawId = (input as { mutualist_id?: unknown }).mutualist_id
  if (rawId !== undefined && (typeof rawId !== 'string' || !ID_PATTERN.test(rawId))) {
    return {
      stdout: JSON.stringify({
        kind: 'validation',
        retryable: false,
        message: typeof rawId !== 'string' ? 'mutualist_id must be a string' : 'invalid mutualist_id',
      }) + '\n',
      exitCode: 1,
    }
  }
  const validId = typeof rawId === 'string' ? rawId : undefined

  if ('configError' in session) {
    return {
      stdout: JSON.stringify({
        kind: 'config',
        retryable: false,
        ...(validId ? { mutualist_id: validId } : {}),
        message: session.configError,
      }) + '\n',
      exitCode: 1,
    }
  }

  const { dataDir, configDir, home, dataDirs, settings, policy, pluginCtx } = session
  const keys = [settings.apiKey.trim()]
  const scrub = (s: string) => redact(s, keys)

  const readOnlyDeps = {
    readFile: (p: string) => readFile(p, 'utf8'),
    endpointsFileExists: (p: string) => stat(p).then(() => true, () => false),
  } as Deps

  try {
    const listed = await loadEndpointList(settings, readOnlyDeps, pluginCtx)
    if ('endpoints' in listed) keys.push(...listed.endpoints.map(e => e.apiKey))

    if ('deny' in listed) {
      return {
        stdout: scrub(JSON.stringify({
          kind: 'config',
          retryable: false,
          ...(validId ? { mutualist_id: validId } : {}),
          message: listed.deny,
        })) + '\n',
        exitCode: 1,
      }
    }

    if (policy.writeRoot !== undefined) {
      const extraPaths: string[] = []
      if (listed.endpointsFile.path) extraPaths.push(listed.endpointsFile.path)
      for (const ep of listed.endpoints) {
        if (ep.apiKeyFile !== undefined) extraPaths.push(ep.apiKeyFile)
      }
      if (extraPaths.length > 0) {
        const overlap = await checkWriteRootOverlap(
          policy.writeRoot,
          extraPaths,
          p => realPathOf(statFileNode, io.cwd, p),
        )
        if ('error' in overlap) {
          return {
            stdout: scrub(JSON.stringify({
              kind: 'config',
              retryable: false,
              ...(validId ? { mutualist_id: validId } : {}),
              message: overlap.error,
            })) + '\n',
            exitCode: 1,
          }
        }
      }
    }

    // D25: create data folder (0700) and probe write before any request or prune.
    const probePath = join(dataDir, `.write-check-${randomUUID()}`)
    try {
      await mkdir(dataDir, { recursive: true, mode: 0o700 })
      await writeFile(probePath, '', { encoding: 'utf8', mode: 0o600 })
      await rm(probePath)
    } catch {
      return {
        stdout: scrub(JSON.stringify({
          kind: 'config',
          retryable: false,
          ...(validId ? { mutualist_id: validId } : {}),
          message: `mutualist: cannot write the data folder ${dataDir}; allow writes to that folder in the host sandbox`,
        })) + '\n',
        exitCode: 1,
      }
    }

    // Prune expired data at most once every 24 hours.
    const retentionDays = settings.retentionDays ?? DEFAULT_RETENTION_DAYS
    if (retentionDays > 0) {
      const lastPrunePath = join(dataDir, '.last-prune')
      let shouldPrune = false
      try {
        const st = await stat(lastPrunePath)
        if (Date.now() - st.mtimeMs >= PRUNE_INTERVAL_MS) shouldPrune = true
      } catch {
        shouldPrune = true
      }
      if (shouldPrune) {
        await pruneExpiredData(
          { dataDir, listDir: listDirNode, removeFile: removeFileNode },
          retentionDays,
        ).catch(() => undefined)
        await writeFile(lastPrunePath, '', { encoding: 'utf8', mode: 0o600 }).catch(() => undefined)
      }
    }

    const decision = await checkPolicy(input, policy, p => realPathOf(statFileNode, io.cwd, p))
    if (!decision.allow) {
      return {
        stdout: scrub(policyDenyJson(decision)) + '\n',
        exitCode: 1,
      }
    }

    const convId = decision.input.mutualist_id ?? randomUUID()
    const convDir = join(dataDir, 'conversations')
    await mkdir(convDir, { recursive: true, mode: 0o700 })
    const lockPath = join(convDir, `${convId}.lock`)

    const ac = new AbortController()
    let ownsLock = false
    const onSignal = () => {
      ac.abort()
      if (ownsLock) {
        try { unlinkSync(lockPath) } catch { /* ignore */ }
      }
    }
    process.on('SIGINT', onSignal)
    process.on('SIGTERM', onSignal)

    try {
      const locked = await acquireConvLock(lockPath, () => { ownsLock = true })
      if (!locked) {
        return {
          stdout: scrub(JSON.stringify({
            kind: 'busy',
            retryable: true,
            message: `mutualist_id ${convId} is busy with another call`,
            mutualist_id: convId,
          })) + '\n',
          exitCode: 1,
        }
      }

      const denySet = new Set<string>([
        ...(configDir ? [configDir] : []),
        ...dataDirs,
        ...defaultHomeSecretPaths(home),
      ])
      if (listed.endpointsFile.path) {
        denySet.add(listed.endpointsFile.path)
        denySet.add(`${listed.endpointsFile.path}.bak`)
        const realEndpointsPath = await realPathOf(statFileNode, io.cwd, listed.endpointsFile.path).catch(() => undefined)
        if (realEndpointsPath && realEndpointsPath !== listed.endpointsFile.path) {
          denySet.add(realEndpointsPath)
          denySet.add(`${realEndpointsPath}.bak`)
        }
      }
      for (const ep of listed.endpoints) {
        if (ep.apiKeyFile) denySet.add(ep.apiKeyFile)
      }
      const readDenyRoots = [...denySet]
      const deps = makeNodeDeps({
        dataDir,
        ...(configDir !== undefined ? { configDir } : {}),
        ...(home !== undefined ? { home } : {}),
        readDenyRoots,
        sessionCwd: io.cwd,
        ...(decision.input.mode !== undefined ? { mode: decision.input.mode } : {}),
        ...(decision.input.mode === 'write' && decision.input.write_root !== undefined
          ? { writeRoot: decision.input.write_root }
          : {}),
        policy,
        newId: () => convId,
        signal: ac.signal,
      })
      const out = await runAgent(decision.input, settings, deps, pluginCtx)
      if ('deny' in out) {
        return { stdout: scrub(out.deny) + '\n', exitCode: 1 }
      }
      return { stdout: scrub(out.result) + '\n', exitCode: 0 }
    } finally {
      process.removeListener('SIGINT', onSignal)
      process.removeListener('SIGTERM', onSignal)
      if (ownsLock) await rm(lockPath, { force: true }).catch(() => undefined)
    }
  } catch (err) {
    return {
      stdout: scrub(JSON.stringify({
        kind: 'internal',
        retryable: false,
        message: message(err),
      })) + '\n',
      exitCode: 1,
    }
  }
}

export async function doctorOnce(
  opts: { probeModel: boolean; endpoint?: string },
  session: PreparedSession | PreparedConfigError,
  io: Pick<CliIo, 'cwd'>,
): Promise<CliResult> {
  if ('configError' in session) {
    return {
      stdout: JSON.stringify({
        version: MUTUALIST_VERSION,
        config_error: session.configError,
      }) + '\n',
      exitCode: 0,
    }
  }

  const { host, dataDir, configDir, home, dataDirs, settings, policy, pluginCtx } = session
  const keys = [settings.apiKey.trim()]
  const ac = new AbortController()
  const readDenyRoots = [...new Set([...(configDir ? [configDir] : []), ...dataDirs, ...defaultHomeSecretPaths(home)])]
  const deps = makeNodeDeps({
    dataDir,
    ...(configDir !== undefined ? { configDir } : {}),
    ...(home !== undefined ? { home } : {}),
    readDenyRoots,
    sessionCwd: io.cwd,
    policy,
    newId: () => randomUUID(),
    signal: ac.signal,
  })
  const listed = await loadEndpointList(settings, deps, pluginCtx)
  if ('endpoints' in listed) keys.push(...listed.endpoints.map(e => e.apiKey))

  const report = await runDoctor(
    {
      ...(opts.probeModel ? { probe_model: true } : {}),
      ...(opts.endpoint !== undefined ? { endpoint: opts.endpoint } : {}),
    },
    settings,
    deps,
    pluginCtx,
    {
      version: MUTUALIST_VERSION,
      availableTools: [],
      portable: true,
      permissionSample: permissionSample(policy),
    },
  )

  const probe = probeSandbox()
  const fullReport = {
    ...report,
    policy: {
      config_file: policy.configPath,
      allow_write: policy.allowWrite,
      write_root: policy.writeRoot ?? null,
      allow_shell: policy.allowShell,
      allow_runners: policy.allowRunners,
      sandbox_backend: probe.backend,
      sandbox_available: probe.available,
      sandbox_reason: probe.reason ?? null,
      shell_sandboxed: probe.available,
      runners_sandboxed: probe.available,
      host,
      data_dir: dataDir,
    },
  }
  return {
    stdout: redact(JSON.stringify(fullReport), keys) + '\n',
    exitCode: 0,
  }
}

export async function sourceOnce(
  tokens: string[],
  session: PreparedSession | PreparedConfigError,
  io: Pick<CliIo, 'cwd'>,
  byPersonFlag: boolean,
): Promise<CliResult> {
  if ('configError' in session) {
    return {
      stdout: '',
      stderr: `mutualist: ${session.configError}; fix config.json first; nothing was changed\n`,
      exitCode: 1,
    }
  }

  const { dataDir, configDir, home, dataDirs, settings, policy } = session
  const deps = makeNodeDeps({
    dataDir,
    ...(configDir !== undefined ? { configDir } : {}),
    ...(home !== undefined ? { home } : {}),
    readDenyRoots: [...new Set([...(configDir ? [configDir] : []), ...dataDirs, ...defaultHomeSecretPaths(home)])],
    sessionCwd: io.cwd,
    policy,
    newId: () => randomUUID(),
    signal: new AbortController().signal,
  })

  const res = await runSourceCommandTokens(tokens, {
    settings,
    ...(configDir !== undefined ? { configDir } : {}),
    hostText: NODE_HOST_TEXT,
    byPerson: byPersonFlag,
    deps,
    doctor: async input => {
      const rep = await doctorOnce({ probeModel: input.probe_model, ...(input.endpoint !== undefined ? { endpoint: input.endpoint } : {}) }, session, io)
      return JSON.parse(rep.stdout)
    },
    countPinned: async name => {
      let total = 0
      for (const dir of dataDirs) {
        let exists = false
        try {
          const st = await stat(dir)
          exists = st.isDirectory()
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue
          return undefined
        }
        if (!exists) continue
        const c = await countPinnedConversations(
          {
            dataDir: dir,
            listDir: listDirNode,
            readFile: p => readFile(p, 'utf8'),
            fileExists: fileExistsNode,
          },
          name,
        )
        if (c === undefined) return undefined
        total += c
      }
      return total
    },
  })

  return {
    stdout: res.text + '\n',
    exitCode: res.usage ? 2 : res.failed ? 1 : 0,
  }
}
