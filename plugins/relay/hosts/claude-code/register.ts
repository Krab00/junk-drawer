import type { Register } from 'claude-code'
import {
  CTASKS_PANE_ID,
  errorMessage,
  formatTaskLabel,
  hasControlChars,
  isActiveStatus,
  redact,
  VALID_REASONING_EFFORTS,
  type RelayRuntime,
  type TrackedJob,
} from './types'
import { initCtasksCommand, markPaneClosed, registerCtasksPane } from './ctasks-pane.tsx'
import {
  cleanupPuppets,
  initPuppets,
  notifyPuppetJobUpdate,
  spawnPuppetForJob,
} from './puppet-ops'
import { registerPuppetHooks } from './puppet'
import {
  applyRelayEvent,
  buildConfigFlags,
  buildWorkerStartDescription,
  cancelTrackedJob,
  deliverWakeup,
  ensureSubscriber,
  lookupModelProfile,
  mergeMetadataIntoJob,
  parseMaxConcurrent,
  parseReasoningEffort,
  parseWireMode,
  readModelsCatalog,
  reconcileActiveJobs,
  reconcileSingleJob,
  resolvePath,
  runRelayctl,
  seedKnownSecrets,
  syncStatusUi,
  validateApiKey,
  validateBaseUrl,
  validateModel,
  type RelayModelProfile,
  type RelayModelsCatalog,
} from './runtime'

const ALLOWED_SANDBOXES = new Set(['read-only', 'workspace-write', 'danger-full-access'])
const BASE_WORKER_START_DESC =
  'Launch a non-blocking background Codex worker via relayd and return { job_id, thread_id, status } immediately. Live progress renders in /tasks and /ctasks (Ctrl+X T), and completion or ask_boss pauses wake you automatically. Read-only workers (read_only: true or sandbox: "read-only") disable MCP hub tools.'

const WORKER_START_SCHEMA = {
  type: 'object',
  properties: {
    prompt: { type: 'string', description: 'Task prompt for the background worker.' },
    cwd: { type: 'string', description: 'Working directory for the worker (defaults to session cwd).' },
    read_only: { type: 'boolean', description: 'Run worker in read-only sandbox (safe for parallel inspection in shared cwd; disables MCP hub tools).' },
    model: { type: 'string', description: 'Optional configured model alias from the relay models catalog or raw upstream model ID override.' },
    reasoning_effort: { type: 'string', enum: [...VALID_REASONING_EFFORTS], description: 'Optional reasoning effort override (none, minimal, low, medium, high, xhigh). Always overrides any default configured on the model profile, environment, or config.json.' },
    base_url: { type: 'string', description: 'Optional upstream API base URL override (http:// or https://).' },
    wire_mode: { type: 'string', enum: ['chat_bridge', 'responses'], description: 'Optional upstream wire protocol override.' },
    max_concurrent: { type: 'integer', minimum: 1, maximum: 64, description: 'Optional relayd FIFO concurrency cap override (1..64; cannot exceed explicit config.json max_concurrent ceiling or any model\'s configured models.<name>.max_concurrent cap). Update limits live via `relayctl config set max_concurrent <N>` or `relayctl models add <name> --max-concurrent <N>`.' },
    instructions: { type: 'string', description: 'Optional developer instructions for the worker thread.' },
    sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'], description: 'Optional explicit sandbox override ("read-only" disables MCP hub tools).' },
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

export const register: Register = (on, options) => {
  const rawOpts = (options ?? {}) as Record<string, unknown>
  const initialKey = typeof rawOpts.api_key === 'string' ? rawOpts.api_key.trim() : ''

  const rt: RelayRuntime = {
    options: {
      baseUrlRaw: rawOpts.base_url,
      baseUrlCustomized: false,
      apiKey: initialKey,
      modelRaw: rawOpts.model,
      reasoningEffortRaw: rawOpts.reasoning_effort,
      reasoningEffortCustomized: false,
      maxConcurrentRaw: rawOpts.max_concurrent,
      maxConcurrentCustomized: false,
      wireModeRaw: rawOpts.wire_mode,
      wireModeCustomized: false,
      knownSecrets: new Set(initialKey.length >= 4 && !hasControlChars(initialKey) ? [initialKey] : []),
    },
    trackedJobs: new Map(),
    cancelledLocally: new Set(),
    pendingStarts: 0,
    bufferedEvents: new Map(),
    subscriber: null,
    subSeq: 0,
    epoch: 0,
    lastRenderedStatus: undefined,
    puppetsEnabled: false,
    puppetsByAgent: new Map(),
    puppetsByJob: new Map(),
    puppetWaiters: new Map(),
    pane: {
      open: false,
      filter: 'all',
      selectedJobId: null,
      expanded: false,
      now: Date.now(),
      timer: null,
    },
  }

  // Register interactive /ctasks Pane, Ctrl+X T shortcut, and native /tasks puppet hooks.
  registerCtasksPane(on, rt)
  registerPuppetHooks(on, rt)

  on('config.set', { key: 'relay.base_url' }, (_$, e, next) => {
    const v = validateBaseUrl(e.value)
    if (!v.ok) return { deny: redact(`relay: ${v.error}`, rt.options.knownSecrets) }
    rt.options.baseUrlRaw = v.value
    rt.options.baseUrlCustomized = true
    return next(e)
  }).catch((_$, e, next) => (next.called ? next(e) : { deny: 'relay: invalid base_url' }))

  on('config.set', { key: 'relay.api_key' }, (_$, e, next) => {
    const v = validateApiKey(e.value)
    if (!v.ok) return { deny: `relay: ${v.error}` }
    rt.options.apiKey = v.value
    if (rt.options.apiKey.length >= 4) rt.options.knownSecrets.add(rt.options.apiKey)
    return next(e)
  }).catch((_$, e, next) => (next.called ? next(e) : { deny: 'relay: invalid api_key' }))

  on('config.set', { key: 'relay.model' }, (_$, e, next) => {
    const v = validateModel(e.value)
    if (!v.ok) return { deny: `relay: ${v.error}` }
    rt.options.modelRaw = v.value
    return next(e)
  }).catch((_$, e, next) => (next.called ? next(e) : { deny: 'relay: invalid model' }))

  on('config.set', { key: 'relay.reasoning_effort' }, (_$, e, next) => {
    const v = parseReasoningEffort(e.value)
    if (!v.ok) return { deny: `relay: ${v.error}` }
    rt.options.reasoningEffortRaw = v.value
    rt.options.reasoningEffortCustomized = true
    return next(e)
  }).catch((_$, e, next) => (next.called ? next(e) : { deny: 'relay: invalid reasoning_effort' }))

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
    await seedKnownSecrets(rt, $).catch(() => undefined)
    const catalog = await readModelsCatalog(rt, $).catch((): RelayModelsCatalog => ({
      defaultModel: '',
      entries: [],
      byName: Object.create(null) as Record<string, RelayModelProfile>,
    }))
    const optModel = typeof rt.options.modelRaw === 'string' ? rt.options.modelRaw.trim() : ''
    const envModel = ((await $.env.get('RELAY_MODEL').catch(() => undefined)) ?? '').trim()
    const effectiveDefault = optModel || envModel || catalog.defaultModel
    const workerStartDescription = redact(
      buildWorkerStartDescription(BASE_WORKER_START_DESC, catalog, effectiveDefault),
      rt.options.knownSecrets,
    )
    await $.tool.register({
      name: 'WorkerStart',
      description: workerStartDescription,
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
    await initCtasksCommand(rt, $)
    await initPuppets(rt, $)
    return started
  })

  on('tool.run', { tool: 'mcp__relay__WorkerStart' }, async ($, e) => {
    const ev = e as unknown as {
      agentId?: unknown
      prompt?: unknown
      cwd?: unknown
      read_only?: unknown
      model?: unknown
      reasoning_effort?: unknown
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

    const catalog = await readModelsCatalog(rt, $).catch((): RelayModelsCatalog => ({
      defaultModel: '',
      entries: [],
      byName: Object.create(null) as Record<string, RelayModelProfile>,
    }))
    const evModel = typeof ev.model === 'string' ? ev.model.trim() : ''
    const optModel = typeof rt.options.modelRaw === 'string' ? rt.options.modelRaw.trim() : ''
    const envModel = ((await $.env.get('RELAY_MODEL').catch(() => undefined)) ?? '').trim()
    const selectedModelKey = evModel || optModel || envModel || catalog.defaultModel
    const matchedProfile = lookupModelProfile(catalog, selectedModelKey)

    const cfgFlags = await buildConfigFlags(
      $,
      rt.options,
      {
        base_url: ev.base_url,
        model: ev.model,
        reasoning_effort: ev.reasoning_effort,
        wire_mode: ev.wire_mode,
        max_concurrent: ev.max_concurrent,
      },
      matchedProfile,
    )
    if (!cfgFlags.ok) return { deny: redact(`relay: ${cfgFlags.error}`, rt.options.knownSecrets) }

    const readOnly = ev.read_only === true
    let effectiveSandbox = readOnly ? 'read-only' : 'workspace-write'
    const args = [
      'start',
      '--prompt', prompt,
      '--cwd', effectiveCwd,
      '--caller-host', 'claude-code',
      '--caller', callerId,
      ...cfgFlags.flags,
    ]
    if (readOnly) args.push('--read-only')
    if (ev.sandbox !== undefined && ev.sandbox !== '') {
      if (typeof ev.sandbox !== 'string' || !ALLOWED_SANDBOXES.has(ev.sandbox.trim())) {
        return { deny: 'relay: sandbox must be one of "read-only", "workspace-write", or "danger-full-access"' }
      }
      effectiveSandbox = ev.sandbox.trim()
      if (readOnly && effectiveSandbox !== 'read-only') {
        return { deny: 'relay WorkerStart: read_only cannot be combined with a non-read-only sandbox' }
      }
      args.push('--sandbox', effectiveSandbox)
    }
    if (typeof ev.instructions === 'string' && ev.instructions.trim()) args.push('--instructions', ev.instructions)

    try {
      await ensureSubscriber(rt, $)
    } catch (err) {
      return { deny: redact(`relay: failed to subscribe to relayd events: ${errorMessage(err)}`, rt.options.knownSecrets) }
    }

    const subBeforeStart = rt.subscriber
    rt.pendingStarts += 1
    let res: { ok: true; data: Record<string, unknown> } | { ok: false; deny: string }
    let jobId = ''
    let bufferedForJob: Array<Record<string, unknown>> = []
    try {
      res = await runRelayctl(rt, $, args, { cwd: effectiveCwd })
      if (!res.ok) return { deny: res.deny }

      jobId = typeof res.data.job_id === 'string' ? res.data.job_id : ''
      if (!jobId) return { deny: 'relay: start returned no job_id' }

      const initialModel =
        (typeof res.data.model === 'string' && res.data.model.trim()) ||
        matchedProfile?.model ||
        evModel ||
        optModel ||
        envModel ||
        catalog.defaultModel ||
        null
      const initialLabel =
        (typeof res.data.label === 'string' && res.data.label.trim()) ||
        formatTaskLabel(prompt, 64)
      const now = Date.now()
      const job: TrackedJob = {
        jobId,
        threadId: typeof res.data.thread_id === 'string' ? res.data.thread_id : null,
        turnId: null,
        status: typeof res.data.status === 'string' ? res.data.status : 'running',
        label: initialLabel,
        model: initialModel,
        sandbox: effectiveSandbox,
        readOnly: readOnly || effectiveSandbox === 'read-only',
        cwd: effectiveCwd,
        ...(callerAgentId ? { callerAgentId } : {}),
        steps: 0,
        activeStep: null,
        activeTool: null,
        activeStepLabel: typeof res.data.status === 'string' && res.data.status === 'queued' ? 'queued' : 'thinking...',
        pendingQuestion: null,
        outputText: '',
        error: null,
        toolCalls: [],
        usage: null,
        stepLog: [],
        stepLogBase: 0,
        turnCount: 1,
        askCount: 0,
        lastWakeKey: null,
        inFlightWakeKey: null,
        startedAt: typeof res.data.created_at === 'number' ? res.data.created_at : now,
        updatedAt: now,
        completedAt: null,
      }
      mergeMetadataIntoJob(job, res.data)
      rt.trackedJobs.set(jobId, job)
      bufferedForJob = rt.bufferedEvents.get(jobId) ?? []
      rt.bufferedEvents.delete(jobId)
    } finally {
      rt.pendingStarts = Math.max(0, rt.pendingStarts - 1)
      if (rt.pendingStarts === 0) {
        rt.bufferedEvents.clear()
      }
    }

    const tracked = rt.trackedJobs.get(jobId)!
    const myEpoch = rt.epoch
    let puppetFallbackNeeded = false
    if (rt.puppetsEnabled && !callerAgentId && isActiveStatus(tracked.status)) {
      await spawnPuppetForJob(rt, $, tracked, () => {
        puppetFallbackNeeded = true
      })
    }

    syncStatusUi(rt, $)

    const initialStatus = tracked.status
    const subChanged = !rt.subscriber || rt.subscriber.closed || rt.subscriber !== subBeforeStart
    await ensureSubscriber(rt, $).catch(() => undefined)

    // Defer buffered-event replay, immediate terminal wakeups, and post-start reconciliation until
    // right after this tool.run hook returns: Claude Code rejects $.prompt.submit called synchronously
    // inside an active tool.run hook.
    if (
      bufferedForJob.length > 0 ||
      !isActiveStatus(initialStatus) ||
      initialStatus === 'waiting_for_boss' ||
      subChanged ||
      (puppetFallbackNeeded && !isActiveStatus(tracked.status))
    ) {
      const startData = res.data
      void (async () => {
        await $.clock.sleep(0).catch(() => undefined)
        if (rt.epoch !== myEpoch) return
        for (const bufferedEv of bufferedForJob) {
          if (rt.epoch !== myEpoch) return
          await applyRelayEvent(rt, $, bufferedEv)
        }
        const job = rt.trackedJobs.get(jobId)
        if (!job || rt.epoch !== myEpoch) return
        if (bufferedForJob.length === 0 && !isActiveStatus(job.status)) {
          const evType = job.status === 'done' ? 'job.done' : job.status === 'failed' ? 'job.failed' : 'job.cancelled'
          if (puppetFallbackNeeded) {
            await deliverWakeup(rt, $, evType, { ...startData, output_text: job.outputText, error: job.error }, job)
          } else if (!isActiveStatus(initialStatus)) {
            await applyRelayEvent(rt, $, { ...startData, type: evType, job_id: jobId })
          }
        } else if (bufferedForJob.length === 0 && initialStatus === 'waiting_for_boss') {
          await applyRelayEvent(rt, $, {
            ...startData,
            type: 'job.ask_boss',
            job_id: jobId,
            call_id: startData.pending_call_id || startData.turn_id || undefined,
          })
        }
        if (subChanged && isActiveStatus(job.status) && rt.epoch === myEpoch) {
          await reconcileSingleJob(rt, $, jobId).catch(() => undefined)
        }
      })()
    }
    return { result: redact(JSON.stringify(res.data), rt.options.knownSecrets) }
  }).catch((_$, _e, next) => ({ deny: redact(`relay: WorkerStart failed: ${next.error.message ?? next.error.kind}`, rt.options.knownSecrets) }))

  on('tool.run', { tool: 'mcp__relay__WorkerSend' }, async ($, e) => {
    const ev = e as unknown as { job_id?: unknown; message?: unknown; agentId?: unknown }
    const jobId = typeof ev.job_id === 'string' ? ev.job_id.trim() : ''
    if (!jobId) return { deny: 'relay: WorkerSend requires job_id' }
    if (typeof ev.message !== 'string' || !ev.message.trim()) return { deny: 'relay: WorkerSend requires a non-empty message' }

    const res = await runRelayctl(rt, $, ['send', '--job', jobId, '--message', ev.message])
    if (!res.ok) return { deny: res.deny }

    const callerAgentId = typeof ev.agentId === 'string' && ev.agentId ? ev.agentId : undefined
    const action = typeof res.data.action === 'string' ? res.data.action : ''
    const nextStatus = typeof res.data.status === 'string' ? res.data.status : ''
    rt.cancelledLocally.delete(jobId)
    let job = rt.trackedJobs.get(jobId)
    const now = Date.now()
    if (!job) {
      job = {
        jobId,
        threadId: typeof res.data.thread_id === 'string' ? res.data.thread_id : null,
        turnId: typeof res.data.turn_id === 'string' ? res.data.turn_id : null,
        status: nextStatus || 'running',
        label: formatTaskLabel(ev.message, 64),
        model: typeof rt.options.modelRaw === 'string' && rt.options.modelRaw.trim() ? rt.options.modelRaw.trim() : null,
        sandbox: 'workspace-write',
        readOnly: false,
        cwd: (await $.session.cwd().catch(() => undefined)) || '/',
        ...(callerAgentId ? { callerAgentId } : {}),
        steps: 0,
        activeStep: null,
        activeTool: null,
        activeStepLabel: 'thinking...',
        pendingQuestion: null,
        outputText: '',
        error: null,
        toolCalls: [],
        usage: null,
        stepLog: [],
        stepLogBase: 0,
        turnCount: 1,
        askCount: 0,
        lastWakeKey: null,
        inFlightWakeKey: null,
        startedAt: now,
        updatedAt: now,
        completedAt: null,
      }
      rt.trackedJobs.set(jobId, job)
    } else {
      if (action.startsWith('turn_followup')) {
        job.turnCount += 1
        job.turnId = null
        job.lastWakeKey = null
        job.inFlightWakeKey = null
        job.completedAt = null
        job.error = null
        job.outputText = ''
        job.stepLog = []
        job.stepLogBase = 0
        job.activeStepLabel = nextStatus === 'queued' ? 'queued' : 'thinking...'
        job.callerAgentId = callerAgentId
        // Previous turn's puppet has completed (or will finish); detach it before spawning a fresh puppet.
        const prevAgentId = job.puppetAgentId ?? rt.puppetsByJob.get(jobId)
        if (prevAgentId) {
          const prevPuppet = rt.puppetsByAgent.get(prevAgentId)
          if (prevPuppet && !prevPuppet.completed) prevPuppet.aborted = true
        }
        job.puppetAgentId = undefined
        rt.puppetsByJob.delete(jobId)
      } else if (action === 'ask_boss_reply') {
        job.pendingQuestion = null
        job.activeTool = null
        job.activeStepLabel = 'resumed'
        job.askCount += 1
        if (callerAgentId) job.callerAgentId = callerAgentId
      } else if (callerAgentId) {
        job.callerAgentId = callerAgentId
      }
      if (nextStatus) job.status = nextStatus
      if (typeof res.data.thread_id === 'string') job.threadId = res.data.thread_id
      if (typeof res.data.turn_id === 'string') job.turnId = res.data.turn_id
      job.updatedAt = now
    }
    if (isActiveStatus(job.status)) {
      await ensureSubscriber(rt, $).catch(() => undefined)
      if (action.startsWith('turn_followup') && rt.puppetsEnabled && !callerAgentId) {
        let followupFallback = false
        const myEpoch = rt.epoch
        await spawnPuppetForJob(rt, $, job, () => {
          followupFallback = true
        })
        if (followupFallback && !isActiveStatus(job.status)) {
          const targetJob = job
          void (async () => {
            await $.clock.sleep(0).catch(() => undefined)
            if (rt.epoch !== myEpoch) return
            const evType = targetJob.status === 'done' ? 'job.done' : targetJob.status === 'failed' ? 'job.failed' : 'job.cancelled'
            await deliverWakeup(rt, $, evType, { output_text: targetJob.outputText, error: targetJob.error }, targetJob)
          })()
        }
      }
    }
    notifyPuppetJobUpdate(rt, $, jobId)
    syncStatusUi(rt, $)
    return { result: redact(JSON.stringify(res.data), rt.options.knownSecrets) }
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
      job.activeStep = typeof snap.active_step === 'string' ? snap.active_step : job.activeStep
      job.pendingQuestion = typeof snap.pending_question === 'string' ? snap.pending_question : null
      mergeMetadataIntoJob(job, snap)
      job.updatedAt = Date.now()
    }
    syncStatusUi(rt, $)
    return { result: redact(JSON.stringify(res.data), rt.options.knownSecrets) }
  }).catch((_$, _e, next) => ({ deny: redact(`relay: WorkerStatus failed: ${next.error.message ?? next.error.kind}`, rt.options.knownSecrets) }))

  on('tool.run', { tool: 'mcp__relay__WorkerCancel' }, async ($, e) => {
    const ev = e as unknown as { job_id?: unknown }
    const jobId = typeof ev.job_id === 'string' ? ev.job_id.trim() : ''
    if (!jobId) return { deny: 'relay: WorkerCancel requires job_id' }

    const res = await cancelTrackedJob(rt, $, jobId, 'tool')
    if (!res.ok) return { deny: res.deny }
    return { result: redact(JSON.stringify(res.data), rt.options.knownSecrets) }
  }).catch((_$, _e, next) => ({ deny: redact(`relay: WorkerCancel failed: ${next.error.message ?? next.error.kind}`, rt.options.knownSecrets) }))

  on('tool.run', { tool: 'mcp__relay__WorkerDoctor' }, async ($, e) => {
    const ev = e as unknown as { probe?: unknown; no_spawn?: unknown }
    const catalog = await readModelsCatalog(rt, $).catch((): RelayModelsCatalog => ({
      defaultModel: '',
      entries: [],
      byName: Object.create(null) as Record<string, RelayModelProfile>,
    }))
    const optModel = typeof rt.options.modelRaw === 'string' ? rt.options.modelRaw.trim() : ''
    const envModel = ((await $.env.get('RELAY_MODEL').catch(() => undefined)) ?? '').trim()
    const selectedModelKey = optModel || envModel || catalog.defaultModel
    const matchedProfile = lookupModelProfile(catalog, selectedModelKey)
    const cfgFlags = await buildConfigFlags($, rt.options, {}, matchedProfile)
    if (!cfgFlags.ok) return { deny: redact(`relay: ${cfgFlags.error}`, rt.options.knownSecrets) }

    const args = ['doctor', ...cfgFlags.flags]
    if (ev.probe === true) args.push('--probe')
    if (ev.no_spawn === true) args.push('--no-spawn')

    const res = await runRelayctl(rt, $, args, { allowNonZeroJson: true })
    if (!res.ok) return { deny: res.deny }
    return { result: redact(JSON.stringify(res.data), rt.options.knownSecrets) }
  }).catch((_$, _e, next) => ({ deny: redact(`relay: WorkerDoctor failed: ${next.error.message ?? next.error.kind}`, rt.options.knownSecrets) }))

  on('session.end', async ($, e, next) => {
    const reason = (e as { reason?: unknown }).reason
    if (reason === 'clear' || reason === 'resume') {
      // /clear (e.g. /junkd:ahandoff context rotation) and /resume keep the process alive with no new session.start:
      // preserve subscriber, epoch, tracked jobs, puppets, and open /ctasks pane cleanly.
      const hasActive = [...rt.trackedJobs.values()].some(j => isActiveStatus(j.status))
      if (hasActive && (!rt.subscriber || rt.subscriber.closed)) {
        await ensureSubscriber(rt, $).catch(() => undefined)
        await reconcileActiveJobs(rt, $).catch(() => undefined)
      }
      syncStatusUi(rt, $, true)
      return next(e)
    }

    rt.epoch += 1
    const wasPaneOpen = rt.pane.open
    markPaneClosed(rt)
    if (wasPaneOpen) {
      await $.ui.close({ id: CTASKS_PANE_ID }).catch(() => undefined)
    }
    cleanupPuppets(rt)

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
    rt.bufferedEvents.clear()
    syncStatusUi(rt, $, true)
    return next(e)
  })
}
