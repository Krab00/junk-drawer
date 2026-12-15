// MUT-14: verify as a completion condition (0.8.2): start text, repair rounds, verify_failed, retries, budget, runners.
import { expect, test } from 'claude-code/testing'
import { runAgent } from '../core/loop'
import {
  DEFAULT_VERIFY_RETRIES,
  MAX_VERIFY_RETRIES,
  VERIFY_TAIL_LINES,
  outputTail,
  repairMessage,
  shouldRepair,
  verifyRetriesError,
  verifyStatus,
  withVerifyStart,
} from '../core/verify-loop'
import type { Config, ExecResult, History, Message } from '../core/contract'
import { fakeDeps, reply, toolReply } from './fake-deps'

const KEY = 'test-key-123'
const CFG: Config = { baseUrl: 'https://api.example.invalid/v1/', apiKey: KEY, model: 'test-model' }

let seq = 0
function mk(exec?: (command: string, cwd: string, timeoutMs: number) => ExecResult | Error) {
  const f = fakeDeps(exec)
  const tag = 'vl' + ++seq + 'x'
  let n = 0
  f.deps.newId = () => tag + ++n
  return { ...f, tag }
}
const body = (f: ReturnType<typeof mk>, n: number) => JSON.parse(f.requests[n]!.init.body) as { messages: Message[]; tools: unknown[] }
const parse = (o: unknown) => JSON.parse((o as { result: string }).result)
const saved = (f: ReturnType<typeof mk>, id: string): History => JSON.parse(f.files.get('/data/conversations/' + id + '.json')!)
const lastUser = (f: ReturnType<typeof mk>, n: number): string => {
  const m = body(f, n).messages.at(-1)!
  expect(m.role).toBe('user')
  return (m as { content: string }).content
}
const numbered = (count: number) => Array.from({ length: count }, (_, i) => 'L' + String(i + 1).padStart(3, '0')).join('\n')
// A verify that fails n times (with the given exit code), then passes.
const failTimes = (n: number, code = 1, stdout = 'broken') => {
  let runs = 0
  return (_cmd: string): ExecResult => (++runs <= n ? { exitCode: code, stdout, stderr: '' } : { exitCode: 0, stdout: 'ok', stderr: '' })
}
const verifyRuns = (f: ReturnType<typeof mk>, cmd = 'npm test') => f.execs.filter(e => e.command === cmd).length

test('AC1: with verify the first user message names the exact command and exit code 0; without verify it is the plain prompt', async () => {
  const f = mk()
  f.replies.push(reply({ content: 'fine' }))
  const cmd = `grep -q 'a b' f.txt && echo "x" ; make test`
  await runAgent({ prompt: 'do it', verify: cmd }, CFG, f.deps)
  const first = body(f, 0).messages[1]! as { role: string; content: string }
  expect(first.role).toBe('user')
  expect(first.content.startsWith('do it\n\n')).toBe(true)
  expect(first.content).toContain('this exact shell command: ' + cmd + '\n')
  expect(first.content).toContain('The work is complete only when this command exits with code 0.')
  // the history keeps the same first message
  const id = f.tag + 1
  expect((saved(f, id).messages[1] as { content: string }).content).toBe(first.content)

  const g = mk()
  g.replies.push(reply({ content: 'fine' }))
  await runAgent({ prompt: 'do it' }, CFG, g.deps)
  expect(body(g, 0).messages[1]).toEqual({ role: 'user', content: 'do it' })
  expect(withVerifyStart('p', undefined)).toBe('p')
})

test('AC2 + AC10: verify runs once after the final answer, through deps.exec; exit 0 gives done and verify_attempts 1', async () => {
  const seen: number[] = []
  const f = mk()
  f.deps.exec = async (command, opts) => {
    f.execs.push({ command, cwd: opts.cwd, timeoutMs: opts.timeoutMs })
    seen.push(f.requests.length)
    return { exitCode: 0, stdout: 'all green', stderr: '' }
  }
  f.replies.push(reply({ content: 'final' }))
  const r = parse(await runAgent({ prompt: 'p', verify: 'npm test' }, CFG, f.deps))
  expect(r.status).toBe('done')
  expect(r.result).toBe('final')
  expect(r.verify).toEqual({ command: 'npm test', exit_code: 0, output: 'all green' })
  expect(r.verify_attempts).toBe(1)
  expect(verifyRuns(f)).toBe(1)
  expect(seen).toEqual([1]) // after the one model request, never before
  expect(saved(f, r.mutualist_id).last_status).toBe('done')
})

test('AC3: verify_retries is an integer 0..5 (default 2); every other value is a validation error before any request', async () => {
  for (const bad of [-1, 6, 1.5, '2', null, Number.NaN, Infinity, true, [1]]) {
    const f = mk()
    f.replies.push(reply({ content: 'x' }))
    const out = await runAgent({ prompt: 'p', verify: 'npm test', verify_retries: bad as never }, CFG, f.deps)
    expect('deny' in out).toBe(true)
    const e = JSON.parse((out as { deny: string }).deny) as { kind: string; message: string }
    expect(e.kind).toBe('validation')
    expect(e.message).toContain('verify_retries')
    expect(f.requests).toHaveLength(0)
  }
  // the bounds themselves are accepted: 0 runs verify once, 5 allows six runs
  for (const [retries, runs] of [[0, 1], [5, 6], [undefined, 3]] as const) {
    const f = mk(() => ({ exitCode: 1, stdout: 'bad', stderr: '' }))
    for (let i = 0; i < 8; i++) f.replies.push(reply({ content: 'answer ' + i }))
    const r = parse(await runAgent({ prompt: 'p', verify: 'npm test', ...(retries === undefined ? {} : { verify_retries: retries }) }, CFG, f.deps))
    expect(r.status).toBe('verify_failed')
    expect(r.verify_attempts).toBe(runs)
    expect(verifyRuns(f)).toBe(runs)
    expect(r.requests).toBe(runs)
  }
  expect(DEFAULT_VERIFY_RETRIES).toBe(2)
  expect(MAX_VERIFY_RETRIES).toBe(5)
  expect(verifyRetriesError(undefined)).toBeUndefined()
  expect(verifyRetriesError(0)).toBeUndefined()
  expect(verifyRetriesError(5)).toBeUndefined()
  expect(verifyRetriesError(6)).toContain('0 and 5')
})

test('AC4: a failing verify with retries left sends a user message with the exit code and the last 80 lines; tools stay; the loop goes on', async () => {
  const f = mk(failTimes(1, 3, numbered(200)))
  f.replies.push(reply({ content: 'first try' }), reply({ content: 'second try' }))
  const r = parse(await runAgent({ prompt: 'p', verify: 'npm test' }, CFG, f.deps))
  expect(r.status).toBe('done')
  expect(r.result).toBe('second try')
  expect(r.requests).toBe(2)
  expect(r.verify_attempts).toBe(2)
  expect(r.verify.exit_code).toBe(0)
  const msg = lastUser(f, 1)
  expect(msg).toContain('exited with code 3')
  expect(msg).toContain('npm test')
  expect(msg).toContain('Fix the problem')
  expect(msg).toContain('Last ' + VERIFY_TAIL_LINES + ' lines')
  expect(msg).toContain('L200')
  expect(msg).toContain('L121')
  expect(msg).not.toContain('L120')
  // the earlier answer stays before the repair message; the same tools are offered again
  const msgs = body(f, 1).messages
  expect((msgs.at(-2) as { role: string; content: string }).content).toBe('first try')
  expect(body(f, 1).tools).toEqual(body(f, 0).tools)
  // the repair message is in the stored history
  expect(saved(f, r.mutualist_id).messages.some(m => m.role === 'user' && (m as { content: string }).content === msg)).toBe(true)
})

test('AC4: the repair message holds at most the 8000-character verify output, a short output whole', async () => {
  const f = mk(failTimes(1, 1, 'z'.repeat(30_000)))
  f.replies.push(reply({ content: 'a' }), reply({ content: 'b' }))
  await runAgent({ prompt: 'p', verify: 'npm test' }, CFG, f.deps)
  const msg = lastUser(f, 1)
  const zs = (msg.match(/z/g) ?? []).length
  expect(zs).toBeGreaterThan(0)
  expect(zs).toBeLessThanOrEqual(8000)
  const g = mk(failTimes(1, 1, 'line one\nline two'))
  g.replies.push(reply({ content: 'a' }), reply({ content: 'b' }))
  await runAgent({ prompt: 'p', verify: 'npm test' }, CFG, g.deps)
  expect(lastUser(g, 1).endsWith('line one\nline two')).toBe(true)
})

test('verify-loop helpers: outputTail keeps exactly the last 80 lines, shouldRepair needs a real non-zero code and a retry left', () => {
  expect(outputTail(numbered(80))).toBe(numbered(80))
  expect(outputTail(numbered(81)).split('\n')).toHaveLength(80)
  expect(outputTail(numbered(81)).startsWith('L002')).toBe(true)
  const v = { command: 'c', exit_code: 1, output: 'o' }
  expect(shouldRepair(v, 1, 2)).toBe(true)
  expect(shouldRepair(v, 2, 2)).toBe(true) // the second run failed, one retry (the third run) is left
  expect(shouldRepair(v, 3, 2)).toBe(false)
  expect(shouldRepair(v, 1, 0)).toBe(false)
  expect(shouldRepair({ ...v, exit_code: 0 }, 1, 2)).toBe(false)
  expect(shouldRepair({ ...v, exit_code: null }, 1, 2)).toBe(false)
  expect(shouldRepair({ ...v, exit_code: null, denied: true }, 1, 2)).toBe(false)
  expect(verifyStatus(undefined)).toBe('done')
  expect(verifyStatus({ ...v, exit_code: 0 })).toBe('done')
  expect(verifyStatus(v)).toBe('verify_failed')
  expect(verifyStatus({ ...v, exit_code: null })).toBe('verify_failed')
  expect(repairMessage(v)).toContain('exited with code 1')
})

test('AC5: no retries left gives verify_failed with the last run in verify and the number of runs in verify_attempts', async () => {
  let run = 0
  const f = mk(() => ({ exitCode: 10 + ++run, stdout: 'run ' + run, stderr: '' }))
  f.replies.push(reply({ content: 'a' }), reply({ content: 'b' }))
  const r = parse(await runAgent({ prompt: 'p', verify: 'npm test', verify_retries: 1 }, CFG, f.deps))
  expect(r.status).toBe('verify_failed')
  expect(r.result).toBe('b')
  expect(r.verify).toEqual({ command: 'npm test', exit_code: 12, output: 'run 2' })
  expect(r.verify_attempts).toBe(2)
  expect(r.requests).toBe(2)
  expect(saved(f, r.mutualist_id).last_status).toBe('verify_failed')
})

test('AC6: done is never returned with a non-zero or missing verify exit code', async () => {
  for (const exec of [
    () => ({ exitCode: 1, stdout: 'x', stderr: '' }),
    () => ({ exitCode: 255, stdout: 'x', stderr: '' }),
    () => ({ exitCode: -1, stdout: 'x', stderr: '' }),
    () => new Error('spawn failed'),
  ] as const) {
    const f = mk(exec)
    for (let i = 0; i < 4; i++) f.replies.push(reply({ content: 'a' + i }))
    const r = parse(await runAgent({ prompt: 'p', verify: 'npm test', verify_retries: 0 }, CFG, f.deps))
    expect(r.status).toBe('verify_failed')
    expect(r.verify.exit_code === 0).toBe(false)
  }
  // an exec error is not repaired (no exit code to show): one run, one request, even with retries left
  const g = mk(() => new Error('spawn failed'))
  g.replies.push(reply({ content: 'a' }), reply({ content: 'b' }))
  const rg = parse(await runAgent({ prompt: 'p', verify: 'npm test', verify_retries: 3 }, CFG, g.deps))
  expect(rg.status).toBe('verify_failed')
  expect(rg.verify.exit_code).toBeNull()
  expect(rg.requests).toBe(1)
  // without verify the status stays done and no verify fields appear
  const h = mk()
  h.replies.push(reply({ content: 'a' }))
  const rh = parse(await runAgent({ prompt: 'p' }, CFG, h.deps))
  expect(rh.status).toBe('done')
  expect('verify' in rh).toBe(false)
  expect('verify_attempts' in rh).toBe(false)
})

test('AC7: a verify the permission path refuses gives verify_failed with denied: true and no repair round', async () => {
  const f = mk()
  const calls: { name: string; command: string; check?: string }[] = []
  f.deps.execHostTool = async (name, input, opts) => {
    calls.push({ name, command: String((input as { command?: string }).command), check: opts?.checkCommand })
    return { text: 'error: tool Bash denied by permission policy', ok: false, denied: true }
  }
  f.replies.push(reply({ content: 'done?' }), reply({ content: 'must not be requested' }))
  const r = parse(await runAgent({ prompt: 'p', verify: 'npm test' }, CFG, f.deps))
  expect(r.status).toBe('verify_failed')
  expect(r.verify).toMatchObject({ command: 'npm test', exit_code: null, denied: true })
  expect(r.verify_attempts).toBe(1)
  expect(r.requests).toBe(1)
  expect(f.requests).toHaveLength(1)
  // AC10: through execHostTool with the bare command as the permission-check command
  expect(calls).toHaveLength(1)
  expect(calls[0]!.name).toBe('Bash')
  expect(calls[0]!.check).toBe('npm test')
  expect(calls[0]!.command).toContain('__MUTUALIST_RC__')
})

test('AC8: the step limit ends the run: verify runs once, its result is in verify, the status stays incomplete, no repair round', async () => {
  const f = mk(cmd => (cmd === 'npm test' ? { exitCode: 1, stdout: 'still red', stderr: '' } : { exitCode: 0, stdout: 'x', stderr: '' }))
  f.replies.push(toolReply([['shell', { command: 'echo step' }]]), reply({ content: 'must not be requested' }))
  const r = parse(await runAgent({ prompt: 'p', verify: 'npm test', max_steps: 1 }, CFG, f.deps))
  expect(r.status).toBe('incomplete')
  expect(r.verify).toEqual({ command: 'npm test', exit_code: 1, output: 'still red' })
  expect(r.verify_attempts).toBe(1)
  expect(verifyRuns(f)).toBe(1)
  expect(r.requests).toBe(1)
  expect(saved(f, r.mutualist_id).last_status).toBe('incomplete')
  // no repair message in the stored history
  expect(saved(f, r.mutualist_id).messages.some(m => m.role === 'user' && (m as { content: string }).content.includes('completion check failed'))).toBe(false)

  // a passing verify also keeps the status incomplete
  const g = mk()
  g.replies.push(toolReply([['shell', { command: 'echo step' }]]))
  const rg = parse(await runAgent({ prompt: 'p', verify: 'npm test', max_steps: 1 }, CFG, g.deps))
  expect(rg.status).toBe('incomplete')
  expect(rg.verify.exit_code).toBe(0)

  // without verify nothing runs and no verify field appears
  const h = mk()
  h.replies.push(toolReply([['shell', { command: 'echo step' }]]))
  const rh = parse(await runAgent({ prompt: 'p', max_steps: 1 }, CFG, h.deps))
  expect(rh.status).toBe('incomplete')
  expect('verify' in rh).toBe(false)
})

test('AC9: the repair rounds share max_steps: the budget ends during or right after a repair round gives incomplete with the last verify run', async () => {
  // the budget ends right after the failing run: no request is left for the repair, the run is not repeated
  const f = mk(() => ({ exitCode: 4, stdout: 'red', stderr: '' }))
  f.replies.push(reply({ content: 'a' }), reply({ content: 'must not be requested' }))
  const r = parse(await runAgent({ prompt: 'p', verify: 'npm test', max_steps: 1 }, CFG, f.deps))
  expect(r.status).toBe('incomplete')
  expect(r.requests).toBe(1)
  expect(r.verify).toEqual({ command: 'npm test', exit_code: 4, output: 'red' })
  expect(r.verify_attempts).toBe(1)
  expect(verifyRuns(f)).toBe(1)

  // the repair round uses tool calls until the budget is gone: verify runs once more at the end, status incomplete
  const g = mk(() => ({ exitCode: 4, stdout: 'red', stderr: '' }))
  g.replies.push(reply({ content: 'a' }), toolReply([['shell', { command: 'fix1' }]]), toolReply([['shell', { command: 'fix2' }]]), reply({ content: 'must not be requested' }))
  const rg = parse(await runAgent({ prompt: 'p', verify: 'npm test', max_steps: 3 }, CFG, g.deps))
  expect(rg.status).toBe('incomplete')
  expect(rg.requests).toBe(3)
  expect(rg.verify.exit_code).toBe(4)
  expect(rg.verify_attempts).toBe(2)
  expect(verifyRuns(g)).toBe(2)

  // a repair that finishes inside the budget gives done
  const h = mk(failTimes(1))
  h.replies.push(reply({ content: 'a' }), reply({ content: 'b' }))
  const rh = parse(await runAgent({ prompt: 'p', verify: 'npm test', max_steps: 2 }, CFG, h.deps))
  expect(rh.status).toBe('done')
  expect(rh.requests).toBe(2)
})

test('verify_failed is stored: continue: true is refused like on a done conversation, a follow-up prompt works', async () => {
  const f = mk(() => ({ exitCode: 1, stdout: 'red', stderr: '' }))
  f.replies.push(reply({ content: 'a' }))
  const r = parse(await runAgent({ prompt: 'p', verify: 'npm test', verify_retries: 0 }, CFG, f.deps))
  expect(r.status).toBe('verify_failed')
  const cont = await runAgent({ prompt: '', mutualist_id: r.mutualist_id, continue: true }, CFG, f.deps)
  expect('deny' in cont).toBe(true)
  expect(JSON.parse((cont as { deny: string }).deny).kind).toBe('validation')
  f.replies.push(reply({ content: 'again' }))
  const next = parse(await runAgent({ prompt: 'try again', mutualist_id: r.mutualist_id, verify: 'npm test', verify_retries: 0 }, CFG, f.deps))
  expect(next.status).toBe('verify_failed')
  expect(next.verify_attempts).toBe(1)
})

// AC11: the opencode and pi runners skip the step loop: no repair round, but a non-zero verify gives verify_failed.
const RUNNER_FILE = '/home/u/endpoints.json'
const runnerOutput = (runner: 'opencode' | 'pi', text: string) => runner === 'opencode'
  ? JSON.stringify({ type: 'text', sessionID: 's1', part: { text } })
  : [JSON.stringify({ type: 'session', id: 's1' }), JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } })].join('\n')

for (const runner of ['opencode', 'pi'] as const) {
  test(`AC11: runner ${runner}: a failing verify gives verify_failed without a repair round; a passing one gives done`, async () => {
    const f = mk(cmd => (cmd === 'npm test' ? { exitCode: 7, stdout: 'red', stderr: '' } : { exitCode: 0, stdout: '', stderr: '' }))
    f.files.set(RUNNER_FILE, JSON.stringify({ endpoints: [{ name: 'r', runner, model: 'm' }] }))
    let argvCalls = 0
    f.deps.execArgv = async () => { argvCalls++; return { exitCode: 0, stdout: runnerOutput(runner, 'runner answer'), stderr: '' } }
    const settings = { baseUrl: '', apiKey: '', model: '', endpointsFile: RUNNER_FILE }
    const r = parse(await runAgent({ prompt: 'p', verify: 'npm test', verify_retries: 3 }, settings, f.deps))
    expect(r.status).toBe('verify_failed')
    expect(r.runner).toBe(runner)
    expect(r.result).toBe('runner answer')
    expect(r.verify).toEqual({ command: 'npm test', exit_code: 7, output: 'red' })
    expect(r.verify_attempts).toBe(1)
    expect(argvCalls).toBe(1)
    expect(verifyRuns(f)).toBe(1)
    expect(f.requests).toHaveLength(0)
    expect(saved(f, r.mutualist_id).last_status).toBe('verify_failed')

    const g = mk()
    g.files.set(RUNNER_FILE, JSON.stringify({ endpoints: [{ name: 'r', runner, model: 'm' }] }))
    g.deps.execArgv = async () => ({ exitCode: 0, stdout: runnerOutput(runner, 'ok answer'), stderr: '' })
    const rg = parse(await runAgent({ prompt: 'p', verify: 'npm test' }, settings, g.deps))
    expect(rg.status).toBe('done')
    expect(rg.verify.exit_code).toBe(0)
    expect(rg.verify_attempts).toBe(1)
  })
}

test('AC11: a CLI runner reached by failover also gives verify_failed on a non-zero verify', async () => {
  const f = mk(() => ({ exitCode: 1, stdout: 'red', stderr: '' }))
  f.files.set(RUNNER_FILE, JSON.stringify({ endpoints: [{ name: 'oc', runner: 'opencode', model: 'a' }, { name: 'pi', runner: 'pi', model: 'b' }] }))
  f.deps.execArgv = async argv => argv[0] === 'opencode'
    ? { exitCode: -1, stdout: '', stderr: 'spawn opencode ENOENT', spawnError: true }
    : { exitCode: 0, stdout: runnerOutput('pi', 'from pi'), stderr: '' }
  const r = parse(await runAgent({ prompt: 'p', verify: 'npm test' }, { baseUrl: '', apiKey: '', model: '', endpointsFile: RUNNER_FILE }, f.deps))
  expect(r.endpoint).toBe('pi')
  expect(r.status).toBe('verify_failed')
  expect(r.verify_attempts).toBe(1)
})

test('AC6 + AC11: a pinned opencode conversation continued with a failing verify gives verify_failed, not done', async () => {
  const f = mk(cmd => (cmd === 'npm test' ? { exitCode: 7, stdout: 'red', stderr: '' } : { exitCode: 0, stdout: '', stderr: '' }))
  f.files.set(RUNNER_FILE, JSON.stringify({ endpoints: [{ name: 'r', runner: 'opencode', model: 'm' }] }))
  f.deps.execArgv = async () => ({ exitCode: 0, stdout: runnerOutput('opencode', 'answer'), stderr: '' })
  const settings = { baseUrl: '', apiKey: '', model: '', endpointsFile: RUNNER_FILE }
  const first = parse(await runAgent({ prompt: 'p' }, settings, f.deps))
  expect(first.status).toBe('done')
  const r = parse(await runAgent({ prompt: 'again', mutualist_id: first.mutualist_id, verify: 'npm test' }, settings, f.deps))
  expect(r.status).toBe('verify_failed')
  expect(r.verify.exit_code).toBe(7)
  expect(saved(f, r.mutualist_id).last_status).toBe('verify_failed')
})

test('AC6 + AC4: continue: true on an incomplete conversation repairs a failing verify, then gives verify_failed with both runs counted', async () => {
  const f = mk(cmd => (cmd === 'npm test' ? { exitCode: 3, stdout: 'still red', stderr: '' } : { exitCode: 0, stdout: 'x', stderr: '' }))
  f.replies.push(toolReply([['shell', { command: 'echo step' }]]))
  const first = parse(await runAgent({ prompt: 'p', max_steps: 1 }, CFG, f.deps))
  expect(first.status).toBe('incomplete')
  f.replies.push(reply({ content: 'final' }), reply({ content: 'final again' }))
  const r = parse(await runAgent({ prompt: '', continue: true, mutualist_id: first.mutualist_id, verify: 'npm test', verify_retries: 1 }, CFG, f.deps))
  expect(r.status).toBe('verify_failed')
  expect(r.verify.exit_code).toBe(3)
  expect(r.verify_attempts).toBe(2)
})

test('AC6 + AC9: a repair round that ends the budget gives incomplete with the last run, never done', async () => {
  const f = mk(cmd => (cmd === 'npm test' ? { exitCode: 1, stdout: 'red', stderr: '' } : { exitCode: 0, stdout: 'x', stderr: '' }))
  f.replies.push(reply({ content: 'final 1' }), reply({ content: 'final 2' }))
  const r = parse(await runAgent({ prompt: 'p', verify: 'npm test', max_steps: 2, verify_retries: 5 }, CFG, f.deps))
  expect(r.status).toBe('incomplete')
  expect(r.verify.exit_code).toBe(1)
  expect(r.verify_attempts).toBe(2)
})
