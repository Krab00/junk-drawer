import { DEFAULT_ENDPOINT } from './contract'
import type { Deps, DoctorReport, Endpoint, Settings } from './contract'
import {
  endpointHost,
  hasConfigureEndpoint,
  NEUTRAL_COMMAND_NAME,
  NEUTRAL_RELOAD_HINT,
  NEUTRAL_SETTINGS_NAME,
  orderEndpoints,
} from './endpoints'
import type { HostText } from './endpoints'
import { countPinnedConversations } from './history'
import {
  addSource,
  editSource,
  readSourceEntries,
  removeSource,
  setDefaultSource,
  setSourcePriority,
  sourcesTarget,
} from './sources'
import type { SourceEntry, SourceOpts, SourcePatch, SourceResult } from './sources'

export interface SourceCommandEnv {
  settings: Settings
  configDir?: string
  hostText?: HostText
  byPerson: boolean // true only for origin.kind composer or bridge (D18)
  deps: Deps
  doctor(input: { endpoint?: string; probe_model: boolean }): Promise<DoctorReport>
  countPinned?: (name: string) => Promise<number | undefined>
}

export const KEY_ARGUMENT_REFUSAL =
  'mutualist: a key is never accepted as an argument (the typed line can reach the prompt history and the model). Write the key to a file that only you can read and pass --key-file <absolute path>. If you typed a real key, replace it at its provider. Nothing was changed.'

export const OPTION_FIELDS: Readonly<Record<string, string>> = {
  '--base-url': 'base_url',
  '--model': 'model',
  '--models': 'models',
  '--runner': 'runner',
  '--priority': 'priority',
  '--default': 'default',
  '--key-file': 'api_key_file',
  '--context-tokens': 'context_tokens',
}

const KEY_OPTION_NAMES = ['--api-key', '--api_key', '--key'] as const
const KNOWN_OPTIONS = new Set([...Object.keys(OPTION_FIELDS), '--probe'])
const WRITE_OPTION_NAMES = new Set(Object.keys(OPTION_FIELDS))
const EDIT_NONE_OPTIONS = new Set(['--models', '--priority', '--key-file', '--context-tokens'])

function makeUsage(commandName: string) {
  return {
    list: `${commandName} list`,
    add: `${commandName} add <name> [--base-url <url>] [--model <id>] [--models a,b] [--runner builtin|opencode|pi] [--priority N] [--default] [--key-file <path>] [--context-tokens N]`,
    edit: `${commandName} edit <name> [the add options; none removes --models, --priority, --key-file, --context-tokens]`,
    remove: `${commandName} remove <name>`,
    default: `${commandName} default <name>`,
    priority: `${commandName} priority <name> <N|none>`,
    test: `${commandName} test [<name>] [--probe]`,
  } as const
}

type UsageMap = ReturnType<typeof makeUsage>
type Subcommand = keyof UsageMap

function allUsage(usage: UsageMap): string {
  return [
    usage.list,
    usage.add,
    usage.edit,
    usage.remove,
    usage.default,
    usage.priority,
    usage.test,
  ].join('; ')
}

const isWs = (ch: string): boolean => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'
const isQuote = (ch: string): boolean => ch === '"' || ch === "'"

function findKeyOptionAt(
  args: string,
  i: number,
): { optEnd: number; prevQuote?: string } | undefined {
  if (i > 0 && !isWs(args[i - 1]!) && !isQuote(args[i - 1]!)) return undefined
  for (const opt of KEY_OPTION_NAMES) {
    if (!args.startsWith(opt, i)) continue
    const end = i + opt.length
    if (end === args.length || isWs(args[end]!) || isQuote(args[end]!) || args[end] === '=') {
      const prev = i > 0 && isQuote(args[i - 1]!) ? args[i - 1]! : undefined
      return { optEnd: end, ...(prev !== undefined ? { prevQuote: prev } : {}) }
    }
  }
  return undefined
}

export function hasKeyOptionToken(tokens: readonly string[]): boolean {
  return tokens.some(tok =>
    KEY_OPTION_NAMES.some(opt => tok === opt || tok.startsWith(opt + '=')),
  )
}

export function hasKeyOption(args: string): boolean {
  for (let i = 0; i < args.length; i++) {
    if (findKeyOptionAt(args, i)) return true
  }
  return false
}

export function maskKeyOptions(args: string): string {
  let out = ''
  let lastEmit = 0
  let i = 0
  while (i < args.length) {
    const hit = findKeyOptionAt(args, i)
    if (!hit) {
      i++
      continue
    }
    let p = hit.optEnd
    if (hit.prevQuote !== undefined && p < args.length && args[p] === hit.prevQuote) {
      p++
    }
    let valStart: number | undefined
    if (p < args.length && args[p] === '=') {
      p++
      if (p < args.length && !isWs(args[p]!)) valStart = p
    } else if (p < args.length && isQuote(args[p]!)) {
      valStart = p
    } else if (p < args.length && isWs(args[p]!)) {
      while (p < args.length && isWs(args[p]!)) p++
      if (p < args.length) valStart = p
    }
    if (valStart === undefined) {
      i = p
      continue
    }
    let valEnd: number
    if (isQuote(args[valStart]!)) {
      const close = args.indexOf(args[valStart]!, valStart + 1)
      valEnd = close === -1 ? args.length : close + 1
    } else {
      valEnd = valStart
      while (valEnd < args.length && !isWs(args[valEnd]!)) valEnd++
    }
    out += args.slice(lastEmit, valStart) + '***'
    lastEmit = valEnd
    i = valEnd
  }
  return lastEmit === 0 ? args : out + args.slice(lastEmit)
}

function tokenize(args: string): { tokens: string[] } | { error: string } {
  const tokens: string[] = []
  let cur = ''
  let inToken = false
  let quote: '"' | "'" | null = null
  for (let i = 0; i < args.length; i++) {
    const ch = args[i]!
    if (quote !== null) {
      if (ch === quote) quote = null
      else cur += ch
    } else if (isWs(ch)) {
      if (inToken) {
        tokens.push(cur)
        cur = ''
        inToken = false
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch
      inToken = true
    } else {
      cur += ch
      inToken = true
    }
  }
  if (quote !== null) return { error: 'a quote is not closed' }
  if (inToken) tokens.push(cur)
  return { tokens }
}

type ParsedCommand =
  | { sub: 'list' }
  | { sub: 'add'; name: string; fields: Record<string, unknown> }
  | { sub: 'edit'; name: string; fields: Record<string, unknown> }
  | { sub: 'remove'; name: string }
  | { sub: 'default'; name: string }
  | { sub: 'priority'; name: string; priority: number | null }
  | { sub: 'test'; name?: string; probe: boolean }

const usageError = (reason: string, usage: string): { error: string } => ({
  error: `mutualist: ${reason}. Usage: ${usage}`,
})

const optionError = (tok: string, sub: Subcommand, usage: string): { error: string } => {
  const eq = tok.indexOf('=')
  const optName = eq === -1 ? tok : tok.slice(0, eq)
  if (!KNOWN_OPTIONS.has(optName)) return usageError(`unknown option ${optName}`, usage)
  return usageError(`${optName} does not apply to ${sub}`, usage)
}

function parseOptions(
  tokens: string[],
  startIdx: number,
  sub: 'add' | 'edit' | 'test',
  usageMap: UsageMap,
): { fields: Record<string, unknown>; probe: boolean; count: number } | { error: string } {
  const usage = usageMap[sub]
  const fields: Record<string, unknown> = {}
  const seen = new Set<string>()
  let probe = false
  let count = 0

  for (let i = startIdx; i < tokens.length; i++) {
    const tok = tokens[i]!
    if (!tok.startsWith('--')) return usageError('unexpected argument', usage)
    const eq = tok.indexOf('=')
    const optName = eq === -1 ? tok : tok.slice(0, eq)
    const hasEq = eq !== -1
    const eqVal = hasEq ? tok.slice(eq + 1) : undefined

    if (!KNOWN_OPTIONS.has(optName)) return usageError(`unknown option ${optName}`, usage)
    const allowed = sub === 'test' ? optName === '--probe' : WRITE_OPTION_NAMES.has(optName)
    if (!allowed) return usageError(`${optName} does not apply to ${sub}`, usage)
    if (seen.has(optName)) return usageError(`${optName} is given twice`, usage)
    seen.add(optName)
    count++

    if (optName === '--default' || optName === '--probe') {
      if (hasEq) return usageError(`${optName} takes no value`, usage)
      if (optName === '--probe') probe = true
      else fields[OPTION_FIELDS[optName]!] = true
      continue
    }

    let rawVal: string
    if (hasEq) {
      if (eqVal === '') return usageError(`${optName} needs a value`, usage)
      rawVal = eqVal!
    } else {
      if (i + 1 >= tokens.length || tokens[i + 1]!.startsWith('--')) {
        return usageError(`${optName} needs a value`, usage)
      }
      rawVal = tokens[++i]!
    }

    if (rawVal === 'none') {
      if (sub === 'edit' && EDIT_NONE_OPTIONS.has(optName)) {
        fields[OPTION_FIELDS[optName]!] = null
        continue
      }
      return usageError(
        'none is allowed only on edit for --models, --priority, --key-file and --context-tokens, and as the priority value',
        usage,
      )
    }

    if (optName === '--priority' || optName === '--context-tokens') {
      if (!/^-?[0-9]+$/.test(rawVal)) return usageError(`${optName} must be a whole number`, usage)
      fields[OPTION_FIELDS[optName]!] = Number(rawVal)
    } else if (optName === '--models') {
      const items = rawVal.split(',').map(s => s.trim()).filter(Boolean)
      if (items.length === 0) return usageError('--models needs at least one model id', usage)
      fields[OPTION_FIELDS[optName]!] = items
    } else if (optName === '--key-file') {
      fields[OPTION_FIELDS[optName]!] = rawVal
      if (sub === 'edit') fields.api_key = null
    } else {
      fields[OPTION_FIELDS[optName]!] = rawVal
    }
  }

  return { fields, probe, count }
}

function parseCommandTokens(tokens: string[], usageMap: UsageMap): ParsedCommand | { error: string } {
  const all = allUsage(usageMap)
  if (tokens.length === 0) return usageError('a subcommand is needed', all)

  const rawSub = tokens[0]!
  if (!Object.prototype.hasOwnProperty.call(usageMap, rawSub)) return usageError('unknown subcommand', all)
  const sub = rawSub as Subcommand
  const usage = usageMap[sub]

  if (sub === 'list') {
    if (tokens.length > 1) {
      return tokens[1]!.startsWith('--')
        ? optionError(tokens[1]!, sub, usage)
        : usageError('unexpected argument', usage)
    }
    return { sub: 'list' }
  }

  if (sub === 'test') {
    let idx = 1
    let name: string | undefined
    if (idx < tokens.length && !tokens[idx]!.startsWith('--')) {
      name = tokens[idx++]!
    }
    const parsedOpts = parseOptions(tokens, idx, 'test', usageMap)
    if ('error' in parsedOpts) return parsedOpts
    return { sub: 'test', ...(name !== undefined ? { name } : {}), probe: parsedOpts.probe }
  }

  if (tokens.length < 2) return usageError(`${sub} needs a source name`, usage)
  const name = tokens[1]!
  if (name.startsWith('--')) return usageError(`${sub} needs a source name before the options`, usage)

  if (sub === 'remove' || sub === 'default') {
    if (tokens.length > 2) {
      return tokens[2]!.startsWith('--')
        ? optionError(tokens[2]!, sub, usage)
        : usageError('unexpected argument', usage)
    }
    return { sub, name }
  }

  if (sub === 'priority') {
    if (tokens.length < 3) return usageError('priority needs a whole number or none', usage)
    const rawPrio = tokens[2]!
    if (rawPrio.startsWith('--')) return optionError(rawPrio, sub, usage)
    let priority: number | null
    if (rawPrio === 'none') {
      priority = null
    } else if (/^-?[0-9]+$/.test(rawPrio)) {
      priority = Number(rawPrio)
    } else {
      return usageError('priority needs a whole number or none', usage)
    }
    if (tokens.length > 3) {
      return tokens[3]!.startsWith('--')
        ? optionError(tokens[3]!, sub, usage)
        : usageError('unexpected argument', usage)
    }
    return { sub: 'priority', name, priority }
  }

  if (sub === 'add' || sub === 'edit') {
    const parsedOpts = parseOptions(tokens, 2, sub, usageMap)
    if ('error' in parsedOpts) return parsedOpts
    if (sub === 'edit' && parsedOpts.count === 0) return usageError('edit needs at least one option', usage)
    return { sub, name, fields: parsedOpts.fields }
  }
  return usageError('unknown subcommand', all)
}

async function readTargetText(path: string, deps: Deps): Promise<string | undefined> {
  let readPath = path
  if (deps.statFile) {
    try {
      const st = await deps.statFile(path, { resolve: true })
      if (st.isLink && st.realPath) readPath = st.realPath
    } catch { /* missing or refused -> fall back to reading path */ }
  }
  try {
    return await deps.readFile(readPath)
  } catch {
    return undefined
  }
}

async function keyStatusOf(ep: Endpoint, isConfigure: boolean, settings: Settings, deps: Deps): Promise<string> {
  if (isConfigure) return settings.apiKey.trim() !== '' ? 'set' : 'not set'
  if (ep.apiKey !== '') return 'set'
  if (ep.apiKeyFile !== undefined) {
    if (!deps.fileExists) return 'file missing'
    try {
      return (await deps.fileExists(ep.apiKeyFile)) ? 'set' : 'file missing'
    } catch {
      return 'file missing'
    }
  }
  return 'not set'
}

async function formatListRows(
  entries: Endpoint[],
  configure: Endpoint | undefined,
  settings: Settings,
  deps: Deps,
  settingsName: string,
): Promise<string[]> {
  const ordered = orderEndpoints(configure, entries)
  const hasMarked = entries.some(e => e.isDefault === true)
  const rows: string[] = []
  for (let i = 0; i < ordered.length; i++) {
    const ep = ordered[i]!
    const isConfigure = configure !== undefined && ep === configure
    const host = endpointHost(ep.baseUrl) ?? '-'
    const prio = ep.priority !== undefined ? `priority ${ep.priority}` : 'priority -'
    const isDefaultChoice = isConfigure ? !hasMarked : ep.isDefault === true
    const defMark = isDefaultChoice ? 'default' : '-'
    const keyStatus = await keyStatusOf(ep, isConfigure, settings, deps)
    const suffix = isConfigure ? ` | ${settingsName}` : ''
    rows.push(`${i + 1}. ${ep.name} | ${host} | ${ep.model} | ${prio} | ${defMark} | key ${keyStatus}${suffix}`)
  }
  return rows
}

function formatTestReport(report: DoctorReport, probe: boolean): { text: string; failed: boolean } {
  if (report.config_error !== undefined) {
    return { text: `mutualist: ${report.config_error}`, failed: true }
  }
  const lines = report.endpoints.map(ep => {
    const reachable = ep.reachable ? 'yes' : 'no'
    const modelsCount = ep.models_count !== undefined ? String(ep.models_count) : '-'
    const modelListed = ep.model_listed === null || ep.model_listed === undefined ? 'null' : String(ep.model_listed)
    const keyConfigured = ep.key_configured === true ? 'true' : 'false'
    let line = `${ep.name}: reachable ${reachable}, models_count ${modelsCount}, model_listed ${modelListed}, key_configured ${keyConfigured}`
    if (probe) {
      if (ep.probe_ok === true) line += ', probe ok'
      else if (ep.model_probed === true) line += ', probe failed'
      else line += ', probe skipped'
    }
    if (ep.error) line += `, error: ${ep.error}`
    return line
  })
  return { text: lines.join('\n'), failed: false }
}

const isWriteSub = (sub: Subcommand): boolean =>
  sub === 'add' || sub === 'edit' || sub === 'remove' || sub === 'default' || sub === 'priority'

export async function runSourceCommandTokens(
  tokens: string[],
  env: SourceCommandEnv,
): Promise<{ text: string; failed: boolean; usage: boolean }> {
  if (hasKeyOptionToken(tokens)) return { text: KEY_ARGUMENT_REFUSAL, failed: true, usage: false }

  const commandName = env.hostText?.commandName ?? NEUTRAL_COMMAND_NAME
  const usageMap = makeUsage(commandName)
  const parsed = parseCommandTokens(tokens, usageMap)
  if ('error' in parsed) return { text: parsed.error, failed: true, usage: true }

  if (isWriteSub(parsed.sub) && !env.byPerson) {
    return {
      text: `mutualist: ${commandName} changes sources only when you type it; nothing was changed.`,
      failed: true,
      usage: false,
    }
  }

  if (parsed.sub === 'test') {
    const report = await env.doctor({
      ...(parsed.name !== undefined ? { endpoint: parsed.name } : {}),
      probe_model: parsed.probe,
    })
    const formatted = formatTestReport(report, parsed.probe)
    return { ...formatted, usage: false }
  }

  const settingsName = env.hostText?.settingsName ?? NEUTRAL_SETTINGS_NAME
  const reloadHint = env.hostText?.reloadHint ?? NEUTRAL_RELOAD_HINT
  const target = sourcesTarget(env.settings, env.configDir, settingsName)
  const hasConfigEp = hasConfigureEndpoint(env.settings)
  const configure: Endpoint | undefined = hasConfigEp
    ? { name: DEFAULT_ENDPOINT, baseUrl: env.settings.baseUrl, apiKey: '', model: env.settings.model }
    : undefined

  if (parsed.sub === 'list') {
    if ('error' in target) {
      if (env.settings.endpointsFile) {
        return { text: `mutualist: ${target.error}`, failed: true, usage: false }
      }
      const lines = ['Endpoints file: none', `mutualist: ${target.error}`]
      if (configure) lines.push(...(await formatListRows([], configure, env.settings, env.deps, settingsName)))
      else lines.push(`No sources. Add one with ${commandName} add <name> --base-url <url> --model <id>.`)
      return { text: lines.join('\n'), failed: false, usage: false }
    }

    const header = target.opts?.sharedDir
      ? `Endpoints file: ${target.path} (shared file)`
      : `Endpoints file: ${target.path} (setting)`
    const sourceOpts: SourceOpts = {
      ...(target.opts ?? {}),
      ...(hasConfigEp ? { configureName: DEFAULT_ENDPOINT } : {}),
    }
    const entriesRes = await readSourceEntries(
      target.path,
      env.deps,
      Object.keys(sourceOpts).length > 0 ? sourceOpts : undefined,
    )
    if ('error' in entriesRes) {
      return { text: `${header}\nmutualist: ${entriesRes.error}`, failed: true, usage: false }
    }
    if (!configure && entriesRes.entries.length === 0) {
      return {
        text: `${header}\nNo sources. Add one with ${commandName} add <name> --base-url <url> --model <id>.`,
        failed: false,
        usage: false,
      }
    }
    const rows = await formatListRows(entriesRes.entries, configure, env.settings, env.deps, settingsName)
    return { text: [header, ...rows].join('\n'), failed: false, usage: false }
  }

  if ('error' in target) {
    return { text: `mutualist: ${target.error}`, failed: true, usage: false }
  }

  if (
    hasConfigEp &&
    (parsed.sub === 'edit' || parsed.sub === 'remove' || parsed.sub === 'priority') &&
    parsed.name === DEFAULT_ENDPOINT
  ) {
    return { text: `mutualist: default is the ${settingsName} endpoint; change it in ${settingsName}`, failed: true, usage: false }
  }

  const sourceOpts: SourceOpts = {
    ...(target.opts ?? {}),
    ...(hasConfigEp ? { configureName: DEFAULT_ENDPOINT } : {}),
  }
  const passedOpts = Object.keys(sourceOpts).length > 0 ? sourceOpts : undefined

  const beforeText = await readTargetText(target.path, env.deps)
  let pinnedCount: number | undefined
  let res: SourceResult
  let what: string

  if (parsed.sub === 'add') {
    const entry: SourceEntry = { ...(parsed.fields as SourcePatch), name: parsed.name } as SourceEntry
    res = await addSource(target.path, env.deps, entry, passedOpts)
    what = `added ${parsed.name}`
  } else if (parsed.sub === 'edit') {
    res = await editSource(target.path, env.deps, parsed.name, parsed.fields, passedOpts)
    what = `changed ${parsed.name}`
  } else if (parsed.sub === 'remove') {
    pinnedCount = env.countPinned
      ? await env.countPinned(parsed.name)
      : await countPinnedConversations(env.deps, parsed.name)
    res = await removeSource(target.path, env.deps, parsed.name, passedOpts)
    what = `removed ${parsed.name}`
  } else if (parsed.sub === 'default') {
    const clearingConfig = hasConfigEp && parsed.name === DEFAULT_ENDPOINT
    res = await setDefaultSource(target.path, env.deps, clearingConfig ? null : parsed.name, passedOpts)
    what = clearingConfig ? `the ${settingsName} endpoint is the default` : `${parsed.name} is the default`
  } else if (parsed.sub === 'priority') {
    res = await setSourcePriority(target.path, env.deps, parsed.name, parsed.priority, passedOpts)
    what = parsed.priority === null
      ? `${parsed.name} has no priority`
      : `priority of ${parsed.name} is ${parsed.priority}`
  } else {
    return { text: usageError('unknown subcommand', allUsage(usageMap)).error, failed: true, usage: true }
  }

  if ('error' in res) {
    if (/^api_key_file .+ does not exist$/.test(res.error)) {
      return {
        text: 'mutualist: the --key-file path does not exist (not shown); nothing was changed',
        failed: true,
        usage: false,
      }
    }
    return { text: `mutualist: ${res.error}`, failed: true, usage: false }
  }

  const afterText = await readTargetText(target.path, env.deps)
  if (beforeText === afterText) {
    return { text: `No change: ${target.path} already says so.`, failed: false, usage: false }
  }

  const lines = [
    `Saved ${target.path}: ${what}. ${reloadHint}`,
  ]
  if (beforeText === undefined && afterText !== undefined && target.opts?.sharedDir) {
    lines.push(`New file: keep its folder readable by you only (chmod 700 ${target.opts.sharedDir}).`)
  }
  if (parsed.sub === 'remove') {
    if (pinnedCount === undefined) {
      lines.push(
        `Warning: saved conversations could not be counted; a conversation pinned to ${parsed.name} can no longer continue until a source named ${parsed.name} is added again.`,
      )
    } else if (pinnedCount > 0) {
      lines.push(
        `Warning: ${pinnedCount} saved conversation(s) are pinned to ${parsed.name}; their next turn is denied until a source named ${parsed.name} is added again.`,
      )
    }
  }
  return { text: lines.join('\n'), failed: false, usage: false }
}

export async function runSourceCommand(
  args: string,
  env: SourceCommandEnv,
): Promise<{ text: string; failed: boolean }> {
  if (hasKeyOption(args)) return { text: KEY_ARGUMENT_REFUSAL, failed: true }

  const tokRes = tokenize(args)
  if ('error' in tokRes) {
    const commandName = env.hostText?.commandName ?? NEUTRAL_COMMAND_NAME
    return { text: usageError(tokRes.error, allUsage(makeUsage(commandName))).error, failed: true }
  }

  const res = await runSourceCommandTokens(tokRes.tokens, env)
  return { text: res.text, failed: res.failed }
}
