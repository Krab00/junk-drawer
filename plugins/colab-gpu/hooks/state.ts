// Pure state, types, and parsers for the colab-gpu Claude Code hooks pane ($-free).

export const PANE_ID = 'colab-gpu'
export const TABS = ['deploy', 'active', 'history', 'auth'] as const
export type Tab = (typeof TABS)[number]

export const GPUS = ['AUTO', 'G4', 'H100', 'A100', 'L4', 'T4'] as const
export type GpuId = (typeof GPUS)[number]

export type GpuSpec = {
  id: GpuId
  vram: string
  cu: string
  label: string
}

export const GPU_SPECS: readonly GpuSpec[] = [
  { id: 'AUTO', vram: 'auto', cu: 'failover', label: 'first free (recommended order)' },
  { id: 'G4', vram: '96 GB', cu: '~6.5-10 CU/h', label: 'RTX PRO 6000 Blackwell (best for Qwen4)' },
  { id: 'H100', vram: '80 GB', cu: '~18-20+ CU/h', label: 'NVIDIA H100 SXM (max speed)' },
  { id: 'A100', vram: '80 GB', cu: '~10-15 CU/h', label: 'NVIDIA A100' },
  { id: 'L4', vram: '22 GB', cu: '~3-5 CU/h', label: 'NVIDIA L4 (Qwen4 GGUF + high-mem)' },
  { id: 'T4', vram: '15 GB', cu: '~1.5-2 CU/h', label: 'NVIDIA T4 (small models / tests)' },
]

export type GpuBusyEntry = {
  ts: string
  epoch: number
  reason?: string
}

export type GpuBusyMap = Record<string, GpuBusyEntry>

export const AUTH_ACTIONS = [
  'install',
  'login',
  'usage',
  'toggle-key-mode',
  'rotate-key',
  'toggle-drive',
  'toggle-relay',
  'test-notify',
  'logout',
] as const
export type AuthActionId = (typeof AUTH_ACTIONS)[number]

export type RecipeInfo = {
  name: string
  title: string
  backend: string
  default_model: string
  default_gpu: string
  recommended_gpus?: string[]
  default_high_mem: boolean
  default_drive_cache?: boolean
  min_vram_gb?: number
  checkpoint_gb?: number
}

export type ActiveSession = {
  session: string
  recipe: string
  model: string
  gpu: string
  url: string
  api_key_masked: string
  api_key_plain?: string
  tunnel_alive: boolean
  http_ready: boolean
  http_status: string
  nvidia_smi?: string
  started_at?: string
  history_id?: number
  elapsed_min?: number
  max_runtime_min?: number
  remaining_min?: number | null
  max_cu?: number
  est_cu_spent?: number
  remaining_cu?: number | null
  guard_pid?: number | null
  guard_alive?: boolean
}

export type HistoryEntry = {
  id: number
  ts: string
  session: string
  recipe: string
  model: string
  gpu: string
  local_port: number
  status: string
}

export type PresetEntry = {
  name: string
  recipe: string
  gpu: string
  model: string
  local_port: number
}

export type DoctorCheck = {
  name: string
  status: 'PASS' | 'WARN' | 'FAIL' | 'INFO'
  detail: string
}

export type RelayStatus = {
  available: boolean
  enabled: boolean
  status: 'configured' | 'missing' | 'disabled' | 'warning'
  config_path: string
  relayctl: string
  synced_aliases: string[]
  warning: string
}

export type ConfigSnapshot = {
  default_gpu: string
  default_recipe: string
  default_port: number
  api_key_mode: 'fixed' | 'ephemeral'
  api_key: string
  hf_token: string
  drive_cache: boolean
  relay_sync: boolean
  relay_config_file: string
  relay_bin: string
  max_runtime_min: number
  max_cu: number
  notify_webhook: string
  wait_interval_s: number
  wait_max_min: number
  wait_max_attempts?: number
  server_poll_idle_s: number
  server_poll_active_s: number
}

export type ServerUsage = {
  balance_cu: number | null
  rate_cu_hr: number | null
  assignments_count: number | null
  stdout: string
}

export type ServerSession = {
  name: string
  endpoint: string
  hardware: string
  shape: string
  variant: string
  status: string
  managed: boolean
  orphan: boolean
  local_session: string
  raw?: string
}

export type ServerState = {
  ok: boolean
  cached?: boolean
  stale?: boolean
  auth_required?: boolean
  error?: string
  fetched_at: string
  fetched_epoch?: number
  age_s: number | null
  usage: ServerUsage
  sessions: ServerSession[]
  count: number
  managed_count: number
  unmanaged_count: number
  billing_warning: boolean
  billing_warning_text: string
}

export type DeployDraft = {
  recipe: string
  gpu: GpuId
  model: string
  port: string
  highMem: boolean
  driveCache: boolean
  waitGpu: boolean
  maxRuntimeMin?: string
  maxCu?: string
}

export type ProgressInfo = {
  active: boolean
  state?: string
  pid?: number
  step: number
  total: number
  stage: string
  detail?: string
  session?: string
  gpu?: string
  model?: string
  provisioned?: boolean
  round?: number
  next_retry_at?: string
  updated_at?: string
}

export type LastDeployInfo = {
  status: 'ok' | 'error' | 'cancelled'
  session?: string
  gpu?: string
  model?: string
  url?: string
  error?: string
  ts?: string
  worker_pid?: number
}

export const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const

export function progressBar(step: number, total: number, width = 12): string {
  const safeW = Number.isFinite(width) && width > 0 ? Math.floor(width) : 12
  const safeTotal = Number.isFinite(total) && total > 0 ? total : 1
  const safeStep = Number.isFinite(step) ? step : 0
  const clamped = Math.max(0, Math.min(safeStep, safeTotal))
  const filled = Math.round((clamped / safeTotal) * safeW)
  return `${'█'.repeat(filled)}${'░'.repeat(Math.max(0, safeW - filled))}`
}

export type PaneState = {
  tab: Tab
  busy: boolean
  deploying: boolean
  deployStartedAt: number
  deployWorkerPid: number | null
  lastDeployTs: string
  spinTick: number
  note: string
  focused?: string
  revealKey: boolean
  showLogs: boolean
  showEditFields: boolean
  oauthUrl: string
  oauthCode: string
  progress: ProgressInfo | null
  remoteLogs: Record<string, string[]>
  gpuBusy: GpuBusyMap
  deployFocus: 'recipes' | 'gpus'
  selRecipe: number
  selGpu: number
  selActive: number
  selServer: number
  activeFocus: 'local' | 'server'
  selHistory: number
  selPreset: number
  selAuth: number
  historyFocus: 'presets' | 'history'
  recipes: RecipeInfo[]
  active: ActiveSession[]
  serverState: ServerState | null
  serverRefreshing: boolean
  history: HistoryEntry[]
  presets: PresetEntry[]
  checks: DoctorCheck[]
  usageText: string
  relayStatus: RelayStatus | null
  config: ConfigSnapshot
  draft: DeployDraft
}

export const FALLBACK_RECIPES: RecipeInfo[] = [
  { name: 'qwen4-fp8', title: 'Qwen4-35B-A3B (FP8 · vLLM)', backend: 'vllm', default_model: 'Qwen/Qwen4-35B-A3B-FP8', default_gpu: 'G4', recommended_gpus: ['G4', 'H100', 'A100'], default_high_mem: false, default_drive_cache: false, min_vram_gb: 48, checkpoint_gb: 56 },
  { name: 'qwen4-bf16', title: 'Qwen4-35B-A3B (BF16 · vLLM)', backend: 'vllm', default_model: 'Qwen/Qwen4-35B-A3B', default_gpu: 'G4', recommended_gpus: ['G4', 'H100', 'A100'], default_high_mem: false, default_drive_cache: false, min_vram_gb: 80, checkpoint_gb: 114 },
  { name: 'qwen4-gguf', title: 'Qwen4-35B-A3B (GGUF · llama.cpp)', backend: 'llamacpp', default_model: 'unsloth/Qwen4-35B-A3B-GGUF:Q4_K_M', default_gpu: 'L4', recommended_gpus: ['L4', 'G4', 'T4'], default_high_mem: true, min_vram_gb: 16 },
  { name: 'vllm', title: 'Generic vLLM', backend: 'vllm', default_model: 'Qwen/Qwen3-32B', default_gpu: 'G4', recommended_gpus: ['G4', 'A100', 'H100', 'L4'], default_high_mem: false, min_vram_gb: 22 },
  { name: 'sglang', title: 'Generic SGLang', backend: 'sglang', default_model: 'Qwen/Qwen4-35B-A3B-FP8', default_gpu: 'G4', recommended_gpus: ['G4', 'H100', 'A100'], default_high_mem: false, min_vram_gb: 48 },
  { name: 'llamacpp', title: 'Generic llama.cpp', backend: 'llamacpp', default_model: 'unsloth/Qwen4-35B-A3B-GGUF:Q4_K_M', default_gpu: 'L4', recommended_gpus: ['L4', 'T4', 'G4'], default_high_mem: false, min_vram_gb: 15 },
  { name: 'custom', title: 'Custom HTTP Server', backend: 'custom', default_model: 'custom', default_gpu: 'L4', recommended_gpus: ['G4', 'L4', 'T4', 'A100', 'H100'], default_high_mem: false, min_vram_gb: 15 },
]

export function recipeAutoGpus(recipes: readonly RecipeInfo[], recipeName: string): string[] {
  const rec = recipes.find(r => r.name === recipeName)
  if (rec?.recommended_gpus && rec.recommended_gpus.length > 0) return rec.recommended_gpus
  return ['G4', 'H100', 'A100', 'L4', 'T4']
}

export function initialState(): PaneState {
  return {
    tab: 'deploy',
    busy: false,
    deploying: false,
    deployStartedAt: 0,
    deployWorkerPid: null,
    lastDeployTs: '',
    spinTick: 0,
    note: '',
    focused: undefined,
    revealKey: false,
    showLogs: false,
    showEditFields: false,
    oauthUrl: '',
    oauthCode: '',
    progress: null,
    remoteLogs: {},
    gpuBusy: {},
    deployFocus: 'recipes',
    selRecipe: 0,
    selGpu: 0,
    selActive: 0,
    selServer: 0,
    activeFocus: 'local',
    selHistory: 0,
    selPreset: 0,
    selAuth: 0,
    historyFocus: 'history',
    recipes: [...FALLBACK_RECIPES],
    active: [],
    serverState: null,
    serverRefreshing: false,
    history: [],
    presets: [],
    checks: [],
    usageText: '',
    relayStatus: null,
    config: {
      default_gpu: 'G4',
      default_recipe: 'qwen4-fp8',
      default_port: 8000,
      api_key_mode: 'fixed',
      api_key: '',
      hf_token: '',
      drive_cache: false,
      relay_sync: true,
      relay_config_file: '',
      relay_bin: '',
      max_runtime_min: 120,
      max_cu: 20,
      notify_webhook: '',
      wait_interval_s: 180,
      wait_max_min: 30,
      wait_max_attempts: 24,
      server_poll_idle_s: 60,
      server_poll_active_s: 300,
    },
    draft: {
      recipe: 'qwen4-fp8',
      gpu: 'AUTO',
      model: 'Qwen/Qwen4-35B-A3B-FP8',
      port: '8000',
      highMem: false,
      driveCache: false,
      waitGpu: false,
      maxRuntimeMin: '',
      maxCu: '',
    },
  }
}

export function fit(text: unknown, width: number): string {
  const safeW = Number.isFinite(width) ? Math.floor(width) : 0
  if (safeW <= 0) return ''
  const s = String(text ?? '')
  if (s.length <= safeW) return s
  if (safeW === 1) return '…'
  return `${s.slice(0, safeW - 1)}…`
}

export function pad(text: unknown, width: number): string {
  const safeW = Number.isFinite(width) ? Math.floor(width) : 0
  if (safeW <= 0) return ''
  return fit(text, safeW).padEnd(safeW)
}

export function maskSecret(value: unknown): string {
  const s = String(value ?? '')
  if (!s) return '(unset)'
  if (s.length <= 10) return '*'.repeat(s.length)
  return `${s.slice(0, 9)}...${s.slice(-4)}`
}

export function safeJsonParse<T>(raw: string): T | undefined {
  try {
    return JSON.parse(raw) as T
  } catch {
    return undefined
  }
}

export function isLargeCheckpointRecipe(rec?: RecipeInfo): boolean {
  if (!rec) return false
  return rec.default_drive_cache === false || (rec.checkpoint_gb ?? 0) >= 40
}

export function defaultDriveCacheForRecipe(rec: RecipeInfo | undefined, configDriveCache: boolean): boolean {
  if (isLargeCheckpointRecipe(rec)) return false
  return Boolean(configDriveCache)
}

export function applyRecipeToDraft(
  draft: DeployDraft,
  recipeName: string,
  recipes: readonly RecipeInfo[],
  configDriveCache = false,
): DeployDraft {
  const rec = recipes.find(r => r.name === recipeName)
  if (!rec) return { ...draft, recipe: recipeName }
  const gpu = draft.gpu === 'AUTO'
    ? 'AUTO'
    : ((GPUS as readonly string[]).includes(rec.default_gpu) ? (rec.default_gpu as GpuId) : draft.gpu)
  return {
    ...draft,
    recipe: rec.name,
    gpu,
    model: rec.default_model || draft.model,
    highMem: rec.default_high_mem,
    driveCache: defaultDriveCacheForRecipe(rec, configDriveCache),
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))

const toOptionalNum = (v: unknown): number | undefined => {
  if (v === null || v === undefined || v === '') return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

const toNullableNum = (v: unknown): number | null | undefined => {
  if (v === undefined) return undefined
  if (v === null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

const toPort = (v: unknown, fallback = 8000): number => {
  const n = toOptionalNum(v)
  return n !== undefined && n > 0 ? Math.floor(n) : fallback
}

export function sanitizeActive(items: unknown): ActiveSession[] {
  if (!Array.isArray(items)) return []
  return items.filter(isRecord).map((a, idx) => ({
    session: String(a.session ?? `session-${idx + 1}`),
    recipe: String(a.recipe ?? ''),
    model: String(a.model ?? ''),
    gpu: String(a.gpu ?? ''),
    url: String(a.url ?? ''),
    api_key_masked: String(a.api_key_masked ?? '(unset)'),
    api_key_plain: typeof a.api_key_plain === 'string' ? a.api_key_plain : undefined,
    tunnel_alive: Boolean(a.tunnel_alive),
    http_ready: Boolean(a.http_ready),
    http_status: String(a.http_status ?? ''),
    nvidia_smi: typeof a.nvidia_smi === 'string' ? a.nvidia_smi : undefined,
    started_at: typeof a.started_at === 'string' ? a.started_at : undefined,
    history_id: toOptionalNum(a.history_id),
    elapsed_min: toOptionalNum(a.elapsed_min),
    max_runtime_min: toOptionalNum(a.max_runtime_min),
    remaining_min: toNullableNum(a.remaining_min),
    max_cu: toOptionalNum(a.max_cu),
    est_cu_spent: toOptionalNum(a.est_cu_spent),
    remaining_cu: toNullableNum(a.remaining_cu),
    guard_pid: toNullableNum(a.guard_pid),
    guard_alive: typeof a.guard_alive === 'boolean' ? a.guard_alive : undefined,
  }))
}

export function sanitizeRelayStatus(raw: unknown): RelayStatus | null {
  if (!isRecord(raw)) return null
  const valid = new Set(['configured', 'missing', 'disabled', 'warning'])
  const st = String(raw.status ?? 'missing')
  return {
    available: Boolean(raw.available),
    enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
    status: (valid.has(st) ? st : 'missing') as RelayStatus['status'],
    config_path: String(raw.config_path ?? ''),
    relayctl: String(raw.relayctl ?? ''),
    synced_aliases: Array.isArray(raw.synced_aliases)
      ? raw.synced_aliases.map(x => String(x ?? '')).filter(Boolean)
      : [],
    warning: String(raw.warning ?? ''),
  }
}

const formatNum = (n: number, decimals: number): string => String(Number(n.toFixed(decimals)))

export function formatActiveBudget(a: ActiveSession): string {
  const hasRt = a.max_runtime_min !== undefined
  const hasCu = a.max_cu !== undefined
  if (!hasRt && !hasCu) {
    return a.elapsed_min !== undefined ? `${formatNum(a.elapsed_min, 1)}m` : ''
  }
  const parts: string[] = []
  if ((a.max_runtime_min ?? 0) > 0) {
    parts.push(`${formatNum(a.elapsed_min ?? 0, 1)}m / ${a.max_runtime_min}m`)
  }
  if ((a.max_cu ?? 0) > 0) {
    parts.push(`~${formatNum(a.est_cu_spent ?? 0, 2)} / ${a.max_cu} CU`)
  }
  if (parts.length === 0) {
    return a.elapsed_min !== undefined ? `${formatNum(a.elapsed_min, 1)}m · no limit` : 'no limit'
  }
  return parts.join(' · ')
}

function parseNonNegDraftNum(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const n = Number(trimmed)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

export function formatDeployBudgetSummary(draft: DeployDraft, config: ConfigSnapshot): string {
  const rtOverride = parseNonNegDraftNum(draft.maxRuntimeMin)
  const cuOverride = parseNonNegDraftNum(draft.maxCu)
  const rt = rtOverride !== undefined ? Math.floor(rtOverride) : Math.max(0, Math.floor(Number(config.max_runtime_min) || 0))
  const cu = cuOverride !== undefined ? cuOverride : Math.max(0, Number(config.max_cu) || 0)
  const parts: string[] = []
  if (rt > 0) parts.push(`${rt}m`)
  if (cu > 0) parts.push(`${cu} CU`)
  return parts.length > 0 ? `auto-stop: ${parts.join(' / ')}` : 'auto-stop: off'
}

export function formatRelayStatusLine(
  rs: RelayStatus | null,
  enabledFallback = true,
): { text: string; tone: 'ok' | 'warn' | 'secondary' } {
  if (!rs) {
    return {
      text: enabledFallback ? 'relay: not configured (optional)' : 'relay: disabled (optional)',
      tone: 'secondary',
    }
  }
  if (!rs.enabled || rs.status === 'disabled') {
    return { text: 'relay: disabled (optional)', tone: 'secondary' }
  }
  if (rs.status === 'warning') {
    return { text: `relay: ⚠ ${rs.warning || 'config warning (optional)'}`, tone: 'warn' }
  }
  if (rs.status === 'missing' || !rs.available) {
    return { text: 'relay: not configured (optional)', tone: 'secondary' }
  }
  const base = rs.synced_aliases.length > 0
    ? `relay: synced (${rs.synced_aliases.join(', ')})`
    : `relay: configured${rs.config_path ? ` (${rs.config_path})` : ''}`
  if (rs.warning) {
    return { text: `${base} · ⚠ ${rs.warning}`, tone: 'warn' }
  }
  return { text: base, tone: rs.synced_aliases.length > 0 ? 'ok' : 'secondary' }
}

export function sanitizeHistory(items: unknown): HistoryEntry[] {
  if (!Array.isArray(items)) return []
  return items.filter(isRecord).map((entry, idx) => ({
    id: toOptionalNum(entry.id) ?? idx + 1,
    ts: String(entry.ts ?? ''),
    session: String(entry.session ?? ''),
    recipe: String(entry.recipe ?? ''),
    model: String(entry.model ?? ''),
    gpu: String(entry.gpu ?? ''),
    local_port: toPort(entry.local_port, 8000),
    status: String(entry.status ?? 'unknown'),
  }))
}

export function sanitizePresets(raw: unknown): PresetEntry[] {
  if (!isRecord(raw)) return []
  return Object.entries(raw)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, p]) => {
      const rec = isRecord(p) ? p : {}
      return {
        name: String(name ?? ''),
        recipe: String(rec.recipe ?? 'qwen4-fp8'),
        gpu: String(rec.gpu ?? 'G4'),
        model: String(rec.model ?? ''),
        local_port: toPort(rec.local_port, 8000),
      }
    })
}

export function sanitizeChecks(items: unknown): DoctorCheck[] {
  if (!Array.isArray(items)) return []
  const valid = new Set(['PASS', 'WARN', 'FAIL', 'INFO'])
  return items.filter(isRecord).map(c => {
    const st = String(c.status ?? 'INFO')
    return {
      name: String(c.name ?? 'check'),
      status: (valid.has(st) ? st : 'INFO') as DoctorCheck['status'],
      detail: String(c.detail ?? ''),
    }
  })
}

export function sanitizeRecipes(items: unknown): RecipeInfo[] {
  if (!Array.isArray(items)) return [...FALLBACK_RECIPES]
  const out = items
    .filter(isRecord)
    .filter(r => typeof r.name === 'string' && r.name.length > 0)
    .map(r => ({
      name: String(r.name),
      title: String(r.title ?? r.name),
      backend: String(r.backend ?? ''),
      default_model: String(r.default_model ?? ''),
      default_gpu: String(r.default_gpu ?? 'G4'),
      recommended_gpus: Array.isArray(r.recommended_gpus) ? r.recommended_gpus.map(g => String(g ?? '')).filter(Boolean) : undefined,
      default_high_mem: Boolean(r.default_high_mem),
      default_drive_cache: typeof r.default_drive_cache === 'boolean' ? r.default_drive_cache : undefined,
      min_vram_gb: toOptionalNum(r.min_vram_gb),
      checkpoint_gb: toOptionalNum(r.checkpoint_gb),
    }))
  return out.length > 0 ? out : [...FALLBACK_RECIPES]
}

export function parseStatusJson(raw: string): ActiveSession[] {
  const parsed = safeJsonParse<{ active?: unknown }>(raw)
  return sanitizeActive(parsed?.active)
}

export function parseHistoryJson(raw: string): HistoryEntry[] {
  const parsed = safeJsonParse<{ history?: unknown }>(raw)
  return sanitizeHistory(parsed?.history)
}

export function parsePresetsJson(raw: string): PresetEntry[] {
  const parsed = safeJsonParse<{ presets?: unknown }>(raw)
  return sanitizePresets(parsed?.presets)
}

export function parseDoctorJson(raw: string): DoctorCheck[] {
  const parsed = safeJsonParse<{ checks?: unknown }>(raw)
  return sanitizeChecks(parsed?.checks)
}

export function parseRecipesJson(raw: string): RecipeInfo[] {
  const parsed = safeJsonParse<{ recipes?: unknown }>(raw)
  return sanitizeRecipes(parsed?.recipes)
}

export function clampIndex(idx: number, len: number): number {
  if (len <= 0) return 0
  return Math.max(0, Math.min(idx, len - 1))
}

export function formatAge(ageS: number | null | undefined): string {
  if (ageS === null || ageS === undefined || !Number.isFinite(ageS) || ageS < 0) return ''
  const s = Math.floor(ageS)
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  return `${Math.floor(s / 3600)}h ago`
}

export function sanitizeServerState(raw: unknown): ServerState | null {
  if (!isRecord(raw)) return null
  const uRaw = isRecord(raw.usage) ? raw.usage : {}
  const bal = toOptionalNum(uRaw.balance_cu)
  const rate = toOptionalNum(uRaw.rate_cu_hr)
  const assigns = toOptionalNum(uRaw.assignments_count)
  const usage: ServerUsage = {
    balance_cu: bal !== undefined ? bal : null,
    rate_cu_hr: rate !== undefined ? rate : null,
    assignments_count: assigns !== undefined ? Math.floor(assigns) : null,
    stdout: String(uRaw.stdout ?? ''),
  }
  const sessions: ServerSession[] = Array.isArray(raw.sessions)
    ? raw.sessions.filter(isRecord).map(s => {
        const name = String(s.name ?? '')
        const orphan = Boolean(s.orphan) || name === '?'
        return {
          name,
          endpoint: String(s.endpoint ?? ''),
          hardware: String(s.hardware ?? ''),
          shape: String(s.shape ?? ''),
          variant: String(s.variant ?? ''),
          status: String(s.status ?? ''),
          managed: Boolean(s.managed),
          orphan,
          local_session: String(s.local_session ?? ''),
          raw: typeof s.raw === 'string' ? s.raw : undefined,
        }
      })
    : []
  const managedCount = toOptionalNum(raw.managed_count) ?? sessions.filter(s => s.managed).length
  const unmanagedCount = toOptionalNum(raw.unmanaged_count) ?? sessions.filter(s => !s.managed).length
  const count = toOptionalNum(raw.count) ?? sessions.length
  const ageVal = toOptionalNum(raw.age_s)
  return {
    ok: Boolean(raw.ok),
    cached: raw.cached !== undefined ? Boolean(raw.cached) : undefined,
    stale: raw.stale !== undefined ? Boolean(raw.stale) : undefined,
    auth_required: raw.auth_required !== undefined ? Boolean(raw.auth_required) : undefined,
    error: typeof raw.error === 'string' ? raw.error : '',
    fetched_at: String(raw.fetched_at ?? ''),
    fetched_epoch: toOptionalNum(raw.fetched_epoch),
    age_s: ageVal !== undefined ? Math.max(0, Math.floor(ageVal)) : null,
    usage,
    sessions,
    count: Math.floor(count),
    managed_count: Math.floor(managedCount),
    unmanaged_count: Math.floor(unmanagedCount),
    billing_warning: Boolean(raw.billing_warning),
    billing_warning_text: String(raw.billing_warning_text ?? ''),
  }
}

export function computeServerPollMs(state: PaneState): number {
  const idleS = Math.max(15, Number(state.config.server_poll_idle_s) || 60)
  const activeS = Math.max(30, Number(state.config.server_poll_active_s) || 300)
  const rate = state.serverState?.usage?.rate_cu_hr ?? 0
  const assigns = state.serverState?.usage?.assignments_count ?? 0
  const count = state.serverState?.count ?? 0
  const isActive = Boolean(
    state.deploying ||
    state.progress ||
    state.active.length > 0 ||
    rate > 0 ||
    assigns > 0 ||
    count > 0,
  )
  return (isActive ? activeS : idleS) * 1000
}

export function buildDeployArgv(bin: string, draft: DeployDraft): string[] {
  const port = Number.parseInt(draft.port, 10)
  const argv = [
    bin,
    'up',
    '--recipe', draft.recipe,
    '--gpu', draft.gpu,
    '--model', draft.model.trim() || 'Qwen/Qwen4-35B-A3B-FP8',
    '--port', String(Number.isFinite(port) && port > 0 ? port : 8000),
    draft.highMem ? '--high-mem' : '--no-high-mem',
    draft.driveCache ? '--drive-cache' : '--no-drive-cache',
  ]
  const maxRt = parseNonNegDraftNum(draft.maxRuntimeMin)
  if (maxRt !== undefined) argv.push('--max-runtime-min', String(Math.floor(maxRt)))
  const maxCu = parseNonNegDraftNum(draft.maxCu)
  if (maxCu !== undefined) argv.push('--max-cu', String(maxCu))
  if (draft.waitGpu) argv.push('--wait-gpu', '--detach')
  argv.push('--no-wait', '--json')
  return argv
}
