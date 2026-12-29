import type { EngineInterface, On } from 'claude-code'
import {
  HANDBACK_TOOL_NAME,
  NEXT_TOOL_WIRE,
  RUNNER_SUBAGENT_TYPE,
  buildWakeMessage,
  errorMessage,
  formatAgentRowBody,
  humanizeStepLabel,
  isActiveStatus,
  redact,
  type PuppetState,
  type RelayRuntime,
  type TerminalWakeEventType,
  type TrackedJob,
} from './types'
import { linkPuppet, notifyPuppetJobUpdate } from './puppet-ops'
import {
  cancelTrackedJob,
  deliverTerminalFallback,
  logWakeToRelayd,
  statusForWakeEvent,
  terminalEventTypeForStatus,
} from './runtime'

const NEXT_POLL_MS = 5000
const PROMPT_JOB_RE = /Relay worker id=(\S+?)\./

function isMissingHandbackError(errText: string | null | undefined): boolean {
  return Boolean(errText && /no such tool|unknown tool|tool.*not (available|found)|not offered/i.test(errText))
}

function findPuppetForHandback(rt: RelayRuntime, e: Record<string, unknown>): PuppetState | undefined {
  const agentId = typeof e.agentId === 'string' && e.agentId ? e.agentId : undefined
  if (agentId) {
    const byAgent = rt.puppetsByAgent.get(agentId)
    if (byAgent) return byAgent
  }
  const toolUseId =
    (typeof e.tool_use_id === 'string' && e.tool_use_id) ||
    (typeof e.toolUseId === 'string' && e.toolUseId) ||
    undefined
  if (toolUseId) {
    for (const p of rt.puppetsByAgent.values()) {
      if (p.handbackToolUseId === toolUseId) return p
    }
  }
  return undefined
}

function extractHandbackFailure(res: unknown): string | null {
  if (!res || typeof res !== 'object') return null
  const obj = res as Record<string, unknown>
  if ('deny' in obj && obj.deny !== undefined && obj.deny !== false) {
    return typeof obj.deny === 'string' && obj.deny.trim()
      ? obj.deny.trim()
      : 'SubagentHandback denied'
  }
  if (obj.isError === true || obj.is_error === true) {
    return (
      (typeof obj.error === 'string' && obj.error.trim()) ||
      (typeof obj.text === 'string' && obj.text.trim()) ||
      (typeof obj.result === 'string' && obj.result.trim()) ||
      'SubagentHandback returned isError'
    )
  }
  return null
}

function sanitizeHandbackError(
  rawErr: string | null | undefined,
  job: TrackedJob | undefined,
  secrets: Iterable<string>,
): string {
  const base = rawErr && rawErr.trim() ? rawErr : 'SubagentHandback failed'
  const rawOut = job?.outputText ?? ''
  const trimOut = rawOut.trim()
  if (
    (rawOut.length >= 16 && base.includes(rawOut)) ||
    (trimOut.length >= 16 && base.includes(trimOut))
  ) {
    return 'SubagentHandback failed'
  }
  return redact(base, secrets)
}

function extractToolResultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(item =>
        item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string'
          ? (item as { text: string }).text
          : '',
      )
      .filter(Boolean)
      .join(' ')
  }
  return ''
}

async function inspectHandbackToolResultError(
  $: EngineInterface,
  agentId: string,
  toolUseId: string | null,
): Promise<string | null> {
  try {
    const msgs = await $.session.messages({ agentId, as: 'api', last: 4 } as never)
    if (!Array.isArray(msgs)) return null
    for (let i = msgs.length - 1; i >= 0; i--) {
      const msg = msgs[i]
      if (!msg || typeof msg !== 'object') continue
      const content = (msg as { content?: unknown }).content
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (!block || typeof block !== 'object') continue
        const b = block as Record<string, unknown>
        if (b.type !== 'tool_result') continue
        const isErr = b.is_error === true || b.isError === true
        if (!isErr) continue
        const blockText = extractToolResultText(b.content)
        const matchesId = Boolean(toolUseId && b.tool_use_id === toolUseId)
        const matchesName = blockText.includes(HANDBACK_TOOL_NAME)
        if (matchesId || matchesName) {
          return blockText || 'SubagentHandback tool_result error'
        }
      }
    }
  } catch { /* best-effort only */ }
  return null
}

function scheduleDeferredTerminalFallback(
  rt: RelayRuntime,
  $: EngineInterface,
  job: TrackedJob,
  evType: TerminalWakeEventType,
  myEpoch: number,
  myTurnCount: number,
): void {
  // Claude Code rejects $.prompt.submit called synchronously inside tool.call / turn.step hooks.
  // Deferring past the hook frame lets prompt.submit run cleanly, while turn.complete stays as
  // a synchronous safety net and deliverWakeup deduplicates via wakeKey + inFlightWakeKey.
  void (async () => {
    await $.clock.sleep(0).catch(() => undefined)
    if (
      rt.epoch !== myEpoch ||
      rt.trackedJobs.get(job.jobId) !== job ||
      job.turnCount !== myTurnCount ||
      isActiveStatus(job.status)
    ) {
      return
    }
    await deliverTerminalFallback(rt, $, job, evType)
  })()
}

function buildTerminalHandback(rt: RelayRuntime, job: TrackedJob): string {
  const evType = job.status === 'done'
    ? 'job.done'
    : job.status === 'failed'
      ? 'job.failed'
      : 'job.cancelled'
  const ev: Record<string, unknown> = {
    output_text: job.outputText,
    error: job.error,
  }
  return buildWakeMessage(evType, ev, job, rt.options.knownSecrets)
}

export function registerPuppetHooks(on: On, rt: RelayRuntime): void {
  // Hide the internal runner mirror from the model's Agent picker.
  on('agent.offer', { agent: 'relay:runner' }, () => ({ isOffered: false }))

  // Observe whether SubagentHandback is actually offered to a puppet agent.
  on('tool.offer', { tool: 'SubagentHandback' }, async (_$, e, next) => {
    const res = await next(e)
    const agentId = typeof (e as { agentId?: unknown }).agentId === 'string'
      ? (e as { agentId: string }).agentId
      : ''
    const p = agentId ? rt.puppetsByAgent.get(agentId) : undefined
    if (p && res && typeof res === 'object' && (res as { isOffered?: unknown }).isOffered === false) {
      p.handbackOutcome = 'failed'
      p.handbackError = 'SubagentHandback not offered'
      rt.handbackUnavailable = true
      rt.puppetsEnabled = false
    }
    return res
  })

  // Confirm SubagentHandback execution; commit lastWakeKey ONLY on success and fall back on failure/throw.
  on('tool.call', { tool: /^SubagentHandback$/ }, async ($, e, next) => {
    const p = findPuppetForHandback(rt, e as unknown as Record<string, unknown>)
    if (!p) return next(e)

    const myEpoch = rt.epoch
    const job = rt.trackedJobs.get(p.jobId)
    const myTurnCount = job ? job.turnCount : 0
    const evType = p.pendingEvType ?? (job ? terminalEventTypeForStatus(job.status) : null)
    const wakeKey = p.pendingWakeKey ?? (job && evType ? `${evType}:${myTurnCount}` : null)
    const wakeStatus = statusForWakeEvent(evType, job?.status ?? 'done')

    if (job && wakeKey && job.lastWakeKey === wakeKey) {
      p.handbackOutcome = 'ok'
      return next(e)
    }

    if (job && wakeKey) {
      job.inFlightWakeKey = wakeKey
    }
    let res: unknown
    let callErr: unknown = null
    let threw = false
    try {
      res = await next(e)
    } catch (err) {
      threw = true
      callErr = err
    } finally {
      if (job && wakeKey && job.inFlightWakeKey === wakeKey) {
        job.inFlightWakeKey = null
      }
    }

    const failureText = threw
      ? errorMessage(callErr)
      : extractHandbackFailure(res)

    if (!threw && failureText === null) {
      p.handbackOutcome = 'ok'
      p.handbackError = null
      if (
        job &&
        wakeKey &&
        rt.epoch === myEpoch &&
        rt.trackedJobs.get(job.jobId) === job &&
        job.turnCount === myTurnCount
      ) {
        job.lastWakeKey = wakeKey
      }
      await logWakeToRelayd(rt, $, {
        jobId: p.jobId,
        status: wakeStatus,
        path: 'puppet_handback',
        outcome: 'ok',
      })
      return res as never
    }

    const cleanErr = sanitizeHandbackError(failureText, job, rt.options.knownSecrets)
    p.handbackOutcome = 'failed'
    p.handbackError = cleanErr
    if (isMissingHandbackError(cleanErr)) {
      rt.handbackUnavailable = true
      rt.puppetsEnabled = false
    }
    await logWakeToRelayd(rt, $, {
      jobId: p.jobId,
      status: wakeStatus,
      path: 'puppet_handback',
      outcome: threw ? 'error' : 'failed',
      error: cleanErr,
    })
    if (job && evType) {
      scheduleDeferredTerminalFallback(rt, $, job, evType, myEpoch, myTurnCount)
    }
    if (threw) throw callErr
    return res as never
  })

  // Answer mcp__relay__Next directly in tool.call (runs BEFORE permission checks -> 0 prompts, 0 --allowedTools).
  on('tool.call', { tool: 'mcp__relay__Next' }, async ($, e) => {
    const raw = e as unknown as { id?: unknown; after?: unknown }
    const jobId = typeof raw.id === 'string' ? raw.id : ''
    const after = typeof raw.after === 'number' && Number.isFinite(raw.after) && raw.after >= 0
      ? Math.floor(raw.after)
      : 0
    const job = jobId ? rt.trackedJobs.get(jobId) : undefined
    if (!job) {
      const msg = 'worker gone\ncount=0 done'
      return { result: msg, text: msg }
    }

    const agentId = rt.puppetsByJob.get(jobId)
    const puppet = agentId ? rt.puppetsByAgent.get(agentId) : undefined
    const totalNow = job.stepLogBase + job.stepLog.length

    if (!puppet?.aborted && isActiveStatus(job.status) && totalNow <= after) {
      await new Promise<void>(resolve => {
        let settled = false
        const ac = new AbortController()
        let set = rt.puppetWaiters.get(jobId)
        if (!set) {
          set = new Set()
          rt.puppetWaiters.set(jobId, set)
        }
        const finish = () => {
          if (settled) return
          settled = true
          set?.delete(finish)
          if (set && set.size === 0) rt.puppetWaiters.delete(jobId)
          try {
            ac.abort()
          } catch { /* ignore */ }
          resolve()
        }
        set.add(finish)
        void $.clock.sleep(NEXT_POLL_MS, { signal: ac.signal } as never).catch(() => undefined).then(finish)
      })
    }

    const totalAfter = job.stepLogBase + job.stepLog.length
    const sliceFrom = Math.max(0, after - job.stepLogBase)
    const fresh = job.stepLog.slice(sliceFrom)
    if (puppet) {
      puppet.seen = Math.max(puppet.seen, totalAfter)
    }
    const isDone = Boolean(puppet?.aborted) || (!isActiveStatus(job.status) && totalAfter <= Math.max(after, totalAfter))
    const lines = fresh.length > 0
      ? fresh.join('\n')
      : `[${job.status}] ${humanizeStepLabel(job.activeStepLabel, job.activeTool, job.activeStep, job.status)}`
    const body = redact(`${lines}\ncount=${totalAfter} ${isDone ? 'done' : job.status}`, rt.options.knownSecrets)
    return { result: body, text: body }
  })

  // Correlate agentId <-> jobId on turn.start (step 0 can run before $.agent.spawn resolves).
  on('turn.start', async (_$, e, next) => {
    const agentId = typeof e.agentId === 'string' && e.agentId ? e.agentId : undefined
    const text = typeof e.text === 'string' ? e.text : ''
    if (agentId && text) {
      const m = PROMPT_JOB_RE.exec(text)
      if (m?.[1] && !rt.puppetsByAgent.has(agentId)) {
        linkPuppet(rt, agentId, m[1])
      }
    }
    return next(e)
  })

  // Drive the puppet's turn steps locally with 0 Anthropic tokens.
  on('turn.step', async function* ($, e, next) {
    const agentId = typeof e.agentId === 'string' ? e.agentId : ''
    const p = agentId ? rt.puppetsByAgent.get(agentId) : undefined
    if (!p) return yield* next(e)

    const myEpoch = rt.epoch
    const job = rt.trackedJobs.get(p.jobId)
    const myTurnCount = job ? job.turnCount : 0
    const totalSteps = job ? job.stepLogBase + job.stepLog.length : 0
    if (job && !p.aborted && (isActiveStatus(job.status) || p.seen < totalSteps)) {
      const after = p.seen
      p.seen = Math.max(p.seen, totalSteps)
      const tid = `toolu_rly_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
      const input = { id: p.jobId, after }
      yield { kind: 'tool', index: 0, id: tid, name: NEXT_TOOL_WIRE } as never
      yield { kind: 'input', index: 0, json: JSON.stringify(input) } as never
      yield { kind: 'stop', stopReason: 'tool_use', usage: null } as never
      return {
        turnId: e.turnId,
        index: e.index,
        answer: '',
        toolUses: [{ name: NEXT_TOOL_WIRE, input }],
        stopReason: 'tool_use',
        usage: null,
      }
    }

    if (p.aborted) {
      const text = 'Worker cancelled.'
      yield { kind: 'text', index: 0, text } as never
      yield { kind: 'stop', stopReason: 'end_turn', usage: null } as never
      return {
        turnId: e.turnId,
        index: e.index,
        answer: text,
        toolUses: [],
        stopReason: 'end_turn',
        usage: null,
      }
    }

    const answer = job ? buildTerminalHandback(rt, job) : '[relay] Worker finished.'
    const evType = job ? terminalEventTypeForStatus(job.status) : null
    const wakeKey = job && evType ? `${evType}:${myTurnCount}` : null
    const wakeStatus = statusForWakeEvent(evType, job?.status ?? 'done')
    const alreadyDelivered = Boolean(job && wakeKey && (job.lastWakeKey === wakeKey || job.inFlightWakeKey === wakeKey))
    if (!p.handed && !alreadyDelivered) {
      if (rt.handbackUnavailable || p.handbackOutcome === 'failed') {
        p.handed = true
        p.handbackOutcome = 'failed'
        p.handbackError = p.handbackError ?? 'SubagentHandback unavailable'
        if (job && evType) {
          await logWakeToRelayd(rt, $, {
            jobId: p.jobId,
            status: wakeStatus,
            path: 'puppet_handback',
            outcome: 'failed',
            error: p.handbackError,
          })
          scheduleDeferredTerminalFallback(rt, $, job, evType, myEpoch, myTurnCount)
        }
      } else {
        p.handed = true
        p.pendingWakeKey = wakeKey
        p.pendingEvType = evType
        const hid = `toolu_rlyh_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
        p.handbackToolUseId = hid
        p.handbackOutcome = null
        p.handbackError = null
        const input = { message: answer }
        yield { kind: 'tool', index: 0, id: hid, name: HANDBACK_TOOL_NAME } as never
        yield { kind: 'input', index: 0, json: JSON.stringify(input) } as never
        yield { kind: 'stop', stopReason: 'tool_use', usage: null } as never
        return {
          turnId: e.turnId,
          index: e.index,
          answer: '',
          toolUses: [{ name: HANDBACK_TOOL_NAME, input }],
          stopReason: 'tool_use',
          usage: null,
        }
      }
    } else if (p.handed && p.handbackOutcome === null && job && evType && !alreadyDelivered) {
      const msgErr = await inspectHandbackToolResultError($, agentId, p.handbackToolUseId)
      if (msgErr !== null) {
        const cleanErr = sanitizeHandbackError(msgErr, job, rt.options.knownSecrets)
        p.handbackOutcome = 'failed'
        p.handbackError = cleanErr
        if (isMissingHandbackError(cleanErr)) {
          rt.handbackUnavailable = true
          rt.puppetsEnabled = false
        }
        await logWakeToRelayd(rt, $, {
          jobId: p.jobId,
          status: wakeStatus,
          path: 'puppet_handback',
          outcome: 'failed',
          error: cleanErr,
        })
        scheduleDeferredTerminalFallback(rt, $, job, evType, myEpoch, myTurnCount)
      }
    }

    yield { kind: 'text', index: 0, text: answer } as never
    yield { kind: 'stop', stopReason: 'end_turn', usage: null } as never
    return {
      turnId: e.turnId,
      index: e.index,
      answer,
      toolUses: [],
      stopReason: 'end_turn',
      usage: null,
    }
  })

  // Customize native /tasks & beneath-prompt AgentRow for relay puppets.
  on('ui.render', { component: 'AgentRow' }, async (_$, e, next) => {
    const props = (e.props ?? {}) as Record<string, unknown>
    const id = typeof props.id === 'string' ? props.id : ''
    const p = id ? rt.puppetsByAgent.get(id) : undefined
    const job = p ? rt.trackedJobs.get(p.jobId) : undefined
    if (!job) return next(e)
    const body = formatAgentRowBody(job, rt.options.knownSecrets, Date.now())
    return next({ ...e, props: { ...props, body } } as never)
  })

  // Native x / Ctrl+X Ctrl+K abort in /tasks cancels the underlying relayd job;
  // non-user mid-job exit keeps the job alive, and unconfirmed terminal handback falls back to prompt.submit.
  on('turn.complete', async ($, e, next) => {
    const agentId = typeof e.agentId === 'string' ? e.agentId : ''
    const myEpoch = rt.epoch
    const prePuppet = agentId ? rt.puppetsByAgent.get(agentId) : undefined
    const preJob = prePuppet ? rt.trackedJobs.get(prePuppet.jobId) : undefined
    const preTurnCount = preJob ? preJob.turnCount : null
    const r = await next(e)
    const p = agentId ? rt.puppetsByAgent.get(agentId) : undefined
    if (!p) return r

    const wasLocallyAborted = p.aborted
    p.completed = true
    const reason = (e as { reason?: unknown }).reason
    const isUserAbort = reason === 'aborted' || (e as { isAborted?: unknown }).isAborted === true
    const job = rt.trackedJobs.get(p.jobId)
    const myTurnCount = preTurnCount ?? (job ? job.turnCount : 0)
    const ownsJob = Boolean(job && job.puppetAgentId === agentId)

    if (job && ownsJob && isActiveStatus(job.status)) {
      if (isUserAbort && !wasLocallyAborted) {
        p.aborted = true
        // Unblock any waiting mcp__relay__Next call immediately before awaiting relayctl cancel.
        notifyPuppetJobUpdate(rt, $, p.jobId)
        await cancelTrackedJob(rt, $, job.jobId, 'native_tasks_abort')
      } else {
        p.aborted = true
        notifyPuppetJobUpdate(rt, $, p.jobId)
        if (!wasLocallyAborted) {
          await logWakeToRelayd(rt, $, {
            jobId: p.jobId,
            status: job.status,
            path: 'puppet_lifecycle',
            outcome: 'failed',
            error: `puppet exited mid-job (reason=${String(reason ?? 'unknown')})`,
          })
        }
      }
    } else {
      notifyPuppetJobUpdate(rt, $, p.jobId)
      if (
        job &&
        ownsJob &&
        !wasLocallyAborted &&
        !isActiveStatus(job.status) &&
        rt.epoch === myEpoch &&
        job.turnCount === myTurnCount
      ) {
        const evType = terminalEventTypeForStatus(job.status)
        const wakeKey = evType ? `${evType}:${myTurnCount}` : null
        const wakeStatus = statusForWakeEvent(evType, job.status)
        if (evType && wakeKey && job.lastWakeKey !== wakeKey && job.inFlightWakeKey !== wakeKey && p.handbackOutcome !== 'ok') {
          if (p.handbackOutcome === null) {
            if (p.handed) {
              p.handbackOutcome = 'failed'
              p.handbackError = 'SubagentHandback unavailable (tool not invoked)'
              rt.handbackUnavailable = true
              rt.puppetsEnabled = false
            } else {
              p.handbackOutcome = 'failed'
              p.handbackError = `puppet ended before handback (reason=${String(reason ?? 'unknown')})`
            }
            await logWakeToRelayd(rt, $, {
              jobId: p.jobId,
              status: wakeStatus,
              path: 'puppet_handback',
              outcome: 'failed',
              error: p.handbackError,
            })
          }
          if (
            rt.epoch === myEpoch &&
            rt.trackedJobs.get(job.jobId) === job &&
            job.turnCount === myTurnCount &&
            !isActiveStatus(job.status)
          ) {
            await deliverTerminalFallback(rt, $, job, evType)
          }
        }
      }
    }
    return r
  })
}
