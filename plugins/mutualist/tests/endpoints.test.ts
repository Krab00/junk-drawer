import { expect, test } from 'claude-code/testing'
import {
  buildToolDescription,
  clearDiscoveredContextTokens,
  parsePromptTokensFrom400,
  DISCOVERY_RETRY_TTL_MS,
  endpointHost,
  extractModelContextTokens,
  getDiscoveredContextTokens,
  hasAttemptedContextDiscovery,
  keysFingerprint,
  loadEndpoints,
  markContextDiscoveryAttempted,
  parseContextLimitFrom400,
  parseSingleModelContext,
  redact,
  redactMessage,
  setDiscoveredContextTokens,
  validateBaseUrl,
} from '../core/endpoints'
import type { Message, Settings } from '../core/contract'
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

test('AC1: validateBaseUrl requires http:// or https:// with host and no whitespace', () => {
  for (const ok of ['http://localhost:4000/v1', 'https://openrouter.ai/api/v1', 'https://a.example.invalid']) {
    expect(validateBaseUrl(ok)).toBe(true)
  }
  for (const bad of ['', 'localhost:4000/v1', 'ftp://a.example.invalid', 'http://', 'https://', 'http://bad.example.invalid host/v1', ' https://a.example.invalid']) {
    expect(validateBaseUrl(bad)).toBe(false)
  }
})

test('AC1: builtin requires http/https base_url and model; opencode and pi allow missing base_url when model is set', async () => {
  const f = fakeDeps()
  expect('deny' in (await loadEndpoints({ baseUrl: 'ftp://bad.example.invalid', apiKey: '', model: 'm' }, f.deps))).toBe(true)
  expect('deny' in (await loadEndpoints({ baseUrl: 'not-a-url', apiKey: '', model: 'm', runner: 'builtin' }, f.deps))).toBe(true)

  const oc = await loadEndpoints({ baseUrl: '', apiKey: '', model: 'openai/gpt-4o', runner: 'opencode' }, f.deps)
  expect(oc).toEqual({ endpoints: [{ name: 'default', baseUrl: '', apiKey: '', model: 'openai/gpt-4o', runner: 'opencode' }] })

  const pi = await loadEndpoints({ baseUrl: '', apiKey: '', model: 'sonnet', runner: 'pi' }, f.deps)
  expect(pi).toEqual({ endpoints: [{ name: 'default', baseUrl: '', apiKey: '', model: 'sonnet', runner: 'pi' }] })

  // invalid runner on settings is denied
  expect('deny' in (await loadEndpoints({ ...CFG, runner: 'codex' as never }, f.deps))).toBe(true)
  // opencode with invalid non-empty base_url is still denied
  expect('deny' in (await loadEndpoints({ baseUrl: 'ftp://bad.example.invalid', apiKey: '', model: 'm', runner: 'opencode' }, f.deps))).toBe(true)
})

test('AC1: endpoints_file accepts runner, command, args; rejects invalid runner, non-string command, non-string-array args, bad base_url', async () => {
  const f = fakeDeps()
  f.files.set(FILE, JSON.stringify({
    endpoints: [
      { name: 'oc', runner: 'opencode', model: 'anthropic/claude', command: '/usr/local/bin/oc', args: ['--variant', 'high'] },
      { name: 'pi', runner: 'pi', model: 'gpt-4o', args: ['--no-color'] },
      { name: 'oa', runner: 'builtin', base_url: 'https://b.example.invalid/v1', model: 'm', api_key: 'k' },
    ],
  }))
  const ok = await loadEndpoints({ ...NONE, endpointsFile: FILE }, f.deps)
  expect(ok).toEqual({
    endpoints: [
      { name: 'oc', baseUrl: '', apiKey: '', model: 'anthropic/claude', runner: 'opencode', command: '/usr/local/bin/oc', args: ['--variant', 'high'] },
      { name: 'pi', baseUrl: '', apiKey: '', model: 'gpt-4o', runner: 'pi', args: ['--no-color'] },
      { name: 'oa', baseUrl: 'https://b.example.invalid/v1', apiKey: 'k', model: 'm', runner: 'builtin' },
    ],
  })

  const badCases: [unknown, string][] = [
    [{ name: 'x', runner: 'other', base_url: 'https://b.example.invalid', model: 'm' }, 'runner'],
    [{ name: 'x', base_url: 'ftp://b.example.invalid', model: 'm' }, 'base_url'],
    [{ name: 'x', runner: 'opencode', base_url: 'bad', model: 'm' }, 'base_url'],
    [{ name: 'x', runner: 'opencode', model: 'm', command: 42 }, 'command'],
    [{ name: 'x', runner: 'opencode', model: 'm', command: '' }, 'command'],
    [{ name: 'x', runner: 'opencode', model: 'm', args: 'not-array' }, 'args'],
    [{ name: 'x', runner: 'opencode', model: 'm', args: ['ok', 123] }, 'args'],
  ]
  for (const [entry, word] of badCases) {
    f.files.set(FILE, JSON.stringify({ endpoints: [entry] }))
    const r = await loadEndpoints({ ...NONE, endpointsFile: FILE }, f.deps)
    expect('deny' in r).toBe(true)
    expect((r as { deny: string }).deny).toContain(word)
  }
})

test('AC8: buildToolDescription lists endpoints in order with runner/model, lists exact tools, stays <= 4096 chars and leaks zero keys', async () => {
  const f = fakeDeps()
  const secretA = 'secret-alpha-9999'
  const secretB = 'secret-beta-8888'
  f.files.set(FILE, JSON.stringify({
    endpoints: [
      { name: 'backup', runner: 'opencode', model: 'm-oc', api_key: secretB },
      { name: 'third', runner: 'pi', model: 'm-pi' },
    ],
  }))
  const s: Settings = { ...CFG, apiKey: secretA, endpointsFile: FILE }
  const listed = await loadEndpoints(s, f.deps)
  const desc = buildToolDescription(s, listed, true)
  expect(desc.length).toBeLessThanOrEqual(4096)
  expect(desc).toContain('default (builtin, model-a)')
  expect(desc).toContain('backup (opencode, m-oc)')
  expect(desc).toContain('third (pi, m-pi)')
  for (const tool of ['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash', 'ask_caller']) expect(desc).toContain(tool)
  expect(desc).not.toContain(secretA)
  expect(desc).not.toContain(secretB)

  // Large endpoint list still stays <= 4096 chars and keeps tools intact
  const many = Array.from({ length: 200 }, (_, i) => ({ name: 'ep-' + i + '-very-long-name', runner: 'opencode', model: 'vendor/very-long-model-' + i }))
  const descMany = buildToolDescription(NONE, { endpoints: many as never }, true)
  expect(descMany.length).toBeLessThanOrEqual(4096)
  expect(descMany).toContain('Read, Edit, Write, Grep, Glob, Bash, ask_caller')

  // Error listing leaks no key
  const descErr = buildToolDescription({ ...NONE, apiKey: secretA }, { deny: 'bad ' + secretA }, false)
  expect(descErr).not.toContain(secretA)
  expect(descErr).toContain('read_file')

  // Partial availableHostTools reflects exact tools available
  const descPartial = buildToolDescription(s, listed, { usesHostTools: true, availableHostTools: ['Read', 'Grep', 'Glob'] })
  expect(descPartial).toContain('Read, Grep, Glob, ask_caller')
  expect(descPartial).toContain('unavailable for write: Edit, Write, Bash')
})

test('AC8 (P2.3): loadEndpoints includes loaded pluginId and --plugin-dir warning when no endpoint configured', async () => {
  const f = fakeDeps()
  const rInline = await loadEndpoints(NONE, f.deps, { pluginId: 'mutualist@inline', pluginRoot: '/checkout/plugins/mutualist' })
  expect('deny' in rInline).toBe(true)
  if ('deny' in rInline) {
    expect(rInline.deny).toContain('no endpoint configured')
    expect(rInline.deny).toContain('mutualist@inline')
    expect(rInline.deny).toContain('--plugin-dir')
    expect(rInline.deny).toContain('/checkout/plugins/mutualist')
  }
  const rLocal = await loadEndpoints(NONE, f.deps, { pluginId: 'mutualist@mutualist-local' })
  expect('deny' in rLocal && rLocal.deny).toContain('mutualist@mutualist-local')
})

test('AC3 + AC5: loadEndpoints validates context_tokens / compact_at_pct; endpointHost, redactMessage, keysFingerprint work cleanly', async () => {
  const f = fakeDeps()
  f.files.set(FILE, JSON.stringify({
    endpoints: [
      { name: 'ctx', base_url: 'https://b.example.invalid:8443/v1', model: 'm', context_tokens: 131072, compact_at_pct: 80 },
      { name: 'nocompact', base_url: 'https://c.example.invalid/v1', model: 'm2', context_tokens: -1, send_chat_template_kwargs: false, reasoning_off_mode: 'reasoning_effort_none' },
    ],
  }))
  const ok = await loadEndpoints({ ...NONE, endpointsFile: FILE }, f.deps)
  expect(ok).toEqual({
    endpoints: [
      { name: 'ctx', baseUrl: 'https://b.example.invalid:8443/v1', apiKey: '', model: 'm', contextTokens: 131072, compactAtPct: 80 },
      { name: 'nocompact', baseUrl: 'https://c.example.invalid/v1', apiKey: '', model: 'm2', contextTokens: -1, sendChatTemplateKwargs: false, reasoningOffMode: 'reasoning_effort_none' },
    ],
  })

  for (const bad of [
    { name: 'x', base_url: 'https://b.example.invalid/v1', model: 'm', context_tokens: -2 },
    { name: 'x', base_url: 'https://b.example.invalid/v1', model: 'm', context_tokens: -0.5 },
    { name: 'x', base_url: 'https://b.example.invalid/v1', model: 'm', context_tokens: '1000' },
    { name: 'x', base_url: 'https://b.example.invalid/v1', model: 'm', compact_at_pct: 0 },
    { name: 'x', base_url: 'https://b.example.invalid/v1', model: 'm', compact_at_pct: 101 },
    { name: 'x', base_url: 'https://b.example.invalid/v1', model: 'm', send_chat_template_kwargs: 'false' },
    { name: 'x', base_url: 'https://b.example.invalid/v1', model: 'm', reasoning_off_mode: 'unknown_mode' },
  ]) {
    f.files.set(FILE, JSON.stringify({ endpoints: [bad] }))
    const res = await loadEndpoints({ ...NONE, endpointsFile: FILE }, f.deps)
    expect('deny' in res).toBe(true)
  }

  expect(extractModelContextTokens({ context_length: 65536 })).toBe(65536)
  expect(extractModelContextTokens({ max_model_len: 32768 })).toBe(32768)
  expect(extractModelContextTokens({ context_window: 16384 })).toBe(16384)
  expect(extractModelContextTokens({ n_ctx_train: 8192 })).toBe(8192)
  expect(extractModelContextTokens({ meta: { n_ctx_train: 4096 } })).toBe(4096)

  clearDiscoveredContextTokens()
  setDiscoveredContextTokens('https://b.example.invalid/v1/', 'm1', 65536)
  expect(getDiscoveredContextTokens('https://b.example.invalid/v1', 'm1')).toBe(65536)
  clearDiscoveredContextTokens()

  expect(endpointHost('https://openrouter.ai/api/v1')).toBe('openrouter.ai')
  expect(endpointHost('http://localhost:4000/v1')).toBe('localhost:4000')
  expect(endpointHost('')).toBeUndefined()

  const msg: Message = {
    role: 'assistant',
    content: 'key test-key-a',
    reasoning_content: 'thought test-key-a',
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'shell', arguments: '{"k":"test-key-a"}' } }],
  }
  const red = redactMessage(msg, ['test-key-a'])
  expect(JSON.stringify(red)).not.toContain('test-key-a')
  expect(JSON.stringify(red)).toContain('[redacted]')
  expect(keysFingerprint(['b', 'a', ''])).toBe(keysFingerprint(['a', 'b']))
  expect(keysFingerprint(['a'])).not.toBe(keysFingerprint(['b']))
})

test('AC2 + AC5 + AC1: loadEndpoints validates allow_unsandboxed_runners, strip_think_tags, and snapshot_ignore', async () => {
  const f = fakeDeps()
  f.files.set(FILE, JSON.stringify({
    snapshot_ignore: 'dist, *.tmp',
    endpoints: [
      {
        name: 'oc',
        runner: 'opencode',
        model: 'oc-m',
        allow_unsandboxed_runners: true,
        snapshot_ignore: ['build', 'coverage/**'],
      },
      {
        name: 'oa',
        runner: 'builtin',
        base_url: 'https://b.example.invalid/v1',
        model: 'm',
        strip_think_tags: false,
      },
    ],
  }))
  const ok = await loadEndpoints({
    ...CFG,
    allowUnsandboxedRunners: false,
    stripThinkTags: true,
    snapshotIgnore: '.cache, *.log',
    endpointsFile: FILE,
  }, f.deps)
  expect('endpoints' in ok).toBe(true)
  if ('endpoints' in ok) {
    expect(ok.snapshotIgnore).toEqual(['dist', '*.tmp'])
    expect(ok.endpoints[0]!.allowUnsandboxedRunners).toBe(false)
    expect(ok.endpoints[0]!.stripThinkTags).toBe(true)
    expect(ok.endpoints[0]!.snapshotIgnore).toEqual(['.cache', '*.log'])
    expect(ok.endpoints[1]!.allowUnsandboxedRunners).toBe(true)
    expect(ok.endpoints[1]!.snapshotIgnore).toEqual(['build', 'coverage/**'])
    expect(ok.endpoints[2]!.stripThinkTags).toBe(false)
  }

  for (const badSettings of [
    { ...CFG, allowUnsandboxedRunners: 'yes' as never },
    { ...CFG, stripThinkTags: 'no' as never },
    { ...CFG, snapshotIgnore: 123 as never },
  ]) {
    expect('deny' in (await loadEndpoints(badSettings, f.deps))).toBe(true)
  }

  for (const badEntry of [
    { endpoints: [{ name: 'x', base_url: 'https://b.example.invalid/v1', model: 'm', allow_unsandboxed_runners: 'true' }] },
    { endpoints: [{ name: 'x', base_url: 'https://b.example.invalid/v1', model: 'm', strip_think_tags: 0 }] },
    { endpoints: [{ name: 'x', base_url: 'https://b.example.invalid/v1', model: 'm', prefilled_think_tag: 'yes' }] },
    { endpoints: [{ name: 'x', base_url: 'https://b.example.invalid/v1', model: 'm', snapshot_ignore: 42 }] },
    { snapshot_ignore: [1, 2], endpoints: [{ name: 'x', base_url: 'https://b.example.invalid/v1', model: 'm' }] },
  ]) {
    f.files.set(FILE, JSON.stringify(badEntry))
    expect('deny' in (await loadEndpoints({ ...NONE, endpointsFile: FILE }, f.deps))).toBe(true)
  }

  // G13 (R6-10): global settings inherit into endpoints_file entries unless overridden per endpoint
  f.files.set(FILE, JSON.stringify({
    endpoints: [
      { name: 'inherit', base_url: 'https://b.example.invalid/v1', model: 'm1' },
      {
        name: 'override',
        base_url: 'https://c.example.invalid/v1',
        model: 'm2',
        strip_think_tags: true,
        prefilled_think_tag: false,
        send_chat_template_kwargs: true,
        reasoning_off_mode: 'reasoning_effort_none',
        allow_unsandboxed_runners: false,
        snapshot_ignore: 'custom-only',
      },
    ],
  }))
  const inh = await loadEndpoints({
    ...NONE,
    endpointsFile: FILE,
    stripThinkTags: false,
    prefilledThinkTag: true,
    sendChatTemplateKwargs: false,
    reasoningOffMode: 'omit',
    allowUnsandboxedRunners: true,
    snapshotIgnore: 'global-ig',
  }, f.deps)
  expect('endpoints' in inh).toBe(true)
  if ('endpoints' in inh) {
    expect(inh.endpoints[0]).toMatchObject({
      name: 'inherit',
      stripThinkTags: false,
      prefilledThinkTag: true,
      sendChatTemplateKwargs: false,
      reasoningOffMode: 'omit',
      allowUnsandboxedRunners: true,
      snapshotIgnore: ['global-ig'],
    })
    expect(inh.endpoints[1]).toMatchObject({
      name: 'override',
      stripThinkTags: true,
      prefilledThinkTag: false,
      sendChatTemplateKwargs: true,
      reasoningOffMode: 'reasoning_effort_none',
      allowUnsandboxedRunners: false,
      snapshotIgnore: ['custom-only'],
    })
  }
})

test('AC4 (G4 / R6-4): extractModelContextTokens prefers active/slot fields over n_ctx_train, discovery TTL expires, and parseContextLimitFrom400 extracts limits', () => {
  clearDiscoveredContextTokens()
  // Active / slot context length wins over large n_ctx_train
  expect(extractModelContextTokens({
    id: 'm',
    n_ctx: 8192,
    meta: { n_ctx_train: 262144 },
  })).toBe(8192)
  expect(extractModelContextTokens({
    id: 'm',
    slot_context_length: 16384,
    n_ctx_train: 262144,
    max_model_len: 32768,
  })).toBe(16384)
  // n_ctx_train used only when no active/slot field is present
  expect(extractModelContextTokens({
    id: 'm',
    meta: { n_ctx_train: 131072 },
  })).toBe(131072)

  expect(parseSingleModelContext(JSON.stringify({ id: 'm', effective_context_length: 65536, n_ctx_train: 262144 }))).toBe(65536)

  // Discovery attempt TTL expires after DISCOVERY_RETRY_TTL_MS
  const base = 'https://ttl.example.invalid/v1'
  markContextDiscoveryAttempted(base, 'm1', 1_000)
  expect(hasAttemptedContextDiscovery(base, 'm1', 1_000 + DISCOVERY_RETRY_TTL_MS - 1)).toBe(true)
  expect(hasAttemptedContextDiscovery(base, 'm1', 1_000 + DISCOVERY_RETRY_TTL_MS)).toBe(false)

  // parseContextLimitFrom400 patterns
  expect(parseContextLimitFrom400('This model maximum context length is 4096 tokens')).toBe(4096)
  expect(parseContextLimitFrom400('exceeds the available context size (8192 tokens)')).toBe(8192)
  expect(parseContextLimitFrom400('request exceeds n_ctx=16384')).toBe(16384)
  expect(parseContextLimitFrom400('prompt larger than context window of 2048')).toBe(2048)
  expect(parseContextLimitFrom400('unrelated 400 error 42')).toBeUndefined()
  clearDiscoveredContextTokens()
})

test('D3 (r8 A2): parsePromptTokensFrom400 reads the prompt size of OpenAI, vLLM and llama.cpp overflow texts', () => {
  expect(parsePromptTokensFrom400("This model's maximum context length is 8192 tokens. However, your messages resulted in 9100 tokens.")).toBe(9100)
  expect(parsePromptTokensFrom400('maximum context length is 8192 tokens. However, you requested 10000 tokens (6000 in the messages, 4000 in the completion).')).toBe(6000)
  expect(parsePromptTokensFrom400('you requested 2000 output tokens and your prompt contains at least 7000 input tokens, for a total of at least 9000 tokens')).toBe(7000)
  expect(parsePromptTokensFrom400('request (9100 tokens) exceeds the available context size (8192 tokens), try increasing it')).toBe(9100)
  expect(parsePromptTokensFrom400('This model maximum context length is 4096 tokens')).toBeUndefined()
})
