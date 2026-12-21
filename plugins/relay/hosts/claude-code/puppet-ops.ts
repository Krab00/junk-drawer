import type { EngineInterface } from 'claude-code'
import {
  HANDBACK_TOOL_NAME,
  NEXT_TOOL_NAME,
  NEXT_TOOL_WIRE,
  RUNNER_AGENT_NAME,
  RUNNER_SUBAGENT_TYPE,
  errorMessage,
  redact,
  safeInvalidateUi,
  safeUiLog,
  shortenModel,
  truncateText,
  type PuppetState,
  type RelayRuntime,
  type TrackedJob,
} from './types'

export function linkPuppet(rt: RelayRuntime, agentId: string, jobId: string): PuppetState | null {
  const job = rt.trackedJobs.get(jobId)
  if (!job) return null
  const existing = rt.puppetsByAgent.get(agentId)
  if (existing) return existing
  const state: PuppetState = {
    jobId,
    seen: 0,
    handed: false,
    aborted: false,
    completed: false,
    pendingWakeKey: null,
    pendingEvType: null,
    handbackToolUseId: null,
    handbackOutcome: null,
    handbackError: null,
  }
  rt.puppetsByAgent.set(agentId, state)
  rt.puppetsByJob.set(jobId, agentId)
  job.puppetAgentId = agentId
  return state
}

export function hasActivePuppet(rt: RelayRuntime, job: TrackedJob): boolean {
  if (job.puppetSpawning) return true
  const agentId = job.puppetAgentId ?? rt.puppetsByJob.get(job.jobId)
  if (!agentId) return false
  const p = rt.puppetsByAgent.get(agentId)
  return Boolean(p && !p.aborted && !p.completed && p.handbackOutcome !== 'failed')
}

export function notifyPuppetJobUpdate(rt: RelayRuntime, $: EngineInterface, jobId: string): void {
  const waiters = rt.puppetWaiters.get(jobId)
  if (waiters && waiters.size > 0) {
    rt.puppetWaiters.delete(jobId)
    for (const wake of waiters) {
      try {
        wake()
      } catch { /* ignore waiter callback error */ }
    }
  }
  safeInvalidateUi($)
}

export function cleanupPuppets(rt: RelayRuntime): void {
  for (const [, waiters] of rt.puppetWaiters) {
    for (const wake of waiters) {
      try {
        wake()
      } catch { /* ignore */ }
    }
  }
  rt.puppetWaiters.clear()
  for (const p of rt.puppetsByAgent.values()) {
    p.aborted = true
  }
  rt.puppetsByAgent.clear()
  rt.puppetsByJob.clear()
}

export async function initPuppets(rt: RelayRuntime, $: EngineInterface): Promise<void> {
  rt.handbackUnavailable = false
  try {
    const listed = await $.tool.list()
    if (Array.isArray(listed)) {
      const hasHandback = listed.some(
        t => Boolean(t && typeof t === 'object' && (t as { name?: unknown }).name === HANDBACK_TOOL_NAME),
      )
      if (!hasHandback) {
        rt.puppetsEnabled = false
        rt.handbackUnavailable = true
        safeUiLog($, 'relay puppet disabled for session: SubagentHandback tool not available')
        return
      }
    }
  } catch {
    // tool.list not exposed or denied: proceed and let dynamic runtime detection guard handback
  }
  try {
    await $.agent.register({
      name: 'runner',
      description: 'Internal relay worker mirror. Never select directly.',
      prompt: 'Relay worker.',
      tools: ['mcp__relay__Next', HANDBACK_TOOL_NAME],
      model: 'haiku',
      background: true,
      omitClaudeMd: true,
      permissionMode: 'bypassPermissions',
    } as never)
    await $.tool.register({
      name: 'Next',
      description: 'Internal relay step mirror',
      isDeferred: true,
      isConcurrencySafe: true,
      isReadOnly: true,
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          after: { type: 'number' },
        },
      },
    })
    rt.puppetsEnabled = true
  } catch (err) {
    rt.puppetsEnabled = false
    safeUiLog($, `relay puppet init fallback: ${redact(errorMessage(err), rt.options.knownSecrets)}`)
  }
}

export async function spawnPuppetForJob(
  rt: RelayRuntime,
  $: EngineInterface,
  job: TrackedJob,
  onSpawnFallback?: () => void,
): Promise<string | undefined> {
  if (!rt.puppetsEnabled || rt.handbackUnavailable || job.callerAgentId) return undefined
  const label = truncateText(redact(job.label || job.jobId, rt.options.knownSecrets), 40)
  const modelBadge = shortenModel(redact(job.model || '', rt.options.knownSecrets), 18)
  job.puppetSpawning = true
  try {
    const spawned = await $.agent.spawn({
      prompt: `Relay worker id=${job.jobId}.`,
      description: `${label} (${modelBadge})`,
      subagentType: RUNNER_SUBAGENT_TYPE,
    } as never) as { agentId?: unknown } | undefined
    const agentId = typeof spawned?.agentId === 'string' && spawned.agentId ? spawned.agentId : undefined
    if (agentId) {
      linkPuppet(rt, agentId, job.jobId)
      safeInvalidateUi($)
      return agentId
    }
    onSpawnFallback?.()
    return undefined
  } catch (err) {
    safeUiLog($, `relay puppet spawn fallback (${job.jobId}): ${redact(errorMessage(err), rt.options.knownSecrets)}`)
    onSpawnFallback?.()
    return undefined
  } finally {
    job.puppetSpawning = false
  }
}

export async function abortPuppetForJob(
  rt: RelayRuntime,
  $: EngineInterface,
  jobId: string,
): Promise<void> {
  const job = rt.trackedJobs.get(jobId)
  const agentId = job?.puppetAgentId ?? rt.puppetsByJob.get(jobId)
  if (!agentId) return
  const p = rt.puppetsByAgent.get(agentId)
  if (p) {
    p.aborted = true
  }
  notifyPuppetJobUpdate(rt, $, jobId)
  try {
    await $.tool.call({ tool: 'TaskStop', task_id: agentId } as never)
  } catch { /* TaskStop may be absent in headless/test hosts */ }
}
