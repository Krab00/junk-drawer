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
  min_vram_gb?: number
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

export type ConfigSnapshot = {
  default_gpu: string
  default_recipe: string
  default_port: number
  api_key_mode: 'fixed' | 'ephemeral'
  api_key: string
  hf_token: string
  drive_cache: boolean
  mutualist_endpoints_file: string
  notify_webhook: string
  wait_interval_s: number
  wait_max_min: number
}

export type DeployDraft = {
  recipe: string
  gpu: GpuId
  model: string
  port: string
  highMem: boolean
  driveCache: boolean
  waitGpu: boolean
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
  selHistory: number
  selPreset: number
  selAuth: number
  historyFocus: 'presets' | 'history'
  recipes: RecipeInfo[]
  active: ActiveSession[]
  history: HistoryEntry[]
  presets: PresetEntry[]
  checks: DoctorCheck[]
  usageText: string
  mutualistPath: string
  config: ConfigSnapshot
  draft: DeployDraft
}

export const FALLBACK_RECIPES: RecipeInfo[] = [
  { name: 'qwen4-fp8', title: 'Qwen4-35B-A3B (FP8 · vLLM)', backend: 'vllm', default_model: 'Qwen/Qwen4-35B-A3B-FP8', default_gpu: 'G4', recommended_gpus: ['G4', 'H100', 'A100'], default_high_mem: false, min_vram_gb: 48 },
  { name: 'qwen4-bf16', title: 'Qwen4-35B-A3B (BF16 · vLLM)', backend: 'vllm', default_model: 'Qwen/Qwen4-35B-A3B', default_gpu: 'G4', recommended_gpus: ['G4', 'H100', 'A100'], default_high_mem: false, min_vram_gb: 80 },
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
    selHistory: 0,
    selPreset: 0,
    selAuth: 0,
    historyFocus: 'history',
    recipes: [...FALLBACK_RECIPES],
    active: [],
    history: [],
    presets: [],
    checks: [],
    usageText: '',
    mutualistPath: '~/.local/state/colab-gpu/mutualist-endpoints.json',
    config: {
      default_gpu: 'G4',
      default_recipe: 'qwen4-fp8',
      default_port: 8000,
      api_key_mode: 'fixed',
      api_key: '',
      hf_token: '',
      drive_cache: false,
      mutualist_endpoints_file: '',
      notify_webhook: '',
      wait_interval_s: 60,
      wait_max_min: 30,
    },
    draft: {
      recipe: 'qwen4-fp8',
      gpu: 'AUTO',
      model: 'Qwen/Qwen4-35B-A3B-FP8',
      port: '8000',
      highMem: false,
      driveCache: false,
      waitGpu: false,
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

export function applyRecipeToDraft(draft: DeployDraft, recipeName: string, recipes: readonly RecipeInfo[]): DeployDraft {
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
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))

const toOptionalNum = (v: unknown): number | undefined => {
  if (v === null || v === undefined || v === '') return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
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
  }))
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
      min_vram_gb: toOptionalNum(r.min_vram_gb),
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
  if (draft.waitGpu) argv.push('--wait-gpu', '--detach')
  argv.push('--no-wait', '--json')
  return argv
}
