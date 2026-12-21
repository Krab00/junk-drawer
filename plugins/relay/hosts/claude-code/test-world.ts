import type { ChildPiece, On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { mock } from 'claude-code/testing'

export const BASE = 'https://api.example.invalid/v1'
export const KEY = 'secret-relay-key-123'
export const MODEL = 'gpt-5.6-sol'
export const SESSION_CWD = '/work/repo'
export const SESSION_ID = 'sess-relay-1'
export const PLUGIN_ROOT = String((import.meta as unknown as { dir: string }).dir).replace(/\/hosts\/claude-code\/?$/, '')
export const RELAYCTL = `${PLUGIN_ROOT}/skills/relay/bin/relayctl`

export const OPTS = {
  options: {
    base_url: BASE,
    api_key: KEY,
    model: MODEL,
    max_concurrent: 8,
    wire_mode: 'chat_bridge',
  },
}

export interface ProcessRunRecord {
  argv: string[]
  cwd?: string
  env?: Record<string, string>
  timeoutMs?: number
}

export interface ProcessOpenRecord {
  argv: string[]
  cwd?: string
  env?: Record<string, string>
  pid: number
  closed: boolean
}

export interface PromptSubmitRecord {
  text: string
  wait: boolean
  origin: unknown
}

export interface SessionSendRecord {
  to: string
  text: string
  origin: unknown
}

export interface ExecAnswer {
  exitCode: number
  stdout: string
  stderr: string
  isStdoutTruncated?: boolean
  isStderrTruncated?: boolean
}

interface StreamQueue {
  token: string
  items: ChildPiece[]
  waiters: Array<(piece: ChildPiece) => void>
  ended: boolean
}

export interface World {
  registered: Record<string, unknown>[]
  registeredCommands: Record<string, unknown>[]
  registeredAgents: Record<string, unknown>[]
  spawnedAgents: Record<string, unknown>[]
  taskStops: string[]
  openedPanes: Array<{ id: string; title?: string; focus?: boolean }>
  onUiOpen?: (id: string) => void
  closedPanes: string[]
  openPaneIds: string[]
  focusedKeys: Array<{ requestId?: string; key?: string }>
  invalidations: number
  runs: ProcessRunRecord[]
  opens: ProcessOpenRecord[]
  closedTokens: string[]
  statuses: Array<string | undefined>
  logs: Array<{ text: string; to?: string }>
  promptSubmits: PromptSubmitRecord[]
  sessionSends: SessionSendRecord[]
  existingFiles: Set<string>
  clock?: ReturnType<typeof mock.clock>
  exec: (argv: string[], init?: { cwd?: string; env?: Record<string, string> }) => ExecAnswer | Error | Promise<ExecAnswer | Error>
  openStreamError?: Error
  commandRegisterError?: Error
  agentRegisterError?: Error
  agentSpawnHook?: (e: Record<string, unknown>) => Promise<{ agentId: string; model?: string }> | { agentId: string; model?: string }
  handbackCallHook?: (e: Record<string, unknown>) => unknown | Promise<unknown>
  sessionSendResult?: (to: string, text: string) => { isDelivered: true } | { isDelivered: false; reason: string } | Error
  promptSubmitResult?: (text: string) => { text: string } | { drop: string } | Error
  pushRaw: (text: string, tokenIdx?: number) => void
  pushPieceStderr: (text: string, tokenIdx?: number) => void
  pushBase64: (b64: string, tokenIdx?: number) => void
  pushEvent: (ev: Record<string, unknown>, tokenIdx?: number) => void
  endStream: (code?: number | null, signal?: string | null, tokenIdx?: number) => void
}

export function world(
  on: On,
  opts: {
    env?: Record<string, string>
    cwd?: string
    sessionId?: string
    existingFiles?: string[]
    puppets?: boolean
    handbackAvailable?: boolean | 'unknown'
    useMockClock?: boolean
    initialNow?: number
  } = {},
): World {
  const streams: StreamQueue[] = []
  const streamByToken = new Map<string, StreamQueue>()
  let nextPid = 41000
  let openSeq = 0
  let spawnSeq = 0
  const puppetsEnabled = opts.puppets === true
  const handbackAvailable = opts.handbackAvailable !== undefined
    ? opts.handbackAvailable
    : puppetsEnabled

  const getStream = (tokenIdx?: number): StreamQueue => {
    const idx = tokenIdx ?? streams.length - 1
    const s = streams[idx]
    if (!s) throw new Error(`No open stream at index ${idx}`)
    return s
  }

  const pushPiece = (piece: ChildPiece, tokenIdx?: number) => {
    const s = getStream(tokenIdx)
    const waiter = s.waiters.shift()
    if (waiter) {
      waiter(piece)
      return
    }
    s.items.push(piece)
  }

  const clock = opts.useMockClock ? mock.clock(on, { now: opts.initialNow ?? 1_700_000_000_000 }) : undefined
  if (!opts.useMockClock) {
    on('clock.every', () => ({ value: undefined }))
    on('clock.now', () => ({ value: Date.now() }))
  }

  const w: World = {
    registered: [],
    registeredCommands: [],
    registeredAgents: [],
    spawnedAgents: [],
    taskStops: [],
    openedPanes: [],
    closedPanes: [],
    openPaneIds: [],
    focusedKeys: [],
    invalidations: 0,
    runs: [],
    opens: [],
    closedTokens: [],
    statuses: [],
    logs: [],
    promptSubmits: [],
    sessionSends: [],
    existingFiles: new Set(opts.existingFiles ?? [RELAYCTL]),
    clock,
    exec: (argv) => (argv[1] === 'log'
      ? { exitCode: 0, stdout: '{"ok":true}', stderr: '' }
      : { exitCode: 0, stdout: '{}', stderr: '' }),
    pushRaw: (text, tokenIdx) => pushPiece({ stream: 'stdout', text }, tokenIdx),
    pushPieceStderr: (text, tokenIdx) => pushPiece({ stream: 'stderr', text }, tokenIdx),
    pushBase64: (base64, tokenIdx) => pushPiece({ stream: 'stdout', base64 }, tokenIdx),
    pushEvent: (ev, tokenIdx) => pushPiece({ stream: 'stdout', text: `${JSON.stringify(ev)}\n` }, tokenIdx),
    endStream: (code = 0, signal = null, tokenIdx) => {
      const s = getStream(tokenIdx)
      s.ended = true
      pushPiece({ exit: { code, signal: signal as never } }, tokenIdx)
    },
  }

  mock.env(on, opts.env ?? {})

  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  on('session.cwd', () => ({ value: opts.cwd ?? SESSION_CWD }))
  on('session.id', () => ({ value: opts.sessionId ?? SESSION_ID }))
  on('config.set', (_$, e) => ({ value: e.value }))

  on('tool.register', (_$, e) => {
    w.registered.push(e as unknown as Record<string, unknown>)
    return { value: { tool: `mcp__relay__${e.name}` } }
  })

  on('tool.list', () => {
    if (handbackAvailable === 'unknown') {
      return { deny: 'tool.list unsupported' } as never
    }
    if (handbackAvailable === true) {
      return {
        value: [
          { name: 'SubagentHandback', description: 'Subagent handback', mcp: false },
          { name: 'Read', description: 'Read file', mcp: false },
        ],
      } as never
    }
    return {
      value: [
        { name: 'Read', description: 'Read file', mcp: false },
      ],
    } as never
  })

  on('command.register', (_$, e) => {
    if (w.commandRegisterError) return { deny: w.commandRegisterError.message } as never
    w.registeredCommands.push(e as unknown as Record<string, unknown>)
    return { value: { command: e.name } }
  })

  on('agent.register', (_$, e) => {
    if (!puppetsEnabled || w.agentRegisterError) {
      return { deny: w.agentRegisterError?.message ?? 'agent.register unsupported in fallback test' } as never
    }
    w.registeredAgents.push(e as unknown as Record<string, unknown>)
    return { value: { agent: `relay:${e.name}` } }
  })

  on('agent.spawn', async (_$, e) => {
    const rec = e as unknown as Record<string, unknown>
    w.spawnedAgents.push(rec)
    if (w.agentSpawnHook) {
      const res = await w.agentSpawnHook(rec)
      return { model: res.model ?? 'haiku', agentId: res.agentId, agent_id: res.agentId, result: { agentId: res.agentId, model: res.model ?? 'haiku' } } as never
    }
    spawnSeq += 1
    const id = `puppet-${spawnSeq}`
    return { model: 'haiku', agentId: id, agent_id: id, result: { agentId: id, model: 'haiku' } } as never
  })

  on('agent.offer', () => ({ isOffered: true }))

  on('tool.call', async (_$, e) => {
    if (e.tool === 'SubagentHandback' && w.handbackCallHook) {
      return (await w.handbackCallHook(e as unknown as Record<string, unknown>)) as never
    }
    if (e.tool === 'TaskStop') {
      const tid = String((e as unknown as { task_id?: unknown }).task_id ?? '')
      if (tid) w.taskStops.push(tid)
      return { result: 'stopped', text: 'stopped' }
    }
    return { result: 'ok', text: 'ok' }
  })

  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }) as never)
  on('turn.step', async function* (_$, e) {
    yield { kind: 'text', index: 0, text: 'engine-default' } as never
    yield { kind: 'stop', stopReason: 'end_turn', usage: null } as never
    return { turnId: e.turnId, index: e.index, answer: 'engine-default', toolUses: [], stopReason: 'end_turn', usage: null }
  })

  on('fs.exists', (_$, e) => ({ value: w.existingFiles.has(e.path) }))

  on('ui.status', (_$, e) => {
    w.statuses.push(e.text)
    return { value: undefined }
  })

  on('ui.log', (_$, e) => {
    w.logs.push({ text: e.text, to: e.to })
    return { value: undefined }
  })

  on('ui.open', (_$, e) => {
    w.onUiOpen?.(e.id)
    w.openedPanes.push({ id: e.id, title: e.title, focus: e.focus })
    if (!w.openPaneIds.includes(e.id)) w.openPaneIds.push(e.id)
    return { value: { isPlaced: true as const } }
  })

  on('ui.close', (_$, e) => {
    w.closedPanes.push(e.id)
    w.openPaneIds = w.openPaneIds.filter(id => id !== e.id)
    return { value: undefined }
  })

  on('ui.panes', () => ({
    value: w.openPaneIds.map(id => ({ id, title: id, isShown: true, isFocused: true, isPlaced: true })) as never,
  }))

  on('ui.focus', { plugin: '*' }, (_$, e) => {
    const raw = e as unknown as { requestId?: string; key?: string }
    w.focusedKeys.push({ requestId: raw.requestId, key: raw.key })
    return {}
  })

  on('ui.invalidate', (_$, e, next) => {
    w.invalidations += 1
    return next(e)
  })

  on('ui.key', { plugin: '*' }, () => ({}))

  on('ui.render', ($, e) => {
    if (e.component === 'AgentRow') {
      const body = String((e.props as { body?: unknown }).body ?? '')
      const { Text } = $.ui.resolve(e)
      return Text({ children: body } as never)
    }
    return $.ui.resolve(e).Box({ key: 'engine' })
  })

  on('process.run', async (_$, e) => {
    const init = (e as { init?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number } }).init
    w.runs.push({
      argv: [...e.argv],
      ...(init?.cwd ? { cwd: init.cwd } : {}),
      ...(init?.env ? { env: { ...init.env } } : {}),
      ...(init?.timeoutMs !== undefined ? { timeoutMs: init.timeoutMs } : {}),
    })
    const r = await w.exec([...e.argv], { cwd: init?.cwd, env: init?.env })
    if (r instanceof Error) return { deny: r.message }
    return {
      value: {
        isStdoutTruncated: false,
        isStderrTruncated: false,
        ...r,
      },
    }
  })

  on('process.open', (_$, e) => {
    if (w.openStreamError) return { deny: w.openStreamError.message }
    const pid = nextPid++
    openSeq++
    const req = e as unknown as { argv: readonly string[]; cwd?: string; env?: Record<string, string> }
    w.opens.push({
      argv: [...req.argv],
      ...(req.cwd ? { cwd: req.cwd } : {}),
      ...(req.env ? { env: { ...req.env } } : {}),
      pid,
      closed: false,
    })
    const q: StreamQueue = { token: `tok-${openSeq}`, items: [], waiters: [], ended: false }
    streams.push(q)
    return { value: { pid } }
  })

  on('process.read', (_$, e) => {
    const rawToken = String(e.token)
    let q = streamByToken.get(rawToken)
    if (!q) {
      q = streams[streamByToken.size] ?? streams[streams.length - 1]
      if (q) {
        q.token = rawToken
        streamByToken.set(rawToken, q)
      }
    }
    if (!q) return { value: { exit: { code: 0, signal: null } } }
    if (q.items.length > 0) {
      return { value: q.items.shift()! }
    }
    if (q.ended) {
      return { value: { exit: { code: 0, signal: null } } }
    }
    return new Promise<{ value: ChildPiece }>((resolve) => {
      q!.waiters.push(piece => resolve({ value: piece }))
    })
  })

  on('process.close', (_$, e) => {
    const rawToken = String(e.token)
    w.closedTokens.push(rawToken)
    const idx = streams.findIndex(s => s.token === rawToken)
    const openRec = idx >= 0 ? w.opens[idx] : w.opens.at(-1)
    if (openRec) openRec.closed = true
    const q = streamByToken.get(rawToken) ?? (idx >= 0 ? streams[idx] : streams.at(-1))
    if (q && !q.ended) {
      q.ended = true
      const waiter = q.waiters.shift()
      if (waiter) waiter({ exit: { code: null, signal: 'SIGTERM' as never } })
    }
    return { value: undefined }
  })

  on('prompt.submit', (_$, e) => {
    w.promptSubmits.push({ text: e.text, wait: e.wait, origin: e.origin })
    if (w.promptSubmitResult) {
      const r = w.promptSubmitResult(e.text)
      if (r instanceof Error) return { deny: r.message } as never
      return r as never
    }
    return { text: e.text }
  })

  on('session.send', (_$, e) => {
    w.sessionSends.push({ to: e.to, text: e.text, origin: e.origin })
    if (w.sessionSendResult) {
      const r = w.sessionSendResult(e.to, e.text)
      if (r instanceof Error) return { deny: r.message } as never
      return r as never
    }
    return { isDelivered: true as const }
  })

  return w
}

export const startSession = ($: Engine, cwd = SESSION_CWD) =>
  $.session.start({ cwd, surface: 'terminal', isInteractive: true })

export const endSession = ($: Engine, reason: 'prompt_input_exit' | 'clear' | 'resume' = 'prompt_input_exit') =>
  $.session.end({ sessionId: SESSION_ID, reason } as never)

export const callTool = (
  $: Engine,
  name: 'WorkerStart' | 'WorkerSend' | 'WorkerStatus' | 'WorkerCancel' | 'WorkerDoctor',
  args: Record<string, unknown> = {},
  extra: { agentId?: string; tool_use_id?: string } = {},
) =>
  $.tool.run({
    tool: `mcp__relay__${name}`,
    tool_use_id: extra.tool_use_id ?? `tu-${name}`,
    ...(extra.agentId ? { agentId: extra.agentId } : {}),
    ...args,
  } as never) as Promise<{ result?: string; deny?: string }>

export const flushAsync = async (ticks = 10) => {
  for (let i = 0; i < ticks; i++) await Promise.resolve()
  await new Promise(resolve => setTimeout(resolve, 15))
}
