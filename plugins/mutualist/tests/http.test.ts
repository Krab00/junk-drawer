import { expect, test } from 'claude-code/testing'
import { backoffMs, extractThinkTags, requestCompletion } from '../core/http'
import type { ChatRequest, Config } from '../core/contract'
import { fakeDeps, reply, status } from './fake-deps'

const KEY = 'test-key-123'
const CFG: Config = { baseUrl: 'https://api.example.invalid/v1', apiKey: KEY, model: 'test-model' }
const BODY: ChatRequest = { model: 'test-model', messages: [{ role: 'user', content: 'hi' }], tools: [] }
const OK = reply({ content: 'hello' })

test('http: URL without a trailing slash, POST, JSON body, headers, timeout', async () => {
  const f = fakeDeps()
  f.replies.push(OK)
  const r = await requestCompletion(CFG, BODY, f.deps)
  expect(r).toEqual({ message: { role: 'assistant', content: 'hello' } })
  expect(f.requests).toHaveLength(1)
  const { url, init } = f.requests[0]!
  expect(url).toBe('https://api.example.invalid/v1/chat/completions')
  expect(init.method).toBe('POST')
  expect(init.headers).toEqual({ 'content-type': 'application/json', authorization: 'Bearer ' + KEY })
  expect(JSON.parse(init.body)).toEqual(BODY)
  expect(init.timeoutMs).toBe(600000)
})

test('http: trailing slashes of baseUrl are stripped', async () => {
  for (const baseUrl of ['https://api.example.invalid/v1/', 'https://api.example.invalid/v1//']) {
    const f = fakeDeps()
    f.replies.push(OK)
    await requestCompletion({ ...CFG, baseUrl }, BODY, f.deps)
    expect(f.requests[0]!.url).toBe('https://api.example.invalid/v1/chat/completions')
  }
})

test('http: no authorization header when apiKey is empty', async () => {
  const f = fakeDeps()
  f.replies.push(OK)
  await requestCompletion({ ...CFG, apiKey: '' }, BODY, f.deps)
  expect(f.requests[0]!.init.headers).toEqual({ 'content-type': 'application/json' })
})

test('http: tool_calls are kept, an empty tool_calls list and extra fields are dropped', async () => {
  const f = fakeDeps()
  const tc = [{ id: 'c1', type: 'function', function: { name: 'shell', arguments: '{}' } }]
  f.replies.push(reply({ content: null, tool_calls: tc as never }), reply({ content: 'x', tool_calls: [], extra: 1 } as never))
  expect(await requestCompletion(CFG, BODY, f.deps)).toEqual({ message: { role: 'assistant', content: null, tool_calls: tc } })
  expect(await requestCompletion(CFG, BODY, f.deps)).toEqual({ message: { role: 'assistant', content: 'x' } })
})

test('http: 429 with Retry-After 2 waits 2000 ms, then succeeds', async () => {
  const f = fakeDeps()
  f.replies.push(status(429, { 'retry-after': '2' }), OK)
  const r = await requestCompletion(CFG, BODY, f.deps)
  expect(f.sleeps).toEqual([2000])
  expect(f.requests).toHaveLength(2)
  expect('message' in r).toBe(true)
})

for (const code of [429, 503, 529]) {
  test('http: ' + code + ' is retried within 15s budget and stops with retryAfterS when exceeded; 5 failures within budget name the status', async () => {
    const f = fakeDeps()
    for (let n = 0; n < 5; n++) f.replies.push(status(code))
    const r = await requestCompletion(CFG, BODY, f.deps)
    expect(f.requests).toHaveLength(5)
    expect(f.sleeps).toEqual([1000, 2000, 4000, 8000])
    expect('error' in r && r.error).toContain('HTTP ' + code)

    const g = fakeDeps()
    g.replies.push(status(code, { 'retry-after': '10' }), status(code, { 'retry-after': '6' }), OK)
    const capped = await requestCompletion(CFG, BODY, g.deps)
    expect(g.requests).toHaveLength(2)
    expect(g.sleeps).toEqual([10000])
    expect('error' in capped && capped.retryAfterS).toBe(6)

    const h = fakeDeps()
    for (let n = 0; n < 5; n++) h.replies.push(status(code))
    const customCap = await requestCompletion(CFG, BODY, h.deps, [], { budget: { remainingMs: 3_000 } })
    expect(h.requests).toHaveLength(3)
    expect(h.sleeps).toEqual([1000, 2000])
    expect('error' in customCap && customCap.retryAfterS).toBe(4)
  })
}

test('AC6: HTTP 504 is NOT retried and fails immediately', async () => {
  const f = fakeDeps()
  f.replies.push(status(504, {}, 'gateway timeout'), OK)
  const r = await requestCompletion(CFG, BODY, f.deps)
  expect(f.requests).toHaveLength(1)
  expect(f.sleeps).toEqual([])
  expect('error' in r && r.error).toContain('HTTP 504')
})

test('http: success on the 5th attempt within 15s inline budget, and Retry-After 5 on 429/503/529 sleeps 5000ms inline', async () => {
  const f = fakeDeps()
  for (let n = 0; n < 4; n++) f.replies.push(status(503, { 'retry-after': '0.5' }))
  f.replies.push(OK)
  expect(await requestCompletion(CFG, BODY, f.deps)).toEqual({ message: { role: 'assistant', content: 'hello' } })
  expect(f.requests).toHaveLength(5)
  expect(f.sleeps).toEqual([500, 500, 500, 500])

  for (const [code, errText] of [
    [429, '{"error":{"code":"rate_limited"}}'],
    [503, '{"error":{"code":"overloaded"}}'],
    [529, '{"error":{"code":"overloaded_tps_floor"}}'],
  ] as const) {
    const g = fakeDeps()
    g.replies.push(status(code, { 'retry-after': '5' }, errText), OK)
    const r = await requestCompletion(CFG, BODY, g.deps)
    expect(g.requests).toHaveLength(2)
    expect(g.sleeps).toEqual([5000])
    expect(r).toEqual({ message: { role: 'assistant', content: 'hello' } })
  }
})

for (const code of [400, 401, 404, 500, 502]) {
  test('http: ' + code + ' is not retried', async () => {
    const f = fakeDeps()
    f.replies.push(status(code, {}, 'bad'), OK)
    const r = await requestCompletion(CFG, BODY, f.deps)
    expect(f.requests).toHaveLength(1)
    expect(f.sleeps).toEqual([])
    expect('error' in r && r.error).toContain('HTTP ' + code)
  })
}

test('http: backoffMs takes Retry-After seconds, clamps them, falls back on anything else', () => {
  expect(backoffMs(0, '2')).toBe(2000)
  expect(backoffMs(3, '0')).toBe(0)
  expect(backoffMs(0, '1.5')).toBe(1500)
  expect(backoffMs(0, '600')).toBe(600000)
  expect(backoffMs(0, '601')).toBe(600000)
  expect(backoffMs(0, '99999')).toBe(600000)
  expect(backoffMs(0, '-1')).toBe(1000)
  expect(backoffMs(1, 'abc')).toBe(2000)
  expect(backoffMs(2, 'Wed, 21 Oct 2026 07:28:00 GMT')).toBe(4000)
  expect(backoffMs(3, '')).toBe(8000)
  expect(backoffMs(3, '  ')).toBe(8000)
  expect(backoffMs(4, undefined)).toBe(16000)
})

test('AC6: a rejected fetch retries once and succeeds; two consecutive rejections fail', async () => {
  const f = fakeDeps()
  f.replies.push(new Error('transient timeout'), OK)
  const ok = await requestCompletion(CFG, BODY, f.deps)
  expect(f.requests).toHaveLength(2)
  expect(f.sleeps).toEqual([1000])
  expect('message' in ok).toBe(true)

  const g = fakeDeps()
  g.replies.push(new Error('timeout 1'), new Error('timeout 2'), OK)
  const err = await requestCompletion(CFG, BODY, g.deps)
  expect(g.requests).toHaveLength(2)
  expect('error' in err && err.error).toContain('timeout 2')
})

test('http: a 200 that is not JSON, or has no choices[0].message, is an error', async () => {
  for (const text of ['not json', '{}', '{"choices":[]}', '{"choices":[{"message":null}]}', 'null']) {
    const f = fakeDeps()
    f.replies.push({ status: 200, ok: true, headers: {}, text })
    const r = await requestCompletion(CFG, BODY, f.deps)
    expect('error' in r).toBe(true)
  }
})

test('http: no request when the signal is aborted before the first attempt', async () => {
  const f = fakeDeps()
  f.abort()
  f.replies.push(OK)
  const r = await requestCompletion(CFG, BODY, f.deps)
  expect(f.requests).toHaveLength(0)
  expect('error' in r && r.error).toContain('abort')
})

test('http: an abort during the backoff sleep stops the retries', async () => {
  const f = fakeDeps()
  f.deps.sleep = async () => f.abort()
  f.replies.push(status(503), OK)
  const r = await requestCompletion(CFG, BODY, f.deps)
  expect(f.requests).toHaveLength(1)
  expect('error' in r && r.error).toContain('abort')
})

test('http: no error text holds the api key', async () => {
  const echo = 'echo ' + KEY + ' ' + KEY
  const cases = [
    [status(401, {}, echo)],
    [status(503, {}, echo), status(503, {}, echo), status(503, {}, echo), status(503, {}, echo), status(503, {}, echo)],
    [new Error('refused for ' + KEY), new Error('refused for ' + KEY)],
    [{ status: 200, ok: true, headers: {}, text: echo }],
    [{ status: 200, ok: true, headers: {}, text: '{"error":"' + KEY + '"}' }],
  ]
  for (const replies of cases) {
    const f = fakeDeps()
    f.replies.push(...replies)
    const r = await requestCompletion(CFG, BODY, f.deps)
    expect('error' in r).toBe(true)
    expect(JSON.stringify(r)).not.toContain(KEY)
    expect(JSON.stringify(r)).toContain('[redacted]')
  }
})

test('http: a long body is cut to a short snippet in the error', async () => {
  const f = fakeDeps()
  f.replies.push(status(400, {}, 'y'.repeat(5000)))
  const r = await requestCompletion(CFG, BODY, f.deps)
  expect('error' in r && r.error.length).toBeLessThan(300)
})

test('AC19: every configured key is removed before the error text is cut', async () => {
  const f = fakeDeps()
  const other = 'test-key-other-endpoint'
  f.replies.push(status(400, {}, 'x'.repeat(180) + other + ' and ' + CFG.apiKey))
  const r = await requestCompletion(CFG, BODY, f.deps, [other])
  const e = (r as { error: string }).error
  for (let n = 4; n <= other.length; n++) expect(e).not.toContain(other.slice(0, n))
  expect(e).toContain('[redacted]')
})

test('AC4: fetchStream sends stream: true and assembles split SSE chunks, tool_calls deltas, reasoning_content, usage, finish_reason, and served_by', async () => {
  const f = fakeDeps()
  const streamChunks: string[][] = [[
    'data: {"choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"think "}}]}\n\n',
    'data: {"choices":[{"index":0,"delta":{"reasoning":"more","content":"Hel"}}]}\n',
    'data: {"choices":[{"index":0,"delta":{"content":"lo"}}]}\n',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"Re"}}]}}]}\n',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"ad","arguments":"{\\"file_"}}]}}]}\n',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"path\\":\\"a.ts\\"}"}}]},"finish_reason":"tool_calls"}]}\n',
    'data: {"usage":{"prompt_tokens":12,"completion_tokens":8,"total_tokens":20}}\n',
    'data: [DONE]\n',
  ]]
  // Split into arbitrary mid-line, mid-JSON character slices (7-char chunks)
  const whole = streamChunks[0]!.join('')
  const splitChunks: string[] = []
  for (let i = 0; i < whole.length; i += 7) splitChunks.push(whole.slice(i, i + 7))

  f.deps.fetchStream = (url, init) => {
    f.requests.push({ url, init })
    return {
      async *[Symbol.asyncIterator]() {
        for (const c of splitChunks) yield c
      },
      result: Promise.resolve({ status: 200, ok: true, headers: { 'x-served-by': 'node-7' }, text: '' }),
    }
  }
  const r = await requestCompletion(CFG, BODY, f.deps)
  expect(JSON.parse(f.requests[0]!.init.body).stream).toBe(true)
  expect('message' in r).toBe(true)
  if ('message' in r) {
    expect(r.message).toEqual({
      role: 'assistant',
      content: 'Hello',
      reasoning_content: 'think more',
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"a.ts"}' } }],
    })
    expect(r.finishReason).toBe('tool_calls')
    expect(r.usage).toEqual({ prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 })
    expect(r.servedBy).toBe('node-7')
    expect(typeof r.firstTokenMs).toBe('number')
  }
})

test('AC4: fetchStream handles single-chunk collapsed SSE, non-SSE JSON fallback, and non-2xx error bodies when result.text is empty', async () => {
  const f = fakeDeps()
  const single = [
    'data: {"choices":[{"index":0,"delta":{"content":"one piece"},"finish_reason":"stop"}]}',
    'data: [DONE]',
  ].join('\n')
  const replies: { chunks: string[]; res: { status: number; ok: boolean; headers: Record<string, string>; text: string } }[] = [
    { chunks: [single], res: { status: 200, ok: true, headers: { 'x-cluster-node': 'gpu-2' }, text: '' } },
    { chunks: [JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'plain json' }, finish_reason: 'stop' }] })], res: { status: 200, ok: true, headers: {}, text: '' } },
    { chunks: ['{"error":"unauthorized ', KEY, '"}'], res: { status: 401, ok: false, headers: {}, text: '' } },
  ]
  f.deps.fetchStream = (url, init) => {
    f.requests.push({ url, init })
    const next = replies.shift()!
    return {
      async *[Symbol.asyncIterator]() { for (const c of next.chunks) yield c },
      result: Promise.resolve(next.res),
    }
  }

  const r1 = await requestCompletion(CFG, BODY, f.deps)
  expect('message' in r1 && r1.message.content).toBe('one piece')
  expect('message' in r1 && r1.servedBy).toBe('gpu-2')

  const r2 = await requestCompletion(CFG, BODY, f.deps)
  expect('message' in r2 && r2.message.content).toBe('plain json')

  const r3 = await requestCompletion(CFG, BODY, f.deps)
  expect('error' in r3 && r3.error).toContain('HTTP 401')
  expect('error' in r3 && r3.error).toContain('[redacted]')
  expect('error' in r3 && r3.error).not.toContain(KEY)
})

test('AC6 / AC7: Retry-After <= 15s sleeps inline on stream; > 15s stops sleeping and returns retryAfterS', async () => {
  for (const s of ['5', '12', '15']) {
    const f = fakeDeps()
    let attempt = 0
    f.deps.fetchStream = (url, init) => {
      f.requests.push({ url, init })
      attempt++
      if (attempt === 1) {
        return {
          async *[Symbol.asyncIterator]() { yield '{"error":"slow down"}' },
          result: Promise.resolve({ status: 529, ok: false, headers: { 'retry-after': s }, text: '' }),
        }
      }
      return {
        async *[Symbol.asyncIterator]() { yield 'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\ndata: [DONE]\n' },
        result: Promise.resolve({ status: 200, ok: true, headers: {}, text: '' }),
      }
    }
    const r = await requestCompletion(CFG, BODY, f.deps)
    expect(f.sleeps).toEqual([Number(s) * 1000])
    expect(f.requests).toHaveLength(2)
    expect('message' in r && r.message.content).toBe('ok')
  }
  for (const s of ['16', '20', '45', '60']) {
    const f = fakeDeps()
    f.deps.fetchStream = (url, init) => {
      f.requests.push({ url, init })
      return {
        async *[Symbol.asyncIterator]() { yield '{"error":"slow down"}' },
        result: Promise.resolve({ status: 429, ok: false, headers: { 'retry-after': s }, text: '' }),
      }
    }
    const r = await requestCompletion(CFG, BODY, f.deps)
    expect(f.sleeps).toEqual([])
    expect(f.requests).toHaveLength(1)
    expect('error' in r && r.retryAfterS).toBe(Number(s))
  }
})

test('AC1 + AC2: stream_options.include_usage is sent with stream: true and cached/reasoning tokens are parsed', async () => {
  const f = fakeDeps()
  const sse = [
    'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"hi"},"finish_reason":"stop"}]}\n',
    'data: {"usage":{"prompt_tokens":100,"completion_tokens":30,"total_tokens":130,"prompt_tokens_details":{"cached_tokens":64},"completion_tokens_details":{"reasoning_tokens":18}}}\n',
    'data: [DONE]\n',
  ].join('')
  f.deps.fetchStream = (url, init) => {
    f.requests.push({ url, init })
    return {
      async *[Symbol.asyncIterator]() { yield sse },
      result: Promise.resolve({ status: 200, ok: true, headers: {}, text: '' }),
    }
  }
  const r = await requestCompletion(CFG, BODY, f.deps)
  expect(JSON.parse(f.requests[0]!.init.body!).stream_options).toEqual({ include_usage: true })
  expect('message' in r && r.usage).toEqual({
    prompt_tokens: 100,
    completion_tokens: 30,
    total_tokens: 130,
    cached_tokens: 64,
    reasoning_tokens: 18,
  })
})

test('AC2 (D8): stream closing without finish_reason and without [DONE] returns error (never done)', async () => {
  const f = fakeDeps()
  f.deps.fetchStream = (url, init) => {
    f.requests.push({ url, init })
    return {
      async *[Symbol.asyncIterator]() {
        yield 'data: {"choices":[{"index":0,"delta":{"content":"partial"}}]}\n'
      },
      result: Promise.resolve({ status: 200, ok: true, headers: {}, text: '' }),
    }
  }
  const r = await requestCompletion(CFG, BODY, f.deps)
  expect('error' in r).toBe(true)
  expect('message' in r).toBe(false)
  expect(f.requests).toHaveLength(1)
})

test('AC2 (D9): mid-stream throw after first byte does NOT retry; pre-first-byte throw retries once', async () => {
  // After first byte -> NO retry
  const f = fakeDeps()
  f.deps.fetchStream = (url, init) => {
    f.requests.push({ url, init })
    return {
      async *[Symbol.asyncIterator]() {
        yield 'data: {"choices":[{"index":0,"delta":{"content":"first"}}]}\n'
        throw new Error('socket cut mid-stream')
      },
      result: Promise.resolve({ status: 200, ok: true, headers: {}, text: '' }),
    }
  }
  const r1 = await requestCompletion(CFG, BODY, f.deps)
  expect(f.requests).toHaveLength(1)
  expect(f.sleeps).toEqual([])
  expect('error' in r1 && r1.error).toContain('socket cut mid-stream')

  // Before first byte -> retries once and succeeds
  const g = fakeDeps()
  let attempt = 0
  g.deps.fetchStream = (url, init) => {
    g.requests.push({ url, init })
    attempt++
    return {
      async *[Symbol.asyncIterator]() {
        if (attempt === 1) throw new Error('ECONNRESET before byte')
        yield 'data: {"choices":[{"index":0,"delta":{"content":"recovered"},"finish_reason":"stop"}]}\ndata: [DONE]\n'
      },
      result: Promise.resolve({ status: 200, ok: true, headers: {}, text: '' }),
    }
  }
  const r2 = await requestCompletion(CFG, BODY, g.deps)
  expect(g.requests).toHaveLength(2)
  expect(g.sleeps).toEqual([1000])
  expect('message' in r2 && r2.message.content).toBe('recovered')
})

test('AC5 (F5 / R6-1 / R6-5): strips leading <think>...</think>, handles finishReason on unclosed <think>, and prefilled_think_tag', async () => {
  expect(extractThinkTags('<think>step 1</think>\n\nWarsaw')).toEqual({ content: 'Warsaw', thinking: 'step 1' })
  expect(extractThinkTags('  <think>plan</think>\n42')).toEqual({ content: '42', thinking: 'plan' })
  // R6-5: unclosed leading <think> stays visible text on finish_reason: stop (or unknown); only length strips to thinking
  expect(extractThinkTags('<think>cut off before close', { finishReason: 'stop' })).toEqual({ content: '<think>cut off before close', thinking: '' })
  expect(extractThinkTags('<think>cut off before close')).toEqual({ content: '<think>cut off before close', thinking: '' })
  expect(extractThinkTags('<think>cut off before close', { finishReason: 'length' })).toEqual({ content: '', thinking: 'cut off before close' })
  // R6-1: prefilled_think_tag strips leading text up to first </think> only when opted in
  expect(extractThinkTags('Let me check...\n</think>\n\nWarsaw')).toEqual({ content: 'Let me check...\n</think>\n\nWarsaw', thinking: '' })
  expect(extractThinkTags('Let me check...\n</think>\n\nWarsaw', { prefilledThinkTag: true })).toEqual({ content: 'Warsaw', thinking: 'Let me check...' })
  expect(extractThinkTags('plain answer')).toEqual({ content: 'plain answer', thinking: '' })

  // Exact F5 cases: standalone </think> or mid-sentence <think> MUST remain 100% intact
  const f5Strings = [
    'The closing tag </think> ends a reasoning block.',
    'Use <think> to open a reasoning block in the template.',
    'Wrap text as <think>hidden</think> and then print VISIBLE.',
  ]
  for (const s of f5Strings) {
    expect(extractThinkTags(s)).toEqual({ content: s, thinking: '' })
  }

  // Non-streaming JSON completion
  const f = fakeDeps()
  f.replies.push(
    reply({ content: '<think>secret thought</think>\nFinal answer' }),
    reply({ content: '<think>kept when reasoning_content present</think>\nClean answer', reasoning_content: 'pre' }),
    reply({ content: '<think>only thinking</think>' }),
    reply({ content: f5Strings[0]! }),
    reply({ content: f5Strings[1]! }),
    reply({ content: f5Strings[2]! }),
  )
  const r1 = await requestCompletion(CFG, BODY, f.deps)
  expect('message' in r1 && r1.message).toEqual({
    role: 'assistant',
    content: 'Final answer',
    reasoning_content: 'secret thought',
  })
  const r2 = await requestCompletion(CFG, BODY, f.deps)
  expect('message' in r2 && r2.message).toEqual({
    role: 'assistant',
    content: '<think>kept when reasoning_content present</think>\nClean answer',
    reasoning_content: 'pre',
  })
  const r3 = await requestCompletion(CFG, BODY, f.deps)
  expect('message' in r3 && r3.message).toEqual({
    role: 'assistant',
    content: '',
    reasoning_content: 'only thinking',
  })
  for (const expected of f5Strings) {
    const rx = await requestCompletion(CFG, BODY, f.deps)
    expect('message' in rx && rx.message).toEqual({ role: 'assistant', content: expected })
  }

  // stripThinkTags: false disables extraction even for leading <think>
  const fNoStrip = fakeDeps()
  fNoStrip.replies.push(reply({ content: '<think>plan</think>\n42' }))
  const rNoStrip = await requestCompletion({ ...CFG, stripThinkTags: false }, BODY, fNoStrip.deps)
  expect('message' in rNoStrip && rNoStrip.message).toEqual({
    role: 'assistant',
    content: '<think>plan</think>\n42',
  })

  // Streaming SSE completion split across tag boundaries, separate reasoning_content, stripThinkTags=false, and F5 strings
  const runSse = async (chunks: string[], cfg = CFG) => {
    const g = fakeDeps()
    g.deps.fetchStream = () => ({
      async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) yield chunk
      },
      result: Promise.resolve({ status: 200, ok: true, headers: {}, text: '' }),
    })
    return requestCompletion(cfg, BODY, g.deps)
  }

  const rs = await runSse([[
    'data: {"choices":[{"index":0,"delta":{"content":"<thi"}}]}\n',
    'data: {"choices":[{"index":0,"delta":{"content":"nk>stream thought</th"}}]}\n',
    'data: {"choices":[{"index":0,"delta":{"content":"ink>Visible reply"},"finish_reason":"stop"}]}\n',
    'data: [DONE]\n',
  ].join('')])
  expect('message' in rs && rs.message).toEqual({
    role: 'assistant',
    content: 'Visible reply',
    reasoning_content: 'stream thought',
  })

  // SSE with BOTH non-empty delta.reasoning_content AND leading <think>kept</think>\nVisible -> stays verbatim
  const rsWithRc = await runSse([
    'data: {"choices":[{"index":0,"delta":{"reasoning_content":"streamed "}}]}\n',
    'data: {"choices":[{"index":0,"delta":{"reasoning_content":"reasoning","content":"<think>kept</think>\\nVisible"},"finish_reason":"stop"}]}\n',
    'data: [DONE]\n',
  ])
  expect('message' in rsWithRc && rsWithRc.message).toEqual({
    role: 'assistant',
    content: '<think>kept</think>\nVisible',
    reasoning_content: 'streamed reasoning',
  })

  // SSE with stripThinkTags: false -> leading <think>plan</think>\n42 stays verbatim
  const rsNoStrip = await runSse([
    'data: {"choices":[{"index":0,"delta":{"content":"<think>plan</think>\\n42"},"finish_reason":"stop"}]}\n',
    'data: [DONE]\n',
  ], { ...CFG, stripThinkTags: false })
  expect('message' in rsNoStrip && rsNoStrip.message).toEqual({
    role: 'assistant',
    content: '<think>plan</think>\n42',
  })

  // All 3 exact F5 strings over SSE fetchStream stay 100% verbatim
  for (const expected of f5Strings) {
    const half = Math.ceil(expected.length / 2)
    const rsF5 = await runSse([
      `data: {"choices":[{"index":0,"delta":{"content":${JSON.stringify(expected.slice(0, half))}}}]}\n`,
      `data: {"choices":[{"index":0,"delta":{"content":${JSON.stringify(expected.slice(half))}},"finish_reason":"stop"}]}\n`,
      'data: [DONE]\n',
    ])
    expect('message' in rsF5 && rsF5.message).toEqual({
      role: 'assistant',
      content: expected,
    })
  }

  // R6-1 + R6-5 over requestCompletion (JSON and SSE)
  const fr6 = fakeDeps()
  fr6.replies.push(
    {
      status: 200,
      ok: true,
      headers: {},
      text: JSON.stringify({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '<think>literal open think line' } }] }),
    },
    reply({ content: 'Let me check...\n</think>\n\nWarsaw' }),
    reply({ content: 'Let me check...\n</think>\n\nWarsaw' }),
  )
  const r6Stop = await requestCompletion(CFG, BODY, fr6.deps)
  expect('message' in r6Stop && r6Stop.message).toEqual({
    role: 'assistant',
    content: '<think>literal open think line',
  })
  const r6PreOff = await requestCompletion(CFG, BODY, fr6.deps)
  expect('message' in r6PreOff && r6PreOff.message).toEqual({
    role: 'assistant',
    content: 'Let me check...\n</think>\n\nWarsaw',
  })
  const r6PreOn = await requestCompletion({ ...CFG, prefilledThinkTag: true }, BODY, fr6.deps)
  expect('message' in r6PreOn && r6PreOn.message).toEqual({
    role: 'assistant',
    content: 'Warsaw',
    reasoning_content: 'Let me check...',
  })
  const r6PreSse = await runSse([
    'data: {"choices":[{"index":0,"delta":{"content":"Let me check...\\n</th"}}]}\n',
    'data: {"choices":[{"index":0,"delta":{"content":"ink>\\n\\nWarsaw"},"finish_reason":"stop"}]}\n',
    'data: [DONE]\n',
  ], { ...CFG, prefilledThinkTag: true })
  expect('message' in r6PreSse && r6PreSse.message).toEqual({
    role: 'assistant',
    content: 'Warsaw',
    reasoning_content: 'Let me check...',
  })
  const r6PreDisabledStrip = await runSse([
    'data: {"choices":[{"index":0,"delta":{"content":"Let me check...\\n</think>\\n\\nWarsaw"},"finish_reason":"stop"}]}\n',
    'data: [DONE]\n',
  ], { ...CFG, prefilledThinkTag: true, stripThinkTags: false })
  expect('message' in r6PreDisabledStrip && r6PreDisabledStrip.message).toEqual({
    role: 'assistant',
    content: 'Let me check...\n</think>\n\nWarsaw',
  })
})

test('AC3 (G3 / R6-LIVE-1): 503 with non-transient error.code fails immediately (1 request) with serverCode/serverMessage; transient overload codes still retry', async () => {
  const f = fakeDeps()
  const errBody = JSON.stringify({
    error: {
      code: 'node_unavailable',
      message: 'Node "mac-studio" serving "qwen4-35b-a3b" is unavailable; send X-Allow-Fallback: true to allow a fallback model; api=' + CFG.apiKey,
    },
  })
  f.replies.push(status(503, {}, errBody), reply({ content: 'must not retry' }))
  const res = await requestCompletion(CFG, BODY, f.deps)
  expect(f.requests).toHaveLength(1)
  expect(f.sleeps).toHaveLength(0)
  expect('error' in res).toBe(true)
  if ('error' in res) {
    expect(res.modelUnavailable).toBe(true)
    expect(res.retryable).toBe(false)
    expect(res.httpStatus).toBe(503)
    expect(res.serverCode).toBe('node_unavailable')
    expect(res.serverMessage).toContain('Node "mac-studio" serving "qwen4-35b-a3b" is unavailable')
    expect(res.serverMessage).not.toContain(CFG.apiKey)
    expect(res.error).not.toContain(CFG.apiKey)
  }

  for (const transientCode of ['overloaded', 'rate_limit', 'busy']) {
    const g = fakeDeps()
    g.replies.push(
      status(503, { 'retry-after': '1' }, JSON.stringify({ error: { code: transientCode, message: 'try again' } })),
      reply({ content: 'recovered ' + transientCode }),
    )
    const ok = await requestCompletion(CFG, BODY, g.deps)
    expect(g.requests).toHaveLength(2)
    expect('message' in ok && ok.message.content).toBe('recovered ' + transientCode)
  }
})

test('G2 + N15 (A1-1 / A1-2): whitespace-only reasoning_content still strips a leading <think> block (JSON and SSE); prefilled_think_tag never cuts a reasoning-off reply', async () => {
  // (e) JSON: reasoning_content "\n" counts as empty -> leading <think>x</think> goes to thinking
  const f = fakeDeps()
  f.replies.push(reply({ content: '<think>x</think>y', reasoning_content: '\n' }))
  const rj = await requestCompletion(CFG, BODY, f.deps)
  expect('message' in rj && rj.message).toEqual({ role: 'assistant', content: 'y', reasoning_content: 'x' })

  // (e) SSE: same rule on the streaming path
  const fs = fakeDeps()
  fs.deps.fetchStream = (url, init) => {
    fs.requests.push({ url, init })
    const chunks = [
      'data: {"choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"\\n"}}]}\n',
      'data: {"choices":[{"index":0,"delta":{"content":"<think>x</think>y"},"finish_reason":"stop"}]}\n',
      'data: [DONE]\n',
    ]
    return {
      async *[Symbol.asyncIterator]() { for (const c of chunks) yield c },
      result: Promise.resolve({ status: 200, ok: true, headers: {}, text: '' }),
    }
  }
  const rs = await requestCompletion(CFG, BODY, fs.deps)
  expect('message' in rs && rs.message).toEqual({ role: 'assistant', content: 'y', reasoning_content: 'x' })

  // N15: prefilled_think_tag with reasoning off (enable_thinking:false or reasoning_effort "none") leaves the reply unchanged
  const line = 'The closing tag </think> ends a reasoning block.'
  const fp = fakeDeps()
  fp.replies.push(reply({ content: line }), reply({ content: line }), reply({ content: 'a</think>b</think>c' }))
  const off1 = await requestCompletion({ ...CFG, prefilledThinkTag: true }, { ...BODY, chat_template_kwargs: { enable_thinking: false } }, fp.deps)
  expect('message' in off1 && off1.message).toEqual({ role: 'assistant', content: line })
  const off2 = await requestCompletion({ ...CFG, prefilledThinkTag: true }, { ...BODY, reasoning_effort: 'none' }, fp.deps)
  expect('message' in off2 && off2.message).toEqual({ role: 'assistant', content: line })
  // reasoning on: the cut is at the FIRST </think> and the cut text goes to thinking
  const on = await requestCompletion({ ...CFG, prefilledThinkTag: true }, { ...BODY, reasoning_effort: 'low', chat_template_kwargs: { enable_thinking: true } }, fp.deps)
  expect('message' in on && on.message).toEqual({ role: 'assistant', content: 'b</think>c', reasoning_content: 'a' })
})

test('F5 (r8 A3): a network error before the first byte carries network: true, whatever its text', async () => {
  const f = fakeDeps()
  f.replies.push(new Error('fetch failed'), new Error('fetch failed'))
  const r = await requestCompletion(CFG, BODY, f.deps)
  expect(r).toMatchObject({ network: true })
  expect('error' in r && r.error).toContain('fetch failed')
})

test('r10 C3: thinkStrip marks what extractThinkTags cut (JSON and SSE, three kinds), never in message, absent when nothing was cut', async () => {
  const json = (content: string, finish?: string, extra: Record<string, unknown> = {}) => ({
    status: 200, ok: true, headers: { 'content-type': 'application/json' },
    text: JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content, ...extra }, ...(finish ? { finish_reason: finish } : {}) }] }),
  })
  const sse = (content: string, finish = 'stop', rc?: string) => {
    const f = fakeDeps()
    f.deps.fetchStream = () => {
      const chunks = [
        ...(rc !== undefined ? ['data: ' + JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: rc } }] }) + '\n'] : []),
        'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: finish }] }) + '\n',
        'data: [DONE]\n',
      ]
      return {
        async *[Symbol.asyncIterator]() { for (const c of chunks) yield c },
        result: Promise.resolve({ status: 200, ok: true, headers: {}, text: '' }),
      }
    }
    return f
  }
  const cases: { raw: string; finish?: string; cfg?: Partial<Config>; kind: string; removed: string; content: string; blank: boolean }[] = [
    { raw: '  <think>hidden</think>\n\n VISIBLE', kind: 'leading_block', removed: '  <think>hidden</think>\n\n', content: ' VISIBLE', blank: false },
    { raw: '<think></think>x', kind: 'leading_block', removed: '<think></think>', content: 'x', blank: true },
    { raw: '<think>\n\n</think>\n\nhi', kind: 'leading_block', removed: '<think>\n\n</think>\n\n', content: 'hi', blank: true },
    { raw: '<think>cut off', finish: 'length', kind: 'unclosed', removed: '<think>cut off', content: '', blank: false },
    { raw: 'plan...\n</think>\nWarsaw', cfg: { prefilledThinkTag: true }, kind: 'prefilled', removed: 'plan...\n</think>\n', content: 'Warsaw', blank: false },
    { raw: ' \n</think>Warsaw', cfg: { prefilledThinkTag: true }, kind: 'prefilled', removed: ' \n</think>', content: 'Warsaw', blank: true },
  ]
  for (const c of cases) {
    const f = fakeDeps()
    f.replies.push(json(c.raw, c.finish))
    const rj = await requestCompletion({ ...CFG, ...c.cfg }, BODY, f.deps)
    expect('message' in rj && rj.thinkStrip).toEqual({ kind: c.kind, removed: c.removed, blank: c.blank })
    expect('message' in rj && rj.message.content).toBe(c.content)
    expect(JSON.stringify('message' in rj && rj.message)).not.toContain('thinkStrip')
    const rs = await requestCompletion({ ...CFG, ...c.cfg }, BODY, sse(c.raw, c.finish ?? 'stop').deps)
    expect('message' in rs && rs.thinkStrip).toEqual({ kind: c.kind, removed: c.removed, blank: c.blank })
    expect('message' in rs && rs.message.content).toBe(c.content)
  }
  // nothing cut: plain text, mid-text tags, unclosed on stop, endpoint reasoning_content, strip_think_tags false, prefilled with reasoning off
  const none: { raw: string; cfg?: Partial<Config>; rc?: string; body?: ChatRequest }[] = [
    { raw: 'plain answer' },
    { raw: 'Wrap text as <think>hidden</think> and then print VISIBLE.' },
    { raw: '<think>cut off before close' },
    { raw: '<think>a</think>b', rc: 'endpoint reasoning' },
    { raw: '<think>a</think>b', cfg: { stripThinkTags: false } },
    { raw: 'a</think>b', cfg: { prefilledThinkTag: true }, body: { ...BODY, chat_template_kwargs: { enable_thinking: false } } },
  ]
  for (const c of none) {
    const f = fakeDeps()
    f.replies.push(json(c.raw, 'stop', c.rc !== undefined ? { reasoning_content: c.rc } : {}))
    const rj = await requestCompletion({ ...CFG, ...c.cfg }, c.body ?? BODY, f.deps)
    expect('message' in rj && rj.thinkStrip).toBeUndefined()
    expect('message' in rj && rj.message.content).toBe(c.raw)
    const rs = await requestCompletion({ ...CFG, ...c.cfg }, c.body ?? BODY, sse(c.raw, 'stop', c.rc).deps)
    expect('message' in rs && rs.thinkStrip).toBeUndefined()
    expect('message' in rs && rs.message.content).toBe(c.raw)
  }
})

test('r10 review note: extractThinkTags finds the close tag on raw itself, so a character with a longer lower case does not shift the cut', async () => {
  expect(extractThinkTags('<think>İ</think>abc')).toEqual({ content: 'abc', thinking: 'İ' })
  expect(extractThinkTags('<think>İİ</THINK>\nabc')).toEqual({ content: 'abc', thinking: 'İİ' })
  expect(extractThinkTags('İ plan</think>abc', { prefilledThinkTag: true })).toEqual({ content: 'abc', thinking: 'İ plan' })
  // the marker reports the true cut on the JSON path
  const f = fakeDeps()
  f.replies.push(reply({ content: '<think>İ</think>abc' }))
  const r = await requestCompletion(CFG, BODY, f.deps)
  expect('message' in r && r.message).toEqual({ role: 'assistant', content: 'abc', reasoning_content: 'İ' })
  expect('message' in r && r.thinkStrip).toEqual({ kind: 'leading_block', removed: '<think>İ</think>', blank: false })
})
