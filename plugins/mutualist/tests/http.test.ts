import { expect, test } from 'claude-code/testing'
import { backoffMs, requestCompletion } from '../core/http'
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

for (const code of [429, 503, 504, 529]) {
  test('http: ' + code + ' is retried with exponential backoff; 5 failures name the status', async () => {
    const f = fakeDeps()
    for (let n = 0; n < 5; n++) f.replies.push(status(code))
    const r = await requestCompletion(CFG, BODY, f.deps)
    expect(f.requests).toHaveLength(5)
    expect(f.sleeps).toEqual([1000, 2000, 4000, 8000])
    expect('error' in r && r.error).toContain('HTTP ' + code)
  })
}

test('http: success on the 5th attempt', async () => {
  const f = fakeDeps()
  for (let n = 0; n < 4; n++) f.replies.push(status(503))
  f.replies.push(OK)
  expect(await requestCompletion(CFG, BODY, f.deps)).toEqual({ message: { role: 'assistant', content: 'hello' } })
  expect(f.requests).toHaveLength(5)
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

test('http: a rejected fetch is an error with no retry', async () => {
  const f = fakeDeps()
  f.replies.push(new Error('timeout'), OK)
  const r = await requestCompletion(CFG, BODY, f.deps)
  expect(f.requests).toHaveLength(1)
  expect('error' in r && r.error).toContain('timeout')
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
    [new Error('refused for ' + KEY)],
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
