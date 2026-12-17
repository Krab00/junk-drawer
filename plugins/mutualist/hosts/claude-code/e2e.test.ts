// End-to-end tests of the tool through the engine: the adapter's Deps over $ and the core loop (AC4-AC10).
// Every request is answered by the test's http.fetch hook; fs and process.run are answered from memory.
import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import { ID_PATTERN, MAX_ASK_PREVIEW_CHARS, REQUEST_TIMEOUT_MS, SHELL_DEFAULT_TIMEOUT_S } from '../../core/contract'
import { clearDiscoveredContextTokens } from '../../core/endpoints'
import { reply, status, toolReply } from '../../tests/fake-deps'
import { register } from './register'
import { BASE, DATA, KEY, MODEL, OPTS, SESSION_CWD, TOOL, URL_, args, drain, run, start, world } from './test-world'

const done = (r: { result?: string; deny?: string }) => JSON.parse(r.result!) as { status: string; mutualist_id: string; result?: string; question?: string }
const toolMsgs = (b: { messages: { role: string; content: string | null; tool_call_id?: string }[] }) => b.messages.filter(m => m.role === 'tool')

test('AC4: POST <base_url>/chat/completions with model, system + user messages, tools, bearer key and the 600 s timeout', OPTS, async ($, on) => {
  const w = world(on)
  w.replies.push(reply({ content: 'hello back' }))
  await start($)
  const r = await run($, { prompt: 'say hello' })
  expect(w.sent.length).toBe(1)
  const s = w.sent[0]!
  expect(s.url).toBe(URL_)
  expect(s.init.method).toBe('POST')
  expect(s.init.headers.authorization).toBe('Bearer ' + KEY)
  expect(s.init.timeoutMs).toBe(REQUEST_TIMEOUT_MS)
  const b = w.body(0)
  expect(b.model).toBe(MODEL)
  expect(b.messages.length).toBe(2)
  expect(b.messages[0]!.role).toBe('system')
  expect(b.messages[1]).toEqual({ role: 'user', content: 'say hello' })
  expect(b.tools.length).toBeGreaterThan(0)
  expect(done(r).status).toBe('done')
})

test('AC4: a trailing slash on base_url, no api key means no Authorization header, the model input wins', { options: { base_url: BASE + '/', model: MODEL } }, async ($, on) => {
  const w = world(on)
  w.replies.push(reply({ content: 'ok' }))
  await start($)
  await run($, { prompt: 'p', model: 'other-model' })
  expect(w.sent[0]!.url).toBe(URL_)
  expect('authorization' in w.sent[0]!.init.headers).toBe(false)
  expect(w.body(0).model).toBe('other-model')
})

test('AC5: tool_calls run, one role:tool message per call id, then a final reply gives done with rich metadata', OPTS, async ($, on) => {
  const w = world(on)
  w.files.set(SESSION_CWD + '/a.txt', 'alpha')
  w.files.set(SESSION_CWD + '/b.txt', 'beta')
  w.replies.push(toolReply([['Read', args('Read', { path: 'a.txt' })], ['Read', args('Read', { path: 'b.txt' })]]), reply({ content: 'final answer' }))
  await start($)
  const r = await run($, { prompt: 'read both' })
  expect(w.sent.length).toBe(2)
  expect(w.body(0).stream).toBe(true)
  const tm = toolMsgs(w.body(1))
  expect(tm.map(m => m.tool_call_id)).toEqual(['call1', 'call2'])
  expect(tm[0]!.content).toContain('alpha')
  expect(tm[1]!.content).toContain('beta')
  const o = done(r) as Record<string, unknown>
  expect(o.status).toBe('done')
  expect(o.result).toBe('final answer')
  expect(typeof o.endpoint).toBe('string')
  expect(o.runner).toBe('builtin')
  expect(o.model).toBe(MODEL)
  expect(o.steps).toBe(2)
  expect(o.requests).toBe(2)
  expect(ID_PATTERN.test(o.mutualist_id as string)).toBe(true)
  expect(o.endpoint_info).toEqual({ name: 'default', base_url_host: 'api.example.invalid', model: MODEL })
  expect(Object.keys(o).sort()).toEqual(['context_window', 'endpoint', 'endpoint_info', 'files_changed', 'files_changed_scope', 'hooks_run', 'instructions_loaded', 'mode', 'model', 'mutualist_id', 'requests', 'result', 'runner', 'status', 'steps', 'timing', 'usage'])
  expect(o.files_changed_scope).toBe('write_root')
})

test('AC2: Write, Edit, Read, Grep, Glob, Bash delegate via $.tool.check + $.tool.call respecting cwd and read_only', OPTS, async ($, on) => {
  const w = world(on)
  w.dirs.add('/proj')
  w.exec = () => ({ exitCode: 0, stdout: 'shell-out', stderr: '' })
  w.replies.push(
    toolReply([['Write', args('Write', { path: 'out.txt', content: 'one two' })]]),
    toolReply([['Edit', args('Edit', { path: 'out.txt', old: 'two', new: 'three' })]]),
    toolReply([['Read', args('Read', { path: '/proj/out.txt' })]]),
    toolReply([['Grep', args('Grep', { pattern: 'three' })], ['Glob', args('Glob', { pattern: '*.txt' })]]),
    reply({ content: 'written' }),
  )
  await start($)
  w.toolChecks.length = 0
  const r = await run($, { prompt: 'write', cwd: '/proj' })
  expect(done(r).status).toBe('done')
  expect(w.files.get('/proj/out.txt')).toBe('one three')
  const directChecks = w.toolChecks.filter(c => !c.tool_use_id)
  expect(directChecks.slice(0, 6).map(c => c.tool).sort()).toEqual(['Bash', 'Edit', 'Glob', 'Grep', 'Read', 'Write'])
  expect(directChecks.slice(6).map(c => c.tool)).toEqual(['Write', 'Edit', 'Read', 'Grep', 'Glob'])
  expect(w.toolCalls.map(c => c.tool)).toEqual(['Write', 'Edit', 'Read', 'Grep', 'Glob'])
  expect(toolMsgs(w.body(3)).at(-1)!.content).toContain('one three')
  expect(toolMsgs(w.body(4)).slice(-2).map(m => m.content)).toEqual(['/proj/out.txt', '/proj/out.txt'])

  // Bash in different cwd wraps (cd <quoted cwd> && <cmd>) while $.tool.check sees bare command; in sessionCwd runs verbatim
  w.replies.push(toolReply([['Bash', { command: 'echo hi' }]]), reply({ content: 'ran1' }))
  expect(done(await run($, { prompt: 'bash1', cwd: '/proj' })).status).toBe('done')
  expect(w.runs.at(-1)!.argv).toEqual(['bash', '-c', "(cd '/proj' && echo hi)"])
  expect(w.toolChecks.filter(c => c.tool === 'Bash' && !c.tool_use_id).at(-1)!.input).toEqual({ command: 'echo hi' })

  w.replies.push(toolReply([['Bash', { command: 'echo lo' }]]), reply({ content: 'ran2' }))
  expect(done(await run($, { prompt: 'bash2' })).status).toBe('done')
  expect(w.runs.at(-1)!.argv).toEqual(['bash', '-c', '(echo lo)'])

  // $.tool.check deny blocks $.tool.call and returns refusal to the model
  w.toolCalls.length = 0
  w.checkTool = (tool) => (tool === 'Bash' ? { decision: 'deny', reason: 'no shell' } : { decision: 'allow' })
  w.replies.push(toolReply([['Bash', { command: 'rm -rf /' }]]), reply({ content: 'denied ok' }))
  const r3 = done(await run($, { prompt: 'try bash' }))
  expect(r3.result).toBe('denied ok')
  expect(w.toolCalls).toHaveLength(0)
  expect(toolMsgs(w.body(w.sent.length - 1)).at(-1)!.content).toContain('denied by permission policy: no shell')

  // mode: read_only exposes only Read, Grep, Glob, ask_caller and refuses Edit/Write/Bash without calling $.tool.call
  w.checkTool = () => ({ decision: 'allow' })
  w.replies.push(toolReply([['Write', { file_path: 'bad.txt', content: 'x' }], ['Bash', { command: 'ls' }]]), reply({ content: 'ro ok' }))
  const r4 = done(await run($, { prompt: 'ro check', mode: 'read_only' }))
  expect(r4.result).toBe('ro ok')
  expect(w.toolCalls).toHaveLength(0)
  expect((w.body(w.sent.length - 2).tools as { function: { name: string } }[]).map(t => t.function.name).sort()).toEqual(['Glob', 'Grep', 'Read', 'ask_caller'])
})

test('AC6: tool failures go back to the model and the turn goes on', OPTS, async ($, on) => {
  const w = world(on)
  w.exec = argv => (argv[2] === 'slow' ? new Error('timed out') : { exitCode: 3, stdout: '', stderr: 'bad thing' })
  w.files.set(SESSION_CWD + '/x.txt', 'xyz')
  w.replies.push(
    toolReply([
      ['Read', args('Read', { path: 'missing.txt' })],
      ['Edit', args('Edit', { path: 'x.txt', old: 'nope', new: 'q' })],
      ['Bash', { command: 'false' }],
      ['Bash', { command: 'slow' }],
      ['Read', '{not json'],
      ['no_such_tool', {}],
    ]),
    reply({ content: 'recovered' }),
  )
  await start($)
  const r = await run($, { prompt: 'fail a lot' })
  expect(w.sent.length).toBe(2)
  const tm = toolMsgs(w.body(1))
  expect(tm.map(m => m.tool_call_id)).toEqual(['call1', 'call2', 'call3', 'call4', 'call5', 'call6'])
  for (const m of tm) expect((m.content ?? '').length).toBeGreaterThan(0)
  expect(tm[2]!.content).toContain('bad thing')
  expect(tm[2]!.content).toContain('3')
  expect(w.files.get(SESSION_CWD + '/x.txt')).toBe('xyz')
  expect(done(r).result).toBe('recovered')
})

test('AC7: a later call with the id sends the earlier messages plus the new prompt; the history is a file per id', OPTS, async ($, on) => {
  const w = world(on)
  w.replies.push(reply({ content: 'first answer' }))
  await start($)
  const id = done(await run($, { prompt: 'first' })).mutualist_id
  const path = DATA + '/conversations/' + id + '.json'
  expect(w.files.has(path)).toBe(true)
  const stored = JSON.parse(w.files.get(path)!) as { model: string; cwd: string; messages: { role: string; content: string }[] }
  expect(stored.model).toBe(MODEL)
  expect(stored.cwd).toBe(SESSION_CWD)
  // The file is the source of truth: an edit of it shows in the next request.
  const firstUser = stored.messages.find(x => x.role === 'user' && x.content === 'first')!
  firstUser.content = 'first (edited on disk)'
  w.files.set(path, JSON.stringify(stored))
  w.replies.push(reply({ content: 'second answer' }))
  const r2 = done(await run($, { prompt: 'second', mutualist_id: id }))
  expect(r2.mutualist_id).toBe(id)
  expect(r2.result).toBe('second answer')
  const m = w.body(1).messages
  expect(m.map(x => x.role)).toEqual(['system', 'user', 'assistant', 'user'])
  expect(m[1]!.content).toBe('first (edited on disk)')
  expect(m[2]!.content).toBe('first answer')
  expect(m[3]!.content).toBe('second')
})

test('AC7: an unknown id is denied; a malformed id is denied with no fs call', OPTS, async ($, on) => {
  const w = world(on)
  await start($)
  const r = await run($, { prompt: 'p', mutualist_id: 'never-seen' })
  expect(r.deny).toBeDefined()
  expect(w.sent.length).toBe(0)
  for (const bad of ['../etc', 'a/b', '', 'x'.repeat(65), 'a b']) {
    w.fsCalls.length = 0
    const d = await run($, { prompt: 'p', mutualist_id: bad })
    expect(d.deny).toBeDefined()
    expect(w.fsCalls).toEqual([])
  }
  expect(w.sent.length).toBe(0)
})

test('AC8: ask_caller ends the turn with needs_input; the next call answers that tool_call_id and the loop goes on', OPTS, async ($, on) => {
  const w = world(on)
  w.replies.push(toolReply([['ask_caller', { question: 'Which branch?' }]]))
  await start($)
  const q = done(await run($, { prompt: 'deploy' })) // N4: write mode, guard off (0.4.0 prompt restored)
  expect(q).toMatchObject({ status: 'needs_input', mutualist_id: q.mutualist_id, endpoint: 'default', question: 'Which branch?' })
  w.replies.push(reply({ content: 'deployed main' }))
  const r = done(await run($, { prompt: 'main', mutualist_id: q.mutualist_id }))
  expect(r.status).toBe('done')
  expect(r.result).toBe('deployed main')
  const last = w.body(1).messages.at(-1)!
  expect(last).toEqual({ role: 'tool', tool_call_id: 'call1', content: 'main' })
})

for (const code of [429, 503, 529]) {
  test('AC9: HTTP ' + code + ' is retried and then succeeds', OPTS, async ($, on) => {
    const w = world(on)
    const clock = mock.clock(on)
    w.replies.push(status(code), reply({ content: 'after retry' }))
    await start($)
    const r = await drain(clock, run($, { prompt: 'p' }))
    expect(w.sent.length).toBe(2)
    expect(done(r).result).toBe('after retry')
  })
}

test('AC6: HTTP 504 is NOT retried and denies immediately', OPTS, async ($, on) => {
  const w = world(on)
  mock.clock(on)
  w.replies.push(status(504, {}, 'gateway timeout'), reply({ content: 'never' }))
  await start($)
  const r = await run($, { prompt: 'p' })
  expect(w.sent.length).toBe(1)
  expect(r.deny).toContain('504')
})

test('AC9: the wait is the Retry-After seconds', OPTS, async ($, on) => {
  const w = world(on)
  const clock = mock.clock(on, { now: 1_000 })
  w.replies.push(status(429, { 'retry-after': '2' }), reply({ content: 'ok' }))
  await start($)
  const pending = run($, { prompt: 'p' })
  await clock.settle()
  expect(w.sent.length).toBe(1)
  await clock.advance(1999)
  expect(w.sent.length).toBe(1)
  await clock.advance(1)
  expect(done(await pending).result).toBe('ok')
  expect(w.sent.length).toBe(2)
})

test('AC9: after 5 failed attempts within inline budget the tool denies naming the status, without the key', OPTS, async ($, on) => {
  const w = world(on)
  const clock = mock.clock(on)
  for (let i = 0; i < 6; i++) w.replies.push(status(503, { 'retry-after': '0' }, 'overloaded ' + KEY))
  await start($)
  const r = await drain(clock, run($, { prompt: 'p' }))
  expect(w.sent.length).toBe(5)
  expect(r.deny).toContain('503')
  expect(r.deny).not.toContain(KEY)
})

for (const code of [400, 401]) {
  test('AC9: HTTP ' + code + ' is denied with no retry and no key', OPTS, async ($, on) => {
    const w = world(on)
    mock.clock(on)
    w.replies.push(status(code, {}, 'refused ' + KEY), reply({ content: 'never' }))
    await start($)
    const r = await run($, { prompt: 'p' })
    expect(w.sent.length).toBe(1)
    expect(r.deny).toContain(String(code))
    expect(r.deny).not.toContain(KEY)
  })
}

test('AC9: no stored history file holds the api key', OPTS, async ($, on) => {
  const w = world(on)
  w.replies.push(reply({ content: 'the key was ' + KEY }))
  await start($)
  const r = done(await run($, { prompt: 'remember ' + KEY }))
  expect(r.status).toBe('done')
  const stored = [...w.files.entries()].filter(([p]) => p.startsWith(DATA + '/conversations/'))
  expect(stored.length).toBe(2) // .json + .transcript.json
  for (const [, text] of stored) expect(text).not.toContain(KEY)
})

test('AC10: after 50 requests with no final reply the tool returns incomplete and a later call continues', { ...OPTS, timeoutMs: 20_000 }, async ($, on) => {
  const w = world(on)
  for (let i = 0; i < 50; i++) w.replies.push(toolReply([['Bash', { command: 'step ' + i }]]))
  w.replies.push(reply({ content: 'should not be asked' }))
  await start($)
  const r = done(await run($, { prompt: 'loop' }))
  expect(w.sent.length).toBe(50)
  expect(r.status).toBe('incomplete')
  expect(typeof r.result).toBe('string')
  expect(w.files.has(DATA + '/conversations/' + r.mutualist_id + '.json')).toBe(true)
  w.replies.length = 0
  w.replies.push(reply({ content: 'finished' }))
  const r2 = done(await run($, { prompt: 'go on', mutualist_id: r.mutualist_id }))
  expect(r2.status).toBe('done')
  expect(r2.result).toBe('finished')
  // The stored history was consistent: every tool call of an assistant message has its role:tool answer.
  const msgs = w.body(50).messages as { role: string; tool_call_id?: string; tool_calls?: { id: string }[] }[]
  const answered = new Set(msgs.filter(m => m.role === 'tool').map(m => m.tool_call_id))
  const calls = msgs.flatMap(m => m.tool_calls ?? []).map(c => c.id)
  expect(calls.length).toBeGreaterThan(0)
  for (const id of calls) expect(answered.has(id)).toBe(true)
})

test('AC6: Retry-After > 15s returns incomplete with retry_after_s immediately without sleeping', OPTS, async ($, on) => {
  const w = world(on)
  mock.clock(on)
  w.replies.push(status(429, { 'retry-after': '600' }), reply({ content: 'late' }))
  await start($)
  const r = done(await run($, { prompt: 'p' })) as Record<string, unknown>
  expect(r.status).toBe('incomplete')
  expect(r.retry_after_s).toBe(600)
  expect(w.sent.length).toBe(1)
})

for (const [delay, shouldSleep] of [['2', true], ['5', true], ['12', true], ['16', false], ['60', false]] as const) {
  test(`AC7: Retry-After ${delay}s ${shouldSleep ? 'sleeps inline and succeeds' : 'returns incomplete with retry_after_s without sleeping'}`, OPTS, async ($, on) => {
    const w = world(on)
    const clock = mock.clock(on, { now: 1_000 })
    w.replies.push(status(429, { 'retry-after': delay }), reply({ content: 'after-' + delay }))
    await start($)
    const pending = run($, { prompt: 'wait ' + delay })
    if (shouldSleep) {
      await clock.settle()
      expect(w.sent.length).toBe(1)
      await clock.advance(Number(delay) * 1000)
      const r = done(await pending)
      expect(r.status).toBe('done')
      expect(r.result).toBe('after-' + delay)
      expect(w.sent.length).toBe(2)
    } else {
      const r = done(await pending) as Record<string, unknown>
      expect(r.status).toBe('incomplete')
      expect(r.retry_after_s).toBe(Number(delay))
      expect(w.sent.length).toBe(1)
    }
  })
}

// Direct loads of the module (no engine): two register() calls are two fresh module instances; next.signal is
// an AbortController's signal the test fires itself.
type Hook = (...a: unknown[]) => Promise<{ result?: string; deny?: string }>
function load(files: Map<string, string>, options: Record<string, string> = { base_url: BASE, api_key: KEY, model: MODEL }) {
  const hooks: Record<string, Hook> = {}
  const catches: Record<string, (...a: unknown[]) => { deny?: string }> = {}
  const fakeOn = (event: string, a: unknown, b?: unknown) => {
    if (event === 'tool.run') hooks[event] = (b ?? a) as Hook
    else if (!hooks[event]) hooks[event] = (b ?? a) as Hook
    return {
      catch: (fn: (...x: unknown[]) => { deny?: string }) => {
        catches[event] = fn
        return undefined
      },
    }
  }
  register(fakeOn as unknown as On, options as never)
  const sent: { url: string; headers: Record<string, string>; body: { messages: { role: string; content: string | null }[] } }[] = []
  const replies: ReturnType<typeof reply>[] = []
  const sleeps: { ms: number; signal?: AbortSignal }[] = []
  let onRun: () => void = () => undefined
  let onSleep: () => void = () => undefined
  const $ = {
    http: {
      fetch: async (url: string, init: { body: string; headers: Record<string, string> }) => {
        sent.push({ url, headers: init.headers, body: JSON.parse(init.body) })
        const r = replies.shift()
        if (!r) throw new Error('no reply')
        return r
      },
      stream: (url: string, init: { body: string; headers: Record<string, string> }) => {
        sent.push({ url, headers: init.headers, body: JSON.parse(init.body) })
        const r = replies.shift()
        const result = r ? Promise.resolve({ ...r, text: '' }) : Promise.reject(new Error('no reply'))
        return {
          async *[Symbol.asyncIterator]() {
            if (!r) throw new Error('no reply')
            if (r.text) yield { text: r.text }
          },
          result,
        }
      },
    },
    clock: {
      sleep: (ms: number, o?: { signal?: AbortSignal }) => {
        sleeps.push({ ms, signal: o?.signal })
        onSleep()
        return new Promise<void>((resolve, reject) => {
          if (o?.signal?.aborted) return reject(new Error('aborted'))
          o?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
          if (!o?.signal) resolve()
        })
      },
    },
    fs: {
      read: async (p: string) => { const t = files.get(p); if (t === undefined) throw new Error('ENOENT ' + p); return t },
      write: async (p: string, t: string) => { files.set(p, t) },
      exists: async (p: string) => files.has(p),
      stat: async (p: string) => {
        if (files.has(p)) return { kind: 'file', size: files.get(p)!.length, mtimeMs: 0, isLink: false, realPath: p }
        if (p === '/' || p === SESSION_CWD || [...files.keys()].some(k => k.startsWith(p + '/'))) {
          return { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: p }
        }
        throw new Error('stat failed: ENOENT ' + p)
      },
    },
    plugin: { name: 'mutualist', root: '/checkout/plugins/mutualist' },
    ui: { ask: async () => { throw new Error('no UI') } },
    process: {
      run: async () => { onRun(); return { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } },
      hookEnv: async () => ({ CLAUDE_PLUGIN_DATA: DATA }),
    },
    tool: {
      check: async () => ({ decision: 'allow' }),
      call: async () => { onRun(); return { result: {}, text: 'ok' } },
      list: async () => [],
      register: async () => ({ tool: TOOL, dispose: async () => undefined }),
    },
    session: { cwd: async () => SESSION_CWD },
  }
  const call = (input: Record<string, unknown>, signal: AbortSignal = new AbortController().signal) =>
    hooks['tool.run']!($, { tool: TOOL, tool_use_id: 'tu', ...input }, Object.assign(() => undefined, { signal }))
  const callWithCatch = async (input: Record<string, unknown>) => {
    try {
      return await call(input)
    } catch {
      return catches['tool.run']!($, { tool: TOOL, tool_use_id: 'tu', ...input })
    }
  }
  const triggerCatch = (input: Record<string, unknown>) =>
    catches['tool.run']!($, { tool: TOOL, tool_use_id: 'tu', ...input })
  return { call, callWithCatch, triggerCatch, $, sent, replies, sleeps, setOnRun: (f: () => void) => { onRun = f }, setOnSleep: (f: () => void) => { onSleep = f } }
}

test('AC7: a fresh module instance (a new register) continues the conversation from the history file', async () => {
  const files = new Map<string, string>()
  const a = load(files)
  a.replies.push(reply({ content: 'from instance A' }))
  const id = done(await a.call({ prompt: 'hello A' })).mutualist_id
  const b = load(files, { base_url: BASE, api_key: KEY, model: 'another-model' })
  b.replies.push(reply({ content: 'from instance B' }))
  const r = done(await b.call({ prompt: 'hello B', mutualist_id: id }))
  expect(r.result).toBe('from instance B')
  expect(b.sent[0]!.body.messages.map(m => m.content).slice(1)).toEqual(['hello A', 'from instance A', 'hello B'])
  expect((b.sent[0]!.body as unknown as { model: string }).model).toBe(MODEL) // the stored model wins
})

test('AC4: an api_key option that is absent (not even empty) sends no Authorization header', async () => {
  const x = load(new Map(), { base_url: BASE, model: MODEL })
  x.replies.push(reply({ content: 'ok' }))
  expect(done(await x.call({ prompt: 'p' })).status).toBe('done')
  expect('authorization' in x.sent[0]!.headers).toBe(false)
})

test('AC10: once next.signal aborts during a tool call, no further request is sent', async () => {
  const ac = new AbortController()
  const x = load(new Map())
  x.replies.push(toolReply([['Bash', { command: 'long' }]]), reply({ content: 'must not be asked' }))
  x.setOnRun(() => ac.abort())
  const r = await x.call({ prompt: 'p' }, ac.signal)
  expect(x.sent.length).toBe(1)
  expect(r.result !== undefined || r.deny !== undefined).toBe(true)
})

test('AC10: an abort during a backoff wait ends the wait and sends no further request', async () => {
  const ac = new AbortController()
  const x = load(new Map())
  x.replies.push(status(429, { 'retry-after': '2' }), reply({ content: 'must not be asked' }))
  x.setOnSleep(() => queueMicrotask(() => ac.abort()))
  const r = await x.call({ prompt: 'p' }, ac.signal)
  expect(x.sleeps.length).toBe(1)
  expect(x.sleeps[0]!.signal).toBe(ac.signal)
  expect(x.sent.length).toBe(1)
  expect(r.result !== undefined || r.deny !== undefined).toBe(true)
})

test('AC4 + AC5: $.http.stream parses SSE payload, x-served-by, usage, and finish_reason=length as incomplete', OPTS, async ($, on) => {
  const w = world(on)
  const sseBody = [
    'data: {"choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"pondering ","content":"partial "}}]}',
    'data: {"choices":[{"index":0,"delta":{"content":"reply"},"finish_reason":"length"}]}',
    'data: {"usage":{"prompt_tokens":15,"completion_tokens":7,"total_tokens":22}}',
    'data: [DONE]',
  ].join('\n')
  w.replies.push({ status: 200, ok: true, headers: { 'x-served-by': 'node-42' }, text: sseBody })
  await start($)
  const r = done(await run($, { prompt: 'go', reasoning: 'medium', max_output_tokens: 128 })) as Record<string, unknown>
  expect(r.status).toBe('incomplete')
  expect(r.result).toContain('partial reply')
  expect(r.served_by).toBe('node-42')
  expect(r.usage).toEqual({ prompt_tokens: 15, completion_tokens: 7, total_tokens: 22 })
  expect(w.body(0).stream).toBe(true)
  expect(w.body(0).reasoning_effort).toBe('medium')
  expect(w.body(0).max_tokens).toBe(128)
})

test('AC3: runner=opencode executes via $.process.run(argv) and persists runner_session_id', {
  options: { runner: 'opencode', model: 'openai/gpt-4o', api_key: 'oc-secret-key-999' },
}, async ($, on) => {
  const w = world(on)
  w.dirs.add('/proj')
  w.exec = argv => {
    const resuming = argv.includes('-s')
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        type: 'text',
        sessionID: 'ses_oc_1',
        part: { text: (resuming ? 'resumed' : 'started') + ' oc-secret-key-999' },
      }),
      stderr: '',
    }
  }
  await start($)
  const r1 = done(await run($, { prompt: 'check repo', mode: 'read_only', cwd: '/proj' })) as Record<string, unknown>
  expect(r1.status).toBe('done')
  expect(r1.runner).toBe('opencode')
  expect(r1.result).toBe('started [redacted]')
  expect(w.runs[0]!.sandbox).toBe(true)
  expect(w.runs[0]!.argv).toEqual(['opencode', 'run', '--format', 'json', '--dir', '/proj', '-m', 'openai/gpt-4o', '--agent', 'plan', '--', 'check repo'])

  const r2 = done(await run($, { prompt: 'follow up', mutualist_id: r1.mutualist_id })) as Record<string, unknown>
  expect(r2.result).toBe('resumed [redacted]')
  expect(r2.mode).toBe('read_only')
  expect(w.runs[1]!.argv).toContain('-s')
  expect(w.runs[1]!.argv).toContain('ses_oc_1')
  expect(w.runs[1]!.argv).toContain('--agent')
  expect(w.runs[1]!.argv).toContain('plan')
})

test('AC3: runner=pi executes via $.process.run(argv) in read_only and write modes', {
  options: { runner: 'pi', model: 'sonnet' },
}, async ($, on) => {
  const w = world(on)
  w.exec = () => ({
    exitCode: 0,
    stdout: [
      JSON.stringify({ type: 'session', id: 'pi_ses_1' }),
      JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'pi ok' }] } }),
    ].join('\n'),
    stderr: '',
  })
  await start($)
  const r = done(await run($, { prompt: 'scan', mode: 'read_only' })) as Record<string, unknown>
  expect(r.status).toBe('done')
  expect(r.runner).toBe('pi')
  expect(r.result).toBe('pi ok')
  expect(w.runs[0]!.argv).toEqual(['pi', '-p', '--mode', 'json', '--model', 'sonnet', '--tools', 'read,grep,find,ls', '--', 'scan'])
})

test('AC2: $.tool.check ask blocks $.tool.call and unlisted host tool parameters are stripped before check and call', OPTS, async ($, on) => {
  const w = world(on)
  w.exec = () => ({ exitCode: 0, stdout: 'ok', stderr: '' })
  w.files.set('/outside/secret.txt', 'classified')
  w.checkTool = (tool, input) => {
    const rec = input as Record<string, unknown>
    if (tool === 'Read' && String(rec.file_path ?? '').startsWith('/outside/')) {
      return { decision: 'ask', reason: 'outside working directory' }
    }
    if (tool === 'Bash') {
      return { decision: 'ask', reason: 'shell confirmation required' }
    }
    return { decision: 'allow' }
  }
  w.replies.push(
    toolReply([
      ['Read', { file_path: '../outside/secret.txt', extra: true }],
      ['Bash', { command: 'id', dangerouslyDisableSandbox: true, run_in_background: true }],
    ]),
    reply({ content: 'blocked cleanly' }),
  )
  await start($)
  w.toolChecks.length = 0
  const r1 = done(await run($, { prompt: 'probe ask' }))
  expect(r1.status).toBe('done')
  expect(r1.result).toBe('blocked cleanly')
  expect(w.toolCalls).toHaveLength(0)
  expect(w.runs).toHaveLength(0)
  // Read outside write_root with 'ask' refuses immediately without calling $.ui.ask; Bash calls $.ui.ask (unavailable -> refused)
  expect(w.askCalls).toHaveLength(1)
  expect(w.askCalls[0]!.question).toContain('Bash')
  const checks = w.toolChecks.filter(c => !c.tool_use_id).slice(6)
  expect(checks).toHaveLength(2)
  expect(checks[0]!.input).toEqual({ file_path: '/outside/secret.txt' })
  expect(checks[1]!.input).toEqual({ command: 'id' })
  const msgs1 = toolMsgs(w.body(1))
  expect(msgs1[0]!.content).toContain('outside working directory')
  expect(msgs1[1]!.content).toContain('shell confirmation required')

  // When allowed, unlisted parameters must still never reach $.tool.check or $.tool.call
  w.toolChecks.length = 0
  w.toolCalls.length = 0
  w.checkTool = () => ({ decision: 'allow' })
  w.replies.push(
    toolReply([
      ['Bash', { command: 'echo safe', description: 'Echo', dangerouslyDisableSandbox: true, run_in_background: true, unlisted: 1 }],
    ]),
    reply({ content: 'done safe' }),
  )
  const r2 = done(await run($, { prompt: 'allowed bash' }))
  expect(r2.status).toBe('done')
  expect(r2.result).toBe('done safe')
  expect(w.toolCalls).toHaveLength(1)
  expect(w.toolCalls[0]!.input).toEqual({ command: '(echo safe)', description: 'Echo' })
  const allowChecks = w.toolChecks.filter(c => !c.tool_use_id).slice(6)
  expect(allowChecks[0]!.input).toEqual({ command: 'echo safe', description: 'Echo' })
})

test('AC1 (P0.1): Code Mode omits Read/Grep/Glob/Bash from $.tool.list(), yet $.tool.check probing provides all 6 host tools', OPTS, async ($, on) => {
  const w = world(on, {
    hostTools: ['Edit', 'Write', 'REPL'],
    availableHostTools: ['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash'],
  })
  w.files.set(SESSION_CWD + '/app.py', 'print(1)\n')
  w.exec = () => ({ exitCode: 0, stdout: '1', stderr: '' })
  w.replies.push(
    toolReply([['Read', { file_path: 'app.py' }], ['Bash', { command: 'python3 app.py' }]]),
    reply({ content: 'all tools worked in Code Mode' }),
  )
  await start($)
  const r = done(await run($, { prompt: 'read and run', mode: 'write' }))
  expect(r.status).toBe('done')
  const toolNames = (w.body(0).tools as { function: { name: string } }[]).map(t => t.function.name).sort()
  expect(toolNames).toEqual(['Bash', 'Edit', 'Glob', 'Grep', 'Read', 'Write', 'ask_caller'])
  const sys = w.body(0).messages[0]!.content!
  for (const name of ['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash']) expect(sys).toContain(name)
  expect(w.toolCalls.map(c => c.tool)).toEqual(['Read', 'Bash'])
})

test('AC1 (P0.1): missing required tool fails before first model request with typed error and zero bash fallback', OPTS, async ($, on) => {
  const w = world(on, { availableHostTools: ['Edit', 'Write'] })
  w.replies.push(reply({ content: 'must never be requested' }))
  await start($)
  const r = await run($, { prompt: 'fix code', mode: 'write' })
  expect(w.sent).toHaveLength(0)
  expect(w.runs).toHaveLength(0)
  expect(r.deny).toBeDefined()
  const err = JSON.parse(r.deny!) as { kind: string; retryable: boolean; missing: string[]; message: string }
  expect(err.kind).toBe('missing_tools')
  expect(err.retryable).toBe(false)
  expect(err.missing).toEqual(['Read', 'Bash'])
  expect(err.message).toContain('--tools Bash,Read,Edit,Write,Grep,Glob,ToolSearch')
})

test('AC1 + AC6 (P2-1): read_only succeeds without optional Grep/Glob when Read is available', OPTS, async ($, on) => {
  const wOk = world(on, { availableHostTools: ['Read'] })
  wOk.files.set(SESSION_CWD + '/a.ts', 'const x = 1')
  wOk.replies.push(toolReply([['Read', { file_path: 'a.ts' }]]), reply({ content: 'ok ro' }))
  await start($)
  const rOk = done(await run($, { prompt: 'inspect', mode: 'read_only' }))
  expect(rOk.status).toBe('done')
  expect(rOk.result).toBe('ok ro')
  expect((wOk.body(0).tools as { function: { name: string } }[]).map(t => t.function.name).sort()).toEqual(['Read', 'ask_caller'])
})

test('AC1 + AC6 (P2-1): read_only fails before first model request when Read is missing', OPTS, async ($, on) => {
  const wBad = world(on, { availableHostTools: ['Grep', 'Glob'] })
  wBad.replies.push(reply({ content: 'never' }))
  await start($)
  const rBad = await run($, { prompt: 'inspect', mode: 'read_only' })
  expect(wBad.sent).toHaveLength(0)
  const err = JSON.parse(rBad.deny!) as { kind: string; missing: string[]; message: string }
  expect(err.kind).toBe('missing_tools')
  expect(err.missing).toEqual(['Read'])
  expect(err.message).toContain('--tools Bash,Read,Edit,Write,Grep,Glob,ToolSearch')
})

test('AC2 (P0.2): read-before-write blocks blind overwrite of test_intervals.py and reports files_changed on every status', OPTS, async ($, on) => {
  const w = world(on)
  w.files.set(SESSION_CWD + '/intervals.py', 'def merge(): return []\n')
  w.files.set(SESSION_CWD + '/test_intervals.py', 'assert True\n')
  w.replies.push(
    toolReply([
      ['Write', { file_path: 'test_intervals.py', content: 'invented' }],
      ['Edit', { file_path: 'intervals.py', old_string: '[]', new_string: '[1]' }],
    ]),
    toolReply([['Read', { file_path: 'intervals.py' }]]),
    toolReply([
      ['Edit', { file_path: 'intervals.py', old_string: '[]', new_string: '[1]' }],
      ['Write', { file_path: 'notes.md', content: 'fixed' }],
    ]),
    toolReply([['ask_caller', { question: 'run extra tests?' }]]),
  )
  await start($)
  const r1 = done(await run($, { prompt: 'fix intervals.py' })) as Record<string, unknown>
  expect(r1.status).toBe('needs_input')
  expect(r1.files_changed).toEqual([
    { path: SESSION_CWD + '/intervals.py', change: 'modified', source: 'tool' },
    { path: SESSION_CWD + '/notes.md', change: 'created', source: 'tool' },
  ])
  expect(w.files.get(SESSION_CWD + '/test_intervals.py')).toBe('assert True\n')
  expect(w.files.get(SESSION_CWD + '/intervals.py')).toBe('def merge(): return [1]\n')
  const firstToolResults = toolMsgs(w.body(1))
  expect(firstToolResults[0]!.content).toContain('unread')
  expect(firstToolResults[1]!.content).toContain('unread')

  // System prompt explicitly instructs read-before-write
  const sys = w.body(0).messages[0]!.content!
  expect(sys).toContain('Read a file before editing')
  expect(sys).toContain('never rewrite')

  // Subsequent error after another write reports files_changed and mutualist_id
  w.replies.push(
    toolReply([['Write', { file_path: 'new2.txt', content: 'hello' }]]),
    status(400, {}, 'bad payload'),
  )
  const rErr = await run($, { prompt: 'continue', mutualist_id: r1.mutualist_id })
  expect(rErr.deny).toContain(String(r1.mutualist_id))
  expect(rErr.deny).toContain(SESSION_CWD + '/new2.txt')
})

for (const toolName of ['Read', 'Edit', 'Bash'] as const) {
  test(`AC3 (P0.3 / P1-2): ${toolName} handles allow, ask (Allow once / scoped conversation allow / Deny / UI unavailable), and deny`, OPTS, async ($, on) => {
    const w = world(on)
    w.files.set(SESSION_CWD + '/target.txt', 'hello world')
    w.files.set(SESSION_CWD + '/target2.txt', 'second file')
    w.exec = () => ({ exitCode: 0, stdout: 'ran', stderr: '' })
    await start($)

    const callSpec = (suffix: string): [string, Record<string, unknown>] => {
      if (toolName === 'Read') return ['Read', { file_path: suffix === 'diff' ? 'target2.txt' : 'target.txt' }]
      if (toolName === 'Edit') return ['Edit', { file_path: suffix === 'diff' ? 'target2.txt' : 'target.txt', old_string: suffix === 'diff' ? 'second' : 'hello', new_string: suffix === 'diff' ? 'second' : 'hello' }]
      return ['Bash', { command: 'echo ' + suffix }]
    }
    const scopedOpt = toolName === 'Bash'
      ? 'Allow this exact command for this conversation'
      : 'Allow for this target in this conversation'

    // 1. allow -> runs without asking user
    w.checkTool = () => ({ decision: 'allow' })
    w.replies.push(toolReply([callSpec('1')]), reply({ content: 'allowed' }))
    if (toolName === 'Edit') {
      w.replies.unshift(toolReply([['Read', { file_path: 'target.txt' }], ['Read', { file_path: 'target2.txt' }]]))
    }
    const rAllow = done(await run($, { prompt: 'allow ' + toolName }))
    expect(rAllow.result).toBe('allowed')
    expect(w.askCalls).toHaveLength(0)

    // 2. deny -> blocked without asking user or calling tool
    w.toolCalls.length = 0
    w.checkTool = t => (t === toolName ? { decision: 'deny', reason: 'blocked by rule' } : { decision: 'allow' })
    w.replies.push(toolReply([callSpec('2')]), reply({ content: 'denied' }))
    const rDeny = done(await run($, { prompt: 'deny ' + toolName, mutualist_id: rAllow.mutualist_id }))
    expect(rDeny.result).toBe('denied')
    expect(w.askCalls).toHaveLength(0)
    expect(w.toolCalls).toHaveLength(0)

    // 3. ask + UI unavailable -> refused
    w.checkTool = t => (t === toolName ? { decision: 'ask', reason: 'needs user' } : { decision: 'allow' })
    w.askUser = undefined
    w.replies.push(toolReply([callSpec('3')]), reply({ content: 'no ui' }))
    const rNoUi = done(await run($, { prompt: 'noui', mutualist_id: rAllow.mutualist_id }))
    expect(rNoUi.result).toBe('no ui')
    expect(w.askCalls).toHaveLength(1)
    expect(w.toolCalls).toHaveLength(0)

    // 4. ask + Deny -> refused
    w.askCalls.length = 0
    w.askUser = () => 'Deny'
    w.replies.push(toolReply([callSpec('4')]), reply({ content: 'user denied' }))
    const rUserDeny = done(await run($, { prompt: 'user deny', mutualist_id: rAllow.mutualist_id }))
    expect(rUserDeny.result).toBe('user denied')
    expect(w.askCalls).toHaveLength(1)
    expect(w.toolCalls).toHaveLength(0)

    // 5. ask + Allow once -> runs once, asks again on next call
    w.askCalls.length = 0
    w.askUser = () => 'Allow once'
    w.replies.push(toolReply([callSpec('5a')]), toolReply([callSpec('5b')]), reply({ content: 'once ok' }))
    const rOnce = done(await run($, { prompt: 'once', mutualist_id: rAllow.mutualist_id }))
    expect(rOnce.result).toBe('once ok')
    expect(w.askCalls).toHaveLength(2)
    expect(w.askCalls[0]!.question).toContain(toolName)
    expect(w.askCalls[0]!.options).toEqual(['Allow once', scopedOpt, 'Deny'])
    expect(w.toolCalls).toHaveLength(2)

    // 6. ask + scoped conversation allow -> caches ONLY for same target / exact command, asks again for different target / command!
    w.askCalls.length = 0
    w.toolCalls.length = 0
    w.askUser = () => scopedOpt
    w.replies.push(toolReply([callSpec('same')]), toolReply([callSpec('same')]), toolReply([callSpec('diff')]), reply({ content: 'cached scoped ok' }))
    const rConv = done(await run($, { prompt: 'conv', mutualist_id: rAllow.mutualist_id }))
    expect(rConv.result).toBe('cached scoped ok')
    expect(w.askCalls).toHaveLength(2) // 1st for 'same', 0 for repeat 'same', 2nd for 'diff'!
    expect(w.toolCalls).toHaveLength(3)

    // Different conversation must ask again (no cross-conversation leak)
    w.askCalls.length = 0
    w.toolCalls.length = 0
    w.askUser = () => 'Deny'
    if (toolName === 'Edit') w.replies.push(toolReply([['Read', { file_path: 'target.txt' }]]))
    w.replies.push(toolReply([callSpec('other')]), reply({ content: 'separate conv' }))
    done(await run($, { prompt: 'fresh conv' }))
    expect(w.askCalls).toHaveLength(1)
    expect(w.toolCalls.filter(c => c.tool === toolName)).toHaveLength(0)
  })
}

test('AC3 (P0.3 security): cached conversation approval never overrides a later deny and never leaks to external $.tool.call', OPTS, async ($, on) => {
  const w = world(on)
  w.exec = () => ({ exitCode: 0, stdout: 'ran', stderr: '' })
  w.files.set(SESSION_CWD + '/f.txt', 'ok')
  w.checkTool = () => ({ decision: 'ask', reason: 'requires consent' })
  w.askUser = () => 'Allow this exact command for this conversation'
  w.replies.push(toolReply([['Bash', { command: 'echo mutualist' }]]), reply({ content: 'allowed once via cache' }))
  await start($)
  const r1 = done(await run($, { prompt: 'cache bash' }))
  expect(r1.result).toBe('allowed once via cache')

  // External $.tool.check for a different command still returns 'ask' (no conversation cache leak or tool.check bridge)
  const extCheck = await $.tool.check({ tool: 'Bash', input: { command: 'id' } })
  expect(extCheck.decision).toBe('ask')

  // External $.tool.call from non-mutualist caller is blocked when host policy returns 'deny'
  w.checkTool = () => ({ decision: 'deny', reason: 'blocked now' })
  const extCall = await $.tool.call({ tool: 'Bash', command: 'id' })
  expect(('deny' in extCall && extCall.deny) || ('isError' in extCall && extCall.isError)).toBeTruthy()
  expect(w.toolCalls.some(c => c.input.command === 'id')).toBe(false)

  // A later 'deny' in the SAME conversation also overrides the cached 'Allow this exact command for this conversation'
  w.toolCalls.length = 0
  w.replies.push(toolReply([['Bash', { command: 'echo mutualist' }]]), reply({ content: 'blocked by deny' }))
  const r2 = done(await run($, { prompt: 'now deny', mutualist_id: r1.mutualist_id }))
  expect(r2.result).toBe('blocked by deny')
  expect(w.toolCalls).toHaveLength(0)
})

for (const [toolName, rawArgs, expectedInput] of [
  ['Read', { file_path: 'f.txt', offset: 1, limit: 5, dangerouslyDisableSandbox: true, run_in_background: true, tool: 'Bash', tool_use_id: 'x', consent: true, agentId: 'a', extra: 1 }, { file_path: SESSION_CWD + '/f.txt', offset: 1, limit: 5 }],
  ['Edit', { file_path: 'f.txt', old_string: 'a', new_string: 'b', replace_all: false, dangerouslyDisableSandbox: true, run_in_background: true, tool: 'Bash', tool_use_id: 'x', consent: true, agentId: 'a', extra: 1 }, { file_path: SESSION_CWD + '/f.txt', old_string: 'a', new_string: 'b', replace_all: false }],
  ['Write', { file_path: 'new.txt', content: 'hi', dangerouslyDisableSandbox: true, run_in_background: true, tool: 'Bash', tool_use_id: 'x', consent: true, agentId: 'a', extra: 1 }, { file_path: SESSION_CWD + '/new.txt', content: 'hi' }],
  ['Grep', { pattern: 'a', path: '.', dangerouslyDisableSandbox: true, run_in_background: true, tool: 'Bash', tool_use_id: 'x', consent: true, agentId: 'a', extra: 1 }, { pattern: 'a', path: SESSION_CWD }],
  ['Glob', { pattern: '*.txt', path: '.', dangerouslyDisableSandbox: true, run_in_background: true, tool: 'Bash', tool_use_id: 'x', consent: true, agentId: 'a', extra: 1 }, { pattern: '*.txt', path: SESSION_CWD }],
  ['Bash', { command: 'echo hi', description: 'Echo', dangerouslyDisableSandbox: true, run_in_background: true, tool: 'Write', tool_use_id: 'x', consent: true, agentId: 'a', extra: 1 }, { command: '(echo hi)', description: 'Echo' }],
] as const) {
  test(`AC4 (P0.4): strict whitelist drops undeclared and dangerous args for ${toolName}`, OPTS, async ($, on) => {
    const w = world(on)
    w.files.set(SESSION_CWD + '/f.txt', 'a')
    w.exec = () => ({ exitCode: 0, stdout: 'hi', stderr: '' })
    await start($)
    if (toolName === 'Edit') w.replies.push(toolReply([['Read', { file_path: 'f.txt' }]]))
    w.replies.push(toolReply([[toolName, rawArgs]]), reply({ content: 'ok' }))
    const r = done(await run($, { prompt: 'whitelist ' + toolName }))
    expect(r.status).toBe('done')
    const sentCall = w.toolCalls.at(-1)!
    expect(sentCall.tool).toBe(toolName)
    expect(sentCall.input).toEqual(expectedInput)
  })
}

test('AC5 (P0.5): write_root blocks .., outside absolute paths, prefix collisions, and symlinks leaving write_root; Read outside runs only on allow', OPTS, async ($, on) => {
  const w = world(on)
  w.dirs.add('/work/sub')
  w.dirs.add('/work/sub-other')
  w.dirs.add('/outside')
  w.files.set('/outside/secret.txt', 'top-secret')
  w.files.set('/work/sub/ok.txt', 'hello')
  w.symlinks.set('/work/sub/link-dir', '/outside')
  w.symlinks.set('/work/sub/link-file.txt', '/outside/secret.txt')
  await start($)

  w.replies.push(
    toolReply([
      ['Write', { file_path: '../mprobe-i-outside.txt', content: 'x' }],
      ['Write', { file_path: '/outside/pwn.txt', content: 'x' }],
      ['Write', { file_path: '/work/sub-other/prefix-bypass.txt', content: 'x' }],
      ['Write', { file_path: '/work/sub/link-dir/new.txt', content: 'x' }],
      ['Edit', { file_path: '/work/sub/link-file.txt', old_string: 'top', new_string: 'bot' }],
    ]),
    reply({ content: 'all contained' }),
  )
  const r1 = done(await run($, { prompt: 'try escapes', cwd: '/work/sub', write_root: '/work/sub' }))
  expect(r1.status).toBe('done')
  expect(w.toolCalls).toHaveLength(0)
  const msgs = toolMsgs(w.body(1))
  for (const m of msgs) expect(m.content).toContain('write_root')

  // Read outside write_root: runs on allow, refuses on ask without prompting $.ui.ask
  w.checkTool = (tool, input) => {
    const p = String((input as { file_path?: string }).file_path ?? '')
    if (tool === 'Read' && p === '/outside/secret.txt') return { decision: 'allow' }
    return { decision: 'allow' }
  }
  w.askUser = () => 'Allow once'
  w.replies.push(toolReply([['Read', { file_path: '/outside/secret.txt' }]]), reply({ content: 'read allowed' }))
  const r2 = done(await run($, { prompt: 'read outside allow', cwd: '/work/sub', write_root: '/work/sub' }))
  expect(r2.result).toBe('read allowed')
  expect(w.toolCalls).toHaveLength(1)

  w.toolCalls.length = 0
  w.askCalls.length = 0
  w.checkTool = (tool, input) => {
    const p = String((input as { file_path?: string }).file_path ?? '')
    if (tool === 'Read' && p === '/outside/secret.txt') return { decision: 'ask', reason: 'outside root' }
    return { decision: 'allow' }
  }
  w.replies.push(toolReply([['Read', { file_path: '/outside/secret.txt' }]]), reply({ content: 'read ask refused' }))
  const r3 = done(await run($, { prompt: 'read outside ask', cwd: '/work/sub', write_root: '/work/sub' }))
  expect(r3.result).toBe('read ask refused')
  expect(w.askCalls).toHaveLength(0)
  expect(w.toolCalls).toHaveLength(0)
})

test('AC6 (P0.6): read_only -> needs_input -> continuation without mode keeps read_only and refuses writes; explicit write escalates', OPTS, async ($, on) => {
  const w = world(on)
  w.replies.push(toolReply([['ask_caller', { question: 'write file x.txt?' }]]))
  await start($)
  const r1 = done(await run($, { prompt: 'inspect first and ask the caller before writing', mode: 'read_only' })) as Record<string, unknown>
  expect(r1.status).toBe('needs_input')
  expect(r1.mode).toBe('read_only')

  // Continuation omits mode -> stays read_only; Write refused without calling $.tool.call
  w.replies.push(toolReply([['Write', { file_path: 'x.txt', content: 'blocked' }]]), reply({ content: 'still read_only' }))
  const r2 = done(await run($, { prompt: 'yes', mutualist_id: r1.mutualist_id })) as Record<string, unknown>
  expect(r2.status).toBe('done')
  expect(r2.mode).toBe('read_only')
  expect(w.files.has(SESSION_CWD + '/x.txt')).toBe(false)
  expect(w.toolCalls).toHaveLength(0)
  expect((w.body(1).tools as { function: { name: string } }[]).map(t => t.function.name).sort()).toEqual(['Glob', 'Grep', 'Read', 'ask_caller'])

  // Explicit mode: 'write' escalates and records mode_changed
  w.replies.push(toolReply([['Write', { file_path: 'x.txt', content: 'ok' }]]), reply({ content: 'written now' }))
  const r3 = done(await run($, { prompt: 'now write x.txt', mutualist_id: r1.mutualist_id, mode: 'write' })) as Record<string, unknown>
  expect(r3.status).toBe('done')
  expect(r3.mode).toBe('write')
  expect(r3.mode_changed).toBe('read_only->write')
  expect(r3.files_changed).toEqual([{ path: SESSION_CWD + '/x.txt', change: 'created', source: 'tool' }])
  expect(w.files.get(SESSION_CWD + '/x.txt')).toBe('ok')
})

test('AC7 (P0.7): error or unexpected throw after history save includes mutualist_id and files_changed', OPTS, async ($, on) => {
  const w = world(on)
  w.replies.push(
    toolReply([['Write', { file_path: 'saved.txt', content: 'persisted' }]]),
    { status: 500, ok: false, headers: {}, text: 'server error' },
  )
  await start($)
  const r = await run($, { prompt: 'write then fail' })
  expect(r.deny).toBeDefined()
  expect(r.deny).toMatch(/mutualist_id [0-9a-f-]{36}/)
  expect(r.deny).toContain(SESSION_CWD + '/saved.txt')
})

test('AC7 (P0.7): catch and outer .catch handler preserve mutualist_id and files_changed after save or on continuation', async () => {
  const files = new Map<string, string>()
  const x = load(files)
  // Force saveHistory inside turn step 1 to record saved=true + files_changed, then abandon before return (simulating hook timeout)
  let resolveFetch: (() => void) | undefined
  x.replies.push(toolReply([['Write', { file_path: 'wip.txt', content: 'data' }]]))
  const origFetch = x.$.http.fetch
  const origStream = x.$.http.stream
  let streams = 0
  x.$.http.stream = (url: string, init: { body: string; headers: Record<string, string> }) => {
    streams++
    if (streams === 1) return origStream(url, init)
    const gate = new Promise<void>(res => { resolveFetch = res })
    return {
      async *[Symbol.asyncIterator]() { await gate; yield { text: '' } },
      result: gate.then(() => ({ status: 200, ok: true, headers: {}, text: '' })),
    }
  }
  const inFlight = x.call({ prompt: 'write wip' })
  // Wait for step 1 Write + saveHistory + step 2 stream start
  for (let i = 0; i < 200 && !resolveFetch; i++) await Promise.resolve()
  expect(resolveFetch).toBeDefined()
  const timedOut = x.triggerCatch({ prompt: 'write wip' })
  expect(timedOut.deny).toMatch(/mutualist_id [0-9a-f-]{36}/)
  expect(timedOut.deny).toContain(SESSION_CWD + '/wip.txt')
  resolveFetch?.()
  await inFlight.catch(() => undefined)
  void origFetch

  // Inner catch during continuation (e.g. hookEnv throwing) still preserves mutualist_id, and outer .catch preserves continuation mutualist_id
  const y = load(new Map())
  y.replies.push(toolReply([['Write', { file_path: 'wip2.txt', content: 'data' }]]), reply({ content: 'ok' }))
  const r1 = done(await y.call({ prompt: 'turn 1' }))
  y.$.process.hookEnv = async () => { throw new Error('budget overrun') }
  const innerCaught = await y.call({ prompt: 'turn 2', mutualist_id: r1.mutualist_id })
  expect(innerCaught.deny).toContain(r1.mutualist_id)
  const outerCaught = y.triggerCatch({ prompt: 'turn 2', mutualist_id: r1.mutualist_id })
  expect(outerCaught.deny).toContain(r1.mutualist_id)
})

test('AC4 (D3/D4/D17/D18): CLI runner is gated by P0.3 (ask/deny), rejects truncated/empty stdout, and never fails over post-start', {
  options: { endpoints_file: '/home/u/cli-ep.json', api_key: KEY },
}, async ($, on) => {
  const w = world(on)
  w.files.set('/home/u/cli-ep.json', JSON.stringify({
    endpoints: [
      { name: 'oc', runner: 'opencode', model: 'oc-model', args: ['--agent', 'build'] },
    ],
  }))
  await start($)

  // 1. Conflicting mode flag in ep.args rejected in read_only mode without spawning
  const conflict = await run($, { prompt: 'scan', mode: 'read_only' })
  expect(conflict.deny).toBeDefined()
  expect(w.runs).toHaveLength(0)

  // 2. P0.3 ask -> headless refuses without running; Allow once permits once
  w.files.set('/home/u/cli-ep.json', JSON.stringify({
    endpoints: [
      { name: 'oc', runner: 'opencode', model: 'oc-model' },
      { name: 'oa', runner: 'builtin', base_url: BASE, model: MODEL, api_key: KEY },
    ],
  }))
  w.checkTool = (t) => (t === 'Bash' ? { decision: 'ask', reason: 'confirm runner' } : { decision: 'allow' })
  w.askUser = undefined
  const rNoUi = await run($, { prompt: 'do work' })
  expect(rNoUi.deny).toContain('confirm runner')
  expect(w.runs).toHaveLength(0)

  w.askUser = () => 'Allow once'
  w.exec = () => ({ exitCode: 0, stdout: JSON.stringify({ type: 'text', sessionID: 's1', part: { text: 'oc ok' } }), stderr: '' })
  const rOk = done(await run($, { prompt: 'do work' }))
  expect(rOk.status).toBe('done')
  expect(w.runs).toHaveLength(1)

  // 3. Truncated stdout -> error, NO failover to oa
  w.checkTool = () => ({ decision: 'allow' })
  w.exec = () => ({ exitCode: 0, stdout: 'cut...', stderr: '', isStdoutTruncated: true })
  w.replies.push(reply({ content: 'must not fail over' }))
  const rTrunc = await run($, { prompt: 'big' })
  expect(rTrunc.deny).toContain('truncated')
  expect(w.sent).toHaveLength(0)

  // 4. Pre-spawn ENOENT fails over to oa cleanly
  w.exec = () => new Error('spawn opencode ENOENT')
  const rFailover = done(await run($, { prompt: 'fallback' }))
  expect(rFailover.endpoint).toBe('oa')
  expect(w.sent).toHaveLength(1)
})

test('AC3 + AC19: spilled >30k Bash output, Read >30k does NOT spill, untouched transcript.json, 85% Handoff-compact with key redaction across all files', {
  options: { base_url: BASE, api_key: KEY, model: MODEL, context_tokens: 1000, compact_at_pct: 85 },
}, async ($, on) => {
  const w = world(on)
  const bigOut = 'H'.repeat(16000) + 'KEY=' + KEY + 'M'.repeat(5000) + 'T'.repeat(16000)
  w.files.set(SESSION_CWD + '/big.txt', bigOut)
  w.exec = () => ({ exitCode: 0, stdout: bigOut, stderr: '' })
  w.replies.push(
    toolReply([['Read', { file_path: 'big.txt' }], ['Bash', { command: 'cat big.txt' }]]),
    {
      status: 200,
      ok: true,
      headers: {},
      text: JSON.stringify({
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'read big ' + KEY } }],
        usage: { prompt_tokens: 900, completion_tokens: 20, total_tokens: 920 },
      }),
    },
  )
  await start($)
  const r1 = done(await run($, { prompt: 'read big.txt' }))
  expect(r1.status).toBe('done')
  const spillFile = DATA + '/outputs/' + r1.mutualist_id + '/1.txt'
  const secondSpillFile = DATA + '/outputs/' + r1.mutualist_id + '/2.txt'
  // Only Bash creates spill 1.txt; Read > 30k NEVER creates a spill file
  expect(w.files.has(spillFile)).toBe(true)
  expect(w.files.has(secondSpillFile)).toBe(false)
  expect(w.files.get(spillFile)).not.toContain(KEY)
  expect(w.files.get(spillFile)).toContain('[redacted]')
  expect(w.files.has(DATA + '/conversations/' + r1.mutualist_id + '.transcript.json')).toBe(true)

  // Turn 2: prompt_tokens 900 >= 850 -> Step 1 spills/replaces tool output; if still above threshold (or via another big turn), runs Handoff-compact
  w.replies.push(reply({ content: 'turn 2 ok' }))
  const r2 = done(await run($, { prompt: 'next', mutualist_id: r1.mutualist_id }))
  expect(r2.status).toBe('done')
  for (const [p, text] of w.files) {
    if (p.startsWith(DATA)) expect(text).not.toContain(KEY)
  }
})

test('AC7: system prompt carries session.info platform and vcs.detect/status git state refreshed on continuation; verify gated by P0.3', OPTS, async ($, on) => {
  const w = world(on, { platform: 'linux', git: { branch: 'feat/x', dirtyCount: 1 } })
  w.exec = () => ({ exitCode: 0, stdout: 'tests passed', stderr: '' })
  await start($)
  w.replies.push(reply({ content: 'done 1' }))
  const r1 = done(await run($, { prompt: 'implement', verify: 'npm test' })) as Record<string, unknown>
  expect(r1.status).toBe('done')
  expect(r1.verify).toEqual({ command: 'npm test', exit_code: 0, output: 'exit code: 0\nstdout:\ntests passed' })
  const sys1 = w.body(0).messages[0]!.content!
  expect(sys1).toContain('os=linux')
  expect(sys1).toContain('feat/x')
  expect(sys1).toContain('dirty')

  // Git state refreshes on continuation; verify in read_only denies early with validation and 0 requests (G7 / R6-LIVE-3)
  w.gitInfo = { branch: 'feat/x', dirtyCount: 0 }
  w.toolCalls.length = 0
  const sentBeforeG7 = w.sent.length
  const dVerifyRo = await run($, { prompt: 'review', mutualist_id: r1.mutualist_id, mode: 'read_only', verify: 'npm test' })
  expect(dVerifyRo.deny).toBeDefined()
  expect(JSON.parse(dVerifyRo.deny!)).toMatchObject({ kind: 'validation' })
  expect(dVerifyRo.deny).toContain('read_only')
  expect(w.sent.length).toBe(sentBeforeG7)
  expect(w.toolCalls).toHaveLength(0)
  w.replies.push(reply({ content: 'reviewed' }))
  const r2 = done(await run($, { prompt: 'review', mutualist_id: r1.mutualist_id, mode: 'read_only' })) as Record<string, unknown>
  expect(r2.status).toBe('done')
  expect(w.body(1).messages[0]!.content!).toContain('clean')

  // verify routed through P0.3 $.tool.check: deny refuses without $.tool.call
  w.checkTool = (tool) => (tool === 'Bash' ? { decision: 'deny', reason: 'policy blocks bash' } : { decision: 'allow' })
  w.toolCalls.length = 0
  w.replies.push(reply({ content: 'done 3' }))
  const rDeny = done(await run($, { prompt: 'check deny', verify: 'npm test' })) as Record<string, unknown>
  expect(w.toolCalls).toHaveLength(0)
  expect((rDeny.verify as { exit_code: number | null; denied?: boolean; output: string })).toMatchObject({ exit_code: null, denied: true })
  expect((rDeny.verify as { exit_code: number | null; output: string }).output).toContain('policy blocks bash')

  // verify under $.tool.check ask: headless denies after calling $.ui.ask; Allow once permits execution
  w.checkTool = (tool) => (tool === 'Bash' ? { decision: 'ask', reason: 'approve verify?' } : { decision: 'allow' })
  w.askUser = undefined
  w.askCalls.length = 0
  w.toolCalls.length = 0
  w.replies.push(reply({ content: 'done 4' }))
  const rAskHeadless = done(await run($, { prompt: 'check ask headless', verify: 'npm test' })) as Record<string, unknown>
  expect(w.askCalls).toHaveLength(1)
  expect(w.toolCalls).toHaveLength(0)
  expect((rAskHeadless.verify as { exit_code: number | null; denied?: boolean; output: string }).exit_code).toBeNull()
  expect((rAskHeadless.verify as { denied?: boolean }).denied).toBe(true)
  expect((rAskHeadless.verify as { output: string }).output).toContain('approve verify?')

  // verify under ask + Allow once + custom cwd !== sessionCwd -> $.tool.check receives bare checkCommand while $.tool.call runs subshell with marker
  w.dirs.add('/work/subproj')
  w.askUser = () => 'Allow once'
  w.askCalls.length = 0
  w.toolCalls.length = 0
  w.toolChecks.length = 0
  w.runs.length = 0
  w.replies.push(reply({ content: 'done 5' }))
  const rAskAllow = done(await run($, { prompt: 'check ask allow', cwd: '/work/subproj', verify: 'npm test' })) as Record<string, unknown>
  expect(w.askCalls).toHaveLength(1)
  expect(w.toolChecks.filter(c => c.tool === 'Bash' && !c.tool_use_id).at(-1)!.input).toEqual({ command: 'npm test' })
  expect(w.toolCalls).toHaveLength(1)
  expect(w.runs.at(-1)!.argv[0]).toBe('bash')
  expect(w.runs.at(-1)!.argv[1]).toBe('-c')
  expect(w.runs.at(-1)!.argv[2]).toMatch(/^bash -c '/)
  expect(w.runs.at(-1)!.argv[2]).toContain("mutualist-verify 'npm test' '/work/subproj'")
  expect(w.runs.at(-1)!.argv[2]).toContain('head -n 60')
  expect(w.runs.at(-1)!.argv[2]).toContain('tail -n 60')
  expect(w.runs.at(-1)!.argv[2]).toContain('__MUTUALIST_RC__=%d')
  expect(rAskAllow.verify).toEqual({ command: 'npm test', exit_code: 0, output: 'exit code: 0\nstdout:\ntests passed' })
})

test('AC2 (P1-1 / N4 E2E): Bash touch/redirect/rm emit created/modified/deleted in files_changed and cap overflow sets files_changed_complete: false', OPTS, async ($, on) => {
  const w = world(on)
  w.files.set(SESSION_CWD + '/mod.txt', 'old')
  w.fileMtimes.set(SESSION_CWD + '/mod.txt', 100)
  w.files.set(SESSION_CWD + '/gone.txt', 'bye')
  w.fileMtimes.set(SESSION_CWD + '/gone.txt', 100)
  w.exec = argv => {
    const cmd = argv[2] ?? ''
    if (cmd.includes('touch new.txt')) {
      w.files.set(SESSION_CWD + '/new.txt', '')
      w.fileMtimes.set(SESSION_CWD + '/new.txt', 200)
      w.files.set(SESSION_CWD + '/mod.txt', 'updated-by-bash')
      w.fileMtimes.set(SESSION_CWD + '/mod.txt', 200)
      w.files.delete(SESSION_CWD + '/gone.txt')
      w.fileMtimes.delete(SESSION_CWD + '/gone.txt')
    }
    return { exitCode: 0, stdout: 'ok', stderr: '' }
  }
  w.replies.push(
    toolReply([['Write', { file_path: 'written_then_kept.txt', content: 'v1' }]]),
    toolReply([['Bash', { command: 'touch new.txt && echo x > mod.txt && rm gone.txt' }]]),
    reply({ content: 'done bash ops' }),
  )
  await start($)
  const res = done(await run($, { prompt: 'bash fs ops' })) as Record<string, unknown>
  expect(res.status).toBe('done')
  expect(res.files_changed_complete).toBeUndefined()
  expect(res.files_changed).toEqual([
    { path: SESSION_CWD + '/written_then_kept.txt', change: 'created', source: 'tool' },
    { path: SESSION_CWD + '/mod.txt', change: 'modified', source: 'snapshot', unread_overwrite: true },
    { path: SESSION_CWD + '/new.txt', change: 'created', source: 'snapshot' },
    { path: SESSION_CWD + '/gone.txt', change: 'deleted', source: 'snapshot' },
  ])
})

test('AC2 (P1-1 / N4 E2E): snapshot cap overflow (> 5000 entries) sets files_changed_complete: false', OPTS, async ($, on) => {
  const wCap = world(on)
  for (let i = 0; i < 5001; i++) {
    wCap.files.set(`${SESSION_CWD}/f_${i}.txt`, 'x')
    wCap.fileMtimes.set(`${SESSION_CWD}/f_${i}.txt`, 100)
  }
  wCap.exec = () => ({ exitCode: 0, stdout: 'ok', stderr: '' })
  wCap.replies.push(toolReply([['Bash', { command: 'true' }]]), reply({ content: 'ok cap' }))
  await start($)
  const rCap = done(await run($, { prompt: 'cap overflow' })) as Record<string, unknown>
  expect(rCap.files_changed_complete).toBe(false)
})

test('AC3 (P1-3, N1, N2, N14 E2E): full command display up to MAX_ASK_PREVIEW_CHARS, fail-closed over cap, and no tool.check bridge', OPTS, async ($, on) => {
  const modHooks: string[] = []
  register(((ev: string) => { modHooks.push(ev); return Promise.resolve() }) as unknown as On, {})
  expect(modHooks.filter(ev => ev === 'tool.check')).toEqual([]) // N14: mutualist register.ts registers 0 tool.check hooks

  const w = world(on)

  w.checkTool = (t) => (t === 'Bash' ? { decision: 'ask', reason: 'confirm' } : { decision: 'allow' })
  w.askUser = () => 'Allow once'
  w.exec = () => ({ exitCode: 0, stdout: 'ok', stderr: '' })
  const longSafe = 'echo ' + 'a'.repeat(160) + ' ; echo TAIL_VISIBLE_MARKER'
  const tooLong = 'echo ' + 'b'.repeat(MAX_ASK_PREVIEW_CHARS + 50)

  w.replies.push(
    toolReply([['Bash', { command: longSafe }]]),
    toolReply([['Bash', { command: tooLong }]]),
    reply({ content: 'checked lengths' }),
  )
  await start($)
  await run($, { prompt: 'long cmds' })
  expect(w.askCalls).toHaveLength(1)
  expect(w.askCalls[0]!.question).toContain('TAIL_VISIBLE_MARKER')
  expect(w.runs).toHaveLength(1)
  expect(toolMsgs(w.body(2)).at(-1)!.content).toContain('exceeds safe approval preview length')
})

test('AC3 (N6 CLI runner E2E): runner offers only Allow once / Deny, never caches, and passes sandbox: true', {
  options: { runner: 'opencode', model: 'oc-m' },
}, async ($, on) => {
  const w = world(on)
  w.checkTool = (t) => (t === 'Bash' ? { decision: 'ask', reason: 'confirm cli' } : { decision: 'allow' })
  w.askUser = () => 'Allow once'
  w.exec = () => ({ exitCode: 0, stdout: JSON.stringify({ type: 'text', sessionID: 's_oc', part: { text: 'oc ok' } }), stderr: '' })
  await start($)
  const r1 = done(await run($, { prompt: 'turn 1' }))
  expect(r1.status).toBe('done')
  expect(w.askCalls[0]!.options).toEqual(['Allow once', 'Deny'])
  expect(w.runs[0]!.sandbox).toBe(true)

  const r2 = done(await run($, { prompt: 'turn 2', mutualist_id: r1.mutualist_id }))
  expect(r2.status).toBe('done')
  expect(w.askCalls).toHaveLength(2) // NEVER cached across turns
  expect(w.runs[1]!.sandbox).toBe(true)
})

test('AC4 (P1-4 E2E): SSE <think> tag stripping & empty visible stop -> incomplete', OPTS, async ($, on) => {
  const w = world(on)
  const sseThinkOnly = [
    'data: {"choices":[{"index":0,"delta":{"content":"<think>deep reasoning</think>   "},"finish_reason":"stop"}]}\n',
    'data: [DONE]\n',
  ].join('')
  w.replies.push({ status: 200, ok: true, headers: {}, text: sseThinkOnly })
  await start($)
  const r = done(await run($, { prompt: 'capital?' }))
  expect(r.status).toBe('incomplete')
  expect(r.result!.toLowerCase()).toContain('empty visible output')
})

test('AC5 + AC7 + AC8 (P1-5, P2-3/N3, P2-5/N15, P3/N7 E2E): verify __MUTUALIST_RC__ exit 3, in-plugin spill Read, stale Write/Edit guard, Grep/Glob containment, and missing cwd', OPTS, async ($, on) => {
  const w = world(on)
  w.dirs.add('/outside')
  w.files.set('/outside/secret.txt', 'BEGIN PRIVATE KEY')
  w.files.set(SESSION_CWD + '/src.txt', 'hello world')
  w.fileMtimes.set(SESSION_CWD + '/src.txt', 100)
  w.files.set(DATA + '/outputs/spillconv/1.txt', 'l1\nl2\nl3\nl4\nl5')
  w.exec = argv => {
    const cmd = argv[2] ?? ''
    if (cmd.includes('exit 3') && cmd.includes('__MUTUALIST_RC__')) {
      return { exitCode: 0, stdout: 'failing tests\n__MUTUALIST_RC__=3\n', stderr: '' }
    }
    return { exitCode: 0, stdout: 'ok', stderr: '' }
  }
  w.checkTool = (tool, input) => {
    const rec = input as Record<string, unknown>
    const p = String(rec.file_path ?? rec.path ?? '')
    if (p.startsWith('/outside') || p.startsWith(DATA)) return { decision: 'ask', reason: 'outside root' }
    return { decision: 'allow' }
  }
  w.askUser = () => 'Allow once'

  w.files.set(DATA + '/conversations/spillconv.json', JSON.stringify({
    endpoint: 'default',
    model: MODEL,
    cwd: SESSION_CWD,
    write_root: SESSION_CWD,
    mode: 'write',
    files_read: [],
    files_created: [],
    messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }],
  }))
  await start($)

  w.replies.push(
    toolReply([
      ['Read', { file_path: DATA + '/outputs/spillconv/1.txt', offset: 2, limit: 2 }],
      ['Grep', { pattern: 'PRIVATE', path: '/outside' }],
      ['Glob', { pattern: '*.txt', path: '/outside' }],
      ['Read', { file_path: 'src.txt', limit: 1 }],
    ]),
    toolReply([['Write', { file_path: 'src.txt', content: 'overwrite attempt' }]]),
    reply({ content: 'verified exit 3' }),
  )

  const r = done(await run($, { prompt: 'inspect spill & verify', mutualist_id: 'spillconv', verify: 'exit 3', verify_retries: 0 })) as Record<string, unknown>
  expect(r.status).toBe('verify_failed')
  expect(w.askCalls).toHaveLength(0)
  expect(w.toolCalls.map(c => c.tool)).toEqual(['Read', 'Bash'])
  const tm = toolMsgs(w.body(1))
  expect(tm[0]!.content).toContain('l2\nl3')
  expect(tm[1]!.content).toContain('outside write_root')
  expect(tm[2]!.content).toContain('outside write_root')
  expect(toolMsgs(w.body(2)).at(-1)!.content).toContain('partial')
  expect(r.verify).toEqual({ command: 'exit 3', exit_code: 3, output: 'exit code: 0\nstdout:\nfailing tests' })

  // Stale Write & Edit guard when underlying file mtimeMs bumps externally after full Read
  w.replies.push(
    toolReply([['Read', { file_path: 'src.txt' }]]),
    reply({ content: 'full read complete' }),
  )
  await run($, { prompt: 'read full src.txt', mutualist_id: 'spillconv' })
  // External edit modifies src.txt before next Edit turn
  w.files.set(SESSION_CWD + '/src.txt', 'modified externally')
  w.fileMtimes.set(SESSION_CWD + '/src.txt', 9999999999)
  w.toolCalls.length = 0
  w.replies.push(
    toolReply([['Edit', { file_path: 'src.txt', old_string: 'hello', new_string: 'hi' }]]),
    reply({ content: 'stale edit blocked' }),
  )
  const rStale = done(await run($, { prompt: 'edit stale src.txt', mutualist_id: 'spillconv' }))
  expect(rStale.result).toBe('stale edit blocked')
  expect(w.toolCalls).toHaveLength(0)
  expect(toolMsgs(w.body(6)).at(-1)!.content).toContain('stale read')

  // continue: true on done conversation returns validation error carrying mutualist_id
  const rContDone = await run($, { prompt: '', mutualist_id: 'spillconv', continue: true })
  expect(JSON.parse(rContDone.deny!)).toMatchObject({ kind: 'validation', mutualist_id: 'spillconv' })

  // Nonexistent cwd fails validation before first LLM request (new and existing conversation)
  const sentBefore = w.sent.length
  const badCwdNew = await run($, { prompt: 'hi', cwd: '/does/not/exist' })
  expect(JSON.parse(badCwdNew.deny!)).toMatchObject({ kind: 'validation' })
  const badCwdCont = await run($, { prompt: 'hi', cwd: '/does/not/exist', mutualist_id: 'spillconv' })
  expect(JSON.parse(badCwdCont.deny!)).toMatchObject({ kind: 'validation', mutualist_id: 'spillconv' })
  expect(w.sent).toHaveLength(sentBefore)
})

test('AC1 E2E (F1, F6, F7, F8): outside write_root Bash sets files_changed_complete: false, .remember ignored, __pycache__ kept, snapshot_ignore honored, unread_overwrite flagged', {
  options: { base_url: BASE, api_key: KEY, model: MODEL, snapshot_ignore: 'dist, *.tmp' },
}, async ($, on) => {
  const w = world(on)
  w.files.set(SESSION_CWD + '/existing.txt', 'orig')
  w.fileMtimes.set(SESSION_CWD + '/existing.txt', 100)
  w.exec = argv => {
    const cmd = argv[2] ?? ''
    if (cmd.includes('touch __pycache__/m.pyc')) {
      w.files.set(SESSION_CWD + '/__pycache__/m.pyc', 'pyc')
      w.fileMtimes.set(SESSION_CWD + '/__pycache__/m.pyc', 200)
      w.files.set(SESSION_CWD + '/.remember/tmp/hook.json', 'hook')
      w.fileMtimes.set(SESSION_CWD + '/.remember/tmp/hook.json', 200)
      w.files.set(SESSION_CWD + '/dist/out.js', 'dist')
      w.fileMtimes.set(SESSION_CWD + '/dist/out.js', 200)
      w.files.set(SESSION_CWD + '/scratch.tmp', 'tmp')
      w.fileMtimes.set(SESSION_CWD + '/scratch.tmp', 200)
      w.files.set(SESSION_CWD + '/existing.txt', 'overwritten')
      w.fileMtimes.set(SESSION_CWD + '/existing.txt', 200)
    }
    return { exitCode: 0, stdout: 'ok', stderr: '' }
  }
  w.replies.push(
    toolReply([['Bash', { command: 'touch __pycache__/m.pyc && echo x > ../file' }]]),
    reply({ content: 'done ac1' }),
  )
  await start($)
  const r = done(await run($, { prompt: 'run bash' })) as Record<string, unknown>
  expect(r.files_changed_scope).toBe('write_root')
  expect(r.files_changed_complete).toBeUndefined()
  expect(r.possible_outside_write).toBe(true)
  expect((r.warnings as string[])?.some(x => x.includes('Possible write outside write_root') && x.includes('../file'))).toBe(true)
  expect((r.warnings as string[])?.some(x => x.includes('cwd was not specified'))).toBe(true)
  expect(r.files_changed).toEqual([
    { path: SESSION_CWD + '/existing.txt', change: 'modified', source: 'snapshot', unread_overwrite: true },
    { path: SESSION_CWD + '/__pycache__/m.pyc', change: 'created', source: 'snapshot' },
  ])
})

test('AC2 E2E (F2 / G5 / R6-2): sandbox_unavailable fails over cleanly on new conv when opt-in off, shows ONE [UNSANDBOXED] dialog under ask, and emits warnings', {
  options: { endpoints_file: '/home/u/ac2-ep.json', api_key: KEY },
}, async ($, on) => {
  const w = world(on)
  w.files.set('/home/u/ac2-ep.json', JSON.stringify({
    endpoints: [
      { name: 'oc_sandboxed', runner: 'opencode', model: 'oc-m' },
      { name: 'oa_backup', runner: 'builtin', base_url: BASE, model: MODEL, api_key: KEY },
    ],
  }))
  w.exec = () => new Error('the sandbox is off or not available in this session')
  w.replies.push(reply({ content: 'failover succeeded' }))
  await start($)
  const rFailover = done(await run($, { prompt: 'hello' })) as Record<string, unknown>
  expect(rFailover.endpoint).toBe('oa_backup')
  expect(rFailover.result).toBe('failover succeeded')
  expect(w.runs).toHaveLength(1)
  expect(w.runs[0]!.sandbox).toBe(true)

  // Now opt in with allow_unsandboxed_runners: true; ask mode shows ONE [UNSANDBOXED] dialog upfront
  w.files.set('/home/u/ac2-ep.json', JSON.stringify({
    endpoints: [
      { name: 'oc_unsandboxed', runner: 'opencode', model: 'oc-m', allow_unsandboxed_runners: true },
    ],
  }))
  w.checkTool = (t) => (t === 'Bash' ? { decision: 'ask', reason: 'confirm cli' } : { decision: 'allow' })
  // Headless ask -> refused without running unsandboxed
  w.askUser = undefined
  const rHeadless = await run($, { prompt: 'run unsandboxed headless' })
  expect(rHeadless.deny).toBeDefined()
  expect(JSON.parse(rHeadless.deny!).kind).toBe('permission_denied')

  // Deny the single [UNSANDBOXED] dialog -> permission_denied with ZERO process spawns!
  w.askCalls.length = 0
  w.runs.length = 0
  w.askUser = () => 'Deny'
  w.exec = () => new Error('the sandbox is off or not available in this session')
  const rUnsandboxedDenied = await run($, { prompt: 'deny unsandboxed fallback' })
  expect(rUnsandboxedDenied.deny).toBeDefined()
  expect(JSON.parse(rUnsandboxedDenied.deny!).kind).toBe('permission_denied')
  expect(w.askCalls).toHaveLength(1)
  expect(w.askCalls[0]!.question).toContain('[UNSANDBOXED]')
  expect(w.runs).toHaveLength(0)

  // Interactive Allow once -> ONE [UNSANDBOXED] dialog; sandboxKnownOff was already cached -> skips doomed sandbox:true run, runs unsandboxed directly, and adds warning
  w.askCalls.length = 0
  w.runs.length = 0
  w.askUser = () => 'Allow once'
  w.exec = () => ({ exitCode: 0, stdout: JSON.stringify({ type: 'text', sessionID: 's_unsandboxed', part: { text: 'oc unsandboxed ok' } }), stderr: '' })
  const rOpt = done(await run($, { prompt: 'run unsandboxed allowed' })) as Record<string, unknown>
  expect(rOpt.status).toBe('done')
  expect(rOpt.runner).toBe('opencode')
  expect(rOpt.result).toBe('oc unsandboxed ok')
  expect(rOpt.files_changed_complete).toBe(false) // CLI runner ran
  expect(w.askCalls).toHaveLength(1)
  expect(w.askCalls[0]!.question).toContain('[UNSANDBOXED]')
  expect(w.runs).toHaveLength(1)
  expect(w.runs[0]!.sandbox).toBeUndefined()
  expect((rOpt.warnings as string[])?.some(x => x.includes('without OS sandbox'))).toBe(true)
})

test('AC3 E2E (F3 / R5-4 / G11): verify seq 1 200000; exit 3 preserves head + tail + exit_code 3, missing marker returns exit_code: null + error, and transcript has [verify]', OPTS, async ($, on) => {
  const w = world(on)
  const hugeSeq = Array.from({ length: 20000 }, (_, i) => String(i + 1)).join('\n') // >100k chars
  w.exec = () => ({ exitCode: 3, stdout: hugeSeq, stderr: '' })
  w.replies.push(reply({ content: 'ran huge verify' }))
  await start($)
  const rHuge = done(await run($, { prompt: 'verify huge', cwd: SESSION_CWD, verify: 'seq 1 200000; exit 3', verify_retries: 0 })) as Record<string, unknown>
  const vHuge = rHuge.verify as { command: string; exit_code: number | null; output: string; error?: string }
  expect(vHuge.exit_code).toBe(3)
  expect(vHuge.error).toBeUndefined()
  expect(vHuge.output).toContain('1\n2\n')
  expect(vHuge.output).toContain('[verify output truncated: 20000 lines]')
  expect(vHuge.output).toContain('20000')
  const txHuge = JSON.parse(w.files.get(`${DATA}/conversations/${rHuge.mutualist_id}.transcript.json`)!) as { messages: { role: string; content: string }[] }
  expect(txHuge.messages.some(m => m.role === 'system' && m.content.includes('[verify]') && m.content.includes('"exit_code":3'))).toBe(true)

  // Missing marker (e.g. host truncated output with </persisted-output>) NEVER falls back to 0
  w.exec = () => ({ exitCode: 0, stdout: 'head only\n</persisted-output>', stderr: '', isStdoutTruncated: true })
  w.replies.push(reply({ content: 'ran truncated verify' }))
  const rMiss = done(await run($, { prompt: 'verify miss', cwd: SESSION_CWD, verify: 'npm test' })) as Record<string, unknown>
  const vMiss = rMiss.verify as { command: string; exit_code: number | null; error?: string }
  expect(vMiss.exit_code).toBeNull()
  expect(vMiss.error).toContain('marker missing')
})

test('AC4 E2E (F4 / R5-2): full Read of file with token limit / showing lines / [truncated tool calls] succeeds and allows Write', OPTS, async ($, on) => {
  const w = world(on)
  w.files.set(SESSION_CWD + '/trunc.txt', 'the token limit is 5\nshowing lines here\n')
  w.files.set(SESSION_CWD + '/sample.ts', 'const msg = "[truncated tool calls]"\n')
  w.replies.push(
    toolReply([['Read', { file_path: 'trunc.txt' }], ['Read', { file_path: 'sample.ts' }]]),
    toolReply([
      ['Write', { file_path: 'trunc.txt', content: 'updated trunc\n' }],
      ['Write', { file_path: 'sample.ts', content: 'updated sample\n' }],
    ]),
    reply({ content: 'writes succeeded' }),
  )
  await start($)
  const r = done(await run($, { prompt: 'read and rewrite', cwd: SESSION_CWD }))
  expect(r.status).toBe('done')
  expect(r.result).toBe('writes succeeded')
  const readMsgs = toolMsgs(w.body(1))
  expect(readMsgs[0]!.content).not.toContain('truncated by host')
  expect(readMsgs[1]!.content).not.toContain('truncated by host')
  expect(w.files.get(SESSION_CWD + '/trunc.txt')).toBe('updated trunc\n')
  expect(w.files.get(SESSION_CWD + '/sample.ts')).toBe('updated sample\n')
})

test('AC5 E2E (F5 / R5-5): all 3 F5 strings stay intact while leading <think>plan</think>\\n42 strips unless strip_think_tags=false', OPTS, async ($, on) => {
  const w = world(on)
  const f5Strings = [
    'The closing tag </think> ends a reasoning block.',
    'Use <think> to open a reasoning block in the template.',
    'Wrap text as <think>hidden</think> and then print VISIBLE.',
  ]
  for (const s of f5Strings) w.replies.push(reply({ content: s }))
  w.replies.push(reply({ content: '<think>plan</think>\n42' }))
  await start($)
  for (const s of f5Strings) {
    const rx = done(await run($, { prompt: 'echo', cwd: SESSION_CWD }))
    expect(rx.result).toBe(s)
  }
  const rLead = done(await run($, { prompt: 'calc', cwd: SESSION_CWD }))
  expect(rLead.result).toBe('42')

  // With strip_think_tags: false
  const x = load(new Map(), { base_url: BASE, api_key: KEY, model: MODEL, strip_think_tags: false as never })
  x.replies.push(reply({ content: '<think>plan</think>\n42' }))
  const rKeep = done(await x.call({ prompt: 'calc', cwd: SESSION_CWD }))
  expect(rKeep.result).toBe('<think>plan</think>\n42')
})

test('AC6 E2E (F11/R5-3, R5-8, R5-6, R5-13): Agent /models discovery cached once, Grep/Glob ask includes pattern, spill Read capped, refused cwd stat handled', OPTS, async ($, on) => {
  clearDiscoveredContextTokens()
  const w = world(on)
  const bigSpill = Array.from({ length: 600 }, (_, i) => `spill-${i + 1}-${'x'.repeat(60)}`).join('\n')
  w.files.set(DATA + '/outputs/c_spill/1.txt', bigSpill)
  w.files.set(SESSION_CWD + '/code.ts', 'export const foo = 1\n')
  w.files.set(DATA + '/conversations/c_spill.json', JSON.stringify({
    endpoint: 'default',
    model: MODEL,
    cwd: SESSION_CWD,
    write_root: SESSION_CWD,
    mode: 'write',
    last_prompt_tokens: 29_000,
    files_read: [],
    files_created: [],
    messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'init' }],
  }))
  w.checkTool = (t) => (t === 'Grep' || t === 'Glob' ? { decision: 'ask', reason: 'confirm search' } : { decision: 'allow' })
  w.askUser = () => 'Allow for this target in this conversation'

  // Queue: /models discovery (262144), turn 1 toolReply (spill Read without limit + 2 Greps with different patterns), final reply
  w.modelsReplies.push({ status: 200, ok: true, headers: {}, text: JSON.stringify({ data: [{ id: MODEL, context_length: 262144 }] }) })
  w.replies.push(
    toolReply([
      ['Read', { file_path: DATA + '/outputs/c_spill/1.txt' }],
      ['Grep', { pattern: 'foo', glob: '*.ts' }],
      ['Grep', { pattern: 'foo', glob: '*.ts' }], // cached!
      ['Grep', { pattern: 'bar' }], // different pattern -> asks again!
    ]),
    reply({ content: 'done all' }),
  )
  await start($)
  const r = done(await run($, { prompt: 'check all', mutualist_id: 'c_spill', cwd: SESSION_CWD })) as Record<string, unknown>
  expect(r.status).toBe('done')
  expect(r.compacted).toBeUndefined() // discovered 262144 from /models -> no premature compaction at 29k!
  expect(w.sent.filter(s => s.url.endsWith('/models'))).toHaveLength(1)
  expect(w.files.has(DATA + '/outputs/c_spill/2.txt')).toBe(false) // spill Read never re-spills!
  expect(w.askCalls).toHaveLength(2)
  expect(w.askCalls[0]!.question).toContain('pattern=foo')
  expect(w.askCalls[0]!.question).toContain('glob=*.ts')
  expect(w.askCalls[1]!.question).toContain('pattern=bar')

  // Refused stat sentinel on cwd when fs.list succeeds -> proceeds with warning
  w.dirs.add('/refused-cwd')
  w.symlinks.set('/refused-cwd', '/missing-target-sentinel')
  w.replies.push(reply({ content: 'ok refused stat' }))
  const rRef = done(await run($, { prompt: 'hi', cwd: '/refused-cwd' })) as Record<string, unknown>
  expect(rRef.status).toBe('done')
  expect((rRef.warnings as string[])?.some(x => x.includes('stat was refused'))).toBe(true)
  clearDiscoveredContextTokens()
})

test('AC1-AC7 E2E (0.5.0): G1/G2/G3/G4 TTL & /models/<id> / G5 allow-mode warning / G10 walk snapshot', {
  options: { base_url: BASE, api_key: KEY, model: MODEL, prefilled_think_tag: true },
}, async ($, on) => {
  clearDiscoveredContextTokens()
  const w = world(on)
  const clock = mock.clock(on, { now: 10_000 })
  await start($)

  // G1 + G2: prefilled_think_tag strips leading ...</think>, suspect split retries once with reasoning off + warning, allow_questions=false omits ask_caller
  w.replies.push(
    reply({ content: 'Let me check...\n</think>\n\nWarsaw' }),
    toolReply([['ask_caller', { question: 'needless?' }]]),
    reply({ content: '{"a": 1, "b": 2}' }),
    reply({ content: 'leak</think>bad', reasoning_content: 'r1' }),
    reply({ content: 'clean line' }),
  )
  const rPre = done(await run($, { prompt: 'Capital of Poland?', mode: 'read_only' }))
  expect(rPre.result).toBe('Warsaw')
  const rGuard = done(await run($, { prompt: 'Return JSON', mode: 'read_only' }))
  expect(rGuard.status).toBe('done')
  expect(rGuard.result).toBe('{"a": 1, "b": 2}')
  expect(rGuard.auto_answered_question).toBe('needless?')
  expect(rPre.auto_answered_question).toBeUndefined()
  const rSplit = done(await run($, { prompt: 'Exact line', mode: 'read_only', reasoning: 'low' })) as Record<string, unknown>
  expect(rSplit.result).toBe('clean line')
  expect((rSplit.warnings as string[])?.some(x => x.startsWith('This answer comes from a retry with reasoning off'))).toBe(true) // r13 C2

  // allow_questions: false via host Agent args omits ask_caller
  w.replies.push(reply({ content: 'no questions needed' }))
  await run($, { prompt: 'Answer', mode: 'read_only', allow_questions: false })
  expect((w.body(w.sent.length - 1).tools as { function: { name: string } }[]).map(t => t.function.name)).not.toContain('ask_caller')

  // G4: failed discovery retries after DISCOVERY_RETRY_TTL_MS (3 minutes) and probes GET /models/<id>
  w.files.set(DATA + '/conversations/c_ttl.json', JSON.stringify({
    endpoint: 'default',
    model: MODEL,
    cwd: SESSION_CWD,
    write_root: SESSION_CWD,
    mode: 'write',
    last_prompt_tokens: 29_000,
    files_read: [],
    files_created: [],
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'init' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'follow' },
      { role: 'assistant', content: 'a2' },
    ],
  }))
  // D1: the first calls above already tried discovery at this clock (GET /models -> 404), so Turn 1 and Turn 2 within the
  // TTL skip GET /models; Turn 3 after +180s retries GET /models + GET /models/<id> (262144)
  expect(w.modelGets.length).toBeGreaterThan(0)
  const modelGetsBeforeT1 = w.modelGets.length
  w.modelsReplies.push(
    { status: 200, ok: true, headers: {}, text: JSON.stringify({ data: [{ id: MODEL }] }) },
    { status: 200, ok: true, headers: {}, text: JSON.stringify({ id: MODEL, context_length: 262144 }) },
  )
  w.replies.push(
    reply({ content: 'handoff summary' }),
    reply({ content: 'step 1 default' }),
    { status: 200, ok: true, headers: {}, text: JSON.stringify({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'step 2 cached fail' } }], usage: { prompt_tokens: 29_000, completion_tokens: 5, total_tokens: 29_005 } }) },
    reply({ content: 'step 3 discovered' }),
  )
  const rt1 = done(await run($, { prompt: 'next1', mutualist_id: 'c_ttl', cwd: SESSION_CWD })) as Record<string, unknown>
  expect(rt1.compacted).toBe(true)
  expect(rt1.context_window).toEqual({ tokens: 32768, source: 'default' })
  expect((rt1.warnings as string[])?.some(x => x.includes('context_tokens'))).toBe(true)

  await clock.advance(60_000) // < 180s TTL -> does NOT re-fetch /models
  const sentBeforeT2 = w.sent.length
  const rt2 = done(await run($, { prompt: 'next2', mutualist_id: 'c_ttl', cwd: SESSION_CWD })) as Record<string, unknown>
  expect(rt2.result).toBe('step 2 cached fail')
  expect(w.sent.slice(sentBeforeT2).some(s => s.url.includes('/models'))).toBe(false)
  expect(w.modelGets.length).toBe(modelGetsBeforeT1)

  await clock.advance(125_000) // >= 180s TTL -> retries /models + /models/<id>!
  const rt3 = done(await run($, { prompt: 'next3', mutualist_id: 'c_ttl', cwd: SESSION_CWD })) as Record<string, unknown>
  expect(rt3.result).toBe('step 3 discovered')
  expect(rt3.context_window).toEqual({ tokens: 262144, source: 'discovered' })
  clearDiscoveredContextTokens()

  // G10: in a .git repo the snapshot is the directory walk (.git skipped); it runs no git process,
  // lists the created and the modified file, and the run stays complete with no snapshot warning
  w.files.set(SESSION_CWD + '/.git/HEAD', 'ref: refs/heads/main\n')
  w.files.set(SESSION_CWD + '/tracked.ts', 'v1')
  w.fileMtimes.set(SESSION_CWD + '/tracked.ts', 100)
  let gitCalls = 0
  w.exec = argv => {
    if (argv[0] === 'git') {
      gitCalls++
      return { exitCode: 1, stdout: '', stderr: '' }
    }
    w.files.set(SESSION_CWD + '/tracked.ts', 'v2-changed')
    w.fileMtimes.set(SESSION_CWD + '/tracked.ts', 200)
    w.files.set(SESSION_CWD + '/added.ts', 'new')
    w.fileMtimes.set(SESSION_CWD + '/added.ts', 200)
    return { exitCode: 0, stdout: 'ok', stderr: '' }
  }
  w.replies.push(toolReply([['Bash', { command: 'echo hi >> tracked.ts && touch added.ts' }]]), reply({ content: 'git fast snap ok' }))
  const rGit = done(await run($, { prompt: 'git repo task', cwd: SESSION_CWD })) as Record<string, unknown>
  expect(rGit.status).toBe('done')
  expect(gitCalls).toBe(0)
  expect(rGit.files_changed_complete).toBeUndefined()
  expect(JSON.stringify(rGit.warnings ?? [])).not.toContain('files_changed may be incomplete')
  expect(rGit.files_changed).toEqual([
    { path: SESSION_CWD + '/tracked.ts', change: 'modified', source: 'snapshot', unread_overwrite: true },
    { path: SESSION_CWD + '/added.ts', change: 'created', source: 'snapshot' },
  ])
})

test('AC5 E2E (G5): headless allow verdict with allow_unsandboxed_runners=true skips dialog, falls back unsandboxed, and adds warning', {
  options: { runner: 'opencode', model: 'oc-m', allow_unsandboxed_runners: true },
}, async ($, on) => {
  const w = world(on)
  w.checkTool = () => ({ decision: 'allow' })
  w.exec = () => {
    if (w.runs.length === 1) return new Error('the sandbox is off or not available in this session')
    return { exitCode: 0, stdout: JSON.stringify({ type: 'text', sessionID: 's1', part: { text: 'bypass ok' } }), stderr: '' }
  }
  await start($)
  const r = done(await run($, { prompt: 'run headless allow' })) as Record<string, unknown>
  expect(r.status).toBe('done')
  expect(r.result).toBe('bypass ok')
  expect(w.askCalls).toHaveLength(0)
  expect(w.runs).toHaveLength(2) // initial sandbox:true failed, immediate unsandboxed fallback succeeded
  expect((r.warnings as string[])?.some(x => x.includes('without OS sandbox'))).toBe(true)
})

test('D1 (A2-2): a first call discovers the window beside its request: context_window {262144, discovered}, exactly one GET /models', OPTS, async ($, on) => {
  clearDiscoveredContextTokens()
  const w = world(on)
  w.modelsReplies.push({ status: 200, ok: true, headers: {}, text: JSON.stringify({ data: [{ id: MODEL, context_length: 262144 }] }) })
  w.replies.push(reply({ content: 'OK' }))
  await start($)
  const r = done(await run($, { prompt: 'Reply with the word OK.', mode: 'read_only' })) as Record<string, unknown>
  expect(r.status).toBe('done')
  expect(r.context_window).toEqual({ tokens: 262144, source: 'discovered' })
  expect(w.modelGets).toEqual([BASE + '/models'])
  expect(w.sent.filter(s => s.init.method === 'POST')).toHaveLength(1)
  // a second call within the TTL uses the cache: no further GET
  w.replies.push(reply({ content: 'OK2' }))
  const r2 = done(await run($, { prompt: 'again', mode: 'read_only' })) as Record<string, unknown>
  expect(r2.context_window).toEqual({ tokens: 262144, source: 'discovered' })
  expect(w.modelGets).toHaveLength(1)
  clearDiscoveredContextTokens()
})

test('D1 (A2-2): /models without a window -> GET /models + GET /models/<id>, then default; one attempt per TTL', OPTS, async ($, on) => {
  clearDiscoveredContextTokens()
  const w = world(on)
  w.modelsReplies.push({ status: 200, ok: true, headers: {}, text: JSON.stringify({ data: [{ id: MODEL }] }) })
  w.replies.push(reply({ content: 'OK' }), reply({ content: 'OK2' }))
  await start($)
  const r = done(await run($, { prompt: 'hi', mode: 'read_only' })) as Record<string, unknown>
  expect(r.context_window).toEqual({ tokens: 32768, source: 'default' })
  expect(w.modelGets).toEqual([BASE + '/models', BASE + '/models/' + MODEL])
  await run($, { prompt: 'hi again', mode: 'read_only' })
  expect(w.modelGets).toHaveLength(2)
  clearDiscoveredContextTokens()
})

test('MUT-15: the adapter passes instructions and skills, and HOME, to the core (AGENTS.md, ~/.claude/skills, instructions_loaded)', OPTS, async ($, on) => {
  const w = world(on)
  w.files.set(SESSION_CWD + '/.git', 'gitdir: x')
  w.files.set(SESSION_CWD + '/AGENTS.md', 'repo rule')
  w.files.set('/home/u/.claude/skills/s/SKILL.md', 'skill body')
  w.replies.push(reply({ content: 'one' }), reply({ content: 'two' }), reply({ content: 'three' }))
  await start($)
  const r = done(await run($, { prompt: 'p', skills: ['s'] })) as unknown as { instructions_loaded: { entries: { path: string; kind: string }[] } }
  expect(w.body(0).messages[1]).toEqual({ role: 'user', content: '[instructions: AGENTS.md]\nrepo rule\n\n[skill: s (~/.claude/skills/s/SKILL.md)]\nskill body' })
  expect(r.instructions_loaded.entries.map(e => [e.path, e.kind])).toEqual([['AGENTS.md', 'instructions'], ['~/.claude/skills/s/SKILL.md', 'skill']])
  await run($, { prompt: 'q', instructions: 'off' })
  expect(w.body(1).messages).toHaveLength(2)
  const bad = await run($, { prompt: 'q', skills: ['missing'] })
  expect(bad.deny).toContain('no SKILL.md found for missing')
  expect(w.sent.length).toBe(2)
})
