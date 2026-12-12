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
    ...[1, 2, 3, 4, 5].map(() => status(429, { 'retry-after': '0.5' })), // default: 5 attempts within 3s budget
    status(401, {}, 'no'), // second
    new Error('connect refused'), new Error('connect refused'), // third: 1x retry on network throw
    status(200, {}, 'not json'), // fourth
    reply({ content: 'e answers' }), // fifth
  )
  const r = await runAgent({ prompt: 'p' }, S, f.deps)
  expect(parse(r).endpoint).toBe('fifth')
  expect(f.requests.length).toBe(10)
})

test('AC17: the model input replaces the model on every endpoint tried', async () => {
  const f = mk()
  f.replies.push(status(400), reply({ content: 'ok' }))
  await runAgent({ prompt: 'p', model: 'my-model' }, S, f.deps)
  expect(f.requests.map(q => JSON.parse(q.init.body).model)).toEqual(['my-model', 'my-model'])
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
  const q = await runAgent({ prompt: 'ask the caller if more info needed', mutualist_id: id }, ES, f.deps)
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

  // Multi-endpoint all-fail (503 Retry-After + 503 node_unavailable) NEVER pins any endpoint or saves history
  const g = mk()
  g.replies.push(
    status(503, { 'retry-after': '12' }, JSON.stringify({ error: { code: 'overloaded', message: 'busy' } })),
    err503,
    status(503, {}, JSON.stringify({ error: { code: 'upstream_unavailable', message: 'down too' } })),
  )
  const d = await runAgent({ prompt: 'p' }, S, g.deps)
  expect('deny' in d).toBe(true)
  const derr = JSON.parse((d as { deny: string }).deny) as { kind: string; http_status?: number; server_code?: string; message: string }
  expect(derr.kind).toBe('model_unavailable')
  expect(derr.http_status).toBe(503)
  expect(derr.server_code).toBe('upstream_unavailable')
  expect([...g.files.keys()].filter(p => p.startsWith('/data/'))).toEqual([])
})
