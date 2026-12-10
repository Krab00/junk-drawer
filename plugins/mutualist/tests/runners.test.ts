import { expect, test } from 'claude-code/testing'
import { buildRunnerArgv, parseRunnerOutput, runCliRunner } from '../core/runners'
import type { Endpoint } from '../core/contract'
import { fakeDeps } from './fake-deps'

const OC_EP: Endpoint = { name: 'oc', baseUrl: '', apiKey: 'secret-oc-key', model: 'openai/gpt-4o', runner: 'opencode' }
const PI_EP: Endpoint = { name: 'pi', baseUrl: '', apiKey: 'secret-pi-key', model: 'sonnet', runner: 'pi' }

test('AC3: buildRunnerArgv builds exact argv for opencode and pi in write and read_only modes', () => {
  expect(buildRunnerArgv('opencode', OC_EP, { prompt: '-hello', cwd: '/proj', model: 'm1', mode: 'write' })).toEqual([
    'opencode', 'run', '--format', 'json', '--dir', '/proj', '-m', 'm1', '--auto', '--', '-hello',
  ])
  expect(buildRunnerArgv('opencode', { ...OC_EP, command: '/bin/oc', args: ['--variant', 'high'] }, {
    prompt: 'check', cwd: '/proj', model: 'm1', mode: 'read_only', sessionId: 'ses_1',
  })).toEqual([
    '/bin/oc', 'run', '--format', 'json', '--dir', '/proj', '-m', 'm1', '-s', 'ses_1', '--agent', 'plan', '--variant', 'high', '--', 'check',
  ])

  expect(buildRunnerArgv('pi', PI_EP, { prompt: 'do work', cwd: '/proj', model: 'sonnet', mode: 'write' })).toEqual([
    'pi', '-p', '--mode', 'json', '--model', 'sonnet', 'do work',
  ])
  expect(buildRunnerArgv('pi', { ...PI_EP, command: '/bin/pi', args: ['--no-color'] }, {
    prompt: 'inspect', cwd: '/proj', model: 'sonnet', mode: 'read_only', sessionId: 'pi_ses_2',
  })).toEqual([
    '/bin/pi', '-p', '--mode', 'json', '--model', 'sonnet', '--session', 'pi_ses_2', '--tools', 'read,grep,find,ls', '--no-color', 'inspect',
  ])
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

test('AC3: runCliRunner invokes execArgv without bash -c, handles non-zero exit / abort, and redacts keys', async () => {
  const f = fakeDeps()
  const calls: { argv: string[]; cwd: string; timeoutMs: number }[] = []
  f.deps.execArgv = async (argv, opts) => {
    calls.push({ argv, ...opts })
    return {
      exitCode: 0,
      stdout: JSON.stringify({ type: 'text', sessionID: 's1', part: { text: 'leaked ' + OC_EP.apiKey + ' and extra-key-123' } }),
      stderr: '',
    }
  }
  const ok = await runCliRunner('opencode', OC_EP, { prompt: 'hi', cwd: '/proj', model: OC_EP.model, mode: 'read_only' }, f.deps, ['extra-key-123'])
  expect('text' in ok).toBe(true)
  if ('text' in ok) {
    expect(ok.sessionId).toBe('s1')
    expect(ok.text).toBe('leaked [redacted] and [redacted]')
  }
  expect(calls[0]!.argv).toEqual(['opencode', 'run', '--format', 'json', '--dir', '/proj', '-m', 'openai/gpt-4o', '--agent', 'plan', '--', 'hi'])
  expect(calls[0]!.cwd).toBe('/proj')

  // non-zero exit scrubs secrets from stderr/stdout
  f.deps.execArgv = async () => ({ exitCode: 2, stdout: '', stderr: 'auth error: ' + OC_EP.apiKey })
  const fail = await runCliRunner('opencode', OC_EP, { prompt: 'hi', cwd: '/proj', model: OC_EP.model, mode: 'write' }, f.deps, [])
  expect('error' in fail).toBe(true)
  if ('error' in fail) {
    expect(fail.error).toContain('exited with code 2')
    expect(fail.error).not.toContain(OC_EP.apiKey)
    expect(fail.error).toContain('[redacted]')
  }

  // aborted signal sends no process call
  f.abort()
  let ranAfterAbort = false
  f.deps.execArgv = async () => { ranAfterAbort = true; return { exitCode: 0, stdout: '', stderr: '' } }
  const aborted = await runCliRunner('pi', PI_EP, { prompt: 'hi', cwd: '/proj', model: PI_EP.model, mode: 'write' }, f.deps, [])
  expect(ranAfterAbort).toBe(false)
  expect('error' in aborted && aborted.error).toContain('aborted')
})
