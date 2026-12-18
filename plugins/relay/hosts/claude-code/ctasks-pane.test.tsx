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
