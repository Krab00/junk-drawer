import { DEFAULT_ENDPOINT, MAX_DESCRIPTION_CHARS, REASONING_OFF_MODES, RUNNER_KINDS } from './contract'
import type { AgentInput, AssistantMessage, Deps, Endpoint, EndpointsFileInfo, Message, ReasoningOffMode, RunnerKind, Settings } from './contract'
import { ALL_HOST_TOOLS, isWithinRoot } from './tools'
import { invalidDenyPattern, isValidDenyCommands, parseDenyCommands } from './deny'

export function isRunnerKind(v: unknown): v is RunnerKind {
  return typeof v === 'string' && (RUNNER_KINDS as readonly string[]).includes(v)
}

export function isReasoningOffMode(v: unknown): v is ReasoningOffMode {
  return typeof v === 'string' && (REASONING_OFF_MODES as readonly string[]).includes(v)
}

export function isValidSnapshotIgnore(v: unknown): v is string | string[] {
  return typeof v === 'string' || (Array.isArray(v) && v.every(x => typeof x === 'string'))
}

export function parseSnapshotIgnore(v: unknown): string[] {
  if (typeof v === 'string') {
    return v.split(',').map(s => s.trim()).filter(Boolean)
  }
  if (Array.isArray(v)) {
    return v.filter((x): x is string => typeof x === 'string').map(s => s.trim()).filter(Boolean)
  }
  return []
}

export function effectiveRunner(ep: Pick<Endpoint, 'runner'>): RunnerKind {
  return ep.runner ?? 'builtin'
}

export function validateBaseUrl(url: string): boolean {
  return /^https?:\/\/[^/\s]+/.test(url) && !/\s/.test(url)
}

export function endpointHost(baseUrl: string): string | undefined {
  if (!baseUrl) return undefined
  try {
    return new URL(baseUrl).host || undefined
  } catch {
    return undefined
  }
}

export interface HostText {
  settingsName?: string // where the user sets base_url, model, endpoints_file; neutral: 'settings'
  noEndpointHint?: string // appended to the empty-list deny after "endpoints_file"; neutral: ''
  commandName?: string // how the source command is invoked; neutral: 'mutualist source'
  reloadHint?: string // appended to T6 Saved lines; neutral: 'The next call uses it.'
}

export const NEUTRAL_SETTINGS_NAME = 'settings'
export const NEUTRAL_COMMAND_NAME = 'mutualist source'
export const NEUTRAL_RELOAD_HINT = 'The next call uses it.'

export interface PluginContext {
  pluginId?: string
  pluginRoot?: string
  configDir?: string
  hostText?: HostText
}

const normConfigDir = (dir: string): string => (dir.length > 1 ? dir.replace(/\/+$/, '') : dir)

export function validateEntry(
  raw: unknown,
  i: number,
  where: string,
  settings: Settings,
  parsedDefIgnore: string[],
): { ep: Endpoint } | { deny: string } {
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
  if (e.context_tokens !== undefined && (typeof e.context_tokens !== 'number' || !Number.isFinite(e.context_tokens) || (e.context_tokens < 0 && e.context_tokens !== -1))) {
    return { deny: at + ': context_tokens must be -1 (disable), 0 (auto/default), or a positive number' }
  }
  if (e.compact_at_pct !== undefined && (typeof e.compact_at_pct !== 'number' || !Number.isFinite(e.compact_at_pct) || e.compact_at_pct <= 0 || e.compact_at_pct > 100)) {
    return { deny: at + ': compact_at_pct must be a number between 1 and 100' }
  }
  if (e.send_chat_template_kwargs !== undefined && typeof e.send_chat_template_kwargs !== 'boolean') {
    return { deny: at + ': send_chat_template_kwargs must be a boolean' }
  }
  if (e.reasoning_off_mode !== undefined && !isReasoningOffMode(e.reasoning_off_mode)) {
    return { deny: at + ': reasoning_off_mode must be chat_template_kwargs, reasoning_effort_none, map_to_low, or omit' }
  }
  if (e.allow_unsandboxed_runners !== undefined && typeof e.allow_unsandboxed_runners !== 'boolean') {
    return { deny: at + ': allow_unsandboxed_runners must be a boolean' }
  }
  if (e.strip_think_tags !== undefined && typeof e.strip_think_tags !== 'boolean') {
    return { deny: at + ': strip_think_tags must be a boolean' }
  }
  if (e.prefilled_think_tag !== undefined && typeof e.prefilled_think_tag !== 'boolean') {
    return { deny: at + ': prefilled_think_tag must be a boolean' }
  }
  if (e.snapshot_ignore !== undefined && !isValidSnapshotIgnore(e.snapshot_ignore)) {
    return { deny: at + ': snapshot_ignore must be a string or array of strings' }
  }
  if (e.deny_commands !== undefined && !isValidDenyCommands(e.deny_commands)) {
    return { deny: at + ': deny_commands must be a string or array of strings' }
  }
  if (e.standing_prompt !== undefined && typeof e.standing_prompt !== 'string') {
    return { deny: at + ': standing_prompt must be a string' }
  }
  const atNamed = at + ' (' + e.name + ')'
  if (e.api_key !== undefined && e.api_key_file !== undefined) {
    return { deny: atNamed + ': set api_key or api_key_file, not both' }
  }
  if (e.api_key_file !== undefined && runner !== 'builtin') {
    return { deny: atNamed + ': api_key_file is only for runner builtin' }
  }
  if (e.api_key_file !== undefined && (typeof e.api_key_file !== 'string' || !e.api_key_file.startsWith('/'))) {
    return { deny: atNamed + ': api_key_file must be an absolute path' }
  }
  if (e.priority !== undefined && (typeof e.priority !== 'number' || !Number.isInteger(e.priority))) {
    return { deny: atNamed + ': priority must be an integer' }
  }
  if (e.default !== undefined && typeof e.default !== 'boolean') {
    return { deny: atNamed + ': default must be a boolean' }
  }
  if (e.models !== undefined && (!Array.isArray(e.models) || !e.models.every(m => typeof m === 'string' && m !== ''))) {
    return { deny: atNamed + ': models must be an array of non-empty strings' }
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
  if (typeof e.context_tokens === 'number' && (e.context_tokens === -1 || e.context_tokens > 0)) ep.contextTokens = e.context_tokens
  if (typeof e.compact_at_pct === 'number') ep.compactAtPct = e.compact_at_pct
  if (typeof e.send_chat_template_kwargs === 'boolean') ep.sendChatTemplateKwargs = e.send_chat_template_kwargs
  else if (settings.sendChatTemplateKwargs !== undefined) ep.sendChatTemplateKwargs = settings.sendChatTemplateKwargs
  if (isReasoningOffMode(e.reasoning_off_mode)) ep.reasoningOffMode = e.reasoning_off_mode
  else if (settings.reasoningOffMode !== undefined) ep.reasoningOffMode = settings.reasoningOffMode
  if (typeof e.allow_unsandboxed_runners === 'boolean') ep.allowUnsandboxedRunners = e.allow_unsandboxed_runners
  else if (settings.allowUnsandboxedRunners !== undefined) ep.allowUnsandboxedRunners = settings.allowUnsandboxedRunners
  if (typeof e.strip_think_tags === 'boolean') ep.stripThinkTags = e.strip_think_tags
  else if (settings.stripThinkTags !== undefined) ep.stripThinkTags = settings.stripThinkTags
  if (typeof e.prefilled_think_tag === 'boolean') ep.prefilledThinkTag = e.prefilled_think_tag
  else if (settings.prefilledThinkTag !== undefined) ep.prefilledThinkTag = settings.prefilledThinkTag
  if (e.snapshot_ignore !== undefined) {
    const parsedEpIgnore = parseSnapshotIgnore(e.snapshot_ignore)
    if (parsedEpIgnore.length > 0) ep.snapshotIgnore = parsedEpIgnore
  } else if (parsedDefIgnore.length > 0) {
    ep.snapshotIgnore = parsedDefIgnore
  }
  // deny_commands: the entry's own list replaces the plugin option (an explicit empty list clears it).
  const epDeny = e.deny_commands !== undefined ? parseDenyCommands(e.deny_commands) : parseDenyCommands(settings.denyCommands)
  const badDeny = invalidDenyPattern(epDeny)
  if (badDeny) return { deny: atNamed + ': deny_commands pattern ' + JSON.stringify(badDeny.pattern) + ' is not a valid regular expression: ' + badDeny.reason }
  if (epDeny.length > 0) ep.denyCommands = epDeny
  if (typeof e.api_key_file === 'string') ep.apiKeyFile = e.api_key_file
  if (typeof e.priority === 'number') ep.priority = e.priority
  if (e.models !== undefined) ep.models = [...(e.models as string[])]
  if (e.default === true) ep.isDefault = true
  if (typeof e.standing_prompt === 'string') ep.standingPrompt = e.standing_prompt
  return { ep }
}

export function validateEndpointsDocument(
  data: unknown,
  where: string,
  settings: Settings,
  opts?: { configureName?: string; sharedDir?: string },
): { entries: Endpoint[]; snapshotIgnore?: string[] } | { deny: string } {
  const rawEntries = (data as { endpoints?: unknown } | null)?.endpoints
  if (typeof data !== 'object' || data === null || Array.isArray(data) || !Array.isArray(rawEntries)) {
    return { deny: where + ': expected { "endpoints": [ ... ] }' }
  }
  let fileSnapshotIgnore: string[] | undefined
  const topSnapIgnore = (data as { snapshot_ignore?: unknown }).snapshot_ignore
  if (topSnapIgnore !== undefined) {
    if (!isValidSnapshotIgnore(topSnapIgnore)) {
      return { deny: where + ': snapshot_ignore must be a string or array of strings' }
    }
    const parsed = parseSnapshotIgnore(topSnapIgnore)
    if (parsed.length > 0) fileSnapshotIgnore = parsed
  }
  const parsedDefIgnore = parseSnapshotIgnore(settings.snapshotIgnore)
  const entries: Endpoint[] = []
  for (const [i, raw] of rawEntries.entries()) {
    const r = validateEntry(raw, i, where, settings, parsedDefIgnore)
    if ('deny' in r) return r
    entries.push(r.ep)
  }
  const names = [...(opts?.configureName ? [opts.configureName] : []), ...entries.map(e => e.name)]
  const dup = names.find((n, idx) => names.indexOf(n) !== idx)
  if (dup !== undefined) return { deny: 'two endpoints are named ' + dup }
  if (opts?.sharedDir) {
    const sharedDir = normConfigDir(opts.sharedDir)
    for (const [i, ep] of entries.entries()) {
      const rawRec = rawEntries[i] as Record<string, unknown>
      const atNamed = where + ': entry ' + (i + 1) + ' (' + ep.name + ')'
      if (ep.apiKeyFile !== undefined && !isWithinRoot(ep.apiKeyFile, sharedDir)) {
        return { deny: atNamed + ': api_key_file of the shared file must be inside ' + sharedDir }
      }
      if (rawRec.command !== undefined) {
        return { deny: atNamed + ': the shared file may not set command' }
      }
      if (rawRec.args !== undefined) {
        return { deny: atNamed + ': the shared file may not set args' }
      }
      if (rawRec.allow_unsandboxed_runners === true) {
        return { deny: atNamed + ': the shared file may not set allow_unsandboxed_runners' }
      }
    }
    for (const ep of entries) ep.allowUnsandboxedRunners = false
  }
  const marked = entries.filter(e => e.isDefault === true)
  if (marked.length > 1) {
    return {
      deny: `${where}: entries ${marked.map(e => e.name).join(', ')} have default: true; only one entry may`,
    }
  }
  return {
    entries,
    ...(fileSnapshotIgnore !== undefined ? { snapshotIgnore: fileSnapshotIgnore } : {}),
  }
}

export async function resolveEndpointsFile(
  settings: Settings,
  deps: Deps,
  ctx?: PluginContext,
): Promise<EndpointsFileInfo> {
  if (settings.endpointsFile) return { path: settings.endpointsFile, source: 'setting' }
  if (ctx?.configDir && deps.endpointsFileExists) {
    const dir = normConfigDir(ctx.configDir)
    const sharedPath = (dir === '/' ? '' : dir) + '/endpoints.json'
    let exists = false
    try {
      exists = await deps.endpointsFileExists(sharedPath)
    } catch {
      exists = false
    }
    if (exists) return { path: sharedPath, source: 'shared' }
  }
  return { source: 'none' }
}

export function orderEndpoints(configure: Endpoint | undefined, entries: Endpoint[]): Endpoint[] {
  const marked = entries.find(e => e.isDefault === true)
  const rest = marked ? entries.filter(e => e !== marked) : entries
  const withPriority = rest.filter(e => e.priority !== undefined).sort((a, b) => a.priority! - b.priority!)
  const withoutPriority = rest.filter(e => e.priority === undefined)
  return [
    ...(marked ? [marked] : configure ? [configure] : []),
    ...withPriority,
    ...withoutPriority,
    ...(marked && configure ? [configure] : []),
  ]
}

export function selectEndpoints(endpoints: Endpoint[], input: Pick<AgentInput, 'endpoint' | 'model'>): Endpoint[] {
  if (input.endpoint !== undefined) {
    const one = endpoints.find(e => e.name === input.endpoint)
    return one ? [one] : []
  }
  if (input.model !== undefined) {
    const matched = endpoints.filter(e => e.model === input.model || (e.models?.includes(input.model!) ?? false))
    if (matched.length > 0) return matched
  }
  return endpoints
}

export function unknownEndpointText(name: string, endpoints: Endpoint[]): string {
  return `endpoint ${name} is not configured; configured endpoints: ${endpoints.map(e => e.name).join(', ')}`
}

// The ordered endpoint list in try order: default mark first, then ascending priority, then entries without
// priority in file order (with the /config endpoint first when no entry has default: true, else last).
// The file is read at every call. A deny never quotes the file's content (it holds keys).
export function hasConfigureEndpoint(settings: Settings): boolean {
  const defaultRunner = settings.runner ?? 'builtin'
  return defaultRunner === 'builtin'
    ? Boolean(settings.baseUrl && settings.model)
    : Boolean(settings.model)
}

export async function loadEndpointList(
  settings: Settings,
  deps: Deps,
  pluginContext?: PluginContext,
): Promise<
  | { endpoints: Endpoint[]; snapshotIgnore?: string[]; endpointsFile: EndpointsFileInfo; defaultName?: string }
  | { deny: string; endpointsFile: EndpointsFileInfo }
> {
  const endpointsFile = await resolveEndpointsFile(settings, deps, pluginContext)
  if (settings.runner !== undefined && !isRunnerKind(settings.runner)) {
    return { deny: 'runner must be builtin, opencode, or pi', endpointsFile }
  }
  if (settings.baseUrl !== '' && !validateBaseUrl(settings.baseUrl)) {
    return { deny: 'default: base_url must start with http:// or https://', endpointsFile }
  }
  if (settings.contextTokens !== undefined && (typeof settings.contextTokens !== 'number' || !Number.isFinite(settings.contextTokens) || (settings.contextTokens < 0 && settings.contextTokens !== -1))) {
    return { deny: 'default: context_tokens must be -1 (disable), 0 (auto/default), or a positive number', endpointsFile }
  }
  if (settings.compactAtPct !== undefined && (typeof settings.compactAtPct !== 'number' || !Number.isFinite(settings.compactAtPct) || settings.compactAtPct <= 0 || settings.compactAtPct > 100)) {
    return { deny: 'default: compact_at_pct must be a number between 1 and 100', endpointsFile }
  }
  if (settings.sendChatTemplateKwargs !== undefined && typeof settings.sendChatTemplateKwargs !== 'boolean') {
    return { deny: 'default: send_chat_template_kwargs must be a boolean', endpointsFile }
  }
  if (settings.reasoningOffMode !== undefined && !isReasoningOffMode(settings.reasoningOffMode)) {
    return { deny: 'default: reasoning_off_mode must be chat_template_kwargs, reasoning_effort_none, map_to_low, or omit', endpointsFile }
  }
  if (settings.allowUnsandboxedRunners !== undefined && typeof settings.allowUnsandboxedRunners !== 'boolean') {
    return { deny: 'default: allow_unsandboxed_runners must be a boolean', endpointsFile }
  }
  if (settings.stripThinkTags !== undefined && typeof settings.stripThinkTags !== 'boolean') {
    return { deny: 'default: strip_think_tags must be a boolean', endpointsFile }
  }
  if (settings.prefilledThinkTag !== undefined && typeof settings.prefilledThinkTag !== 'boolean') {
    return { deny: 'default: prefilled_think_tag must be a boolean', endpointsFile }
  }
  if (settings.snapshotIgnore !== undefined && !isValidSnapshotIgnore(settings.snapshotIgnore)) {
    return { deny: 'default: snapshot_ignore must be a string or array of strings', endpointsFile }
  }
  if (settings.denyCommands !== undefined && !isValidDenyCommands(settings.denyCommands)) {
    return { deny: 'default: deny_commands must be a string or array of strings', endpointsFile }
  }
  const parsedDefDeny = parseDenyCommands(settings.denyCommands)
  const badDefDeny = invalidDenyPattern(parsedDefDeny)
  if (badDefDeny) {
    return { deny: 'default: deny_commands pattern ' + JSON.stringify(badDefDeny.pattern) + ' is not a valid regular expression: ' + badDefDeny.reason, endpointsFile }
  }
  const parsedDefIgnore = parseSnapshotIgnore(settings.snapshotIgnore)
  let configure: Endpoint | undefined
  if (hasConfigureEndpoint(settings)) {
    const def: Endpoint = {
      name: DEFAULT_ENDPOINT,
      baseUrl: settings.baseUrl ?? '',
      apiKey: settings.apiKey.trim(),
      model: settings.model,
    }
    if (settings.runner !== undefined) def.runner = settings.runner
    if (settings.command !== undefined) def.command = settings.command
    if (settings.args !== undefined) def.args = settings.args
    if (settings.contextTokens !== undefined && (settings.contextTokens === -1 || settings.contextTokens > 0)) def.contextTokens = settings.contextTokens
    if (settings.compactAtPct !== undefined) def.compactAtPct = settings.compactAtPct
    if (settings.sendChatTemplateKwargs !== undefined) def.sendChatTemplateKwargs = settings.sendChatTemplateKwargs
    if (settings.reasoningOffMode !== undefined) def.reasoningOffMode = settings.reasoningOffMode
    if (settings.allowUnsandboxedRunners !== undefined) def.allowUnsandboxedRunners = settings.allowUnsandboxedRunners
    if (settings.stripThinkTags !== undefined) def.stripThinkTags = settings.stripThinkTags
    if (settings.prefilledThinkTag !== undefined) def.prefilledThinkTag = settings.prefilledThinkTag
    if (parsedDefIgnore.length > 0) def.snapshotIgnore = parsedDefIgnore
    if (parsedDefDeny.length > 0) def.denyCommands = parsedDefDeny
    configure = def
  }
  const path = endpointsFile.path
  let where = ''
  let fileEntries: Endpoint[] = []
  let fileSnapshotIgnore: string[] | undefined
  if (path) {
    where = 'endpoints_file ' + path
    if (!path.startsWith('/')) return { deny: where + ': the path must be absolute', endpointsFile }
    let text: string
    try {
      text = await deps.readFile(path)
    } catch {
      return { deny: where + ' cannot be read', endpointsFile }
    }
    let data: unknown
    try {
      data = JSON.parse(text)
    } catch {
      return { deny: where + ' is not valid JSON', endpointsFile }
    }
    const doc = validateEndpointsDocument(data, where, settings, {
      ...(configure ? { configureName: configure.name } : {}),
      ...(endpointsFile.source === 'shared' && pluginContext?.configDir
        ? { sharedDir: normConfigDir(pluginContext.configDir) }
        : {}),
    })
    if ('deny' in doc) return { deny: doc.deny, endpointsFile }
    fileEntries = doc.entries
    fileSnapshotIgnore = doc.snapshotIgnore
  }
  if (!configure && fileEntries.length === 0) {
    const who = pluginContext?.pluginId ? ` for ${pluginContext.pluginId}` : ''
    const settingsName = pluginContext?.hostText?.settingsName ?? NEUTRAL_SETTINGS_NAME
    const hint = pluginContext?.hostText?.noEndpointHint ?? ''
    const rootHint = pluginContext?.pluginRoot ? ` [root: ${pluginContext.pluginRoot}]` : ''
    return {
      deny: `no endpoint configured${who}: set base_url and model in ${settingsName}, or endpoints_file${hint}${rootHint}`,
      endpointsFile,
    }
  }
  for (const [i, ep] of fileEntries.entries()) {
    if (ep.apiKeyFile === undefined) continue
    const atNamed = where + ': entry ' + (i + 1) + ' (' + ep.name + ')'
    let rawKey: string
    try {
      rawKey = await deps.readFile(ep.apiKeyFile)
    } catch {
      return { deny: `${atNamed}: api_key_file ${ep.apiKeyFile} cannot be read`, endpointsFile }
    }
    const trimmed = rawKey.trim()
    if (trimmed.length === 0) {
      return { deny: `${atNamed}: api_key_file ${ep.apiKeyFile} is empty`, endpointsFile }
    }
    if (trimmed.length > 4096 || !/^[\x21-\x7e]+$/.test(trimmed)) {
      return { deny: `${atNamed}: api_key_file ${ep.apiKeyFile} does not hold a single-line key`, endpointsFile }
    }
    ep.apiKey = trimmed
  }
  const endpoints = orderEndpoints(configure, fileEntries)
  const marked = fileEntries.find(e => e.isDefault === true)
  const defaultName = marked ? marked.name : (configure ? configure.name : undefined)
  return {
    endpoints,
    ...(fileSnapshotIgnore !== undefined ? { snapshotIgnore: fileSnapshotIgnore } : {}),
    endpointsFile,
    ...(defaultName !== undefined ? { defaultName } : {}),
  }
}

export async function loadEndpoints(
  settings: Settings,
  deps: Deps,
  pluginContext?: PluginContext,
): Promise<{ endpoints: Endpoint[]; snapshotIgnore?: string[] } | { deny: string }> {
  const r = await loadEndpointList(settings, deps, pluginContext)
  if ('deny' in r) return { deny: r.deny }
  return {
    endpoints: r.endpoints,
    ...(r.snapshotIgnore !== undefined ? { snapshotIgnore: r.snapshotIgnore } : {}),
  }
}

export type HostToolsInfo = boolean | { usesHostTools: boolean; availableHostTools?: readonly string[] }

// Concise tool description built at session.start; never contains any api_key and stays <= 4096 chars.
export function buildToolDescription(
  settings: Settings,
  listed: { endpoints: Endpoint[]; defaultName?: string; endpointsFile?: EndpointsFileInfo } | { deny: string; endpointsFile?: EndpointsFileInfo },
  hostToolsInfo: HostToolsInfo,
  listInfo?: { defaultName?: string; endpointsFile?: EndpointsFileInfo },
): string {
  const usesHostTools = typeof hostToolsInfo === 'boolean' ? hostToolsInfo : hostToolsInfo.usesHostTools
  const availableHostTools = typeof hostToolsInfo === 'boolean' ? undefined : hostToolsInfo.availableHostTools
  const keys = [settings.apiKey.trim()]
  const ef = listInfo?.endpointsFile ?? ('endpointsFile' in listed ? listed.endpointsFile : undefined)
  const defName = listInfo?.defaultName ?? ('defaultName' in listed ? listed.defaultName : undefined)
  const isShared = ef?.source === 'shared' && ef.path
  let prefix: string
  let rest: string
  if ('endpoints' in listed) {
    keys.push(...listed.endpoints.map(e => e.apiKey))
    prefix = isShared
      ? `Configured endpoints (try order; from the shared file ${ef.path}): `
      : 'Configured endpoints (try order): '
    const items = listed.endpoints.map(e => {
      const also = e.models && e.models.length > 0 ? `; also: ${e.models.join(', ')}` : ''
      const defTag = defName !== undefined && e.name === defName ? ' [default]' : ''
      return `${e.name} (${effectiveRunner(e)}, ${e.model}${also})${defTag}`
    }).join(', ')
    rest = items + '.'
  } else {
    prefix = isShared
      ? `Configured endpoints: none ready (from the shared file ${ef.path}: `
      : 'Configured endpoints: none ready ('
    rest = listed.deny + ').'
  }
  const allHost: readonly string[] = ALL_HOST_TOOLS
  const presentHost = availableHostTools ? allHost.filter(t => availableHostTools.includes(t)) : allHost
  const readOnlyHost = ['Read', 'Grep', 'Glob'].filter(t => presentHost.includes(t))
  const missingWrite = allHost.filter(t => !presentHost.includes(t))
  const toolsLine = usesHostTools
    ? missingWrite.length === 0
      ? 'Builtin runner tools: Read, Edit, Write, Grep, Glob, Bash, ask_caller (mode="read_only" allows only Read, Grep, Glob, ask_caller; Grep and Glob are optional). External runners (opencode, pi) are gated like Bash and restricted in mode="read_only" (mode flags win over args).'
      : `Builtin runner tools available: ${[...presentHost, 'ask_caller'].join(', ')} (mode="read_only": ${[...readOnlyHost, 'ask_caller'].join(', ')}; unavailable for write: ${missingWrite.join(', ')}). External runners (opencode, pi) are gated like Bash and restricted in mode="read_only" (mode flags win over args).`
    : 'Builtin runner tools: read_file, write_file, edit_file, shell, ask_caller, plus grep and glob when the host can list folders, stat files and resolve real paths (mode="read_only" allows read_file, grep, glob, ask_caller; grep and glob search only inside write_root).'
  const tail = [
    'Inputs: prompt (required; "" allowed with continue=true or incomplete mutualist_id), mutualist_id, continue, model (without endpoint, a new conversation tries only the endpoints that list this id in model or models, when any does), cwd, write_root (Edit/Write root, default cwd), mode ("write" | "read_only"), reasoning ("off" | "low" | "medium" | "high"), allow_questions (boolean; omitted = allowed with the read_only first-question guard, true = always deliver questions, false = no ask_caller), max_output_tokens, max_steps (1..100), timeout_s (1..600), verify (shell check after the final answer in write mode; the model is told the command, and a non-zero exit starts a repair round), verify_retries (0..5, default 2: repair rounds after a failing verify; none left: status verify_failed), report_path (Markdown report file inside write_root, resolved against cwd, written on done, verify_failed or incomplete: status, endpoint, model, steps, result, files_changed, verify, a unified diff per file changed by Edit/Write; replaces an existing file), hooks ("off" default | "repo": run the PreToolUse and PostToolUse command hooks of <git root>/.claude/settings.json and settings.local.json for Edit, Write and Bash; needs write mode, one permission request per conversation, fixed when the conversation starts; no effect with the opencode and pi runners), instructions ("auto" default: AGENTS.md/CLAUDE.md and .claude/rules of the repo; "off"; or an array of paths), skills (1..8 skill names, full SKILL.md sent), both builtin runner only, first call only; a standing_prompt option or endpoint key is added to the system prompt. endpoint (optional): the name of one endpoint; only that endpoint, no failover; on a continuation it must equal the endpoint of mutualist_id; endpoint: "default" names the endpoint named default; leave endpoint out to use the [default] choice.',
    'Returns JSON { status, mutualist_id, endpoint, endpoint_info, mode, files_changed, files_changed_scope, files_changed_complete?, possible_outside_write?, context_window?, warnings?, result | question, runner, model, steps, requests, usage, timing, served_by?, retry_after_s?, compacted?, verify?, verify_attempts?, report_path?, report_written?, hooks_run, instructions_loaded { entries, total_tokens } }: status done, needs_input (answer with mutualist_id), incomplete (continue with mutualist_id) or verify_failed (verify still exits non-zero; verify holds the last run, verify_attempts the number of runs). report_written is false when the report was not written (warnings gives the reason). hooks_run lists each hook with runs, blocked, failed, timed_out (empty with hooks "off"). After a built-in Edit or Write, a tool result line says when the file changed after the write: read it again before the next edit. Not supported from Claude Code hooks: other events and hook types, updatedInput, allow and ask decisions, transcript_path content, hooks from user settings or plugins.',
  ].join(' ')
  const fixed = toolsLine + ' ' + tail
  const maxEp = Math.max(40, MAX_DESCRIPTION_CHARS - fixed.length - 1)
  const safePrefix = redact(prefix, keys)
  let safeRest = redact(rest, keys)
  const room = maxEp - safePrefix.length
  if (safeRest.length > room) safeRest = safeRest.slice(0, Math.max(0, room - 3)) + '...'
  const safeEp = safePrefix + safeRest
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

export function redactMessage<T extends Message>(msg: T, keys: string[]): T {
  const active = keys.filter(Boolean)
  if (!active.length) return msg
  if (msg.role === 'assistant') {
    const out: AssistantMessage = { ...msg }
    if (typeof out.content === 'string') out.content = redact(out.content, active)
    if (typeof out.reasoning_content === 'string') out.reasoning_content = redact(out.reasoning_content, active)
    if (Array.isArray(out.tool_calls)) {
      out.tool_calls = out.tool_calls.map(tc => {
        if (!tc || typeof tc !== 'object') return tc
        return {
          ...tc,
          ...(typeof tc.id === 'string' ? { id: redact(tc.id, active) } : {}),
          ...(tc.function && typeof tc.function === 'object'
            ? {
                function: {
                  ...(typeof tc.function.name === 'string' ? { name: redact(tc.function.name, active) } : {}),
                  ...(typeof tc.function.arguments === 'string' ? { arguments: redact(tc.function.arguments, active) } : {}),
                },
              }
            : {}),
        } as typeof tc
      })
    }
    return out as T
  }
  if (msg.role === 'tool') {
    return {
      ...msg,
      tool_call_id: redact(msg.tool_call_id, active),
      content: typeof msg.content === 'string' ? redact(msg.content, active) : msg.content,
    }
  }
  return {
    ...msg,
    content: typeof msg.content === 'string' ? redact(msg.content, active) : msg.content,
  }
}

// Non-reversible fingerprint of the active sorted secret set (holds zero key characters).
export function keysFingerprint(keys: string[]): string {
  const uniq = [...new Set(keys.filter(Boolean))].sort()
  if (uniq.length === 0) return 'none'
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (const k of uniq) {
    for (let i = 0; i < k.length; i++) {
      const c = k.charCodeAt(i)
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
      h2 = Math.imul(h2 ^ (c + 1), 0x85ebca6b) >>> 0
    }
    h1 = Math.imul(h1 ^ 0xff, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ 0xfe, 0x85ebca6b) >>> 0
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
}

export const DISCOVERY_RETRY_TTL_MS = 180_000

const discoveredContextCache = new Map<string, number>()
const loweredContextCache = new Map<string, number>()
const discoveredContextAttemptedAt = new Map<string, number>()

function ctxCacheKey(baseUrl: string, model: string): string {
  return `${baseUrl.replace(/\/+$/, '')}::${model}`
}

export function setDiscoveredContextTokens(
  baseUrl: string,
  model: string,
  contextTokens: number,
  nowMs: number = Date.now(),
  opts?: { lowered?: boolean },
): void {
  if (!baseUrl || !model || !Number.isFinite(contextTokens) || contextTokens <= 0) return
  const key = ctxCacheKey(baseUrl, model)
  const val = Math.floor(contextTokens)
  discoveredContextCache.set(key, val)
  discoveredContextAttemptedAt.set(key, nowMs)
  if (opts?.lowered) {
    const prev = loweredContextCache.get(key)
    loweredContextCache.set(key, prev !== undefined ? Math.min(prev, val) : val)
  }
}

export function getDiscoveredContextTokens(baseUrl: string, model: string): number | undefined {
  if (!baseUrl || !model) return undefined
  return discoveredContextCache.get(ctxCacheKey(baseUrl, model))
}

export function getLoweredContextTokens(baseUrl: string, model: string): number | undefined {
  if (!baseUrl || !model) return undefined
  return loweredContextCache.get(ctxCacheKey(baseUrl, model))
}

export function markContextDiscoveryAttempted(baseUrl: string, model: string, nowMs: number = Date.now()): void {
  if (!baseUrl || !model) return
  discoveredContextAttemptedAt.set(ctxCacheKey(baseUrl, model), nowMs)
}

export function hasAttemptedContextDiscovery(baseUrl: string, model: string, nowMs: number = Date.now()): boolean {
  if (!baseUrl || !model) return false
  const key = ctxCacheKey(baseUrl, model)
  if (discoveredContextCache.has(key)) return true
  const ts = discoveredContextAttemptedAt.get(key)
  if (ts === undefined) return false
  return nowMs - ts < DISCOVERY_RETRY_TTL_MS
}

export function clearDiscoveredContextTokens(): void {
  discoveredContextCache.clear()
  loweredContextCache.clear()
  discoveredContextAttemptedAt.clear()
}

export async function discoverContextTokens(
  deps: Pick<Deps, 'fetch'>,
  clock: () => Promise<number>,
  ep: Endpoint,
): Promise<number | undefined> {
  if (effectiveRunner(ep) !== 'builtin' || !ep.baseUrl) return undefined
  const nowMs = await clock()
  if (hasAttemptedContextDiscovery(ep.baseUrl, ep.model, nowMs)) {
    return getDiscoveredContextTokens(ep.baseUrl, ep.model)
  }
  try {
    const base = ep.baseUrl.replace(/\/+$/, '')
    const headers: Record<string, string> = {}
    if (ep.apiKey) headers.authorization = 'Bearer ' + ep.apiKey
    const r = await deps.fetch(base + '/models', {
      method: 'GET',
      headers,
      body: '',
      timeoutMs: 2000,
    })
    if (r.ok) {
      const { contexts } = parseModelsList(r.text)
      const cacheMs = await clock()
      for (const [mId, ctxTok] of contexts) {
        setDiscoveredContextTokens(ep.baseUrl, mId, ctxTok, cacheMs)
      }
      if (getDiscoveredContextTokens(ep.baseUrl, ep.model) === undefined && ep.model) {
        try {
          const sr = await deps.fetch(`${base}/models/${encodeURIComponent(ep.model)}`, {
            method: 'GET',
            headers,
            body: '',
            timeoutMs: 2000,
          })
          if (sr.ok) {
            const singleCtx = parseSingleModelContext(sr.text)
            if (singleCtx !== undefined) {
              const singleCacheMs = await clock()
              setDiscoveredContextTokens(ep.baseUrl, ep.model, singleCtx, singleCacheMs)
            }
          }
        } catch { /* silent catch on /models/<id> probe */ }
      }
    }
    return getDiscoveredContextTokens(ep.baseUrl, ep.model)
  } catch {
    return undefined
  } finally {
    const finishMs = await clock()
    markContextDiscoveryAttempted(ep.baseUrl, ep.model, finishMs)
  }
}

export function parseSingleModelContext(text: string): number | undefined {
  try {
    const data = JSON.parse(text) as unknown
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined
    const rec = data as Record<string, unknown>
    const direct = extractModelContextTokens(rec)
    if (direct !== undefined) return direct
    if (typeof rec.model === 'object' && rec.model !== null && !Array.isArray(rec.model)) {
      const m = extractModelContextTokens(rec.model as Record<string, unknown>)
      if (m !== undefined) return m
    }
    if (typeof rec.data === 'object' && rec.data !== null && !Array.isArray(rec.data)) {
      return extractModelContextTokens(rec.data as Record<string, unknown>)
    }
    return undefined
  } catch {
    return undefined
  }
}

export function parseContextLimitFrom400(msg: string): number | undefined {
  const patterns = [
    /maximum context length is (\d+)/i,
    /available context size \((\d+)(?:\s*tokens?)?\)/i,
    /n_ctx[=:\s]+(\d+)/i,
    /context (?:window|limit)(?: of| is)? (\d+)/i,
  ]
  for (const re of patterns) {
    const m = re.exec(msg)
    if (m?.[1]) {
      const n = Number(m[1])
      if (Number.isFinite(n) && n > 0) return Math.floor(n)
    }
  }
  return undefined
}

// D3: the prompt size an overflow error names (OpenAI, vLLM and llama.cpp wordings); undefined when it names none.
export function parsePromptTokensFrom400(msg: string): number | undefined {
  const patterns = [
    /your messages resulted in (\d+) tokens/i,
    /\((\d+) in the messages/i,
    /prompt contains at least (\d+) input tokens/i,
    /request \((\d+) tokens\) exceeds/i,
    /prompt (?:has|is|contains) (\d+) tokens/i,
  ]
  for (const re of patterns) {
    const m = re.exec(msg)
    if (m?.[1]) {
      const n = Number(m[1])
      if (Number.isFinite(n) && n > 0) return Math.floor(n)
    }
  }
  return undefined
}

export function parseModelsList(text: string): { ids: string[]; contexts: Map<string, number> } {
  const contexts = new Map<string, number>()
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
        const rec = item as Record<string, unknown>
        const id = typeof rec.id === 'string' && rec.id !== ''
          ? rec.id
          : typeof rec.name === 'string' && rec.name !== ''
            ? rec.name
            : undefined
        if (id) {
          ids.push(id)
          const ctx = extractModelContextTokens(rec)
          if (ctx !== undefined) contexts.set(id, ctx)
        }
      }
    }
    return { ids, contexts }
  } catch {
    return { ids: [], contexts }
  }
}

export function extractModelContextTokens(rec: Record<string, unknown>): number | undefined {
  const meta = typeof rec.meta === 'object' && rec.meta !== null && !Array.isArray(rec.meta)
    ? (rec.meta as Record<string, unknown>)
    : undefined
  const activeFieldNames = [
    'slot_context_length',
    'n_ctx_slot',
    'n_ctx',
    'effective_context_length',
    'context_length',
    'max_model_len',
    'context_window',
    'max_context_length',
    'max_input_tokens',
    'max_position_embeddings',
  ] as const
  const candidates: unknown[] = []
  for (const field of activeFieldNames) candidates.push(rec[field])
  if (meta) {
    for (const field of activeFieldNames) candidates.push(meta[field])
  }
  candidates.push(meta?.n_ctx_train, rec.n_ctx_train)
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c) && c > 0) return Math.floor(c)
  }
  return undefined
}
