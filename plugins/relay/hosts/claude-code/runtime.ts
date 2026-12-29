import type { EngineInterface } from 'claude-code'
import {
  appendStepLog,
  buildWakeMessage,
  errorMessage,
  hasControlChars,
  humanizeStepLabel,
  isActiveStatus,
  normalizeUsage,
  parseToolCalls,
  redact,
  safeInvalidateUi,
  safeUiLog,
  stripControl,
  truncateText,
  VALID_REASONING_EFFORTS,
  type ReasoningEffort,
  type RelayOptionsState,
  type RelayRuntime,
  type SubscriberHandle,
  type TerminalWakeEventType,
  type TrackedJob,
  type WakePath,
  type WireMode,
} from './types'
import { abortPuppetForJob, hasActivePuppet, notifyPuppetJobUpdate } from './puppet-ops'

const DEFAULT_MAX_CONCURRENT = 8
const DEFAULT_WIRE_MODE = 'chat_bridge'
const MAX_STATUS_TEXT_CHARS = 180
const MAX_MODEL_DESCRIPTION_CHARS = 512
const MAX_RECONNECT_ATTEMPTS = 3
const MAX_BUFFERED_EVENTS_PER_JOB = 64
const MAX_BUFFERED_JOBS = 32
const MAX_LOG_ERROR_CHARS = 240

export function terminalEventTypeForStatus(status: string): TerminalWakeEventType | null {
  if (status === 'done') return 'job.done'
  if (status === 'failed') return 'job.failed'
  if (status === 'cancelled') return 'job.cancelled'
  return null
}

export function statusForWakeEvent(
  evType: 'job.ask_boss' | TerminalWakeEventType | null,
  fallback = 'done',
): string {
  if (evType === 'job.ask_boss') return 'waiting_for_boss'
  if (evType === 'job.done') return 'done'
  if (evType === 'job.failed') return 'failed'
  if (evType === 'job.cancelled') return 'cancelled'
  return fallback
}

export function validateBaseUrl(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: false, error: 'base_url must be a string' }
  if (hasControlChars(raw)) return { ok: false, error: 'base_url must not contain control characters' }
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return { ok: true, value: '' }
  try {
    const parsed = new URL(trimmed)
    if (parsed.username || parsed.password) {
      return { ok: false, error: 'invalid base_url: embedded URL credentials are not allowed' }
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: 'base_url must start with http:// or https://' }
    }
    return { ok: true, value: trimmed }
  } catch {
    return { ok: false, error: trimmed.includes('@') ? 'invalid base_url' : `invalid base_url: ${trimmed}` }
  }
}

export function validateModel(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: false, error: 'model must be a string' }
  if (hasControlChars(raw)) return { ok: false, error: 'model must not contain control characters' }
  return { ok: true, value: raw.trim() }
}

export function validateApiKey(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: false, error: 'api_key must be a string' }
  if (hasControlChars(raw)) return { ok: false, error: 'api_key must not contain control characters' }
  return { ok: true, value: raw.trim() }
}

export function parseMaxConcurrent(raw: unknown): { ok: true; value: number | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: undefined }
  if (typeof raw === 'string') {
    if (hasControlChars(raw)) return { ok: false, error: 'max_concurrent must not contain control characters' }
    const s = raw.trim()
    if (!/^-?\d+$/.test(s)) return { ok: false, error: 'max_concurrent must be an integer between 1 and 64' }
    const num = Number(s)
    if (!Number.isSafeInteger(num) || num < 1 || num > 64) {
      return { ok: false, error: 'max_concurrent must be an integer between 1 and 64' }
    }
    return { ok: true, value: num }
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 1 || raw > 64) {
    return { ok: false, error: 'max_concurrent must be an integer between 1 and 64' }
  }
  return { ok: true, value: raw }
}

export function parseWireMode(raw: unknown): { ok: true; value: WireMode | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: undefined }
  if (typeof raw !== 'string') return { ok: false, error: 'wire_mode must be "chat_bridge" or "responses"' }
  if (hasControlChars(raw)) return { ok: false, error: 'wire_mode must not contain control characters' }
  const mode = raw.trim()
  if (mode !== 'chat_bridge' && mode !== 'responses') {
    return { ok: false, error: 'wire_mode must be "chat_bridge" or "responses"' }
  }
  return { ok: true, value: mode }
}

const VALID_REASONING_EFFORT_SET = new Set<string>(VALID_REASONING_EFFORTS)

export function parseReasoningEffort(raw: unknown): { ok: true; value: ReasoningEffort | undefined } | { ok: false; error: string } {
  const allowed = VALID_REASONING_EFFORTS.join(', ')
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: undefined }
  if (typeof raw !== 'string') return { ok: false, error: `reasoning_effort must be one of ${allowed}` }
  if (hasControlChars(raw)) return { ok: false, error: 'reasoning_effort must not contain control characters' }
  const val = raw.trim().toLowerCase()
  if (!VALID_REASONING_EFFORT_SET.has(val)) {
    return { ok: false, error: `reasoning_effort must be one of ${allowed}` }
  }
  return { ok: true, value: val as ReasoningEffort }
}

export function resolvePath(base: string, target: string): string {
  const combined = target.startsWith('/') ? target : `${base.replace(/\/+$/, '')}/${target}`
  const parts: string[] = []
  for (const seg of combined.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (parts.length > 0) parts.pop()
      continue
    }
    parts.push(seg)
  }
  return '/' + parts.join('/')
}

function decodeBase64Utf8(b64: string): string {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new TextDecoder().decode(bytes)
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch { /* fall through */ }
  return null
}

function buildChildEnv(state: RelayOptionsState): Record<string, string> | undefined {
  if (!state.apiKey) return undefined
  const env: Record<string, string> = {
    RELAY_API_KEY: state.apiKey,
  }
  if (state.baseUrlRaw !== undefined && state.baseUrlRaw !== '') {
    const baseUrl = validateBaseUrl(state.baseUrlRaw)
    if (baseUrl.ok && baseUrl.value) {
      env.RELAY_BASE_URL = baseUrl.value
    }
  }
  return env
}

async function resolveRelayctl($: EngineInterface): Promise<string> {
  const root = ($.plugin.root || '').replace(/\/+$/, '')
  const inSkill = `${root}/skills/relay/bin/relayctl`
  if (await $.fs.exists(inSkill).catch(() => false)) return inSkill
  const inBin = `${root}/bin/relayctl`
  if (await $.fs.exists(inBin).catch(() => false)) return inBin
  return inSkill
}

async function readTrimmedEnv(p: Promise<string | undefined>): Promise<string> {
  try {
    const v = await p
    return typeof v === 'string' ? v.trim() : ''
  } catch {
    return ''
  }
}

export interface RelayModelProfile {
  name: string
  model: string
  description: string
  base_url?: string
  wire_mode?: string
  reasoning_effort?: ReasoningEffort
  max_concurrent?: number
  has_api_key?: boolean
}

export interface RelayModelsCatalog {
  defaultModel: string
  entries: RelayModelProfile[]
  byName: Record<string, RelayModelProfile>
}

const FORBIDDEN_MODEL_NAMES = new Set(['__proto__', 'constructor', 'prototype'])

function emptyModelsCatalog(): RelayModelsCatalog {
  return { defaultModel: '', entries: [], byName: Object.create(null) as Record<string, RelayModelProfile> }
}

export function lookupModelProfile(
  catalog: RelayModelsCatalog,
  key: string,
): RelayModelProfile | undefined {
  if (!key || FORBIDDEN_MODEL_NAMES.has(key)) return undefined
  return Object.prototype.hasOwnProperty.call(catalog.byName, key)
    ? catalog.byName[key]
    : undefined
}

function nonEmptySingleLine(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  if (hasControlChars(raw)) return ''
  return raw.trim()
}

function expandTildePath(p: string, home: string): string {
  if (!home) return p
  if (p === '~') return home
  if (p.startsWith('~/')) return `${home.replace(/\/+$/, '')}/${p.slice(2)}`
  return p
}

async function resolveRelayConfigLocation($: EngineInterface): Promise<{ cfgPath: string; home: string }> {
  const home = await readTrimmedEnv($.env.get('HOME'))
  const explicitCfg = await readTrimmedEnv($.env.get('RELAY_CONFIG'))
  const explicitRelayHome = await readTrimmedEnv($.env.get('RELAY_HOME'))
  const explicitJdHome = await readTrimmedEnv($.env.get('JUNK_DRAWER_HOME'))

  let cfgPath = ''
  if (explicitCfg) {
    cfgPath = expandTildePath(explicitCfg, home)
  } else if (explicitRelayHome) {
    cfgPath = `${expandTildePath(explicitRelayHome, home).replace(/\/+$/, '')}/config.json`
  } else if (explicitJdHome) {
    cfgPath = `${expandTildePath(explicitJdHome, home).replace(/\/+$/, '')}/relay/config.json`
  } else if (home) {
    cfgPath = `${home.replace(/\/+$/, '')}/.junk-drawer/relay/config.json`
  }
  if (cfgPath && !cfgPath.startsWith('/')) {
    const cwd = (await $.session.cwd().catch(() => undefined)) || '/'
    cfgPath = resolvePath(cwd, cfgPath)
  }
  return { cfgPath, home }
}

async function readRelayConfigObject(
  $: EngineInterface,
): Promise<{ cfgPath: string; home: string; parsed: Record<string, unknown> | null }> {
  try {
    const { cfgPath, home } = await resolveRelayConfigLocation($)
    if (!cfgPath) return { cfgPath: '', home, parsed: null }
    if (!(await $.fs.exists(cfgPath).catch(() => false))) {
      return { cfgPath, home, parsed: null }
    }
    const raw = await $.fs.read(cfgPath).catch(() => undefined)
    const parsed = typeof raw === 'string' ? parseJsonObject(raw) : null
    return { cfgPath, home, parsed }
  } catch {
    return { cfgPath: '', home: '', parsed: null }
  }
}

function sanitizeSingleLineToken(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return stripControl(raw).replace(/\s+/g, ' ').trim()
}

async function collectKeyFileSecret(
  rt: RelayRuntime,
  $: EngineInterface,
  cfgPath: string,
  home: string,
  rawKeyFileVal: unknown,
  minLen = 4,
): Promise<void> {
  if (typeof rawKeyFileVal !== 'string' || !rawKeyFileVal.trim()) return
  try {
    const rawKeyFile = expandTildePath(rawKeyFileVal.trim(), home)
    const lastSlash = cfgPath.lastIndexOf('/')
    const cfgDir = lastSlash > 0 ? cfgPath.slice(0, lastSlash) : '/'
    const keyFilePath = rawKeyFile.startsWith('/') ? rawKeyFile : resolvePath(cfgDir, rawKeyFile)
    if (await $.fs.exists(keyFilePath).catch(() => false)) {
      const keyRaw = await $.fs.read(keyFilePath).catch(() => undefined)
      if (typeof keyRaw === 'string') {
        const trimmed = keyRaw.trim()
        if (trimmed.length >= minLen && !hasControlChars(trimmed)) {
          rt.options.knownSecrets.add(trimmed)
        }
      }
    }
  } catch { /* ignore unreadable key file */ }
}

async function collectPerModelSecrets(
  rt: RelayRuntime,
  $: EngineInterface,
  cfgPath: string,
  home: string,
  modelsRaw: unknown,
): Promise<void> {
  if (!modelsRaw || typeof modelsRaw !== 'object' || Array.isArray(modelsRaw)) return
  for (const [rawName, rawEntry] of Object.entries(modelsRaw as Record<string, unknown>)) {
    if (FORBIDDEN_MODEL_NAMES.has(rawName.trim())) continue
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue
    const entry = rawEntry as Record<string, unknown>
    if (typeof entry.api_key === 'string') {
      const key = entry.api_key.trim()
      if (key.length >= 4 && !hasControlChars(key)) {
        rt.options.knownSecrets.add(key)
      }
    }
    await collectKeyFileSecret(rt, $, cfgPath, home, entry.api_key_file, 4)
  }
}

export async function seedKnownSecrets(rt: RelayRuntime, $: EngineInterface): Promise<void> {
  const relayKey = await readTrimmedEnv($.env.get('RELAY_API_KEY'))
  if (relayKey.length >= 4 && !hasControlChars(relayKey)) rt.options.knownSecrets.add(relayKey)

  const { cfgPath, home, parsed } = await readRelayConfigObject($)
  if (parsed) {
    if (typeof parsed.api_key === 'string') {
      const topKey = parsed.api_key.trim()
      if (topKey.length >= 4 && !hasControlChars(topKey)) {
        rt.options.knownSecrets.add(topKey)
      }
    }
    await collectKeyFileSecret(rt, $, cfgPath, home, parsed.api_key_file, 4)
    await collectPerModelSecrets(rt, $, cfgPath, home, parsed.models)
  }
}

export async function readModelsCatalog(rt: RelayRuntime, $: EngineInterface): Promise<RelayModelsCatalog> {
  try {
    const { cfgPath, home, parsed } = await readRelayConfigObject($)
    if (!parsed) return emptyModelsCatalog()

    const defaultModel = nonEmptySingleLine(parsed.model)
    const entries: RelayModelProfile[] = []
    const byName = Object.create(null) as Record<string, RelayModelProfile>

    if (parsed.models && typeof parsed.models === 'object' && !Array.isArray(parsed.models)) {
      await collectPerModelSecrets(rt, $, cfgPath, home, parsed.models)
      for (const [rawName, rawEntry] of Object.entries(parsed.models as Record<string, unknown>)) {
        const name = nonEmptySingleLine(rawName)
        if (!name || FORBIDDEN_MODEL_NAMES.has(name) || !rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue
        const entry = rawEntry as Record<string, unknown>
        const rawDescription = nonEmptySingleLine(entry.description)
        if (!rawDescription) continue
        const description = rawDescription.length > MAX_MODEL_DESCRIPTION_CHARS
          ? rawDescription.slice(0, MAX_MODEL_DESCRIPTION_CHARS).trimEnd()
          : rawDescription
        if (!description) continue

        const model = nonEmptySingleLine(entry.model) || name
        const baseUrlRes = typeof entry.base_url === 'string' ? validateBaseUrl(entry.base_url) : null
        const baseUrl = baseUrlRes && baseUrlRes.ok && baseUrlRes.value ? baseUrlRes.value : undefined
        const wireModeRes = parseWireMode(entry.wire_mode)
        const wireMode = wireModeRes.ok ? wireModeRes.value : undefined
        const reasoningEffortRes = parseReasoningEffort(entry.reasoning_effort)
        const reasoningEffort = reasoningEffortRes.ok ? reasoningEffortRes.value : undefined
        const maxConcurrentRes = parseMaxConcurrent(entry.max_concurrent)
        const maxConcurrent = maxConcurrentRes.ok ? maxConcurrentRes.value : undefined
        const hasApiKey = Boolean(
          (typeof entry.api_key === 'string' && entry.api_key.trim()) ||
          (typeof entry.api_key_file === 'string' && entry.api_key_file.trim()),
        )

        const profile: RelayModelProfile = {
          name,
          model,
          description,
          ...(baseUrl ? { base_url: baseUrl } : {}),
          ...(wireMode ? { wire_mode: wireMode } : {}),
          ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
          ...(maxConcurrent !== undefined ? { max_concurrent: maxConcurrent } : {}),
          has_api_key: hasApiKey,
        }
        entries.push(profile)
        byName[name] = profile
      }
    }

    return { defaultModel, entries, byName }
  } catch {
    return emptyModelsCatalog()
  }
}

export function buildWorkerStartDescription(
  baseDescription: string,
  catalog: RelayModelsCatalog,
  effectiveDefaultModel?: string,
): string {
  if (catalog.entries.length === 0) return baseDescription
  const def = sanitizeSingleLineToken(effectiveDefaultModel) || sanitizeSingleLineToken(catalog.defaultModel)
  const lines: string[] = [
    baseDescription,
    '',
    `Configured relay models (pass \`model\` as alias or raw ID; default: ${def || 'none'}):`,
  ]
  for (const entry of catalog.entries) {
    const parts: string[] = [`- ${entry.name}`]
    if (def && entry.name === def) parts.push('(default)')
    if (entry.model && entry.model !== entry.name) parts.push(`[${entry.model}]`)
    const hints: string[] = []
    if (entry.wire_mode) hints.push(entry.wire_mode)
    if (entry.reasoning_effort) hints.push(`effort ${entry.reasoning_effort}`)
    if (entry.base_url) hints.push('custom endpoint')
    if (entry.max_concurrent !== undefined) hints.push(`max ${entry.max_concurrent}`)
    if (hints.length > 0) parts.push(`(${hints.join(', ')})`)
    lines.push(`${parts.join(' ')}: ${entry.description}`)
  }
  return lines.join('\n')
}

export async function buildConfigFlags(
  _envHost: EngineInterface,
  state: RelayOptionsState,
  overrides: {
    base_url?: unknown
    model?: unknown
    reasoning_effort?: unknown
    max_concurrent?: unknown
    wire_mode?: unknown
  } = {},
  profile?: RelayModelProfile,
): Promise<{ ok: true; flags: string[] } | { ok: false; error: string }> {
  const flags: string[] = []

  if (overrides.base_url !== undefined && overrides.base_url !== '') {
    const v = validateBaseUrl(overrides.base_url)
    if (!v.ok) return v
    if (v.value) flags.push('--base-url', v.value)
  } else if (!profile?.base_url && state.baseUrlRaw !== undefined && state.baseUrlRaw !== '') {
    const v = validateBaseUrl(state.baseUrlRaw)
    if (!v.ok) return v
    if (v.value) {
      flags.push('--base-url', v.value)
    }
  }

  if (overrides.model !== undefined && overrides.model !== '') {
    const v = validateModel(overrides.model)
    if (!v.ok) return v
    if (v.value) flags.push('--model', v.value)
  } else if (state.modelRaw !== undefined && state.modelRaw !== '') {
    const v = validateModel(state.modelRaw)
    if (!v.ok) return v
    if (v.value) flags.push('--model', v.value)
  }

  if (overrides.wire_mode !== undefined && overrides.wire_mode !== '') {
    const v = parseWireMode(overrides.wire_mode)
    if (!v.ok) return v
    if (v.value) flags.push('--wire-mode', v.value)
  } else if (!profile?.wire_mode && state.wireModeRaw !== undefined && state.wireModeRaw !== '') {
    const v = parseWireMode(state.wireModeRaw)
    if (!v.ok) return v
    if (v.value && (state.wireModeCustomized || v.value !== DEFAULT_WIRE_MODE)) {
      flags.push('--wire-mode', v.value)
    }
  }

  if (overrides.reasoning_effort !== undefined && overrides.reasoning_effort !== '') {
    const v = parseReasoningEffort(overrides.reasoning_effort)
    if (!v.ok) return v
    if (v.value) flags.push('--reasoning-effort', v.value)
  } else if (!profile?.reasoning_effort && state.reasoningEffortRaw !== undefined && state.reasoningEffortRaw !== '') {
    const v = parseReasoningEffort(state.reasoningEffortRaw)
    if (!v.ok) return v
    if (v.value) flags.push('--reasoning-effort', v.value)
  }

  if (overrides.max_concurrent !== undefined && overrides.max_concurrent !== '') {
    const v = parseMaxConcurrent(overrides.max_concurrent)
    if (!v.ok) return v
    if (v.value !== undefined) flags.push('--max-concurrent', String(v.value))
  } else if (state.maxConcurrentRaw !== undefined && state.maxConcurrentRaw !== '') {
    const v = parseMaxConcurrent(state.maxConcurrentRaw)
    if (!v.ok) return v
    if (v.value !== undefined && (state.maxConcurrentCustomized || v.value !== DEFAULT_MAX_CONCURRENT)) {
      flags.push('--max-concurrent', String(v.value))
    }
  }

  return { ok: true, flags }
}

function formatStatusLine(jobs: Iterable<TrackedJob>): string | undefined {
  const active = [...jobs]
    .filter(j => isActiveStatus(j.status))
    .sort((a, b) => b.updatedAt - a.updatedAt)
  if (active.length === 0) return undefined

  const waiting = active.filter(j => j.status === 'waiting_for_boss').length
  const queued = active.filter(j => j.status === 'queued').length
  const counts: string[] = [`${active.length} active`]
  if (waiting > 0) counts.push(`${waiting} waiting`)
  if (queued > 0) counts.push(`${queued} queued`)

  const latest = active[0]!
  const shortId = latest.jobId.length > 16 ? latest.jobId.slice(0, 16) : latest.jobId
  let activity: string
  if (latest.status === 'waiting_for_boss') {
    activity = `${shortId} ask_boss: ${truncateText(latest.pendingQuestion || 'question pending', 60)}`
  } else if (latest.activeTool) {
    activity = `${shortId} step ${latest.steps}: ${truncateText(latest.activeTool, 40)}`
  } else if (latest.steps > 0) {
    activity = `${shortId} step ${latest.steps}`
  } else {
    activity = `${shortId} ${latest.status}`
  }

  const line = `${counts.join(', ')} | ${activity}`
  return line.length > MAX_STATUS_TEXT_CHARS ? line.slice(0, MAX_STATUS_TEXT_CHARS - 1) + '…' : line
}

export function syncStatusUi(rt: RelayRuntime, $: EngineInterface, force = false): void {
  // When Option 3 puppets + AgentRow are active, keep $.ui.status clean (undefined) to avoid status-bar spam.
  const rawText = rt.puppetsEnabled ? undefined : formatStatusLine(rt.trackedJobs.values())
  const nextText = rawText ? redact(rawText, rt.options.knownSecrets) : undefined
  if (force || nextText !== rt.lastRenderedStatus) {
    rt.lastRenderedStatus = nextText
    try {
      $.ui.status(nextText)
    } catch { /* ignore when UI surface is absent */ }
  }
  safeInvalidateUi($)
}

export function mergeMetadataIntoJob(job: TrackedJob, src: Record<string, unknown>): void {
  if (typeof src.label === 'string' && src.label.trim()) {
    job.label = src.label.trim()
  }
  if (typeof src.model === 'string' && src.model.trim()) {
    job.model = src.model.trim()
  }
  if (typeof src.sandbox === 'string' && src.sandbox.trim()) {
    job.sandbox = src.sandbox.trim()
  }
  if (typeof src.read_only === 'boolean') {
    job.readOnly = src.read_only
  }
  if (typeof src.cwd === 'string' && src.cwd.trim()) {
    job.cwd = src.cwd.trim()
  }
  if (typeof src.active_step_label === 'string' && src.active_step_label.trim()) {
    job.activeStepLabel = src.active_step_label.trim()
  } else if (src.active_step_label === null) {
    job.activeStepLabel = null
  }
  const usage = normalizeUsage(src.usage)
  if (usage) {
    job.usage = usage
  }
  const toolCalls = parseToolCalls(src.tool_calls)
  if (toolCalls) {
    job.toolCalls = toolCalls
  }
  if (typeof src.started_at === 'number' && Number.isFinite(src.started_at)) {
    job.startedAt = src.started_at
  }
  if (typeof src.completed_at === 'number' && Number.isFinite(src.completed_at)) {
    job.completedAt = src.completed_at
  }
  if (typeof src.output_text === 'string' && src.output_text.length > 0) {
    job.outputText = src.output_text
  }
  if (typeof src.error === 'string' && src.error.length > 0) {
    job.error = src.error
  }
}

export async function runRelayctl(
  rt: RelayRuntime,
  $: EngineInterface,
  args: string[],
  opts: { cwd?: string; timeoutMs?: number; allowNonZeroJson?: boolean } = {},
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; deny: string }> {
  await seedKnownSecrets(rt, $).catch(() => undefined)
  const relayctl = await resolveRelayctl($)
  const childEnv = buildChildEnv(rt.options)
  try {
    const res = await $.process.run([relayctl, ...args], {
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(childEnv ? { env: childEnv } : {}),
    })
    const parsed = parseJsonObject(res.stdout)
    if (res.exitCode !== 0 && !(opts.allowNonZeroJson && parsed)) {
      const detail = res.stderr.trim() || res.stdout.trim() || `relayctl exited ${res.exitCode}`
      return { ok: false, deny: redact(`relay: ${detail}`, rt.options.knownSecrets) }
    }
    if (!parsed) {
      const detail = res.stderr.trim() || 'relayctl returned invalid JSON'
      return { ok: false, deny: redact(`relay: ${detail}`, rt.options.knownSecrets) }
    }
    return { ok: true, data: parsed }
  } catch (err) {
    return { ok: false, deny: redact(`relay: ${errorMessage(err)}`, rt.options.knownSecrets) }
  }
}

export async function logWakeToRelayd(
  rt: RelayRuntime,
  $: EngineInterface,
  entry: {
    jobId: string
    status: string
    path: WakePath
    outcome: 'ok' | 'dropped' | 'failed' | 'error'
    error?: string
  },
): Promise<void> {
  const cleanError = entry.error
    ? truncateText(redact(entry.error, rt.options.knownSecrets), MAX_LOG_ERROR_CHARS)
    : ''
  safeUiLog(
    $,
    `relay wake: job=${entry.jobId} status=${entry.status} path=${entry.path} outcome=${entry.outcome}${cleanError ? ` error=${cleanError}` : ''}`,
  )
  try {
    const relayctl = await resolveRelayctl($)
    await $.process.run(
      [
        relayctl,
        'log',
        '--job', entry.jobId,
        '--status', entry.status,
        '--path', entry.path,
        '--outcome', entry.outcome,
        ...(cleanError ? ['--error', cleanError] : []),
      ],
      { timeoutMs: 2000 },
    )
  } catch { /* logging failures must never break wake delivery or tests */ }
}

async function submitPromptWakeup(
  rt: RelayRuntime,
  $: EngineInterface,
  text: string,
): Promise<{ delivered: boolean; outcome: 'ok' | 'dropped' | 'error'; error?: string }> {
  try {
    const r = await $.prompt.submit({ text, wait: false })
    if (r && 'drop' in r && r.drop) {
      const dropReason = String(r.drop)
      safeUiLog($, `relay wakeup dropped: ${dropReason}`)
      return { delivered: false, outcome: 'dropped', error: dropReason }
    }
    return { delivered: true, outcome: 'ok' }
  } catch (err) {
    const errText = redact(errorMessage(err), rt.options.knownSecrets)
    safeUiLog($, `relay wakeup failed: ${errText}`)
    return { delivered: false, outcome: 'error', error: errText }
  }
}

export async function deliverWakeup(
  rt: RelayRuntime,
  $: EngineInterface,
  evType: 'job.ask_boss' | TerminalWakeEventType,
  ev: Record<string, unknown>,
  job: TrackedJob,
  opts?: { wakePath?: WakePath },
): Promise<void> {
  // Zero duplicate delivery: when an active puppet owns terminal completion, SubagentHandback delivers the report.
  // Mid-turn ask_boss questions STILL wake the main loop immediately via $.prompt.submit({ wait: false }).
  if (evType !== 'job.ask_boss' && hasActivePuppet(rt, job)) {
    notifyPuppetJobUpdate(rt, $, job.jobId)
    return
  }

  const askId = (typeof ev.call_id === 'string' && ev.call_id)
    ? ev.call_id
    : (typeof ev.pending_call_id === 'string' && ev.pending_call_id)
      ? ev.pending_call_id
      : (typeof ev.turn_id === 'string' && ev.turn_id)
        ? ev.turn_id
        : (job.turnId || `t${job.turnCount}-a${job.askCount}`)
  const wakeKey = evType === 'job.ask_boss'
    ? `ask:${askId}`
    : `${evType}:${job.turnCount}`
  if (job.lastWakeKey === wakeKey || job.inFlightWakeKey === wakeKey) return

  const wakeStatus = statusForWakeEvent(evType, job.status)
  job.inFlightWakeKey = wakeKey
  let delivered = false
  try {
    const msg = buildWakeMessage(evType, ev, job, rt.options.knownSecrets)
    if (job.callerAgentId) {
      const targetAgentId = job.callerAgentId
      try {
        const res = await $.session.send({ to: { agentId: targetAgentId }, text: msg })
        if (res?.isDelivered) {
          delivered = true
          await logWakeToRelayd(rt, $, {
            jobId: job.jobId,
            status: wakeStatus,
            path: 'session_send',
            outcome: 'ok',
          })
        } else {
          const reason = res?.reason ? String(res.reason) : 'unreachable'
          await logWakeToRelayd(rt, $, {
            jobId: job.jobId,
            status: wakeStatus,
            path: 'session_send',
            outcome: 'failed',
            error: reason,
          })
          job.callerAgentId = undefined
          const fallback = `[relay] (subagent ${targetAgentId} unreachable${res?.reason ? `: ${res.reason}` : ''}) ${msg}`
          const fbRes = await submitPromptWakeup(rt, $, fallback)
          delivered = fbRes.delivered
          await logWakeToRelayd(rt, $, {
            jobId: job.jobId,
            status: wakeStatus,
            path: 'session_send_fallback',
            outcome: fbRes.outcome,
            error: fbRes.error,
          })
        }
      } catch (err) {
        const errText = redact(errorMessage(err), rt.options.knownSecrets)
        await logWakeToRelayd(rt, $, {
          jobId: job.jobId,
          status: wakeStatus,
          path: 'session_send',
          outcome: 'error',
          error: errText,
        })
        job.callerAgentId = undefined
        const fallback = `[relay] (subagent ${targetAgentId} delivery error: ${errText}) ${msg}`
        const fbRes = await submitPromptWakeup(rt, $, fallback)
        delivered = fbRes.delivered
        await logWakeToRelayd(rt, $, {
          jobId: job.jobId,
          status: wakeStatus,
          path: 'session_send_fallback',
          outcome: fbRes.outcome,
          error: fbRes.error,
        })
      }
    } else {
      const res = await submitPromptWakeup(rt, $, msg)
      delivered = res.delivered
      await logWakeToRelayd(rt, $, {
        jobId: job.jobId,
        status: wakeStatus,
        path: opts?.wakePath ?? 'prompt_submit',
        outcome: res.outcome,
        error: res.error,
      })
    }
    if (delivered) {
      job.lastWakeKey = wakeKey
    }
  } finally {
    if (job.inFlightWakeKey === wakeKey) {
      job.inFlightWakeKey = null
    }
  }
}

export async function deliverTerminalFallback(
  rt: RelayRuntime,
  $: EngineInterface,
  job: TrackedJob,
  evType: TerminalWakeEventType,
): Promise<void> {
  const ev: Record<string, unknown> = {
    output_text: job.outputText,
    error: job.error,
  }
  await deliverWakeup(rt, $, evType, ev, job, { wakePath: 'prompt_submit_fallback' })
}

function bufferEarlyEvent(rt: RelayRuntime, jobId: string, ev: Record<string, unknown>): void {
  if (rt.pendingStarts <= 0) return
  let queue = rt.bufferedEvents.get(jobId)
  if (!queue) {
    if (rt.bufferedEvents.size >= MAX_BUFFERED_JOBS) return
    queue = []
    rt.bufferedEvents.set(jobId, queue)
  }
  if (queue.length < MAX_BUFFERED_EVENTS_PER_JOB) {
    queue.push(ev)
  }
}

export async function applyRelayEvent(rt: RelayRuntime, $: EngineInterface, ev: Record<string, unknown>): Promise<void> {
  const type = typeof ev.type === 'string' ? ev.type : ''
  const jobId = typeof ev.job_id === 'string' ? ev.job_id : ''
  if (!type || !jobId) return
  const job = rt.trackedJobs.get(jobId)
  if (!job) {
    bufferEarlyEvent(rt, jobId, ev)
    return
  }

  job.updatedAt = Date.now()
  if (typeof ev.thread_id === 'string' && ev.thread_id) job.threadId = ev.thread_id
  if (typeof ev.turn_id === 'string' && ev.turn_id) job.turnId = ev.turn_id
  mergeMetadataIntoJob(job, ev)

  switch (type) {
    case 'job.queued': {
      job.status = 'queued'
      job.activeStepLabel = 'queued'
      syncStatusUi(rt, $)
      notifyPuppetJobUpdate(rt, $, jobId)
      return
    }
    case 'job.started': {
      job.status = 'running'
      job.pendingQuestion = null
      if (!job.activeStepLabel) job.activeStepLabel = 'thinking...'
      appendStepLog(job, `started [${job.model || 'default'}]`)
      syncStatusUi(rt, $)
      notifyPuppetJobUpdate(rt, $, jobId)
      return
    }
    case 'job.step': {
      if (typeof ev.step === 'number') job.steps = ev.step
      const phase = typeof ev.phase === 'string' ? ev.phase : ''
      if (phase === 'started') {
        job.activeStep = typeof ev.item_type === 'string' ? ev.item_type : null
        job.activeTool = typeof ev.tool === 'string' ? ev.tool : job.activeStep
        const label = humanizeStepLabel(
          typeof ev.active_step_label === 'string' ? ev.active_step_label : null,
          job.activeTool,
          job.activeStep,
          job.status,
        )
        job.activeStepLabel = label
        appendStepLog(job, `step ${job.steps}: ${label}`)
      } else if (phase === 'completed') {
        job.activeTool = null
        if (typeof ev.active_step_label !== 'string') {
          job.activeStepLabel = null
        }
      } else if (phase === 'delta') {
        if (!job.activeTool) job.activeTool = 'responding'
        job.activeStepLabel = 'writing answer...'
      }
      syncStatusUi(rt, $)
      if (phase !== 'delta') {
        notifyPuppetJobUpdate(rt, $, jobId)
      }
      return
    }
    case 'job.ask_boss': {
      job.status = 'waiting_for_boss'
      job.activeStep = 'ask_boss'
      job.activeTool = 'ask_boss'
      job.activeStepLabel = 'ask_boss: waiting'
      job.pendingQuestion = typeof ev.question === 'string' ? ev.question : ''
      appendStepLog(job, `ask_boss: ${truncateText(job.pendingQuestion, 100)}`)
      syncStatusUi(rt, $)
      notifyPuppetJobUpdate(rt, $, jobId)
      await deliverWakeup(rt, $, 'job.ask_boss', ev, job)
      return
    }
    case 'job.resumed': {
      job.status = 'running'
      job.pendingQuestion = null
      job.activeTool = null
      job.activeStepLabel = 'resumed'
      appendStepLog(job, 'resumed after ask_boss')
      syncStatusUi(rt, $)
      notifyPuppetJobUpdate(rt, $, jobId)
      return
    }
    case 'job.steered': {
      appendStepLog(job, 'steered by boss')
      syncStatusUi(rt, $)
      notifyPuppetJobUpdate(rt, $, jobId)
      return
    }
    case 'job.done':
    case 'job.failed':
    case 'job.cancelled': {
      job.status = type === 'job.done' ? 'done' : type === 'job.failed' ? 'failed' : 'cancelled'
      job.activeStep = null
      job.activeTool = null
      job.activeStepLabel = null
      job.pendingQuestion = null
      job.completedAt = typeof ev.completed_at === 'number' && Number.isFinite(ev.completed_at)
        ? ev.completed_at
        : (job.completedAt ?? Date.now())
      if (type === 'job.done' && typeof ev.output_text === 'string') {
        job.outputText = ev.output_text
      }
      if (type === 'job.failed' && typeof ev.error === 'string') {
        job.error = ev.error
      }
      appendStepLog(job, `finished: ${job.status}`)
      syncStatusUi(rt, $)
      if (type === 'job.cancelled' && rt.cancelledLocally.delete(jobId)) {
        job.lastWakeKey = `job.cancelled:${job.turnCount}`
        notifyPuppetJobUpdate(rt, $, jobId)
        return
      }
      notifyPuppetJobUpdate(rt, $, jobId)
      await deliverWakeup(rt, $, type, ev, job)
      return
    }
  }
}

async function reconcileJobSnapshot(
  rt: RelayRuntime,
  $: EngineInterface,
  snap: Record<string, unknown>,
): Promise<void> {
  const jobId = typeof snap.job_id === 'string' ? snap.job_id : ''
  const job = rt.trackedJobs.get(jobId)
  if (!job) return
  mergeMetadataIntoJob(job, snap)
  const status = typeof snap.status === 'string' ? snap.status : ''
  const terminalWakeKey = status === 'done'
    ? `job.done:${job.turnCount}`
    : status === 'failed'
      ? `job.failed:${job.turnCount}`
      : status === 'cancelled'
        ? `job.cancelled:${job.turnCount}`
        : null
  if (
    !isActiveStatus(job.status) &&
    job.status === status &&
    terminalWakeKey &&
    (job.lastWakeKey === terminalWakeKey || hasActivePuppet(rt, job))
  ) {
    // Already terminal and wakeup already delivered (or owned by an active puppet): keep metadata fresh without re-firing.
    syncStatusUi(rt, $)
    return
  }
  if (status === 'done') {
    await applyRelayEvent(rt, $, {
      ...snap,
      type: 'job.done',
      job_id: jobId,
      thread_id: snap.thread_id,
      turn_id: snap.turn_id,
      output_text: snap.output_text,
    })
  } else if (status === 'failed') {
    await applyRelayEvent(rt, $, {
      ...snap,
      type: 'job.failed',
      job_id: jobId,
      thread_id: snap.thread_id,
      turn_id: snap.turn_id,
      error: snap.error,
    })
  } else if (status === 'cancelled') {
    await applyRelayEvent(rt, $, {
      ...snap,
      type: 'job.cancelled',
      job_id: jobId,
      thread_id: snap.thread_id,
      turn_id: snap.turn_id,
    })
  } else if (status === 'waiting_for_boss') {
    await applyRelayEvent(rt, $, {
      ...snap,
      type: 'job.ask_boss',
      job_id: jobId,
      thread_id: snap.thread_id,
      turn_id: snap.turn_id,
      call_id: snap.pending_call_id || snap.turn_id || undefined,
      question: snap.pending_question,
    })
  } else if (status) {
    job.status = status
    if (typeof snap.steps === 'number') job.steps = snap.steps
    job.activeTool = typeof snap.active_tool === 'string' ? snap.active_tool : null
    job.activeStep = typeof snap.active_step === 'string' ? snap.active_step : job.activeStep
    if (typeof snap.active_step_label === 'string') {
      job.activeStepLabel = snap.active_step_label
    }
    syncStatusUi(rt, $)
    notifyPuppetJobUpdate(rt, $, jobId)
  }
}

export async function reconcileSingleJob(rt: RelayRuntime, $: EngineInterface, jobId: string): Promise<void> {
  const res = await runRelayctl(rt, $, ['status', '--job', jobId])
  if (!res.ok) {
    const job = rt.trackedJobs.get(jobId)
    if (job && isActiveStatus(job.status) && /unknown job|not found/i.test(res.deny)) {
      await applyRelayEvent(rt, $, {
        type: 'job.failed',
        job_id: jobId,
        thread_id: job.threadId,
        turn_id: job.turnId,
        error: 'relayd restarted or job lost',
      })
    }
    return
  }
  if (Array.isArray(res.data.jobs)) {
    for (const raw of res.data.jobs) {
      if (raw && typeof raw === 'object' && (raw as Record<string, unknown>).job_id === jobId) {
        await reconcileJobSnapshot(rt, $, raw as Record<string, unknown>)
      }
    }
  } else if (res.data.job_id === jobId) {
    await reconcileJobSnapshot(rt, $, res.data)
  }
}

export async function reconcileActiveJobs(rt: RelayRuntime, $: EngineInterface): Promise<void> {
  const res = await runRelayctl(rt, $, ['status'])
  if (!res.ok) return
  if (!Array.isArray(res.data.jobs)) return
  const seenIds = new Set<string>()
  for (const raw of res.data.jobs) {
    if (!raw || typeof raw !== 'object') continue
    const snap = raw as Record<string, unknown>
    const jobId = typeof snap.job_id === 'string' ? snap.job_id : ''
    if (jobId) seenIds.add(jobId)
    await reconcileJobSnapshot(rt, $, snap)
  }
  for (const job of [...rt.trackedJobs.values()]) {
    if (!isActiveStatus(job.status)) continue
    if (seenIds.has(job.jobId)) continue
    await applyRelayEvent(rt, $, {
      type: 'job.failed',
      job_id: job.jobId,
      thread_id: job.threadId,
      turn_id: job.turnId,
      error: 'relayd restarted or job lost',
    })
  }
}

export async function cancelTrackedJob(
  rt: RelayRuntime,
  $: EngineInterface,
  jobId: string,
  source: 'tool' | 'ctasks' | 'native_tasks_abort',
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; deny: string }> {
  rt.cancelledLocally.add(jobId)
  const res = await runRelayctl(rt, $, ['cancel', '--job', jobId])
  if (!res.ok) {
    rt.cancelledLocally.delete(jobId)
    return res
  }

  const job = rt.trackedJobs.get(jobId)
  if (job) {
    job.status = typeof res.data.status === 'string' ? res.data.status : 'cancelled'
    job.activeStep = null
    job.activeTool = null
    job.activeStepLabel = null
    job.pendingQuestion = null
    job.completedAt = job.completedAt ?? Date.now()
    job.updatedAt = Date.now()
    job.lastWakeKey = `job.cancelled:${job.turnCount}`
    appendStepLog(job, `cancelled (${source})`)
  }
  if (source !== 'native_tasks_abort') {
    await abortPuppetForJob(rt, $, jobId)
  } else {
    notifyPuppetJobUpdate(rt, $, jobId)
  }
  syncStatusUi(rt, $)
  return res
}

async function notifySubscriberExhausted(rt: RelayRuntime, $: EngineInterface, detail: string): Promise<void> {
  const orphaned = [...rt.trackedJobs.values()].filter(j => isActiveStatus(j.status))
  const list = orphaned.map(j => j.jobId).join(', ')
  const cleanDetail = redact(detail, rt.options.knownSecrets)
  const notice = `[relay] Event subscriber disconnected (${cleanDetail}); ${orphaned.length} active worker(s) may need WorkerStatus${list ? ` (${list})` : ''}.`
  safeUiLog($, notice)
  await submitPromptWakeup(rt, $, notice)
}

async function readSubscriberLoop(
  rt: RelayRuntime,
  $: EngineInterface,
  sub: SubscriberHandle,
  myEpoch: number,
): Promise<void> {
  let reconnects = 0
  let activeSub = sub
  while (rt.epoch === myEpoch && !activeSub.closed) {
    let buf = ''
    let sawData = false
    try {
      if (!activeSub.token) break
      for (;;) {
        if (rt.epoch !== myEpoch || activeSub.closed) break
        const piece = await $.process.read({ token: activeSub.token })
        if ('exit' in piece) break
        const text = 'text' in piece && typeof piece.text === 'string'
          ? piece.text
          : 'base64' in piece && typeof piece.base64 === 'string'
            ? decodeBase64Utf8(piece.base64)
            : ''
        if (!text) continue
        if ('stream' in piece && piece.stream === 'stderr') {
          const cleanErr = redact(text.trim(), rt.options.knownSecrets)
          if (cleanErr) safeUiLog($, `relay subscribe stderr: ${cleanErr}`)
          continue
        }
        buf += text
        const lines = buf.split('\n')
        buf = lines.pop() ?? ''
        for (const line of lines) {
          const ev = parseJsonObject(line)
          if (ev && rt.epoch === myEpoch && !activeSub.closed) {
            sawData = true
            await applyRelayEvent(rt, $, ev)
          }
        }
      }
      if (buf.trim() && rt.epoch === myEpoch && !activeSub.closed) {
        const tail = parseJsonObject(buf)
        if (tail) {
          sawData = true
          await applyRelayEvent(rt, $, tail)
        }
      }
    } catch (err) {
      if (rt.epoch === myEpoch && !activeSub.closed) {
        safeUiLog($, `relay subscribe stream error: ${redact(errorMessage(err), rt.options.knownSecrets)}`)
      }
    }

    activeSub.closed = true
    if (rt.subscriber === activeSub) rt.subscriber = null
    if (rt.epoch !== myEpoch) return

    if (![...rt.trackedJobs.values()].some(j => isActiveStatus(j.status))) return

    await reconcileActiveJobs(rt, $)
    if (rt.epoch !== myEpoch) return
    if (![...rt.trackedJobs.values()].some(j => isActiveStatus(j.status))) return

    reconnects = sawData ? 0 : reconnects + 1
    if (reconnects > MAX_RECONNECT_ATTEMPTS) {
      await notifySubscriberExhausted(rt, $, `exhausted ${MAX_RECONNECT_ATTEMPTS} reconnect attempts`)
      return
    }
    await $.clock.sleep(250).catch(() => undefined)
    if (rt.epoch !== myEpoch || rt.subscriber) return

    const nextSub: SubscriberHandle = { id: ++rt.subSeq, token: null, closed: false, opening: null }
    let resolveOpening!: () => void
    let rejectOpening!: (err: unknown) => void
    nextSub.opening = new Promise<void>((resolve, reject) => {
      resolveOpening = resolve
      rejectOpening = reject
    })
    nextSub.opening.catch(() => undefined)
    rt.subscriber = nextSub
    try {
      const relayctl = await resolveRelayctl($)
      const childEnv = buildChildEnv(rt.options)
      const opened = await $.process.open({
        argv: [relayctl, 'subscribe'],
        ...(childEnv ? { env: childEnv } : {}),
      })
      if (rt.epoch !== myEpoch || nextSub.closed) {
        await $.process.close({ token: opened.token }).catch(() => undefined)
        nextSub.opening = null
        resolveOpening()
        return
      }
      nextSub.token = opened.token
      nextSub.opening = null
      resolveOpening()
      activeSub = nextSub
    } catch (err) {
      nextSub.closed = true
      nextSub.opening = null
      if (rt.subscriber === nextSub) rt.subscriber = null
      rejectOpening(err)
      await notifySubscriberExhausted(rt, $, `reconnect failed: ${errorMessage(err)}`)
      return
    }
  }
}

async function openSubscriber(
  rt: RelayRuntime,
  $: EngineInterface,
  sub: SubscriberHandle,
  myEpoch: number,
): Promise<void> {
  try {
    const relayctl = await resolveRelayctl($)
    const childEnv = buildChildEnv(rt.options)
    const opened = await $.process.open({
      argv: [relayctl, 'subscribe'],
      ...(childEnv ? { env: childEnv } : {}),
    })
    if (rt.epoch !== myEpoch || sub.closed) {
      await $.process.close({ token: opened.token }).catch(() => undefined)
      return
    }
    sub.token = opened.token
    sub.opening = null
    void readSubscriberLoop(rt, $, sub, myEpoch)
  } catch (err) {
    sub.closed = true
    sub.opening = null
    if (rt.subscriber === sub) rt.subscriber = null
    throw err
  }
}

export async function ensureSubscriber(rt: RelayRuntime, $: EngineInterface): Promise<void> {
  if (rt.subscriber && !rt.subscriber.closed) {
    if (rt.subscriber.opening) await rt.subscriber.opening
    return
  }
  const myEpoch = rt.epoch
  const sub: SubscriberHandle = { id: ++rt.subSeq, token: null, closed: false, opening: null }
  rt.subscriber = sub
  sub.opening = openSubscriber(rt, $, sub, myEpoch)
  await sub.opening
}
