import { expect, test } from 'claude-code/testing'
import { buildVerifyWrapperCommand, runAgent, SYSTEM_PROMPT } from '../core/loop'
import { clearDiscoveredContextTokens, getDiscoveredContextTokens, setDiscoveredContextTokens } from '../core/endpoints'
import type { Config, FsDirEntry, FsStat, History, Message } from '../core/contract'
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
  expect(b.messages).toHaveLength(2)
  expect(b.messages[0]!.role).toBe('system')
  expect(b.messages[0]!.content).toContain('cwd=/work')
  expect(b.messages[0]!.content).toContain('write_root=/work')
  expect(b.messages[0]!.content).toContain('Final report format')
  expect(b.messages[0]!.content!.length).toBeLessThan(2400)
  expect(b.messages[1]).toEqual({ role: 'user', content: 'do it' })
  expect(parsed.endpoint_info).toEqual({ name: 'default', base_url_host: 'api.example.invalid', model: 'test-model' })
  expect(b.tools.map((t: { function: { name: string } }) => t.function.name).sort()).toEqual(['ask_caller', 'edit_file', 'read_file', 'shell', 'write_file'])
  expect(saved(f, f.tag + 1).model).toBe('test-model')
  expect(saved(f, f.tag + 1).cwd).toBe('/work')
})

test('loop: the system prompt names the tools, read-before-write rule, and the ask_caller rule', () => {
  for (const w of ['calling agent', 'read_file', 'write_file', 'edit_file', 'shell', 'ask_caller', 'only when you cannot proceed', 'Read a file before editing', 'never rewrite an unread file']) expect(SYSTEM_PROMPT).toContain(w)
})

test('loop: model and cwd inputs override the defaults; no authorization header without a key', async () => {
  const f = mk()
  f.replies.push(reply({ content: 'ok' }))
  const r = await runAgent({ prompt: 'p', model: 'other-model', cwd: '/elsewhere' }, { ...CFG, apiKey: '' }, f.deps)
  expect(parse(r)).toMatchObject({ status: 'done', mutualist_id: f.tag + 1, endpoint: 'default', result: 'ok', runner: 'builtin', model: 'other-model' })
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
  expect(parse(r)).toMatchObject({ status: 'done', mutualist_id: f.tag + 1, endpoint: 'default', result: 'fin', steps: 2, requests: 2 })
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
  const r = await runAgent({ prompt: 'ask the caller for missing details' }, CFG, f.deps)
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
  const res = parse(await runAgent({ prompt: 'use ' + KEY }, CFG, f.deps))
  expect(f.files.has('/data/conversations/' + res.mutualist_id + '.json')).toBe(true)
  expect(f.files.has('/data/conversations/' + res.mutualist_id + '.transcript.json')).toBe(true)
  for (const t of f.files.values()) expect(t).not.toContain(KEY)
})

test('loop: a tool output over 30000 characters is stored truncated (head + tail) with a marker', async () => {
  const f = mk(() => ({ exitCode: 0, stdout: 'H'.repeat(15000) + 'M'.repeat(10000) + 'T'.repeat(15000), stderr: '' }))
  f.replies.push(toolReply([['shell', { command: 'big' }]]), reply({ content: 'ok' }))
  const res = parse(await runAgent({ prompt: 'p' }, CFG, f.deps))
  expect(f.execs).toHaveLength(1)
  const tool = saved(f, f.tag + 1).messages.find(m => m.role === 'tool')!
  // cut to first 15000 + marker (naming spill path + line count) + last 15000
  expect(tool.content.length).toBeLessThan(31000)
  expect(tool.content.slice(0, 15000)).toContain('H'.repeat(14900))
  expect(tool.content.slice(-15000)).toContain('T'.repeat(14900))
  expect(tool.content).not.toContain('M'.repeat(100))
  expect(tool.content).toMatch(/truncated/)
  expect(tool.content).toContain(`/data/outputs/${res.mutualist_id}/1.txt`)
  expect(f.files.get(`/data/outputs/${res.mutualist_id}/1.txt`)).toContain('M'.repeat(100))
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
  const err = JSON.parse((r as { deny: string }).deny) as { kind: string; retryable: boolean; missing: string[]; message: string }
  expect(err.kind).toBe('missing_tools')
  expect(err.retryable).toBe(false)
  expect(err.missing).toEqual(['Read', 'Bash'])
  expect(err.message).toContain('--tools Bash,Read,Edit,Write,Grep,Glob,ToolSearch')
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
    { path: '/work/existing.txt', change: 'modified', source: 'tool' },
    { path: '/work/brand_new.txt', change: 'created', source: 'tool' },
  ])
  expect(f.files.get('/work/existing.txt')).toBe('updated')
  expect(saved(f, r1.mutualist_id).files_read).toEqual([{ path: '/work/existing.txt', full: true }])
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
  const r1 = parse(await runAgent({ prompt: 'inspect and ask the caller before changes', mode: 'read_only' }, CFG, f.deps))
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
  expect(r3.files_changed).toEqual([{ path: '/work/x.txt', change: 'created', source: 'tool' }])
  expect(f.files.get('/work/x.txt')).toBe('yes')
  expect(saved(f, r1.mutualist_id).mode).toBe('write')
  expect(body(f, 3).messages[0].content).not.toContain('Mode: read_only')
})

test('AC1 (P1.1): reasoning off disables thinking, reasoning high enables thinking, length+empty explains reasoning exhausted, and completed turns strip reasoning_content', async () => {
  // reasoning: off -> chat_template_kwargs.enable_thinking = false
  const fOff = mk()
  fOff.replies.push({
    status: 200,
    ok: true,
    headers: {},
    text: JSON.stringify({
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '391' } }],
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14, prompt_tokens_details: { cached_tokens: 6 }, completion_tokens_details: { reasoning_tokens: 0 } },
    }),
  })
  const rOff = parse(await runAgent({ prompt: 'compute', reasoning: 'off' }, CFG, fOff.deps))
  expect(body(fOff, 0).chat_template_kwargs).toEqual({ enable_thinking: false })
  expect('reasoning_effort' in body(fOff, 0)).toBe(false)
  expect(rOff.usage).toEqual({ prompt_tokens: 10, completion_tokens: 4, total_tokens: 14, cached_tokens: 6, reasoning_tokens: 0 })

  // reasoning: high -> reasoning_effort + enable_thinking: true
  // finish_reason: length with empty visible text -> incomplete explaining reasoning exhausted max_output_tokens
  const fLen = mk()
  fLen.replies.push({
    status: 200,
    ok: true,
    headers: {},
    text: JSON.stringify({
      choices: [{ index: 0, finish_reason: 'length', message: { role: 'assistant', content: '   ', reasoning_content: 'long chain of thought' } }],
      usage: { prompt_tokens: 20, completion_tokens: 40, total_tokens: 60, completion_tokens_details: { reasoning_tokens: 40 } },
    }),
  })
  const rLen = parse(await runAgent({ prompt: 'solve', reasoning: 'high', max_output_tokens: 40 }, CFG, fLen.deps))
  expect(body(fLen, 0).reasoning_effort).toBe('high')
  expect(body(fLen, 0).chat_template_kwargs).toEqual({ enable_thinking: true })
  expect(rLen.status).toBe('incomplete')
  expect(rLen.result.toLowerCase()).toContain('reasoning')
  expect(rLen.result).toContain('max_output_tokens')
  expect(rLen.result).toContain('off')
  expect(rLen.result).not.toContain('call again with this mutualist_id to continue')

  // Completed turns strip reasoning_content in active history & next request while preserving full transcript
  const fStrip = mk()
  fStrip.files.set('/work/a.txt', 'hi')
  fStrip.replies.push(
    {
      status: 200,
      ok: true,
      headers: {},
      text: JSON.stringify({
        choices: [{
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            reasoning_content: 'turn 1 step 1 thought',
            tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }],
          },
        }],
      }),
    },
    reply({ content: 'turn 1 done', reasoning_content: 'turn 1 final thought' }),
  )
  const t1 = parse(await runAgent({ prompt: 'step1', reasoning: 'medium' }, CFG, fStrip.deps))
  expect(t1.status).toBe('done')
  expect(saved(fStrip, t1.mutualist_id).messages.some(m => m.role === 'assistant' && m.reasoning_content !== undefined)).toBe(false)
  const txText = fStrip.files.get('/data/conversations/' + t1.mutualist_id + '.transcript.json')!
  expect(txText).toContain('turn 1 step 1 thought')
  expect(txText).toContain('turn 1 final thought')

  fStrip.replies.push(reply({ content: 'turn 2 done' }))
  await runAgent({ prompt: 'step2', mutualist_id: t1.mutualist_id }, CFG, fStrip.deps)
  expect(body(fStrip, 2).messages.some((m: Message) => m.role === 'assistant' && m.reasoning_content !== undefined)).toBe(false)
})

test('AC2 (P1.2): content_filter/unknown finish_reason -> incomplete; broken length tool_calls NOT in history; continue: true adds no user turn', async () => {
  // content_filter and unknown finish_reason -> incomplete
  for (const reason of ['content_filter', 'custom_stop_reason']) {
    const f = mk()
    f.replies.push({
      status: 200,
      ok: true,
      headers: {},
      text: JSON.stringify({ choices: [{ index: 0, finish_reason: reason, message: { role: 'assistant', content: 'partial' } }] }),
    })
    const r = parse(await runAgent({ prompt: 'test' }, CFG, f.deps))
    expect(r.status).toBe('incomplete')
    expect(r.result).toContain(reason)
  }

  // finish_reason: length with broken JSON arguments in tool_calls -> NOT persisted in history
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
          message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'write_file', arguments: '{"path":"broken' } }] },
        }],
      }),
    },
    reply({ content: 'repaired ok' }),
  )
  const r2 = parse(await runAgent({ prompt: 'write' }, CFG, g.deps))
  expect(r2.status).toBe('done')
  const h2 = saved(g, r2.mutualist_id)
  for (const m of h2.messages) {
    if (m.role === 'assistant' && m.tool_calls) {
      for (const tc of m.tool_calls) expect(() => JSON.parse(tc.function.arguments)).not.toThrow()
    }
  }

  // continue: true (and empty prompt on incomplete) adds NO spurious user turn
  const k = mk()
  k.replies.push(status(429, { 'retry-after': '10' }))
  const rInc = parse(await runAgent({ prompt: 'original task' }, CFG, k.deps))
  expect(rInc.status).toBe('incomplete')
  k.replies.push(reply({ content: 'continued cleanly' }))
  const rCont = parse(await runAgent({ prompt: '', mutualist_id: rInc.mutualist_id, continue: true }, CFG, k.deps))
  expect(rCont.status).toBe('done')
  expect(rCont.result).toBe('continued cleanly')
  const sentMsgs = body(k, 1).messages as Message[]
  expect(sentMsgs.filter(m => m.role === 'user')).toEqual([{ role: 'user', content: 'original task' }])
})

test('AC3 (P1.3): 85% threshold runs lossless Step 1 reduction and Handoff-compact when still above threshold, keeping transcript untouched', async () => {
  // Step 1 alone brings estimated tokens under threshold -> no compaction request needed
  const f1 = mk()
  const bigTool = 'X'.repeat(8000)
  f1.deps.exec = async () => ({ exitCode: 0, stdout: bigTool, stderr: '' })
  f1.replies.push(
    toolReply([['shell', { command: 'big1' }]]),
    {
      status: 200,
      ok: true,
      headers: {},
      text: JSON.stringify({
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'step 1 ok' } }],
        usage: { prompt_tokens: 2500, completion_tokens: 10, total_tokens: 2510 },
      }),
    },
  )
  const settings1 = { ...CFG, contextTokens: 2800, compactAtPct: 85 } // threshold = 2380; prompt_tokens 2500 >= 2380
  const t1 = parse(await runAgent({ prompt: 'run big' }, settings1, f1.deps))
  f1.replies.push(reply({ content: 'turn 2 ok' }))
  const t2 = parse(await runAgent({ prompt: 'next', mutualist_id: t1.mutualist_id }, settings1, f1.deps))
  expect(t2.status).toBe('done')
  expect(f1.requests).toHaveLength(3) // no extra handoff request needed after lossless spill
  const req2Msgs = body(f1, 2).messages as Message[]
  expect(req2Msgs.some(m => m.role === 'tool' && m.content.includes(`/data/outputs/${t1.mutualist_id}/`))).toBe(true)

  // Step 2: when lossless Step 1 is not enough, runs Handoff-compact with # Handoff structure
  const f2 = mk()
  const settings2 = { ...CFG, contextTokens: 1000, compactAtPct: 85 } // threshold = 850
  f2.replies.push(
    {
      status: 200,
      ok: true,
      headers: {},
      text: JSON.stringify({
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'turn 1 answer ' + 'A'.repeat(200) } }],
        usage: { prompt_tokens: 500, completion_tokens: 50, total_tokens: 550 },
      }),
    },
    {
      status: 200,
      ok: true,
      headers: {},
      text: JSON.stringify({
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'turn 2 answer ' + 'B'.repeat(200) } }],
        usage: { prompt_tokens: 900, completion_tokens: 50, total_tokens: 950 }, // >= 850!
      }),
    },
    // On turn 3, Handoff-compact fires BEFORE the main turn 3 model request
    reply({ content: '# Handoff\n## Objective\nGoal\n## Current state\nMidway\n## Completed work\nTurn 1-2\n## Files changed\nNone\n## Decisions & gotchas\nNone\n## Next actions\nContinue' }),
    reply({ content: 'turn 3 after handoff' }),
  )
  const c1 = parse(await runAgent({ prompt: 't1 ' + 'U'.repeat(200) }, settings2, f2.deps))
  const c2 = parse(await runAgent({ prompt: 't2 ' + 'V'.repeat(200), mutualist_id: c1.mutualist_id }, settings2, f2.deps))
  expect(c2.compacted).toBeUndefined()
  const c3 = parse(await runAgent({ prompt: 't3', mutualist_id: c1.mutualist_id }, settings2, f2.deps))
  expect(c3.status).toBe('done')
  expect(c3.result).toBe('turn 3 after handoff')
  expect(c3.compacted).toBe(true)
  expect(f2.requests).toHaveLength(4) // t1, t2, handoff-compact, t3
  const handoffReq = body(f2, 2)
  expect(handoffReq.tools).toEqual([])
  expect(handoffReq.messages[0].content).toContain('# Handoff')
  expect(handoffReq.messages[0].content).toContain('## Objective')
  const t3Msgs = body(f2, 3).messages as Message[]
  expect(t3Msgs[0]!.role).toBe('system')
  expect(t3Msgs[1]).toEqual({ role: 'user', content: 't1 ' + 'U'.repeat(200) })
  expect(t3Msgs[2]!.role).toBe('user')
  expect(t3Msgs[2]!.content).toContain('# Handoff')
  const savedHist = saved(f2, c1.mutualist_id)
  expect(savedHist.handoff_summary).toContain('# Handoff')
  const tx = JSON.parse(f2.files.get(`/data/conversations/${c1.mutualist_id}.transcript.json`)!) as { messages: Message[] }
  expect(tx.messages.some(m => m.content?.includes('turn 1 answer'))).toBe(true)
})

test('AC5: timing.generation_ms excludes tool execution time and tokens_per_s divides by generation time only; errors carry structured fields', async () => {
  const f = mk()
  let clockMs = 1_000
  f.deps.now = () => clockMs
  const origFetch = f.deps.fetch
  f.deps.fetch = async (u, init) => {
    clockMs += 100 // 100 ms generation
    return origFetch(u, init)
  }
  f.deps.exec = async () => {
    clockMs += 5_000 // 5000 ms tool execution (must NOT dilute tokens_per_s!)
    return { exitCode: 0, stdout: 'ok', stderr: '' }
  }
  f.replies.push(
    {
      status: 200,
      ok: true,
      headers: { 'x-served-by': 'node-a' },
      text: JSON.stringify({
        choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'shell', arguments: '{"command":"sleep 5"}' } }] } }],
        usage: { prompt_tokens: 10, completion_tokens: 50, total_tokens: 60 },
      }),
    },
    {
      status: 200,
      ok: true,
      headers: { 'x-served-by': 'node-a' },
      text: JSON.stringify({
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'done' } }],
        usage: { prompt_tokens: 20, completion_tokens: 50, total_tokens: 70 },
      }),
    },
  )
  const r = parse(await runAgent({ prompt: 'work' }, CFG, f.deps))
  expect(r.endpoint).toBe('default')
  expect(r.endpoint_info).toEqual({ name: 'default', base_url_host: 'api.example.invalid', model: 'test-model', served_by: 'node-a' })
  expect(r.timing.wall_ms).toBe(5200)
  expect(r.timing.generation_ms).toBe(200)
  expect(r.timing.tokens_per_s).toBe(500) // 100 completion tokens / 0.2s = 500 tok/s (not 100 / 5.2s!)

  // Structured error fields on deny
  const g = mk()
  g.replies.push(status(504, {}, 'gateway timeout'))
  const d = await runAgent({ prompt: 'fail' }, CFG, g.deps)
  expect('deny' in d).toBe(true)
  const err = JSON.parse((d as { deny: string }).deny) as { kind: string; retryable: boolean; endpoint?: string; message: string }
  expect(err.kind).toBe('timeout')
  expect(err.retryable).toBe(false)
  expect(err.endpoint).toBe('default')
})

test('AC7 (P4 core): system prompt includes env/git, max_steps, timeout_s, and verify runs in write mode and is refused in read_only', async () => {
  const f = mk((cmd) => ({ exitCode: cmd.includes('fail') ? 1 : 0, stdout: 'verified: ' + cmd, stderr: '' }))
  let clockMs = 1_000
  f.deps.now = () => clockMs
  f.deps.envContext = { os: 'linux', date: '2026-12-11', git: 'main (clean)' }
  f.replies.push(
    toolReply([['shell', { command: 'step1' }]]),
    toolReply([['shell', { command: 'step2' }]]),
  )
  // max_steps: 2 stops after 2 requests
  const rMax = parse(await runAgent({ prompt: 'do work', max_steps: 2 }, CFG, f.deps))
  expect(rMax.status).toBe('incomplete')
  expect(rMax.requests).toBe(2)
  const sysPrompt = body(f, 0).messages[0].content as string
  expect(sysPrompt).toContain('os=linux')
  expect(sysPrompt).toContain('date=2026-12-11')
  expect(sysPrompt).toContain('git=main (clean)')
  expect(sysPrompt).toContain('Commands & exit codes')
  expect(sysPrompt.length).toBeLessThan(2400)

  // Refresh git status on continuation
  f.deps.envContext = { os: 'linux', date: '2026-12-11', git: 'main (dirty: 2)' }
  f.replies.push(reply({ content: 'done' }))
  const rDone = parse(await runAgent({ prompt: 'finish', mutualist_id: rMax.mutualist_id, verify: 'npm test' }, CFG, f.deps))
  expect(body(f, 2).messages[0].content).toContain('git=main (dirty: 2)')
  expect(rDone.status).toBe('done')
  expect(rDone.verify).toEqual({ command: 'npm test', exit_code: 0, output: 'verified: npm test' })

  // verify is denied with validation before any request in read_only mode (G7 / R6-LIVE-3)
  const g = mk()
  g.replies.push(reply({ content: 'should not be called' }))
  const dRo = await runAgent({ prompt: 'review', mode: 'read_only', verify: 'rm -rf /' }, CFG, g.deps)
  expect('deny' in dRo).toBe(true)
  expect(g.requests).toHaveLength(0)
  expect(g.execs).toHaveLength(0)
  const errRo = JSON.parse((dRo as { deny: string }).deny) as { kind: string; message: string }
  expect(errRo.kind).toBe('validation')
  expect(errRo.message).toContain('read_only')

  // timeout_s soft deadline checked before each model request
  const h = mk()
  let hMs = 0
  h.deps.now = () => hMs
  h.deps.exec = async () => {
    hMs += 2500
    return { exitCode: 0, stdout: 'slow', stderr: '' }
  }
  h.replies.push(toolReply([['shell', { command: 'slow' }]]), reply({ content: 'must not be requested' }))
  const rTo = parse(await runAgent({ prompt: 'timebox', timeout_s: 2 }, CFG, h.deps))
  expect(rTo.status).toBe('incomplete')
  expect(rTo.result).toContain('timeout_s')
  expect(h.requests).toHaveLength(1)
})

test('AC5 / AC19: metadata (model, cwd, write_root, files_created, files_read) is redacted on save and key rotation re-scrubs history + transcript', async () => {
  const KEY_A = 'secret-key-alpha-1111'
  const KEY_B = 'secret-key-beta-2222'
  const EP_FILE = '/cfg/ep.json'

  // Part A: API key appearing in model, cwd, write_root, files_read, files_created must never reach disk
  const f = mk()
  f.files.set(EP_FILE, JSON.stringify({
    endpoints: [{ name: 'ep1', base_url: 'https://api.example.invalid/v1', model: 'm-' + KEY_A, api_key: KEY_A }],
  }))
  f.files.set(`/work/sub-${KEY_A}/in.txt`, 'input content')
  f.replies.push(
    toolReply([
      ['read_file', { path: 'in.txt' }],
      ['write_file', { path: `out-${KEY_A}.txt`, content: 'created' }],
    ]),
    reply({ content: 'done ' + KEY_A }),
  )
  const rA = parse(await runAgent(
    { prompt: 'work', model: 'm-' + KEY_A, cwd: `sub-${KEY_A}`, write_root: '.' },
    { baseUrl: '', apiKey: '', model: '', endpointsFile: EP_FILE },
    f.deps,
  ))
  expect(JSON.stringify(rA)).not.toContain(KEY_A)
  const rawHistA = f.files.get(`/data/conversations/${rA.mutualist_id}.json`)!
  const rawTxA = f.files.get(`/data/conversations/${rA.mutualist_id}.transcript.json`)!
  expect(rawHistA).not.toContain(KEY_A)
  expect(rawTxA).not.toContain(KEY_A)
  const parsedHistA = JSON.parse(rawHistA) as History
  expect(parsedHistA.files_read).toEqual([{ path: '/work/sub-[redacted]/in.txt', full: true }])
  expect(parsedHistA.files_created).toEqual(['/work/sub-[redacted]/out-[redacted].txt'])

  // Part B: Key rotation across turns re-scrubs older messages, metadata (files_created/files_read), and .transcript.json
  const g = mk()
  g.files.set(EP_FILE, JSON.stringify({
    endpoints: [{ name: 'ep1', base_url: 'https://api.example.invalid/v1', model: 'm1', api_key: KEY_A }],
  }))
  g.files.set(`/work/read-${KEY_B}.txt`, 'existing file mentioning ' + KEY_B)
  g.replies.push(
    toolReply([
      ['read_file', { path: `read-${KEY_B}.txt` }],
      ['write_file', { path: `file-${KEY_B}.txt`, content: 'wrote ' + KEY_B }],
    ]),
    reply({ content: 'turn 1 noted ' + KEY_B }),
  )
  const t1 = parse(await runAgent(
    { prompt: 'turn 1' },
    { baseUrl: '', apiKey: '', model: '', endpointsFile: EP_FILE },
    g.deps,
  ))
  // KEY_B was not yet configured in turn 1, so it existed on disk before rotation
  expect(g.files.get(`/data/conversations/${t1.mutualist_id}.json`)!).toContain(KEY_B)
  expect(g.files.get(`/data/conversations/${t1.mutualist_id}.transcript.json`)!).toContain(KEY_B)

  // Now rotate / add KEY_B into endpoints_file and continue on turn 2
  g.files.set(EP_FILE, JSON.stringify({
    endpoints: [
      { name: 'ep1', base_url: 'https://api.example.invalid/v1', model: 'm1', api_key: KEY_A },
      { name: 'ep2', base_url: 'https://b.example.invalid/v1', model: 'm2', api_key: KEY_B },
    ],
  }))
  g.replies.push(reply({ content: 'turn 2 ok' }))
  const t2 = parse(await runAgent(
    { prompt: 'turn 2', mutualist_id: t1.mutualist_id },
    { baseUrl: '', apiKey: '', model: '', endpointsFile: EP_FILE },
    g.deps,
  ))
  expect(t2.status).toBe('done')
  const rawHistB = g.files.get(`/data/conversations/${t1.mutualist_id}.json`)!
  const rawTxB = g.files.get(`/data/conversations/${t1.mutualist_id}.transcript.json`)!
  expect(rawHistB).not.toContain(KEY_A)
  expect(rawHistB).not.toContain(KEY_B)
  expect(rawTxB).not.toContain(KEY_A)
  expect(rawTxB).not.toContain(KEY_B)
})

test('AC4 (P1-4 & N8): empty/whitespace/think-only stop -> incomplete; endpoint flags control chat_template_kwargs and reasoning_off_mode; compaction errors surface', async () => {
  for (const emptyContent of [null, '', '   \n\t  ', '<think>only internal thinking</think>   ']) {
    const f = mk()
    f.replies.push(reply({ content: emptyContent as never }))
    const res = parse(await runAgent({ prompt: 'capital of Poland?' }, CFG, f.deps))
    expect(res.status).toBe('incomplete')
    expect(res.result.toLowerCase()).toContain('empty visible output')
    // Blank turn is kept in transcript, NOT pushed into active history
    expect(saved(f, res.mutualist_id).messages.every(m => m.role !== 'assistant')).toBe(true)
  }

  // Per-endpoint send_chat_template_kwargs=false & reasoning_off_mode variants
  const checkReq = async (
    epExtra: Partial<Config>,
    reasoning: 'off' | 'low',
    assertBody: (b: Record<string, unknown>) => void,
  ) => {
    const f = mk()
    f.replies.push(reply({ content: 'ok' }))
    await runAgent({ prompt: 'hi', reasoning }, { ...CFG, ...epExtra }, f.deps)
    assertBody(body(f, 0))
  }
  await checkReq({ sendChatTemplateKwargs: false }, 'low', b => {
    expect(b.reasoning_effort).toBe('low')
    expect('chat_template_kwargs' in b).toBe(false)
  })
  await checkReq({ sendChatTemplateKwargs: false, reasoningOffMode: 'chat_template_kwargs' }, 'off', b => {
    expect('chat_template_kwargs' in b).toBe(false)
    expect('reasoning_effort' in b).toBe(false)
  })
  await checkReq({ reasoningOffMode: 'reasoning_effort_none' }, 'off', b => {
    expect(b.reasoning_effort).toBe('none')
    expect('chat_template_kwargs' in b).toBe(false)
  })
  await checkReq({ reasoningOffMode: 'map_to_low' }, 'off', b => {
    expect(b.reasoning_effort).toBe('low')
    expect(b.chat_template_kwargs).toEqual({ enable_thinking: true })
  })
  await checkReq({ reasoningOffMode: 'omit' }, 'off', b => {
    expect('reasoning_effort' in b).toBe(false)
    expect('chat_template_kwargs' in b).toBe(false)
  })

  // Compaction: send_chat_template_kwargs=false omits chat_template_kwargs from compaction too; compaction error surfaces in TurnMeta
  const fc = mk()
  const strictCfg: Config = { ...CFG, contextTokens: 1000, compactAtPct: 85, sendChatTemplateKwargs: false }
  fc.replies.push(
    {
      status: 200,
      ok: true,
      headers: {},
      text: JSON.stringify({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 't1' } }], usage: { prompt_tokens: 500, completion_tokens: 5, total_tokens: 505 } }),
    },
    {
      status: 200,
      ok: true,
      headers: {},
      text: JSON.stringify({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 't2' } }], usage: { prompt_tokens: 900, completion_tokens: 5, total_tokens: 905 } }),
    },
    status(400, {}, 'strict endpoint rejected compaction'),
    reply({ content: 't3 continued despite compaction fail' }),
  )
  const r1 = parse(await runAgent({ prompt: 'p1' }, strictCfg, fc.deps))
  await runAgent({ prompt: 'p2', mutualist_id: r1.mutualist_id }, strictCfg, fc.deps)
  const r3 = parse(await runAgent({ prompt: 'p3', mutualist_id: r1.mutualist_id }, strictCfg, fc.deps))
  expect(r3.status).toBe('done')
  expect('chat_template_kwargs' in body(fc, 2)).toBe(false) // compaction request
  expect(r3.compaction_error).toContain('400')
  expect(r3.compaction?.error).toContain('400')
})

test('AC7 (P2-3, P2-4, N13): reasoning persists across continuations, length continuation nudges cutoff, continue:true on done fails, and mutualist_id on every deny', async () => {
  const f = mk()
  f.replies.push(
    {
      status: 200,
      ok: true,
      headers: {},
      text: JSON.stringify({ choices: [{ index: 0, finish_reason: 'length', message: { role: 'assistant', content: 'Part 1 cutoff' } }] }),
    },
    reply({ content: 'Part 2 continued' }),
  )
  const r1 = parse(await runAgent({ prompt: 'write essay', reasoning: 'low' }, CFG, f.deps))
  expect(r1.status).toBe('incomplete')
  expect(saved(f, r1.mutualist_id).reasoning).toBe('low')
  expect(saved(f, r1.mutualist_id).last_incomplete_reason).toBe('length')

  // Continuation omits reasoning -> keeps 'low', and adds cutoff continuation instruction
  const r2 = parse(await runAgent({ prompt: '', mutualist_id: r1.mutualist_id, continue: true }, CFG, f.deps))
  expect(r2.status).toBe('done')
  expect(body(f, 1).reasoning_effort).toBe('low')
  expect(body(f, 1).messages.at(-1)!.content).toContain('cutoff')

  // continue: true on a done conversation returns validation deny WITH mutualist_id
  const dDone = await runAgent({ prompt: '', mutualist_id: r1.mutualist_id, continue: true }, CFG, f.deps)
  expect('deny' in dDone).toBe(true)
  const errDone = JSON.parse((dDone as { deny: string }).deny) as { kind: string; mutualist_id?: string }
  expect(errDone.kind).toBe('validation')
  expect(errDone.mutualist_id).toBe(r1.mutualist_id)

  // Every validation/config deny with valid mutualist_id carries mutualist_id (N13)
  const dVal = await runAgent({ prompt: 'p', mutualist_id: r1.mutualist_id, max_steps: 999 }, CFG, f.deps)
  expect(JSON.parse((dVal as { deny: string }).deny).mutualist_id).toBe(r1.mutualist_id)
  const dCfg = await runAgent({ prompt: 'p', mutualist_id: r1.mutualist_id }, { baseUrl: '', apiKey: '', model: '' }, f.deps)
  expect(JSON.parse((dCfg as { deny: string }).deny).mutualist_id).toBe(r1.mutualist_id)

  // Read > 30k output does NOT say "full output saved to ..."
  const fr = mk()
  const bigLines = Array.from({ length: 1000 }, (_, idx) => `L${idx}-${'A'.repeat(35)}`).join('\n')
  fr.files.set('/work/huge.txt', bigLines)
  fr.replies.push(toolReply([['read_file', { path: 'huge.txt' }]]), reply({ content: 'ok' }))
  await runAgent({ prompt: 'read huge' }, CFG, fr.deps)
  const readToolMsg = body(fr, 1).messages.find((m: Message) => m.role === 'tool')!
  expect(readToolMsg.content).not.toContain('full output saved to')
  expect(readToolMsg.content).toContain('1000 lines')
  expect(readToolMsg.content).toContain('/work/huge.txt')
})

test('AC8 (P2-6, P2-7, P3, N16, D14): 400 context overflow recovery, default 32768 / -1 disable, read_only prompt, cwd check, N16 steps, D14 periodic save', async () => {
  // 1. Default 32768 triggers Step 1 compaction when prompt_tokens >= 27852; -1 disables it
  const fDef = mk()
  fDef.replies.push(
    toolReply([['shell', { command: 'echo big' }]]),
    {
      status: 200,
      ok: true,
      headers: {},
      text: JSON.stringify({
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 't1' } }],
        usage: { prompt_tokens: 28000, completion_tokens: 5, total_tokens: 28005 },
      }),
    },
    reply({ content: 't2' }),
  )
  fDef.deps.exec = async () => ({ exitCode: 0, stdout: 'Z'.repeat(5000), stderr: '' })
  const rDef1 = parse(await runAgent({ prompt: 'step1' }, CFG, fDef.deps))
  const rDef2 = parse(await runAgent({ prompt: 'step2', mutualist_id: rDef1.mutualist_id }, CFG, fDef.deps))
  expect(rDef2.compacted).toBe(true)
  expect(rDef2.compaction?.step1_pruned_bytes).toBeGreaterThan(0)

  // -1 disables compaction
  const fNoCmp = mk()
  fNoCmp.replies.push(
    toolReply([['shell', { command: 'echo big' }]]),
    {
      status: 200,
      ok: true,
      headers: {},
      text: JSON.stringify({
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 't1' } }],
        usage: { prompt_tokens: 28000, completion_tokens: 5, total_tokens: 28005 },
      }),
    },
    reply({ content: 't2' }),
  )
  fNoCmp.deps.exec = async () => ({ exitCode: 0, stdout: 'Z'.repeat(5000), stderr: '' })
  const rNc1 = parse(await runAgent({ prompt: 'step1' }, { ...CFG, contextTokens: -1 }, fNoCmp.deps))
  const rNc2 = parse(await runAgent({ prompt: 'step2', mutualist_id: rNc1.mutualist_id }, { ...CFG, contextTokens: -1 }, fNoCmp.deps))
  expect(rNc2.compacted).toBeUndefined()

  // 2. HTTP 400 matching context-length overflow runs compaction and retries ONCE
  const f400 = mk()
  f400.replies.push(
    reply({ content: 'turn 1 ' + 'X'.repeat(300) }),
    status(400, {}, 'This model maximum context length is 4096 tokens'),
    reply({ content: '# Handoff\n## Objective\nRecover\n## Current state\nOK\n## Completed work\nT1\n## Files changed\nNone\n## Decisions & gotchas\nNone\n## Next actions\nReply' }),
    reply({ content: 'recovered from 400' }),
  )
  const ro1 = parse(await runAgent({ prompt: 'turn 1 ' + 'Y'.repeat(300) }, { ...CFG, contextTokens: -1 }, f400.deps))
  const ro2 = parse(await runAgent({ prompt: 'turn 2', mutualist_id: ro1.mutualist_id }, { ...CFG, contextTokens: -1 }, f400.deps))
  expect(ro2.status).toBe('done')
  expect(ro2.result).toBe('recovered from 400')
  expect(ro2.compacted).toBe(true)

  // 3. read_only system prompt omits fixed report footer and honors caller format
  const fRo = mk()
  fRo.replies.push(reply({ content: 'Warszawa' }))
  await runAgent({ prompt: 'Stolica Polski, jedno slowo', mode: 'read_only' }, CFG, fRo.deps)
  const roSys = body(fRo, 0).messages[0].content as string
  expect(roSys).not.toContain('Final report format')
  expect(roSys).toContain('precedence')
  expect(roSys.length).toBeLessThan(1200)

  // 4. cwd validation fails before first LLM request (both new conversation and saved continuation)
  const fCwd = mk()
  fCwd.deps.statFile = async p => {
    if (p === '/work/file.txt') return { kind: 'file', size: 1, mtimeMs: 0, isLink: false }
    if (p === '/work') return { kind: 'dir', size: 0, mtimeMs: 0, isLink: false }
    throw new Error('ENOENT')
  }
  fCwd.files.set('/data/conversations/valid-id-1.json', JSON.stringify({
    endpoint: 'default',
    model: CFG.model,
    cwd: '/work',
    write_root: '/work',
    mode: 'write',
    files_read: [],
    files_created: [],
    messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }],
  }))
  fCwd.replies.push(reply({ content: 'never' }))
  const dMissingNew = await runAgent({ prompt: 'hi', cwd: '/nonexistent' }, CFG, fCwd.deps)
  expect(JSON.parse((dMissingNew as { deny: string }).deny)).toMatchObject({ kind: 'validation' })
  const dMissingCwd = await runAgent({ prompt: 'hi', cwd: '/nonexistent', mutualist_id: 'valid-id-1' }, CFG, fCwd.deps)
  expect(JSON.parse((dMissingCwd as { deny: string }).deny)).toMatchObject({ kind: 'validation', mutualist_id: 'valid-id-1' })
  const dFileCwd = await runAgent({ prompt: 'hi', cwd: '/work/file.txt' }, CFG, fCwd.deps)
  expect(JSON.parse((dFileCwd as { deny: string }).deny)).toMatchObject({ kind: 'validation' })
  expect(fCwd.requests).toHaveLength(0)

  // 5. G15 (R6-9): 7-step no-file tool loop checkpoints only on n=0, n=5, and done (3 history writes), while file mutations save immediately
  const fD14 = mk()
  let histWrites = 0
  let txWrites = 0
  const origWrite = fD14.deps.writeFile
  fD14.deps.writeFile = async (p, t) => {
    if (p.endsWith('.transcript.json')) txWrites++
    else if (p.endsWith('.json')) histWrites++
    return origWrite(p, t)
  }
  for (let s = 0; s < 7; s++) fD14.replies.push(toolReply([['shell', { command: 'echo ' + s }]]))
  fD14.replies.push(reply({ content: 'all 7 done' }))
  const rD14 = parse(await runAgent({ prompt: '7 steps' }, CFG, fD14.deps))
  expect(rD14.steps).toBe(7)
  expect(histWrites).toBe(3) // n=0 (initial save), n=5 (checkpoint), final done
  expect(txWrites).toBe(3) // n=0 (step 1), n=5 (step 6), final done

  // When a step creates/modifies files, history.json IS saved immediately on that step (e.g. step n=1)
  const fDirty = mk()
  let dirtyHistWrites = 0
  const origWriteDirty = fDirty.deps.writeFile
  fDirty.deps.writeFile = async (p, t) => {
    if (p.endsWith('.json') && !p.endsWith('.transcript.json')) dirtyHistWrites++
    return origWriteDirty(p, t)
  }
  fDirty.replies.push(
    toolReply([['shell', { command: 'echo 0' }]]),
    toolReply([['write_file', { path: 'w.txt', content: 'hi' }]]),
    reply({ content: 'done' }),
  )
  await runAgent({ prompt: 'dirty step' }, CFG, fDirty.deps)
  expect(dirtyHistWrites).toBe(3) // n=0 initial save + n=1 dirty history save + final done
})

test('AC1 + AC3 + AC6 (F1, F3, F6, F7, F8, F9, F11/R5-3, R5-7, R5-13): comprehensive loop fixes', async () => {
  // 1. AC1: files_changed_scope, outside-write_root shell sets possible_outside_write + warning (without files_changed_complete: false), default cwd warning, unread_overwrite
  const f1 = mk(() => ({ exitCode: 0, stdout: 'ok', stderr: '' }))
  const mtimes = new Map<string, number>([['/work/unread.txt', 100], ['/work/read.txt', 100]])
  f1.files.set('/work/unread.txt', 'old1')
  f1.files.set('/work/read.txt', 'old2')
  f1.deps.statFile = async (p): Promise<FsStat> => {
    if (p === '/work') return { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: '/work' }
    const txt = f1.files.get(p)
    if (txt !== undefined) return { kind: 'file', size: txt.length, mtimeMs: mtimes.get(p) ?? 0, isLink: false, realPath: p }
    throw new Error('ENOENT')
  }
  f1.deps.listDir = async (): Promise<FsDirEntry[]> =>
    [...f1.files.keys()]
      .filter(p => p.startsWith('/work/'))
      .map(p => ({ name: p.slice('/work/'.length), kind: 'file' as const, size: f1.files.get(p)!.length, mtimeMs: mtimes.get(p) ?? 0, isLink: false }))
  f1.deps.exec = async cmd => {
    if (cmd.includes('echo mod')) {
      f1.files.set('/work/unread.txt', 'new1')
      mtimes.set('/work/unread.txt', 200)
      f1.files.set('/work/read.txt', 'new2')
      mtimes.set('/work/read.txt', 200)
    }
    return { exitCode: 0, stdout: 'ok', stderr: '' }
  }
  f1.replies.push(
    toolReply([['read_file', { path: 'read.txt' }], ['shell', { command: 'echo mod && echo x > ../escape.txt' }]]),
    reply({ content: 'done' }),
  )
  const r1 = parse(await runAgent({ prompt: 'modify' }, CFG, f1.deps))
  expect(r1.files_changed_scope).toBe('write_root')
  expect(r1.files_changed_complete).toBeUndefined()
  expect(r1.possible_outside_write).toBe(true)
  expect(r1.warnings?.some((w: string) => w.includes('Possible write outside write_root') && w.includes('echo x > ../escape.txt'))).toBe(true)
  expect(r1.warnings?.some((w: string) => w.includes('cwd was not specified'))).toBe(true)
  expect(r1.files_changed).toEqual([
    { path: '/work/unread.txt', change: 'modified', source: 'snapshot', unread_overwrite: true },
    { path: '/work/read.txt', change: 'modified', source: 'snapshot' },
  ])

  // 2. AC3: verify missing marker returns exit_code: null + error (NEVER 0) and records [verify] in transcript
  const f3 = mk()
  f3.deps.execHostTool = async (name) => {
    if (name === 'Bash') return { text: 'truncated output </persisted-output>', ok: true }
    return { text: 'ok', ok: true }
  }
  f3.replies.push(reply({ content: 'finished' }))
  const r3 = parse(await runAgent({ prompt: 'run verify', cwd: '/work', verify: 'seq 1 200000; exit 3' }, CFG, f3.deps))
  expect(r3.verify).toMatchObject({
    command: 'seq 1 200000; exit 3',
    exit_code: null,
  })
  expect(r3.verify.error).toContain('marker missing')
  const tx3 = JSON.parse(f3.files.get(`/data/conversations/${r3.mutualist_id}.transcript.json`)!) as { messages: Message[] }
  expect(tx3.messages.some(m => m.role === 'system' && m.content?.includes('[verify]') && m.content.includes('seq 1 200000; exit 3'))).toBe(true)

  // 3. F9 + R5-7: read_only prompt states direct text answers allowed; omits Grep when absent from hostTools
  const f9 = mk()
  f9.deps.execHostTool = async () => ({ text: 'ok', ok: true })
  f9.deps.hostTools = ['Read']
  f9.replies.push(reply({ content: '51' }))
  await runAgent({ prompt: 'What is 17 * 3?', mode: 'read_only' }, CFG, f9.deps)
  const sys9 = body(f9, 0).messages[0].content as string
  expect(sys9).toContain('Direct text answers are always allowed in read_only mode')
  expect(sys9).not.toContain('Grep')

  // 4. F11 (R5-3): Agent path discovers /models contextTokens once via deps.discoverContextTokens, avoiding premature compaction
  clearDiscoveredContextTokens()
  const f11 = mk()
  let discoveredCalls = 0
  f11.deps.discoverContextTokens = async ep => {
    discoveredCalls++
    setDiscoveredContextTokens(ep.baseUrl, ep.model, 262144)
    return 262144
  }
  f11.replies.push(
    toolReply([['shell', { command: 'echo step1' }]]),
    {
      status: 200,
      ok: true,
      headers: {},
      text: JSON.stringify({
        choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'shell', arguments: '{"command":"echo step2"}' } }] } }],
        usage: { prompt_tokens: 29_000, completion_tokens: 5, total_tokens: 29_005 },
      }),
    },
    reply({ content: 'no premature compact' }),
  )
  const r11 = parse(await runAgent({ prompt: 'big model task', cwd: '/work' }, CFG, f11.deps))
  expect(r11.compacted).toBeUndefined()
  expect(discoveredCalls).toBe(1) // NOT called again on step 3 (cached)

  // Single-turn long tool-chain Step 2 handoff preserves initial user task prompt verbatim
  const f11Single = mk()
  const compactCfg: Config = { ...CFG, contextTokens: 1000, compactAtPct: 85 }
  f11Single.replies.push(
    {
      status: 200,
      ok: true,
      headers: {},
      text: JSON.stringify({
        choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 's1', type: 'function', function: { name: 'shell', arguments: '{"command":"echo 1"}' } }] } }],
        usage: { prompt_tokens: 500, completion_tokens: 5, total_tokens: 505 },
      }),
    },
    {
      status: 200,
      ok: true,
      headers: {},
      text: JSON.stringify({
        choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 's2', type: 'function', function: { name: 'shell', arguments: '{"command":"echo 2"}' } }] } }],
        usage: { prompt_tokens: 900, completion_tokens: 5, total_tokens: 905 },
      }),
    },
    reply({ content: '# Handoff\n## Objective\nKeep going\n## Current state\nOK\n## Completed work\ns1\n## Files changed\nNone\n## Decisions & gotchas\nNone\n## Next actions\nFinish' }),
    reply({ content: 'done single turn' }),
  )
  const rSingle = parse(await runAgent({ prompt: 'VERBATIM INITIAL TASK', cwd: '/work' }, compactCfg, f11Single.deps))
  expect(rSingle.compacted).toBe(true)
  const postCompactMsgs = body(f11Single, 3).messages as Message[]
  expect(postCompactMsgs[1]).toEqual({ role: 'user', content: 'VERBATIM INITIAL TASK' })
  expect(postCompactMsgs[2]!.content).toContain('# Handoff')
  clearDiscoveredContextTokens()

  // 5. R5-13: refused-stat sentinel on cwd falls back to listDir with warning, or fails with clear message if listDir also fails
  const f13Ok = mk()
  f13Ok.deps.statFile = async () => ({ kind: 'other', size: 0, mtimeMs: 0, isLink: true })
  f13Ok.deps.listDir = async () => []
  f13Ok.replies.push(reply({ content: 'cwd allowed via listDir' }))
  const r13Ok = parse(await runAgent({ prompt: 'hi', cwd: '/other-worktree' }, CFG, f13Ok.deps))
  expect(r13Ok.status).toBe('done')
  expect(r13Ok.warnings?.some((w: string) => w.includes('stat was refused'))).toBe(true)

  const f13Fail = mk()
  f13Fail.deps.statFile = async () => ({ kind: 'other', size: 0, mtimeMs: 0, isLink: true })
  f13Fail.deps.listDir = async () => { throw new Error('EACCES') }
  const r13Fail = await runAgent({ prompt: 'hi', cwd: '/other-worktree' }, CFG, f13Fail.deps)
  expect('deny' in r13Fail).toBe(true)
  const err13 = JSON.parse((r13Fail as { deny: string }).deny) as { kind: string; message: string }
  expect(err13.kind).toBe('validation')
  expect(err13.message).toContain('cwd stat was refused by host permission rules')
  expect(err13.message).not.toContain('not a directory')
})

test('AC1 (G1): reworded read_only prompt, first-action ask_caller auto-answer, second ask_caller still needs_input, explicit color probe, and allow_questions=false', async () => {
  // (a) spurious first ask_caller auto-answered once and model answers directly
  const f1 = mk()
  f1.replies.push(
    toolReply([['ask_caller', { question: 'Return JSON: {"a": 1, "b": 2}?' }]]),
    reply({ content: '{"a": 1, "b": 2}' }),
  )
  const r1 = parse(await runAgent({ prompt: 'Return a JSON object with keys a=1, b=2.', mode: 'read_only', reasoning: 'off' }, CFG, f1.deps))
  expect(r1.status).toBe('done')
  expect(r1.result).toBe('{"a": 1, "b": 2}')
  const sys1 = body(f1, 0).messages[0].content as string
  expect(sys1).toContain('Mode: read_only — direct plain-text answers')
  expect(sys1).not.toContain('(read_only; do not modify files or run commands)')
  const autoToolMsg = body(f1, 1).messages.find((m: Message) => m.role === 'tool') as { content: string }
  expect(autoToolMsg.content).toBe('No more input is available. Answer the task directly with your best effort.')

  // (b) second ask_caller in same turn still returns needs_input
  const f2 = mk()
  f2.replies.push(
    toolReply([['ask_caller', { question: 'Unsure 1' }]]),
    toolReply([['ask_caller', { question: 'Seriously, need input' }]]),
  )
  const r2 = parse(await runAgent({ prompt: 'Do work', mode: 'read_only' }, CFG, f2.deps))
  expect(r2.status).toBe('needs_input')
  expect(r2.question).toBe('Seriously, need input')

  // (c) explicit ask_caller color probe -> needs_input immediately, then "blue" -> "BLUE"
  const f3 = mk()
  f3.replies.push(toolReply([['ask_caller', { question: 'Which color?' }]]), reply({ content: 'BLUE' }))
  const r3a = parse(await runAgent({
    prompt: 'Before you answer, use the ask_caller tool to ask the caller which color to use. After the caller answers, reply with that color in upper case and nothing else.',
    mode: 'read_only',
  }, CFG, f3.deps))
  expect(r3a.status).toBe('needs_input')
  expect(r3a.question).toBe('Which color?')
  const r3b = parse(await runAgent({ prompt: 'blue', mutualist_id: r3a.mutualist_id }, CFG, f3.deps))
  expect(r3b.status).toBe('done')
  expect(r3b.result).toBe('BLUE')

  // (d) allow_questions: false omits ask_caller from tools schema and refuses if called anyway
  const f4 = mk()
  f4.replies.push(toolReply([['ask_caller', { question: 'Forbidden?' }]]), reply({ content: 'answered directly' }))
  const r4 = parse(await runAgent({ prompt: 'Ask the caller if allowed', allow_questions: false }, CFG, f4.deps))
  expect(r4.status).toBe('done')
  expect(r4.result).toBe('answered directly')
  const toolNames = body(f4, 0).tools.map((t: { function: { name: string } }) => t.function.name)
  expect(toolNames).not.toContain('ask_caller')
  const errTool = body(f4, 1).messages.find((m: Message) => m.role === 'tool') as { content: string }
  expect(errTool.content).toContain('disabled')
})

test('AC2 (G2): suspect </think> split retries once with reasoning off, preserves persisted reasoning, and never cuts text silently', async () => {
  // Retry succeeds -> returns clean retry answer + warning, history keeps reasoning: 'low'
  const f = mk()
  f.replies.push(
    reply({ content: ' ends a reasoning block. The closing tag </think> ends a reasoning block.', reasoning_content: 'thought cut early' }),
    reply({ content: 'The closing tag </think> ends a reasoning block.' }),
  )
  const r = parse(await runAgent({ prompt: 'Reply with exact line', mode: 'read_only', reasoning: 'low' }, CFG, f.deps))
  expect(r.status).toBe('done')
  expect(r.result).toBe('The closing tag </think> ends a reasoning block.')
  expect(r.warnings?.some((w: string) => w.includes('literal </think>'))).toBe(true)
  expect(body(f, 1).chat_template_kwargs).toEqual({ enable_thinking: false })
  expect(saved(f, r.mutualist_id).reasoning).toBe('low')

  // Retry fails -> returns original response intact + warning (never cut silently)
  const g = mk()
  g.replies.push(
    reply({ content: 'first raw </think> answer', reasoning_content: 'r' }),
    status(500, {}, 'retry boom'),
  )
  const rg = parse(await runAgent({ prompt: 'Reply', mode: 'read_only', reasoning: 'low' }, CFG, g.deps))
  expect(rg.status).toBe('done')
  expect(rg.result).toBe('first raw </think> answer')
  expect(rg.warnings?.some((w: string) => w.includes('literal </think>'))).toBe(true)
})

test('AC3 + AC4 + AC6 + AC7 (G3, G4/R6-3, G6, G7, G10, G11, G13): 503 node_unavailable, default compaction warning, 400 lowering, R6-3 loop guard, write_root validation, verify wrapper, transcript truncation flag', async () => {
  clearDiscoveredContextTokens()

  // G3: single endpoint 503 node_unavailable -> deny kind=model_unavailable after 1 request with http_status & server_code
  const f3 = mk()
  f3.replies.push(
    status(503, {}, JSON.stringify({
      error: {
        code: 'node_unavailable',
        message: 'Node "mac-studio" serving "qwen4-35b-a3b" is unavailable; key=' + KEY,
      },
    })),
    reply({ content: 'never called' }),
  )
  const d3 = await runAgent({ prompt: 'hi' }, CFG, f3.deps)
  expect(f3.requests).toHaveLength(1)
  expect('deny' in d3).toBe(true)
  const err3 = JSON.parse((d3 as { deny: string }).deny) as { kind: string; http_status?: number; server_code?: string; message: string }
  expect(err3.kind).toBe('model_unavailable')
  expect(err3.http_status).toBe(503)
  expect(err3.server_code).toBe('node_unavailable')
  expect(err3.message).toContain('Node "mac-studio" serving "qwen4-35b-a3b" is unavailable')
  expect(err3.message).not.toContain(KEY)

  // G6 (R6-LIVE-2): write_root missing or file returns validation deny with 0 requests
  const f6 = mk()
  f6.files.set('/work/afile.txt', 'hi')
  f6.deps.statFile = async (p): Promise<FsStat> => {
    if (p === '/work') return { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: '/work' }
    if (p === '/work/afile.txt') return { kind: 'file', size: 2, mtimeMs: 0, isLink: false, realPath: p }
    throw new Error('ENOENT')
  }
  f6.replies.push(reply({ content: 'never' }))
  const d6Missing = JSON.parse(((await runAgent({ prompt: 'p', cwd: '/work', write_root: 'no-such-root' }, CFG, f6.deps)) as { deny: string }).deny)
  expect(d6Missing).toMatchObject({ kind: 'validation' })
  expect(d6Missing.message).toContain('write_root does not exist')
  const d6File = JSON.parse(((await runAgent({ prompt: 'p', cwd: '/work', write_root: 'afile.txt' }, CFG, f6.deps)) as { deny: string }).deny)
  expect(d6File).toMatchObject({ kind: 'validation' })
  expect(d6File.message).toContain('write_root is not a directory')
  expect(f6.requests).toHaveLength(0)

  // G4 default compaction warning + context_window metadata
  const fDefWarn = mk()
  fDefWarn.replies.push(
    {
      status: 200,
      ok: true,
      headers: {},
      text: JSON.stringify({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 't1' } }], usage: { prompt_tokens: 1000, completion_tokens: 5, total_tokens: 1005 } }),
    },
    {
      status: 200,
      ok: true,
      headers: {},
      text: JSON.stringify({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 't2' } }], usage: { prompt_tokens: 28000, completion_tokens: 5, total_tokens: 28005 } }),
    },
    reply({ content: '# Handoff\n## Objective\nG\n## Current state\nOK\n## Completed work\nT1-T2\n## Files changed\nNone\n## Decisions & gotchas\nNone\n## Next actions\nGo' }),
    reply({ content: 't3' }),
  )
  const rDw1 = parse(await runAgent({ prompt: 'one ' + 'A'.repeat(400) }, CFG, fDefWarn.deps))
  expect(rDw1.context_window).toEqual({ tokens: 32768, source: 'default' })
  await runAgent({ prompt: 'two', mutualist_id: rDw1.mutualist_id }, CFG, fDefWarn.deps)
  const rDw3 = parse(await runAgent({ prompt: 'three', mutualist_id: rDw1.mutualist_id }, CFG, fDefWarn.deps))
  expect(rDw3.compacted).toBe(true)
  expect(rDw3.warnings?.some((w: string) => w.includes('context_tokens'))).toBe(true)

  // G4 HTTP 400 limit lowering before compact+retry
  const fLower = mk()
  fLower.replies.push(
    reply({ content: 'first ' + 'A'.repeat(200) }),
    status(400, {}, 'prompt exceeds maximum context length is 4096 tokens'),
    reply({ content: '# Handoff\n## Objective\nG\n## Current state\nOK\n## Completed work\nT1\n## Files changed\nNone\n## Decisions & gotchas\nNone\n## Next actions\nGo' }),
    reply({ content: 'lowered ok' }),
  )
  const rl1 = parse(await runAgent({ prompt: 'one ' + 'B'.repeat(200) }, CFG, fLower.deps))
  const rl2 = parse(await runAgent({ prompt: 'two', mutualist_id: rl1.mutualist_id }, CFG, fLower.deps))
  expect(rl2.status).toBe('done')
  expect(rl2.result).toBe('lowered ok')
  expect(rl2.context_window).toEqual({ tokens: 4096, source: 'discovered' })
  expect(getDiscoveredContextTokens(CFG.baseUrl, CFG.model)).toBe(4096)
  clearDiscoveredContextTokens()

  // R6-3: oversized initial task prompt keeps prompt >= threshold after Step 2 -> Step 2 fires only ONCE in the turn, not on every step!
  const fR63 = mk()
  const tinyCfg: Config = { ...CFG, contextTokens: 1000, compactAtPct: 50 } // threshold = 500 tokens (~2000 bytes)
  const hugeInitial = 'TASK '.repeat(500) // ~2500 bytes -> >= 500 tokens even alone
  fR63.replies.push(
    {
      status: 200,
      ok: true,
      headers: {},
      text: JSON.stringify({ choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'a1', type: 'function', function: { name: 'shell', arguments: '{"command":"echo 1"}' } }] } }], usage: { prompt_tokens: 900, completion_tokens: 5, total_tokens: 905 } }),
    },
    {
      status: 200,
      ok: true,
      headers: {},
      text: JSON.stringify({ choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'a2', type: 'function', function: { name: 'shell', arguments: '{"command":"echo 2"}' } }] } }], usage: { prompt_tokens: 920, completion_tokens: 5, total_tokens: 925 } }),
    },
    // Step 2 handoff runs BEFORE step 1 (a2), producing compacted prompt still >= threshold:
    reply({ content: '# Handoff\n## Objective\nBig task' }),
    {
      status: 200,
      ok: true,
      headers: {},
      text: JSON.stringify({ choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'a3', type: 'function', function: { name: 'shell', arguments: '{"command":"echo 3"}' } }] } }], usage: { prompt_tokens: 950, completion_tokens: 5, total_tokens: 955 } }),
    },
    // On step 2 (a3), Step 2 handoff MUST NOT fire again!
    reply({ content: 'finished without compact loop' }),
  )
  const rr63 = parse(await runAgent({ prompt: hugeInitial, cwd: '/work' }, tinyCfg, fR63.deps))
  expect(rr63.status).toBe('done')
  expect(rr63.result).toBe('finished without compact loop')
  expect(rr63.requests).toBe(5) // 4 main calls + 1 Step 2 handoff (NOT 2 handoffs!)
  expect(rr63.warnings?.some((w: string) => w.includes('suppressing further Step 2 retries'))).toBe(true)

  // G10: cwd_explicit persists on continuation without cwd -> no false warning
  const fCwdExp = mk()
  fCwdExp.deps.statFile = async () => ({ kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: '/work' })
  fCwdExp.deps.listDir = async () => []
  fCwdExp.replies.push(reply({ content: 'step 1' }), toolReply([['shell', { command: 'echo ok' }]]), reply({ content: 'step 2' }))
  const rc1 = parse(await runAgent({ prompt: 'p1', cwd: '/work' }, CFG, fCwdExp.deps))
  const rc2 = parse(await runAgent({ prompt: 'p2', mutualist_id: rc1.mutualist_id }, CFG, fCwdExp.deps))
  expect(rc2.warnings).toBeUndefined()

  // G11: buildVerifyWrapperCommand + wrapper noise suppression when marker missing
  const wCmd = buildVerifyWrapperCommand('echo "hi" && if then broken', '/work/sub', '/work')
  expect(wCmd).toContain("bash -c 'echo \"hi\" && if then broken'")
  expect(wCmd).toContain("head -n 60")
  expect(wCmd).toContain("tail -n 60")
  expect(wCmd).toContain("__MUTUALIST_RC__=%d")
  const fVn = mk()
  fVn.deps.execHostTool = async () => ({ text: '_mf=$(mktemp 2>/dev/null) syntax error', ok: false })
  fVn.replies.push(reply({ content: 'done' }))
  const rVn = parse(await runAgent({ prompt: 'v', cwd: '/work', verify: 'if then' }, CFG, fVn.deps))
  expect(rVn.verify.exit_code).toBeNull()
  expect(rVn.verify.output).not.toContain('mktemp')

  // G13: truncated tool output sets model_saw_truncated + model_content_chars in .transcript.json
  const fTx = mk()
  fTx.deps.exec = async () => ({ exitCode: 0, stdout: 'Q'.repeat(35_000), stderr: '' })
  fTx.replies.push(toolReply([['shell', { command: 'cat big' }]]), reply({ content: 'done' }))
  const rTx = parse(await runAgent({ prompt: 'big tool' }, CFG, fTx.deps))
  const txObj = JSON.parse(fTx.files.get(`/data/conversations/${rTx.mutualist_id}.transcript.json`)!) as {
    messages: { role: string; content: string; model_saw_truncated?: boolean; model_content_chars?: number }[]
  }
  const tEntry = txObj.messages.find(m => m.role === 'tool')!
  expect(tEntry.content.length).toBeGreaterThan(35_000)
  expect(tEntry.model_saw_truncated).toBe(true)
  expect(tEntry.model_content_chars).toBeLessThanOrEqual(30_500)
})
