import { expect, test } from 'claude-code/testing'
import { runAgent, SYSTEM_PROMPT } from '../core/loop'
import type { Config, History, Message } from '../core/contract'
import { fakeDeps, reply, status, toolReply } from './fake-deps'

const KEY = 'test-key-123'
const CFG: Config = { baseUrl: 'https://api.example.invalid/v1/', apiKey: KEY, model: 'test-model' }

let seq = 0
// fakeDeps with ids unique across tests (the loop's busy set is module-wide).
function mk(...args: Parameters<typeof fakeDeps>) {
  const f = fakeDeps(...args)
  const tag = 't' + ++seq + 'x'
  let n = 0
  f.deps.newId = () => tag + ++n
  return { ...f, tag }
}
const body = (f: ReturnType<typeof mk>, n: number) => JSON.parse(f.requests[n]!.init.body)
const saved = (f: ReturnType<typeof mk>, id: string): History => JSON.parse(f.files.get('/data/conversations/' + id + '.json')!)
const parse = (o: unknown) => JSON.parse((o as { result: string }).result)
// Every tool_call_id of every assistant message has its role:tool answer, except the pending one.
function answered(h: History): boolean {
  const ids = h.messages.flatMap(m => (m.role === 'assistant' ? (m.tool_calls ?? []).map(c => c.id) : []))
  const answers = h.messages.filter((m): m is Extract<Message, { role: 'tool' }> => m.role === 'tool').map(m => m.tool_call_id)
  return ids.every(i => i === h.pending_tool_call_id || answers.includes(i))
}

test('loop: one call posts system + user, the configured model and the tools; done result has the exact shape', async () => {
  const f = mk()
  f.replies.push(reply({ content: 'all done' }))
  const r = await runAgent({ prompt: 'do it' }, CFG, f.deps)
  expect('result' in r).toBe(true)
  const parsed = parse(r)
  expect(parsed).toMatchObject({
    status: 'done',
    mutualist_id: f.tag + 1,
    endpoint: 'default',
    result: 'all done',
    runner: 'builtin',
    model: 'test-model',
    steps: 0,
    requests: 1,
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  })
  expect(typeof parsed.timing.wall_ms).toBe('number')
  expect(f.requests[0]!.url).toBe('https://api.example.invalid/v1/chat/completions')
  expect(f.requests[0]!.init.headers.authorization).toBe('Bearer ' + KEY)
  const b = body(f, 0)
  expect(b.model).toBe('test-model')
  expect(b.messages).toEqual([{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: 'do it' }])
  expect(b.tools.map((t: { function: { name: string } }) => t.function.name).sort()).toEqual(['ask_caller', 'edit_file', 'read_file', 'shell', 'write_file'])
  expect(saved(f, f.tag + 1).model).toBe('test-model')
  expect(saved(f, f.tag + 1).cwd).toBe('/work')
})

test('loop: the system prompt names the tools, read-before-write rule, and the ask_caller rule', () => {
  for (const w of ['calling agent', 'read_file', 'write_file', 'edit_file', 'shell', 'ask_caller', 'only when you cannot proceed', 'Read a file before editing', 'never rewrite an unread file']) expect(SYSTEM_PROMPT).toContain(w)
})

test('loop: model and cwd inputs override the defaults; no authorization header without a key', async () => {
  const f = mk()
  f.replies.push(reply({ content: null }))
  const r = await runAgent({ prompt: 'p', model: 'other-model', cwd: '/elsewhere' }, { ...CFG, apiKey: '' }, f.deps)
  expect(parse(r)).toMatchObject({ status: 'done', mutualist_id: f.tag + 1, endpoint: 'default', result: '', runner: 'builtin', model: 'other-model' })
  expect(body(f, 0).model).toBe('other-model')
  expect(f.requests[0]!.init.headers.authorization).toBeUndefined()
  expect(saved(f, f.tag + 1).cwd).toBe('/elsewhere')
})

test('loop: input type checks deny before any request', async () => {
  const f = mk()
  for (const input of [{}, { prompt: '' }, { prompt: 3 }, { prompt: 'p', mutualist_id: 5 }, { prompt: 'p', model: null }, { prompt: 'p', cwd: {} }]) {
    const r = await runAgent(input as never, CFG, f.deps)
    expect('deny' in r).toBe(true)
  }
  expect(f.requests).toHaveLength(0)
  expect(f.files.size).toBe(0)
})

test('loop: invalid and unknown ids are denied with no request', async () => {
  const f = mk()
  const reads: string[] = []
  const read = f.deps.readFile
  f.deps.readFile = p => (reads.push(p), read(p))
  expect('deny' in (await runAgent({ prompt: 'p', mutualist_id: '../x' }, CFG, f.deps))).toBe(true)
  expect(reads).toEqual([])
  expect('deny' in (await runAgent({ prompt: 'p', mutualist_id: 'nope' }, CFG, f.deps))).toBe(true)
  expect(f.requests).toHaveLength(0)
})

test('loop: tool_calls get one tool message each, in order, then a second request', async () => {
  const f = mk()
  f.replies.push(toolReply([['read_file', { path: 'a' }], ['shell', { command: 'true' }], ['no_such_tool', {}]]), reply({ content: 'fin' }))
  const r = await runAgent({ prompt: 'p' }, CFG, f.deps)
  expect(parse(r)).toMatchObject({ status: 'done', mutualist_id: f.tag + 1, endpoint: 'default', result: 'fin', steps: 3, requests: 2 })
  expect(f.requests).toHaveLength(2)
  const m = body(f, 1).messages as Message[]
  expect(m).toHaveLength(6)
  expect(m[2]!.role).toBe('assistant')
  expect(m.slice(3).map(x => [x.role, (x as { tool_call_id: string }).tool_call_id])).toEqual([['tool', 'call1'], ['tool', 'call2'], ['tool', 'call3']])
  const h = saved(f, f.tag + 1)
  expect(h.messages).toHaveLength(7)
  expect(h.messages[6]).toEqual({ role: 'assistant', content: 'fin' })
})

test('loop: a failing or throwing tool call still gives a tool message and the turn goes on', async () => {
  const f = mk(() => new Error('boom'))
  // the second call has no function field: a tool runner reading call.function.name throws
  f.replies.push(reply({ content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'shell', arguments: '{"command":"x"}' } }, { id: 'c2', type: 'function' }] as never }), reply({ content: 'ok' }))
  expect(parse(await runAgent({ prompt: 'p' }, CFG, f.deps)).status).toBe('done')
  expect((body(f, 1).messages as Message[]).filter(m => m.role === 'tool').map(m => (m as { tool_call_id: string }).tool_call_id)).toEqual(['c1', 'c2'])
})

test('loop: ask_caller -> needs_input; the next call answers the pending id and the loop continues', async () => {
  const f = mk()
  f.replies.push(toolReply([['read_file', { path: 'a' }], ['ask_caller', { question: 'Which branch?' }]]))
  const r1 = await runAgent({ prompt: 'p' }, CFG, f.deps)
  const id = f.tag + 1
  expect(parse(r1)).toMatchObject({ status: 'needs_input', mutualist_id: id, endpoint: 'default', question: 'Which branch?' })
  expect(f.requests).toHaveLength(1)
  const h1 = saved(f, id)
  expect(h1.pending_tool_call_id).toBe('call2')
  expect(h1.messages.filter(m => m.role === 'tool').map(m => (m as { tool_call_id: string }).tool_call_id)).toEqual(['call1'])
  f.replies.push(reply({ content: 'used main' }))
  const r2 = await runAgent({ prompt: 'main', mutualist_id: id }, CFG, f.deps)
  expect(parse(r2)).toMatchObject({ status: 'done', mutualist_id: id, endpoint: 'default', result: 'used main' })
  const m = body(f, 1).messages as Message[]
  expect(m.slice(0, h1.messages.length)).toEqual(h1.messages)
  expect(m[m.length - 1]).toEqual({ role: 'tool', tool_call_id: 'call2', content: 'main' })
  expect(saved(f, id).pending_tool_call_id).toBeUndefined()
})

test('loop: a malformed or second ask_caller gets an error tool message', async () => {
  const f = mk()
  f.replies.push(toolReply([['ask_caller', '{bad'], ['ask_caller', { question: 'Q1' }], ['ask_caller', { question: 'Q2' }], ['ask_caller', {}]]))
  const r = await runAgent({ prompt: 'p' }, CFG, f.deps)
  expect(parse(r)).toMatchObject({ status: 'needs_input', mutualist_id: f.tag + 1, endpoint: 'default', question: 'Q1' })
  const h = saved(f, f.tag + 1)
  expect(h.pending_tool_call_id).toBe('call2')
  const tools = h.messages.filter(m => m.role === 'tool') as { tool_call_id: string; content: string }[]
  expect(tools.map(t => t.tool_call_id)).toEqual(['call1', 'call3', 'call4'])
  for (const t of tools) expect(t.content).toContain('error')
  expect(answered(h)).toBe(true)
})

test('loop: continuation sends the earlier messages plus the new prompt; stored model wins, input model overrides and is stored', async () => {
  const f = mk()
  f.replies.push(reply({ content: 'one' }))
  await runAgent({ prompt: 'first', model: 'model-a' }, CFG, f.deps)
  const id = f.tag + 1
  f.replies.push(reply({ content: 'two' }))
  await runAgent({ prompt: 'second', mutualist_id: id }, CFG, f.deps)
  const b = body(f, 1)
  expect(b.model).toBe('model-a')
  expect(b.messages.slice(1)).toEqual([{ role: 'user', content: 'first' }, { role: 'assistant', content: 'one' }, { role: 'user', content: 'second' }])
  f.replies.push(reply({ content: 'three' }))
  await runAgent({ prompt: 'third', mutualist_id: id, model: 'model-b' }, CFG, f.deps)
  expect(body(f, 2).model).toBe('model-b')
  expect(saved(f, id).model).toBe('model-b')
})

test('loop: 50-request cap -> incomplete, history kept, a later call continues', async () => {
  const f = mk()
  for (let n = 0; n < 50; n++) f.replies.push(toolReply([['shell', { command: 'echo ' + n }]]))
  const r = parse(await runAgent({ prompt: 'p' }, CFG, f.deps))
  const id = f.tag + 1
  expect(r.status).toBe('incomplete')
  expect(r.mutualist_id).toBe(id)
  expect(typeof r.result).toBe('string')
  expect(f.requests).toHaveLength(50)
  const h = saved(f, id)
  expect(h.messages).toHaveLength(2 + 50 * 2)
  expect(answered(h)).toBe(true)
  f.replies.push(reply({ content: 'finished' }))
  expect(parse(await runAgent({ prompt: 'go on', mutualist_id: id }, CFG, f.deps))).toMatchObject({ status: 'done', mutualist_id: id, endpoint: 'default', result: 'finished' })
  expect(body(f, 50).messages).toHaveLength(2 + 50 * 2 + 1)
})

test('loop: abort before a request sends nothing', async () => {
  const f = mk()
  f.abort()
  f.replies.push(reply({ content: 'x' }))
  const r = await runAgent({ prompt: 'p' }, CFG, f.deps)
  expect(f.requests).toHaveLength(0)
  expect('deny' in r && r.deny).toContain('interrupted')
  // a new conversation that no endpoint has answered leaves no history file
  expect('deny' in r && r.deny).not.toContain(f.tag + 1)
  expect(f.files.size).toBe(0)
})

test('loop: abort mid-reply runs no further tool, sends no further request, every tool_call_id is answered', async () => {
  const f = mk()
  f.replies.push(toolReply([['shell', { command: 'a' }], ['shell', { command: 'b' }], ['ask_caller', { question: 'Q' }]]))
  const fetch = f.deps.fetch
  f.deps.fetch = async (u, i) => { const res = await fetch(u, i); f.abort(); return res }
  const r = await runAgent({ prompt: 'p' }, CFG, f.deps)
  expect(f.requests).toHaveLength(1)
  expect(f.execs).toHaveLength(0)
  const h = saved(f, f.tag + 1)
  const tools = h.messages.filter(m => m.role === 'tool')
  expect(tools).toHaveLength(2)
  for (const t of tools) expect(t.content).toContain('aborted')
  expect(answered(h)).toBe(true)
  // the question reached the caller; the pending call is answered by the next call
  expect(parse(r).status).toBe('needs_input')
})

test('loop: abort after a tool step saves the step and denies with the id', async () => {
  const f = mk()
  f.replies.push(toolReply([['shell', { command: 'a' }]]), reply({ content: 'never' }))
  const write = f.deps.writeFile
  f.deps.writeFile = async (p, t) => { await write(p, t); f.abort() }
  const r = await runAgent({ prompt: 'p' }, CFG, f.deps)
  expect(f.requests).toHaveLength(1)
  expect('deny' in r && r.deny).toContain(f.tag + 1)
  const h = saved(f, f.tag + 1)
  expect(answered(h)).toBe(true)
  expect(h.messages).toHaveLength(4)
})

test('loop: HTTP errors are denied naming the status, with the id only once the history is saved', async () => {
  const f = mk()
  f.replies.push(status(401, {}, 'bad key'))
  const r1 = await runAgent({ prompt: 'p' }, CFG, f.deps)
  expect('deny' in r1 && r1.deny).toContain('401')
  expect(JSON.stringify(r1)).not.toContain(f.tag + 1)
  expect(f.files.size).toBe(0)
  f.replies.push(toolReply([['shell', { command: 'a' }]]), status(400, {}, 'bad'))
  const r2 = await runAgent({ prompt: 'p' }, CFG, f.deps)
  expect('deny' in r2 && r2.deny).toContain('400')
  expect('deny' in r2 && r2.deny).toContain(f.tag + 2)
  expect(answered(saved(f, f.tag + 2))).toBe(true)
})

test('loop: retryable statuses exhaust after 5 attempts within 3s budget into a deny; unbudgeted waits return incomplete + retry_after_s', async () => {
  const f = mk()
  for (let n = 0; n < 5; n++) f.replies.push(status(529, { 'retry-after': '0' }))
  const r = await runAgent({ prompt: 'p' }, CFG, f.deps)
  expect(f.requests).toHaveLength(5)
  expect('deny' in r && r.deny).toContain('529')

  const g = mk()
  for (let n = 0; n < 5; n++) g.replies.push(status(529))
  const rCap = parse(await runAgent({ prompt: 'p' }, CFG, g.deps))
  expect(g.requests).toHaveLength(3)
  expect(g.sleeps).toEqual([1000, 2000])
  expect(rCap.status).toBe('incomplete')
  expect(rCap.retry_after_s).toBe(4)
})

test('loop: the api key is in no deny text', async () => {
  const f = mk()
  f.replies.push(status(400, {}, 'echo ' + KEY))
  const r = await runAgent({ prompt: 'p' }, CFG, f.deps)
  expect('deny' in r).toBe(true)
  expect(JSON.stringify(r)).not.toContain(KEY)
  const g = mk()
  g.deps.writeFile = async () => { throw new Error('disk full ' + KEY) }
  g.replies.push(reply({ content: 'x' }))
  const r2 = await runAgent({ prompt: 'p' }, CFG, g.deps)
  expect('deny' in r2).toBe(true)
  expect(JSON.stringify(r2)).not.toContain(KEY)
})

test('loop: the api key is in no saved history file', async () => {
  const f = mk(() => ({ exitCode: 0, stdout: 'token ' + KEY, stderr: '' }))
  f.replies.push(toolReply([['shell', { command: 'env' }]]), reply({ content: 'the key is ' + KEY }))
  await runAgent({ prompt: 'use ' + KEY }, CFG, f.deps)
  expect(f.files.size).toBe(1)
  for (const t of f.files.values()) expect(t).not.toContain(KEY)
})

test('loop: a tool output over 30000 characters is stored truncated (head + tail) with a marker', async () => {
  const f = mk(() => ({ exitCode: 0, stdout: 'H'.repeat(15000) + 'M'.repeat(10000) + 'T'.repeat(15000), stderr: '' }))
  f.replies.push(toolReply([['shell', { command: 'big' }]]), reply({ content: 'ok' }))
  await runAgent({ prompt: 'p' }, CFG, f.deps)
  expect(f.execs).toHaveLength(1)
  const tool = saved(f, f.tag + 1).messages.find(m => m.role === 'tool')!
  // cut to first 15000 + marker + last 15000
  expect(tool.content.length).toBeLessThan(31000)
  expect(tool.content.slice(0, 15000)).toContain('H'.repeat(14900))
  expect(tool.content.slice(-15000)).toContain('T'.repeat(14900))
  expect(tool.content).not.toContain('M'.repeat(100))
  expect(tool.content).toMatch(/truncated/)
})

test('loop: a request body over 1000000 bytes has its oldest tool contents trimmed', async () => {
  const f = mk()
  const big = 'z'.repeat(400000)
  const h: History = {
    endpoint: 'default', model: 'test-model', cwd: '/work',
    messages: [
      { role: 'system', content: 's' }, { role: 'user', content: 'u' },
      { role: 'assistant', content: null, tool_calls: [1, 2, 3].map(i => ({ id: 'c' + i, type: 'function' as const, function: { name: 'read_file', arguments: '{}' } })) },
      { role: 'tool', tool_call_id: 'c1', content: big }, { role: 'tool', tool_call_id: 'c2', content: big }, { role: 'tool', tool_call_id: 'c3', content: big },
    ],
  }
  f.files.set('/data/conversations/old1.json', JSON.stringify(h))
  f.replies.push(reply({ content: 'ok' }))
  expect(parse(await runAgent({ prompt: 'next', mutualist_id: 'old1' }, CFG, f.deps)).status).toBe('done')
  const sent = f.requests[0]!.init.body
  expect(new TextEncoder().encode(sent).length).toBeLessThanOrEqual(1000000)
  const m = JSON.parse(sent).messages as Message[]
  expect(m[3]!.content).not.toBe(big)
  expect(m[5]!.content).toBe(big)
  // the trimmed messages are what the history keeps
  expect(saved(f, 'old1').messages[3]!.content).toBe(m[3]!.content)
})

test('loop: a body that cannot fit is denied with no request', async () => {
  const f = mk()
  f.replies.push(reply({ content: 'x' }))
  const r = await runAgent({ prompt: 'q'.repeat(1100000) }, CFG, f.deps)
  expect('deny' in r && r.deny).toContain('too large')
  expect(f.requests).toHaveLength(0)
})

test('loop: a second concurrent call on a busy id is denied; the id is free again afterwards', async () => {
  const f = mk()
  let release!: () => void
  const held = new Promise<void>(res => { release = res })
  const fetch = f.deps.fetch
  f.deps.fetch = async (u, i) => { await held; return fetch(u, i) }
  f.replies.push(reply({ content: 'a' }))
  const first = runAgent({ prompt: 'p' }, CFG, f.deps)
  const id = f.tag + 1
  const second = await runAgent({ prompt: 'q', mutualist_id: id }, CFG, f.deps)
  expect('deny' in second && second.deny).toContain('busy')
  release()
  expect(parse(await first).status).toBe('done')
  f.deps.fetch = fetch
  f.replies.push(reply({ content: 'b' }))
  expect(parse(await runAgent({ prompt: 'q', mutualist_id: id }, CFG, f.deps)).result).toBe('b')
  // continuation calls on one id: the second is refused while the first runs
  let release2!: () => void
  const held2 = new Promise<void>(res => { release2 = res })
  f.deps.fetch = async (u, i) => { await held2; return fetch(u, i) }
  f.replies.push(reply({ content: 'c' }))
  const third = runAgent({ prompt: 'r', mutualist_id: id }, CFG, f.deps)
  const fourth = await runAgent({ prompt: 's', mutualist_id: id }, CFG, f.deps)
  expect('deny' in fourth && fourth.deny).toContain('busy')
  release2()
  expect(parse(await third).result).toBe('c')
})

test('AC5: finish_reason === length on text never returns done; truncated tool_calls retry once then return incomplete', async () => {
  const f = mk()
  f.replies.push({
    status: 200,
    ok: true,
    headers: {},
    text: JSON.stringify({ choices: [{ index: 0, finish_reason: 'length', message: { role: 'assistant', content: 'partial answer' } }] }),
  })
  const r1 = parse(await runAgent({ prompt: 'write long' }, CFG, f.deps))
  expect(r1.status).toBe('incomplete')
  expect(r1.result).toContain('partial answer')
  expect(r1.result).toContain('length')
  expect(saved(f, r1.mutualist_id).messages.at(-1)).toEqual({ role: 'assistant', content: 'partial answer' })

  // Truncated tool_calls: 1st retries once, 2nd succeeds
  const g = mk()
  g.replies.push(
    {
      status: 200,
      ok: true,
      headers: {},
      text: JSON.stringify({
        choices: [{
          index: 0,
          finish_reason: 'length',
          message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'write_file', arguments: '{"path":"a' } }] },
        }],
      }),
    },
    reply({ content: 'recovered after retry' }),
  )
  const r2 = parse(await runAgent({ prompt: 'edit' }, CFG, g.deps))
  expect(r2.status).toBe('done')
  expect(r2.result).toBe('recovered after retry')
  expect(g.requests).toHaveLength(2)
  expect(g.files.has('/work/a')).toBe(false)

  // Truncated tool_calls twice -> returns incomplete
  const h = mk()
  for (let i = 0; i < 2; i++) {
    h.replies.push({
      status: 200,
      ok: true,
      headers: {},
      text: JSON.stringify({
        choices: [{
          index: 0,
          finish_reason: 'length',
          message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc' + i, type: 'function', function: { name: 'write_file', arguments: '{"path":"a' } }] },
        }],
      }),
    })
  }
  const r3 = parse(await runAgent({ prompt: 'edit' }, CFG, h.deps))
  expect(r3.status).toBe('incomplete')
  expect(h.requests).toHaveLength(2)
  expect(answered(saved(h, r3.mutualist_id))).toBe(true)
})

test('AC5: mode, reasoning, max_output_tokens validation and wiring; reasoning_content preserved in loop', async () => {
  const f = mk()
  for (const bad of [
    { prompt: 'p', mode: 'invalid' },
    { prompt: 'p', reasoning: 'ultra' },
    { prompt: 'p', max_output_tokens: 0 },
    { prompt: 'p', max_output_tokens: -5 },
    { prompt: 'p', max_output_tokens: 1.5 },
    { prompt: 'p', max_output_tokens: '100' },
  ]) {
    expect('deny' in (await runAgent(bad as never, CFG, f.deps))).toBe(true)
  }
  expect(f.requests).toHaveLength(0)

  // reasoning: 'high' + max_output_tokens: 2048 + reasoning_content preserved on assistant turn
  f.replies.push(
    {
      status: 200,
      ok: true,
      headers: { 'x-served-by': 'worker-9' },
      text: JSON.stringify({
        choices: [{
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            reasoning_content: 'step 1 thought',
            tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }],
          },
        }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
    },
    {
      status: 200,
      ok: true,
      headers: { 'x-served-by': 'worker-9' },
      text: JSON.stringify({
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'done reading' } }],
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
      }),
    },
  )
  f.files.set('/work/a.txt', 'hello')
  const r = parse(await runAgent({ prompt: 'read', mode: 'read_only', reasoning: 'high', max_output_tokens: 2048 }, CFG, f.deps))
  expect(r.status).toBe('done')
  expect(r.usage).toEqual({ prompt_tokens: 30, completion_tokens: 15, total_tokens: 45 })
  expect(r.served_by).toBe('worker-9')
  expect(r.steps).toBe(1)
  expect(r.requests).toBe(2)
  const b0 = body(f, 0)
  expect(b0.max_tokens).toBe(2048)
  expect(b0.reasoning_effort).toBe('high')
  expect(b0.tools.map((t: { function: { name: string } }) => t.function.name).sort()).toEqual(['ask_caller', 'read_file'])
  const b1 = body(f, 1)
  expect(b1.messages[2].reasoning_content).toBe('step 1 thought')

  // reasoning: 'off' omits reasoning_effort
  const g = mk()
  g.replies.push(reply({ content: 'ok' }))
  await runAgent({ prompt: 'p', reasoning: 'off' }, CFG, g.deps)
  expect('reasoning_effort' in body(g, 0)).toBe(false)
})

test('AC6 / AC7: Retry-After <= 3s sleeps inline; > 3s returns incomplete with retry_after_s without sleeping and saves history', async () => {
  const f2 = mk()
  f2.replies.push(status(429, { 'retry-after': '2' }), reply({ content: 'after 2s' }))
  const ok2 = parse(await runAgent({ prompt: 'wait 2' }, CFG, f2.deps))
  expect(f2.sleeps).toEqual([2000])
  expect(ok2.status).toBe('done')
  expect(ok2.result).toBe('after 2s')

  for (const s of ['5', '12', '42', '60']) {
    const f = mk()
    f.replies.push(status(429, { 'retry-after': s }, 'slow down'))
    const r = parse(await runAgent({ prompt: 'wait later' }, CFG, f.deps))
    expect(f.sleeps).toEqual([])
    expect(r.status).toBe('incomplete')
    expect(r.endpoint).toBe('default')
    expect(r.retry_after_s).toBe(Number(s))
    expect(saved(f, r.mutualist_id).endpoint).toBe('default')

    f.replies.push(reply({ content: 'resumed ok' }))
    const r2 = parse(await runAgent({ prompt: 'continue', mutualist_id: r.mutualist_id }, CFG, f.deps))
    expect(r2.status).toBe('done')
    expect(r2.result).toBe('resumed ok')
  }
})

test('AC1 (P0.1): missing required host tools fail before first model request with typed JSON error and no bash fallback', async () => {
  const f = mk()
  f.deps.execHostTool = async () => ({ text: 'ok', ok: true })
  f.deps.probeHostTools = async () => ['Edit', 'Write']
  f.replies.push(reply({ content: 'should not be called' }))
  const r = await runAgent({ prompt: 'work', mode: 'write' }, CFG, f.deps)
  expect(f.requests).toHaveLength(0)
  expect(f.execs).toHaveLength(0)
  expect('deny' in r).toBe(true)
  const err = JSON.parse((r as { deny: string }).deny) as { kind: string; retryable: boolean; missing: string[] }
  expect(err.kind).toBe('missing_tools')
  expect(err.retryable).toBe(false)
  expect(err.missing).toEqual(['Read', 'Grep', 'Glob', 'Bash'])
})

test('AC2 (P0.2): read-before-write refuses unread existing files; files_changed included on done, needs_input, incomplete, and deny', async () => {
  const f = mk()
  f.files.set('/work/existing.txt', 'orig')
  f.replies.push(
    toolReply([['write_file', { path: 'existing.txt', content: 'invented' }], ['edit_file', { path: 'existing.txt', old_string: 'orig', new_string: 'bad' }]]),
    toolReply([['read_file', { path: 'existing.txt' }]]),
    toolReply([['edit_file', { path: 'existing.txt', old_string: 'orig', new_string: 'updated' }], ['write_file', { path: 'brand_new.txt', content: 'new' }]]),
    toolReply([['ask_caller', { question: 'confirm?' }]]),
  )
  const r1 = parse(await runAgent({ prompt: 'fix' }, CFG, f.deps))
  expect(r1.status).toBe('needs_input')
  expect(r1.files_changed).toEqual([
    { path: '/work/existing.txt', change: 'modified' },
    { path: '/work/brand_new.txt', change: 'created' },
  ])
  expect(f.files.get('/work/existing.txt')).toBe('updated')
  expect(saved(f, r1.mutualist_id).files_read).toEqual(['/work/existing.txt'])
  const firstToolMsgs = body(f, 1).messages.filter((m: Message) => m.role === 'tool')
  expect(firstToolMsgs[0]!.content).toContain('unread')
  expect(firstToolMsgs[1]!.content).toContain('unread')

  // Later deny after a write includes both files_changed and mutualist_id
  f.replies.push(toolReply([['write_file', { path: 'another.txt', content: 'x' }]]), status(400, {}, 'bad req'))
  const r2 = await runAgent({ prompt: 'ok', mutualist_id: r1.mutualist_id }, CFG, f.deps)
  expect('deny' in r2).toBe(true)
  expect((r2 as { deny: string }).deny).toContain(r1.mutualist_id)
  expect((r2 as { deny: string }).deny).toContain('/work/another.txt')
})

test('AC6 (P0.6): mode persists in History; continuation without mode keeps read_only; explicit write records mode_changed', async () => {
  const f = mk()
  f.replies.push(toolReply([['ask_caller', { question: 'proceed?' }]]))
  const r1 = parse(await runAgent({ prompt: 'inspect', mode: 'read_only' }, CFG, f.deps))
  expect(r1.status).toBe('needs_input')
  expect(r1.mode).toBe('read_only')
  expect(saved(f, r1.mutualist_id).mode).toBe('read_only')

  // Continuation without mode stays read_only and refuses write_file
  f.replies.push(toolReply([['write_file', { path: 'x.txt', content: 'nope' }]]), reply({ content: 'blocked' }))
  const r2 = parse(await runAgent({ prompt: 'yes', mutualist_id: r1.mutualist_id }, CFG, f.deps))
  expect(r2.mode).toBe('read_only')
  expect(r2.mode_changed).toBeUndefined()
  expect(f.files.has('/work/x.txt')).toBe(false)
  expect(body(f, 1).tools.map((t: { function: { name: string } }) => t.function.name).sort()).toEqual(['ask_caller', 'read_file'])

  // Explicit escalation to write updates history, system prompt, and reports mode_changed
  f.replies.push(toolReply([['write_file', { path: 'x.txt', content: 'yes' }]]), reply({ content: 'wrote it' }))
  const r3 = parse(await runAgent({ prompt: 'now write', mutualist_id: r1.mutualist_id, mode: 'write' }, CFG, f.deps))
  expect(r3.mode).toBe('write')
  expect(r3.mode_changed).toBe('read_only->write')
  expect(r3.files_changed).toEqual([{ path: '/work/x.txt', change: 'created' }])
  expect(f.files.get('/work/x.txt')).toBe('yes')
  expect(saved(f, r1.mutualist_id).mode).toBe('write')
  expect(body(f, 3).messages[0].content).not.toContain('Mode: read_only')
})
