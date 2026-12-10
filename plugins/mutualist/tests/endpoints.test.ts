import { expect, test } from 'claude-code/testing'
import { loadEndpoints, redact } from '../core/endpoints'
import type { Settings } from '../core/contract'
import { fakeDeps } from './fake-deps'

const FILE = '/home/u/endpoints.json'
const CFG: Settings = { baseUrl: 'https://a.example.invalid/v1', apiKey: 'test-key-a', model: 'model-a' }
const NONE: Settings = { baseUrl: '', apiKey: '', model: '' }
const two = { endpoints: [
  { name: 'first', base_url: 'https://b.example.invalid/v1', model: 'model-b', api_key: 'test-key-b' },
  { name: 'second', base_url: 'http://localhost:4000/v1', model: 'model-c' },
] }

test('AC16: the /config endpoint alone is named default', async () => {
  const f = fakeDeps()
  expect(await loadEndpoints(CFG, f.deps)).toEqual({ endpoints: [{ name: 'default', ...CFG }] })
})

test('AC16: /config first (when base_url and model are set), then the file in file order', async () => {
  const f = fakeDeps()
  f.files.set(FILE, JSON.stringify(two))
  const r = await loadEndpoints({ ...CFG, endpointsFile: FILE }, f.deps)
  expect(r).toEqual({ endpoints: [
    { name: 'default', ...CFG },
    { name: 'first', baseUrl: 'https://b.example.invalid/v1', model: 'model-b', apiKey: 'test-key-b' },
    { name: 'second', baseUrl: 'http://localhost:4000/v1', model: 'model-c', apiKey: '' },
  ] })
})

test('AC16: /config with base_url or model missing is left out; the file alone serves', async () => {
  const f = fakeDeps()
  f.files.set(FILE, JSON.stringify(two))
  for (const s of [NONE, { ...CFG, model: '' }, { ...CFG, baseUrl: '' }]) {
    const r = await loadEndpoints({ ...s, endpointsFile: FILE }, f.deps)
    expect('endpoints' in r && r.endpoints.map(e => e.name)).toEqual(['first', 'second'])
  }
})

test('AC16: no endpoint configured -> deny naming the problem', async () => {
  const f = fakeDeps()
  const r = await loadEndpoints(NONE, f.deps)
  expect('deny' in r && r.deny).toContain('no endpoint')
})

test('AC16: a missing, non-JSON or wrong-shaped file, a bad entry or a duplicate name -> deny naming the problem', async () => {
  const cases: [string | undefined, string][] = [
    [undefined, 'cannot be read'],
    ['{not json', 'not valid JSON'],
    ['[]', 'endpoints'],
    ['{"endpoints": {}}', 'endpoints'],
    [JSON.stringify({ endpoints: [{ base_url: 'https://b.example.invalid', model: 'm' }] }), 'name'],
    [JSON.stringify({ endpoints: [{ name: 'x', model: 'm' }] }), 'base_url'],
    [JSON.stringify({ endpoints: [{ name: 'x', base_url: 'https://b.example.invalid' }] }), 'model'],
    [JSON.stringify({ endpoints: [{ name: 'x', base_url: 'https://b.example.invalid', model: '' }] }), 'model'],
    [JSON.stringify({ endpoints: [{ name: 'x', base_url: 'https://b.example.invalid', model: 'm', api_key: 5 }] }), 'api_key'],
    [JSON.stringify({ endpoints: ['x'] }), 'entry 1'],
    [JSON.stringify({ endpoints: [two.endpoints[0], two.endpoints[0]] }), 'first'],
    [JSON.stringify({ endpoints: [{ ...two.endpoints[0], name: 'default' }] }), 'default'],
  ]
  for (const [text, word] of cases) {
    const f = fakeDeps()
    if (text !== undefined) f.files.set(FILE, text)
    const r = await loadEndpoints({ ...CFG, endpointsFile: FILE }, f.deps)
    expect('deny' in r).toBe(true)
    expect((r as { deny: string }).deny).toContain(word)
    expect((r as { deny: string }).deny).not.toContain('test-key')
  }
})

test('AC16: a relative endpoints_file path is denied with no fs call', async () => {
  const f = fakeDeps()
  let reads = 0
  f.deps.readFile = async () => { reads++; return '' }
  const r = await loadEndpoints({ ...CFG, endpointsFile: 'endpoints.json' }, f.deps)
  expect('deny' in r && r.deny).toContain('absolute')
  expect(reads).toBe(0)
})

test('AC16: the file is read at each call, so an edit needs no reload', async () => {
  const f = fakeDeps()
  f.files.set(FILE, JSON.stringify(two))
  await loadEndpoints({ ...NONE, endpointsFile: FILE }, f.deps)
  f.files.set(FILE, JSON.stringify({ endpoints: [two.endpoints[1]] }))
  const r = await loadEndpoints({ ...NONE, endpointsFile: FILE }, f.deps)
  expect('endpoints' in r && r.endpoints.map(e => e.name)).toEqual(['second'])
})

test('AC19: redact replaces the longest key first, whatever the key order; empty keys are ignored', () => {
  const text = 'a sk-long b sk c'
  expect(redact(text, ['sk', 'sk-long'])).toBe('a [redacted] b [redacted] c')
  expect(redact(text, ['sk-long', 'sk'])).toBe('a [redacted] b [redacted] c')
  expect(redact(text, ['', 'sk-long'])).toBe('a [redacted] b sk c')
  expect(redact(text, [''])).toBe(text)
  expect(redact(text, [])).toBe(text)
})

test('AC19: redact merges overlapping and touching matches of different keys, in either order', () => {
  const a = 'AAAAqqqqWWWW1111', b = 'WWWW1111ZZZZpppp', c = 'ZZZZppppMMMM2222'
  for (const keys of [[a, b], [b, a]]) expect(redact('<AAAAqqqqWWWW1111ZZZZpppp>', keys)).toBe('<[redacted]>')
  for (const keys of [[a, b, c], [c, b, a], [b, c, a]]) expect(redact('x AAAAqqqqWWWW1111ZZZZppppMMMM2222 y', keys)).toBe('x [redacted] y')
  expect(redact(a + b, [a, b])).toBe('[redacted]') // touching
  expect(redact(a + ' ' + b, [a, b])).toBe('[redacted] [redacted]') // apart
  expect(redact('kkk', ['kk'])).toBe('[redacted]') // overlapping matches of one key
})

test('AC19: redact removes a key with JSON-escapable characters from its raw, escaped and twice-escaped forms', () => {
  const k = 'q"u\\o\te\u0001-secret-7788'
  const once = JSON.stringify(k).slice(1, -1)
  const twice = JSON.stringify(once).slice(1, -1)
  for (const t of ['a ' + k + ' b', 'a ' + once + ' b', 'a ' + twice + ' b']) expect(redact(t, [k])).toBe('a [redacted] b')
  // a JSON text that spells the key with unicode escapes is read as JSON
  const spelled = '{"v":"' + [...k].map(ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0')).join('') + '"}'
  expect(JSON.parse(redact(spelled, [k])).v).toBe('[redacted]')
  // the same spelling as a property name
  expect(Object.keys(JSON.parse(redact('{' + spelled.slice(5, -1) + ': 1}', [k])))).toEqual(['[redacted]'])
  // nested JSON in a JSON string: the inner text holds the key twice escaped
  const nested = JSON.stringify({ arguments: JSON.stringify({ content: JSON.stringify({ inner: k }) }) })
  const out = redact(nested, [k])
  expect(out).toContain('[redacted]')
  for (const f of [k, once, twice]) expect(out).not.toContain(f)
  expect(redact('no key here {"a":1}', [k])).toBe('no key here {"a":1}')
  expect(redact('{"a": 1}', [k])).toBe('{"a": 1}') // JSON without a key keeps its bytes
})

test('AC19: loadEndpoints trims each api_key; a key of only whitespace is no key', async () => {
  const f = fakeDeps()
  f.files.set(FILE, JSON.stringify({ endpoints: [
    { name: 'one', base_url: 'https://b.example.invalid/v1', model: 'm', api_key: ' test-key-b\n' },
    { name: 'two', base_url: 'https://c.example.invalid/v1', model: 'm', api_key: ' \t\n' },
  ] }))
  const r = await loadEndpoints({ ...CFG, apiKey: '\ttest-key-a ', endpointsFile: FILE }, f.deps)
  expect('endpoints' in r && r.endpoints.map(e => e.apiKey)).toEqual(['test-key-a', 'test-key-b', ''])
})

test('AC19: redact on a text that starts like JSON but is not still removes the key', () => {
  expect(redact('{not json test-key-a', ['test-key-a'])).toBe('{not json [redacted]')
  expect(redact(' [1, test-key-a', ['test-key-a'])).toBe(' [1, [redacted]')
})

test('AC19: redact keeps numbers, booleans and null of a JSON text it rewrites', () => {
  const out = JSON.parse(redact('{"n": 1.5, "t": true, "f": false, "z": null, "a": [2, "test-key-a"]}', ['test-key-a']))
  expect(out).toEqual({ n: 1.5, t: true, f: false, z: null, a: [2, '[redacted]'] })
})
