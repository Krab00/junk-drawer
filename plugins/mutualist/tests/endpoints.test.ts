import { expect, test } from 'claude-code/testing'
import {
  buildToolDescription,
  clearDiscoveredContextTokens,
  discoverContextTokens,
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
import { fakeDeps, noHostWords } from './fake-deps'
import { loadEndpointList, resolveEndpointsFile, selectEndpoints } from '../core/endpoints'
import type { Endpoint } from '../core/contract'
import { INPUT_SCHEMA } from '../core/contract'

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

test('AC8 (P2.3) + AC2 (MUT-05): loadEndpoints names the pluginId and root; the hint comes from hostText', async () => {
  const f = fakeDeps()
  const rInline = await loadEndpoints(NONE, f.deps, { pluginId: 'mutualist@inline', pluginRoot: '/checkout/plugins/mutualist' })
  expect('deny' in rInline).toBe(true)
  if ('deny' in rInline) {
    expect(rInline.deny).toContain('no endpoint configured')
    expect(rInline.deny).toContain('mutualist@inline')
    expect(rInline.deny).not.toContain('--plugin-dir')
    expect(rInline.deny).toContain('/checkout/plugins/mutualist')
  }
  const rWithHint = await loadEndpoints(NONE, f.deps, {
    pluginId: 'mutualist@inline',
    pluginRoot: '/checkout/plugins/mutualist',
    hostText: { noEndpointHint: ' (loaded via --plugin-dir; X)' },
  })
  expect('deny' in rWithHint && rWithHint.deny).toContain('--plugin-dir')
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

test('AC5: resolveEndpointsFile prefers setting, falls back to shared configDir/endpoints.json, and handles rejections', async () => {
  const f = fakeDeps()
  const sharedPath = '/home/u/.config/mutualist/endpoints.json'
  f.deps.endpointsFileExists = async p => p === sharedPath

  expect(await resolveEndpointsFile({ ...CFG, endpointsFile: FILE }, f.deps, { configDir: '/home/u/.config/mutualist' }))
    .toEqual({ path: FILE, source: 'setting' })
  expect(await resolveEndpointsFile({ ...CFG, endpointsFile: '' }, f.deps, { configDir: '/home/u/.config/mutualist' }))
    .toEqual({ path: sharedPath, source: 'shared' })
  expect(await resolveEndpointsFile({ ...CFG, endpointsFile: '' }, f.deps, { configDir: '/home/u/.config/mutualist/' }))
    .toEqual({ path: sharedPath, source: 'shared' })
  expect(await resolveEndpointsFile({ ...CFG, endpointsFile: '' }, f.deps, { configDir: '/' }))
    .toEqual({ source: 'none' })
  expect(await resolveEndpointsFile({ ...CFG, endpointsFile: '' }, f.deps, undefined))
    .toEqual({ source: 'none' })

  f.deps.endpointsFileExists = async () => false
  expect(await resolveEndpointsFile({ ...CFG, endpointsFile: '' }, f.deps, { configDir: '/home/u/.config/mutualist' }))
    .toEqual({ source: 'none' })

  f.deps.endpointsFileExists = async () => { throw new Error('EACCES') }
  expect(await resolveEndpointsFile({ ...CFG, endpointsFile: '' }, f.deps, { configDir: '/home/u/.config/mutualist' }))
    .toEqual({ source: 'none' })

  delete f.deps.endpointsFileExists
  expect(await resolveEndpointsFile({ ...CFG, endpointsFile: '' }, f.deps, { configDir: '/home/u/.config/mutualist' }))
    .toEqual({ source: 'none' })
})

test('AC1: loadEndpointList orders by default mark, ascending priority, file order, and Configure endpoint placement', async () => {
  const baseEntries = [
    { name: 'a', base_url: 'https://a1.example.invalid/v1', model: 'ma', priority: 5, api_key: 'test-key-x' },
    { name: 'b', base_url: 'https://b1.example.invalid/v1', model: 'mb', default: true },
    { name: 'c', base_url: 'https://c1.example.invalid/v1', model: 'mc' },
    { name: 'd', base_url: 'https://d1.example.invalid/v1', model: 'md', priority: 1 },
  ]
  const f = fakeDeps()
  f.files.set(FILE, JSON.stringify({ endpoints: baseEntries }))

  // 1. Configure not set, b marked default
  const r1 = await loadEndpointList({ ...NONE, endpointsFile: FILE }, f.deps)
  expect('endpoints' in r1).toBe(true)
  if ('endpoints' in r1) {
    expect(r1.endpoints.map(e => e.name)).toEqual(['b', 'd', 'a', 'c'])
    expect(r1.defaultName).toBe('b')
    expect(r1.endpoints.map(e => e.isDefault)).toEqual([true, undefined, undefined, undefined])
  }

  // 2. Configure set, b marked default -> Configure is last
  const r2 = await loadEndpointList({ ...CFG, endpointsFile: FILE }, f.deps)
  expect('endpoints' in r2).toBe(true)
  if ('endpoints' in r2) {
    expect(r2.endpoints.map(e => e.name)).toEqual(['b', 'd', 'a', 'c', 'default'])
    expect(r2.defaultName).toBe('b')
    expect(r2.endpoints.map(e => e.isDefault)).toEqual([true, undefined, undefined, undefined, undefined])
  }

  // 3. Configure set, b removed -> Configure is first
  const noB = baseEntries.filter(e => e.name !== 'b')
  f.files.set(FILE, JSON.stringify({ endpoints: noB }))
  const r3 = await loadEndpointList({ ...CFG, endpointsFile: FILE }, f.deps)
  expect('endpoints' in r3).toBe(true)
  if ('endpoints' in r3) {
    expect(r3.endpoints.map(e => e.name)).toEqual(['default', 'd', 'a', 'c'])
    expect(r3.defaultName).toBe('default')
    expect(r3.endpoints.every(e => e.isDefault === undefined)).toBe(true)
  }

  // 4. Configure not set, b removed -> no defaultName
  const r4 = await loadEndpointList({ ...NONE, endpointsFile: FILE }, f.deps)
  expect('endpoints' in r4).toBe(true)
  if ('endpoints' in r4) {
    expect(r4.endpoints.map(e => e.name)).toEqual(['d', 'a', 'c'])
    expect(r4.defaultName).toBeUndefined()
  }

  // b with default: false is an entry without priority; negative priority does not precede Configure default
  f.files.set(FILE, JSON.stringify({
    endpoints: [
      { name: 'a', base_url: 'https://a1.example.invalid/v1', model: 'ma', priority: 5 },
      { name: 'b', base_url: 'https://b1.example.invalid/v1', model: 'mb', default: false },
      { name: 'c', base_url: 'https://c1.example.invalid/v1', model: 'mc' },
      { name: 'd', base_url: 'https://d1.example.invalid/v1', model: 'md', priority: -10 },
    ],
  }))
  const r5 = await loadEndpointList({ ...CFG, endpointsFile: FILE }, f.deps)
  expect('endpoints' in r5).toBe(true)
  if ('endpoints' in r5) {
    expect(r5.endpoints.map(e => e.name)).toEqual(['default', 'd', 'a', 'b', 'c'])
    expect(r5.defaultName).toBe('default')
  }

  // Equal priorities keep file order; marked entry with priority still appears first once
  f.files.set(FILE, JSON.stringify({
    endpoints: [
      { name: 'p1', base_url: 'https://p1.example.invalid/v1', model: 'm', priority: 2 },
      { name: 'mk', base_url: 'https://mk.example.invalid/v1', model: 'm', priority: 99, default: true },
      { name: 'p2', base_url: 'https://p2.example.invalid/v1', model: 'm', priority: 2 },
      { name: 'p0', base_url: 'https://p0.example.invalid/v1', model: 'm', priority: 1 },
    ],
  }))
  const r6 = await loadEndpointList({ ...NONE, endpointsFile: FILE }, f.deps)
  expect('endpoints' in r6 && r6.endpoints.map(e => e.name)).toEqual(['mk', 'p0', 'p1', 'p2'])
})

test('AC1: two default marks and invalid priority/default/models/api_key_file field checks', async () => {
  const f = fakeDeps()
  f.files.set(FILE, JSON.stringify({
    endpoints: [
      { name: 'a', base_url: 'https://a1.example.invalid/v1', model: 'm', api_key: 'test-key-x' },
      { name: 'b', base_url: 'https://b1.example.invalid/v1', model: 'm', default: true, api_key: 'test-key-y' },
      { name: 'c', base_url: 'https://c1.example.invalid/v1', model: 'm', default: true },
    ],
  }))
  const dupDef = await loadEndpointList({ ...NONE, endpointsFile: FILE }, f.deps)
  expect('deny' in dupDef).toBe(true)
  if ('deny' in dupDef) {
    expect(dupDef.deny).toBe(`endpoints_file ${FILE}: entries b, c have default: true; only one entry may`)
    expect(dupDef.deny).not.toContain('test-key-x')
    expect(dupDef.deny).not.toContain('test-key-y')
  }

  const badEntries: [unknown, string][] = [
    [{ name: 'p', base_url: 'https://p.example.invalid/v1', model: 'm', priority: 1.5, api_key: 'test-key-x' }, 'entry 1 (p): priority must be an integer'],
    [{ name: 'p', base_url: 'https://p.example.invalid/v1', model: 'm', priority: '1' }, 'entry 1 (p): priority must be an integer'],
    [{ name: 'p', base_url: 'https://p.example.invalid/v1', model: 'm', priority: Number.POSITIVE_INFINITY }, 'entry 1 (p): priority must be an integer'],
    [{ name: 'd', base_url: 'https://p.example.invalid/v1', model: 'm', default: 'yes' }, 'entry 1 (d): default must be a boolean'],
    [{ name: 'm', base_url: 'https://p.example.invalid/v1', model: 'm', models: [''] }, 'entry 1 (m): models must be an array of non-empty strings'],
    [{ name: 'm', base_url: 'https://p.example.invalid/v1', model: 'm', models: 'other' }, 'entry 1 (m): models must be an array of non-empty strings'],
    [{ name: 'm', base_url: 'https://p.example.invalid/v1', model: 'm', models: [42] }, 'entry 1 (m): models must be an array of non-empty strings'],
    [{ name: 'oc', runner: 'opencode', model: 'm', api_key_file: 'rel.key' }, 'entry 1 (oc): api_key_file is only for runner builtin'],
    [{ name: 'pi', runner: 'pi', model: 'm', api_key_file: '/home/u/k' }, 'entry 1 (pi): api_key_file is only for runner builtin'],
    [{ name: 'k', base_url: 'https://p.example.invalid/v1', model: 'm', api_key: '', api_key_file: 'rel' }, 'entry 1 (k): set api_key or api_key_file, not both'],
    [{ name: 'k', base_url: 'https://p.example.invalid/v1', model: 'm', api_key_file: 'rel.key' }, 'entry 1 (k): api_key_file must be an absolute path'],
    [{ name: 'k', base_url: 'https://p.example.invalid/v1', model: 'm', api_key_file: '' }, 'entry 1 (k): api_key_file must be an absolute path'],
    [{ name: 'k', base_url: 'https://p.example.invalid/v1', model: 'm', api_key_file: 123 }, 'entry 1 (k): api_key_file must be an absolute path'],
  ]
  for (const [entry, expected] of badEntries) {
    f.files.set(FILE, JSON.stringify({ endpoints: [entry] }))
    const r = await loadEndpointList({ ...NONE, endpointsFile: FILE }, f.deps)
    expect('deny' in r).toBe(true)
    if ('deny' in r) {
      expect(r.deny).toBe(`endpoints_file ${FILE}: ${expected}`)
      expect(r.deny).not.toContain('test-key-x')
    }
  }

  // Empty models array is allowed
  f.files.set(FILE, JSON.stringify({ endpoints: [{ name: 'ok', base_url: 'https://p.example.invalid/v1', model: 'm', models: [] }] }))
  const emptyModels = await loadEndpointList({ ...NONE, endpointsFile: FILE }, f.deps)
  expect('endpoints' in emptyModels && emptyModels.endpoints[0]?.models).toEqual([])
})

test('AC4: api_key_file reads trimmed single-line ASCII key, checks bounds/missing/empty, skips read on CLI runner error', async () => {
  const keyPath = '/home/u/keys/k1'
  const f = fakeDeps()
  f.files.set(FILE, JSON.stringify({
    endpoints: [{ name: 'kf', base_url: 'https://p.example.invalid/v1', model: 'm', api_key_file: keyPath }],
  }))
  f.files.set(keyPath, '  !~key-val-123  \n')
  const ok = await loadEndpointList({ ...NONE, endpointsFile: FILE }, f.deps)
  expect('endpoints' in ok).toBe(true)
  if ('endpoints' in ok) {
    expect(ok.endpoints[0]!.apiKey).toBe('!~key-val-123')
    expect(ok.endpoints[0]!.apiKeyFile).toBe(keyPath)
  }

  // Max length boundary: 4096 visible ASCII passes, 4097 fails
  f.files.set(keyPath, '!'.repeat(4096) + '\n')
  const ok4096 = await loadEndpointList({ ...NONE, endpointsFile: FILE }, f.deps)
  expect('endpoints' in ok4096).toBe(true)

  for (const badContent of ['!'.repeat(4097), 'line1\nline2', 'has space', 'has\ttab', 'non-ascii-\u00e9']) {
    f.files.set(keyPath, badContent)
    const bad = await loadEndpointList({ ...NONE, endpointsFile: FILE }, f.deps)
    expect('deny' in bad).toBe(true)
    if ('deny' in bad) {
      expect(bad.deny).toBe(`endpoints_file ${FILE}: entry 1 (kf): api_key_file ${keyPath} does not hold a single-line key`)
      expect(bad.deny).not.toContain('line1')
      expect(bad.deny).not.toContain('has space')
    }
  }

  f.files.set(keyPath, '  \n\t ')
  const empty = await loadEndpointList({ ...NONE, endpointsFile: FILE }, f.deps)
  expect('deny' in empty && empty.deny).toBe(`endpoints_file ${FILE}: entry 1 (kf): api_key_file ${keyPath} is empty`)

  f.files.delete(keyPath)
  const missing = await loadEndpointList({ ...NONE, endpointsFile: FILE }, f.deps)
  expect('deny' in missing && missing.deny).toBe(`endpoints_file ${FILE}: entry 1 (kf): api_key_file ${keyPath} cannot be read`)

  // CLI runner with api_key_file rejects before reading the key file
  const reads: string[] = []
  const origRead = f.deps.readFile
  f.deps.readFile = async p => { reads.push(p); return origRead(p) }
  f.files.set(FILE, JSON.stringify({ endpoints: [{ name: 'oc', runner: 'opencode', model: 'm', api_key_file: keyPath }] }))
  const ocErr = await loadEndpointList({ ...NONE, endpointsFile: FILE }, f.deps)
  expect('deny' in ocErr && ocErr.deny).toContain('api_key_file is only for runner builtin')
  expect(reads).toEqual([FILE])
})

test('AC5 + D10 + D11: shared file loading, containment, forbidden fields, and explicit allowUnsandboxedRunners=false', async () => {
  const sharedDir = '/home/u/.config/mutualist'
  const sharedFile = sharedDir + '/endpoints.json'
  const insideKey = sharedDir + '/keys/a'
  const outsideKey = '/home/u/.ssh/token'
  const f = fakeDeps()
  f.deps.endpointsFileExists = async p => p === sharedFile
  f.files.set(insideKey, 'shared-k')
  f.files.set(outsideKey, 'ssh-tok')
  f.files.set(sharedFile, JSON.stringify({
    endpoints: [{ name: 'sh', base_url: 'https://p.example.invalid/v1', model: 'm', api_key_file: insideKey }],
  }))

  const loaded = await loadEndpointList({ ...CFG, allowUnsandboxedRunners: true, endpointsFile: '' }, f.deps, { configDir: sharedDir })
  expect('endpoints' in loaded).toBe(true)
  if ('endpoints' in loaded) {
    expect(loaded.endpointsFile).toEqual({ path: sharedFile, source: 'shared' })
    expect(loaded.endpoints[0]!.name).toBe('default')
    expect(loaded.endpoints[1]!.name).toBe('sh')
    expect(loaded.endpoints[1]!.apiKey).toBe('shared-k')
    expect(loaded.endpoints[1]!.allowUnsandboxedRunners).toBe(false)
  }

  // Setting endpointsFile overrides shared file and inherits allowUnsandboxedRunners=true + allows outside key file
  f.files.set(FILE, JSON.stringify({
    endpoints: [{ name: 'ext', base_url: 'https://q.example.invalid/v1', model: 'm', api_key_file: outsideKey }],
  }))
  const fromSetting = await loadEndpointList({ ...CFG, allowUnsandboxedRunners: true, endpointsFile: FILE }, f.deps, { configDir: sharedDir })
  expect('endpoints' in fromSetting).toBe(true)
  if ('endpoints' in fromSetting) {
    expect(fromSetting.endpointsFile).toEqual({ path: FILE, source: 'setting' })
    expect(fromSetting.endpoints[1]!.allowUnsandboxedRunners).toBe(true)
    expect(fromSetting.endpoints[1]!.apiKey).toBe('ssh-tok')
  }

  // Without configDir / endpointsFileExists / when false or rejecting -> Configure endpoint alone, source none
  for (const [ctx, existsFn] of [
    [undefined, async () => true],
    [{ configDir: sharedDir }, undefined],
    [{ configDir: sharedDir }, async () => false],
    [{ configDir: sharedDir }, async () => { throw new Error('EPERM') }],
  ] as const) {
    const g = fakeDeps()
    g.files.set(sharedFile, JSON.stringify({ endpoints: [{ name: 'sh', base_url: 'https://p.example.invalid/v1', model: 'm' }] }))
    if (existsFn) g.deps.endpointsFileExists = existsFn
    const res = await loadEndpointList({ ...CFG, endpointsFile: '' }, g.deps, ctx)
    expect('endpoints' in res).toBe(true)
    if ('endpoints' in res) {
      expect(res.endpointsFile).toEqual({ source: 'none' })
      expect(res.endpoints.map(e => e.name)).toEqual(['default'])
    }
  }

  // D10 outside / traversal / prefix collision; D11 command, args, allow_unsandboxed_runners: true
  const sharedBad: [Record<string, unknown>, string][] = [
    [{ name: 'sh', base_url: 'https://p.example.invalid/v1', model: 'm', api_key_file: outsideKey }, `api_key_file of the shared file must be inside ${sharedDir}`],
    [{ name: 'sh', base_url: 'https://p.example.invalid/v1', model: 'm', api_key_file: sharedDir + '/../.ssh/token' }, `api_key_file of the shared file must be inside ${sharedDir}`],
    [{ name: 'sh', base_url: 'https://p.example.invalid/v1', model: 'm', api_key_file: sharedDir + '-evil/k' }, `api_key_file of the shared file must be inside ${sharedDir}`],
    [{ name: 'sh', runner: 'opencode', model: 'm', command: '/usr/bin/oc' }, 'the shared file may not set command'],
    [{ name: 'sh', runner: 'opencode', model: 'm', args: ['--x'] }, 'the shared file may not set args'],
    [{ name: 'sh', runner: 'opencode', model: 'm', allow_unsandboxed_runners: true }, 'the shared file may not set allow_unsandboxed_runners'],
  ]
  for (const [entry, msg] of sharedBad) {
    f.files.set(sharedFile, JSON.stringify({ endpoints: [entry] }))
    const bad = await loadEndpointList({ ...NONE, endpointsFile: '' }, f.deps, { configDir: sharedDir + '/' })
    expect('deny' in bad && bad.deny).toBe(`endpoints_file ${sharedFile}: entry 1 (sh): ${msg}`)
  }

  // allow_unsandboxed_runners: false in shared file is permitted and stays false even with global true
  f.files.set(sharedFile, JSON.stringify({
    endpoints: [{ name: 'oc', runner: 'opencode', model: 'm', allow_unsandboxed_runners: false }],
  }))
  const okFalse = await loadEndpointList({ ...CFG, allowUnsandboxedRunners: true, endpointsFile: '' }, f.deps, { configDir: sharedDir })
  expect('endpoints' in okFalse).toBe(true)
  if ('endpoints' in okFalse) {
    expect(okFalse.endpoints[1]!.allowUnsandboxedRunners).toBe(false)
  }
})

test('AC2 + AC3: selectEndpoints picks named endpoint, model-matched endpoints in try order, or all', () => {
  const p: Endpoint = { name: 'p', baseUrl: 'https://p.example.invalid/v1', apiKey: '', model: 'm-p' }
  const q: Endpoint = { name: 'q', baseUrl: 'https://q.example.invalid/v1', apiKey: '', model: 'm-q', models: ['shared'] }
  const r: Endpoint = { name: 'r', baseUrl: 'https://r.example.invalid/v1', apiKey: '', model: 'shared' }
  const all = [p, q, r]
  expect(selectEndpoints(all, { endpoint: 'q', model: 'shared' })).toEqual([q])
  expect(selectEndpoints(all, { model: 'shared' })).toEqual([q, r])
  expect(selectEndpoints(all, { model: 'm-x' })).toEqual([p, q, r])
  expect(selectEndpoints(all, {})).toEqual([p, q, r])
})

test('AC7: buildToolDescription shows try order, models, [default], shared-file prefix, and preserves prefix on truncation', () => {
  const b: Endpoint = { name: 'b', baseUrl: 'https://b.example.invalid/v1', apiKey: 'sec-b', model: 'model-b', isDefault: true }
  const c: Endpoint = { name: 'c', baseUrl: 'https://c.example.invalid/v1', apiKey: '', model: 'model-c', models: ['x1', 'x2'], apiKeyFile: '/home/u/.config/mutualist/keys/c' }
  const desc = buildToolDescription(
    { ...NONE, apiKey: 'sec-cfg' },
    { endpoints: [b, c] },
    true,
    { defaultName: 'b', endpointsFile: { source: 'none' } },
  )
  const bStr = 'b (builtin, model-b) [default]'
  const cStr = 'c (builtin, model-c; also: x1, x2)'
  expect(desc).toContain('Configured endpoints (try order): ' + bStr + ', ' + cStr + '.')
  expect(desc.indexOf(bStr)).toBeLessThan(desc.indexOf(cStr))
  expect(desc).toContain('only that endpoint, no failover')
  expect(desc).not.toContain('sec-b')
  expect(desc).not.toContain('sec-cfg')
  expect(desc).not.toContain('/home/u/.config/mutualist/keys/c')

  const sharedP = '/home/u/.config/mutualist/endpoints.json'
  const sharedDesc = buildToolDescription(
    NONE,
    { endpoints: [b, c] },
    true,
    { defaultName: 'b', endpointsFile: { path: sharedP, source: 'shared' } },
  )
  expect(sharedDesc.startsWith(`Configured endpoints (try order; from the shared file ${sharedP}): `)).toBe(true)

  // Long shared list cut keeps prefix intact and cuts items with ...
  const many = Array.from({ length: 180 }, (_, i) => ({
    name: 'ep-' + i + '-long-name',
    baseUrl: 'https://p.example.invalid/v1',
    apiKey: '',
    model: 'vendor/model-' + i,
  }))
  const cutDesc = buildToolDescription(
    NONE,
    { endpoints: many },
    true,
    { endpointsFile: { path: sharedP, source: 'shared' } },
  )
  expect(cutDesc.length).toBeLessThanOrEqual(4096)
  expect(cutDesc.startsWith(`Configured endpoints (try order; from the shared file ${sharedP}): `)).toBe(true)
  expect(cutDesc.split(' Builtin runner tools')[0]!.endsWith('...')).toBe(true)

  // Shared deny keeps prefix and ends with ). (or ... when long)
  const denyDesc = buildToolDescription(
    NONE,
    { deny: 'bad file' },
    true,
    { endpointsFile: { path: sharedP, source: 'shared' } },
  )
  expect(denyDesc.startsWith(`Configured endpoints: none ready (from the shared file ${sharedP}: bad file).`)).toBe(true)

  // Very long shared path (> maxEp) still keeps safePrefix intact without cutting inside the shared file path
  const longSharedP = '/' + 'a'.repeat(2750) + '/endpoints.json'
  const longPrefixDesc = buildToolDescription(
    NONE,
    { endpoints: [{ name: 'b', baseUrl: 'https://b.example.invalid/v1', apiKey: '', model: 'm' }] },
    true,
    { endpointsFile: { path: longSharedP, source: 'shared' } },
  )
  expect(longPrefixDesc.length).toBeLessThanOrEqual(4096)
  expect(longPrefixDesc.startsWith(`Configured endpoints (try order; from the shared file ${longSharedP}): ...`)).toBe(true)
})

test('AC2 (MUT-05): neutral PluginContext and buildToolDescription contain no Claude Code words; hostText supplies Claude Code text', async () => {
  const f = fakeDeps()
  const rCtx = await loadEndpoints(NONE, f.deps, { pluginId: 'mutualist@inline', pluginRoot: '/p' })
  expect('deny' in rCtx).toBe(true)
  if ('deny' in rCtx) {
    noHostWords(rCtx.deny)
    expect(rCtx.deny).toBe('no endpoint configured for mutualist@inline: set base_url and model in settings, or endpoints_file [root: /p]')
  }

  const rNone = await loadEndpoints(NONE, f.deps)
  expect('deny' in rNone).toBe(true)
  if ('deny' in rNone) {
    noHostWords(rNone.deny)
    expect(rNone.deny).toBe('no endpoint configured: set base_url and model in settings, or endpoints_file')
  }

  const rHost = await loadEndpoints(NONE, f.deps, {
    pluginId: 'mutualist@inline',
    pluginRoot: '/p',
    hostText: { settingsName: '/config', noEndpointHint: ' (X)' },
  })
  expect('deny' in rHost && rHost.deny).toBe(
    'no endpoint configured for mutualist@inline: set base_url and model in /config, or endpoints_file (X) [root: /p]',
  )

  const listed = await loadEndpointList(CFG, f.deps)
  const denied = await loadEndpointList(NONE, f.deps, { pluginId: 'mutualist@inline' })
  for (const mode of [true, false, { usesHostTools: true, availableHostTools: ['Read', 'Bash'] }] as const) {
    noHostWords(buildToolDescription(CFG, listed, mode))
    noHostWords(buildToolDescription(NONE, denied, mode))
  }
  const portableDesc = buildToolDescription(CFG, listed, false)
  expect(portableDesc).toContain('plus grep and glob when the host can list folders, stat files and resolve real paths')
  expect(portableDesc).toContain('grep and glob search only inside write_root')
})

test('MUT-06 (D21): discoverContextTokens probes /models, falls back to /models/<id>, respects TTL, and skips non-builtin', async () => {
  clearDiscoveredContextTokens()
  const f = fakeDeps()
  let now = 1000
  const clock = async () => now
  const ep: Endpoint = { name: 'a', baseUrl: 'https://a.example.invalid/v1/', apiKey: 'key-1', model: 'vendor/m1' }

  // Non-builtin and missing baseUrl return undefined without fetch
  expect(await discoverContextTokens(f.deps, clock, { ...ep, runner: 'opencode' })).toBeUndefined()
  expect(await discoverContextTokens(f.deps, clock, { ...ep, baseUrl: '' })).toBeUndefined()
  expect(f.requests).toHaveLength(0)

  // /models lacks vendor/m1 -> falls back to /models/vendor%2Fm1
  f.replies.push(
    { status: 200, ok: true, headers: {}, text: JSON.stringify({ data: [{ id: 'other', context_length: 4096 }] }) },
    { status: 200, ok: true, headers: {}, text: JSON.stringify({ id: 'vendor/m1', n_ctx: 16384 }) },
  )
  expect(await discoverContextTokens(f.deps, clock, ep)).toBe(16384)
  expect(f.requests.map(r => r.url)).toEqual([
    'https://a.example.invalid/v1/models',
    'https://a.example.invalid/v1/models/vendor%2Fm1',
  ])
  expect(f.requests[0]!.init.headers.authorization).toBe('Bearer key-1')

  // Within TTL returns cached value without refetch
  now += 1000
  expect(await discoverContextTokens(f.deps, clock, ep)).toBe(16384)
  expect(f.requests).toHaveLength(2)

  // Failed attempt respects TTL then retries after DISCOVERY_RETRY_TTL_MS
  const ep2: Endpoint = { name: 'b', baseUrl: 'https://b.example.invalid/v1', apiKey: '', model: 'm2' }
  f.replies.push({ status: 500, ok: false, headers: {}, text: 'err' })
  expect(await discoverContextTokens(f.deps, clock, ep2)).toBeUndefined()
  expect(f.requests).toHaveLength(3)
  now += 60_000
  expect(await discoverContextTokens(f.deps, clock, ep2)).toBeUndefined()
  expect(f.requests).toHaveLength(3)
  now += DISCOVERY_RETRY_TTL_MS
  f.replies.push({ status: 200, ok: true, headers: {}, text: JSON.stringify({ data: [{ id: 'm2', context_length: 32768 }] }) })
  expect(await discoverContextTokens(f.deps, clock, ep2)).toBe(32768)
  expect(f.requests).toHaveLength(4)
  clearDiscoveredContextTokens()
})

// ---- the description guard (integration): the final slice to 4096 characters cannot fail a length test, so these look at what is kept ----

const DESC_MODES = [
  ['portable', false],
  ['host tools, all', true],
  ['host tools, Read and Bash only', { usesHostTools: true, availableHostTools: ['Read', 'Bash'] }],
  ['host tools, none of the optional ones', { usesHostTools: true, availableHostTools: ['Read', 'Edit', 'Write', 'Bash'] }],
] as const
// The input names of the `Inputs:` segment: its top-level text (parenthesized parts cut out) up to the `endpoint (optional)` clause,
// minus the few prose words of the shared "builtin runner only, first call only" clause and of "goes into the system prompt". A name that only occurs inside a
// parenthesis of another input (cwd in "default cwd", mode in "write mode") does not count.
function inputNamesOf(desc: string): string[] {
  const seg = desc.slice(desc.indexOf('Inputs: ') + 'Inputs: '.length, desc.indexOf(' endpoint (optional)'))
  let depth = 0
  let top = ''
  for (const ch of seg) {
    if (ch === '(') depth++
    else if (ch === ')') depth--
    else if (depth === 0) top += ch
  }
  const prose = new Set(['and', 'builtin', 'runner', 'only', 'first', 'call'])
  const names = (top.replace('goes into the system prompt', '').match(/[A-Za-z_]+/g) ?? []).filter(w => !prose.has(w))
  return desc.includes(' endpoint (optional)') ? [...names, 'endpoint'] : names
}
// Whole clauses that the shortening reworded: the status list, the hooks write-mode and permission clause, the file-changed notice,
// the write_root bound of report_path and the report_written sentence.
const PINNED_CLAUSES = [
  'status done, needs_input (answer with mutualist_id), incomplete (continue with mutualist_id) or verify_failed (verify still fails).',
  'hooks ("off" default | "repo": repo PreToolUse/PostToolUse hooks for Edit, Write, Bash; write mode, asks permission once, fixed at start; no effect with opencode and pi)',
  'Edit/Write results note a later change of the file: read it again.',
  'report_path (Markdown report in write_root: result, files_changed, verify, diffs; written on done, verify_failed or incomplete)',
  'report_written is false when not written (needs_input, or see warnings).',
]
const TAIL_END = 'hooks from user settings or plugins.'
const INPUT_NAMES = [...Object.keys(INPUT_SCHEMA.properties), 'standing_prompt']
const RESULT_NAMES = ['verify_failed', 'verify_attempts', 'report_written', 'hooks_run', 'instructions_loaded { entries, total_tokens }', 'files_changed_scope', 'retry_after_s']
const epsOf = (n: number, fancy: boolean): Endpoint[] => Array.from({ length: n }, (_, i) => fancy
  ? { name: `endpoint-${i}`, baseUrl: 'https://p.example.invalid/v1', apiKey: '', model: `vendor/model-name-${i}`, models: [`vendor/alt-a-${i}`, `vendor/alt-b-${i}`] }
  : { name: `ep-${i}-very-long-name`, baseUrl: 'https://p.example.invalid/v1', apiKey: '', model: `vendor/very-long-model-${i}`, runner: 'opencode' as const })

test('the description keeps the whole tail (last sentence, every input and result name) however many endpoints are listed, for every host-tools variant', () => {
  for (const [label, mode] of DESC_MODES) {
    for (const n of [1, 16, 200]) {
      const d = buildToolDescription(NONE, { endpoints: epsOf(n, false) }, mode)
      expect(d.length).toBeLessThanOrEqual(4096)
      expect(d.endsWith(TAIL_END)).toBe(true)
      expect(inputNamesOf(d).sort()).toEqual([...INPUT_NAMES].sort())
      for (const clause of PINNED_CLAUSES) expect(d.includes(clause)).toBe(true)
      for (const name of RESULT_NAMES) expect(d.includes(name)).toBe(true)
      for (const phrase of ['no effect with opencode and pi', 'builtin runner only, first call only', 'Not supported from Claude Code hooks']) expect(d.includes(phrase)).toBe(true)
      if (label === 'portable') expect(d.includes('grep and glob search only inside write_root')).toBe(true)
    }
  }
})

test('the description names every one of 16 endpoints of about 80 characters, with models and alternatives, in every host-tools variant', () => {
  const eps = epsOf(16, true)
  const item = (e: Endpoint, i: number) => `${e.name} (builtin, ${e.model}; also: ${e.models!.join(', ')})`
  expect(item(eps[10]!, 10).length).toBeGreaterThanOrEqual(78)
  for (const [, mode] of DESC_MODES) {
    const d = buildToolDescription(NONE, { endpoints: eps }, mode)
    expect(d.length).toBeLessThanOrEqual(4096)
    expect(d.startsWith('Configured endpoints (try order): ' + eps.map(item).join(', ') + '. ')).toBe(true)
    expect(d.endsWith(TAIL_END)).toBe(true)
  }
  // the room for the list: with many endpoints the list is cut, but not shorter than 1400 characters
  const d = buildToolDescription(NONE, { endpoints: epsOf(200, true) }, true)
  expect(d.split(' Builtin runner tools')[0]!.length).toBeGreaterThanOrEqual(1400)
})

test('the verify text of the input schema says the command runs after the final answer and decides between done and verify_failed', () => {
  const v = INPUT_SCHEMA.properties.verify.description
  expect(v).toContain("after the model's final answer")
  expect(v).toContain('a non-zero exit starts a repair round (see verify_retries)')
  expect(v).toContain('the status is done or verify_failed')
  expect(v).not.toContain('after done')
})
