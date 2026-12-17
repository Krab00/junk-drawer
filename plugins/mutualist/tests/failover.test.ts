// AC17-AC19: several endpoints, failover for a new conversation, pinning for a later turn, no key anywhere.
import { expect, test } from 'claude-code/testing'
import { runAgent } from '../core/loop'
import type { History, Settings } from '../core/contract'
import { fakeDeps, reply, status, toolReply } from './fake-deps'

const FILE = '/home/u/endpoints.json'
const S: Settings = { baseUrl: 'https://a.example.invalid/v1', apiKey: 'test-key-a', model: 'model-a', endpointsFile: FILE }
const ENDPOINTS = { endpoints: [
  { name: 'second', base_url: 'https://b.example.invalid/v1', model: 'model-b', api_key: 'test-key-b' },
  { name: 'third', base_url: 'https://c.example.invalid/v1', model: 'model-c' },
] }
const KEYS = ['test-key-a', 'test-key-b']

let seq = 0
function mk(...args: Parameters<typeof fakeDeps>) {
  const f = fakeDeps(...args)
  const tag = 'fo' + ++seq + 'x'
  let n = 0
  f.deps.newId = () => tag + ++n
  f.files.set(FILE, JSON.stringify(ENDPOINTS))
  return { ...f, tag }
}
const parse = (o: unknown) => JSON.parse((o as { result: string }).result)
const host = (url: string) => url.split('/')[2]
const hist = (f: ReturnType<typeof mk>, id: string): History => JSON.parse(f.files.get('/data/conversations/' + id + '.json')!)
const noKey = (f: ReturnType<typeof mk>, out: unknown) => {
  for (const k of KEYS) {
    expect(JSON.stringify(out)).not.toContain(k)
    for (const [p, t] of f.files) if (p.startsWith('/data/')) expect(t).not.toContain(k)
  }
}

test('AC17: the first endpoint that answers serves the conversation and is recorded by name', async () => {
  const f = mk()
  f.replies.push(status(500, {}, 'boom'), reply({ content: 'from b' }))
  const r = await runAgent({ prompt: 'p' }, S, f.deps)
  expect(parse(r)).toMatchObject({ status: 'done', mutualist_id: f.tag + 1, endpoint: 'second', result: 'from b', runner: 'builtin', model: 'model-b' })
  expect(f.requests.map(q => host(q.url))).toEqual(['a.example.invalid', 'b.example.invalid'])
  expect(f.requests.map(q => q.init.headers.authorization)).toEqual(['Bearer test-key-a', 'Bearer test-key-b'])
  expect(f.requests.map(q => JSON.parse(q.init.body).model)).toEqual(['model-a', 'model-b'])
  // the same messages go to each endpoint
  expect(JSON.parse(f.requests[1]!.init.body).messages).toEqual(JSON.parse(f.requests[0]!.init.body).messages)
  const h = hist(f, f.tag + 1)
  expect(h.endpoint).toBe('second')
  expect(h.model).toBe('model-b')
  expect(JSON.stringify(h)).not.toContain('example.invalid')
})

test('AC17: every failure kind moves on: exhausted retries, other status, network error, a 2xx that is not a completion', async () => {
  const f = mk()
  f.files.set(FILE, JSON.stringify({ endpoints: [
    ...ENDPOINTS.endpoints,
    { name: 'fourth', base_url: 'https://d.example.invalid/v1', model: 'model-d' },
    { name: 'fifth', base_url: 'https://e.example.invalid/v1', model: 'model-e' },
  ] }))
  f.replies.push(
    ...[1, 2, 3, 4, 5].map(() => status(429, { 'retry-after': '0.5' })), // default: 5 attempts within 15s budget
    status(401, {}, 'no'), // second
    new Error('connect refused'), new Error('connect refused'), // third: 1x retry on network throw
    status(200, {}, 'not json'), // fourth
    reply({ content: 'e answers' }), // fifth
  )
  const r = await runAgent({ prompt: 'p' }, S, f.deps)
  expect(parse(r).endpoint).toBe('fifth')
  expect(f.requests.length).toBe(10)
})

test('AC3: a model no endpoint lists replaces the model on every endpoint tried, in try order', async () => {
  const f = mk()
  f.replies.push(status(400), reply({ content: 'ok' }))
  await runAgent({ prompt: 'p', model: 'my-model' }, S, f.deps)
  expect(f.requests.map(q => JSON.parse(q.init.body).model)).toEqual(['my-model', 'my-model'])
  expect(f.requests.length).toBe(2)
  expect(hist(f, f.tag + 1).model).toBe('my-model')
})

test('AC17: all endpoints failed -> deny listing each with its failure, no history file, no key', async () => {
  const f = mk()
  f.replies.push(status(401, {}, 'bad key test-key-a'), status(404, {}, 'echo test-key-b'), new Error('timeout'), new Error('timeout'))
  const r = await runAgent({ prompt: 'p' }, S, f.deps)
  expect('deny' in r).toBe(true)
  const d = (r as { deny: string }).deny
  for (const w of ['default', '401', 'second', '404', 'third', 'timeout']) expect(d).toContain(w)
  expect(d).not.toContain(f.tag + 1)
  expect([...f.files.keys()].filter(p => p.startsWith('/data/'))).toEqual([])
  noKey(f, r)
})

test('AC17: an abort during failover stops it: no further endpoint, no file', async () => {
  const f = mk()
  f.deps.fetch = async (url, init) => { f.requests.push({ url, init }); f.abort(); throw new Error('aborted') }
  const r = await runAgent({ prompt: 'p' }, S, f.deps)
  expect(f.requests.length).toBe(1)
  expect('deny' in r).toBe(true)
  expect([...f.files.keys()].filter(p => p.startsWith('/data/'))).toEqual([])
})

test('AC18: a later turn uses only its recorded endpoint, resolved again by name', async () => {
  const f = mk()
  f.replies.push(status(500), reply({ content: 'one' }))
  const id = parse(await runAgent({ prompt: 'p' }, S, f.deps)).mutualist_id
  // the endpoint's url and key change in the file; the conversation follows the name
  f.files.set(FILE, JSON.stringify({ endpoints: [{ ...ENDPOINTS.endpoints[0], base_url: 'https://b2.example.invalid/v1' }, ENDPOINTS.endpoints[1]] }))
  f.replies.push(reply({ content: 'two' }))
  const r = await runAgent({ prompt: 'again', mutualist_id: id }, S, f.deps)
  expect(parse(r)).toMatchObject({ status: 'done', mutualist_id: id, endpoint: 'second', result: 'two', runner: 'builtin', model: 'model-b' })
  expect(host(f.requests[2]!.url)).toBe('b2.example.invalid')
  expect(f.requests[2]!.init.headers.authorization).toBe('Bearer test-key-b')
})

test('AC18: the recorded endpoint failing -> deny naming it and the next-conversation rule; no move; steps kept', async () => {
  const f = mk()
  f.replies.push(status(500), reply({ content: 'one' }))
  const id = parse(await runAgent({ prompt: 'p' }, S, f.deps)).mutualist_id
  const before = hist(f, id).messages.length
  f.replies.push(status(401, {}, 'denied'), reply({ content: 'must not be used' }))
  const r = await runAgent({ prompt: 'again', mutualist_id: id }, S, f.deps)
  const d = (r as { deny: string }).deny
  expect(d).toContain('endpoint second failed')
  expect(d).toContain('new conversation')
  expect(f.requests.length).toBe(3) // no request to another endpoint
  expect(hist(f, id).endpoint).toBe('second')
  expect(hist(f, id).messages.length).toBe(before)
  noKey(f, r)
})

test('AC18: a recorded endpoint the config no longer has -> deny naming it, no request', async () => {
  const f = mk()
  f.replies.push(status(500), reply({ content: 'one' }))
  const id = parse(await runAgent({ prompt: 'p' }, S, f.deps)).mutualist_id
  f.files.set(FILE, JSON.stringify({ endpoints: [ENDPOINTS.endpoints[1]] }))
  const r = await runAgent({ prompt: 'again', mutualist_id: id }, S, f.deps)
  expect((r as { deny: string }).deny).toContain('second')
  expect(f.requests.length).toBe(2)
})

test('AC19: no key of any endpoint in a result or a history, even when the model repeats one', async () => {
  const f = mk()
  f.replies.push(status(500), reply({ content: 'keys: test-key-a and test-key-b' }))
  const r = await runAgent({ prompt: 'p' }, S, f.deps)
  expect(parse(r).endpoint).toBe('second')
  noKey(f, r)
})

test('AC16: a broken endpoints file -> deny with no request', async () => {
  const f = mk()
  f.files.set(FILE, '{oops')
  const r = await runAgent({ prompt: 'p' }, S, f.deps)
  expect((r as { deny: string }).deny).toContain('not valid JSON')
  expect(f.requests.length).toBe(0)
})

test('AC19: another endpoint key at the cut of an error text leaves no part of it in the deny', async () => {
  const f = mk()
  f.replies.push(status(400, {}, 'x'.repeat(195) + 'test-key-b'), status(400, {}, 'y'.repeat(194) + 'test-key-a'), new Error('down'), new Error('down'))
  const r = await runAgent({ prompt: 'p' }, S, f.deps)
  const d = (r as { deny: string }).deny
  for (const k of KEYS) for (let n = 4; n <= k.length; n++) expect(d).not.toContain(k.slice(0, n))
})

test('AC7: an invalid mutualist_id with endpoints_file set is denied with zero fs calls', async () => {
  for (const settings of [S, { ...S, endpointsFile: '' }]) {
    const f = mk()
    let fsCalls = 0
    f.deps.readFile = async () => { fsCalls++; return '' }
    f.deps.writeFile = async () => { fsCalls++ }
    for (const id of ['../x', '', 'a/b', 'x'.repeat(65)]) {
      const r = await runAgent({ prompt: 'p', mutualist_id: id }, settings, f.deps)
      expect('deny' in r && r.deny).toContain('invalid mutualist_id')
    }
    expect(fsCalls).toBe(0)
    expect(f.requests.length).toBe(0)
  }
})

// No fragment of key (min characters and up) in text: every slice of the key, not only its prefixes.
const noFragment = (text: string, key: string, min = 5) => {
  for (let n = min; n <= key.length; n++) for (let i = 0; i + n <= key.length; i++) expect(text).not.toContain(key.slice(i, i + n))
}

test('AC19: a later turn on its recorded endpoint removes another endpoint key before the error text is cut', async () => {
  const f = mk()
  f.replies.push(status(500), reply({ content: 'one' }))
  const id = parse(await runAgent({ prompt: 'p' }, S, f.deps)).mutualist_id
  // the pinned endpoint (second, key test-key-b) echoes the /config key across the 200-character cut
  f.replies.push(status(400, {}, 'x'.repeat(195) + 'test-key-a'))
  const r = await runAgent({ prompt: 'again', mutualist_id: id }, S, f.deps)
  const d = (r as { deny: string }).deny
  expect(d).toContain('endpoint second failed')
  for (const k of KEYS) noFragment(d, k)
  for (const k of KEYS) noFragment(f.files.get('/data/conversations/' + id + '.json')!, k)
})

test('AC19 + AC11: a key across the 15000-character head or tail cut of a tool output leaves no part of it in the history', async () => {
  // the stored tool text is 'exit code: 0\nstdout:\n' (20 characters) + stdout + '\nstderr:\n'
  for (const key of KEYS) {
    const f = mk(() => ({
      exitCode: 0,
      stdout: 'x'.repeat(15000 - 20 - 5) + key + 'm'.repeat(1000) + key + 'y'.repeat(15000 - 11 - 5),
      stderr: '',
    }))
    f.replies.push(status(500), toolReply([['shell', { command: 'cat' }]]), reply({ content: 'ok' }))
    const r = await runAgent({ prompt: 'p' }, S, f.deps)
    const id = parse(r).mutualist_id
    const text = f.files.get('/data/conversations/' + id + '.json')!
    const tool = (JSON.parse(text) as History).messages.find(m => m.role === 'tool')!
    expect(tool.content).toContain('truncated') // still cut, with its marker
    expect(tool.content.slice(0, 15000)).toContain('x'.repeat(14900))
    expect(tool.content.slice(-15000)).toContain('y'.repeat(14900))
    for (const k of KEYS) { noFragment(text, k); noFragment(JSON.stringify(r), k) }
  }
})

test('AC19: a key that contains another key is removed whole from a deny, a result and the history', async () => {
  const long = ['sk', 'or', 'v1', '0123456789abcdef'.repeat(2)].join('-') // built here, so the file holds no token-shaped text
  const f = mk(() => ({ exitCode: 0, stdout: 'token=' + long, stderr: '' }))
  f.files.set(FILE, JSON.stringify({ endpoints: [{ name: 'or', base_url: 'https://openrouter.ai/api/v1', model: 'm', api_key: long }] }))
  const s: Settings = { ...S, apiKey: 'sk' } // a dummy key for a localhost gateway, inside the longer one
  f.replies.push(status(500), toolReply([['shell', { command: 'env' }]]), reply({ content: 'it is ' + long }))
  const r = await runAgent({ prompt: 'p' }, s, f.deps)
  const id = parse(r).mutualist_id
  const text = f.files.get('/data/conversations/' + id + '.json')!
  for (const t of [JSON.stringify(r), text]) noFragment(t, long.slice(2))
  // a deny: the recorded endpoint echoes its key
  f.replies.push(status(401, {}, 'invalid key ' + long))
  const d = await runAgent({ prompt: 'again', mutualist_id: id }, s, f.deps)
  expect('deny' in d).toBe(true)
  noFragment(JSON.stringify(d), long.slice(2))
})

// Every form a key can take in stored or returned text: raw, JSON-escaped once, twice, three times.
const forms = (k: string) => { const f = [k]; for (let i = 0; i < 3; i++) f.push(JSON.stringify(f[i]).slice(1, -1)); return f }
// No form of key in text, and no string of the parsed JSON (JSON texts inside strings too) holding the key.
function noForm(text: string, key: string) {
  for (const f of forms(key)) expect(text).not.toContain(f)
  const walk = (v: unknown): void => {
    if (typeof v === 'string') {
      expect(v).not.toContain(key)
      if (/^\s*[[{]/.test(v)) { try { walk(JSON.parse(v)) } catch { /* not JSON */ } }
    } else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { expect(k).not.toContain(key); walk(x) }
  }
  try { walk(JSON.parse(text)) } catch { walk(text) }
}

const OA = 'AAAAqqqqWWWW1111', OB = 'WWWW1111ZZZZpppp'
function overlapWorld() {
  const f = mk(() => ({ exitCode: 0, stdout: 'env AAAAqqqqWWWW1111ZZZZpppp', stderr: '' }))
  f.files.set(FILE, JSON.stringify({ endpoints: [{ name: 'or', base_url: 'https://openrouter.ai/api/v1', model: 'm', api_key: OB }] }))
  return f
}
const OS: Settings = { ...S, apiKey: OA }
const overlapClean = (t: string) => { for (const frag of ['AAAAqqqq', 'qqqqWWWW', 'WWWW1111', '1111ZZZZ', 'ZZZZpppp']) expect(t).not.toContain(frag) }

test('AC19: overlapping keys leave nothing in a done result, the history, a pinned deny and the all-failed deny', async () => {
  const f = overlapWorld()
  f.replies.push(toolReply([['shell', { command: 'env' }]]), reply({ content: 'AAAAqqqqWWWW1111ZZZZpppp' }))
  const r = await runAgent({ prompt: 'p' }, OS, f.deps)
  const id = parse(r).mutualist_id
  overlapClean(JSON.stringify(r))
  overlapClean(f.files.get('/data/conversations/' + id + '.json')!)
  f.replies.push(status(401, {}, 'bad AAAAqqqqWWWW1111ZZZZpppp'))
  overlapClean(JSON.stringify(await runAgent({ prompt: 'again', mutualist_id: id }, OS, f.deps)))
  const g = overlapWorld()
  g.replies.push(status(401, {}, 'a AAAAqqqqWWWW1111ZZZZpppp'), status(403, {}, 'b WWWW1111ZZZZpppp AAAAqqqqWWWW1111ZZZZpppp'))
  const d = await runAgent({ prompt: 'p' }, OS, g.deps)
  expect((d as { deny: string }).deny).toContain('every endpoint failed')
  overlapClean(JSON.stringify(d))
})

const EK = 'q"u\\o\te\u0001-secret-7788' // a quote, a backslash, a tab and a control character
const ES: Settings = { ...S, apiKey: EK }
const writeKey = () => toolReply([['write_file', { path: 'a.txt', content: 'k=' + EK + ' ' + JSON.stringify({ inner: EK }) }]])

test('AC19: a key with JSON-escapable characters is in no done result, needs_input question or history', async () => {
  const f = mk()
  f.replies.push(writeKey(), reply({ content: 'it is ' + EK }))
  const r = await runAgent({ prompt: 'p' }, ES, f.deps)
  expect(parse(r).status).toBe('done')
  noForm((r as { result: string }).result, EK)
  const id = parse(r).mutualist_id
  noForm(f.files.get('/data/conversations/' + id + '.json')!, EK)
  f.replies.push(toolReply([['ask_caller', { question: 'is it ' + EK + '?' }]]))
  const q = await runAgent({ prompt: 'more', mutualist_id: id }, ES, f.deps)
  expect(parse(q).status).toBe('needs_input')
  noForm((q as { result: string }).result, EK)
  noForm(f.files.get('/data/conversations/' + id + '.json')!, EK)
})

test('AC19: a key with JSON-escapable characters is in no incomplete result, history or deny', async () => {
  const f = mk()
  for (let i = 0; i < 50; i++) f.replies.push(writeKey())
  const r = await runAgent({ prompt: 'p' }, ES, f.deps)
  expect(parse(r).status).toBe('incomplete')
  noForm((r as { result: string }).result, EK)
  const id = parse(r).mutualist_id
  noForm(f.files.get('/data/conversations/' + id + '.json')!, EK)
  // the endpoint echoes the key inside a JSON error body (escaped form)
  f.replies.push(status(401, {}, JSON.stringify({ error: { message: 'bad key ' + EK } })))
  const d = await runAgent({ prompt: 'again', mutualist_id: id }, ES, f.deps)
  expect('deny' in d).toBe(true)
  noForm((d as { deny: string }).deny, EK)
})

// A key spelled with unicode escapes only, as a model may write it inside JSON.
const spell = (k: string) => [...k].map(c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')).join('')
const histOf = (f: ReturnType<typeof mk>, r: unknown): History => JSON.parse(f.files.get('/data/conversations/' + parse(r).mutualist_id + '.json')!)
const argsOf = (h: History) => JSON.parse(h.messages.flatMap(m => (m.role === 'assistant' ? m.tool_calls ?? [] : []))[0]!.function.arguments)

test('AC19: a whitespace-padded key is trimmed: the header and the redaction use the bare key', async () => {
  const bare = 'ws-key-0123456789'
  for (const [where, key] of [['config', bare + ' '], ['config', bare + '\n'], ['config', ' ' + bare], ['file', bare + ' '], ['file', '\n' + bare]] as const) {
    const f = mk(() => ({ exitCode: 0, stdout: 'KEY=' + bare, stderr: '' }))
    f.files.set(FILE, JSON.stringify({ endpoints: [{ name: 'f', base_url: 'https://f.example.invalid/v1', model: 'mf', api_key: where === 'file' ? key : 'other-key-zzzzzzzz' }] }))
    const s: Settings = { ...S, apiKey: where === 'config' ? key : 'cfg-key-yyyyyyyy' }
    if (where === 'file') f.replies.push(status(500))
    f.replies.push(toolReply([['shell', { command: 'cat .env' }]]), reply({ content: 'the key is ' + bare }))
    const r = await runAgent({ prompt: 'p' }, s, f.deps)
    expect(f.requests.at(-1)!.init.headers.authorization).toBe('Bearer ' + bare)
    expect(JSON.stringify(r)).not.toContain(bare)
    expect(JSON.stringify(histOf(f, r))).not.toContain(bare)
    f.replies.push(status(401, {}, 'bad ' + bare))
    const d = await runAgent({ prompt: 'again', mutualist_id: parse(r).mutualist_id }, s, f.deps)
    expect((d as { deny: string }).deny).toContain('[redacted]')
    expect((d as { deny: string }).deny).not.toContain(bare)
  }
})

test('AC4: an api_key of only whitespace sends no Authorization header', async () => {
  const f = mk()
  f.replies.push(reply({ content: 'ok' }))
  await runAgent({ prompt: 'p' }, { ...S, apiKey: ' \n', endpointsFile: undefined }, f.deps)
  expect(f.requests[0]!.init.headers.authorization).toBeUndefined()
})

test('AC19: a key escaped three times in plain (non-JSON) tool output is not stored', async () => {
  const thrice = forms(EK)[3]!
  const f = mk(() => ({ exitCode: 0, stdout: 'log: ' + thrice + ' end', stderr: '' }))
  f.replies.push(toolReply([['shell', { command: 'x' }]]), reply({ content: 'ok' }))
  const r = await runAgent({ prompt: 'p' }, ES, f.deps)
  const tool = histOf(f, r).messages.find(m => m.role === 'tool')!
  expect(tool.content).toContain('log: [redacted] end')
})

test('AC19: a unicode-spelled key inside a JSON array is removed from tool_call arguments and from a done result', async () => {
  const f = mk()
  f.replies.push(
    toolReply([['write_file', '{"path":"a.txt","content":"c","extra":["' + spell('test-key-a') + '"]}']]),
    reply({ content: '["' + spell('test-key-a') + '"]' }),
  )
  const r = await runAgent({ prompt: 'p' }, S, f.deps)
  expect(argsOf(histOf(f, r)).extra).toEqual(['[redacted]'])
  expect(JSON.parse(parse(r).result)).toEqual(['[redacted]'])
})

test('AC19: a unicode-spelled key in a JSON error body after leading whitespace is removed from the deny', async () => {
  const f = mk()
  f.replies.push(status(401, {}, '\n {"error":"' + spell('test-key-a') + '"}'), status(401, {}, 'no'), new Error('down'), new Error('down'))
  const d = (await runAgent({ prompt: 'p' }, S, f.deps) as { deny: string }).deny
  expect(JSON.parse(d).message).toContain('{"error":"[redacted]"}')
  expect(d).not.toContain(spell('test-key-a'))
})

test('AC19: a unicode-spelled key in a JSON string nested in tool_call arguments is removed from the history', async () => {
  const f = mk()
  const content = JSON.stringify('{"inner":"' + spell('test-key-a') + '"}') // a JSON text as a JSON string value
  f.replies.push(toolReply([['write_file', '{"path":"a.txt","content":' + content + '}']]), reply({ content: 'ok' }))
  const r = await runAgent({ prompt: 'p' }, S, f.deps)
  expect(JSON.parse(argsOf(histOf(f, r)).content)).toEqual({ inner: '[redacted]' })
})

test('AC19: a padded /config key is trimmed even when /config is not an endpoint (no base_url)', async () => {
  const f = mk()
  f.replies.push(reply({ content: 'cfg is ws-cfg-key-0123456' }))
  const r = await runAgent({ prompt: 'p' }, { ...S, baseUrl: '', apiKey: 'ws-cfg-key-0123456 ' }, f.deps)
  expect(parse(r).endpoint).toBe('second')
  expect(JSON.stringify(r)).not.toContain('ws-cfg-key-0123456')
})

test('AC3: opencode and pi participate in ordered failover, pinning, and runner_session_id continuation', async () => {
  const f = mk()
  f.files.set(FILE, JSON.stringify({
    endpoints: [
      { name: 'oc', runner: 'opencode', model: 'oc-model' },
      { name: 'pi', runner: 'pi', model: 'pi-model' },
      { name: 'oa', runner: 'builtin', base_url: 'https://oa.example.invalid/v1', model: 'oa-model', api_key: 'test-key-b' },
    ],
  }))
  const argvs: string[][] = []
  let ocCalls = 0
  f.deps.execArgv = async argv => {
    argvs.push(argv)
    if (argv[0] === 'opencode') {
      ocCalls++
      if (ocCalls === 1) return { exitCode: -1, stdout: '', stderr: 'spawn opencode ENOENT', spawnError: true }
      return { exitCode: 0, stdout: JSON.stringify({ type: 'text', sessionID: 'oc_s2', part: { text: 'oc ok' } }), stderr: '' }
    }
    if (argv[0] === 'pi') {
      const hasSession = argv.includes('--session')
      const sid = hasSession ? 'pi_s1' : 'pi_s1'
      return {
        exitCode: 0,
        stdout: [
          JSON.stringify({ type: 'session', id: sid }),
          JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: hasSession ? 'pi resumed' : 'pi turn 1' }] } }),
        ].join('\n'),
        stderr: '',
      }
    }
    return { exitCode: 1, stdout: '', stderr: 'unexpected' }
  }

  // Turn 1: opencode fails -> fails over to pi -> pinned to pi with runner_session_id
  const r1 = parse(await runAgent({ prompt: 'hello', mode: 'read_only' }, { baseUrl: '', apiKey: '', model: '', endpointsFile: FILE }, f.deps))
  expect(r1.status).toBe('done')
  expect(r1.endpoint).toBe('pi')
  expect(r1.runner).toBe('pi')
  expect(r1.result).toBe('pi turn 1')
  const h1 = hist(f, r1.mutualist_id)
  expect(h1.runner).toBe('pi')
  expect(h1.runner_session_id).toBe('pi_s1')
  expect(argvs[1]).toContain('--tools')

  // Turn 2: pinned to pi, passes --session pi_s1
  const r2 = parse(await runAgent({ prompt: 'next', mutualist_id: r1.mutualist_id }, { baseUrl: '', apiKey: '', model: '', endpointsFile: FILE }, f.deps))
  expect(r2.result).toBe('pi resumed')
  expect(argvs[2]).toContain('--session')
  expect(argvs[2]).toContain('pi_s1')

  // Turn 3: if pinned pi fails, denies naming pi and does NOT move to oa
  f.deps.execArgv = async () => ({ exitCode: 2, stdout: '', stderr: 'pi crashed' })
  f.replies.push(reply({ content: 'must not reach oa' }))
  const r3 = await runAgent({ prompt: 'fail', mutualist_id: r1.mutualist_id }, { baseUrl: '', apiKey: '', model: '', endpointsFile: FILE }, f.deps)
  expect('deny' in r3 && r3.deny).toContain('endpoint pi failed')
  expect(f.requests).toHaveLength(0)
})

test('AC4 (D4): post-start runner failure (non-zero exit or timeout) NEVER fails over to next endpoint', async () => {
  const f = mk()
  f.files.set(FILE, JSON.stringify({
    endpoints: [
      { name: 'oc', runner: 'opencode', model: 'oc-model' },
      { name: 'oa', runner: 'builtin', base_url: 'https://oa.example.invalid/v1', model: 'oa-model', api_key: 'test-key-b' },
    ],
  }))
  const ran: string[] = []
  f.deps.execArgv = async argv => {
    ran.push(argv[0]!)
    return { exitCode: 1, stdout: '', stderr: 'partial edits then failed' }
  }
  f.replies.push(reply({ content: 'must never run on oa' }))
  const r = await runAgent({ prompt: 'edit repo' }, { baseUrl: '', apiKey: '', model: '', endpointsFile: FILE }, f.deps)
  expect(ran).toEqual(['opencode'])
  expect(f.requests).toHaveLength(0)
  expect('deny' in r).toBe(true)
  const err = JSON.parse((r as { deny: string }).deny) as { kind: string; endpoint?: string; message: string }
  expect(err.kind).toBe('runner')
  expect(err.endpoint).toBe('oc')
  expect(err.message).toContain('exited with code 1')
})

test('AC3 (G3 / R6-LIVE-1): [dead, healthy] fails over immediately after 1 request on 503 node_unavailable, pins healthy, and never pins an endpoint that never answered', async () => {
  const f = mk()
  const err503 = status(503, {}, JSON.stringify({
    error: {
      code: 'node_unavailable',
      message: 'Node "mac-studio" serving "qwen4-35b-a3b" is unavailable; send X-Allow-Fallback: true to allow a fallback model',
    },
  }))
  f.replies.push(err503, reply({ content: 'answered by second' }), reply({ content: 'continued on second' }))
  const r = parse(await runAgent({ prompt: 'p' }, S, f.deps))
  expect(r.status).toBe('done')
  expect(r.endpoint).toBe('second')
  expect(r.result).toBe('answered by second')
  expect(f.requests).toHaveLength(2) // 1 request on default + 1 on second (zero inline retry on node_unavailable)
  expect(f.sleeps).toEqual([])
  expect(hist(f, r.mutualist_id).endpoint).toBe('second')

  const rCont = parse(await runAgent({ prompt: 'again', mutualist_id: r.mutualist_id }, S, f.deps))
  expect(rCont.status).toBe('done')
  expect(rCont.endpoint).toBe('second')
  expect(rCont.result).toBe('continued on second')
  expect(host(f.requests[2]!.url)).toBe('b.example.invalid')

  // N8 (A2-1): [busy (503 Retry-After 20 above the inline budget), dead, dead] -> incomplete pinned to the busy endpoint,
  // with its retry_after_s and the saved id (0.5.0 gave a model_unavailable deny without id here)
  const g = mk()
  g.replies.push(
    status(503, { 'retry-after': '20' }, JSON.stringify({ error: { code: 'overloaded', message: 'busy' } })),
    err503,
    status(503, {}, JSON.stringify({ error: { code: 'upstream_unavailable', message: 'down too' } })),
  )
  const d = parse(await runAgent({ prompt: 'p' }, S, g.deps))
  expect(d.status).toBe('incomplete')
  expect(d.endpoint).toBe('default')
  expect(d.retry_after_s).toBe(20)
  expect(hist(g, d.mutualist_id).endpoint).toBe('default')

  // Retry-After 12 fits inside the 15s inline budget -> sleeps 12s, retries default, and fails over cleanly when default returns dead
  const gInline = mk()
  gInline.replies.push(
    status(503, { 'retry-after': '12' }, JSON.stringify({ error: { code: 'overloaded', message: 'busy' } })),
    err503,
    reply({ content: 'after inline sleep failover' }),
  )
  const dInline = parse(await runAgent({ prompt: 'p' }, S, gInline.deps))
  expect(gInline.sleeps).toEqual([12000])
  expect(dInline.status).toBe('done')
  expect(dInline.endpoint).toBe('second')
  expect(dInline.result).toBe('after inline sleep failover')

  // only dead endpoints -> still fails fast as model_unavailable, nothing saved
  const g2 = mk()
  g2.replies.push(err503, err503, status(503, {}, JSON.stringify({ error: { code: 'upstream_unavailable', message: 'down too' } })))
  const d2 = await runAgent({ prompt: 'p' }, S, g2.deps)
  expect('deny' in d2).toBe(true)
  const derr = JSON.parse((d2 as { deny: string }).deny) as { kind: string; http_status?: number; server_code?: string; message: string }
  expect(derr.kind).toBe('model_unavailable')
  expect(derr.http_status).toBe(503)
  expect(derr.server_code).toBe('upstream_unavailable')
  expect(g2.requests).toHaveLength(3)
  expect([...g2.files.keys()].filter(p => p.startsWith('/data/'))).toEqual([])
})

test('N8 (A2-1): every endpoint busy -> incomplete with the saved id and the smallest retry_after_s; mixed [dead, busy]; new transient 503 codes; no stray space in the detail', async () => {
  // [429 Retry-After: 30, 429 Retry-After: 30, 429 Retry-After: 20]
  const f = mk()
  f.replies.push(
    status(429, { 'retry-after': '30' }, JSON.stringify({ error: { code: 'rate_limited', message: 'slow down' } })),
    status(429, { 'retry-after': '30' }, JSON.stringify({ error: { code: 'rate_limited', message: 'slow down' } })),
    status(429, { 'retry-after': '20' }, JSON.stringify({ error: { code: 'rate_limited', message: 'slow down' } })),
  )
  const r = parse(await runAgent({ prompt: 'p' }, S, f.deps))
  expect(r.status).toBe('incomplete')
  expect(r.retry_after_s).toBe(20)
  expect(r.endpoint).toBe('third')
  expect(typeof r.mutualist_id).toBe('string')
  expect(r.result).toContain('[HTTP 429 (rate_limited): slow down]')
  expect(f.requests).toHaveLength(3)
  expect(f.sleeps).toEqual([])
  const h = hist(f, r.mutualist_id)
  expect(h.endpoint).toBe('third')
  expect(h.last_status).toBe('incomplete')
  // the continuation goes to the pinned busy endpoint
  f.replies.push(reply({ content: 'later' }))
  const c = parse(await runAgent({ prompt: 'again', mutualist_id: r.mutualist_id }, S, f.deps))
  expect(c.result).toBe('later')
  expect(host(f.requests[3]!.url)).toBe('c.example.invalid')

  // mixed [dead, busy, other failure] -> incomplete with the busy one's wait
  const m = mk()
  m.replies.push(
    status(503, {}, JSON.stringify({ error: { code: 'node_unavailable', message: 'gone' } })),
    status(529, { 'retry-after': '45' }, 'overloaded'),
    status(401, {}, 'no'),
  )
  const rm = parse(await runAgent({ prompt: 'p' }, S, m.deps))
  expect(rm.status).toBe('incomplete')
  expect(rm.retry_after_s).toBe(45)
  expect(rm.endpoint).toBe('second')
  expect(m.requests).toHaveLength(3)

  // service_unavailable and model_loading are transient: retried inline, not model_unavailable
  for (const code of ['service_unavailable', 'model_loading']) {
    const t = mk()
    t.files.set(FILE, JSON.stringify({ endpoints: [] }))
    t.replies.push(
      status(503, { 'retry-after': '60' }, JSON.stringify({ error: { code, message: 'warming up' } })),
    )
    const rt = parse(await runAgent({ prompt: 'p' }, { ...S, endpointsFile: undefined }, t.deps))
    expect(rt.status).toBe('incomplete')
    expect(rt.retry_after_s).toBe(60)
  }
})

test('A-1 + A-3 (r8 A2 round 2): a network error is never busy and never wins the pin; non-busy failures are named in one warning', async () => {
  // P5a: [503 overloaded exceeding the 15s inline budget, ECONNREFUSED, ECONNREFUSED]
  const ov = () => status(503, { 'retry-after': '10' }, JSON.stringify({ error: { code: 'overloaded', message: 'busy' } }))
  const f = mk()
  f.replies.push(ov(), ov(), new Error('connect ECONNREFUSED'), new Error('connect ECONNREFUSED'), new Error('connect ECONNREFUSED'), new Error('connect ECONNREFUSED'))
  const r = parse(await runAgent({ prompt: 'p' }, S, f.deps))
  expect(f.sleeps).toEqual([10000, 1000, 1000])
  expect(r.status).toBe('incomplete')
  expect(r.endpoint).toBe('default')
  expect(r.retry_after_s).toBe(10)
  expect(hist(f, r.mutualist_id).endpoint).toBe('default')
  expect(r.warnings).toHaveLength(1)
  expect(r.warnings[0]).toMatch(/^Other endpoints failed \(not busy\): second: network; third: network/)

  // 2 endpoints: llama-server "Loading model" 503 exhausting inline budget, then an offline node -> pinned to the loading one
  const g = mk()
  g.files.set(FILE, JSON.stringify({ endpoints: [ENDPOINTS.endpoints[0]] }))
  const loading = () => status(503, { 'retry-after': '10' }, JSON.stringify({ error: { code: 503, message: 'Loading model', type: 'unavailable_error' } }))
  g.replies.push(loading(), loading(), new Error('connect ECONNREFUSED'), new Error('connect ECONNREFUSED'))
  const rg = parse(await runAgent({ prompt: 'p' }, S, g.deps))
  expect(rg.status).toBe('incomplete')
  expect(rg.endpoint).toBe('default')
  expect(rg.warnings).toEqual(['Other endpoints failed (not busy): second: network'])

  // only network errors (wait above the budget too) -> a deny, nothing pinned or saved
  const n = mk()
  n.files.set(FILE, JSON.stringify({ endpoints: [] }))
  n.replies.push(new Error('connect ECONNREFUSED'), new Error('connect ECONNREFUSED'))
  const dn = await runAgent({ prompt: 'p' }, S, n.deps)
  expect('deny' in dn).toBe(true)
  expect(JSON.parse((dn as { deny: string }).deny).kind).toBe('network')
  expect([...n.files.keys()].filter(p => p.startsWith('/data/'))).toEqual([])

  // P5b: [401, 429 Retry-After 30, 403] -> incomplete on second; the 401 and the 403 are in the warning, redacted
  const h = mk()
  h.replies.push(status(401, {}, JSON.stringify({ error: { code: 'invalid_api_key', message: 'bad key test-key-a' } })), status(429, { 'retry-after': '30' }, '{}'), status(403, {}, 'forbidden'))
  const rh = parse(await runAgent({ prompt: 'p' }, S, h.deps))
  expect(rh.status).toBe('incomplete')
  expect(rh.endpoint).toBe('second')
  expect(rh.retry_after_s).toBe(30)
  expect(rh.warnings).toEqual(['Other endpoints failed (not busy): default: auth HTTP 401; third: auth HTTP 403'])
  noKey(h, rh)
})

test('F5 (r8 A3, review N-4): a pre-first-byte network error is kind network, retryable, whatever its text', async () => {
  for (const text of ['fetch failed', 'TimeoutError: The operation timed out', 'connect ECONNREFUSED 127.0.0.1:11434']) {
    // single endpoint: a busy wait first, then the network error whose retry no longer fits the budget
    const f = fakeDeps()
    f.replies.push(status(503, { 'retry-after': '14' }, JSON.stringify({ error: { code: 'overloaded', message: 'busy' } })), new Error(text), new Error(text))
    const d = await runAgent({ prompt: 'hello' }, { baseUrl: 'https://a.example.invalid/v1', apiKey: 'test-key-a', model: 'model-a' }, f.deps)
    expect('deny' in d).toBe(true)
    const e = JSON.parse((d as { deny: string }).deny)
    expect([text, e.kind, e.retryable]).toEqual([text, 'network', true])
    // the plain case: two network errors within the budget
    const g = fakeDeps()
    g.replies.push(new Error(text), new Error(text))
    const eg = JSON.parse((await runAgent({ prompt: 'hello' }, { baseUrl: 'https://a.example.invalid/v1', apiKey: 'test-key-a', model: 'model-a' }, g.deps) as { deny: string }).deny)
    expect([text, eg.kind, eg.retryable]).toEqual([text, 'network', true])
  }
})

test('AC2: endpoint input routes only to that source, skips failover, denies unknown names and continuation mismatches', async () => {
  // Valid endpoint: only c.example.invalid receives the request
  const f = mk()
  f.replies.push(reply({ content: 'from c' }))
  const ok = parse(await runAgent({ prompt: 'p', endpoint: 'third' }, S, f.deps))
  expect(ok.endpoint).toBe('third')
  expect(ok.result).toBe('from c')
  expect(f.requests.map(q => host(q.url))).toEqual(['c.example.invalid'])

  // Failure of named endpoint does NOT fail over
  const f2 = mk()
  f2.replies.push(status(500, {}, 'c down'), reply({ content: 'must not reach default' }))
  const failRes = await runAgent({ prompt: 'p', endpoint: 'third' }, S, f2.deps)
  expect('deny' in failRes).toBe(true)
  expect(JSON.parse((failRes as { deny: string }).deny)).toMatchObject({ kind: 'http', endpoint: 'third' })
  expect((failRes as { deny: string }).deny).toContain('third')
  expect(f2.requests.map(q => host(q.url))).toEqual(['c.example.invalid'])

  // Unknown endpoint denies with valid names in try order, zero requests, zero history files
  const f3 = mk()
  const unk = await runAgent({ prompt: 'p', endpoint: 'zzz' }, S, f3.deps)
  expect('deny' in unk).toBe(true)
  const unkErr = JSON.parse((unk as { deny: string }).deny)
  expect(unkErr.kind).toBe('validation')
  expect(unkErr.message).toBe('endpoint zzz is not configured; configured endpoints: default, second, third')
  expect(f3.requests).toHaveLength(0)
  expect([...f3.files.keys()].filter(p => p.startsWith('/data/'))).toEqual([])

  // Non-string endpoint is rejected by validation
  const nonStr = await runAgent({ prompt: 'p', endpoint: 42 as never }, S, f3.deps)
  expect('deny' in nonStr).toBe(true)
  expect(JSON.parse((nonStr as { deny: string }).deny)).toMatchObject({ kind: 'validation', message: 'endpoint must be a string' })

  // Continuation pinned to second
  const f4 = mk()
  f4.replies.push(status(500), reply({ content: 'turn 1' }))
  const id = parse(await runAgent({ prompt: 'p' }, S, f4.deps)).mutualist_id
  const reqsBefore = f4.requests.length

  for (const badEp of ['third', 'zzz']) {
    const mis = await runAgent({ prompt: 'again', mutualist_id: id, endpoint: badEp }, S, f4.deps)
    expect('deny' in mis).toBe(true)
    const err = JSON.parse((mis as { deny: string }).deny)
    expect(err.kind).toBe('validation')
    expect(err.endpoint).toBe('second')
    expect(err.mutualist_id).toBe(id)
    expect(err.message).toBe(`endpoint ${badEp} does not match endpoint second of mutualist_id ${id}; omit endpoint, or start a new conversation`)
    expect(f4.requests.length).toBe(reqsBefore)
  }

  // Continuation matching pinned endpoint succeeds
  f4.replies.push(reply({ content: 'turn 2' }))
  const matched = parse(await runAgent({ prompt: 'again', mutualist_id: id, endpoint: 'second' }, S, f4.deps))
  expect(matched.endpoint).toBe('second')
  expect(matched.result).toBe('turn 2')
  expect(f4.requests.length).toBe(reqsBefore + 1)

  // Mismatch check runs before pinned endpoint lookup (even if pinned endpoint was removed from config)
  f4.files.set(FILE, JSON.stringify({ endpoints: [ENDPOINTS.endpoints[1]] }))
  const misMissing = await runAgent({ prompt: 'again', mutualist_id: id, endpoint: 'third' }, S, f4.deps)
  expect('deny' in misMissing && JSON.parse((misMissing as { deny: string }).deny).message).toContain('does not match endpoint second')

  // Whole-call timeout before first request names tryList[0] (endpoint: 'third' -> third / model-c)
  const f5 = mk()
  let nowCalls = 0
  f5.deps.now = () => (nowCalls++ === 0 ? 0 : 2000)
  const to = parse(await runAgent({ prompt: 'p', endpoint: 'third', timeout_s: 1 }, S, f5.deps))
  expect(to.status).toBe('incomplete')
  expect(to.endpoint).toBe('third')
  expect(to.model).toBe('model-c')
  expect(to.endpoint_info).toMatchObject({ name: 'third', model: 'model-c' })
  expect(f5.requests).toHaveLength(0)
})

test('AC3: model routing sends only to endpoints listing the model in model or models, in try order', async () => {
  const f = mk()
  f.files.set(FILE, JSON.stringify({
    endpoints: [
      { name: 'second', base_url: 'https://b.example.invalid/v1', model: 'shared', api_key: 'test-key-b' },
      { name: 'third', base_url: 'https://c.example.invalid/v1', model: 'model-c', models: ['shared'] },
    ],
  }))
  f.replies.push(status(500, {}, 'b fail'), reply({ content: 'from c' }))
  const r = parse(await runAgent({ prompt: 'p', model: 'shared' }, S, f.deps))
  expect(r.endpoint).toBe('third')
  expect(r.model).toBe('shared')
  expect(f.requests.map(q => host(q.url))).toEqual(['b.example.invalid', 'c.example.invalid'])
  expect(f.requests.map(q => JSON.parse(q.init.body).model)).toEqual(['shared', 'shared'])

  // Unchanged fixture: model: 'model-b' routes only to second (zero requests to default or third)
  const g = mk()
  g.replies.push(reply({ content: 'only b' }))
  const rb = parse(await runAgent({ prompt: 'p', model: 'model-b' }, S, g.deps))
  expect(rb.endpoint).toBe('second')
  expect(g.requests.map(q => host(q.url))).toEqual(['b.example.invalid'])
})

test('AC4: api_key_file sends trimmed Bearer token for its source only, redacts it, and updates redaction on key change', async () => {
  const keyFile = '/home/u/keys/second.key'
  const f = mk()
  f.files.set(keyFile, '  test-key-f\n')
  f.files.set(FILE, JSON.stringify({
    endpoints: [
      { name: 'second', base_url: 'https://b.example.invalid/v1', model: 'model-b', api_key_file: keyFile },
      { name: 'third', base_url: 'https://c.example.invalid/v1', model: 'model-c' },
    ],
  }))
  f.replies.push(status(500), reply({ content: 'leaked test-key-f here' }))
  const r = await runAgent({ prompt: 'p' }, S, f.deps)
  expect(f.requests.map(q => q.init.headers.authorization)).toEqual(['Bearer test-key-a', 'Bearer test-key-f'])
  expect(JSON.stringify(r)).not.toContain('test-key-f')
  expect(JSON.stringify(r)).toContain('[redacted]')
  const id = parse(r).mutualist_id
  expect(f.files.get('/data/conversations/' + id + '.json')!).not.toContain('test-key-f')

  // Missing key file denies before any request and names only the path
  f.files.delete(keyFile)
  const missing = await runAgent({ prompt: 'p' }, S, f.deps)
  expect('deny' in missing).toBe(true)
  const mErr = JSON.parse((missing as { deny: string }).deny)
  expect(mErr.kind).toBe('config')
  expect(mErr.message).toContain(keyFile)
  expect(f.requests).toHaveLength(2)

  // Key rotation / fingerprint: turn 1 echoes test-key-g (not a key yet), then key file rotates to test-key-g
  const g = mk()
  g.files.set(keyFile, 'test-key-f')
  g.files.set(FILE, JSON.stringify({
    endpoints: [
      { name: 'second', base_url: 'https://b.example.invalid/v1', model: 'model-b', api_key_file: keyFile },
    ],
  }))
  g.replies.push(reply({ content: 'next secret test-key-g' }))
  const r1 = parse(await runAgent({ prompt: 'turn 1', endpoint: 'second' }, S, g.deps))
  const h1 = hist(g, r1.mutualist_id)
  const fp1 = h1.redacted_fp
  expect(JSON.stringify(h1)).toContain('test-key-g')

  g.files.set(keyFile, 'test-key-g')
  g.replies.push(reply({ content: 'turn 2 ok' }))
  const r2 = parse(await runAgent({ prompt: 'turn 2', mutualist_id: r1.mutualist_id }, S, g.deps))
  expect(r2.result).toBe('turn 2 ok')
  expect(g.requests[1]!.init.headers.authorization).toBe('Bearer test-key-g')
  const req2Body = g.requests[1]!.init.body
  expect(req2Body).toContain('[redacted]')
  expect(req2Body).not.toContain('test-key-g')
  const h2Text = g.files.get('/data/conversations/' + r1.mutualist_id + '.json')!
  expect(h2Text).toContain('[redacted]')
  expect(h2Text).not.toContain('test-key-g')
  expect((JSON.parse(h2Text) as History).redacted_fp).not.toBe(fp1)
})
