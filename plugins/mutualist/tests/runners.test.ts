import { expect, test } from 'claude-code/testing'
import { buildRunnerArgv, parseRunnerOutput, runCliRunner, validateRunnerArgs } from '../core/runners'
import type { Endpoint } from '../core/contract'
import { fakeDeps } from './fake-deps'

const OC_EP: Endpoint = { name: 'oc', baseUrl: '', apiKey: 'secret-oc-key', model: 'openai/gpt-4o', runner: 'opencode' }
const PI_EP: Endpoint = { name: 'pi', baseUrl: '', apiKey: 'secret-pi-key', model: 'sonnet', runner: 'pi' }

test('AC4 (D17): buildRunnerArgv passes -- before prompt for pi and places mode flags AFTER ep.args', () => {
  expect(buildRunnerArgv('opencode', OC_EP, { prompt: '-hello', cwd: '/proj', model: 'm1', mode: 'write' })).toEqual([
    'opencode', 'run', '--format', 'json', '--dir', '/proj', '-m', 'm1', '--auto', '--', '-hello',
  ])
  expect(buildRunnerArgv('opencode', { ...OC_EP, command: '/bin/oc', args: ['--variant', 'high'] }, {
    prompt: 'check', cwd: '/proj', model: 'm1', mode: 'read_only', sessionId: 'ses_1',
  })).toEqual([
    '/bin/oc', 'run', '--format', 'json', '--dir', '/proj', '-m', 'm1', '-s', 'ses_1', '--variant', 'high', '--agent', 'plan', '--', 'check',
  ])

  expect(buildRunnerArgv('pi', PI_EP, { prompt: '--help', cwd: '/proj', model: 'sonnet', mode: 'write' })).toEqual([
    'pi', '-p', '--mode', 'json', '--model', 'sonnet', '--', '--help',
  ])
  expect(buildRunnerArgv('pi', { ...PI_EP, command: '/bin/pi', args: ['--no-color'] }, {
    prompt: 'inspect', cwd: '/proj', model: 'sonnet', mode: 'read_only', sessionId: 'pi_ses_2',
  })).toEqual([
    '/bin/pi', '-p', '--mode', 'json', '--model', 'sonnet', '--session', 'pi_ses_2', '--no-color', '--tools', 'read,grep,find,ls', '--', 'inspect',
  ])
})

test('AC4 (D17): validateRunnerArgs rejects conflicting mode flags in ep.args when mode is read_only', () => {
  for (const flag of ['--auto', '--agent', '--agent=build', '--tools', '--tools=bash', '--dangerously-skip-permissions']) {
    expect(validateRunnerArgs('opencode', { ...OC_EP, args: [flag] }, 'read_only')).toBeDefined()
    expect(validateRunnerArgs('pi', { ...PI_EP, args: [flag] }, 'read_only')).toBeDefined()
  }
  expect(validateRunnerArgs('opencode', { ...OC_EP, args: ['--variant', 'high'] }, 'read_only')).toBeUndefined()
})

test('AC3: parseRunnerOutput handles opencode NDJSON, pi NDJSON, plain JSON, and non-JSON stdout', () => {
  const ocNdjson = [
    JSON.stringify({ type: 'step_start', sessionID: 'ses_abc', part: { id: 'p1' } }),
    JSON.stringify({ type: 'tool_use', sessionID: 'ses_abc', part: { tool: 'read' } }),
    JSON.stringify({ type: 'text', sessionID: 'ses_abc', part: { text: 'All checks passed.' } }),
    JSON.stringify({ type: 'step_finish', sessionID: 'ses_abc', part: { tokens: { input: 100, output: 25 } } }),
  ].join('\n')
  expect(parseRunnerOutput('opencode', ocNdjson)).toEqual({
    text: 'All checks passed.',
    sessionId: 'ses_abc',
    usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 },
    steps: 1,
  })

  const piNdjson = [
    JSON.stringify({ type: 'session', id: 'pi_99' }),
    JSON.stringify({ type: 'tool_execution_end', toolName: 'read' }),
    JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Done ' } }),
    JSON.stringify({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Done cleanly.' }],
        usage: { input: 50, output: 12, totalTokens: 62 },
      },
    }),
  ].join('\n')
  expect(parseRunnerOutput('pi', piNdjson)).toEqual({
    text: 'Done cleanly.',
    sessionId: 'pi_99',
    usage: { prompt_tokens: 50, completion_tokens: 12, total_tokens: 62 },
    steps: 1,
  })

  expect(parseRunnerOutput('opencode', 'plain stdout output\n')).toEqual({
    text: 'plain stdout output',
    steps: 0,
  })
})

test('AC4: runCliRunner gates via checkRunnerPermission, distinguishes pre-spawn vs post-start errors, and rejects truncated/empty stdout', async () => {
  const f = fakeDeps()
  const permChecks: { runner: string; argv: string[]; mode: string }[] = []
  f.deps.checkRunnerPermission = async (runner, argv, opts) => {
    permChecks.push({ runner, argv, mode: opts.mode })
    return { allowed: true }
  }
  const calls: { argv: string[]; cwd: string; timeoutMs: number }[] = []
  f.deps.execArgv = async (argv, opts) => {
    calls.push({ argv, ...opts })
    return {
      exitCode: 0,
      stdout: JSON.stringify({ type: 'text', sessionID: 's1', part: { text: 'leaked ' + OC_EP.apiKey + ' and extra-key-123' } }),
      stderr: '',
    }
  }
  const ok = await runCliRunner('opencode', OC_EP, { prompt: 'hi', cwd: '/proj', model: OC_EP.model, mode: 'read_only', conversationId: 'c1' }, f.deps, ['extra-key-123'])
  expect(permChecks).toHaveLength(1)
  expect('text' in ok).toBe(true)
  if ('text' in ok) {
    expect(ok.sessionId).toBe('s1')
    expect(ok.text).toBe('leaked [redacted] and [redacted]')
  }

  // Permission denial blocks spawn completely
  f.deps.checkRunnerPermission = async () => ({ allowed: false, reason: 'denied by policy' })
  let ranWhenDenied = false
  f.deps.execArgv = async () => { ranWhenDenied = true; return { exitCode: 0, stdout: 'ok', stderr: '' } }
  const denied = await runCliRunner('opencode', OC_EP, { prompt: 'hi', cwd: '/proj', model: OC_EP.model, mode: 'write', conversationId: 'c1' }, f.deps, [])
  expect(ranWhenDenied).toBe(false)
  expect('error' in denied && denied.spawned).toBe(false)
  expect('error' in denied && denied.error).toContain('denied by policy')

  // Truncated stdout -> error with spawned: true
  f.deps.checkRunnerPermission = async () => ({ allowed: true })
  f.deps.execArgv = async () => ({ exitCode: 0, stdout: 'partial...', stderr: '', stdoutTruncated: true })
  const trunc = await runCliRunner('opencode', OC_EP, { prompt: 'hi', cwd: '/proj', model: OC_EP.model, mode: 'write' }, f.deps, [])
  expect('error' in trunc && trunc.spawned).toBe(true)
  expect('error' in trunc && trunc.error).toContain('truncated')

  // Empty stdout -> error with spawned: true
  f.deps.execArgv = async () => ({ exitCode: 0, stdout: '   \n', stderr: '' })
  const empty = await runCliRunner('pi', PI_EP, { prompt: 'hi', cwd: '/proj', model: PI_EP.model, mode: 'write' }, f.deps, [])
  expect('error' in empty && empty.spawned).toBe(true)
  expect('error' in empty && empty.error).toContain('empty')

  // Pre-spawn ENOENT error -> spawned: false
  f.deps.execArgv = async () => ({ exitCode: -1, stdout: '', stderr: 'spawn opencode ENOENT', spawnError: true })
  const enoent = await runCliRunner('opencode', OC_EP, { prompt: 'hi', cwd: '/proj', model: OC_EP.model, mode: 'write' }, f.deps, [])
  expect('error' in enoent && enoent.spawned).toBe(false)

  // Non-zero exit scrubs secrets and sets spawned: true
  f.deps.execArgv = async () => ({ exitCode: 2, stdout: '', stderr: 'auth error: ' + OC_EP.apiKey })
  const fail = await runCliRunner('opencode', OC_EP, { prompt: 'hi', cwd: '/proj', model: OC_EP.model, mode: 'write' }, f.deps, [])
  expect('error' in fail && fail.spawned).toBe(true)
  if ('error' in fail) {
    expect(fail.error).toContain('exited with code 2')
    expect(fail.error).not.toContain(OC_EP.apiKey)
    expect(fail.error).toContain('[redacted]')
  }

  // Aborted signal sends no process call
  f.abort()
  let ranAfterAbort = false
  f.deps.execArgv = async () => { ranAfterAbort = true; return { exitCode: 0, stdout: '', stderr: '' } }
  const aborted = await runCliRunner('pi', PI_EP, { prompt: 'hi', cwd: '/proj', model: PI_EP.model, mode: 'write' }, f.deps, [])
  expect(ranAfterAbort).toBe(false)
  expect('error' in aborted && aborted.error).toContain('aborted')
})

test('MUT-12 AC4: validateRunnerArgs and runCliRunner reject leading-"-" model and sessionId without spawning', async () => {
  const runners: Array<{ runner: 'opencode' | 'pi'; ep: Endpoint }> = [
    { runner: 'opencode', ep: OC_EP },
    { runner: 'pi', ep: PI_EP },
  ]

  for (const { runner, ep } of runners) {
    for (const mode of ['read_only', 'write'] as const) {
      // Reject leading-"-" model
      for (const badModel of ['--attach', '-m', '--auto', '-']) {
        expect(validateRunnerArgs(runner, ep, mode, { model: badModel })).toBeDefined()
        expect(validateRunnerArgs(runner, { ...ep, model: badModel }, mode)).toBeDefined()
      }
      // Reject leading-"-" sessionId
      for (const badSid of ['--agent', '-s', '--tools=bash', '-']) {
        expect(validateRunnerArgs(runner, ep, mode, { model: 'anthropic/claude-sonnet-4', sessionId: badSid })).toBeDefined()
      }
      // Accept normal model names, empty/undefined model & sessionId, and normal sessionIds
      for (const goodModel of ['anthropic/claude-sonnet-4', 'gpt-5-mini', '', undefined]) {
        expect(validateRunnerArgs(runner, ep, mode, { model: goodModel })).toBeUndefined()
      }
      for (const goodSid of ['ses_abc', 'pi_99', 'abc-123', '', undefined]) {
        expect(validateRunnerArgs(runner, ep, mode, { model: 'gpt-5-mini', sessionId: goodSid })).toBeUndefined()
      }
    }

    // runCliRunner refuses leading-"-" model and sessionId before checkRunnerPermission or execArgv
    const f = fakeDeps()
    let permCalls = 0
    let execCalls = 0
    f.deps.checkRunnerPermission = async () => { permCalls++; return { allowed: true } }
    f.deps.execArgv = async () => {
      execCalls++
      return { exitCode: 0, stdout: JSON.stringify({ type: 'text', text: 'ok' }), stderr: '' }
    }

    for (const badModel of ['--attach', '-m']) {
      const r = await runCliRunner(runner, ep, { prompt: 'hi', cwd: '/proj', model: badModel, mode: 'read_only' }, f.deps)
      expect('error' in r).toBe(true)
      if ('error' in r) {
        expect(r.spawned).toBe(false)
        expect(r.error).toContain('model')
      }
    }
    for (const badSid of ['--agent', '-s']) {
      const r = await runCliRunner(runner, ep, { prompt: 'hi', cwd: '/proj', model: 'anthropic/claude-sonnet-4', mode: 'write', sessionId: badSid }, f.deps)
      expect('error' in r).toBe(true)
      if ('error' in r) {
        expect(r.spawned).toBe(false)
        expect(r.error).toContain('sessionId')
      }
    }
    expect(permCalls).toBe(0)
    expect(execCalls).toBe(0)

    // Normal model (and empty model) + normal sessionId proceed to spawn
    const okNormal = await runCliRunner(
      runner,
      ep,
      { prompt: 'hi', cwd: '/proj', model: 'anthropic/claude-sonnet-4', mode: 'read_only', sessionId: 'ses_valid-1' },
      f.deps,
    )
    expect('text' in okNormal).toBe(true)
    const okEmpty = await runCliRunner(
      runner,
      ep,
      { prompt: 'hi', cwd: '/proj', model: '', mode: 'write' },
      f.deps,
    )
    expect('text' in okEmpty).toBe(true)
    expect(execCalls).toBe(2)
  }
})

test('MUT-12 AC4: parseRunnerOutput drops leading-"-" session IDs', () => {
  for (const badSid of ['--evil', '-c', '-']) {
    const ocOut = parseRunnerOutput(
      'opencode',
      [
        JSON.stringify({ type: 'step_start', sessionID: badSid }),
        JSON.stringify({ type: 'text', sessionID: badSid, part: { text: 'hello' } }),
      ].join('\n'),
    )
    expect(ocOut.text).toBe('hello')
    expect(ocOut.sessionId).toBeUndefined()
    expect('sessionId' in ocOut).toBe(false)

    const piOut = parseRunnerOutput(
      'pi',
      [
        JSON.stringify({ type: 'session', id: badSid }),
        JSON.stringify({ type: 'result', session_id: badSid, result: 'done' }),
      ].join('\n'),
    )
    expect(piOut.text).toBe('done')
    expect(piOut.sessionId).toBeUndefined()
    expect('sessionId' in piOut).toBe(false)

    const nestedOut = parseRunnerOutput(
      'opencode',
      JSON.stringify({ type: 'result', session: { id: badSid }, text: 'ok' }),
    )
    expect(nestedOut.text).toBe('ok')
    expect(nestedOut.sessionId).toBeUndefined()
  }

  // A later leading-"-" sessionId does not overwrite an earlier valid sessionId
  const mixed = parseRunnerOutput(
    'opencode',
    [
      JSON.stringify({ type: 'step_start', sessionID: 'ses_good-1' }),
      JSON.stringify({ type: 'text', sessionID: '--evil', part: { text: 'kept' } }),
    ].join('\n'),
  )
  expect(mixed.text).toBe('kept')
  expect(mixed.sessionId).toBe('ses_good-1')
})
