import type { EngineInterface, Register } from 'claude-code'

const DEFAULT_BASE_URL = 'https://llm.elibra.ai/v1'
const DEFAULT_MAX_CONCURRENT = 8
const DEFAULT_WIRE_MODE = 'chat_bridge'
const MAX_STATUS_TEXT_CHARS = 180
const MAX_WAKE_PREVIEW_CHARS = 2000
const MAX_RECONNECT_ATTEMPTS = 3

type WireMode = 'chat_bridge' | 'responses'
type ChildToken = Awaited<ReturnType<EngineInterface['process']['open']>>['token']

interface RelayOptionsState {
  baseUrlRaw: unknown
  baseUrlCustomized: boolean
  apiKey: string
  model: string
  maxConcurrentRaw: unknown
  maxConcurrentCustomized: boolean
  wireModeRaw: unknown
  wireModeCustomized: boolean
  knownSecrets: Set<string>
}

interface TrackedJob {
  jobId: string
  threadId: string | null
  turnId: string | null
  status: string
  cwd: string
  callerAgentId?: string
  steps: number
  activeStep: string | null
  activeTool: string | null
  pendingQuestion: string | null
  turnCount: number
  askCount: number
  lastWakeKey: string | null
  updatedAt: number
}

interface SubscriberHandle {
  id: number
  token: ChildToken | null
  closed: boolean
  opening: Promise<void> | null
}

interface RelayRuntime {
  options: RelayOptionsState
  trackedJobs: Map<string, TrackedJob>
  cancelledLocally: Set<string>
  subscriber: SubscriberHandle | null
  subSeq: number
  epoch: number
  lastRenderedStatus: string | undefined
}

const WORKER_START_SCHEMA = {
  type: 'object',
  properties: {
    prompt: { type: 'string', description: 'Task prompt for the background worker.' },
    cwd: { type: 'string', description: 'Working directory for the worker (defaults to session cwd).' },
    read_only: { type: 'boolean', description: 'Run worker in read-only sandbox (safe for parallel inspection in shared cwd).' },
    model: { type: 'string', description: 'Optional model ID override.' },
    base_url: { type: 'string', description: 'Optional upstream API base URL override (http:// or https://).' },
    wire_mode: { type: 'string', enum: ['chat_bridge', 'responses'], description: 'Optional upstream wire protocol override.' },
    max_concurrent: { type: 'integer', minimum: 1, maximum: 64, description: 'Optional relayd FIFO concurrency cap override (1..64).' },
    instructions: { type: 'string', description: 'Optional developer instructions for the worker thread.' },
    sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'], description: 'Optional explicit sandbox override.' },
  },
  required: ['prompt'],
  additionalProperties: false,
}

const WORKER_SEND_SCHEMA = {
  type: 'object',
  properties: {
    job_id: { type: 'string', description: 'Target worker job_id.' },
    message: { type: 'string', description: 'Mid-turn steering directive, ask_boss answer, or follow-up prompt.' },
  },
  required: ['job_id', 'message'],
  additionalProperties: false,
}

const WORKER_STATUS_SCHEMA = {
  type: 'object',
  properties: {
    job_id: { type: 'string', description: 'Optional job_id to inspect; omit to list all jobs and daemon stats.' },
  },
  additionalProperties: false,
}

const WORKER_CANCEL_SCHEMA = {
  type: 'object',
  properties: {
    job_id: { type: 'string', description: 'Worker job_id to cancel.' },
  },
  required: ['job_id'],
  additionalProperties: false,
}

const WORKER_DOCTOR_SCHEMA = {
  type: 'object',
  properties: {
    probe: { type: 'boolean', description: 'Probe upstream GET <base_url>/models connectivity.' },
    no_spawn: { type: 'boolean', description: 'Check daemon health without auto-spawning relayd.' },
  },
  additionalProperties: false,
}

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err))

function redact(text: string, secrets: Iterable<string>): string {
  let out = text
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join('[redacted]')
  }
  return out
}

function validateBaseUrl(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: false, error: 'base_url must be a string' }
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return { ok: true, value: '' }
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: 'base_url must start with http:// or https://' }
    }
    return { ok: true, value: trimmed }
  } catch {
    return { ok: false, error: `invalid base_url: ${trimmed}` }
  }
}

function parseMaxConcurrent(raw: unknown): { ok: true; value: number | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: undefined }
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim())
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < 1 || num > 64) {
    return { ok: false, error: 'max_concurrent must be an integer between 1 and 64' }
  }
  return { ok: true, value: num }
}

function parseWireMode(raw: unknown): { ok: true; value: WireMode | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: undefined }
  const mode = String(raw).trim()
  if (mode !== 'chat_bridge' && mode !== 'responses') {
    return { ok: false, error: 'wire_mode must be "chat_bridge" or "responses"' }
  }
  return { ok: true, value: mode }
}

function resolvePath(base: string, target: string): string {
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

function truncateText(text: string, maxChars: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= maxChars) return flat
  return flat.slice(0, Math.max(0, maxChars - 1)) + '…'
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
  return {
    ASV_API_KEY: state.apiKey,
    RELAY_API_KEY: state.apiKey,
  }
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

async function buildConfigFlags(
  $: EngineInterface,
  state: RelayOptionsState,
  overrides: {
    base_url?: unknown
    model?: unknown
    max_concurrent?: unknown
    wire_mode?: unknown
  } = {},
): Promise<{ ok: true; flags: string[] } | { ok: false; error: string }> {
  const flags: string[] = []

  if (overrides.base_url !== undefined && overrides.base_url !== '') {
    const v = validateBaseUrl(overrides.base_url)
    if (!v.ok) return v
    if (v.value) flags.push('--base-url', v.value)
  } else if (state.baseUrlRaw !== undefined && state.baseUrlRaw !== '') {
    const v = validateBaseUrl(state.baseUrlRaw)
    if (!v.ok) return v
    if (v.value) {
      const envSet = v.value === DEFAULT_BASE_URL && !state.baseUrlCustomized
        ? Boolean((await readTrimmedEnv($.env.get('RELAY_BASE_URL'))) || (await readTrimmedEnv($.env.get('ASV_BASE_URL'))))
        : false
      if (!envSet) flags.push('--base-url', v.value)
    }
  }

  if (overrides.model !== undefined && overrides.model !== '') {
    if (typeof overrides.model !== 'string') return { ok: false, error: 'model must be a string' }
    if (overrides.model.trim()) flags.push('--model', overrides.model.trim())
  } else if (state.model.trim()) {
    flags.push('--model', state.model.trim())
  }

  if (overrides.wire_mode !== undefined && overrides.wire_mode !== '') {
    const v = parseWireMode(overrides.wire_mode)
    if (!v.ok) return v
    if (v.value) flags.push('--wire-mode', v.value)
  } else if (state.wireModeRaw !== undefined && state.wireModeRaw !== '') {
    const v = parseWireMode(state.wireModeRaw)
    if (!v.ok) return v
    if (v.value) {
      const envSet = v.value === DEFAULT_WIRE_MODE && !state.wireModeCustomized
        ? Boolean(await readTrimmedEnv($.env.get('RELAY_WIRE_MODE')))
        : false
      if (!envSet) flags.push('--wire-mode', v.value)
    }
  }

  if (overrides.max_concurrent !== undefined && overrides.max_concurrent !== '') {
    const v = parseMaxConcurrent(overrides.max_concurrent)
    if (!v.ok) return v
    if (v.value !== undefined) flags.push('--max-concurrent', String(v.value))
  } else if (state.maxConcurrentRaw !== undefined && state.maxConcurrentRaw !== '') {
    const v = parseMaxConcurrent(state.maxConcurrentRaw)
    if (!v.ok) return v
    if (v.value !== undefined) {
      const envSet = v.value === DEFAULT_MAX_CONCURRENT && !state.maxConcurrentCustomized
        ? Boolean(await readTrimmedEnv($.env.get('RELAY_MAX_CONCURRENT')))
        : false
      if (!envSet) flags.push('--max-concurrent', String(v.value))
    }
  }

  return { ok: true, flags }
}

const isActiveStatus = (status: string): boolean =>
  status === 'queued' || status === 'running' || status === 'waiting_for_boss'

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

function buildWakeMessage(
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
    const rawOut = typeof ev.output_text === 'string' ? ev.output_text : ''
    const cleanOut = redact(rawOut, secrets)
    const preview = cleanOut.length > MAX_WAKE_PREVIEW_CHARS
      ? cleanOut.slice(0, MAX_WAKE_PREVIEW_CHARS) + `\n... [truncated; call WorkerStatus(job_id="${job.jobId}") for full output]`
      : cleanOut
    return `${header} finished (status: done).${preview ? `\nOutput:\n${preview}` : ''}`
  }
  if (evType === 'job.failed') {
    const errText = redact(String(ev.error ?? 'Worker failed'), secrets)
    return `${header} failed (status: failed): ${errText}`
  }
  return `${header} was cancelled (status: cancelled).`
}

function safeUiLog($: EngineInterface, text: string): void {
  try {
    $.ui.log(text, { to: 'debug' })
  } catch { /* ignore when UI log is unavailable */ }
}

function syncStatusUi(rt: RelayRuntime, $: EngineInterface, force = false): void {
  const nextText = formatStatusLine(rt.trackedJobs.values())
  if (!force && nextText === rt.lastRenderedStatus) return
  rt.lastRenderedStatus = nextText
  try {
    $.ui.status(nextText)
  } catch { /* ignore when UI surface is absent */ }
}

async function runRelayctl(
  rt: RelayRuntime,
  $: EngineInterface,
  args: string[],
  opts: { cwd?: string; timeoutMs?: number; allowNonZeroJson?: boolean } = {},
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; deny: string }> {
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

async function deliverWakeup(
  rt: RelayRuntime,
  $: EngineInterface,
  evType: 'job.ask_boss' | 'job.done' | 'job.failed' | 'job.cancelled',
  ev: Record<string, unknown>,
  job: TrackedJob,
): Promise<void> {
  const wakeKey = evType === 'job.ask_boss'
    ? `ask:${String(ev.call_id ?? `t${job.turnCount}-a${job.askCount}`)}`
    : `${evType}:${job.turnCount}:${String(ev.turn_id ?? '')}`
  if (job.lastWakeKey === wakeKey) return
  job.lastWakeKey = wakeKey

  const msg = buildWakeMessage(evType, ev, job, rt.options.knownSecrets)
  if (job.callerAgentId) {
    const targetAgentId = job.callerAgentId
    try {
      const res = await $.session.send({ to: { agentId: targetAgentId }, text: msg })
      if (res?.isDelivered) return
      job.callerAgentId = undefined
      const fallback = `[relay] (subagent ${targetAgentId} unreachable${res?.reason ? `: ${res.reason}` : ''}) ${msg}`
      await $.prompt.submit({ text: fallback, wait: false })
      return
    } catch (err) {
      job.callerAgentId = undefined
      const fallback = `[relay] (subagent ${targetAgentId} delivery error: ${redact(errorMessage(err), rt.options.knownSecrets)}) ${msg}`
      await $.prompt.submit({ text: fallback, wait: false }).catch(() => undefined)
      return
    }
  }

  try {
    const r = await $.prompt.submit({ text: msg, wait: false })
    if (r && 'drop' in r && r.drop) {
      safeUiLog($, `relay wakeup dropped: ${r.drop}`)
    }
  } catch (err) {
    safeUiLog($, `relay wakeup failed: ${redact(errorMessage(err), rt.options.knownSecrets)}`)
  }
}

async function applyRelayEvent(rt: RelayRuntime, $: EngineInterface, ev: Record<string, unknown>): Promise<void> {
  const type = typeof ev.type === 'string' ? ev.type : ''
  const jobId = typeof ev.job_id === 'string' ? ev.job_id : ''
  if (!type || !jobId) return
  const job = rt.trackedJobs.get(jobId)
  if (!job) return

  job.updatedAt = Date.now()
  if (typeof ev.thread_id === 'string' && ev.thread_id) job.threadId = ev.thread_id
  if (typeof ev.turn_id === 'string' && ev.turn_id) job.turnId = ev.turn_id

  switch (type) {
    case 'job.queued': {
      job.status = 'queued'
      syncStatusUi(rt, $)
      return
    }
    case 'job.started': {
      job.status = 'running'
      job.pendingQuestion = null
      syncStatusUi(rt, $)
      return
    }
    case 'job.step': {
      if (typeof ev.step === 'number') job.steps = ev.step
      const phase = typeof ev.phase === 'string' ? ev.phase : ''
      if (phase === 'started') {
        job.activeStep = typeof ev.item_type === 'string' ? ev.item_type : null
        job.activeTool = typeof ev.tool === 'string' ? ev.tool : job.activeStep
      } else if (phase === 'completed') {
        job.activeTool = null
      } else if (phase === 'delta' && !job.activeTool) {
        job.activeTool = 'responding'
      }
      syncStatusUi(rt, $)
      return
    }
    case 'job.ask_boss': {
      job.status = 'waiting_for_boss'
      job.activeStep = 'ask_boss'
      job.activeTool = 'ask_boss'
      job.pendingQuestion = typeof ev.question === 'string' ? ev.question : ''
      syncStatusUi(rt, $)
      await deliverWakeup(rt, $, 'job.ask_boss', ev, job)
      return
    }
    case 'job.resumed': {
      job.status = 'running'
      job.pendingQuestion = null
      job.activeTool = null
      syncStatusUi(rt, $)
      return
    }
    case 'job.steered': {
      syncStatusUi(rt, $)
      return
    }
    case 'job.done':
    case 'job.failed':
    case 'job.cancelled': {
      job.status = type === 'job.done' ? 'done' : type === 'job.failed' ? 'failed' : 'cancelled'
      job.activeStep = null
      job.activeTool = null
      job.pendingQuestion = null
      syncStatusUi(rt, $)
      if (type === 'job.cancelled' && rt.cancelledLocally.delete(jobId)) return
      await deliverWakeup(rt, $, type, ev, job)
      return
    }
  }
}

async function reconcileActiveJobs(rt: RelayRuntime, $: EngineInterface): Promise<void> {
  const res = await runRelayctl(rt, $, ['status'])
  if (!res.ok) return
  const list = Array.isArray(res.data.jobs) ? res.data.jobs : []
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    const snap = raw as Record<string, unknown>
    const jobId = typeof snap.job_id === 'string' ? snap.job_id : ''
    const job = rt.trackedJobs.get(jobId)
    if (!job) continue
    const status = typeof snap.status === 'string' ? snap.status : ''
    if (status === 'done') {
      await applyRelayEvent(rt, $, { type: 'job.done', job_id: jobId, thread_id: snap.thread_id, turn_id: snap.turn_id, output_text: snap.output_text })
    } else if (status === 'failed') {
      await applyRelayEvent(rt, $, { type: 'job.failed', job_id: jobId, thread_id: snap.thread_id, turn_id: snap.turn_id, error: snap.error })
    } else if (status === 'cancelled') {
      await applyRelayEvent(rt, $, { type: 'job.cancelled', job_id: jobId, thread_id: snap.thread_id, turn_id: snap.turn_id })
    } else if (status === 'waiting_for_boss') {
      await applyRelayEvent(rt, $, { type: 'job.ask_boss', job_id: jobId, thread_id: snap.thread_id, turn_id: snap.turn_id, question: snap.pending_question })
    } else if (status) {
      job.status = status
      if (typeof snap.steps === 'number') job.steps = snap.steps
      job.activeTool = typeof snap.active_tool === 'string' ? snap.active_tool : null
      syncStatusUi(rt, $)
    }
  }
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
        sawData = true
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
            await applyRelayEvent(rt, $, ev)
          }
        }
      }
      if (buf.trim() && rt.epoch === myEpoch && !activeSub.closed) {
        const tail = parseJsonObject(buf)
        if (tail) await applyRelayEvent(rt, $, tail)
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
    if (reconnects > MAX_RECONNECT_ATTEMPTS) return
    await $.clock.sleep(250).catch(() => undefined)
    if (rt.epoch !== myEpoch || rt.subscriber) return

    const nextSub: SubscriberHandle = { id: ++rt.subSeq, token: null, closed: false, opening: null }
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
        return
      }
      nextSub.token = opened.token
      activeSub = nextSub
    } catch {
      nextSub.closed = true
      if (rt.subscriber === nextSub) rt.subscriber = null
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

async function ensureSubscriber(rt: RelayRuntime, $: EngineInterface): Promise<void> {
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

export const register: Register = (on, options) => {
  const rawOpts = (options ?? {}) as Record<string, unknown>
  const initialKey = typeof rawOpts.api_key === 'string' ? rawOpts.api_key.trim() : ''

  const rt: RelayRuntime = {
    options: {
      baseUrlRaw: rawOpts.base_url,
      baseUrlCustomized: false,
      apiKey: initialKey,
      model: typeof rawOpts.model === 'string' ? rawOpts.model.trim() : '',
      maxConcurrentRaw: rawOpts.max_concurrent,
      maxConcurrentCustomized: false,
      wireModeRaw: rawOpts.wire_mode,
      wireModeCustomized: false,
      knownSecrets: new Set(initialKey ? [initialKey] : []),
    },
    trackedJobs: new Map(),
    cancelledLocally: new Set(),
    subscriber: null,
    subSeq: 0,
    epoch: 0,
    lastRenderedStatus: undefined,
  }

  on('config.set', { key: 'relay.base_url' }, (_$, e, next) => {
    if (typeof e.value === 'string') {
      const v = validateBaseUrl(e.value)
      if (!v.ok) return { deny: `relay: ${v.error}` }
      rt.options.baseUrlRaw = v.value
      rt.options.baseUrlCustomized = true
    }
    return next(e)
  }).catch((_$, e, next) => (next.called ? next(e) : { deny: 'relay: invalid base_url' }))

  on('config.set', { key: 'relay.api_key' }, (_$, e, next) => {
    if (typeof e.value === 'string') {
      rt.options.apiKey = e.value.trim()
      if (rt.options.apiKey) rt.options.knownSecrets.add(rt.options.apiKey)
    }
    return next(e)
  }).catch((_$, e, next) => (next.called ? next(e) : { deny: 'relay: invalid api_key' }))

  on('config.set', { key: 'relay.model' }, (_$, e, next) => {
    if (typeof e.value === 'string') rt.options.model = e.value.trim()
    return next(e)
  }).catch((_$, e, next) => (next.called ? next(e) : { deny: 'relay: invalid model' }))

  on('config.set', { key: 'relay.max_concurrent' }, (_$, e, next) => {
    const v = parseMaxConcurrent(e.value)
    if (!v.ok) return { deny: `relay: ${v.error}` }
    rt.options.maxConcurrentRaw = v.value
    rt.options.maxConcurrentCustomized = true
    return next(e)
  }).catch((_$, e, next) => (next.called ? next(e) : { deny: 'relay: invalid max_concurrent' }))

  on('config.set', { key: 'relay.wire_mode' }, (_$, e, next) => {
    const v = parseWireMode(e.value)
    if (!v.ok) return { deny: `relay: ${v.error}` }
    rt.options.wireModeRaw = v.value
    rt.options.wireModeCustomized = true
    return next(e)
  }).catch((_$, e, next) => (next.called ? next(e) : { deny: 'relay: invalid wire_mode' }))

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.tool.register({
      name: 'WorkerStart',
      description: 'Launch a non-blocking background Codex worker via relayd and return { job_id, thread_id, status } immediately. Live progress renders in the status bar and completion or ask_boss pauses wake you automatically.',
      isDeferred: false,
      isConcurrencySafe: true,
      isDestructive: true,
      runsCode: true,
      inputSchema: WORKER_START_SCHEMA,
    })
    await $.tool.register({
      name: 'WorkerSend',
      description: 'Send a message to a relay worker job: steers a running turn mid-flight, answers an ask_boss pause (waiting_for_boss), or starts a follow-up turn on a finished/cancelled thread.',
      isDeferred: false,
      isConcurrencySafe: true,
      isDestructive: true,
      runsCode: true,
      inputSchema: WORKER_SEND_SCHEMA,
    })
    await $.tool.register({
      name: 'WorkerStatus',
      description: 'Inspect status, active step/tool progress, pending ask_boss question, and output for one worker job_id or all relayd jobs.',
      isDeferred: false,
      isConcurrencySafe: true,
      isReadOnly: true,
      inputSchema: WORKER_STATUS_SCHEMA,
    })
    await $.tool.register({
      name: 'WorkerCancel',
      description: 'Cancel a queued, running, or waiting_for_boss relay worker job.',
      isDeferred: false,
      isConcurrencySafe: true,
      isDestructive: true,
      inputSchema: WORKER_CANCEL_SCHEMA,
    })
    await $.tool.register({
      name: 'WorkerDoctor',
      description: 'Inspect relayd/codex health, effective redacted config, and optional upstream /models probe.',
      isDeferred: false,
      isConcurrencySafe: true,
      isReadOnly: true,
      inputSchema: WORKER_DOCTOR_SCHEMA,
    })
    return started
  })

  on('tool.run', { tool: 'mcp__relay__WorkerStart' }, async ($, e) => {
    const ev = e as unknown as {
      agentId?: unknown
      prompt?: unknown
      cwd?: unknown
      read_only?: unknown
      model?: unknown
      base_url?: unknown
      wire_mode?: unknown
      max_concurrent?: unknown
      instructions?: unknown
      sandbox?: unknown
    }
    const prompt = typeof ev.prompt === 'string' ? ev.prompt : ''
    if (!prompt.trim()) return { deny: 'relay: WorkerStart requires a non-empty prompt' }

    const sessionCwd = (await $.session.cwd().catch(() => undefined)) || '/'
    const effectiveCwd = typeof ev.cwd === 'string' && ev.cwd.trim()
      ? resolvePath(sessionCwd, ev.cwd.trim())
      : sessionCwd
    const callerAgentId = typeof ev.agentId === 'string' && ev.agentId ? ev.agentId : undefined
    const sid = (await $.session.id().catch(() => undefined)) || 'default'
    const callerId = callerAgentId ? `cc:${sid}:${callerAgentId}` : `cc:${sid}`

    const cfgFlags = await buildConfigFlags($, rt.options, {
      base_url: ev.base_url,
      model: ev.model,
      wire_mode: ev.wire_mode,
      max_concurrent: ev.max_concurrent,
    })
    if (!cfgFlags.ok) return { deny: `relay: ${cfgFlags.error}` }

    const args = [
      'start',
      '--prompt', prompt,
      '--cwd', effectiveCwd,
      '--caller-host', 'claude-code',
      '--caller', callerId,
      ...cfgFlags.flags,
    ]
    if (ev.read_only === true) args.push('--read-only')
    if (typeof ev.sandbox === 'string' && ev.sandbox.trim()) args.push('--sandbox', ev.sandbox.trim())
    if (typeof ev.instructions === 'string' && ev.instructions.trim()) args.push('--instructions', ev.instructions)

    try {
      await ensureSubscriber(rt, $)
    } catch (err) {
      return { deny: redact(`relay: failed to subscribe to relayd events: ${errorMessage(err)}`, rt.options.knownSecrets) }
    }

    const res = await runRelayctl(rt, $, args, { cwd: effectiveCwd })
    if (!res.ok) return { deny: res.deny }

    const jobId = typeof res.data.job_id === 'string' ? res.data.job_id : ''
    if (!jobId) return { deny: 'relay: start returned no job_id' }

    const job: TrackedJob = {
      jobId,
      threadId: typeof res.data.thread_id === 'string' ? res.data.thread_id : null,
      turnId: null,
      status: typeof res.data.status === 'string' ? res.data.status : 'running',
      cwd: effectiveCwd,
      ...(callerAgentId ? { callerAgentId } : {}),
      steps: 0,
      activeStep: null,
      activeTool: null,
      pendingQuestion: null,
      turnCount: 1,
      askCount: 0,
      lastWakeKey: null,
      updatedAt: Date.now(),
    }
    rt.trackedJobs.set(jobId, job)
    syncStatusUi(rt, $)
    if (!isActiveStatus(job.status)) {
      const evType = job.status === 'done' ? 'job.done' : job.status === 'failed' ? 'job.failed' : 'job.cancelled'
      await applyRelayEvent(rt, $, { ...res.data, type: evType, job_id: jobId })
    } else if (job.status === 'waiting_for_boss') {
      await applyRelayEvent(rt, $, { ...res.data, type: 'job.ask_boss', job_id: jobId })
    }
    return { result: JSON.stringify(res.data) }
  }).catch((_$, _e, next) => ({ deny: redact(`relay: WorkerStart failed: ${next.error.message ?? next.error.kind}`, rt.options.knownSecrets) }))

  on('tool.run', { tool: 'mcp__relay__WorkerSend' }, async ($, e) => {
    const ev = e as unknown as { job_id?: unknown; message?: unknown; agentId?: unknown }
    const jobId = typeof ev.job_id === 'string' ? ev.job_id.trim() : ''
    if (!jobId) return { deny: 'relay: WorkerSend requires job_id' }
    if (typeof ev.message !== 'string') return { deny: 'relay: WorkerSend requires string message' }

    const res = await runRelayctl(rt, $, ['send', '--job', jobId, '--message', ev.message])
    if (!res.ok) return { deny: res.deny }

    const callerAgentId = typeof ev.agentId === 'string' && ev.agentId ? ev.agentId : undefined
    const action = typeof res.data.action === 'string' ? res.data.action : ''
    const nextStatus = typeof res.data.status === 'string' ? res.data.status : ''
    rt.cancelledLocally.delete(jobId)
    let job = rt.trackedJobs.get(jobId)
    if (!job) {
      job = {
        jobId,
        threadId: typeof res.data.thread_id === 'string' ? res.data.thread_id : null,
        turnId: typeof res.data.turn_id === 'string' ? res.data.turn_id : null,
        status: nextStatus || 'running',
        cwd: (await $.session.cwd().catch(() => undefined)) || '/',
        ...(callerAgentId ? { callerAgentId } : {}),
        steps: 0,
        activeStep: null,
        activeTool: null,
        pendingQuestion: null,
        turnCount: 1,
        askCount: 0,
        lastWakeKey: null,
        updatedAt: Date.now(),
      }
      rt.trackedJobs.set(jobId, job)
    } else {
      if (action.startsWith('turn_followup')) {
        job.turnCount += 1
        job.turnId = null
        job.lastWakeKey = null
        job.callerAgentId = callerAgentId
      } else if (action === 'ask_boss_reply') {
        job.pendingQuestion = null
        job.activeTool = null
        job.askCount += 1
        if (callerAgentId) job.callerAgentId = callerAgentId
      } else if (callerAgentId) {
        job.callerAgentId = callerAgentId
      }
      if (nextStatus) job.status = nextStatus
      if (typeof res.data.thread_id === 'string') job.threadId = res.data.thread_id
      if (typeof res.data.turn_id === 'string') job.turnId = res.data.turn_id
      job.updatedAt = Date.now()
    }
    if (isActiveStatus(job.status)) {
      await ensureSubscriber(rt, $).catch(() => undefined)
    }
    syncStatusUi(rt, $)
    return { result: JSON.stringify(res.data) }
  }).catch((_$, _e, next) => ({ deny: redact(`relay: WorkerSend failed: ${next.error.message ?? next.error.kind}`, rt.options.knownSecrets) }))

  on('tool.run', { tool: 'mcp__relay__WorkerStatus' }, async ($, e) => {
    const ev = e as unknown as { job_id?: unknown }
    const jobId = typeof ev.job_id === 'string' && ev.job_id.trim() ? ev.job_id.trim() : ''
    const res = await runRelayctl(rt, $, jobId ? ['status', '--job', jobId] : ['status'])
    if (!res.ok) return { deny: res.deny }

    const snapshots = Array.isArray(res.data.jobs)
      ? res.data.jobs.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
      : [res.data]
    for (const snap of snapshots) {
      const id = typeof snap.job_id === 'string' ? snap.job_id : ''
      const job = rt.trackedJobs.get(id)
      if (!job) continue
      if (typeof snap.status === 'string') job.status = snap.status
      if (typeof snap.steps === 'number') job.steps = snap.steps
      job.activeTool = typeof snap.active_tool === 'string' ? snap.active_tool : null
      job.pendingQuestion = typeof snap.pending_question === 'string' ? snap.pending_question : null
      job.updatedAt = Date.now()
    }
    syncStatusUi(rt, $)
    return { result: JSON.stringify(res.data) }
  }).catch((_$, _e, next) => ({ deny: redact(`relay: WorkerStatus failed: ${next.error.message ?? next.error.kind}`, rt.options.knownSecrets) }))

  on('tool.run', { tool: 'mcp__relay__WorkerCancel' }, async ($, e) => {
    const ev = e as unknown as { job_id?: unknown }
    const jobId = typeof ev.job_id === 'string' ? ev.job_id.trim() : ''
    if (!jobId) return { deny: 'relay: WorkerCancel requires job_id' }

    rt.cancelledLocally.add(jobId)
    const res = await runRelayctl(rt, $, ['cancel', '--job', jobId])
    if (!res.ok) {
      rt.cancelledLocally.delete(jobId)
      return { deny: res.deny }
    }

    const job = rt.trackedJobs.get(jobId)
    if (job) {
      job.status = typeof res.data.status === 'string' ? res.data.status : 'cancelled'
      job.activeStep = null
      job.activeTool = null
      job.pendingQuestion = null
      job.updatedAt = Date.now()
    }
    syncStatusUi(rt, $)
    return { result: JSON.stringify(res.data) }
  }).catch((_$, _e, next) => ({ deny: redact(`relay: WorkerCancel failed: ${next.error.message ?? next.error.kind}`, rt.options.knownSecrets) }))

  on('tool.run', { tool: 'mcp__relay__WorkerDoctor' }, async ($, e) => {
    const ev = e as unknown as { probe?: unknown; no_spawn?: unknown }
    const cfgFlags = await buildConfigFlags($, rt.options)
    if (!cfgFlags.ok) return { deny: `relay: ${cfgFlags.error}` }

    const args = ['doctor', ...cfgFlags.flags]
    if (ev.probe === true) args.push('--probe')
    if (ev.no_spawn === true) args.push('--no-spawn')

    const res = await runRelayctl(rt, $, args, { allowNonZeroJson: true })
    if (!res.ok) return { deny: res.deny }
    return { result: redact(JSON.stringify(res.data), rt.options.knownSecrets) }
  }).catch((_$, _e, next) => ({ deny: redact(`relay: WorkerDoctor failed: ${next.error.message ?? next.error.kind}`, rt.options.knownSecrets) }))

  on('session.end', async ($, e, next) => {
    rt.epoch += 1
    const activeSub = rt.subscriber
    rt.subscriber = null
    if (activeSub) {
      activeSub.closed = true
      if (activeSub.token) {
        await $.process.close({ token: activeSub.token }).catch(() => undefined)
      }
    }
    rt.trackedJobs.clear()
    rt.cancelledLocally.clear()
    syncStatusUi(rt, $, true)
    return next(e)
  })
}
