import { expect, test } from 'claude-code/testing'
import type { Engine, Plugin } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import { registerCtasksPane } from './ctasks-pane.tsx'
import { CTASKS_PANE_ID, type RelayRuntime } from './types'
import {
  KEY,
  OPTS,
  callTool,
  endSession,
  flushAsync,
  startSession,
  world,
} from './test-world'

const composer = {
  origin: { kind: 'composer' as const },
  presentation: { isFullscreen: false, columns: 120 },
}

const runCtasks = ($: Engine, args = '') =>
  $.command.run({ command: 'ctasks', args, ...composer }) as Promise<{ text?: string }>

// Sibling plugin that calls $.ui.close to simulate the user closing the pane with ×.
const SHUTTER: Plugin = {
  name: 'shutter',
  register(on) {
    on('command.run', { command: 'shut-ctasks' }, async $ => {
      await $.ui.close({ id: 'relay-ctasks' })
      return {}
    })
  },
}

const paneOf = (bodyColumns = 110) => ({
  component: 'Pane' as const,
  requestId: CTASKS_PANE_ID,
  props: {
    title: 'ctasks',
    isFocused: true,
    bodyColumns,
    placement: 'dock' as const,
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
})

const mountPane = ($: Engine, surface: 'terminal' | 'mobile' = 'terminal', cols = 110) =>
  $.ui.mount({ plugin: 'relay', surface, ...paneOf(cols) })

type Mounted = Awaited<ReturnType<typeof mountPane>>

async function onPane<R>($: Engine, fn: (ui: Mounted) => Promise<R>, surface: 'terminal' | 'mobile' = 'terminal', cols = 110): Promise<R> {
  const ui = await mountPane($, surface, cols)
  try {
    return await fn(ui)
  } finally {
    await ui.unmount()
  }
}

const allText = async (ui: Mounted) =>
  (await ui.findAll({ type: 'Text' })).map(t => t.text).join('\n')

async function drainTurnStep(
  $: Engine,
  input: { agentId: string; turnId: string; index: number },
) {
  const events: Array<Record<string, unknown>> = []
  const gen = $.turn.step({
    agentId: input.agentId,
    turnId: input.turnId,
    index: input.index,
    model: 'haiku',
    messageCount: 1,
  } as never) as AsyncGenerator<Record<string, unknown>, Record<string, unknown>, unknown>
  for (;;) {
    const step = await gen.next()
    if (step.done) {
      return { events, result: step.value }
    }
    events.push(step.value)
  }
}

test('/ctasks registers bare immediate terminal-only command and opens CTASKS_PANE_ID before any await', OPTS, async ($, on) => {
  const w = world(on, { puppets: true })
  const order: string[] = []
  w.onUiOpen = (id) => {
    order.push(`ui.open:${id}`)
  }
  w.exec = async (argv) => {
    if (argv[1] === 'status') {
      order.push('relayctl:status')
      return { exitCode: 0, stdout: JSON.stringify({ jobs: [] }), stderr: '' }
    }
    return { exitCode: 0, stdout: '{}', stderr: '' }
  }

  await startSession($)

  expect(w.registeredCommands).toHaveLength(1)
  expect(w.registeredCommands[0]).toMatchObject({
    name: 'ctasks',
    immediate: true,
    isTerminalOnly: true,
  })
  expect(String(w.registeredCommands[0]!.description)).toContain('Ctrl+X T')

  const res = await runCtasks($)
  await flushAsync()

  expect(res).toEqual({ text: '' })
  expect(w.openedPanes).toEqual([{ id: CTASKS_PANE_ID, title: 'ctasks', focus: true }])
  // ui.open MUST be called BEFORE reconcileActiveJobs runs relayctl status!
  expect(order[0]).toBe(`ui.open:${CTASKS_PANE_ID}`)
  expect(order).toContain('relayctl:status')

  await endSession($)
})

test('headless session: session.start succeeds even when command.register and agent.register reject', OPTS, async ($, on) => {
  const w = world(on, { puppets: false })
  w.commandRegisterError = new Error('headless -p mode: no commands')
  w.agentRegisterError = new Error('headless -p mode: no agents')

  await startSession($)
  expect(w.registered.map(r => r.name)).toEqual([
    'WorkerStart',
    'WorkerSend',
    'WorkerStatus',
    'WorkerCancel',
    'WorkerDoctor',
  ])
  await endSession($)
})

test('Ctrl+X T (ui.key Prompt) registers exact matcher and toggles /ctasks pane open/closed synchronously under 50ms without blocking on reconcile', async () => {
  const registeredHooks: Array<{ event: string; filter?: Record<string, unknown>; fn: (...args: unknown[]) => unknown }> = []
  const fakeOn = ((event: string, filterOrFn: unknown, maybeFn?: unknown) => {
    if (typeof filterOrFn === 'function') {
      registeredHooks.push({ event, fn: filterOrFn as (...args: unknown[]) => unknown })
    } else {
      registeredHooks.push({
        event,
        filter: filterOrFn as Record<string, unknown>,
        fn: maybeFn as (...args: unknown[]) => unknown,
      })
    }
    return { catch: () => undefined }
  }) as unknown as Parameters<typeof registerCtasksPane>[0]

  const rt: RelayRuntime = {
    options: {
      baseUrlRaw: undefined,
      baseUrlCustomized: false,
      apiKey: '',
      modelRaw: undefined,
      reasoningEffortRaw: undefined,
      reasoningEffortCustomized: false,
      maxConcurrentRaw: undefined,
      maxConcurrentCustomized: false,
      wireModeRaw: undefined,
      wireModeCustomized: false,
      knownSecrets: new Set(),
    },
    trackedJobs: new Map(),
    cancelledLocally: new Set(),
    pendingStarts: 0,
    bufferedEvents: new Map(),
    subscriber: null,
    subSeq: 0,
    epoch: 0,
    lastRenderedStatus: undefined,
    puppetsEnabled: true,
    handbackUnavailable: false,
    puppetsByAgent: new Map(),
    puppetsByJob: new Map(),
    puppetWaiters: new Map(),
    pane: {
      open: false,
      filter: 'all',
      selectedJobId: null,
      expanded: false,
      now: 0,
      timer: null,
    },
  }

  registerCtasksPane(fakeOn, rt)

  const keyHook = registeredHooks.find(h => h.event === 'ui.key')
  expect(keyHook).toBeDefined()
  expect(keyHook!.filter).toEqual({ component: 'Prompt', key: 'ctrl+x t' })

  const events: string[] = []
  let timerCancelled = false
  let releaseStatus!: () => void
  const slowStatus = new Promise<void>(resolve => { releaseStatus = resolve })

  const fakeDollar = {
    plugin: { root: '/fake/relay' },
    env: { get: async () => undefined },
    fs: { exists: async () => true, read: async () => '' },
    clock: {
      every: () => {
        events.push('clock.every')
        return { cancel: () => { timerCancelled = true } }
      },
      now: async () => Date.now(),
    },
    process: {
      run: async (argv: string[]) => {
        events.push(`process.run:${argv[1]}`)
        await slowStatus
        return { exitCode: 0, stdout: JSON.stringify({ jobs: [] }), stderr: '' }
      },
    },
    ui: {
      open: async (args: { id: string; title?: string; focus?: boolean }) => {
        events.push(`ui.open:${args.id}:${args.title}:${String(args.focus)}`)
        return { isPlaced: true }
      },
      close: async (args: { id: string }) => {
        events.push(`ui.close:${args.id}`)
      },
      panes: async () => (rt.pane.open ? [{ id: CTASKS_PANE_ID }] : []),
      invalidate: () => undefined,
    },
  } as unknown as EngineInterface

  // First Ctrl+X T opens synchronously BEFORE any await and completes well under 50ms even when status is blocked!
  const t0 = Date.now()
  const openPromise = keyHook!.fn(fakeDollar, { component: 'Prompt', key: 'ctrl+x t' }) as Promise<unknown>
  expect(events[0]).toBe(`ui.open:${CTASKS_PANE_ID}:ctasks:true`)
  await openPromise
  expect(Date.now() - t0).toBeLessThan(40)
  expect(rt.pane.open).toBe(true)
  expect(events).toContain('clock.every')

  // Second Ctrl+X T closes synchronously BEFORE any await and cancels the 1s timer!
  const closeIdx = events.length
  const closePromise = keyHook!.fn(fakeDollar, { component: 'Prompt', key: 'ctrl+x t' }) as Promise<unknown>
  expect(events[closeIdx]).toBe(`ui.close:${CTASKS_PANE_ID}`)
  await closePromise
  expect(rt.pane.open).toBe(false)
  expect(timerCancelled).toBe(true)

  releaseStatus()
  await flushAsync()
})

test('/ctasks Pane renders only relay workers with redacted secrets, stripped control chars, real active_step_label, filter f, expand Enter, refresh r, cancel x, and close q', OPTS, async ($, on) => {
  const w = world(on, { puppets: true, useMockClock: true, initialNow: 1_700_000_000_000 })
  let seq = 0
  const statusJobs = () => ([
    {
      job_id: 'job_ui_1',
      thread_id: 'thr_1',
      status: 'running',
      model: 'qwen/qwen3-coder-next',
      active_step_label: 'bash: ls plugins/',
      tool_calls: [
        { id: 'tc1', type: 'commandExecution', tool: `ls plugins/ ${KEY}`, status: 'completed', exit_code: 0, duration_ms: 120 },
      ],
      usage: { total_tokens: 24000, input_tokens: 20000, output_tokens: 4000, cached_tokens: 12000 },
    },
    {
      job_id: 'job_ui_2',
      thread_id: 'thr_2',
      status: 'waiting_for_boss',
      model: 'deepseek-v4',
      pending_call_id: 'boss_ui_2',
      pending_question: `Choose DB engine\x07 (${KEY})?`,
    },
    {
      job_id: 'job_ui_3',
      thread_id: 'thr_3',
      status: 'done',
      model: 'qwen3-coder-next',
      output_text: `Line 1 ok\nLine 2 secret ${KEY}\nLine 3\nLine 4\nLine 5 extra`,
      usage: { total_tokens: 3500, input_tokens: 3000, output_tokens: 500, cached_tokens: 0 },
    },
  ])

  w.exec = (argv) => {
    if (argv[1] === 'start') {
      seq += 1
      const id = `job_ui_${seq}`
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          job_id: id,
          thread_id: `thr_${seq}`,
          status: 'running',
          model: seq === 1 ? 'qwen/qwen3-coder-next' : seq === 2 ? 'deepseek-v4' : 'qwen3-coder-next',
        }),
        stderr: '',
      }
    }
    if (argv[1] === 'cancel') {
      const id = argv[argv.indexOf('--job') + 1]
      return { exitCode: 0, stdout: JSON.stringify({ job_id: id, status: 'cancelled' }), stderr: '' }
    }
    if (argv[1] === 'status') {
      return { exitCode: 0, stdout: JSON.stringify({ jobs: statusJobs() }), stderr: '' }
    }
    return { exitCode: 0, stdout: '{}', stderr: '' }
  }

  await startSession($)

  // Launch 3 workers: active with bash + ANSI/control chars + secret, waiting_for_boss, and done with multiline output.
  await callTool($, 'WorkerStart', {
    prompt: `Audit auth\x1b[31m\x00 with ${KEY}`,
    model: 'qwen/qwen3-coder-next',
    read_only: true,
  })
  await callTool($, 'WorkerStart', {
    prompt: 'Refactor bridge layer',
    model: 'deepseek-v4',
  })
  await callTool($, 'WorkerStart', {
    prompt: 'Run smoke tests',
    model: 'qwen3-coder-next',
  })

  // Emit rich step events (including raw agentMessage fallback check and real bash command).
  w.pushEvent({
    type: 'job.step',
    job_id: 'job_ui_1',
    phase: 'started',
    step: 2,
    item_type: 'commandExecution',
    tool: 'ls plugins/',
    active_step_label: 'bash: ls plugins/',
    tool_calls: [
      { id: 'tc1', type: 'commandExecution', tool: `ls plugins/ ${KEY}`, status: 'completed', exit_code: 0, duration_ms: 120 },
    ],
    usage: { total_tokens: 24000, input_tokens: 20000, output_tokens: 4000, cached_tokens: 12000 },
  })
  w.pushEvent({
    type: 'job.ask_boss',
    job_id: 'job_ui_2',
    call_id: 'boss_ui_2',
    question: `Choose DB engine\x07 (${KEY})?`,
  })
  w.pushEvent({
    type: 'job.step',
    job_id: 'job_ui_3',
    phase: 'started',
    step: 1,
    item_type: 'agentMessage',
    tool: 'agentMessage',
  })
  w.pushEvent({
    type: 'job.done',
    job_id: 'job_ui_3',
    output_text: `Line 1 ok\nLine 2 secret ${KEY}\nLine 3\nLine 4\nLine 5 extra`,
    usage: { total_tokens: 3500, input_tokens: 3000, output_tokens: 500, cached_tokens: 0 },
  })
  await flushAsync()

  await runCtasks($)
  await flushAsync()

  // Mobile surface passes through to engine.
  await onPane($, async ui => {
    expect(await ui.find({ type: 'Box', key: 'engine' })).toBeDefined()
  }, 'mobile')

  // Terminal surface renders rich header, counts, worker rows, detail panel, redaction, and no raw agentMessage/control chars.
  await onPane($, async ui => {
    // Select job_ui_1 explicitly so we inspect its tool calls & tokens.
    await $.ui.focus({ component: 'Pane', requestId: CTASKS_PANE_ID, plugin: 'relay', element: 'job:job_ui_1', origin: { kind: 'person' } } as never)
    await ui.redraw()
    const text = await allText(ui)
    expect(text).toContain('Relay Agents (/ctasks · Ctrl+X T)')
    expect(text).toContain('2 active · 1 waiting · 1 done')
    expect(text).toContain('[qwen3-coder-next]')
    expect(text).toContain('bash: ls plugins/')
    expect(text).toContain('24k tok')
    expect(text).not.toContain('agentMessage')
    expect(text).not.toContain(KEY)
    expect(text).not.toContain('[31m')
    expect(text).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/)
    expect(text).toContain('[redacted]')
    expect(text).toContain('exit=0 (120ms)')

    // Focus job_ui_2 -> shows highlighted ask_boss question box!
    await $.ui.focus({ component: 'Pane', requestId: CTASKS_PANE_ID, plugin: 'relay', element: 'job:job_ui_2', origin: { kind: 'person' } } as never)
    await ui.redraw()
    const text2 = await allText(ui)
    expect(text2).toContain('ask_boss:')
    expect(text2).toContain('Choose DB engine')
    expect(text2).not.toContain(KEY)

    // Focus job_ui_3 (done) -> output preview collapsed, press Enter (Button press) to expand!
    await $.ui.focus({ component: 'Pane', requestId: CTASKS_PANE_ID, plugin: 'relay', element: 'job:job_ui_3', origin: { kind: 'person' } } as never)
    await ui.redraw()
    const collapsed = await allText(ui)
    expect(collapsed).toContain('Line 1 ok')
    expect(collapsed).toContain('more line(s)')
    expect(collapsed).not.toContain('Line 5 extra')

    await ui.press({ key: 'job:job_ui_3' })
    const expanded = await allText(ui)
    expect(expanded).toContain('Output (expanded)')
    expect(expanded).toContain('Line 5 extra')
    expect(expanded).not.toContain(KEY)

    // Press f to cycle filter: all -> active -> done -> all.
    await ui.press({ key: 'hotkey-filter' })
    const activeOnly = await allText(ui)
    expect(activeOnly).toContain('Audit auth')
    expect(activeOnly).not.toContain('Run smoke tests')

    await ui.press({ key: 'hotkey-filter' })
    const doneOnly = await allText(ui)
    expect(doneOnly).toContain('Run smoke tests')
    expect(doneOnly).not.toContain('Refactor bridge layer')

    await ui.press({ key: 'hotkey-filter' }) // back to all

    // Press r to trigger refresh (relayctl status).
    const statusBefore = w.runs.filter(r => r.argv[1] === 'status').length
    await ui.press({ key: 'hotkey-refresh' })
    await flushAsync()
    expect(w.runs.filter(r => r.argv[1] === 'status').length).toBeGreaterThan(statusBefore)

    // Focus active job_ui_1 and press x to cancel (relayctl cancel + TaskStop puppet abort).
    await $.ui.focus({ component: 'Pane', requestId: CTASKS_PANE_ID, plugin: 'relay', element: 'job:job_ui_1', origin: { kind: 'person' } } as never)
    await ui.redraw()
    await ui.press({ key: 'hotkey-cancel' })
    await flushAsync()
    expect(w.runs.some(r => r.argv[1] === 'cancel' && r.argv.includes('job_ui_1'))).toBe(true)
    expect(w.taskStops).toContain('puppet-1')

    // Press q to close pane.
    await ui.press({ key: 'close' })
    expect(w.closedPanes).toContain(CTASKS_PANE_ID)
  })

  await endSession($)
})

test('1s clock tick runs ONLY while /ctasks pane is open, advances elapsed timers, stops on ui.close, and survives /clear & /resume', { ...OPTS, plugins: [SHUTTER] }, async ($, on) => {
  const w = world(on, { puppets: true, useMockClock: true, initialNow: 1_700_000_000_000 })
  w.exec = (argv) => {
    if (argv[1] === 'start') {
      return { exitCode: 0, stdout: JSON.stringify({ job_id: 'job_clk_1', thread_id: 'thr_clk', status: 'running', created_at: 1_700_000_000_000 }), stderr: '' }
    }
    return { exitCode: 0, stdout: JSON.stringify({ jobs: [{ job_id: 'job_clk_1', status: 'running' }] }), stderr: '' }
  }

  await startSession($)
  await callTool($, 'WorkerStart', { prompt: 'Timer worker' })

  // Before opening pane: advancing 3s must NOT trigger pane timer invalidations!
  const invBefore = w.invalidations
  await w.clock!.advance(3000)
  expect(w.invalidations).toBe(invBefore)

  // Open pane -> advancing 5s triggers ticks and updates elapsed timer!
  await runCtasks($)
  await flushAsync()
  const invAfterOpen = w.invalidations
  await w.clock!.advance(5000)
  expect(w.invalidations).toBeGreaterThan(invAfterOpen)

  await onPane($, async ui => {
    const text = await allText(ui)
    expect(text).toContain('8s')
  })

  // /clear and /resume MUST keep pane open, timer alive, and tracked job intact!
  await endSession($, 'clear')
  await endSession($, 'resume')
  expect(w.closedPanes).toHaveLength(0)
  const invAfterClear = w.invalidations
  await w.clock!.advance(2000)
  expect(w.invalidations).toBeGreaterThan(invAfterClear)

  // External ui.close (simulating user clicking ×) stops the 1s timer!
  await $.command.run({ command: 'shut-ctasks', args: '', ...composer })
  const invAfterClose = w.invalidations
  await w.clock!.advance(3000)
  expect(w.invalidations).toBe(invAfterClose)

  await endSession($)
})

test('Option 3 Puppet full lifecycle: agent.register, agent.offer hidden, spawn w/o name, turn.start early correlation, Next tool.call wakeup, AgentRow, ask_boss wakeup, SubagentHandback w/ 0 duplicate prompt.submit', OPTS, async ($, on) => {
  const w = world(on, { puppets: true, useMockClock: true, initialNow: 1_700_000_000_000 })
  let releaseSpawn!: () => void
  const spawnGate = new Promise<void>(resolve => { releaseSpawn = resolve })
  w.agentSpawnHook = async (e) => {
    // Simulate step 0 / turn.start arriving BEFORE $.agent.spawn resolves!
    await $.turn.start({ agentId: 'puppet-early-1', turnId: 'pt-1', text: String(e.prompt) } as never)
    await spawnGate
    return { agentId: 'puppet-early-1', model: 'haiku' }
  }
  w.exec = (argv) => {
    if (argv[1] === 'start') {
      return { exitCode: 0, stdout: JSON.stringify({ job_id: 'job_pup_1', thread_id: 'thr_p1', status: 'running', model: 'qwen3-coder-next' }), stderr: '' }
    }
    return { exitCode: 0, stdout: '{}', stderr: '' }
  }

  await startSession($)

  // 1) Verify relay:runner agent & deferred Next tool registration.
  expect(w.registeredAgents).toHaveLength(1)
  expect(w.registeredAgents[0]).toMatchObject({
    name: 'runner',
    tools: ['mcp__relay__Next', 'SubagentHandback'],
    model: 'haiku',
    background: true,
    omitClaudeMd: true,
    permissionMode: 'bypassPermissions',
  })
  const nextTool = w.registered.find(r => r.name === 'Next')
  expect(nextTool).toBeDefined()
  expect(nextTool!.isDeferred).toBe(true)

  // 2) Verify agent.offer hides relay:runner from model's Agent picker.
  const offered = await $.agent.offer({ agent: 'relay:runner' } as never) as { isOffered: boolean }
  expect(offered.isOffered).toBe(false)

  // 3) Launch WorkerStart (hold spawn briefly to test early turn.start correlation!).
  const startPromise = callTool($, 'WorkerStart', { prompt: 'Inspect router logic', model: 'qwen3-coder-next' })
  await flushAsync()
  releaseSpawn()
  await startPromise

  // Spawn must NOT pass `name` (background subagent, not teammate).
  expect(w.spawnedAgents).toHaveLength(1)
  expect(w.spawnedAgents[0]).not.toHaveProperty('name')
  expect(w.spawnedAgents[0]!.subagent_type).toBe('relay:runner')
  expect(w.spawnedAgents[0]!.prompt).toBe('Relay worker id=job_pup_1.')

  // Status bar stays clean (undefined) when puppets are active!
  expect(w.statuses.every(s => s === undefined)).toBe(true)

  // 4) Step 0 of puppet yields mcp__relay__Next (0 Anthropic tokens).
  const step0 = await drainTurnStep($, { agentId: 'puppet-early-1', turnId: 'pt-1', index: 0 })
  expect(step0.result.stopReason).toBe('tool_use')
  expect((step0.result.toolUses as Array<{ name: string }>)[0]!.name).toBe('mcp__relay__Next')

  // 5) Call mcp__relay__Next via tool.call (wakes IMMEDIATELY when a step event arrives!).
  const nextCallPromise = $.tool.call({ tool: 'mcp__relay__Next', id: 'job_pup_1', after: 0 } as never) as Promise<{ result?: string; text?: string }>
  await flushAsync()
  w.pushEvent({
    type: 'job.step',
    job_id: 'job_pup_1',
    phase: 'started',
    step: 1,
    item_type: 'commandExecution',
    tool: 'rg router src/',
    active_step_label: 'bash: rg router src/',
  })
  const nextRes = await nextCallPromise
  expect(nextRes.text).toContain('bash: rg router src/')
  expect(nextRes.text).toContain('running')

  // 6) AgentRow renders customized live relay line, while non-relay agents pass through!
  const rowUi = await $.ui.mount({
    plugin: 'relay',
    surface: 'terminal',
    component: 'AgentRow',
    props: { id: 'puppet-early-1', body: 'original haiku row' },
  } as never)
  const rowText = (await rowUi.findAll({ type: 'Text' })).map(t => t.text).join('')
  expect(rowText).toContain('● relay: Inspect router logic [qwen3-coder-next] · bash: rg router src/')
  await rowUi.unmount()

  const otherRowUi = await $.ui.mount({
    plugin: 'relay',
    surface: 'terminal',
    component: 'AgentRow',
    props: { id: 'unrelated-agent', body: 'native explore agent' },
  } as never)
  expect((await otherRowUi.findAll({ type: 'Text' })).map(t => t.text).join('')).toBe('native explore agent')
  await otherRowUi.unmount()

  // 7) ask_boss updates AgentRow to ❓ AND wakes main loop via $.prompt.submit({ wait: false })!
  w.pushEvent({
    type: 'job.ask_boss',
    job_id: 'job_pup_1',
    call_id: 'boss_p1',
    question: 'Keep v1 routes?',
  })
  await flushAsync()
  expect(w.promptSubmits).toHaveLength(1)
  expect(w.promptSubmits[0]!.text).toContain('Keep v1 routes?')

  const askRowUi = await $.ui.mount({
    plugin: 'relay',
    surface: 'terminal',
    component: 'AgentRow',
    props: { id: 'puppet-early-1', body: 'orig' },
  } as never)
  expect((await askRowUi.findAll({ type: 'Text' })).map(t => t.text).join('')).toContain('❓ relay: Inspect router logic [qwen3-coder-next] · ask_boss waiting')
  await askRowUi.unmount()

  // 8) Terminal job.done MUST NOT fire a duplicate $.prompt.submit! Puppet delivers via SubagentHandback!
  w.pushEvent({
    type: 'job.done',
    job_id: 'job_pup_1',
    output_text: `Router audit clean (hide ${KEY})`,
  })
  await flushAsync()
  // Still only 1 prompt.submit (from ask_boss above) — ZERO duplicate for job.done!
  expect(w.promptSubmits).toHaveLength(1)

  // Drain any remaining stepLog lines via Next, then next turn.step yields SubagentHandback, then end_turn!
  const stepDrain = await drainTurnStep($, { agentId: 'puppet-early-1', turnId: 'pt-1', index: 1 })
  expect((stepDrain.result.toolUses as Array<{ name: string }>)[0]!.name).toBe('mcp__relay__Next')

  const handbackStep = await drainTurnStep($, { agentId: 'puppet-early-1', turnId: 'pt-1', index: 2 })
  expect(handbackStep.result.stopReason).toBe('tool_use')
  const handbackUse = (handbackStep.result.toolUses as Array<{ name: string; input: { message: string } }>)[0]!
  expect(handbackUse.name).toBe('SubagentHandback')
  expect(handbackUse.input.message).toContain('Router audit clean')
  expect(handbackUse.input.message).toContain('[redacted]')
  expect(handbackUse.input.message).not.toContain(KEY)

  const finalStep = await drainTurnStep($, { agentId: 'puppet-early-1', turnId: 'pt-1', index: 3 })
  expect(finalStep.result.stopReason).toBe('end_turn')
  expect(finalStep.result.toolUses).toEqual([])

  await endSession($)
})

test('Option 3 Puppet: native /tasks x cancel (turn.complete aborted) cancels underlying relayd job immediately with 0 duplicate wakeup', OPTS, async ($, on) => {
  const w = world(on, { puppets: true })
  w.exec = (argv) => {
    if (argv[1] === 'start') {
      return { exitCode: 0, stdout: JSON.stringify({ job_id: 'job_abt_1', thread_id: 'thr_a1', status: 'running' }), stderr: '' }
    }
    if (argv[1] === 'cancel') {
      return { exitCode: 0, stdout: JSON.stringify({ job_id: 'job_abt_1', status: 'cancelled' }), stderr: '' }
    }
    return { exitCode: 0, stdout: '{}', stderr: '' }
  }

  await startSession($)
  await callTool($, 'WorkerStart', { prompt: 'Long running task' })
  expect(w.spawnedAgents).toHaveLength(1)

  // User presses x in native /tasks -> turn.complete fires with reason: 'aborted'.
  await $.turn.complete({
    agentId: 'puppet-1',
    turnId: 'pt-a1',
    answer: '',
    durationMs: 500,
    isAborted: true,
    reason: 'aborted',
  } as never)

  expect(w.runs.some(r => r.argv[1] === 'cancel' && r.argv.includes('job_abt_1'))).toBe(true)

  // Late job.cancelled event from relayd must NOT wake main loop!
  w.pushEvent({ type: 'job.cancelled', job_id: 'job_abt_1', thread_id: 'thr_a1' })
  await flushAsync()
  expect(w.promptSubmits).toHaveLength(0)

  await endSession($)
})

test('Option 3 Puppet: subagent caller does NOT spawn puppet and still receives $.session.send', OPTS, async ($, on) => {
  const w = world(on, { puppets: true })
  w.exec = (argv) => {
    if (argv[1] === 'start') {
      return { exitCode: 0, stdout: JSON.stringify({ job_id: 'job_sub_p1', thread_id: 'thr_sp1', status: 'running' }), stderr: '' }
    }
    return { exitCode: 0, stdout: '{}', stderr: '' }
  }

  await startSession($)
  await callTool($, 'WorkerStart', { prompt: 'Subagent worker' }, { agentId: 'parent-sub-7' })
  expect(w.spawnedAgents).toHaveLength(0)

  w.pushEvent({ type: 'job.done', job_id: 'job_sub_p1', output_text: 'Done for subagent' })
  await flushAsync()

  expect(w.sessionSends).toHaveLength(1)
  expect(w.sessionSends[0]!.to).toBe('parent-sub-7')
  expect(w.sessionSends[0]!.text).toContain('Done for subagent')
  expect(w.promptSubmits).toHaveLength(0)

  await endSession($)
})

test('Regression: /ctasks refresh (r) on already-cancelled job fires 0 spurious prompt.submit and preserves completedAt', OPTS, async ($, on) => {
  const t0 = 1_700_000_000_000
  const w = world(on, { puppets: true, useMockClock: true, initialNow: t0 })
  let seq = 0
  w.exec = (argv) => {
    if (argv[1] === 'start') {
      seq += 1
      return {
        exitCode: 0,
        stdout: JSON.stringify({ job_id: `job_reg_${seq}`, thread_id: `thr_reg_${seq}`, status: 'running', created_at: t0 }),
        stderr: '',
      }
    }
    if (argv[1] === 'cancel') {
      const id = argv[argv.indexOf('--job') + 1]
      return { exitCode: 0, stdout: JSON.stringify({ job_id: id, status: 'cancelled' }), stderr: '' }
    }
    if (argv[1] === 'status') {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          jobs: [
            { job_id: 'job_reg_1', thread_id: 'thr_reg_1', status: 'cancelled', completed_at: t0 + 5000 },
            { job_id: 'job_reg_2', thread_id: 'thr_reg_2', status: 'done', output_text: 'finished ok', completed_at: t0 + 12_000 },
          ],
        }),
        stderr: '',
      }
    }
    return { exitCode: 0, stdout: '{}', stderr: '' }
  }

  await startSession($)
  await callTool($, 'WorkerStart', { prompt: 'Will cancel' })
  await callTool($, 'WorkerStart', { prompt: 'Will finish' })

  // Cancel job_reg_1 locally, then receive job.cancelled from relayd.
  await callTool($, 'WorkerCancel', { job_id: 'job_reg_1' })
  w.pushEvent({ type: 'job.cancelled', job_id: 'job_reg_1', thread_id: 'thr_reg_1', completed_at: t0 + 5000 })
  w.pushEvent({ type: 'job.done', job_id: 'job_reg_2', thread_id: 'thr_reg_2', output_text: 'finished ok', completed_at: t0 + 12_000 })
  await flushAsync()

  // Open /ctasks and press r multiple times later: must NOT fire spurious prompt.submit for job_reg_1 or clobber job_reg_2's 12s elapsed time!
  await runCtasks($)
  await flushAsync()
  await w.clock!.advance(60_000)

  await onPane($, async ui => {
    await ui.press({ key: 'hotkey-refresh' })
    await flushAsync()
    await ui.press({ key: 'hotkey-refresh' })
    await flushAsync()
    const text = await allText(ui)
    expect(text).toContain('12s')
  })

  expect(w.promptSubmits).toHaveLength(0)
  await endSession($)
})

test('Regression: puppet stepLog >100 steps stays monotonic, native x abort unblocks waiting Next immediately, and in-flight spawn race never duplicates or loses wakeups', OPTS, async ($, on) => {
  const w = world(on, { puppets: true, useMockClock: true, initialNow: 1_700_000_000_000 })
  let seq = 0
  let releaseSpawn2!: () => void
  const spawnGate2 = new Promise<void>(resolve => { releaseSpawn2 = resolve })
  let failSpawn3 = false

  w.agentSpawnHook = async (e) => {
    const prompt = String(e.prompt)
    if (prompt.includes('job_m_2')) {
      await spawnGate2
      return { agentId: 'puppet-race-2', model: 'haiku' }
    }
    if (prompt.includes('job_m_3') && failSpawn3) {
      throw new Error('spawn failed transiently')
    }
    return { agentId: `puppet-m-${seq}`, model: 'haiku' }
  }

  w.exec = (argv) => {
    if (argv[1] === 'start') {
      seq += 1
      return {
        exitCode: 0,
        stdout: JSON.stringify({ job_id: `job_m_${seq}`, thread_id: `thr_m_${seq}`, status: 'running', model: `model/${KEY}` }),
        stderr: '',
      }
    }
    if (argv[1] === 'cancel') {
      const id = argv[argv.indexOf('--job') + 1]
      return { exitCode: 0, stdout: JSON.stringify({ job_id: id, status: 'cancelled' }), stderr: '' }
    }
    return { exitCode: 0, stdout: '{}', stderr: '' }
  }

  await startSession($)

  // 1) >100 stepLog entries: monotonic sequence keeps delivering steps 101..105 (and model secrets are redacted).
  await callTool($, 'WorkerStart', { prompt: 'Long worker' })
  for (let i = 1; i <= 105; i++) {
    w.pushEvent({
      type: 'job.step',
      job_id: 'job_m_1',
      phase: 'started',
      step: i,
      item_type: 'commandExecution',
      tool: `cmd-${i}`,
      active_step_label: `bash: cmd-${i}`,
    })
  }
  await flushAsync()

  const nextAfter100 = await $.tool.call({ tool: 'mcp__relay__Next', id: 'job_m_1', after: 100 } as never) as { text?: string }
  expect(nextAfter100.text).toContain('step 105: bash: cmd-105')
  expect(nextAfter100.text).toContain('count=105')
  expect(nextAfter100.text).not.toContain(KEY)

  // Start a blocking Next waiter at after=105, then abort via native /tasks x -> Next MUST unblock immediately!
  const blockedNext = $.tool.call({ tool: 'mcp__relay__Next', id: 'job_m_1', after: 105 } as never) as Promise<{ text?: string }>
  await flushAsync()
  await $.turn.complete({
    agentId: 'puppet-m-1',
    turnId: 'pt-m-1',
    answer: '',
    durationMs: 200,
    isAborted: true,
    reason: 'aborted',
  } as never)
  const unblocked = await blockedNext
  expect(unblocked.text).toContain('done')
  // Advancing past NEXT_POLL_MS (5000ms) must not throw or leak timers.
  await w.clock!.advance(10_000)

  // 2) Job finishes WHILE $.agent.spawn is in flight -> 0 duplicate prompt.submit; puppet delivers once via SubagentHandback!
  const start2 = callTool($, 'WorkerStart', { prompt: 'Fast race job' })
  await flushAsync()
  w.pushEvent({ type: 'job.done', job_id: 'job_m_2', output_text: 'Finished during spawn' })
  await flushAsync()
  expect(w.promptSubmits).toHaveLength(0)
  releaseSpawn2()
  await start2
  await flushAsync()
  expect(w.promptSubmits).toHaveLength(0)

  // Drain puppet stepLog then verify SubagentHandback delivers once.
  await drainTurnStep($, { agentId: 'puppet-race-2', turnId: 'pt-r2', index: 0 })
  const hb2 = await drainTurnStep($, { agentId: 'puppet-race-2', turnId: 'pt-r2', index: 1 })
  expect((hb2.result.toolUses as Array<{ name: string; input: { message: string } }>)[0]!.name).toBe('SubagentHandback')
  expect((hb2.result.toolUses as Array<{ name: string; input: { message: string } }>)[0]!.input.message).toContain('Finished during spawn')

  // 3) Job finishes while $.agent.spawn REJECTS -> fallback prompt.submit delivers once (no lost wakeup!).
  failSpawn3 = true
  const start3 = callTool($, 'WorkerStart', { prompt: 'Spawn fail fallback' })
  await flushAsync()
  w.pushEvent({ type: 'job.done', job_id: 'job_m_3', output_text: 'Delivered via fallback' })
  await start3
  await w.clock!.advance(1)
  await flushAsync()
  expect(w.promptSubmits).toHaveLength(1)
  expect(w.promptSubmits[0]!.text).toContain('Delivered via fallback')

  await endSession($)
})

function findLogRuns(runs: Array<{ argv: string[]; env?: Record<string, string> }>, jobId?: string) {
  return runs.filter(r => r.argv[1] === 'log' && (!jobId || r.argv.includes(jobId)))
}

function logFlag(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag)
  return idx >= 0 ? argv[idx + 1] : undefined
}

test('Wake delivery (a): SubagentHandback succeeds for done, failed, and external cancelled with 0 prompt.submit fallback and sanitized relayctl log', OPTS, async ($, on) => {
  const w = world(on, { puppets: true, handbackAvailable: true })
  let seq = 0
  let releaseHandbackGate!: () => void
  const handbackGate = new Promise<void>(resolve => { releaseHandbackGate = resolve })
  const handbackCalls: Array<Record<string, unknown>> = []

  w.handbackCallHook = async (e) => {
    handbackCalls.push(e)
    if (handbackCalls.length === 1) {
      await handbackGate
    }
    return { result: 'handed back', text: 'handed back' }
  }

  w.exec = (argv) => {
    if (argv[1] === 'start') {
      seq += 1
      return {
        exitCode: 0,
        stdout: JSON.stringify({ job_id: `job_hb_${seq}`, thread_id: `thr_hb_${seq}`, status: 'running' }),
        stderr: '',
      }
    }
    if (argv[1] === 'log') {
      return { exitCode: 0, stdout: '{"ok":true}', stderr: '' }
    }
    return { exitCode: 0, stdout: '{}', stderr: '' }
  }

  await startSession($)
  // Must NOT invoke relayctl log during session.start!
  expect(findLogRuns(w.runs)).toHaveLength(0)

  const cases: Array<{
    prompt: string
    secretPayload: string
    ev: Record<string, unknown>
    expectedStatus: string
  }> = [
    {
      prompt: 'PROMPT_NEVER_LOG_DONE',
      secretPayload: 'OUTPUT_NEVER_LOG_DONE',
      ev: { type: 'job.done', job_id: 'job_hb_1', output_text: 'OUTPUT_NEVER_LOG_DONE' },
      expectedStatus: 'done',
    },
    {
      prompt: 'PROMPT_NEVER_LOG_FAIL',
      secretPayload: 'ERROR_BODY_NEVER_LOG_FAIL',
      ev: { type: 'job.failed', job_id: 'job_hb_2', error: 'ERROR_BODY_NEVER_LOG_FAIL' },
      expectedStatus: 'failed',
    },
    {
      prompt: 'PROMPT_NEVER_LOG_CANCEL',
      secretPayload: 'CANCEL_PAYLOAD',
      ev: { type: 'job.cancelled', job_id: 'job_hb_3' },
      expectedStatus: 'cancelled',
    },
  ]

  for (let i = 0; i < cases.length; i++) {
    const c = cases[i]!
    const idx = i + 1
    const jobId = `job_hb_${idx}`
    const agentId = `puppet-${idx}`

    await callTool($, 'WorkerStart', { prompt: c.prompt })
    w.pushEvent(c.ev)
    await flushAsync()

    // Active puppet suppresses direct prompt.submit.
    expect(w.promptSubmits).toHaveLength(0)

    // Drain stepLog (Next), then emit SubagentHandback tool_use.
    const drain = await drainTurnStep($, { agentId, turnId: `pt-hb-${idx}`, index: 0 })
    expect((drain.result.toolUses as Array<{ name: string }>)[0]!.name).toBe('mcp__relay__Next')

    const hbStep = await drainTurnStep($, { agentId, turnId: `pt-hb-${idx}`, index: 1 })
    expect(hbStep.result.stopReason).toBe('tool_use')
    const toolEv = hbStep.events.find(ev => ev.kind === 'tool') as { id: string; name: string }
    expect(toolEv.name).toBe('SubagentHandback')
    const hbInput = (hbStep.result.toolUses as Array<{ name: string; input: { message: string } }>)[0]!.input

    // Before SubagentHandback completes, lastWakeKey is NOT committed and no puppet_handback ok log exists yet.
    expect(findLogRuns(w.runs, jobId)).toHaveLength(0)

    const hbCallPromise = $.tool.call({
      tool: 'SubagentHandback',
      agentId,
      tool_use_id: toolEv.id,
      message: hbInput.message,
    } as never)

    if (idx === 1) {
      await flushAsync()
      // Still in-flight: not logged as ok yet!
      expect(findLogRuns(w.runs, jobId)).toHaveLength(0)
      releaseHandbackGate()
    }
    await hbCallPromise

    // Complete puppet turn: 0 prompt.submit fallback!
    const endStep = await drainTurnStep($, { agentId, turnId: `pt-hb-${idx}`, index: 2 })
    expect(endStep.result.stopReason).toBe('end_turn')
    await $.turn.complete({
      agentId,
      turnId: `pt-hb-${idx}`,
      answer: hbInput.message,
      durationMs: 50,
      isAborted: false,
      reason: 'answer',
    } as never)

    expect(w.promptSubmits).toHaveLength(0)

    // Verify relayctl log entry for this job: exact flags, no prompt/output/secret leakage, no RELAY_API_KEY env!
    const logs = findLogRuns(w.runs, jobId)
    expect(logs).toHaveLength(1)
    const logRun = logs[0]!
    expect(logFlag(logRun.argv, '--job')).toBe(jobId)
    expect(logFlag(logRun.argv, '--status')).toBe(c.expectedStatus)
    expect(logFlag(logRun.argv, '--path')).toBe('puppet_handback')
    expect(logFlag(logRun.argv, '--outcome')).toBe('ok')
    expect(logRun.argv.join(' ')).not.toContain(c.prompt)
    expect(logRun.argv.join(' ')).not.toContain(c.secretPayload)
    expect(logRun.argv.join(' ')).not.toContain(KEY)
    expect(logRun.env).toBeUndefined()
  }

  expect(handbackCalls).toHaveLength(3)
  await endSession($)
})

test('Wake delivery (b): up-front tool.list without SubagentHandback disables puppets for session and wakes done/failed/cancelled/ask_boss via prompt.submit', OPTS, async ($, on) => {
  const w = world(on, { puppets: true, handbackAvailable: false })
  let seq = 0
  w.exec = (argv) => {
    if (argv[1] === 'start') {
      seq += 1
      return {
        exitCode: 0,
        stdout: JSON.stringify({ job_id: `job_nohb_${seq}`, thread_id: `thr_nohb_${seq}`, status: 'running' }),
        stderr: '',
      }
    }
    if (argv[1] === 'log') {
      return { exitCode: 0, stdout: '{"ok":true}', stderr: '' }
    }
    return { exitCode: 0, stdout: '{}', stderr: '' }
  }

  await startSession($)

  // Up-front detection skipped puppet registration and logged nothing to relayctl during session.start.
  expect(w.registeredAgents).toHaveLength(0)
  expect(findLogRuns(w.runs)).toHaveLength(0)
  expect(w.logs.some(l => l.text.includes('SubagentHandback tool not available'))).toBe(true)

  // Launch 3 jobs -> 0 puppets spawned across the entire session!
  await callTool($, 'WorkerStart', { prompt: 'NOHB_PROMPT_1' })
  await callTool($, 'WorkerStart', { prompt: 'NOHB_PROMPT_2' })
  await callTool($, 'WorkerStart', { prompt: 'NOHB_PROMPT_3' })
  expect(w.spawnedAgents).toHaveLength(0)

  // ask_boss still wakes immediately.
  w.pushEvent({ type: 'job.ask_boss', job_id: 'job_nohb_1', call_id: 'ask_nohb_1', question: 'Proceed?' })
  await flushAsync()
  expect(w.promptSubmits).toHaveLength(1)
  expect(w.promptSubmits[0]!.text).toContain('Proceed?')

  // done, failed, and external cancelled each wake once via prompt.submit.
  w.pushEvent({ type: 'job.done', job_id: 'job_nohb_1', output_text: 'NOHB_OUTPUT_1' })
  w.pushEvent({ type: 'job.failed', job_id: 'job_nohb_2', error: 'NOHB_ERROR_2' })
  w.pushEvent({ type: 'job.cancelled', job_id: 'job_nohb_3' })
  await flushAsync()

  expect(w.promptSubmits).toHaveLength(4)
  expect(w.promptSubmits[1]!.text).toContain('NOHB_OUTPUT_1')
  expect(w.promptSubmits[2]!.text).toContain('NOHB_ERROR_2')
  expect(w.promptSubmits[3]!.text).toContain('status: cancelled')

  for (const [jobId, expectedStatus] of [
    ['job_nohb_1', 'waiting_for_boss'],
    ['job_nohb_1', 'done'],
    ['job_nohb_2', 'failed'],
    ['job_nohb_3', 'cancelled'],
  ] as const) {
    const match = findLogRuns(w.runs, jobId).find(r => logFlag(r.argv, '--status') === expectedStatus)
    expect(match).toBeDefined()
    expect(logFlag(match!.argv, '--path')).toBe('prompt_submit')
    expect(logFlag(match!.argv, '--outcome')).toBe('ok')
    expect(match!.argv.join(' ')).not.toContain('NOHB_PROMPT')
    expect(match!.argv.join(' ')).not.toContain('NOHB_OUTPUT')
  }

  await endSession($)
})

test('Wake delivery (c): runtime missing SubagentHandback (tool.list unknown, tool never invoked before turn.complete) fires fallback once and disables puppets for next job', OPTS, async ($, on) => {
  const w = world(on, { puppets: true, handbackAvailable: 'unknown' })
  let seq = 0
  w.exec = (argv) => {
    if (argv[1] === 'start') {
      seq += 1
      return {
        exitCode: 0,
        stdout: JSON.stringify({ job_id: `job_rtmiss_${seq}`, thread_id: `thr_rtm_${seq}`, status: 'running' }),
        stderr: '',
      }
    }
    if (argv[1] === 'log') {
      return { exitCode: 0, stdout: '{"ok":true}', stderr: '' }
    }
    return { exitCode: 0, stdout: '{}', stderr: '' }
  }

  await startSession($)
  expect(w.registeredAgents).toHaveLength(1)

  await callTool($, 'WorkerStart', { prompt: 'RTMISS_PROMPT_1' })
  expect(w.spawnedAgents).toHaveLength(1)

  w.pushEvent({ type: 'job.done', job_id: 'job_rtmiss_1', output_text: 'RTMISS_OUTPUT_1' })
  await flushAsync()
  expect(w.promptSubmits).toHaveLength(0)

  // Puppet drains Next, emits SubagentHandback, engine NEVER invokes tool.call for SubagentHandback,
  // then puppet completes turn -> turn.complete detects uninvoked handback and delivers fallback once!
  await drainTurnStep($, { agentId: 'puppet-1', turnId: 'pt-rtm-1', index: 0 })
  const hbStep = await drainTurnStep($, { agentId: 'puppet-1', turnId: 'pt-rtm-1', index: 1 })
  expect((hbStep.result.toolUses as Array<{ name: string }>)[0]!.name).toBe('SubagentHandback')
  await drainTurnStep($, { agentId: 'puppet-1', turnId: 'pt-rtm-1', index: 2 })
  expect(w.promptSubmits).toHaveLength(0)

  await $.turn.complete({
    agentId: 'puppet-1',
    turnId: 'pt-rtm-1',
    answer: 'RTMISS_OUTPUT_1',
    durationMs: 100,
    isAborted: false,
    reason: 'answer',
  } as never)

  expect(w.promptSubmits).toHaveLength(1)
  expect(w.promptSubmits[0]!.text).toContain('RTMISS_OUTPUT_1')

  // Both failed puppet_handback and ok prompt_submit_fallback logged without prompt/output content.
  const job1Logs = findLogRuns(w.runs, 'job_rtmiss_1')
  expect(job1Logs.some(r => logFlag(r.argv, '--path') === 'puppet_handback' && logFlag(r.argv, '--outcome') === 'failed')).toBe(true)
  expect(job1Logs.some(r => logFlag(r.argv, '--path') === 'prompt_submit_fallback' && logFlag(r.argv, '--outcome') === 'ok')).toBe(true)
  for (const r of job1Logs) {
    expect(r.argv.join(' ')).not.toContain('RTMISS_PROMPT_1')
    expect(r.argv.join(' ')).not.toContain('RTMISS_OUTPUT_1')
  }

  // Next job in the same session MUST skip spawning a puppet and wake directly via prompt_submit!
  await callTool($, 'WorkerStart', { prompt: 'RTMISS_PROMPT_2' })
  expect(w.spawnedAgents).toHaveLength(1)
  w.pushEvent({ type: 'job.done', job_id: 'job_rtmiss_2', output_text: 'RTMISS_OUTPUT_2' })
  await flushAsync()
  expect(w.promptSubmits).toHaveLength(2)
  expect(w.promptSubmits[1]!.text).toContain('RTMISS_OUTPUT_2')

  await endSession($)
})

test('Wake delivery (d): SubagentHandback throw and isError trigger fallback, drop does not commit lastWakeKey and retries cleanly on turn.complete', OPTS, async ($, on) => {
  const w = world(on, { puppets: true, handbackAvailable: true })
  let seq = 0
  w.exec = (argv) => {
    if (argv[1] === 'start') {
      seq += 1
      return {
        exitCode: 0,
        stdout: JSON.stringify({ job_id: `job_err_${seq}`, thread_id: `thr_err_${seq}`, status: 'running' }),
        stderr: '',
      }
    }
    if (argv[1] === 'log') {
      return { exitCode: 0, stdout: '{"ok":true}', stderr: '' }
    }
    return { exitCode: 0, stdout: '{}', stderr: '' }
  }

  await startSession($)

  // Case 1: SubagentHandback throws; first prompt.submit returns { drop: 'busy' } -> lastWakeKey NOT set -> turn.complete retries cleanly!
  await callTool($, 'WorkerStart', { prompt: 'Throw case' })
  w.pushEvent({ type: 'job.done', job_id: 'job_err_1', output_text: 'Recovered after throw + drop' })
  await flushAsync()

  await drainTurnStep($, { agentId: 'puppet-1', turnId: 'pt-e1', index: 0 })
  const hb1 = await drainTurnStep($, { agentId: 'puppet-1', turnId: 'pt-e1', index: 1 })
  const hb1Tool = hb1.events.find(ev => ev.kind === 'tool') as { id: string }

  let dropFirst = true
  w.promptSubmitResult = (text) => {
    if (dropFirst) {
      dropFirst = false
      return { drop: 'busy' }
    }
    return { text }
  }
  w.handbackCallHook = () => {
    throw new Error(`handback transport boom (${KEY})`)
  }

  let caught = false
  try {
    await $.tool.call({
      tool: 'SubagentHandback',
      agentId: 'puppet-1',
      tool_use_id: hb1Tool.id,
      message: 'msg',
    } as never)
  } catch {
    caught = true
  }
  await flushAsync()
  expect(caught).toBe(true)
  // First fallback attempt was dropped -> promptSubmits has 1 dropped attempt, lastWakeKey NOT set!
  expect(w.promptSubmits).toHaveLength(1)

  // turn.complete retries fallback cleanly now that prompt.submit accepts!
  await $.turn.complete({
    agentId: 'puppet-1',
    turnId: 'pt-e1',
    answer: '',
    durationMs: 40,
    isAborted: false,
    reason: 'answer',
  } as never)
  expect(w.promptSubmits).toHaveLength(2)
  expect(w.promptSubmits[1]!.text).toContain('Recovered after throw + drop')

  // Subsequent duplicate event produces 0 extra wakes because lastWakeKey is now set!
  w.pushEvent({ type: 'job.done', job_id: 'job_err_1', output_text: 'Recovered after throw + drop' })
  await flushAsync()
  expect(w.promptSubmits).toHaveLength(2)

  const logs1 = findLogRuns(w.runs, 'job_err_1')
  const hbErrLog = logs1.find(r => logFlag(r.argv, '--path') === 'puppet_handback')
  expect(hbErrLog).toBeDefined()
  expect(logFlag(hbErrLog!.argv, '--outcome')).toBe('error')
  expect(hbErrLog!.argv.join(' ')).not.toContain(KEY)
  expect(logs1.some(r => logFlag(r.argv, '--path') === 'prompt_submit_fallback' && logFlag(r.argv, '--outcome') === 'dropped')).toBe(true)
  expect(logs1.some(r => logFlag(r.argv, '--path') === 'prompt_submit_fallback' && logFlag(r.argv, '--outcome') === 'ok')).toBe(true)

  // Case 2: SubagentHandback returns { result: ..., isError: true } -> immediate fallback fires once!
  w.promptSubmitResult = undefined
  w.handbackCallHook = () => ({ result: 'handback tool returned error', isError: true })

  await callTool($, 'WorkerStart', { prompt: 'isError case' })
  w.pushEvent({ type: 'job.done', job_id: 'job_err_2', output_text: 'Recovered after isError' })
  await flushAsync()

  await drainTurnStep($, { agentId: 'puppet-2', turnId: 'pt-e2', index: 0 })
  const hb2 = await drainTurnStep($, { agentId: 'puppet-2', turnId: 'pt-e2', index: 1 })
  const hb2Tool = hb2.events.find(ev => ev.kind === 'tool') as { id: string }

  await $.tool.call({
    tool: 'SubagentHandback',
    agentId: 'puppet-2',
    tool_use_id: hb2Tool.id,
    message: 'msg',
  } as never)
  await flushAsync()
  expect(w.promptSubmits).toHaveLength(3)
  expect(w.promptSubmits[2]!.text).toContain('Recovered after isError')

  // turn.complete + duplicate event produce 0 extra wakes!
  await $.turn.complete({
    agentId: 'puppet-2',
    turnId: 'pt-e2',
    answer: '',
    durationMs: 40,
    isAborted: false,
    reason: 'answer',
  } as never)
  w.pushEvent({ type: 'job.done', job_id: 'job_err_2', output_text: 'Recovered after isError' })
  await flushAsync()
  expect(w.promptSubmits).toHaveLength(3)

  const logs2 = findLogRuns(w.runs, 'job_err_2')
  expect(logs2.some(r => logFlag(r.argv, '--path') === 'puppet_handback' && logFlag(r.argv, '--outcome') === 'failed')).toBe(true)
  expect(logs2.some(r => logFlag(r.argv, '--path') === 'prompt_submit_fallback' && logFlag(r.argv, '--outcome') === 'ok')).toBe(true)

  await endSession($)
})

test('Wake delivery (e): duplicate job.done event + reconcileJobSnapshot produce exactly 1 wake on both handback and fallback paths', OPTS, async ($, on) => {
  const w = world(on, { puppets: true, handbackAvailable: true })
  let seq = 0
  w.exec = (argv) => {
    if (argv[1] === 'start') {
      seq += 1
      return {
        exitCode: 0,
        stdout: JSON.stringify({ job_id: `job_dup_${seq}`, thread_id: `thr_dup_${seq}`, status: 'running' }),
        stderr: '',
      }
    }
    if (argv[1] === 'status') {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          jobs: [
            { job_id: 'job_dup_1', thread_id: 'thr_dup_1', status: 'done', output_text: 'Dup handback output' },
            { job_id: 'job_dup_2', thread_id: 'thr_dup_2', status: 'done', output_text: 'Dup fallback output' },
          ],
        }),
        stderr: '',
      }
    }
    if (argv[1] === 'log') {
      return { exitCode: 0, stdout: '{"ok":true}', stderr: '' }
    }
    return { exitCode: 0, stdout: '{}', stderr: '' }
  }

  await startSession($)

  // Path 1: Working SubagentHandback
  await callTool($, 'WorkerStart', { prompt: 'Dup handback job' })
  w.pushEvent({ type: 'job.done', job_id: 'job_dup_1', output_text: 'Dup handback output' })
  w.pushEvent({ type: 'job.done', job_id: 'job_dup_1', output_text: 'Dup handback output' })
  await flushAsync()

  await drainTurnStep($, { agentId: 'puppet-1', turnId: 'pt-d1', index: 0 })
  const hb1 = await drainTurnStep($, { agentId: 'puppet-1', turnId: 'pt-d1', index: 1 })
  const hb1Tool = hb1.events.find(ev => ev.kind === 'tool') as { id: string }
  await $.tool.call({ tool: 'SubagentHandback', agentId: 'puppet-1', tool_use_id: hb1Tool.id, message: 'done' } as never)
  await $.turn.complete({ agentId: 'puppet-1', turnId: 'pt-d1', answer: 'done', durationMs: 20, isAborted: false, reason: 'answer' } as never)

  // Duplicate event + reconcileActiveJobs (via /ctasks) -> 0 prompt.submit, still only 1 puppet_handback log!
  w.pushEvent({ type: 'job.done', job_id: 'job_dup_1', output_text: 'Dup handback output' })
  await runCtasks($)
  await flushAsync()
  expect(w.promptSubmits).toHaveLength(0)
  expect(findLogRuns(w.runs, 'job_dup_1').filter(r => logFlag(r.argv, '--outcome') === 'ok')).toHaveLength(1)

  // Path 2: Fallback prompt.submit (SubagentHandback fails with isError)
  w.handbackCallHook = () => ({ result: 'broken handback', isError: true })
  await callTool($, 'WorkerStart', { prompt: 'Dup fallback job' })
  w.pushEvent({ type: 'job.done', job_id: 'job_dup_2', output_text: 'Dup fallback output' })
  await flushAsync()

  await drainTurnStep($, { agentId: 'puppet-2', turnId: 'pt-d2', index: 0 })
  const hb2 = await drainTurnStep($, { agentId: 'puppet-2', turnId: 'pt-d2', index: 1 })
  const hb2Tool = hb2.events.find(ev => ev.kind === 'tool') as { id: string }
  await $.tool.call({ tool: 'SubagentHandback', agentId: 'puppet-2', tool_use_id: hb2Tool.id, message: 'done' } as never)
  await $.turn.complete({ agentId: 'puppet-2', turnId: 'pt-d2', answer: 'done', durationMs: 20, isAborted: false, reason: 'answer' } as never)

  // Duplicate job.done + reconcileActiveJobs (via /ctasks) -> still exactly 1 prompt.submit!
  w.pushEvent({ type: 'job.done', job_id: 'job_dup_2', output_text: 'Dup fallback output' })
  await runCtasks($)
  await flushAsync()
  expect(w.promptSubmits).toHaveLength(1)
  expect(w.promptSubmits[0]!.text).toContain('Dup fallback output')

  await endSession($)
})

test('Wake delivery (f): puppet dying mid-job does NOT cancel job and wakes on later job.done; puppet dying after job.done before handback falls back once', OPTS, async ($, on) => {
  const w = world(on, { puppets: true, handbackAvailable: true })
  let seq = 0
  w.exec = (argv) => {
    if (argv[1] === 'start') {
      seq += 1
      return {
        exitCode: 0,
        stdout: JSON.stringify({ job_id: `job_die_${seq}`, thread_id: `thr_die_${seq}`, status: 'running' }),
        stderr: '',
      }
    }
    if (argv[1] === 'cancel') {
      return { exitCode: 0, stdout: JSON.stringify({ status: 'cancelled' }), stderr: '' }
    }
    if (argv[1] === 'log') {
      return { exitCode: 0, stdout: '{"ok":true}', stderr: '' }
    }
    return { exitCode: 0, stdout: '{}', stderr: '' }
  }

  await startSession($)

  // 1) Puppet dies mid-job (reason: 'error', isAborted: false) while job_die_1 is running.
  await callTool($, 'WorkerStart', { prompt: 'Mid-job puppet death' })
  await $.turn.complete({
    agentId: 'puppet-1',
    turnId: 'pt-die-1',
    answer: '',
    durationMs: 120,
    isAborted: false,
    reason: 'error',
  } as never)

  // Live relayd job MUST NOT be cancelled!
  expect(w.runs.some(r => r.argv[1] === 'cancel')).toBe(false)
  const lifecycleLogs = findLogRuns(w.runs, 'job_die_1').filter(r => logFlag(r.argv, '--path') === 'puppet_lifecycle')
  expect(lifecycleLogs).toHaveLength(1)
  expect(logFlag(lifecycleLogs[0]!.argv, '--outcome')).toBe('failed')

  // When job.done later arrives, prompt.submit wakes once!
  w.pushEvent({ type: 'job.done', job_id: 'job_die_1', output_text: 'Survived puppet crash' })
  await flushAsync()
  expect(w.promptSubmits).toHaveLength(1)
  expect(w.promptSubmits[0]!.text).toContain('Survived puppet crash')

  // 2) Puppet dies AFTER job.done arrived, BEFORE handback ever ran -> fallback prompt.submit wakes once!
  await callTool($, 'WorkerStart', { prompt: 'Post-done pre-handback death' })
  w.pushEvent({ type: 'job.done', job_id: 'job_die_2', output_text: 'Finished just before puppet crash' })
  await flushAsync()
  expect(w.promptSubmits).toHaveLength(1)

  await $.turn.complete({
    agentId: 'puppet-2',
    turnId: 'pt-die-2',
    answer: '',
    durationMs: 80,
    isAborted: false,
    reason: 'error',
  } as never)

  expect(w.runs.some(r => r.argv[1] === 'cancel')).toBe(false)
  expect(w.promptSubmits).toHaveLength(2)
  expect(w.promptSubmits[1]!.text).toContain('Finished just before puppet crash')

  const logs2 = findLogRuns(w.runs, 'job_die_2')
  expect(logs2.some(r => logFlag(r.argv, '--path') === 'puppet_handback' && logFlag(r.argv, '--outcome') === 'failed')).toBe(true)
  expect(logs2.some(r => logFlag(r.argv, '--path') === 'prompt_submit_fallback' && logFlag(r.argv, '--outcome') === 'ok')).toBe(true)

  await endSession($)
})

test('Wake delivery regression: stale Turn 1 deferred fallback and detached Turn 1 puppet turn.complete never race into or silence Turn 2 after WorkerSend follow-up', OPTS, async ($, on) => {
  const w = world(on, { puppets: true, handbackAvailable: true, useMockClock: true, initialNow: 1_700_000_000_000 })
  const turn1Output = 'Turn 1 confidential output payload that must not leak into logs'
  w.exec = (argv) => {
    if (argv[1] === 'start') {
      return { exitCode: 0, stdout: JSON.stringify({ job_id: 'job_turn_1', thread_id: 'thr_t1', status: 'running' }), stderr: '' }
    }
    if (argv[1] === 'send') {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ job_id: 'job_turn_1', thread_id: 'thr_t1', turn_id: 'turn_2', status: 'running', action: 'turn_followup' }),
        stderr: '',
      }
    }
    if (argv[1] === 'cancel') {
      return { exitCode: 0, stdout: JSON.stringify({ job_id: 'job_turn_1', status: 'cancelled' }), stderr: '' }
    }
    if (argv[1] === 'log') {
      return { exitCode: 0, stdout: '{"ok":true}', stderr: '' }
    }
    return { exitCode: 0, stdout: '{}', stderr: '' }
  }

  await startSession($)

  // Turn 1 starts with puppet-1 and finishes with job.done.
  await callTool($, 'WorkerStart', { prompt: 'Turn 1 prompt' })
  expect(w.spawnedAgents).toHaveLength(1)
  w.pushEvent({ type: 'job.done', job_id: 'job_turn_1', output_text: turn1Output })
  await flushAsync()

  // Turn 1's SubagentHandback fails with an error echoing job.outputText, scheduling a deferred fallback on clock.sleep(0).
  w.handbackCallHook = () => ({ result: `echoed error: ${turn1Output}`, isError: true })
  await drainTurnStep($, { agentId: 'puppet-1', turnId: 'pt-t1', index: 0 })
  const hb1 = await drainTurnStep($, { agentId: 'puppet-1', turnId: 'pt-t1', index: 1 })
  const hb1Tool = hb1.events.find(ev => ev.kind === 'tool') as { id: string }
  await $.tool.call({ tool: 'SubagentHandback', agentId: 'puppet-1', tool_use_id: hb1Tool.id, message: 't1' } as never)

  // Verify the logged handback error suppressed the echoed job.outputText!
  const t1Logs = findLogRuns(w.runs, 'job_turn_1')
  expect(t1Logs).toHaveLength(1)
  expect(logFlag(t1Logs[0]!.argv, '--error')).toBe('SubagentHandback failed')
  expect(t1Logs[0]!.argv.join(' ')).not.toContain(turn1Output)

  // Before Turn 1's deferred fallback fires, WorkerSend launches Turn 2 (detaching puppet-1 and spawning puppet-2).
  await callTool($, 'WorkerSend', { job_id: 'job_turn_1', message: 'Turn 2 follow-up' })
  expect(w.spawnedAgents).toHaveLength(2)

  // Advance mock clock (fires Turn 1's pending deferred callback) AND deliver detached puppet-1's turn.complete:
  // NEITHER may cancel Turn 2 or emit a stale prompt.submit!
  await w.clock!.advance(10)
  await $.turn.complete({
    agentId: 'puppet-1',
    turnId: 'pt-t1',
    answer: '',
    durationMs: 50,
    isAborted: false,
    reason: 'error',
  } as never)
  await flushAsync()
  expect(w.runs.some(r => r.argv[1] === 'cancel')).toBe(false)
  expect(w.promptSubmits).toHaveLength(0)

  // Now Turn 2 finishes with job.done and puppet-2's handback succeeds -> Turn 2 is NOT silenced!
  w.handbackCallHook = () => ({ result: 'ok', text: 'ok' })
  w.pushEvent({ type: 'job.done', job_id: 'job_turn_1', turn_id: 'turn_2', output_text: 'Turn 2 real completion' })
  await flushAsync()

  await drainTurnStep($, { agentId: 'puppet-2', turnId: 'pt-t2', index: 0 })
  const hb2 = await drainTurnStep($, { agentId: 'puppet-2', turnId: 'pt-t2', index: 1 })
  const hb2Tool = hb2.events.find(ev => ev.kind === 'tool') as { id: string }
  const hb2Input = (hb2.result.toolUses as Array<{ name: string; input: { message: string } }>)[0]!.input
  expect(hb2Input.message).toContain('Turn 2 real completion')

  await $.tool.call({ tool: 'SubagentHandback', agentId: 'puppet-2', tool_use_id: hb2Tool.id, message: hb2Input.message } as never)
  await $.turn.complete({
    agentId: 'puppet-2',
    turnId: 'pt-t2',
    answer: hb2Input.message,
    durationMs: 40,
    isAborted: false,
    reason: 'answer',
  } as never)

  expect(w.promptSubmits).toHaveLength(0)
  const okLogs = findLogRuns(w.runs, 'job_turn_1').filter(
    r => logFlag(r.argv, '--path') === 'puppet_handback' && logFlag(r.argv, '--outcome') === 'ok',
  )
  expect(okLogs).toHaveLength(1)

  await endSession($)
})
