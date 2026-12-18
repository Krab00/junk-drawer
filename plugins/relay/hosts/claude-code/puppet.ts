import type { On } from 'claude-code'
import {
  NEXT_TOOL_WIRE,
  RUNNER_SUBAGENT_TYPE,
  buildWakeMessage,
  formatAgentRowBody,
  humanizeStepLabel,
  isActiveStatus,
  redact,
  type RelayRuntime,
  type TrackedJob,
} from './types'
import { linkPuppet, notifyPuppetJobUpdate } from './puppet-ops'
import { cancelTrackedJob } from './runtime'

const NEXT_POLL_MS = 5000
const PROMPT_JOB_RE = /Relay worker id=(\S+?)\./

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
  on('turn.step', async function* (_$, e, next) {
    const agentId = typeof e.agentId === 'string' ? e.agentId : ''
    const p = agentId ? rt.puppetsByAgent.get(agentId) : undefined
    if (!p) return yield* next(e)

    const job = rt.trackedJobs.get(p.jobId)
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
    const evType = job
      ? (job.status === 'done' ? 'job.done' : job.status === 'failed' ? 'job.failed' : 'job.cancelled')
      : null
    const wakeKey = job && evType ? `${evType}:${job.turnCount}` : null
    const alreadyDelivered = Boolean(job && wakeKey && (job.lastWakeKey === wakeKey || job.inFlightWakeKey === wakeKey))
    if (!p.handed && !alreadyDelivered) {
      p.handed = true
      if (job && wakeKey) {
        job.lastWakeKey = wakeKey
      }
      const hid = `toolu_rlyh_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
      const input = { message: answer }
      yield { kind: 'tool', index: 0, id: hid, name: 'SubagentHandback' } as never
      yield { kind: 'input', index: 0, json: JSON.stringify(input) } as never
      yield { kind: 'stop', stopReason: 'tool_use', usage: null } as never
      return {
        turnId: e.turnId,
        index: e.index,
        answer: '',
        toolUses: [{ name: 'SubagentHandback', input }],
        stopReason: 'tool_use',
        usage: null,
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

  // Native x / Ctrl+X Ctrl+K abort in /tasks cancels the underlying relayd job immediately.
  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    const agentId = typeof e.agentId === 'string' ? e.agentId : ''
    const p = agentId ? rt.puppetsByAgent.get(agentId) : undefined
    if (!p) return r
    p.completed = true
    const reason = (e as { reason?: unknown }).reason
    if (reason !== 'answer') {
      p.aborted = true
      // Unblock any waiting mcp__relay__Next call immediately before awaiting relayctl cancel.
      notifyPuppetJobUpdate(rt, $, p.jobId)
      const job = rt.trackedJobs.get(p.jobId)
      const ownsJob = Boolean(job && (!job.puppetAgentId || job.puppetAgentId === agentId))
      if (job && ownsJob && isActiveStatus(job.status)) {
        await cancelTrackedJob(rt, $, job.jobId, 'native_tasks_abort')
      }
    } else {
      notifyPuppetJobUpdate(rt, $, p.jobId)
    }
    return r
  })
}
