import { randomUUID } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DEFAULT_ENDPOINT, ID_PATTERN } from '../../core/contract'
import type { AgentInput } from '../../core/contract'
import { effectiveRunner, hasConfigureEndpoint, redact } from '../../core/endpoints'
import { editSource, readSourceEntries, sourcesTarget } from '../../core/sources'
import { NODE_HOST_TEXT } from './config'
import { makeNodeDeps } from './deps'
import { doctorOnce, prepareSession, runOnce, sourceOnce } from './session'
import type { CliIo } from './session'

const USAGE_LINES = [
  'usage: mutualist run [--input <file>] [--mutualist-id <id>]',
  '       mutualist doctor [--probe-model] [--endpoint <name>]',
  '       mutualist source <list|add|edit|remove|default|test> ...',
  '       mutualist source key <name>',
].join('\n') + '\n'

const AGENT_SIGNAL_VARS = [
  'CLAUDECODE',
  'CODEX_THREAD_ID',
  'ANTIGRAVITY_AGENT',
  'ANTIGRAVITY_CONVERSATION_ID',
  'OPENCODE',
  'OPENCODE_PID',
  'KIMI_PLUGIN_ROOT',
] as const

const KEY_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/
const SOURCE_KEY_USAGE = 'mutualist: usage: mutualist source key <name>'

export function byPerson(env: Record<string, string | undefined>): boolean {
  return !AGENT_SIGNAL_VARS.some(k => Boolean(env[k]))
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function readKeyFromTerminal(prompt: string): Promise<{ key: string } | { interrupted: true }> {
  process.stderr.write(prompt)
  const stdin = process.stdin
  const wasRaw = Boolean(stdin.isRaw)
  if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
    stdin.setRawMode(true)
  }
  stdin.resume()
  let buf = ''
  return await new Promise(res => {
    const cleanup = () => {
      stdin.removeListener('data', onData)
      stdin.removeListener('end', onEnd)
      process.removeListener('SIGINT', onSigint)
      if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
        try { stdin.setRawMode(wasRaw) } catch { /* ignore */ }
      }
      stdin.pause()
    }
    const finish = (val: { key: string } | { interrupted: true }) => {
      cleanup()
      process.stderr.write('\n')
      res(val)
    }
    const onSigint = () => finish({ interrupted: true })
    const onEnd = () => finish({ key: buf })
    const onData = (chunk: Buffer | string) => {
      const s = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      for (const ch of s) {
        if (ch === '\x03') {
          finish({ interrupted: true })
          return
        }
        if (ch === '\x04' || ch === '\r' || ch === '\n') {
          finish({ key: buf })
          return
        }
        if (ch === '\x7f' || ch === '\b') {
          if (buf.length > 0) buf = buf.slice(0, -1)
          continue
        }
        buf += ch
      }
    }
    process.on('SIGINT', onSigint)
    stdin.on('data', onData)
    stdin.on('end', onEnd)
  })
}

export function nodeIo(selfPath: string): CliIo {
  const cwd = process.cwd()
  const resolvedSelf = selfPath.startsWith('/') ? selfPath : resolve(cwd, selfPath)
  return {
    env: process.env,
    cwd,
    selfPath: resolvedSelf,
    isTTY: Boolean(process.stdin.isTTY),
    readStdin: readAllStdin,
    readKeyFromTty: readKeyFromTerminal,
  }
}

function parseRunArgs(args: string[]): { inputFile?: string; mutualistId?: string } | { error: string } {
  let inputFile: string | undefined
  let mutualistId: string | undefined
  const seen = new Set<string>()
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!
    if (!tok.startsWith('--')) return { error: `mutualist: unexpected argument ${tok}` }
    const eq = tok.indexOf('=')
    const name = eq === -1 ? tok : tok.slice(0, eq)
    const hasEq = eq !== -1
    const eqVal = hasEq ? tok.slice(eq + 1) : undefined

    if (name !== '--input' && name !== '--mutualist-id') {
      return { error: `mutualist: unknown option ${name}` }
    }
    if (seen.has(name)) return { error: `mutualist: ${name} is given twice` }
    seen.add(name)

    let val: string
    if (hasEq) {
      if (eqVal === '') return { error: `mutualist: ${name} needs a value` }
      val = eqVal!
    } else {
      if (i + 1 >= args.length || args[i + 1]!.startsWith('--')) {
        return { error: `mutualist: ${name} needs a value` }
      }
      val = args[++i]!
      if (val === '') return { error: `mutualist: ${name} needs a value` }
    }
    if (name === '--input') inputFile = val
    else mutualistId = val
  }
  if (mutualistId !== undefined && !ID_PATTERN.test(mutualistId)) {
    return { error: 'mutualist: invalid --mutualist-id' }
  }
  return {
    ...(inputFile !== undefined ? { inputFile } : {}),
    ...(mutualistId !== undefined ? { mutualistId } : {}),
  }
}

function parseDoctorArgs(args: string[]): { probeModel: boolean; endpoint?: string } | { error: string } {
  let probeModel = false
  let endpoint: string | undefined
  const seen = new Set<string>()
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!
    if (!tok.startsWith('--')) return { error: `mutualist: unexpected argument ${tok}` }
    const eq = tok.indexOf('=')
    const name = eq === -1 ? tok : tok.slice(0, eq)
    const hasEq = eq !== -1
    const eqVal = hasEq ? tok.slice(eq + 1) : undefined

    if (name !== '--probe-model' && name !== '--endpoint') {
      return { error: `mutualist: unknown option ${name}` }
    }
    if (seen.has(name)) return { error: `mutualist: ${name} is given twice` }
    seen.add(name)

    if (name === '--probe-model') {
      if (hasEq) return { error: 'mutualist: --probe-model takes no value' }
      probeModel = true
      continue
    }

    let val: string
    if (hasEq) {
      if (eqVal === '') return { error: 'mutualist: --endpoint needs a value' }
      val = eqVal!
    } else {
      if (i + 1 >= args.length || args[i + 1]!.startsWith('--')) {
        return { error: 'mutualist: --endpoint needs a value' }
      }
      val = args[++i]!
      if (val === '') return { error: 'mutualist: --endpoint needs a value' }
    }
    endpoint = val
  }
  return {
    probeModel,
    ...(endpoint !== undefined ? { endpoint } : {}),
  }
}

async function handleSourceKey(subArgs: string[], io: CliIo): Promise<number> {
  const session = await prepareSession(io)
  if ('error' in session) {
    process.stderr.write(session.error + '\n')
    return session.exitCode
  }
  if ('configError' in session) {
    process.stderr.write(`mutualist: ${session.configError}; fix config.json first; nothing was changed\n`)
    return 1
  }
  if (!byPerson(io.env)) {
    process.stderr.write(`mutualist: ${NODE_HOST_TEXT.commandName} changes sources only when you type it; nothing was changed.\n`)
    return 1
  }
  if (subArgs.length === 0) {
    process.stderr.write(SOURCE_KEY_USAGE + '\n')
    return 2
  }
  if (subArgs.length > 1) {
    process.stderr.write('mutualist: source key takes only a name; the key is read from the terminal or stdin, never from argv; nothing was changed\n')
    return 1
  }
  const name = subArgs[0]!
  if (!KEY_NAME_RE.test(name) || name === '.' || name === '..') {
    process.stderr.write(SOURCE_KEY_USAGE + '\n')
    return 2
  }
  if (!session.configDir) {
    process.stderr.write('mutualist: no config home for keys/; set HOME or XDG_CONFIG_HOME\n')
    return 1
  }

  const target = sourcesTarget(session.settings, session.configDir, NODE_HOST_TEXT.settingsName)
  if ('error' in target) {
    process.stderr.write(`mutualist: ${target.error}\n`)
    return 1
  }

  const deps = makeNodeDeps({
    dataDir: session.dataDir,
    configDir: session.configDir,
    readDenyRoots: [session.configDir, ...session.dataDirs],
    sessionCwd: io.cwd,
    policy: session.policy,
    newId: () => randomUUID(),
    signal: new AbortController().signal,
  })

  const hasConfigEp = hasConfigureEndpoint(session.settings)
  const sourceOpts = {
    ...(target.opts ?? {}),
    ...(hasConfigEp ? { configureName: DEFAULT_ENDPOINT } : {}),
  }
  const passedOpts = Object.keys(sourceOpts).length > 0 ? sourceOpts : undefined

  const entriesRes = await readSourceEntries(target.path, deps, passedOpts)
  if ('error' in entriesRes) {
    process.stderr.write(`mutualist: ${entriesRes.error}\n`)
    return 1
  }

  const idx = entriesRes.entries.findIndex(e => e.name === name)
  if (idx === -1) {
    if (hasConfigEp && name === DEFAULT_ENDPOINT) {
      process.stderr.write(`mutualist: default is the ${NODE_HOST_TEXT.settingsName} endpoint; change it in ${NODE_HOST_TEXT.settingsName}\n`)
    } else {
      process.stderr.write(`mutualist: no entry named ${name}\n`)
    }
    return 1
  }
  const entry = entriesRes.entries[idx]!
  if (effectiveRunner(entry) !== 'builtin') {
    process.stderr.write(`mutualist: endpoints_file ${target.path}: entry ${idx + 1} (${entry.name}): api_key_file is only for runner builtin\n`)
    return 1
  }

  let rawKey: string
  if (io.isTTY) {
    const readRes = await (io.readKeyFromTty ?? readKeyFromTerminal)(`Key for ${name} (not shown): `)
    if ('interrupted' in readRes) return 1
    rawKey = readRes.key
  } else {
    rawKey = await io.readStdin()
  }

  const key = rawKey.trim()
  if (key.length === 0) {
    process.stderr.write('mutualist: key cannot be empty; nothing was changed\n')
    return 1
  }
  if (key.length > 4096 || !/^[\x21-\x7e]+$/.test(key)) {
    process.stderr.write('mutualist: key must be a single-line ASCII key (at most 4096 characters, printable ASCII only); nothing was changed\n')
    return 1
  }

  const normCfg = session.configDir.length > 1 ? session.configDir.replace(/\/+$/, '') : session.configDir
  const targetKeyPath = join(normCfg, 'keys', `${name}.key`)
  const tmpKeyPath = `${targetKeyPath}.${randomUUID()}.tmp`

  try {
    await deps.writeFile(tmpKeyPath, key + '\n', { mode: 0o600 })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    process.stderr.write(redact(`mutualist: cannot write key file: ${msg}\n`, [key]))
    return 1
  }

  const rotating = entry.apiKeyFile === targetKeyPath && entry.apiKey === ''
  if (rotating) {
    try {
      await deps.renameFile!(tmpKeyPath, targetKeyPath)
    } catch (err) {
      await deps.removeFile!(tmpKeyPath).catch(() => undefined)
      const msg = err instanceof Error ? err.message : String(err)
      process.stderr.write(redact(`mutualist: cannot replace key file: ${msg}\n`, [key]))
      return 1
    }
  } else {
    const targetExists = await lstat(targetKeyPath).then(() => true, () => false)
    if (targetExists) {
      await deps.removeFile!(tmpKeyPath).catch(() => undefined)
      process.stderr.write(`mutualist: ${targetKeyPath} exists and ${name} does not use it; remove it first; nothing was changed\n`)
      return 1
    }
    try {
      await deps.renameFile!(tmpKeyPath, targetKeyPath)
    } catch (err) {
      await deps.removeFile!(tmpKeyPath).catch(() => undefined)
      const msg = err instanceof Error ? err.message : String(err)
      process.stderr.write(redact(`mutualist: cannot write key file: ${msg}\n`, [key]))
      return 1
    }

    const editRes = await editSource(
      target.path,
      deps,
      name,
      { api_key: null, api_key_file: targetKeyPath },
      passedOpts,
    )
    if ('error' in editRes) {
      await deps.removeFile!(targetKeyPath).catch(() => undefined)
      process.stderr.write(redact(`mutualist: ${editRes.error}\n`, [key]))
      return 1
    }
  }

  process.stdout.write(`Saved ${targetKeyPath} for ${name}; ${target.path} now uses it. ${NODE_HOST_TEXT.reloadHint}\n`)
  return 0
}

export async function main(argv: string[], io: CliIo): Promise<number> {
  if (argv.length === 0) {
    process.stderr.write(USAGE_LINES)
    return 2
  }

  const sub = argv[0]!
  const rest = argv.slice(1)

  if (sub === 'help') {
    process.stdout.write(USAGE_LINES)
    return 0
  }

  if (sub === 'run') {
    const parsed = parseRunArgs(rest)
    if ('error' in parsed) {
      process.stderr.write(parsed.error + '\n')
      return 2
    }
    let rawJson: string
    if (parsed.inputFile !== undefined) {
      try {
        rawJson = await readFile(resolve(io.cwd, parsed.inputFile), 'utf8')
      } catch {
        process.stderr.write(`mutualist: cannot read input file ${parsed.inputFile}\n`)
        return 2
      }
    } else {
      rawJson = await io.readStdin()
    }
    let inputObj: unknown
    try {
      inputObj = JSON.parse(rawJson)
    } catch {
      process.stderr.write('mutualist: input must be a JSON object\n')
      return 2
    }
    if (typeof inputObj !== 'object' || inputObj === null || Array.isArray(inputObj)) {
      process.stderr.write('mutualist: input must be a JSON object\n')
      return 2
    }
    const agentInput = { ...(inputObj as Record<string, unknown>) } as AgentInput
    if (parsed.mutualistId !== undefined) {
      const existingId = (agentInput as { mutualist_id?: unknown }).mutualist_id
      if (existingId !== undefined && existingId !== parsed.mutualistId) {
        process.stderr.write('mutualist: --mutualist-id differs from mutualist_id in input\n')
        return 2
      }
      agentInput.mutualist_id = parsed.mutualistId
    }

    const session = await prepareSession(io)
    if ('error' in session) {
      process.stderr.write(session.error + '\n')
      return session.exitCode
    }
    const res = await runOnce(agentInput, session, io)
    if (res.stderr) process.stderr.write(res.stderr)
    if (res.stdout) process.stdout.write(res.stdout)
    return res.exitCode
  }

  if (sub === 'doctor') {
    const parsed = parseDoctorArgs(rest)
    if ('error' in parsed) {
      process.stderr.write(parsed.error + '\n')
      return 2
    }
    const session = await prepareSession(io)
    if ('error' in session) {
      process.stderr.write(session.error + '\n')
      return session.exitCode
    }
    const res = await doctorOnce(parsed, session, io)
    if (res.stderr) process.stderr.write(res.stderr)
    if (res.stdout) process.stdout.write(res.stdout)
    return res.exitCode
  }

  if (sub === 'source') {
    if (rest[0] === 'key') {
      return await handleSourceKey(rest.slice(1), io)
    }
    const session = await prepareSession(io)
    if ('error' in session) {
      process.stderr.write(session.error + '\n')
      return session.exitCode
    }
    const res = await sourceOnce(rest, session, io, byPerson(io.env))
    if (res.stderr) process.stderr.write(res.stderr)
    if (res.stdout) process.stdout.write(res.stdout)
    return res.exitCode
  }

  process.stderr.write(USAGE_LINES)
  return 2
}
