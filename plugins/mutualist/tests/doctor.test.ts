import { expect, test } from 'claude-code/testing'
import { runDoctor } from '../core/doctor'
import { clearDiscoveredContextTokens, getDiscoveredContextTokens, setDiscoveredContextTokens } from '../core/endpoints'
import type { Settings } from '../core/contract'
import { fakeDeps } from './fake-deps'

const KEY_A = 'secret-doctor-key-aaa'
const KEY_B = 'secret-doctor-key-bbb'

test('AC6 (P2.4): runDoctor reports plugin info, endpoint reachability, models, probe_model, tools, and zero keys', async () => {
  const f = fakeDeps()
  const FILE = '/home/u/ep.json'
  f.files.set(FILE, JSON.stringify({
    endpoints: [
      { name: 'backup', base_url: 'https://b.example.invalid/v1', model: 'model-b', api_key: KEY_B },
      { name: 'oc', runner: 'opencode', model: 'oc-model' },
    ],
  }))
  const settings: Settings = {
    baseUrl: 'https://a.example.invalid/v1',
    apiKey: KEY_A,
    model: 'model-a',
    endpointsFile: FILE,
  }

  f.replies.push(
    { status: 200, ok: true, headers: {}, text: JSON.stringify({ data: [{ id: 'model-a' }, { id: 'model-a2' }] }) },
    { status: 404, ok: false, headers: {}, text: 'not found' },
    { status: 200, ok: true, headers: {}, text: JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }] }) },
    { status: 503, ok: false, headers: {}, text: 'bad key ' + KEY_B },
  )
  f.deps.execArgv = async argv => {
    expect(argv).toEqual(['opencode', '--version'])
    return { exitCode: 0, stdout: 'opencode 1.0.0', stderr: '' }
  }

  const report = await runDoctor(
    { probe_model: true },
    settings,
    f.deps,
    { pluginId: 'mutualist@mutualist-local', pluginRoot: '/plugins/mutualist' },
    {
      version: '0.2.0',
      availableTools: ['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash', 'ask_caller'],
      permissionSample: {
        Read: { decision: 'allow' },
        Edit: { decision: 'allow' },
        Bash: { decision: 'ask', reason: 'confirmation needed' },
      },
    },
  )

  const raw = JSON.stringify(report)
  expect(raw).not.toContain(KEY_A)
  expect(raw).not.toContain(KEY_B)
  expect(report.plugin_id).toBe('mutualist@mutualist-local')
  expect(report.version).toBe('0.2.0')
  expect(report.plugin_root).toBe('/plugins/mutualist')
  expect(report.data_dir).toBe('/data')
  expect(report.available_tools).toContain('Read')
  expect(report.permission_sample.Bash).toEqual({ decision: 'ask', reason: 'confirmation needed' })
  expect(report.endpoints).toHaveLength(3)

  expect(report.endpoints[0]).toMatchObject({
    name: 'default',
    runner: 'builtin',
    model: 'model-a',
    base_url_host: 'a.example.invalid',
    reachable: true,
    model_probed: true,
    models_count: 2,
    sample_models: ['model-a', 'model-a2'],
    context_tokens: 32768,
    context_tokens_source: 'default',
    probe_ok: true,
  })
  expect(report.endpoints[0]!.reachable_note).toContain('probe')
  expect(report.missing_required_tools).toEqual({ read_only: [], write: [] })
  expect(report.missing_optional_tools).toEqual([])
  expect(report.endpoints[1]).toMatchObject({
    name: 'backup',
    runner: 'builtin',
    model: 'model-b',
    base_url_host: 'b.example.invalid',
    reachable: false,
    model_probed: false,
    context_tokens: 32768,
    context_tokens_source: 'default',
  })
  expect(report.endpoints[1]!.error).toContain('[redacted]')
  expect(report.endpoints[2]).toMatchObject({
    name: 'oc',
    runner: 'opencode',
    model: 'oc-model',
    reachable: true,
    model_probed: false,
  })
  expect(f.requests[0]!.init.method).toBe('GET')
  expect(f.requests[0]!.url).toBe('https://a.example.invalid/v1/models')
  expect(f.requests[1]!.url).toBe('https://a.example.invalid/v1/models/model-a')
  expect(f.requests[2]!.init.method).toBe('POST')
  expect(JSON.parse(f.requests[2]!.init.body!).max_tokens).toBe(1)
})

test('AC6 (P2.4): runDoctor reports config_error cleanly without throwing when no endpoint is configured', async () => {
  const f = fakeDeps()
  const report = await runDoctor(
    {},
    { baseUrl: '', apiKey: KEY_A, model: '' },
    f.deps,
    { pluginId: 'mutualist@inline', pluginRoot: '/checkout/plugins/mutualist' },
    {
      version: '0.2.0',
      availableTools: ['Read', 'Grep', 'Glob', 'ask_caller'],
      permissionSample: {
        Read: { decision: 'allow' },
        Edit: { decision: 'deny', reason: 'readonly' },
        Bash: { decision: 'ask' },
      },
    },
  )
  expect(report.plugin_id).toBe('mutualist@inline')
  expect(report.endpoints).toEqual([])
  expect(report.config_error).toContain('mutualist@inline')
  expect(JSON.stringify(report)).not.toContain(KEY_A)
})

test('AC6 + AC8: runDoctor reports missing_required_tools / missing_optional_tools, discovers context_tokens from /models, and gates runner --version', async () => {
  clearDiscoveredContextTokens()
  const f = fakeDeps()
  const FILE = '/home/u/ep-doc.json'
  f.files.set(FILE, JSON.stringify({
    endpoints: [
      { name: 'oc', runner: 'opencode', model: 'oc-model' },
    ],
  }))
  f.replies.push({
    status: 200,
    ok: true,
    headers: {},
    text: JSON.stringify({ data: [{ id: 'model-a', max_model_len: 65536 }] }),
  })
  let spawned = false
  f.deps.execArgv = async () => {
    spawned = true
    return { exitCode: 0, stdout: '1.0.0', stderr: '' }
  }
  f.deps.checkRunnerPermission = async () => ({ allowed: false, reason: 'headless ask denied' })

  const report = await runDoctor(
    {},
    { baseUrl: 'https://a.example.invalid/v1', apiKey: '', model: 'model-a', endpointsFile: FILE },
    f.deps,
    { pluginId: 'mutualist@local' },
    {
      version: '0.3.0',
      availableTools: ['Edit', 'Write', 'ask_caller'],
      permissionSample: {
        Read: { decision: 'allow', sample: '/work/.mutualist-probe' },
        Edit: { decision: 'allow', sample: '/work/.mutualist-probe' },
        Bash: { decision: 'ask', sample: "python3 -c 'print(1)'" },
      },
    },
  )

  expect(spawned).toBe(false)
  expect(report.endpoints[0]!.context_tokens).toBe(65536)
  expect(getDiscoveredContextTokens('https://a.example.invalid/v1', 'model-a')).toBe(65536)
  expect(report.endpoints[1]!.reachable).toBe(false)
  expect(report.endpoints[1]!.error).toContain('permission_denied')
  expect(report.missing_required_tools).toEqual({
    read_only: ['Read'],
    write: ['Read', 'Bash'],
  })
  expect(report.missing_optional_tools).toEqual(['Grep', 'Glob'])
  clearDiscoveredContextTokens()
})

test('AC2 (F2): runDoctor surfaces runner_version on success, sandbox_unavailable when sandbox is off, and permission_denied from execArgv', async () => {
  const f = fakeDeps()
  const FILE = '/home/u/ep-doc2.json'
  f.files.set(FILE, JSON.stringify({
    endpoints: [
      { name: 'oc_off', runner: 'opencode', model: 'm1' },
      { name: 'oc_on', runner: 'opencode', model: 'm2', allow_unsandboxed_runners: true },
      { name: 'pi_denied', runner: 'pi', model: 'm3', allow_unsandboxed_runners: true },
    ],
  }))
  const seenOpts: (boolean | undefined)[] = []
  f.deps.execArgv = async (argv, opts) => {
    seenOpts.push(opts.allowUnsandboxed)
    if (argv[0] === 'opencode' && !opts.allowUnsandboxed) {
      return { exitCode: -1, stdout: '', stderr: 'sandbox_unavailable: the sandbox is off or not available in this session', spawnError: true, sandboxUnavailable: true }
    }
    if (argv[0] === 'opencode' && opts.allowUnsandboxed) {
      return { exitCode: 0, stdout: 'opencode 1.18.15\n', stderr: '', ranUnsandboxed: true }
    }
    return { exitCode: -1, stdout: '', stderr: 'error: runner pi denied by user', spawnError: true, permissionDenied: true }
  }

  const report = await runDoctor(
    {},
    { baseUrl: '', apiKey: '', model: '', endpointsFile: FILE },
    f.deps,
    { pluginId: 'mutualist@local' },
    {
      version: '0.5.0',
      availableTools: ['Read', 'ask_caller'],
      permissionSample: { Read: { decision: 'allow' }, Edit: { decision: 'allow' }, Bash: { decision: 'ask' } },
    },
  )
  expect(seenOpts).toEqual([undefined, true, true])
  expect(report.endpoints[0]).toMatchObject({ name: 'oc_off', reachable: false, model_probed: false })
  expect(report.endpoints[0]!.error).toContain('the sandbox is off or not available in this session')
  expect(report.endpoints[1]).toMatchObject({ name: 'oc_on', reachable: true, runner_version: 'opencode 1.18.15', model_probed: false })
  expect(report.endpoints[1]!.warnings?.some(w => w.includes('without a sandbox'))).toBe(true)
  expect(report.endpoints[2]).toMatchObject({ name: 'pi_denied', reachable: false, model_probed: false })
  expect(report.endpoints[2]!.error).toContain('permission_denied')
})

test('AC4 + G12: Doctor probes GET /models/<id> when list lacks context field, explains reachable without probe_model, and reports configured/discovered/disabled sources', async () => {
  clearDiscoveredContextTokens()
  const f = fakeDeps()
  const FILE = '/home/u/ep-doc-ctx.json'
  f.files.set(FILE, JSON.stringify({
    endpoints: [
      { name: 'cfg', base_url: 'https://cfg.example.invalid/v1', model: 'm-cfg', context_tokens: 65536 },
      { name: 'dis', base_url: 'https://dis.example.invalid/v1', model: 'm-dis', context_tokens: -1 },
    ],
  }))
  f.replies.push(
    { status: 200, ok: true, headers: {}, text: JSON.stringify({ data: [{ id: 'vendor/m-one' }] }) },
    { status: 200, ok: true, headers: {}, text: JSON.stringify({ id: 'vendor/m-one', n_ctx: 8192, meta: { n_ctx_train: 262144 } }) },
    { status: 200, ok: true, headers: {}, text: JSON.stringify({ data: [{ id: 'm-cfg' }] }) },
    { status: 404, ok: false, headers: {}, text: 'no single' },
    { status: 200, ok: true, headers: {}, text: JSON.stringify({ data: [{ id: 'm-dis' }] }) },
    { status: 404, ok: false, headers: {}, text: 'no single' },
  )
  const report = await runDoctor(
    { probe_model: false },
    { baseUrl: 'https://one.example.invalid/v1', apiKey: '', model: 'vendor/m-one', endpointsFile: FILE },
    f.deps,
    { pluginId: 'mutualist@local' },
    {
      version: '0.5.0',
      availableTools: ['Read', 'ask_caller'],
      permissionSample: { Read: { decision: 'allow' }, Edit: { decision: 'allow' }, Bash: { decision: 'allow' } },
    },
  )
  expect(report.endpoints[0]).toMatchObject({
    name: 'default',
    reachable: true,
    model_probed: false,
    context_tokens: 8192,
    context_tokens_source: 'discovered',
  })
  expect(report.endpoints[0]!.reachable_note).toContain('model itself was not probed')
  expect(report.endpoints[1]).toMatchObject({
    name: 'cfg',
    model_probed: false,
    context_tokens: 65536,
    context_tokens_source: 'configured',
  })
  expect(report.endpoints[2]).toMatchObject({
    name: 'dis',
    model_probed: false,
    context_tokens_source: 'disabled',
  })
  expect(report.endpoints[2]!.context_tokens).toBeUndefined()
  expect(f.requests[1]!.url).toBe('https://one.example.invalid/v1/models/vendor%2Fm-one')
  expect(getDiscoveredContextTokens('https://one.example.invalid/v1', 'vendor/m-one')).toBe(8192)
  clearDiscoveredContextTokens()
})

test('N9 (r8 A2): a window lowered from an HTTP 400 is reported as server_limit, below both a discovered and a configured window', async () => {
  clearDiscoveredContextTokens()
  const f = fakeDeps()
  const settings: Settings = { baseUrl: 'https://a.example.invalid/v1', apiKey: KEY_A, model: 'model-a' }
  setDiscoveredContextTokens(settings.baseUrl, 'model-a', 8192, Date.now(), { lowered: true })
  f.replies.push({ status: 200, ok: true, headers: {}, text: JSON.stringify({ data: [{ id: 'model-a', context_length: 262144 }] }) })
  const report = await runDoctor({}, settings, f.deps, { pluginId: 'p', pluginRoot: '/p' }, { version: 'x', availableTools: [], permissionSample: {} })
  expect(report.endpoints[0]).toMatchObject({ context_tokens: 8192, context_tokens_source: 'server_limit' })
  f.replies.push({ status: 200, ok: true, headers: {}, text: JSON.stringify({ data: [{ id: 'model-a' }] }) }, { status: 404, ok: false, headers: {}, text: '' })
  const rep2 = await runDoctor({}, { ...settings, contextTokens: 65536 }, f.deps, { pluginId: 'p', pluginRoot: '/p' }, { version: 'x', availableTools: [], permissionSample: {} })
  expect(rep2.endpoints[0]).toMatchObject({ context_tokens: 8192, context_tokens_source: 'server_limit' })
  clearDiscoveredContextTokens()
})

test('F7 (r8 A3): probe_model: true on an unreachable endpoint says the probe was skipped, not "pass probe_model"', async () => {
  for (const r of [{ status: 401, ok: false, headers: {}, text: 'unauthorized' }, new Error('connect ECONNREFUSED')]) {
    const f = fakeDeps()
    f.replies.push(r)
    const report = await runDoctor({ probe_model: true }, { baseUrl: 'https://a.example.invalid/v1', apiKey: KEY_A, model: 'model-a' }, f.deps,
      { pluginId: 'mutualist@mutualist-local', pluginRoot: '/plugins/mutualist' }, { version: '0.6.0', availableTools: ['Read'], permissionSample: {} })
    expect(report.endpoints[0]).toMatchObject({ reachable: false, model_probed: false })
    expect(report.endpoints[0]!.reachable_note).toBe('reachable reflects GET /models only; the model probe (probe_model: true) was skipped because GET /models failed')
    expect(f.requests).toHaveLength(1)
  }
  // without probe_model the old hint stays
  const g = fakeDeps()
  g.replies.push({ status: 401, ok: false, headers: {}, text: 'unauthorized' })
  const rg = await runDoctor({}, { baseUrl: 'https://a.example.invalid/v1', apiKey: KEY_A, model: 'model-a' }, g.deps,
    { pluginId: 'mutualist@mutualist-local', pluginRoot: '/plugins/mutualist' }, { version: '0.6.0', availableTools: ['Read'], permissionSample: {} })
  expect(rg.endpoints[0]!.reachable_note).toContain('pass probe_model: true')
})

test('D2: an endpoints_file entry without context_tokens discovers its own window, never the default endpoint\'s configured one', async () => {
  clearDiscoveredContextTokens()
  const f = fakeDeps()
  const FILE = '/cfg/ep-doc-win.json'
  f.files.set(FILE, JSON.stringify({
    endpoints: [
      { name: 'second', base_url: 'https://two.example.invalid/v1', model: 'm-two' },
      { name: 'own', base_url: 'https://own.example.invalid/v1', model: 'm-own', context_tokens: 65536 },
      { name: 'none', base_url: 'https://none.example.invalid/v1', model: 'm-none' },
    ],
  }))
  const settings: Settings = { baseUrl: 'https://one.example.invalid/v1', apiKey: '', model: 'm-one', contextTokens: 32768, endpointsFile: FILE }
  const ok = (data: unknown) => ({ status: 200, ok: true, headers: {}, text: JSON.stringify({ data }) })
  f.replies.push(
    ok([{ id: 'm-one', context_length: 32768 }]),
    ok([{ id: 'm-two', context_length: 131072 }]),
    ok([{ id: 'm-own', context_length: 262144 }]),
    ok([{ id: 'm-none' }]),
    { status: 404, ok: false, headers: {}, text: 'not found' },
  )
  const report = await runDoctor({}, settings, f.deps, { pluginId: 'p', pluginRoot: '/p' }, { version: 'x', availableTools: [], permissionSample: {} })
  expect(report.endpoints.map(e => e.name)).toEqual(['default', 'second', 'own', 'none'])
  expect(report.endpoints[0]).toMatchObject({ context_tokens: 32768, context_tokens_source: 'configured' })
  expect(report.endpoints[1]).toMatchObject({ context_tokens: 131072, context_tokens_source: 'discovered' })
  expect(report.endpoints[2]).toMatchObject({ context_tokens: 65536, context_tokens_source: 'configured' })
  expect(report.endpoints[3]).toMatchObject({ context_tokens: 32768, context_tokens_source: 'default' })
  clearDiscoveredContextTokens()
})

test('AC7: runDoctor reports order, is_default, key_configured, model_listed, endpoints_file, and handles endpoint filter', async () => {
  clearDiscoveredContextTokens()
  const f = fakeDeps()
  const FILE = '/home/u/doc-order.json'
  const KEY_FILE = '/home/u/keys/b'
  f.files.set(KEY_FILE, '  key-b-doc\n')
  f.files.set(FILE, JSON.stringify({
    endpoints: [
      { name: 'b', base_url: 'https://b.example.invalid/v1', model: 'model-b', default: true, api_key_file: KEY_FILE },
      { name: 'c', base_url: 'https://c.example.invalid/v1', model: 'model-c' },
    ],
  }))
  const settings: Settings = { baseUrl: 'https://a.example.invalid/v1', apiKey: KEY_A, model: 'model-a', endpointsFile: FILE }
  // Try order: b, c, default
  f.replies.push(
    { status: 200, ok: true, headers: {}, text: JSON.stringify({ data: [{ id: 'model-b' }] }) },
    { status: 404, ok: false, headers: {}, text: 'no single' },
    { status: 200, ok: true, headers: {}, text: JSON.stringify({ data: [{ id: 'other' }] }) },
    { status: 404, ok: false, headers: {}, text: 'no single' },
    { status: 404, ok: false, headers: {}, text: 'down' },
  )
  const report = await runDoctor(
    {},
    settings,
    f.deps,
    { pluginId: 'mutualist@local' },
    { version: '0.7.0', availableTools: ['Read'], permissionSample: { Read: { decision: 'allow' }, Edit: { decision: 'allow' }, Bash: { decision: 'allow' } } },
  )
  const raw = JSON.stringify(report)
  expect(raw).not.toContain(KEY_A)
  expect(raw).not.toContain('key-b-doc')
  expect(report.endpoints_file).toEqual({ path: FILE, source: 'setting' })
  expect(report.endpoints.map(e => e.name)).toEqual(['b', 'c', 'default'])
  expect(report.endpoints[0]).toMatchObject({ name: 'b', order: 1, is_default: true, key_configured: true, model_listed: true })
  expect(report.endpoints[1]).toMatchObject({ name: 'c', order: 2, is_default: false, key_configured: false, model_listed: false })
  expect(report.endpoints[2]).toMatchObject({ name: 'default', order: 3, is_default: false, key_configured: true, model_listed: null })

  // Filter endpoint: 'c' probes only c and preserves order: 2
  f.requests.length = 0
  f.replies.push(
    { status: 200, ok: true, headers: {}, text: JSON.stringify({ data: [{ id: 'other' }] }) },
    { status: 404, ok: false, headers: {}, text: 'no single' },
  )
  const onlyC = await runDoctor(
    { endpoint: 'c' },
    settings,
    f.deps,
    { pluginId: 'mutualist@local' },
    { version: '0.7.0', availableTools: ['Read'], permissionSample: { Read: { decision: 'allow' }, Edit: { decision: 'allow' }, Bash: { decision: 'allow' } } },
  )
  expect(onlyC.config_error).toBeUndefined()
  expect(onlyC.endpoints).toHaveLength(1)
  expect(onlyC.endpoints[0]).toMatchObject({ name: 'c', order: 2, is_default: false, key_configured: false, model_listed: false })
  expect(f.requests.map(q => q.url)).toEqual(['https://c.example.invalid/v1/models', 'https://c.example.invalid/v1/models/model-c'])

  // Filter unknown endpoint: config_error with no probe
  f.requests.length = 0
  const unk = await runDoctor(
    { endpoint: 'zzz' },
    settings,
    f.deps,
    { pluginId: 'mutualist@local' },
    { version: '0.7.0', availableTools: ['Read'], permissionSample: { Read: { decision: 'allow' }, Edit: { decision: 'allow' }, Bash: { decision: 'allow' } } },
  )
  expect(unk.config_error).toBe('endpoint zzz is not configured; configured endpoints: b, c, default')
  expect(unk.endpoints).toEqual([])
  expect(unk.endpoints_file).toEqual({ path: FILE, source: 'setting' })
  expect(f.requests).toHaveLength(0)

  // Shared file and none source, including on config_error; CLI runner keeps model_listed: null
  const sharedPath = '/home/u/.config/mutualist/endpoints.json'
  const g = fakeDeps()
  g.files.set(sharedPath, JSON.stringify({ endpoints: [{ name: 'oc', runner: 'opencode', model: 'oc-m' }] }))
  g.deps.endpointsFileExists = async p => p === sharedPath
  g.deps.checkRunnerPermission = async () => ({ allowed: false, reason: 'denied' })
  const sharedDoc = await runDoctor(
    {},
    { baseUrl: '', apiKey: '', model: '' },
    g.deps,
    { pluginId: 'mutualist@local', configDir: '/home/u/.config/mutualist' },
    { version: '0.7.0', availableTools: ['Read'], permissionSample: { Read: { decision: 'allow' }, Edit: { decision: 'allow' }, Bash: { decision: 'allow' } } },
  )
  expect(sharedDoc.endpoints_file).toEqual({ path: sharedPath, source: 'shared' })
  expect(sharedDoc.endpoints[0]).toMatchObject({ name: 'oc', order: 1, is_default: false, key_configured: false, model_listed: null })

  // Load deny wins over endpoint filter and still includes endpoints_file
  g.files.set(sharedPath, '{bad json')
  const badSharedDoc = await runDoctor(
    { endpoint: 'zzz' },
    { baseUrl: '', apiKey: '', model: '' },
    g.deps,
    { pluginId: 'mutualist@local', configDir: '/home/u/.config/mutualist' },
    { version: '0.7.0', availableTools: ['Read'], permissionSample: { Read: { decision: 'allow' }, Edit: { decision: 'allow' }, Bash: { decision: 'allow' } } },
  )
  expect(badSharedDoc.config_error).toContain('not valid JSON')
  expect(badSharedDoc.endpoints_file).toEqual({ path: sharedPath, source: 'shared' })

  const noneErrDoc = await runDoctor(
    {},
    { baseUrl: '', apiKey: '', model: '' },
    fakeDeps().deps,
    { pluginId: 'mutualist@local' },
    { version: '0.7.0', availableTools: ['Read'], permissionSample: { Read: { decision: 'allow' }, Edit: { decision: 'allow' }, Bash: { decision: 'allow' } } },
  )
  expect(noneErrDoc.config_error).toContain('no endpoint configured')
  expect(noneErrDoc.endpoints_file).toEqual({ source: 'none' })
  clearDiscoveredContextTokens()
})

test('MUT-06 (D22): runDoctor with portable: true uses portable toolSchemas and leaves missing tool lists empty', async () => {
  const f = fakeDeps()
  f.deps.listDir = async () => []
  f.deps.statFile = async () => ({ kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: '/work' })
  f.deps.realPath = async p => p
  f.deps.shellRefusal = 'mutualist: shell commands are off'
  f.replies.push({ status: 404, ok: false, headers: {}, text: '' })

  const settings: Settings = { baseUrl: 'https://a.example.invalid/v1', apiKey: '', model: 'model-a' }
  const report = await runDoctor(
    {},
    settings,
    f.deps,
    { pluginId: 'mutualist', pluginRoot: '/plugins/mutualist' },
    {
      version: '0.8.0',
      availableTools: [],
      portable: true,
      permissionSample: {
        Read: { decision: 'allow' },
        Edit: { decision: 'deny', reason: 'allow_write' },
        Bash: { decision: 'deny', reason: 'allow_shell' },
      },
    },
  )

  expect(report.available_tools.slice().sort()).toEqual([
    'ask_caller', 'edit_file', 'glob', 'grep', 'read_file', 'write_file',
  ])
  expect(report.missing_required_tools).toEqual({ read_only: [], write: [] })
  expect(report.missing_optional_tools).toEqual([])

  // Without shellRefusal, shell is included
  delete f.deps.shellRefusal
  f.replies.push({ status: 404, ok: false, headers: {}, text: '' })
  const withShell = await runDoctor(
    {},
    settings,
    f.deps,
    { pluginId: 'mutualist', pluginRoot: '/plugins/mutualist' },
    {
      version: '0.8.0',
      availableTools: [],
      portable: true,
      permissionSample: {
        Read: { decision: 'allow' },
        Edit: { decision: 'allow' },
        Bash: { decision: 'allow' },
      },
    },
  )
  expect(withShell.available_tools).toContain('shell')
  expect(withShell.missing_required_tools).toEqual({ read_only: [], write: [] })
  expect(withShell.missing_optional_tools).toEqual([])
})
