import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'
import { KEY_ARGUMENT_REFUSAL } from '../../core/source-command'
import { reply } from '../../tests/fake-deps'
import { register } from './register'
import { DATA, OPTS, sourceCommand, start, world } from './test-world'

const SHARED_FILE = '/home/u/.config/mutualist/endpoints.json'

test('AC1: /mutualist:source list returns display-only text without running core or calling model', OPTS, async ($, on) => {
  const w = world(on, { env: { HOME: '/home/u' } })
  await start($)
  const res = await sourceCommand($, 'list')
  expect(res.isTextDisplayOnly).toBe(true)
  expect(res.exitCode).toBeUndefined()
  expect(res.text?.startsWith('Endpoints file:')).toBe(true)
  expect(w.commandRuns).toEqual([])
  expect(w.sent).toEqual([])
})

test('AC4: /mutualist:source refuses key arguments with exitCode 1, T1, no value echo, and no writes', OPTS, async ($, on) => {
  const w = world(on, { env: { HOME: '/home/u' } })
  await start($)
  w.fsCalls.length = 0
  const res = await sourceCommand($, 'add x --model m --api-key V1')
  expect(res.isTextDisplayOnly).toBe(true)
  expect(res.exitCode).toBe(1)
  expect(res.text).toBe(KEY_ARGUMENT_REFUSAL)
  expect(res.text).not.toContain('V1')
  expect(w.fsCalls.some(c => c.startsWith('write ') || c.startsWith('rename ') || c.startsWith('remove '))).toBe(false)
  expect(w.commandRuns).toEqual([])
})

test('AC5: /mutualist:source test fast checks GET /models without chat completions', {
  options: { endpoints_file: '/home/u/ep.json' },
}, async ($, on) => {
  const w = world(on, { env: { HOME: '/home/u' } })
  w.files.set('/home/u/ep.json', JSON.stringify({
    endpoints: [{ name: 'fast', base_url: 'https://fast.example.invalid/v1', model: 'm-fast' }],
  }))
  await start($)
  w.modelsReplies.push({ status: 200, ok: true, headers: {}, text: JSON.stringify({ data: [{ id: 'm-fast', context_length: 32768 }] }) })
  const res = await sourceCommand($, 'test fast')
  expect(res.isTextDisplayOnly).toBe(true)
  expect(res.exitCode).toBeUndefined()
  expect(res.text).toBe('fast: reachable yes, models_count 1, model_listed true, key_configured false')
  expect(w.sent.length).toBeGreaterThan(0)
  expect(w.sent.every(s => s.init.method === 'GET')).toBe(true)
})

test('AC5: /mutualist:source test fast --probe sends one POST /chat/completions and reports probe ok', {
  options: { endpoints_file: '/home/u/ep.json' },
}, async ($, on) => {
  const w = world(on, { env: { HOME: '/home/u' } })
  w.files.set('/home/u/ep.json', JSON.stringify({
    endpoints: [{ name: 'fast', base_url: 'https://fast.example.invalid/v1', model: 'm-fast' }],
  }))
  await start($)
  w.modelsReplies.push({ status: 200, ok: true, headers: {}, text: JSON.stringify({ data: [{ id: 'm-fast', context_length: 32768 }] }) })
  w.replies.push(reply({ content: 'ok' }))
  const res = await sourceCommand($, 'test fast --probe')
  expect(res.isTextDisplayOnly).toBe(true)
  expect(res.exitCode).toBeUndefined()
  expect(res.text).toBe('fast: reachable yes, models_count 1, model_listed true, key_configured false, probe ok')
  const posts = w.sent.filter(s => s.init.method === 'POST')
  expect(posts).toHaveLength(1)
  expect(posts[0]!.url).toBe('https://fast.example.invalid/v1/chat/completions')
})

test('MUT-04: shared file add writes with unique temp names per write and keeps both entries', {
  options: {},
}, async ($, on) => {
  const w = world(on, { env: { HOME: '/home/u' } })
  await start($)
  w.fsCalls.length = 0

  const r1 = await sourceCommand($, 'add first --base-url https://a.example.invalid/v1 --model m1')
  expect(r1.exitCode).toBeUndefined()
  expect(r1.text).toContain('New file: keep its folder readable by you only (chmod 700 /home/u/.config/mutualist).')

  const r2 = await sourceCommand($, 'add second --base-url https://b.example.invalid/v1 --model m2')
  expect(r2.exitCode).toBeUndefined()
  expect(r2.text).not.toContain('New file:')

  const renames = w.fsCalls.filter(c => c.startsWith('rename '))
  expect(renames).toHaveLength(2)
  const tmpNames = renames.map(c => c.slice('rename '.length).split(' -> ')[0]!)
  expect(new Set(tmpNames).size).toBe(2)

  const doc = JSON.parse(w.files.get(SHARED_FILE)!) as { endpoints: { name: string }[] }
  expect(doc.endpoints.map(e => e.name)).toEqual(['first', 'second'])
})

test('MUT-04 (D11): symlinked shared file preserves link, updates realPath, writes .bak beside link, and prints T6', {
  options: {},
}, async ($, on) => {
  const w = world(on, { env: { HOME: '/home/u' } })
  const realPath = '/dot/endpoints.json'
  const initial = JSON.stringify({
    endpoints: [{ name: 'fast', base_url: 'https://fast.example.invalid/v1', model: 'm-fast' }],
  }, null, 2) + '\n'
  w.symlinks.set(SHARED_FILE, realPath)
  w.files.set(realPath, initial)
  await start($)

  const res = await sourceCommand($, 'priority fast 2')
  expect(res.exitCode).toBeUndefined()
  expect(res.isTextDisplayOnly).toBe(true)
  expect(res.text).toBe(
    `Saved ${SHARED_FILE}: priority of fast is 2. The next Agent call uses it; the Agent tool description shows it after /reload-plugins or in a new session.`,
  )
  expect(w.symlinks.get(SHARED_FILE)).toBe(realPath)
  expect(w.files.has(SHARED_FILE)).toBe(false)
  expect(JSON.parse(w.files.get(realPath)!).endpoints[0].priority).toBe(2)
  expect(w.files.get(SHARED_FILE + '.bak')).toBe(initial)
})

test('MUT-04 (D12): edit removes old .bak before writing new .bak and never writes directly to target path', {
  options: {},
}, async ($, on) => {
  const w = world(on, { env: { HOME: '/home/u' } })
  w.files.set(SHARED_FILE, JSON.stringify({
    endpoints: [{ name: 'fast', base_url: 'https://fast.example.invalid/v1', model: 'm1' }],
  }))
  w.files.set(SHARED_FILE + '.bak', 'earlier-bak')
  await start($)
  w.fsCalls.length = 0

  const res = await sourceCommand($, 'edit fast --model m2')
  expect(res.exitCode).toBeUndefined()
  const rmIdx = w.fsCalls.indexOf('remove ' + SHARED_FILE + '.bak')
  const wrIdx = w.fsCalls.indexOf('write ' + SHARED_FILE + '.bak')
  expect(rmIdx).toBeGreaterThanOrEqual(0)
  expect(wrIdx).toBeGreaterThan(rmIdx)
  expect(w.fsCalls).not.toContain('write ' + SHARED_FILE)
})

test('MUT-04: test runs no permission sample and list reads no key file', {
  options: { endpoints_file: '/home/u/ep.json' },
}, async ($, on) => {
  const w = world(on, { env: { HOME: '/home/u' } })
  const keyFile = '/home/u/.config/mutualist/k.key'
  w.files.set(keyFile, 'FILE-KEY-1')
  w.files.set('/home/u/ep.json', JSON.stringify({
    endpoints: [{ name: 'fast', base_url: 'https://fast.example.invalid/v1', model: 'm-fast', api_key_file: keyFile }],
  }))
  await start($)

  const callsBeforeList = w.fsCalls.length
  const listRes = await sourceCommand($, 'list')
  expect(listRes.text).toContain('key set')
  expect(listRes.text).not.toContain('FILE-KEY-1')
  const callsDuringList = w.fsCalls.slice(callsBeforeList)
  expect(callsDuringList).not.toContain('read ' + keyFile)

  const checksBeforeTest = w.toolChecks.length
  w.modelsReplies.push({ status: 200, ok: true, headers: {}, text: JSON.stringify({ data: [{ id: 'm-fast' }] }) })
  await sourceCommand($, 'test fast')
  expect(w.toolChecks.length).toBe(checksBeforeTest)
})

test('MUT-04 (D18 + AC6): plugin/sdk origins cannot write, bridge origin writes, and remove counts pinned conversations', {
  options: {},
}, async ($, on) => {
  const w = world(on, { env: { HOME: '/home/u' } })
  w.files.set(DATA + '/conversations/conv1.json', JSON.stringify({ endpoint: 'x', model: 'm', cwd: '/work', messages: [] }))
  await start($)
  w.fsCalls.length = 0

  for (const origin of [{ kind: 'plugin', name: 'other' }, { kind: 'sdk' }] as const) {
    const denied = await sourceCommand($, 'add x --base-url https://x.example.invalid/v1 --model m', { origin })
    expect(denied.exitCode).toBe(1)
    expect(denied.isTextDisplayOnly).toBe(true)
    expect(denied.text).toBe('mutualist: /mutualist:source changes sources only when you type it; nothing was changed.')
    expect(w.fsCalls.some(c => c.startsWith('write '))).toBe(false)
  }

  const viaBridge = await sourceCommand(
    $,
    'add x --base-url https://x.example.invalid/v1 --model m',
    { origin: { kind: 'bridge' } },
  )
  expect(viaBridge.exitCode).toBeUndefined()
  expect(viaBridge.isTextDisplayOnly).toBe(true)
  expect(viaBridge.text).toContain(`Saved ${SHARED_FILE}: added x.`)

  const removed = await sourceCommand($, 'remove x')
  expect(removed.exitCode).toBeUndefined()
  expect(removed.text).toContain('Warning: 1 saved conversation(s) are pinned to x;')
})

test('MUT-04 (D17): outer masking hook passes other commands through unchanged and preserves isTextDisplayOnly', OPTS, async ($, on) => {
  const w = world(on, { env: { HOME: '/home/u' } })
  await start($)

  await $.command.run({
    command: 'other',
    args: '--api-key V1',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })
  expect(w.commandRuns).toEqual([{ command: 'other', args: '--api-key V1' }])

  const maskedRes = await sourceCommand($, 'add x --model m --api-key V1')
  expect(maskedRes.isTextDisplayOnly).toBe(true)
  expect(maskedRes.exitCode).toBe(1)
  expect(maskedRes.text).toBe(KEY_ARGUMENT_REFUSAL)
})

test('MUT-04 (D17): direct-load tests verify two command.run registrations, masking, passthrough, and .catch handlers', async () => {
  type Reg = {
    matcher: unknown
    hook: (a: unknown, e: unknown, next: unknown) => unknown
    catch?: (a: unknown, e: unknown, next: unknown) => unknown
  }
  const commandRunRegs: Reg[] = []
  const fakeOn = (event: string, a: unknown, b?: unknown) => {
    const matcher = b !== undefined ? a : undefined
    const hook = (b !== undefined ? b : a) as Reg['hook']
    const rec: Reg = { matcher, hook }
    if (event === 'command.run') commandRunRegs.push(rec)
    return {
      catch: (fn: NonNullable<Reg['catch']>) => {
        rec.catch = fn
        return undefined
      },
    }
  }
  register(fakeOn as unknown as On, {} as never)

  expect(commandRunRegs).toHaveLength(2)
  expect(commandRunRegs[0]!.matcher).toBeUndefined()
  expect(commandRunRegs[1]!.matcher).toEqual({ command: 'mutualist:source' })

  const maskHook = commandRunRegs[0]!
  const fixedAnswer = { text: 'ok', isTextDisplayOnly: true as const }
  const nextCalls: unknown[] = []
  const fakeNext = (ev: unknown) => {
    nextCalls.push(ev)
    return Promise.resolve(fixedAnswer)
  }

  // Masks mutualist:source key option and returns next's answer unchanged
  const evSource = { command: 'mutualist:source', args: 'add x --model m --api-key V1' }
  const resMasked = await maskHook.hook({}, evSource, fakeNext)
  expect(nextCalls).toEqual([{ command: 'mutualist:source', args: 'add x --model m --api-key ***' }])
  expect(resMasked).toBe(fixedAnswer)

  // Leaves other commands unchanged
  nextCalls.length = 0
  const evOther = { command: 'other', args: '--api-key V1' }
  const resOther = await maskHook.hook({}, evOther, fakeNext)
  expect(nextCalls).toEqual([evOther])
  expect(nextCalls[0]).toBe(evOther)
  expect(resOther).toBe(fixedAnswer)

  // Masking hook .catch
  const catchNextOther = Object.assign((ev: unknown) => ({ text: 'passed:' + JSON.stringify(ev) }), { called: false })
  expect(maskHook.catch!({}, evOther, catchNextOther)).toEqual({ text: 'passed:' + JSON.stringify(evOther) })

  const catchNextCalled = Object.assign((ev: unknown) => ({ text: 'called:' + JSON.stringify(ev) }), { called: true })
  expect(maskHook.catch!({}, evSource, catchNextCalled)).toEqual({ text: 'called:' + JSON.stringify(evSource) })

  const catchNextNotCalled = Object.assign(() => ({ text: 'should-not-run' }), { called: false })
  expect(maskHook.catch!({}, evSource, catchNextNotCalled)).toEqual({
    text: 'mutualist: /mutualist:source failed',
    isTextDisplayOnly: true,
    exitCode: 1,
  })

  // Answering hook .catch
  const answerHook = commandRunRegs[1]!
  expect(answerHook.catch!({}, evSource, catchNextNotCalled)).toEqual({
    text: 'mutualist: /mutualist:source failed',
    isTextDisplayOnly: true,
    exitCode: 1,
  })
})

test('AC2 (MUT-05): /mutualist:source default default prints the /config endpoint text via the Claude Code adapter', {
  options: { base_url: 'https://api.example.invalid/v1', model: 'm-cfg', endpoints_file: '/home/u/e.json' },
}, async ($, on) => {
  const w = world(on, { env: { HOME: '/home/u' } })
  w.files.set('/home/u/e.json', JSON.stringify({
    endpoints: [{ name: 'fast', base_url: 'https://api.example.invalid/v1', model: 'm', default: true }],
  }))
  await start($)
  const res = await sourceCommand($, 'default default')
  expect(res.exitCode).toBeUndefined()
  expect(res.isTextDisplayOnly).toBe(true)
  expect(res.text).toBe(
    'Saved /home/u/e.json: the /config endpoint is the default. The next Agent call uses it; the Agent tool description shows it after /reload-plugins or in a new session.',
  )
})
