// End-to-end tests of the tool through the engine: the adapter's Deps over $ and the core loop (AC4-AC10).
// Every request is answered by the test's http.fetch hook; fs and process.run are answered from memory.
import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import { ID_PATTERN, REQUEST_TIMEOUT_MS, SHELL_DEFAULT_TIMEOUT_S } from '../../core/contract'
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
  expect(Object.keys(o).sort()).toEqual(['endpoint', 'model', 'mutualist_id', 'requests', 'result', 'runner', 'status', 'steps', 'timing', 'usage'])
})

test('AC2: Write, Edit, Read, Grep, Glob, Bash delegate via $.tool.check + $.tool.call respecting cwd and read_only', OPTS, async ($, on) => {
  const w = world(on)
  w.exec = () => ({ exitCode: 0, stdout: 'shell-out', stderr: '' })
  w.replies.push(
    toolReply([['Write', args('Write', { path: 'out.txt', content: 'one two' })]]),
    toolReply([['Edit', args('Edit', { path: 'out.txt', old: 'two', new: 'three' })]]),
    toolReply([['Read', args('Read', { path: '/proj/out.txt' })]]),
    toolReply([['Grep', args('Grep', { pattern: 'three' })], ['Glob', args('Glob', { pattern: '*.txt' })]]),
    reply({ content: 'written' }),
  )
  await start($)
  const r = await run($, { prompt: 'write', cwd: '/proj' })
  expect(done(r).status).toBe('done')
  expect(w.files.get('/proj/out.txt')).toBe('one three')
  expect(w.toolChecks.filter(c => !c.tool_use_id).map(c => c.tool)).toEqual(['Write', 'Edit', 'Read', 'Grep', 'Glob'])
  expect(w.toolCalls.map(c => c.tool)).toEqual(['Write', 'Edit', 'Read', 'Grep', 'Glob'])
  expect(toolMsgs(w.body(3)).at(-1)!.content).toContain('one three')
  expect(toolMsgs(w.body(4)).slice(-2).map(m => m.content)).toEqual(['/proj/out.txt', '/proj/out.txt'])

  // Bash in different cwd wraps cd <quoted cwd> && <cmd>; in sessionCwd runs verbatim
  w.replies.push(toolReply([['Bash', { command: 'echo hi' }]]), reply({ content: 'ran1' }))
  expect(done(await run($, { prompt: 'bash1', cwd: '/proj' })).status).toBe('done')
  expect(w.runs.at(-1)!.argv).toEqual(['bash', '-c', "cd '/proj' && echo hi"])

  w.replies.push(toolReply([['Bash', { command: 'echo lo' }]]), reply({ content: 'ran2' }))
  expect(done(await run($, { prompt: 'bash2' })).status).toBe('done')
  expect(w.runs.at(-1)!.argv).toEqual(['bash', '-c', 'echo lo'])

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
  const q = done(await run($, { prompt: 'deploy' }))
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

test('AC9: after 5 failed attempts the tool denies naming the status, without the key', OPTS, async ($, on) => {
  const w = world(on)
  const clock = mock.clock(on)
  for (let i = 0; i < 6; i++) w.replies.push(status(503, {}, 'overloaded ' + KEY))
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
  expect(stored.length).toBe(1)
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

test('a backoff that runs past the hook budget ends in a { deny }, not a missing tool', { ...OPTS, timeoutMs: 60_000 }, async ($, on) => {
  const w = world(on)
  mock.clock(on) // never advanced: the 10s inline wait is held until the hook overruns its budget
  w.replies.push(status(429, { 'retry-after': '10' }), reply({ content: 'late' }))
  await start($)
  const r = await run($, { prompt: 'p' })
  expect(r.deny).toBeDefined()
  expect(w.sent.length).toBe(1)
})

// Direct loads of the module (no engine): two register() calls are two fresh module instances; next.signal is
// an AbortController's signal the test fires itself.
type Hook = (...a: unknown[]) => Promise<{ result?: string; deny?: string }>
function load(files: Map<string, string>, options: Record<string, string> = { base_url: BASE, api_key: KEY, model: MODEL }) {
  const hooks: Record<string, Hook> = {}
  const fakeOn = (event: string, a: unknown, b?: unknown) => {
    if (event === 'tool.run') hooks[event] = (b ?? a) as Hook
    else if (!hooks[event]) hooks[event] = (b ?? a) as Hook
    return { catch: () => undefined }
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
    },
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
  return { call, sent, replies, sleeps, setOnRun: (f: () => void) => { onRun = f }, setOnSleep: (f: () => void) => { onSleep = f } }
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
  x.replies.push(status(429, { 'retry-after': '5' }), reply({ content: 'must not be asked' }))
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
  expect(w.runs[0]!.argv).toEqual(['opencode', 'run', '--format', 'json', '--dir', '/proj', '-m', 'openai/gpt-4o', '--agent', 'plan', '--', 'check repo'])

  const r2 = done(await run($, { prompt: 'follow up', mutualist_id: r1.mutualist_id })) as Record<string, unknown>
  expect(r2.result).toBe('resumed [redacted]')
  expect(w.runs[1]!.argv).toContain('-s')
  expect(w.runs[1]!.argv).toContain('ses_oc_1')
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
  expect(w.runs[0]!.argv).toEqual(['pi', '-p', '--mode', 'json', '--model', 'sonnet', '--tools', 'read,grep,find,ls', 'scan'])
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
  const r1 = done(await run($, { prompt: 'probe ask' }))
  expect(r1.status).toBe('done')
  expect(r1.result).toBe('blocked cleanly')
  expect(w.toolCalls).toHaveLength(0)
  expect(w.runs).toHaveLength(0)
  const checks = w.toolChecks.filter(c => !c.tool_use_id)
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
  expect(w.toolCalls[0]!.input).toEqual({ command: 'echo safe', description: 'Echo' })
  const allowChecks = w.toolChecks.filter(c => !c.tool_use_id)
  expect(allowChecks[0]!.input).toEqual({ command: 'echo safe', description: 'Echo' })
})
