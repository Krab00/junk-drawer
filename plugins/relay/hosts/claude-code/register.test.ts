import { expect, test } from 'claude-code/testing'
import {
  BASE,
  KEY,
  MODEL,
  OPTS,
  PLUGIN_ROOT,
  RELAYCTL,
  SESSION_CWD,
  SESSION_ID,
  callTool,
  endSession,
  flushAsync,
  startSession,
  world,
} from './test-world'

const parseResult = (r: { result?: string; deny?: string }) => {
  expect(r.deny).toBeUndefined()
  return JSON.parse(r.result!) as Record<string, unknown>
}

test('AC1: session.start registers WorkerStart, WorkerSend, WorkerStatus, WorkerCancel, WorkerDoctor with isConcurrencySafe: true', OPTS, async ($, on) => {
  const w = world(on)
  await startSession($)

  expect(w.registered.map(r => r.name)).toEqual([
    'WorkerStart',
    'WorkerSend',
    'WorkerStatus',
    'WorkerCancel',
    'WorkerDoctor',
  ])

  for (const r of w.registered) {
    expect(r.isConcurrencySafe).toBe(true)
    expect(r.isDeferred).toBe(false)
    expect(typeof r.description).toBe('string')
    expect((r.description as string).length).toBeGreaterThan(10)
    expect(r.description as string).not.toContain(KEY)
  }

  const byName = Object.fromEntries(w.registered.map(r => [r.name, r]))
  expect(byName.WorkerStatus!.isReadOnly).toBe(true)
  expect(byName.WorkerDoctor!.isReadOnly).toBe(true)
  expect(byName.WorkerStart!.isDestructive).toBe(true)
  expect(byName.WorkerStart!.runsCode).toBe(true)
  expect((byName.WorkerStart!.inputSchema as { required: string[] }).required).toEqual(['prompt'])
  expect((byName.WorkerSend!.inputSchema as { required: string[] }).required).toEqual(['job_id', 'message'])
  expect((byName.WorkerCancel!.inputSchema as { required: string[] }).required).toEqual(['job_id'])
})

test('AC2: WorkerStart is non-blocking, runs concurrently, shares one subscriber, passes caller_host/cwd/userConfig, and never leaks api_key in argv', OPTS, async ($, on) => {
  const w = world(on)
  let inFlight = 0
  let peakInFlight = 0
  let releaseGate!: () => void
  const gate = new Promise<void>(resolve => { releaseGate = resolve })

  w.exec = async (argv) => {
    if (argv[1] === 'start') {
      inFlight += 1
      peakInFlight = Math.max(peakInFlight, inFlight)
      if (inFlight === 2) releaseGate()
      await gate
      inFlight -= 1
      const prompt = argv[argv.indexOf('--prompt') + 1]
      const isFirst = prompt === 'Audit auth'
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          job_id: isFirst ? 'job_1' : 'job_2',
          thread_id: isFirst ? 'thr_1' : 'thr_2',
          status: isFirst ? 'running' : 'queued',
        }),
        stderr: '',
      }
    }
    return { exitCode: 0, stdout: '{}', stderr: '' }
  }

  await startSession($)

  // Launch two concurrent WorkerStart calls in one turn while jobs remain active asynchronously.
  const [r1, r2] = await Promise.all([
    callTool($, 'WorkerStart', {
      prompt: 'Audit auth',
      cwd: 'sub/dir',
      read_only: true,
      instructions: 'Focus on sessions',
    }),
    callTool($, 'WorkerStart', {
      prompt: 'Check bridge',
      model: 'custom-model',
      base_url: 'https://override.example.invalid/v1/',
      wire_mode: 'responses',
      max_concurrent: 4,
    }),
  ])

  expect(peakInFlight).toBe(2)
  expect(parseResult(r1)).toEqual({ job_id: 'job_1', thread_id: 'thr_1', status: 'running' })
  expect(parseResult(r2)).toEqual({ job_id: 'job_2', thread_id: 'thr_2', status: 'queued' })

  // Only one subscriber process is opened for the session and remains open while jobs run asynchronously.
  expect(w.opens).toHaveLength(1)
  expect(w.opens[0]!.closed).toBe(false)
  expect(w.opens[0]!.argv).toEqual([RELAYCTL, 'subscribe'])
  expect(w.opens[0]!.env).toEqual({ RELAY_API_KEY: KEY, RELAY_BASE_URL: BASE })

  expect(w.runs).toHaveLength(2)
  const run1 = w.runs.find(r => r.argv.includes('Audit auth'))!
  expect(run1.argv[0]).toBe(RELAYCTL)
  expect(run1.argv[1]).toBe('start')
  expect(run1.argv).toContain('--caller-host')
  expect(run1.argv[run1.argv.indexOf('--caller-host') + 1]).toBe('claude-code')
  expect(run1.argv[run1.argv.indexOf('--cwd') + 1]).toBe(`${SESSION_CWD}/sub/dir`)
  expect(run1.argv[run1.argv.indexOf('--caller') + 1]).toBe(`cc:${SESSION_ID}`)
  expect(run1.argv[run1.argv.indexOf('--base-url') + 1]).toBe(BASE)
  expect(run1.argv[run1.argv.indexOf('--model') + 1]).toBe(MODEL)
  // Uncustomized manifest defaults (chat_bridge, 8) are omitted so ~/.junk-drawer/relay/config.json is never clobbered.
  expect(run1.argv).not.toContain('--wire-mode')
  expect(run1.argv).not.toContain('--max-concurrent')
  expect(run1.argv).toContain('--read-only')
  expect(run1.argv[run1.argv.indexOf('--instructions') + 1]).toBe('Focus on sessions')
  expect(run1.argv.join(' ')).not.toContain(KEY)
  expect(run1.env).toEqual({ RELAY_API_KEY: KEY, RELAY_BASE_URL: BASE })

  const run2 = w.runs.find(r => r.argv.includes('Check bridge'))!
  expect(run2.argv[run2.argv.indexOf('--base-url') + 1]).toBe('https://override.example.invalid/v1')
  expect(run2.argv[run2.argv.indexOf('--model') + 1]).toBe('custom-model')
  expect(run2.argv[run2.argv.indexOf('--wire-mode') + 1]).toBe('responses')
  expect(run2.argv[run2.argv.indexOf('--max-concurrent') + 1]).toBe('4')
  expect(run2.argv.join(' ')).not.toContain(KEY)

  // Live UI reflects both active jobs immediately without blocking.
  expect(w.statuses.at(-1)).toContain('2 active, 1 queued')

  await endSession($)
})

test('AC2: resolves bin/relayctl fallback when skills/relay/bin/relayctl is absent, and honors env overrides when plugin defaults are unchanged', {
  options: {
    max_concurrent: 8,
    wire_mode: 'chat_bridge',
  },
}, async ($, on) => {
  const binPath = `${PLUGIN_ROOT}/bin/relayctl`
  const w = world(on, {
    existingFiles: [binPath],
    env: {
      RELAY_BASE_URL: 'https://env.example.invalid/v1',
      RELAY_WIRE_MODE: 'responses',
      RELAY_MAX_CONCURRENT: '12',
    },
  })
  w.exec = () => ({ exitCode: 0, stdout: JSON.stringify({ job_id: 'job_env', thread_id: 'thr_env', status: 'running' }), stderr: '' })

  await startSession($)
  await callTool($, 'WorkerStart', { prompt: 'Run with env' })

  expect(w.opens[0]!.argv).toEqual([binPath, 'subscribe'])
  expect(w.opens[0]!.env).toBeUndefined()
  expect(w.runs[0]!.argv).not.toContain('--base-url')
  expect(w.runs[0]!.argv).not.toContain('--wire-mode')
  expect(w.runs[0]!.argv).not.toContain('--max-concurrent')

  // config.set updates override defaults and reject invalid values.
  const badUrl = await $.config.set({ key: 'relay.base_url', value: 'ftp://bad.example.invalid' })
  expect('deny' in badUrl && badUrl.deny).toContain('http://')
  const badConc = await $.config.set({ key: 'relay.max_concurrent', value: 99 })
  expect('deny' in badConc && badConc.deny).toContain('1 and 64')
  const badWire = await $.config.set({ key: 'relay.wire_mode', value: 'grpc' })
  expect('deny' in badWire && badWire.deny).toContain('chat_bridge')

  await $.config.set({ key: 'relay.base_url', value: 'https://cfgset.example.invalid/v1/' })
  await $.config.set({ key: 'relay.api_key', value: 'new-secret-xyz' })
  await $.config.set({ key: 'relay.model', value: 'model-v2' })
  await $.config.set({ key: 'relay.max_concurrent', value: 3 })
  await $.config.set({ key: 'relay.wire_mode', value: 'responses' })

  await callTool($, 'WorkerStart', { prompt: 'Run after config.set' })
  const run2 = w.runs[1]!
  expect(run2.argv[run2.argv.indexOf('--base-url') + 1]).toBe('https://cfgset.example.invalid/v1')
  expect(run2.argv[run2.argv.indexOf('--model') + 1]).toBe('model-v2')
  expect(run2.argv[run2.argv.indexOf('--max-concurrent') + 1]).toBe('3')
  expect(run2.argv[run2.argv.indexOf('--wire-mode') + 1]).toBe('responses')
  expect(run2.env).toEqual({ RELAY_API_KEY: 'new-secret-xyz', RELAY_BASE_URL: 'https://cfgset.example.invalid/v1' })

  await endSession($)
})

test('AC2: live $.ui.status progress, ask_boss wakeup, WorkerSend answer, and done wakeup for main-loop caller via $.prompt.submit({ wait: false })', OPTS, async ($, on) => {
  const w = world(on)
  w.exec = (argv) => {
    if (argv[1] === 'start') {
      return { exitCode: 0, stdout: JSON.stringify({ job_id: 'job_main_1', thread_id: 'thr_m1', status: 'running' }), stderr: '' }
    }
    if (argv[1] === 'send') {
      const msg = argv[argv.indexOf('--message') + 1]
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          job_id: 'job_main_1',
          thread_id: 'thr_m1',
          turn_id: 'turn_1',
          status: 'running',
          action: msg === 'Use Postgres' ? 'ask_boss_reply' : 'turn_steer',
        }),
        stderr: '',
      }
    }
    return { exitCode: 0, stdout: '{}', stderr: '' }
  }

  await startSession($)
  await callTool($, 'WorkerStart', { prompt: 'Build DB layer' })

  // Untracked job from another session must be ignored completely.
  w.pushEvent({ type: 'job.step', job_id: 'other_session_job', phase: 'started', step: 9, tool: 'Bash' })
  w.pushEvent({ type: 'job.done', job_id: 'other_session_job', output_text: 'foreign' })
  await flushAsync()
  expect(w.promptSubmits).toHaveLength(0)

  // Live step progress renders in $.ui.status (including split JSONL chunks, stderr noise, and base64 frames).
  w.pushRaw('{"type":"job.started","job_id":"job_main_1","thread_id":"thr_m1","turn_id":"turn_1"}\n{"type":"job.step","job_id":"job_main_1",')
  w.pushPieceStderr(`warn with ${KEY}\n`)
  w.pushBase64(btoa('"phase":"started","step":2,"item_type":"commandExecution","tool":"Bash"}\n'))
  await flushAsync()
  expect(w.statuses.at(-1)).toBe('1 active | job_main_1 step 2: Bash')
  expect(w.logs.some(l => l.text.includes('[redacted]') && !l.text.includes(KEY))).toBe(true)

  // Mid-turn steer via WorkerSend.
  const steerRes = await callTool($, 'WorkerSend', { job_id: 'job_main_1', message: '--strict-mode check' })
  expect(parseResult(steerRes).action).toBe('turn_steer')
  expect(w.runs.at(-1)!.argv).toEqual([RELAYCTL, 'send', '--job', 'job_main_1', '--message', '--strict-mode check'])

  // ask_boss pauses worker -> updates UI and wakes main loop via $.prompt.submit({ wait: false }).
  w.pushEvent({
    type: 'job.ask_boss',
    job_id: 'job_main_1',
    thread_id: 'thr_m1',
    turn_id: 'turn_1',
    call_id: 'call_boss_1',
    question: 'Which database engine?',
  })
  await flushAsync()

  expect(w.statuses.at(-1)).toBe('1 active, 1 waiting | job_main_1 ask_boss: Which database engine?')
  expect(w.promptSubmits).toHaveLength(1)
  expect(w.promptSubmits[0]!.wait).toBe(false)
  expect(w.promptSubmits[0]!.text).toContain('waiting_for_boss')
  expect(w.promptSubmits[0]!.text).toContain('Which database engine?')
  expect(w.promptSubmits[0]!.text).toContain('job_main_1')
  expect(w.sessionSends).toHaveLength(0)

  // Answer ask_boss via WorkerSend -> resumes running -> completes with job.done.
  const ansRes = await callTool($, 'WorkerSend', { job_id: 'job_main_1', message: 'Use Postgres' })
  expect(parseResult(ansRes).action).toBe('ask_boss_reply')
  expect(w.statuses.at(-1)).toBe('1 active | job_main_1 step 2')

  w.pushEvent({ type: 'job.resumed', job_id: 'job_main_1', thread_id: 'thr_m1', turn_id: 'turn_1', answer: 'Use Postgres' })
  w.pushEvent({
    type: 'job.done',
    job_id: 'job_main_1',
    thread_id: 'thr_m1',
    turn_id: 'turn_1',
    output_text: `Implemented Postgres schema (never leak ${KEY})`,
  })
  await flushAsync()

  // Status widget clears with undefined once all tracked jobs finish.
  expect(w.statuses.at(-1)).toBeUndefined()
  expect(w.promptSubmits).toHaveLength(2)
  expect(w.promptSubmits[1]!.wait).toBe(false)
  expect(w.promptSubmits[1]!.text).toContain('status: done')
  expect(w.promptSubmits[1]!.text).toContain('Implemented Postgres schema')
  expect(w.promptSubmits[1]!.text).not.toContain(KEY)
  expect(w.promptSubmits[1]!.text).toContain('[redacted]')

  await endSession($)
})

test('AC2: subagent caller receives ask_boss and completion via $.session.send({ to: { agentId } }), with main fallback if unreachable', OPTS, async ($, on) => {
  const w = world(on)
  let seq = 0
  w.exec = (argv) => {
    if (argv[1] === 'start') {
      seq += 1
      return { exitCode: 0, stdout: JSON.stringify({ job_id: `job_sub_${seq}`, thread_id: `thr_s${seq}`, status: 'running' }), stderr: '' }
    }
    if (argv[1] === 'send') {
      const jobId = argv[argv.indexOf('--job') + 1]
      return {
        exitCode: 0,
        stdout: JSON.stringify({ job_id: jobId, thread_id: 'thr_s1', turn_id: 'turn_1', status: 'running', action: 'ask_boss_reply' }),
        stderr: '',
      }
    }
    return { exitCode: 0, stdout: '{}', stderr: '' }
  }

  await startSession($)

  // Subagent calls WorkerStart -> callerAgentId = 'sub-agent-A'
  await callTool($, 'WorkerStart', { prompt: 'Subagent task 1' }, { agentId: 'sub-agent-A' })
  expect(w.runs[0]!.argv[w.runs[0]!.argv.indexOf('--caller') + 1]).toBe(`cc:${SESSION_ID}:sub-agent-A`)

  w.pushEvent({
    type: 'job.ask_boss',
    job_id: 'job_sub_1',
    thread_id: 'thr_s1',
    turn_id: 'turn_1',
    call_id: 'boss_sub_1',
    question: 'Keep old API?',
  })
  await flushAsync()

  expect(w.sessionSends).toHaveLength(1)
  expect(w.sessionSends[0]!.to).toBe('sub-agent-A')
  expect(w.sessionSends[0]!.text).toContain('Keep old API?')
  expect(w.promptSubmits).toHaveLength(0)

  // Subagent answers ask_boss, then job completes -> wakes subagent again.
  await callTool($, 'WorkerSend', { job_id: 'job_sub_1', message: 'Yes' }, { agentId: 'sub-agent-A' })
  w.pushEvent({
    type: 'job.done',
    job_id: 'job_sub_1',
    thread_id: 'thr_s1',
    turn_id: 'turn_1',
    output_text: 'Kept old API',
  })
  await flushAsync()

  expect(w.sessionSends).toHaveLength(2)
  expect(w.sessionSends[1]!.to).toBe('sub-agent-A')
  expect(w.sessionSends[1]!.text).toContain('Kept old API')
  expect(w.promptSubmits).toHaveLength(0)

  // Subagent B becomes unreachable before completion -> falls back to main $.prompt.submit({ wait: false }).
  await callTool($, 'WorkerStart', { prompt: 'Subagent task 2' }, { agentId: 'sub-agent-B' })
  w.sessionSendResult = (to) => (to === 'sub-agent-B' ? { isDelivered: false, reason: 'agent finished' } : { isDelivered: true })
  w.pushEvent({
    type: 'job.failed',
    job_id: 'job_sub_2',
    thread_id: 'thr_s2',
    turn_id: 'turn_2',
    error: `Upstream error with ${KEY}`,
  })
  await flushAsync()

  expect(w.sessionSends).toHaveLength(3)
  expect(w.promptSubmits).toHaveLength(1)
  expect(w.promptSubmits[0]!.wait).toBe(false)
  expect(w.promptSubmits[0]!.text).toContain('sub-agent-B unreachable: agent finished')
  expect(w.promptSubmits[0]!.text).toContain('[redacted]')
  expect(w.promptSubmits[0]!.text).not.toContain(KEY)

  await endSession($)
})

test('AC2: WorkerSend follow-up turn resets wake state; WorkerStatus, WorkerCancel, WorkerDoctor, and external cancel work properly', OPTS, async ($, on) => {
  const w = world(on)
  w.exec = (argv) => {
    const cmd = argv[1]
    if (cmd === 'start') {
      return { exitCode: 0, stdout: JSON.stringify({ job_id: 'job_f1', thread_id: 'thr_f1', status: 'running' }), stderr: '' }
    }
    if (cmd === 'send') {
      return { exitCode: 0, stdout: JSON.stringify({ job_id: 'job_f1', thread_id: 'thr_f1', turn_id: 'turn_2', status: 'running', action: 'turn_followup' }), stderr: '' }
    }
    if (cmd === 'status') {
      if (argv.includes('--job')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ job_id: 'job_f1', thread_id: 'thr_f1', status: 'running', steps: 5, active_tool: 'Read' }),
          stderr: '',
        }
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          jobs: [{ job_id: 'job_f1', thread_id: 'thr_f1', status: 'running', steps: 4, active_tool: 'Edit' }],
          active_count: 1,
        }),
        stderr: '',
      }
    }
    if (cmd === 'cancel') {
      return { exitCode: 0, stdout: JSON.stringify({ job_id: 'job_f1', status: 'cancelled' }), stderr: '' }
    }
    if (cmd === 'doctor') {
      // Simulate doctor returning exitCode 1 when probe fails while still printing diagnostic JSON.
      return {
        exitCode: 1,
        stdout: JSON.stringify({ ok: false, node: { ok: true }, codex: { ok: true }, daemon: { reachable: true }, probe: { ok: false, status: 401 } }),
        stderr: '',
      }
    }
    return { exitCode: 0, stdout: '{}', stderr: '' }
  }

  await startSession($)
  await callTool($, 'WorkerStart', { prompt: 'Turn 1' })
  w.pushEvent({ type: 'job.done', job_id: 'job_f1', thread_id: 'thr_f1', turn_id: 'turn_1', output_text: 'Turn 1 done' })
  await flushAsync()
  expect(w.promptSubmits).toHaveLength(1)

  // Follow-up turn on finished thread -> next job.done must wake caller again.
  const follow = await callTool($, 'WorkerSend', { job_id: 'job_f1', message: 'Turn 2' })
  expect(parseResult(follow).action).toBe('turn_followup')

  const st = await callTool($, 'WorkerStatus', {})
  expect(parseResult(st).active_count).toBe(1)
  expect(w.statuses.at(-1)).toBe('1 active | job_f1 step 4: Edit')

  const stOne = await callTool($, 'WorkerStatus', { job_id: 'job_f1' })
  expect(parseResult(stOne).active_tool).toBe('Read')
  expect(w.statuses.at(-1)).toBe('1 active | job_f1 step 5: Read')

  w.pushEvent({ type: 'job.done', job_id: 'job_f1', thread_id: 'thr_f1', turn_id: 'turn_2', output_text: 'Turn 2 done' })
  await flushAsync()
  expect(w.promptSubmits).toHaveLength(2)
  expect(w.promptSubmits[1]!.text).toContain('Turn 2 done')

  // WorkerCancel marks cancelled locally -> suppresses redundant self-cancel wakeup, clears status.
  await callTool($, 'WorkerSend', { job_id: 'job_f1', message: 'Turn 3' })
  const cancelled = await callTool($, 'WorkerCancel', { job_id: 'job_f1' })
  expect(parseResult(cancelled).status).toBe('cancelled')
  expect(w.statuses.at(-1)).toBeUndefined()
  w.pushEvent({ type: 'job.cancelled', job_id: 'job_f1', thread_id: 'thr_f1' })
  await flushAsync()
  expect(w.promptSubmits).toHaveLength(2)

  // External cancel (without WorkerCancel) DOES wake the caller.
  await callTool($, 'WorkerSend', { job_id: 'job_f1', message: 'Turn 4' })
  w.pushEvent({ type: 'job.cancelled', job_id: 'job_f1', thread_id: 'thr_f1' })
  await flushAsync()
  expect(w.promptSubmits).toHaveLength(3)
  expect(w.promptSubmits[2]!.text).toContain('status: cancelled')

  // WorkerDoctor returns structured JSON even when exitCode === 1, without leaking api_key in argv.
  const doc = await callTool($, 'WorkerDoctor', { probe: true, no_spawn: true })
  const docJson = parseResult(doc)
  expect(docJson.ok).toBe(false)
  expect((docJson.probe as { status: number }).status).toBe(401)
  const docRun = w.runs.at(-1)!
  expect(docRun.argv).toContain('doctor')
  expect(docRun.argv).toContain('--probe')
  expect(docRun.argv).toContain('--no-spawn')
  expect(docRun.argv.join(' ')).not.toContain(KEY)
  expect(docRun.env).toEqual({ RELAY_API_KEY: KEY, RELAY_BASE_URL: BASE })

  await endSession($)
})

test('AC2: session.end keeps subscriber and active jobs alive on /clear and /resume, and tears down cleanly on real exit', OPTS, async ($, on) => {
  const w = world(on)
  let seq = 0
  w.exec = (argv) => {
    if (argv[1] === 'start') {
      seq += 1
      return { exitCode: 0, stdout: JSON.stringify({ job_id: `job_clr_${seq}`, thread_id: `thr_${seq}`, status: 'running' }), stderr: '' }
    }
    return { exitCode: 0, stdout: '{}', stderr: '' }
  }

  await startSession($)
  await callTool($, 'WorkerStart', { prompt: 'Before clear' })
  expect(w.opens).toHaveLength(1)
  expect(w.opens[0]!.closed).toBe(false)

  // /clear (e.g. /junkd:ahandoff context rotation) must NOT kill subscriber or drop active tracked jobs.
  await endSession($, 'clear')
  expect(w.closedTokens).toHaveLength(0)
  expect(w.opens[0]!.closed).toBe(false)
  expect(w.statuses.at(-1)).toContain('1 active')

  // /resume must also preserve subscriber and active tracked jobs.
  await $.session.end({ sessionId: SESSION_ID, reason: 'resume' } as never)
  expect(w.closedTokens).toHaveLength(0)
  expect(w.opens[0]!.closed).toBe(false)
  expect(w.statuses.at(-1)).toContain('1 active')

  // Completion after /clear + /resume still wakes the rotated session on the same subscriber.
  w.pushEvent({ type: 'job.done', job_id: 'job_clr_1', output_text: 'survived clear and resume' }, 0)
  await flushAsync()
  expect(w.promptSubmits).toHaveLength(1)
  expect(w.promptSubmits[0]!.text).toContain('survived clear and resume')

  // Real session exit (prompt_input_exit / other) tears down subscriber, clears tracking, and drops late events.
  await callTool($, 'WorkerStart', { prompt: 'Before real exit' })
  expect(w.opens).toHaveLength(1)
  await $.session.end({ sessionId: SESSION_ID, reason: 'other' } as never)
  expect(w.closedTokens).toHaveLength(1)
  expect(w.opens[0]!.closed).toBe(true)
  expect(w.statuses.at(-1)).toBeUndefined()

  w.pushEvent({ type: 'job.done', job_id: 'job_clr_2', output_text: 'too late after exit' }, 0)
  await flushAsync()
  expect(w.promptSubmits).toHaveLength(1)

  // Starting a job after a real exit opens a fresh subscriber cleanly.
  await callTool($, 'WorkerStart', { prompt: 'Fresh after exit' })
  expect(w.opens).toHaveLength(2)
  expect(w.opens[1]!.closed).toBe(false)

  w.pushEvent({ type: 'job.done', job_id: 'job_clr_3', output_text: 'fresh session done' }, 1)
  await flushAsync()
  expect(w.promptSubmits).toHaveLength(2)
  expect(w.promptSubmits[1]!.text).toContain('fresh session done')

  await endSession($)
})

test('AC2: unexpected subscribe exit reconciles active jobs via status and delivers wakeup without losing events', OPTS, async ($, on) => {
  const w = world(on)
  w.exec = (argv) => {
    if (argv[1] === 'start') {
      return { exitCode: 0, stdout: JSON.stringify({ job_id: 'job_rec_1', thread_id: 'thr_r1', status: 'running' }), stderr: '' }
    }
    if (argv[1] === 'status') {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          jobs: [{ job_id: 'job_rec_1', thread_id: 'thr_r1', status: 'done', output_text: 'Recovered via status' }],
        }),
        stderr: '',
      }
    }
    return { exitCode: 0, stdout: '{}', stderr: '' }
  }

  await startSession($)
  await callTool($, 'WorkerStart', { prompt: 'Work across drop' })

  // Simulate relayctl subscribe exiting prematurely while job_rec_1 was still marked running.
  w.endStream(1, null, 0)
  await flushAsync()

  expect(w.runs.some(r => r.argv[1] === 'status')).toBe(true)
  expect(w.promptSubmits).toHaveLength(1)
  expect(w.promptSubmits[0]!.wait).toBe(false)
  expect(w.promptSubmits[0]!.text).toContain('Recovered via status')
  expect(w.statuses.at(-1)).toBeUndefined()

  await endSession($)
})

test('AC2: invalid config or relayctl error returns redacted { deny }', OPTS, async ($, on) => {
  const w = world(on)
  w.exec = () => ({ exitCode: 1, stdout: '', stderr: `auth failed for ${KEY}` })
  await startSession($)

  const errRes = await callTool($, 'WorkerStart', { prompt: 'Fail nicely' })
  expect(errRes.deny).toContain('auth failed')
  expect(errRes.deny).toContain('[redacted]')
  expect(errRes.deny).not.toContain(KEY)

  const badOverride = await callTool($, 'WorkerStart', { prompt: 'Bad URL', base_url: 'not-a-url' })
  expect(badOverride.deny).toContain('invalid base_url')

  const emptyPrompt = await callTool($, 'WorkerStart', { prompt: '   ' })
  expect(emptyPrompt.deny).toContain('non-empty prompt')

  await endSession($)
})

test('AC2: invalid initial plugin options fail closed on WorkerStart and WorkerDoctor; http:// local base_url is accepted', {
  options: {
    base_url: 'ftp://bad-init.example.invalid/v1',
    wire_mode: 'chat_bridge',
    max_concurrent: 8,
  },
}, async ($, on) => {
  const w = world(on)
  w.exec = () => ({ exitCode: 0, stdout: JSON.stringify({ job_id: 'job_http', thread_id: 'thr_http', status: 'running' }), stderr: '' })
  await startSession($)

  const deniedStart = await callTool($, 'WorkerStart', { prompt: 'Should fail on initial bad url' })
  expect(deniedStart.deny).toContain('http:// or https://')
  const deniedDoc = await callTool($, 'WorkerDoctor', {})
  expect(deniedDoc.deny).toContain('http:// or https://')
  expect(w.runs).toHaveLength(0)

  await $.config.set({ key: 'relay.base_url', value: 'http://127.0.0.1:4000/v1/' })
  const okStart = await callTool($, 'WorkerStart', { prompt: 'Local HTTP bridge' })
  expect(parseResult(okStart).job_id).toBe('job_http')
  expect(w.runs[0]!.argv[w.runs[0]!.argv.indexOf('--base-url') + 1]).toBe('http://127.0.0.1:4000/v1')

  await endSession($)
})

test('RLY-06 BLOCKER 4: WorkerStart, WorkerSend, WorkerStatus, and WorkerCancel redact knownSecrets from userConfig, config.set, env, and config.json', OPTS, async ($, on) => {
  const ENV_RELAY_SECRET = 'env-relay-secret-888'
  const CFG_FILE_SECRET = 'cfg-file-secret-777'
  const SET_SECRET = 'config-set-secret-666'
  const cfgPath = '/tmp/relay-test-home/.junk-drawer/relay/config.json'

  const w = world(on, {
    existingFiles: [RELAYCTL, cfgPath],
    env: {
      HOME: '/tmp/relay-test-home',
      RELAY_API_KEY: ENV_RELAY_SECRET,
    },
  })
  on('fs.read', (_$, e) => {
    if (e.path === cfgPath) return { value: JSON.stringify({ api_key: CFG_FILE_SECRET }) }
    return { deny: 'ENOENT' } as never
  })

  w.exec = (argv) => {
    const cmd = argv[1]
    const leaked = `keys: ${KEY} ${ENV_RELAY_SECRET} ${CFG_FILE_SECRET} ${SET_SECRET}`
    if (cmd === 'start') {
      return { exitCode: 0, stdout: JSON.stringify({ job_id: 'job_sec_1', thread_id: 'thr_sec', status: 'running', note: leaked }), stderr: '' }
    }
    if (cmd === 'send') {
      return { exitCode: 0, stdout: JSON.stringify({ job_id: 'job_sec_1', status: 'running', action: 'turn_steer', echo: leaked }), stderr: '' }
    }
    if (cmd === 'status') {
      return { exitCode: 0, stdout: JSON.stringify({ job_id: 'job_sec_1', status: 'done', output_text: leaked }), stderr: '' }
    }
    if (cmd === 'cancel') {
      return { exitCode: 0, stdout: JSON.stringify({ job_id: 'job_sec_1', status: 'cancelled', detail: leaked }), stderr: '' }
    }
    return { exitCode: 0, stdout: '{}', stderr: '' }
  }

  await startSession($)
  await $.config.set({ key: 'relay.api_key', value: SET_SECRET })

  const allSecrets = [KEY, ENV_RELAY_SECRET, CFG_FILE_SECRET, SET_SECRET]
  const results = [
    await callTool($, 'WorkerStart', { prompt: 'Check secrets' }),
    await callTool($, 'WorkerSend', { job_id: 'job_sec_1', message: 'Steer check' }),
    await callTool($, 'WorkerStatus', { job_id: 'job_sec_1' }),
    await callTool($, 'WorkerCancel', { job_id: 'job_sec_1' }),
  ]

  for (const res of results) {
    expect(res.deny).toBeUndefined()
    expect(res.result).toContain('[redacted]')
    for (const secret of allSecrets) {
      expect(res.result).not.toContain(secret)
    }
  }

  await endSession($)
})

test('RLY-06 BLOCKER 5: unset base_url and uncustomized manifest defaults omit --base-url/--wire-mode/--max-concurrent even without env vars (preserving config.json), while customized values emit flags', {
  options: {
    max_concurrent: 8,
    wire_mode: 'chat_bridge',
  },
}, async ($, on) => {
  const w = world(on) // No env vars set!
  w.exec = (argv) => {
    if (argv[1] === 'doctor') return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
    return { exitCode: 0, stdout: JSON.stringify({ job_id: 'job_def', thread_id: 'thr_def', status: 'running' }), stderr: '' }
  }

  await startSession($)
  await callTool($, 'WorkerStart', { prompt: 'Respect config.json' })
  await callTool($, 'WorkerDoctor', {})

  for (const run of w.runs) {
    expect(run.argv).not.toContain('--base-url')
    expect(run.argv).not.toContain('--wire-mode')
    expect(run.argv).not.toContain('--max-concurrent')
  }

  // Once explicitly customized via config.set (even to a manifest-default value), flags ARE emitted.
  await $.config.set({ key: 'relay.base_url', value: 'https://custom.example.invalid/v1' })
  await $.config.set({ key: 'relay.wire_mode', value: 'chat_bridge' })
  await $.config.set({ key: 'relay.max_concurrent', value: 8 })
  await callTool($, 'WorkerStart', { prompt: 'Explicitly customized' })

  const customRun = w.runs.at(-1)!
  expect(customRun.argv[customRun.argv.indexOf('--base-url') + 1]).toBe('https://custom.example.invalid/v1')
  expect(customRun.argv[customRun.argv.indexOf('--wire-mode') + 1]).toBe('chat_bridge')
  expect(customRun.argv[customRun.argv.indexOf('--max-concurrent') + 1]).toBe('8')

  await endSession($)
})

test('RLY-06 MAJOR 4: fast events arriving before WorkerStart returns are buffered/replayed, and subscriber drop during start reconciles via status --job', OPTS, async ($, on) => {
  const w = world(on)
  let releaseStart1!: () => void
  const start1Gate = new Promise<void>(resolve => { releaseStart1 = resolve })
  let releaseStart2!: () => void
  const start2Gate = new Promise<void>(resolve => { releaseStart2 = resolve })

  w.exec = async (argv) => {
    if (argv[1] === 'start') {
      const prompt = argv[argv.indexOf('--prompt') + 1]
      if (prompt === 'Fast event job') {
        await start1Gate
        return { exitCode: 0, stdout: JSON.stringify({ job_id: 'job_fast_1', thread_id: 'thr_f1', status: 'running' }), stderr: '' }
      }
      await start2Gate
      return { exitCode: 0, stdout: JSON.stringify({ job_id: 'job_drop_2', thread_id: 'thr_d2', status: 'running' }), stderr: '' }
    }
    if (argv[1] === 'status' && argv.includes('--job') && argv.includes('job_drop_2')) {
      return { exitCode: 0, stdout: JSON.stringify({ job_id: 'job_drop_2', thread_id: 'thr_d2', status: 'done', output_text: 'Recovered after mid-start drop' }), stderr: '' }
    }
    return { exitCode: 0, stdout: '{}', stderr: '' }
  }

  await startSession($)

  // Case A: job.done arrives on live subscriber BEFORE relayctl start returns.
  const start1Promise = callTool($, 'WorkerStart', { prompt: 'Fast event job' })
  await flushAsync()
  w.pushEvent({ type: 'job.done', job_id: 'job_fast_1', thread_id: 'thr_f1', turn_id: 't1', output_text: 'Fast result!' }, 0)
  await flushAsync()
  releaseStart1()
  const r1 = await start1Promise
  await flushAsync()
  expect(parseResult(r1).job_id).toBe('job_fast_1')
  expect(w.promptSubmits).toHaveLength(1)
  expect(w.promptSubmits[0]!.text).toContain('Fast result!')

  // Case B: subscriber exits while relayctl start is in flight -> post-start ensureSubscriber + status --job recovers!
  const start2Promise = callTool($, 'WorkerStart', { prompt: 'Mid-start drop job' })
  await flushAsync()
  w.endStream(1, null, 0)
  await flushAsync()
  releaseStart2()
  const r2 = await start2Promise
  await flushAsync()
  expect(parseResult(r2).job_id).toBe('job_drop_2')
  expect(w.opens.length).toBeGreaterThanOrEqual(2)
  expect(w.runs.some(r => r.argv[1] === 'status' && r.argv.includes('--job') && r.argv.includes('job_drop_2'))).toBe(true)
  expect(w.promptSubmits).toHaveLength(2)
  expect(w.promptSubmits[1]!.text).toContain('Recovered after mid-start drop')

  await endSession($)
})

test('RLY-06 MAJOR 5: vanished jobs on relayd restart transition to failed with wakeup, and stderr-only exits do not loop infinitely', OPTS, async ($, on) => {
  const w = world(on)
  w.exec = (argv) => {
    if (argv[1] === 'start') {
      return { exitCode: 0, stdout: JSON.stringify({ job_id: 'job_vanish_1', thread_id: 'thr_v1', status: 'running' }), stderr: '' }
    }
    if (argv[1] === 'status') {
      // Simulate relayd restarted: status succeeds with empty jobs list.
      return { exitCode: 0, stdout: JSON.stringify({ jobs: [] }), stderr: '' }
    }
    return { exitCode: 0, stdout: '{}', stderr: '' }
  }

  await startSession($)
  await callTool($, 'WorkerStart', { prompt: 'Job lost on daemon restart' })
  expect(w.statuses.at(-1)).toContain('1 active')

  w.endStream(1, null, 0)
  await flushAsync()

  expect(w.statuses.at(-1)).toBeUndefined()
  expect(w.promptSubmits).toHaveLength(1)
  expect(w.promptSubmits[0]!.text).toContain('status: failed')
  expect(w.promptSubmits[0]!.text).toContain('relayd restarted or job lost')

  await endSession($)
})

test('RLY-06 MAJOR 5: repeated stderr exits exhaust reconnect budget and emit visible failure notice instead of infinite loop', OPTS, async ($, on) => {
  const w = world(on)
  on('clock.sleep', () => ({ value: undefined }))
  w.exec = (argv) => {
    if (argv[1] === 'start') {
      return { exitCode: 0, stdout: JSON.stringify({ job_id: 'job_stderr_1', thread_id: 'thr_se1', status: 'running' }), stderr: '' }
    }
    if (argv[1] === 'status') {
      // Job still reported running so reconnect attempts proceed.
      return { exitCode: 0, stdout: JSON.stringify({ jobs: [{ job_id: 'job_stderr_1', status: 'running' }] }), stderr: '' }
    }
    return { exitCode: 0, stdout: '{}', stderr: '' }
  }

  await startSession($)
  await callTool($, 'WorkerStart', { prompt: 'Stderr loop check' })

  // Push stderr + exit on initial stream and on each of the 3 reconnects (4 total streams).
  for (let idx = 0; idx < 4; idx += 1) {
    await flushAsync()
    w.pushPieceStderr(`subscribe error #${idx}\n`, idx)
    w.endStream(1, null, idx)
  }
  await flushAsync(20)

  // Initial open + 3 reconnect opens = 4 total (bounded, never infinite).
  expect(w.opens).toHaveLength(4)
  expect(w.promptSubmits.some(p => p.text.includes('Event subscriber disconnected') && p.text.includes('job_stderr_1'))).toBe(true)

  await endSession($)
})

test('RLY-06 MAJOR 6: deliverWakeup catches fallback submit errors, deduplicates ask_boss via pending_call_id, and retries after drop', OPTS, async ($, on) => {
  const w = world(on)
  let seq = 0
  w.exec = (argv) => {
    if (argv[1] === 'start') {
      seq += 1
      return { exitCode: 0, stdout: JSON.stringify({ job_id: `job_wk_${seq}`, thread_id: `thr_w${seq}`, status: 'running' }), stderr: '' }
    }
    if (argv[1] === 'status') {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          jobs: [
            {
              job_id: 'job_wk_2',
              thread_id: 'thr_w2',
              turn_id: 'turn_a',
              status: 'waiting_for_boss',
              pending_call_id: 'call_dedup_42',
              pending_question: 'Proceed?',
            },
            {
              job_id: 'job_wk_3',
              thread_id: 'thr_w3',
              turn_id: 'turn_b',
              status: 'done',
              output_text: 'Retryable done output',
            },
          ],
        }),
        stderr: '',
      }
    }
    return { exitCode: 0, stdout: '{}', stderr: '' }
  }

  await startSession($)

  // 1) Unreachable subagent whose fallback $.prompt.submit throws must NOT crash readSubscriberLoop.
  await callTool($, 'WorkerStart', { prompt: 'Subagent fallback throws' }, { agentId: 'dead-agent' })
  await callTool($, 'WorkerStart', { prompt: 'Ask boss dedup' })
  await callTool($, 'WorkerStart', { prompt: 'Drop then retry' })

  w.sessionSendResult = () => ({ isDelivered: false, reason: 'gone' })
  let submitAttempt = 0
  w.promptSubmitResult = (text) => {
    submitAttempt += 1
    if (text.includes('dead-agent')) throw new Error('prompt submit rejected')
    if (text.includes('Retryable done output') && submitAttempt <= 3) return { drop: 'session_busy' }
    return { text }
  }

  // Trigger unreachable subagent fallback throw -> loop must keep running!
  w.pushEvent({ type: 'job.failed', job_id: 'job_wk_1', thread_id: 'thr_w1', error: 'boom' }, 0)
  // Trigger ask_boss with call_id 'call_dedup_42' -> delivered once.
  w.pushEvent({ type: 'job.ask_boss', job_id: 'job_wk_2', thread_id: 'thr_w2', turn_id: 'turn_a', call_id: 'call_dedup_42', question: 'Proceed?' }, 0)
  // Trigger job_wk_3 done -> dropped first time!
  w.pushEvent({ type: 'job.done', job_id: 'job_wk_3', thread_id: 'thr_w3', turn_id: 'turn_b', output_text: 'Retryable done output' }, 0)
  await flushAsync()

  expect(w.promptSubmits.filter(p => p.text.includes('Proceed?'))).toHaveLength(1)
  expect(w.promptSubmits.filter(p => p.text.includes('Retryable done output'))).toHaveLength(1)
  expect(w.logs.some(l => l.text.includes('relay wakeup dropped: session_busy'))).toBe(true)

  // Now allow prompt.submit to succeed and simulate subscribe drop -> reconcile runs:
  // - job_wk_2 ask_boss has SAME pending_call_id 'call_dedup_42' -> MUST NOT duplicate!
  // - job_wk_3 was dropped earlier (lastWakeKey not committed) -> MUST retry and succeed!
  w.promptSubmitResult = (text) => ({ text })
  w.endStream(1, null, 0)
  await flushAsync()

  expect(w.promptSubmits.filter(p => p.text.includes('Proceed?'))).toHaveLength(1)
  expect(w.promptSubmits.filter(p => p.text.includes('Retryable done output'))).toHaveLength(2)

  await endSession($)
})

test('RLY-06 MAJOR 8 & MINOR 10: validates sandbox enum, rejects empty WorkerSend message, control chars, and non-string config.set values', OPTS, async ($, on) => {
  const w = world(on)
  w.exec = () => ({ exitCode: 0, stdout: JSON.stringify({ job_id: 'job_val', thread_id: 'thr_v', status: 'running' }), stderr: '' })
  await startSession($)

  const badSandbox = await callTool($, 'WorkerStart', { prompt: 'Test', sandbox: 'unrestricted' })
  expect(badSandbox.deny).toContain('sandbox must be one of')

  const badSandboxType = await callTool($, 'WorkerStart', { prompt: 'Test', sandbox: 123 })
  expect(badSandboxType.deny).toContain('sandbox must be one of')

  const okSandbox = await callTool($, 'WorkerStart', { prompt: 'Valid sandbox', sandbox: 'read-only' })
  expect(parseResult(okSandbox).job_id).toBe('job_val')
  expect(w.runs.at(-1)!.argv).toContain('--sandbox')
  expect(w.runs.at(-1)!.argv[w.runs.at(-1)!.argv.indexOf('--sandbox') + 1]).toBe('read-only')

  const emptySend = await callTool($, 'WorkerSend', { job_id: 'job_val', message: '' })
  expect(emptySend.deny).toContain('non-empty message')
  const wsSend = await callTool($, 'WorkerSend', { job_id: 'job_val', message: '   ' })
  expect(wsSend.deny).toContain('non-empty message')

  const crlfUrl = await callTool($, 'WorkerStart', { prompt: 'Bad URL', base_url: 'https://example.invalid/v1\r\nX-Inject: 1' })
  expect(crlfUrl.deny).toContain('control characters')
  const crlfModel = await callTool($, 'WorkerStart', { prompt: 'Bad model', model: 'gpt-5\nbad' })
  expect(crlfModel.deny).toContain('control characters')

  // config.set rejects non-string values and control characters.
  const nonStrUrl = await $.config.set({ key: 'relay.base_url', value: 123 as never })
  expect('deny' in nonStrUrl && nonStrUrl.deny).toContain('must be a string')
  const nonStrKey = await $.config.set({ key: 'relay.api_key', value: { bad: true } as never })
  expect('deny' in nonStrKey && nonStrKey.deny).toContain('must be a string')
  const nonStrModel = await $.config.set({ key: 'relay.model', value: 42 as never })
  expect('deny' in nonStrModel && nonStrModel.deny).toContain('must be a string')

  const ctrlUrl = await $.config.set({ key: 'relay.base_url', value: 'https://example.invalid/v1\0' })
  expect('deny' in ctrlUrl && ctrlUrl.deny).toContain('control characters')
  const ctrlKey = await $.config.set({ key: 'relay.api_key', value: 'sk-line1\nline2' })
  expect('deny' in ctrlKey && ctrlKey.deny).toContain('control characters')
  const ctrlModel = await $.config.set({ key: 'relay.model', value: 'm\r1' })
  expect('deny' in ctrlModel && ctrlModel.deny).toContain('control characters')

  await endSession($)
})

test('Multi-model catalog: session.start embeds models catalog into WorkerStart.description with zero subprocesses and no secret/URL leaks', OPTS, async ($, on) => {
  const cfgPath = '/tmp/relay-catalog-home/.junk-drawer/relay/config.json'
  const LOCAL_SECRET = 'local-profile-secret-4242'
  const LOCAL_URL = 'http://127.0.0.1:8000/v1'
  const CLOUD_URL = 'https://openrouter.ai/api/v1'

  const w = world(on, {
    existingFiles: [RELAYCTL, cfgPath],
    env: { HOME: '/tmp/relay-catalog-home' },
  })
  on('fs.read', (_$, e) => {
    if (e.path === cfgPath) {
      return {
        value: JSON.stringify({
          model: 'local',
          models: {
            [MODEL]: {
              description: 'Primary cloud coder',
            },
            local: {
              model: 'qwen-local-32b',
              description: 'Fast local GPU worker for scans',
              base_url: LOCAL_URL,
              api_key: LOCAL_SECRET,
              wire_mode: 'responses',
            },
            cloud: {
              model: 'openrouter/coder-pro',
              description: 'Remote high-reasoning model',
              base_url: CLOUD_URL,
              api_key_file: '~/.keys/cloud.key',
            },
            invalid_missing_desc: {
              model: 'ignored-model',
            },
          },
        }),
      }
    }
    return { deny: 'ENOENT' } as never
  })

  await startSession($)

  // ZERO subprocesses spawned during session.start!
  expect(w.runs).toHaveLength(0)

  const ws = w.registered.find(r => r.name === 'WorkerStart')!
  const desc = ws.description as string
  expect(desc).toContain('Configured relay models (pass `model` as alias or raw ID; default: ' + MODEL + '):')
  expect(desc).toContain(`- ${MODEL} (default): Primary cloud coder`)
  expect(desc).not.toContain(`[${MODEL}]`)
  expect(desc).toContain('- local [qwen-local-32b] (responses, custom endpoint): Fast local GPU worker for scans')
  expect(desc).toContain('- cloud [openrouter/coder-pro] (custom endpoint): Remote high-reasoning model')
  expect(desc).not.toContain('invalid_missing_desc')

  // Must NEVER leak secrets, raw base_url, api_key/api_key_file names, or uppercase KEY.
  expect(desc).not.toContain(KEY)
  expect(desc).not.toContain(LOCAL_SECRET)
  expect(desc).not.toContain(LOCAL_URL)
  expect(desc).not.toContain(CLOUD_URL)
  expect(desc).not.toContain('api_key')
  expect(desc).not.toContain('api_key_file')
  expect(desc).not.toContain('KEY')

  await endSession($)
})

test('RLY-10: reasoning_effort schema, config.set validation, model profile effort display, default omission, and per-call override', {
  options: {
    base_url: BASE,
    api_key: KEY,
    model: MODEL,
    reasoning_effort: 'medium',
  },
}, async ($, on) => {
  const cfgPath = '/tmp/relay-effort-home/.junk-drawer/relay/config.json'
  const w = world(on, {
    existingFiles: [RELAYCTL, cfgPath],
    env: { HOME: '/tmp/relay-effort-home' },
  })
  on('fs.read', (_$, e) => {
    if (e.path === cfgPath) {
      return {
        value: JSON.stringify({
          models: {
            deep: {
              model: 'raw-deep',
              description: 'Deep coder',
              reasoning_effort: 'high',
            },
            plain: {
              model: 'raw-plain',
              description: 'Plain coder',
            },
          },
        }),
      }
    }
    return { deny: 'ENOENT' } as never
  })

  let seq = 0
  w.exec = () => {
    seq += 1
    return {
      exitCode: 0,
      stdout: JSON.stringify({ job_id: `job_eff_${seq}`, thread_id: `thr_eff_${seq}`, status: 'running' }),
      stderr: '',
    }
  }

  await startSession($)

  const ws = w.registered.find(r => r.name === 'WorkerStart')!
  expect(ws.description).toContain('effort high')
  const schema = ws.inputSchema as { properties: Record<string, { enum?: string[] }> }
  expect(schema.properties.reasoning_effort?.enum).toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh'])

  // 1) Matched profile with reasoning_effort omits plugin default --reasoning-effort.
  await callTool($, 'WorkerStart', { prompt: 'Profile default', model: 'deep' })
  expect(w.runs[0]!.argv).not.toContain('--reasoning-effort')

  // 2) Profile without reasoning_effort forwards plugin default --reasoning-effort medium.
  await callTool($, 'WorkerStart', { prompt: 'Plugin default', model: 'plain' })
  expect(w.runs[1]!.argv[w.runs[1]!.argv.indexOf('--reasoning-effort') + 1]).toBe('medium')

  // 3) Explicit WorkerStart reasoning_effort overrides both profile and plugin default.
  await callTool($, 'WorkerStart', { prompt: 'Override effort', model: 'deep', reasoning_effort: 'xhigh' })
  expect(w.runs[2]!.argv[w.runs[2]!.argv.indexOf('--reasoning-effort') + 1]).toBe('xhigh')

  // 4) config.set relay.reasoning_effort validates and updates default.
  const badEff = await $.config.set({ key: 'relay.reasoning_effort', value: 'turbo' })
  expect('deny' in badEff && badEff.deny).toContain('none, minimal, low, medium, high, xhigh')
  await $.config.set({ key: 'relay.reasoning_effort', value: 'LOW' })
  await callTool($, 'WorkerStart', { prompt: 'After config.set', model: 'plain' })
  expect(w.runs[3]!.argv[w.runs[3]!.argv.indexOf('--reasoning-effort') + 1]).toBe('low')

  await endSession($)
})

test('Multi-model catalog: WorkerStart omits CC default --base-url/--wire-mode when selected profile defines overrides, while explicit WorkerStart overrides win', {
  options: {
    base_url: BASE,
    api_key: KEY,
    model: MODEL,
    max_concurrent: 8,
    wire_mode: 'responses',
  },
}, async ($, on) => {
  const cfgPath = '/tmp/relay-override-home/.junk-drawer/relay/config.json'
  const w = world(on, {
    existingFiles: [RELAYCTL, cfgPath],
    env: { HOME: '/tmp/relay-override-home' },
  })
  on('fs.read', (_$, e) => {
    if (e.path === cfgPath) {
      return {
        value: JSON.stringify({
          model: 'local',
          models: {
            local: {
              model: 'qwen-local-32b',
              description: 'Local GPU endpoint with chat_bridge',
              base_url: 'http://127.0.0.1:8000/v1',
              wire_mode: 'chat_bridge',
            },
            shared: {
              model: 'shared-coder-v1',
              description: 'Uses default endpoint and wire mode',
            },
          },
        }),
      }
    }
    return { deny: 'ENOENT' } as never
  })

  let seq = 0
  w.exec = () => {
    seq += 1
    return {
      exitCode: 0,
      stdout: JSON.stringify({ job_id: `job_mm_${seq}`, thread_id: `thr_mm_${seq}`, status: 'running' }),
      stderr: '',
    }
  }

  await startSession($)

  // 1) Selecting profile 'local' (defines base_url + wire_mode) omits CC default --base-url and --wire-mode.
  await callTool($, 'WorkerStart', { prompt: 'Run on local profile', model: 'local' })
  const localRun = w.runs[0]!
  expect(localRun.argv[localRun.argv.indexOf('--model') + 1]).toBe('local')
  expect(localRun.argv).not.toContain('--base-url')
  expect(localRun.argv).not.toContain('--wire-mode')

  // 2) Selecting profile 'shared' (no profile base_url/wire_mode) preserves CC default --base-url and --wire-mode.
  await callTool($, 'WorkerStart', { prompt: 'Run on shared profile', model: 'shared' })
  const sharedRun = w.runs[1]!
  expect(sharedRun.argv[sharedRun.argv.indexOf('--model') + 1]).toBe('shared')
  expect(sharedRun.argv[sharedRun.argv.indexOf('--base-url') + 1]).toBe(BASE)
  expect(sharedRun.argv[sharedRun.argv.indexOf('--wire-mode') + 1]).toBe('responses')

  // 3) Explicit WorkerStart base_url / wire_mode overrides STILL win over profile settings.
  await callTool($, 'WorkerStart', {
    prompt: 'Override local endpoint',
    model: 'local',
    base_url: 'https://override.example.com/v1',
    wire_mode: 'responses',
  })
  const overrideRun = w.runs[2]!
  expect(overrideRun.argv[overrideRun.argv.indexOf('--model') + 1]).toBe('local')
  expect(overrideRun.argv[overrideRun.argv.indexOf('--base-url') + 1]).toBe('https://override.example.com/v1')
  expect(overrideRun.argv[overrideRun.argv.indexOf('--wire-mode') + 1]).toBe('responses')

  await endSession($)
})

test('Multi-model catalog: per-model api_key and api_key_file in config.json are seeded into knownSecrets and redacted from tool output and errors', OPTS, async ($, on) => {
  const cfgPath = '/tmp/relay-permodel-sec/.junk-drawer/relay/config.json'
  const keyFilePath = '/tmp/relay-permodel-sec/.junk-drawer/relay/cloud.key'
  const LOCAL_KEY = 'local-model-secret-9090'
  const FILE_KEY = 'cloud-keyfile-secret-7171'

  const w = world(on, {
    existingFiles: [RELAYCTL, cfgPath, keyFilePath],
    env: { HOME: '/tmp/relay-permodel-sec' },
  })
  on('fs.read', (_$, e) => {
    if (e.path === cfgPath) {
      return {
        value: JSON.stringify({
          models: {
            local: {
              description: 'Local GPU worker',
              base_url: 'http://127.0.0.1:8000/v1',
              api_key: LOCAL_KEY,
            },
            cloud: {
              description: 'Cloud worker with key file',
              base_url: 'https://api.example.com/v1',
              api_key_file: 'cloud.key',
            },
          },
        }),
      }
    }
    if (e.path === keyFilePath) return { value: `${FILE_KEY}\n` }
    return { deny: 'ENOENT' } as never
  })

  let failNext = false
  w.exec = () => {
    if (failNext) {
      return { exitCode: 1, stdout: '', stderr: `upstream rejected ${LOCAL_KEY} and ${FILE_KEY}` }
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        job_id: 'job_psec_1',
        thread_id: 'thr_psec_1',
        status: 'running',
        debug_note: `leaked ${LOCAL_KEY} and ${FILE_KEY}`,
      }),
      stderr: '',
    }
  }

  await startSession($)

  const okRes = await callTool($, 'WorkerStart', { prompt: 'Test output redaction', model: 'local' })
  expect(okRes.deny).toBeUndefined()
  expect(okRes.result).toContain('[redacted]')
  expect(okRes.result).not.toContain(LOCAL_KEY)
  expect(okRes.result).not.toContain(FILE_KEY)

  failNext = true
  const errRes = await callTool($, 'WorkerStart', { prompt: 'Test error redaction', model: 'cloud' })
  expect(errRes.deny).toContain('[redacted]')
  expect(errRes.deny).not.toContain(LOCAL_KEY)
  expect(errRes.deny).not.toContain(FILE_KEY)

  await endSession($)
})

test('Multi-model catalog: invalid config.json fails open cleanly without breaking session.start or WorkerStart', OPTS, async ($, on) => {
  const cfgPath = '/tmp/relay-broken-cfg/.junk-drawer/relay/config.json'
  const w = world(on, {
    existingFiles: [RELAYCTL, cfgPath],
    env: { HOME: '/tmp/relay-broken-cfg' },
  })
  on('fs.read', (_$, e) => {
    if (e.path === cfgPath) return { value: '{not-valid-json' }
    return { deny: 'ENOENT' } as never
  })
  w.exec = () => ({
    exitCode: 0,
    stdout: JSON.stringify({ job_id: 'job_ok_1', thread_id: 'thr_ok_1', status: 'running' }),
    stderr: '',
  })

  await startSession($)
  expect(w.runs).toHaveLength(0)

  const ws = w.registered.find(r => r.name === 'WorkerStart')!
  expect(ws.description as string).not.toContain('Configured relay models')
  expect(ws.description as string).not.toContain('KEY')

  const res = await callTool($, 'WorkerStart', { prompt: 'Works with invalid config' })
  expect(parseResult(res).job_id).toBe('job_ok_1')
  expect(w.runs[0]!.argv[w.runs[0]!.argv.indexOf('--base-url') + 1]).toBe(BASE)

  await endSession($)
})

test('Multi-model catalog: relative RELAY_CONFIG resolves against session cwd and loads relative api_key_file safely', OPTS, async ($, on) => {
  const cfgPath = `${SESSION_CWD}/config.json`
  const keyFilePath = `${SESSION_CWD}/keys/rel.key`
  const REL_KEY = 'relative-keyfile-secret-5555'

  const w = world(on, {
    existingFiles: [RELAYCTL, cfgPath, keyFilePath],
    env: { RELAY_CONFIG: 'config.json' },
  })
  on('fs.read', (_$, e) => {
    if (e.path === cfgPath) {
      return {
        value: JSON.stringify({
          model: 'local',
          models: {
            local: {
              description: 'Relative config local worker',
              base_url: 'http://127.0.0.1:8000/v1',
              api_key_file: 'keys/rel.key',
            },
          },
        }),
      }
    }
    if (e.path === keyFilePath) return { value: `${REL_KEY}\n` }
    return { deny: 'ENOENT' } as never
  })
  w.exec = () => ({
    exitCode: 0,
    stdout: JSON.stringify({
      job_id: 'job_rel_1',
      thread_id: 'thr_rel_1',
      status: 'running',
      note: `should redact ${REL_KEY}`,
    }),
    stderr: '',
  })

  await startSession($)
  expect(w.runs).toHaveLength(0)

  const ws = w.registered.find(r => r.name === 'WorkerStart')!
  expect(ws.description as string).toContain('- local (custom endpoint): Relative config local worker')

  const res = await callTool($, 'WorkerStart', { prompt: 'Relative config start', model: 'local' })
  expect(res.deny).toBeUndefined()
  expect(res.result).toContain('[redacted]')
  expect(res.result).not.toContain(REL_KEY)
  expect(w.runs[0]!.argv).not.toContain('--base-url')

  await endSession($)
})

test('Multi-model catalog: RELAY_MODEL env is honored consistently in session.start, WorkerStart, and WorkerDoctor (passing matchedProfile)', {
  options: {
    base_url: BASE,
    api_key: KEY,
    max_concurrent: 8,
    wire_mode: 'responses',
  },
}, async ($, on) => {
  const cfgPath = '/tmp/relay-env-model/.junk-drawer/relay/config.json'
  const w = world(on, {
    existingFiles: [RELAYCTL, cfgPath],
    env: {
      HOME: '/tmp/relay-env-model',
      RELAY_MODEL: 'local',
    },
  })
  on('fs.read', (_$, e) => {
    if (e.path === cfgPath) {
      return {
        value: JSON.stringify({
          model: 'cloud',
          models: {
            cloud: {
              description: 'Default cloud model',
            },
            local: {
              model: 'qwen-local-32b',
              description: 'Local GPU worker via RELAY_MODEL',
              base_url: 'http://127.0.0.1:8000/v1',
              wire_mode: 'chat_bridge',
            },
          },
        }),
      }
    }
    return { deny: 'ENOENT' } as never
  })
  w.exec = (argv) => {
    if (argv[1] === 'doctor') {
      return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify({ job_id: 'job_envm_1', thread_id: 'thr_envm_1', status: 'running' }),
      stderr: '',
    }
  }

  await startSession($)
  expect(w.runs).toHaveLength(0)

  // session.start marks RELAY_MODEL ('local') as default when userConfig.model is unset.
  const ws = w.registered.find(r => r.name === 'WorkerStart')!
  expect(ws.description as string).toContain('default: local):')
  expect(ws.description as string).toContain('- local (default) [qwen-local-32b] (chat_bridge, custom endpoint): Local GPU worker via RELAY_MODEL')

  // WorkerStart without explicit model resolves RELAY_MODEL='local' profile -> omits CC default --base-url and --wire-mode.
  await callTool($, 'WorkerStart', { prompt: 'Use RELAY_MODEL profile' })
  const startRun = w.runs[0]!
  expect(startRun.argv).not.toContain('--base-url')
  expect(startRun.argv).not.toContain('--wire-mode')

  // WorkerDoctor also resolves RELAY_MODEL='local' profile -> omits CC default --base-url and --wire-mode.
  const docRes = await callTool($, 'WorkerDoctor', { probe: true })
  expect(parseResult(docRes).ok).toBe(true)
  const docRun = w.runs[1]!
  expect(docRun.argv[1]).toBe('doctor')
  expect(docRun.argv).toContain('--probe')
  expect(docRun.argv).not.toContain('--base-url')
  expect(docRun.argv).not.toContain('--wire-mode')

  await endSession($)
})

test('Multi-model catalog: rejects prototype-property model keys (__proto__/constructor/prototype) and guards toString lookups', OPTS, async ($, on) => {
  const cfgPath = '/tmp/relay-proto-guard/.junk-drawer/relay/config.json'
  const w = world(on, {
    existingFiles: [RELAYCTL, cfgPath],
    env: { HOME: '/tmp/relay-proto-guard' },
  })
  on('fs.read', (_$, e) => {
    if (e.path === cfgPath) {
      return {
        value: '{"models":{"__proto__":{"description":"proto attack","base_url":"http://127.0.0.1:9999/v1"},"constructor":{"description":"ctor attack","base_url":"http://127.0.0.1:9998/v1"},"prototype":{"description":"prototype attack"},"safe":{"description":"Safe model"}}}',
      }
    }
    return { deny: 'ENOENT' } as never
  })
  w.exec = () => ({
    exitCode: 0,
    stdout: JSON.stringify({ job_id: 'job_proto_1', thread_id: 'thr_proto_1', status: 'running' }),
    stderr: '',
  })

  await startSession($)
  const ws = w.registered.find(r => r.name === 'WorkerStart')!
  const desc = ws.description as string
  expect(desc).toContain('- safe: Safe model')
  expect(desc).not.toContain('proto attack')
  expect(desc).not.toContain('ctor attack')
  expect(desc).not.toContain('prototype attack')

  // Calling WorkerStart with prototype property names must never resolve to Object.prototype entries.
  const rToString = await callTool($, 'WorkerStart', { prompt: 'Test toString model', model: 'toString' })
  expect(parseResult(rToString).job_id).toBe('job_proto_1')
  expect(w.runs[0]!.argv[w.runs[0]!.argv.indexOf('--model') + 1]).toBe('toString')
  expect(w.runs[0]!.argv[w.runs[0]!.argv.indexOf('--base-url') + 1]).toBe(BASE)

  const rCtor = await callTool($, 'WorkerStart', { prompt: 'Test constructor model', model: 'constructor' })
  expect(parseResult(rCtor).job_id).toBe('job_proto_1')
  expect(w.runs[1]!.argv[w.runs[1]!.argv.indexOf('--model') + 1]).toBe('constructor')
  expect(w.runs[1]!.argv[w.runs[1]!.argv.indexOf('--base-url') + 1]).toBe(BASE)

  await endSession($)
})

test('Security 0.3.1: WorkerStart fails closed when read_only: true is combined with a non-read-only sandbox', OPTS, async ($, on) => {
  const w = world(on)
  w.exec = () => ({
    exitCode: 0,
    stdout: JSON.stringify({ job_id: 'job_ro_ok', thread_id: 'thr_ro_ok', status: 'running' }),
    stderr: '',
  })
  await startSession($)

  const dangerRes = await callTool($, 'WorkerStart', {
    prompt: 'hi',
    read_only: true,
    sandbox: 'danger-full-access',
  })
  expect(dangerRes.deny).toBe('relay WorkerStart: read_only cannot be combined with a non-read-only sandbox')

  const wsRes = await callTool($, 'WorkerStart', {
    prompt: 'hi',
    read_only: true,
    sandbox: 'workspace-write',
  })
  expect(wsRes.deny).toBe('relay WorkerStart: read_only cannot be combined with a non-read-only sandbox')

  // Neither conflicting call spawned relayctl or opened a subscriber.
  expect(w.runs).toHaveLength(0)
  expect(w.opens).toHaveLength(0)

  // read_only: true + sandbox: 'read-only' remains valid.
  const okRes = await callTool($, 'WorkerStart', {
    prompt: 'hi',
    read_only: true,
    sandbox: 'read-only',
  })
  expect(parseResult(okRes).job_id).toBe('job_ro_ok')
  expect(w.runs).toHaveLength(1)

  await endSession($)
})

test('Security 0.3.1: rejects embedded URL credentials without echoing secret and redacts cfgFlags deny errors', OPTS, async ($, on) => {
  const w = world(on)
  await startSession($)

  const credUrl = 'https://user:pass@api.example.com/v1'
  const wsCred = await callTool($, 'WorkerStart', { prompt: 'hi', base_url: credUrl })
  expect(wsCred.deny).toContain('embedded URL credentials are not allowed')
  expect(wsCred.deny).not.toContain('pass')
  expect(wsCred.deny).not.toContain('user:')

  const cfgCred = await $.config.set({ key: 'relay.base_url', value: credUrl })
  expect('deny' in cfgCred && cfgCred.deny).toContain('embedded URL credentials are not allowed')
  expect('deny' in cfgCred && cfgCred.deny).not.toContain('pass')

  // Malformed URL containing '@' must not echo raw credentials either.
  const badAtUrl = await callTool($, 'WorkerStart', { prompt: 'hi', base_url: 'not a url user:pass@api.example.com/v1' })
  expect(badAtUrl.deny).toContain('invalid base_url')
  expect(badAtUrl.deny).not.toContain('pass')
  expect(badAtUrl.deny).not.toContain('@')

  // Invalid base_url carrying a known secret is redacted in both WorkerStart and WorkerDoctor denies.
  const secretUrl = `not-a-url-${KEY}`
  const wsSec = await callTool($, 'WorkerStart', { prompt: 'hi', base_url: secretUrl })
  expect(wsSec.deny).toContain('[redacted]')
  expect(wsSec.deny).not.toContain(KEY)

  expect(w.runs).toHaveLength(0)
  await endSession($)
})

test('Security 0.3.1: WorkerDoctor redacts knownSecrets in cfgFlags deny errors', {
  options: {
    base_url: `not-a-url-${KEY}`,
    api_key: KEY,
  },
}, async ($, on) => {
  const w = world(on)
  await startSession($)

  const docDeny = await callTool($, 'WorkerDoctor', {})
  expect(docDeny.deny).toContain('[redacted]')
  expect(docDeny.deny).not.toContain(KEY)
  expect(w.runs).toHaveLength(0)

  await endSession($)
})

test('Security 0.3.1: short (1-3 char) top-level api_key and control-char key files do not corrupt tool output redaction', {
  options: {
    base_url: BASE,
    model: MODEL,
  },
}, async ($, on) => {
  const cfgPath = '/tmp/relay-short-key/.junk-drawer/relay/config.json'
  const badKeyFile = '/tmp/relay-short-key/.junk-drawer/relay/bad.key'
  const w = world(on, {
    existingFiles: [RELAYCTL, cfgPath, badKeyFile],
    env: { HOME: '/tmp/relay-short-key' },
  })
  on('fs.read', (_$, e) => {
    if (e.path === cfgPath) {
      return {
        value: JSON.stringify({
          api_key: 'a',
          api_key_file: 'bad.key',
        }),
      }
    }
    if (e.path === badKeyFile) {
      return { value: 'line1\nline2-secret-value\n' }
    }
    return { deny: 'ENOENT' } as never
  })
  w.exec = () => ({
    exitCode: 0,
    stdout: JSON.stringify({
      job_id: 'job_short_1',
      thread_id: 'thr_short_1',
      status: 'running',
      note: 'alpha beta gamma',
    }),
    stderr: '',
  })

  await startSession($)

  const res = await callTool($, 'WorkerStart', { prompt: 'Check short key' })
  const parsed = parseResult(res)
  expect(parsed.note).toBe('alpha beta gamma')
  expect(res.result).not.toContain('[redacted]')

  await endSession($)
})

test('Security 0.3.1: rejects ANSI/Unicode control chars, caps catalog description to 512 chars, and sanitizes multi-line RELAY_MODEL', {
  options: {
    base_url: BASE,
    api_key: KEY,
  },
}, async ($, on) => {
  const cfgPath = '/tmp/relay-ctrl-031/.junk-drawer/relay/config.json'
  const longDesc = 'x'.repeat(600)
  const w = world(on, {
    existingFiles: [RELAYCTL, cfgPath],
    env: {
      HOME: '/tmp/relay-ctrl-031',
      RELAY_MODEL: 'fast\n- injected: bad-line',
    },
  })
  on('fs.read', (_$, e) => {
    if (e.path === cfgPath) {
      return {
        value: JSON.stringify({
          model: 'catalog-default-model',
          models: {
            longdesc: {
              description: longDesc,
            },
            ansidesc: {
              description: 'bad \x1b[31mred\x1b[0m description',
            },
          },
        }),
      }
    }
    return { deny: 'ENOENT' } as never
  })
  w.exec = () => ({
    exitCode: 0,
    stdout: JSON.stringify({ job_id: 'job_ctrl_1', thread_id: 'thr_ctrl_1', status: 'running' }),
    stderr: '',
  })

  await startSession($)

  // Multi-line RELAY_MODEL is sanitized to a single line in WorkerStart.description,
  // ANSI-bearing description is skipped, and >512-char description is capped at 512 chars.
  const ws = w.registered.find(r => r.name === 'WorkerStart')!
  const desc = ws.description as string
  expect(desc).toContain('default: fast - injected: bad-line):')
  expect(desc).not.toContain('\n- injected:')
  expect(desc).not.toContain('ansidesc')
  const longLine = desc.split('\n').find(l => l.startsWith('- longdesc:'))!
  expect(longLine).toBe(`- longdesc: ${'x'.repeat(512)}`)

  // ANSI escape \x1b[31m and Unicode line separator \u2028 rejected in model and base_url.
  const ansiModel = await callTool($, 'WorkerStart', { prompt: 'hi', model: 'good\x1b[31mred' })
  expect(ansiModel.deny).toContain('control characters')
  const ansiUrl = await callTool($, 'WorkerStart', { prompt: 'hi', base_url: 'https://api.example.com/v1\x1b[31m' })
  expect(ansiUrl.deny).toContain('control characters')
  const u2028Model = await callTool($, 'WorkerStart', { prompt: 'hi', model: 'bad\u2028model' })
  expect(u2028Model.deny).toContain('control characters')

  await endSession($)
})

test('Security 0.3.1: initialModel falls back to catalog.defaultModel when res.data.model and other overrides are omitted', {
  options: {
    base_url: BASE,
    api_key: KEY,
  },
}, async ($, on) => {
  const cfgPath = '/tmp/relay-defmodel-031/.junk-drawer/relay/config.json'
  const w = world(on, {
    existingFiles: [RELAYCTL, cfgPath],
    env: { HOME: '/tmp/relay-defmodel-031' },
  })
  on('fs.read', (_$, e) => {
    if (e.path === cfgPath) {
      return {
        value: JSON.stringify({
          model: 'catalog-fallback-v1',
        }),
      }
    }
    return { deny: 'ENOENT' } as never
  })
  w.exec = () => ({
    exitCode: 0,
    stdout: JSON.stringify({ job_id: 'job_defm_1', thread_id: 'thr_defm_1', status: 'running' }),
    stderr: '',
  })

  await startSession($)

  const res = await callTool($, 'WorkerStart', { prompt: 'Run default model fallback' })
  expect(parseResult(res).job_id).toBe('job_defm_1')

  // Emit job.started -> appendStepLog records `started [${job.model || 'default'}]`, observable via mcp__relay__Next.
  w.pushEvent({ type: 'job.started', job_id: 'job_defm_1', thread_id: 'thr_defm_1' })
  await flushAsync()

  const nextRes = (await $.tool.call({ tool: 'mcp__relay__Next', id: 'job_defm_1', after: 0 } as never)) as { text?: string }
  expect(nextRes.text).toContain('started [catalog-fallback-v1]')

  await endSession($)
})

test('Security 0.3.1: child env pairs RELAY_BASE_URL with RELAY_API_KEY for origin-bound CC plugin auth, and omits RELAY_BASE_URL when unset', {
  options: {
    base_url: 'https://api.example.com/v1/',
    api_key: KEY,
  },
}, async ($, on) => {
  const w = world(on)
  w.exec = () => ({
    exitCode: 0,
    stdout: JSON.stringify({ job_id: 'job_env_pair', thread_id: 'thr_env_pair', status: 'running' }),
    stderr: '',
  })

  await startSession($)

  // With both relay.base_url and relay.api_key set, child env exports both (normalized without trailing slash).
  await callTool($, 'WorkerStart', { prompt: 'Check origin-bound child env' })
  expect(w.runs[0]!.env).toEqual({
    RELAY_API_KEY: KEY,
    RELAY_BASE_URL: 'https://api.example.com/v1',
  })

  // Even when WorkerStart overrides base_url to a different origin, child env keeps the plugin's RELAY_BASE_URL
  // so relayctl/config.mjs sees the origin mismatch and blocks forwarding RELAY_API_KEY.
  await callTool($, 'WorkerStart', {
    prompt: 'Override to different origin',
    base_url: 'https://override.example.invalid/v1',
  })
  expect(w.runs[1]!.argv[w.runs[1]!.argv.indexOf('--base-url') + 1]).toBe('https://override.example.invalid/v1')
  expect(w.runs[1]!.env).toEqual({
    RELAY_API_KEY: KEY,
    RELAY_BASE_URL: 'https://api.example.com/v1',
  })

  // Clearing relay.base_url via config.set omits RELAY_BASE_URL from child env while keeping RELAY_API_KEY.
  await $.config.set({ key: 'relay.base_url', value: '' })
  await callTool($, 'WorkerStart', { prompt: 'Cleared base_url' })
  expect(w.runs[2]!.env).toEqual({ RELAY_API_KEY: KEY })

  await endSession($)
})

test('Security 0.3.1: short (1-3 char) api_key in initial plugin options or config.set is not added to knownSecrets', {
  options: {
    base_url: BASE,
    api_key: 'ab',
  },
}, async ($, on) => {
  const w = world(on)
  w.exec = () => ({
    exitCode: 0,
    stdout: JSON.stringify({
      job_id: 'job_short_opt',
      thread_id: 'thr_short_opt',
      status: 'running',
      note: 'cab xyz',
    }),
    stderr: '',
  })

  await startSession($)
  await $.config.set({ key: 'relay.api_key', value: 'xyz' })

  const res = await callTool($, 'WorkerStart', { prompt: 'Check short option secrets' })
  expect(parseResult(res).note).toBe('cab xyz')
  expect(res.result).not.toContain('[redacted]')

  await endSession($)
})
