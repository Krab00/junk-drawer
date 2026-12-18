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
  expect(w.opens[0]!.env).toEqual({ ASV_API_KEY: KEY, RELAY_API_KEY: KEY })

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
  expect(run1.argv[run1.argv.indexOf('--wire-mode') + 1]).toBe('chat_bridge')
  expect(run1.argv[run1.argv.indexOf('--max-concurrent') + 1]).toBe('8')
  expect(run1.argv).toContain('--read-only')
  expect(run1.argv[run1.argv.indexOf('--instructions') + 1]).toBe('Focus on sessions')
  expect(run1.argv.join(' ')).not.toContain(KEY)
  expect(run1.env).toEqual({ ASV_API_KEY: KEY, RELAY_API_KEY: KEY })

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
    base_url: 'https://llm.elibra.ai/v1',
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
  expect(run2.env).toEqual({ ASV_API_KEY: 'new-secret-xyz', RELAY_API_KEY: 'new-secret-xyz' })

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
  expect(docRun.env).toEqual({ ASV_API_KEY: KEY, RELAY_API_KEY: KEY })

  await endSession($)
})

test('AC2: session.end closes subscriber cleanly, drops late events, and allows fresh subscriber after /clear', OPTS, async ($, on) => {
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

  await endSession($, 'clear')
  expect(w.closedTokens).toHaveLength(1)
  expect(w.opens[0]!.closed).toBe(true)
  expect(w.statuses.at(-1)).toBeUndefined()

  // Late event for cleared session does not trigger wakeup.
  w.pushEvent({ type: 'job.done', job_id: 'job_clr_1', output_text: 'too late' }, 0)
  await flushAsync()
  expect(w.promptSubmits).toHaveLength(0)

  // New job after /clear opens a fresh subscriber cleanly.
  await callTool($, 'WorkerStart', { prompt: 'After clear' })
  expect(w.opens).toHaveLength(2)
  expect(w.opens[1]!.closed).toBe(false)

  w.pushEvent({ type: 'job.done', job_id: 'job_clr_2', output_text: 'fresh session done' }, 1)
  await flushAsync()
  expect(w.promptSubmits).toHaveLength(1)
  expect(w.promptSubmits[0]!.text).toContain('fresh session done')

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
