import type { EngineInterface } from 'claude-code'

export const CTASKS_PANE_ID = 'relay-ctasks'
export const RUNNER_AGENT_NAME = 'runner'
export const RUNNER_SUBAGENT_TYPE = 'relay:runner'
export const NEXT_TOOL_NAME = 'Next'
export const NEXT_TOOL_WIRE = 'mcp__relay__Next'
export const HANDBACK_TOOL_NAME = 'SubagentHandback'
export const MAX_WAKE_PREVIEW_CHARS = 2000
export const MAX_STEP_LOG_ENTRIES = 100

export type WireMode = 'chat_bridge' | 'responses'
export const VALID_REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const
export type ReasoningEffort = (typeof VALID_REASONING_EFFORTS)[number]
export type ChildToken = Awaited<ReturnType<EngineInterface['process']['open']>>['token']
export type FilterMode = 'all' | 'active' | 'done'
export type TerminalWakeEventType = 'job.done' | 'job.failed' | 'job.cancelled'
export type WakePath =
  | 'puppet_handback'
  | 'prompt_submit'
  | 'prompt_submit_fallback'
  | 'session_send'
  | 'session_send_fallback'
  | 'puppet_lifecycle'

export interface ToolCallRecord {
  id?: string
  type?: string
  tool: string
  status: string
  exit_code?: number
  duration_ms?: number
  started_at?: number
}

export interface TokenUsage {
  total_tokens: number
  input_tokens: number
  output_tokens: number
  cached_tokens: number
}

export interface RelayOptionsState {
  baseUrlRaw: unknown
  baseUrlCustomized: boolean
  apiKey: string
  modelRaw: unknown
  reasoningEffortRaw: unknown
  reasoningEffortCustomized: boolean
  maxConcurrentRaw: unknown
  maxConcurrentCustomized: boolean
  wireModeRaw: unknown
  wireModeCustomized: boolean
  knownSecrets: Set<string>
}

export interface TrackedJob {
  jobId: string
  threadId: string | null
  turnId: string | null
  status: string
  label: string
  model: string | null
  sandbox: string
  readOnly: boolean
  cwd: string
  callerAgentId?: string
  puppetAgentId?: string
  puppetSpawning?: boolean
  steps: number
  activeStep: string | null
  activeTool: string | null
  activeStepLabel: string | null
  pendingQuestion: string | null
  outputText: string
  error: string | null
  toolCalls: ToolCallRecord[]
  usage: TokenUsage | null
  stepLog: string[]
  stepLogBase: number
  turnCount: number
  askCount: number
  lastWakeKey: string | null
  inFlightWakeKey: string | null
  startedAt: number
  updatedAt: number
  completedAt: number | null
}

export interface SubscriberHandle {
  id: number
  token: ChildToken | null
  closed: boolean
  opening: Promise<void> | null
}

export interface PuppetState {
  jobId: string
  seen: number
  handed: boolean
  aborted: boolean
  completed: boolean
  pendingWakeKey: string | null
  pendingEvType: TerminalWakeEventType | null
  handbackToolUseId: string | null
  handbackOutcome: 'ok' | 'failed' | null
  handbackError: string | null
}

export interface CtasksPaneState {
  open: boolean
  filter: FilterMode
  selectedJobId: string | null
  expanded: boolean
  now: number
  timer: { cancel(): void } | null
}

export interface RelayRuntime {
  options: RelayOptionsState
  trackedJobs: Map<string, TrackedJob>
  cancelledLocally: Set<string>
  pendingStarts: number
  bufferedEvents: Map<string, Array<Record<string, unknown>>>
  subscriber: SubscriberHandle | null
  subSeq: number
  epoch: number
  lastRenderedStatus: string | undefined
  puppetsEnabled: boolean
  handbackUnavailable?: boolean
  puppetsByAgent: Map<string, PuppetState>
  puppetsByJob: Map<string, string>
  puppetWaiters: Map<string, Set<() => void>>
  pane: CtasksPaneState
}

export const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err))
export const hasControlChars = (text: string): boolean => /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(text)
export const stripControl = (text: string): string =>
  text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[@-Z\\-_]/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')

export const isActiveStatus = (status: string): boolean =>
  status === 'queued' || status === 'running' || status === 'waiting_for_boss'

export function redact(text: string, secrets: Iterable<string>): string {
  let out = text
  for (const secret of secrets) {
    if (!secret) continue
    out = out.split(secret).join('[redacted]')
    const jsonEscaped = JSON.stringify(secret).slice(1, -1)
    if (jsonEscaped && jsonEscaped !== secret) {
      out = out.split(jsonEscaped).join('[redacted]')
    }
  }
  return out
}

export function truncateText(text: string, maxChars: number): string {
  const flat = stripControl(text).replace(/\s+/g, ' ').trim()
  if (maxChars <= 0) return ''
  if (flat.length <= maxChars) return flat
  return flat.slice(0, Math.max(0, maxChars - 1)).trimEnd() + '…'
}

export function formatTaskLabel(prompt: string, maxChars = 64): string {
  const flat = stripControl(prompt).replace(/\s+/g, ' ').trim()
  if (!flat) return 'relay worker'
  if (flat.length <= maxChars) return flat
  return flat.slice(0, Math.max(0, maxChars - 1)).trimEnd() + '…'
}

export function shortenModel(model: string | null | undefined, maxChars = 22): string {
  if (!model || !model.trim()) return 'default'
  let clean = stripControl(model).trim()
  const slashIdx = clean.lastIndexOf('/')
  if (slashIdx >= 0 && slashIdx < clean.length - 1) {
    clean = clean.slice(slashIdx + 1)
  }
  if (clean.length <= maxChars) return clean
  return clean.slice(0, Math.max(1, maxChars - 1)) + '…'
}

export function formatElapsed(startedAt: number, now: number): string {
  const sec = Math.max(0, Math.floor((now - startedAt) / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const remSec = sec % 60
  if (min < 60) return remSec > 0 ? `${min}m${remSec}s` : `${min}m`
  const hr = Math.floor(min / 60)
  const remMin = min % 60
  return remMin > 0 ? `${hr}h${remMin}m` : `${hr}h`
}

export function formatDurationMs(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms >= 10_000 ? 0 : 1)}s`
  return formatElapsed(0, ms)
}

export function formatTokens(usage: TokenUsage | null | undefined): string {
  if (!usage || !Number.isFinite(usage.total_tokens) || usage.total_tokens <= 0) return ''
  const n = usage.total_tokens
  if (n < 1000) return `${Math.round(n)} tok`
  if (n < 1_000_000) {
    const k = n / 1000
    return `${k >= 10 ? Math.round(k) : k.toFixed(1)}k tok`
  }
  return `${(n / 1_000_000).toFixed(1)}M tok`
}

export function normalizeUsage(raw: unknown): TokenUsage | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  const src = obj.total && typeof obj.total === 'object'
    ? (obj.total as Record<string, unknown>)
    : obj
  const num = (...vals: unknown[]): number | undefined => {
    for (const v of vals) {
      if (typeof v === 'number' && Number.isFinite(v)) return v
    }
    return undefined
  }
  const input = num(src.input_tokens, src.inputTokens, src.prompt_tokens, src.promptTokens)
  const output = num(src.output_tokens, src.outputTokens, src.completion_tokens, src.completionTokens)
  const inDetails = src.input_tokens_details && typeof src.input_tokens_details === 'object'
    ? (src.input_tokens_details as Record<string, unknown>)
    : undefined
  const promptDetails = src.prompt_tokens_details && typeof src.prompt_tokens_details === 'object'
    ? (src.prompt_tokens_details as Record<string, unknown>)
    : undefined
  const cached = num(
    src.cached_tokens,
    src.cachedInputTokens,
    src.cached_input_tokens,
    inDetails?.cached_tokens,
    promptDetails?.cached_tokens,
  )
  const total = num(
    src.total_tokens,
    src.totalTokens,
    input !== undefined || output !== undefined ? (input ?? 0) + (output ?? 0) : undefined,
  )
  if (total === undefined && input === undefined && output === undefined && cached === undefined) {
    return null
  }
  return {
    total_tokens: total ?? 0,
    input_tokens: input ?? 0,
    output_tokens: output ?? 0,
    cached_tokens: cached ?? 0,
  }
}

export function parseToolCalls(raw: unknown): ToolCallRecord[] | null {
  if (!Array.isArray(raw)) return null
  const out: ToolCallRecord[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const tc = entry as Record<string, unknown>
    const tool = typeof tc.tool === 'string' ? tc.tool : String(tc.tool ?? tc.type ?? 'tool')
    const status = typeof tc.status === 'string' ? tc.status : 'inProgress'
    const rec: ToolCallRecord = { tool, status }
    if (typeof tc.id === 'string') rec.id = tc.id
    if (typeof tc.type === 'string') rec.type = tc.type
    if (typeof tc.exit_code === 'number') rec.exit_code = tc.exit_code
    if (typeof tc.duration_ms === 'number') rec.duration_ms = tc.duration_ms
    if (typeof tc.started_at === 'number') rec.started_at = tc.started_at
    out.push(rec)
  }
  return out
}

export function humanizeStepLabel(
  rawLabel: string | null | undefined,
  activeTool: string | null | undefined,
  activeStep: string | null | undefined,
  status: string,
): string {
  if (status === 'waiting_for_boss') return 'ask_boss waiting'
  if (status === 'queued') return 'queued'
  if (status === 'done') return 'done'
  if (status === 'failed') return 'failed'
  if (status === 'cancelled') return 'cancelled'

  const cleanRaw = typeof rawLabel === 'string' ? stripControl(rawLabel).trim() : ''
  if (
    cleanRaw &&
    cleanRaw !== 'agentMessage' &&
    cleanRaw !== 'reasoning' &&
    cleanRaw !== 'commandExecution' &&
    cleanRaw !== 'mcpToolCall' &&
    cleanRaw !== 'dynamicToolCall' &&
    cleanRaw !== 'fileChange'
  ) {
    return cleanRaw
  }

  const step = typeof activeStep === 'string' ? activeStep.trim() : ''
  const tool = typeof activeTool === 'string' ? stripControl(activeTool).trim() : ''
  if (step === 'agentMessage' || tool === 'agentMessage') return 'writing answer...'
  if (step === 'reasoning' || tool === 'reasoning') return 'thinking...'
  if (step === 'commandExecution') {
    return tool && tool !== 'commandExecution' ? `bash: ${truncateText(tool, 44)}` : 'bash: running command'
  }
  if (step === 'mcpToolCall') {
    return tool && tool !== 'mcpToolCall' ? `mcp: ${truncateText(tool, 44)}` : 'mcp: calling tool'
  }
  if (step === 'fileChange') {
    return tool && tool !== 'fileChange' ? `edit: ${truncateText(tool, 44)}` : 'editing files...'
  }
  if (step === 'webSearch') {
    return tool && tool !== 'webSearch' ? `search: ${truncateText(tool, 44)}` : 'web search...'
  }
  if (tool && tool !== 'responding') return truncateText(tool, 48)
  if (tool === 'responding') return 'writing answer...'
  return 'thinking...'
}

export function buildWakeMessage(
  evType: 'job.ask_boss' | 'job.done' | 'job.failed' | 'job.cancelled',
  ev: Record<string, unknown>,
  job: TrackedJob,
  secrets: Iterable<string>,
): string {
  const header = `[relay] Worker ${job.jobId}${job.threadId ? ` (thread ${job.threadId})` : ''}`
  if (evType === 'job.ask_boss') {
    const question = redact(String(ev.question ?? job.pendingQuestion ?? ''), secrets)
    return `${header} is waiting_for_boss (ask_boss): ${question}\nReply via WorkerSend(job_id="${job.jobId}", message="<answer>") or stop via WorkerCancel(job_id="${job.jobId}").`
  }
  if (evType === 'job.done') {
    const rawOut = typeof ev.output_text === 'string' ? ev.output_text : job.outputText
    const cleanOut = redact(rawOut, secrets)
    const preview = cleanOut.length > MAX_WAKE_PREVIEW_CHARS
      ? cleanOut.slice(0, MAX_WAKE_PREVIEW_CHARS) + `\n... [truncated; call WorkerStatus(job_id="${job.jobId}") for full output]`
      : cleanOut
    return `${header} finished (status: done).${preview ? `\nOutput:\n${preview}` : ''}`
  }
  if (evType === 'job.failed') {
    const errText = redact(String(ev.error ?? job.error ?? 'Worker failed'), secrets)
    return `${header} failed (status: failed): ${errText}`
  }
  return `${header} was cancelled (status: cancelled).`
}

export function formatAgentRowBody(job: TrackedJob, secrets: Iterable<string>, now: number): string {
  const icon = job.status === 'waiting_for_boss'
    ? '❓'
    : job.status === 'queued'
      ? '⏳'
      : job.status === 'done'
        ? '✓'
        : (job.status === 'failed' || job.status === 'cancelled')
          ? '✗'
          : '●'
  const label = truncateText(redact(job.label || job.jobId, secrets), 34)
  const model = shortenModel(redact(job.model || '', secrets), 20)
  const step = truncateText(
    redact(humanizeStepLabel(job.activeStepLabel, job.activeTool, job.activeStep, job.status), secrets),
    36,
  )
  const elapsed = formatElapsed(job.startedAt, job.completedAt ?? now)
  return `${icon} relay: ${label} [${model}] · ${step} · ${elapsed}`
}

export function appendStepLog(job: TrackedJob, line: string): void {
  const clean = stripControl(line).trim()
  if (!clean) return
  if (job.stepLog.length > 0 && job.stepLog[job.stepLog.length - 1] === clean) return
  job.stepLog.push(clean)
  if (job.stepLog.length > MAX_STEP_LOG_ENTRIES) {
    const excess = job.stepLog.length - MAX_STEP_LOG_ENTRIES
    job.stepLog.splice(0, excess)
    job.stepLogBase += excess
  }
}

export function safeUiLog($: EngineInterface, text: string): void {
  try {
    $.ui.log(text, { to: 'debug' })
  } catch { /* ignore when UI log is unavailable */ }
}

export function safeInvalidateUi($: EngineInterface): void {
  try {
    $.ui.invalidate('ui.render')
  } catch { /* ignore when UI surface is absent */ }
}
