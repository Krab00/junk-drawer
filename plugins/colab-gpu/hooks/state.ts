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
  const safeTotal = Math.max(1, total)
  const clamped = Math.max(0, Math.min(step, safeTotal))
  const filled = Math.round((clamped / safeTotal) * width)
  return `${'█'.repeat(filled)}${'░'.repeat(Math.max(0, width - filled))}`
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

export function fit(text: string, width: number): string {
  if (width <= 0) return ''
  if (text.length <= width) return text
  if (width === 1) return '…'
  return `${text.slice(0, width - 1)}…`
}

export function pad(text: string, width: number): string {
  return fit(text, width).padEnd(width)
}

export function maskSecret(value: string): string {
  if (!value) return '(unset)'
  if (value.length <= 10) return '*'.repeat(value.length)
  return `${value.slice(0, 9)}...${value.slice(-4)}`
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

export function parseStatusJson(raw: string): ActiveSession[] {
  const parsed = safeJsonParse<{ active?: ActiveSession[] }>(raw)
  return Array.isArray(parsed?.active) ? parsed.active : []
}

export function parseHistoryJson(raw: string): HistoryEntry[] {
  const parsed = safeJsonParse<{ history?: HistoryEntry[] }>(raw)
  return Array.isArray(parsed?.history) ? parsed.history : []
}

export function parsePresetsJson(raw: string): PresetEntry[] {
  const parsed = safeJsonParse<{ presets?: Record<string, Partial<PresetEntry>> }>(raw)
  if (!parsed?.presets || typeof parsed.presets !== 'object') return []
  return Object.entries(parsed.presets)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, p]) => ({
      name,
      recipe: String(p?.recipe ?? 'qwen4-fp8'),
      gpu: String(p?.gpu ?? 'G4'),
      model: String(p?.model ?? ''),
      local_port: Number(p?.local_port ?? 8000),
    }))
}

export function parseDoctorJson(raw: string): DoctorCheck[] {
  const parsed = safeJsonParse<{ checks?: DoctorCheck[] }>(raw)
  return Array.isArray(parsed?.checks) ? parsed.checks : []
}

export function parseRecipesJson(raw: string): RecipeInfo[] {
  const parsed = safeJsonParse<{ recipes?: RecipeInfo[] }>(raw)
  return Array.isArray(parsed?.recipes) && parsed.recipes.length > 0 ? parsed.recipes : [...FALLBACK_RECIPES]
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
