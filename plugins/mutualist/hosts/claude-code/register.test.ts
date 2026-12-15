// Adapter tests that need no model loop: registration (AC3), option loading (AC1), and the adapter's own denies.
import { expect, test } from 'claude-code/testing'
import { DOCTOR_INPUT_SCHEMA, DOCTOR_TOOL_NAME, INPUT_SCHEMA, TOOL_NAME } from '../../core/contract'
import { MUTUALIST_VERSION } from '../../core/version'
import { claudeCodeHostText } from './register'
import { BASE, DATA, KEY, MODEL, OPTS, run, runDoctorTool, start, world } from './test-world'

test('AC3 + AC6: session.start registers Agent (not deferred) and Doctor (deferred, read-only) with exact schemas', OPTS, async ($, on) => {
  const w = world(on)
  await start($)
  expect(w.registered.length).toBe(2)
  const r = w.registered[0]!
  expect(r.name).toBe('Agent')
  expect(r.name).toBe(TOOL_NAME)
  expect(r.isDeferred).toBe(false)
  expect(r.isDestructive).toBe(true)
  expect(r.runsCode).toBe(true)
  expect(typeof r.description).toBe('string')
  const schema = r.inputSchema as { type: string; properties: Record<string, { type: string }>; required: string[] }
  expect(schema).toEqual(JSON.parse(JSON.stringify(INPUT_SCHEMA)))
  expect(schema.type).toBe('object')
  expect(schema.required).toEqual(['prompt'])
  for (const k of ['prompt', 'mutualist_id', 'model', 'cwd', 'write_root', 'mode', 'reasoning', 'verify', 'hooks']) expect(schema.properties[k]!.type).toBe('string')
  for (const k of ['continue', 'allow_questions']) expect(schema.properties[k]!.type).toBe('boolean')
  expect(schema.properties.max_output_tokens!.type).toBe('integer')
  expect(schema.properties.max_steps!.type).toBe('integer')
  expect(schema.properties.timeout_s!.type).toBe('number')
  expect(Object.keys(schema.properties).sort()).toEqual([
    'allow_questions', 'continue', 'cwd', 'endpoint', 'hooks', 'instructions', 'max_output_tokens', 'max_steps', 'mode', 'model', 'mutualist_id', 'prompt', 'reasoning', 'report_path', 'skills', 'timeout_s', 'verify', 'verify_retries', 'write_root',
  ])
  expect(r.description as string).toContain('default (builtin, ' + MODEL + ')')
  expect(r.description as string).toContain('Read, Edit, Write, Grep, Glob, Bash, ask_caller')
  expect(r.description as string).not.toContain(KEY)

  const doc = w.registered[1]!
  expect(doc.name).toBe(DOCTOR_TOOL_NAME)
  expect(doc.isDeferred).toBe(true)
  expect(doc.isReadOnly).toBeUndefined()
  expect(doc.inputSchema).toEqual(JSON.parse(JSON.stringify(DOCTOR_INPUT_SCHEMA)))
})

test('AC1: the module loads with api_key left out', { options: { base_url: BASE, model: MODEL } }, async ($, on) => {
  const w = world(on)
  await start($)
  expect(w.registered.length).toBe(2)
})

test('AC16: base_url and model are not required; with no endpoint a call is denied with no request', { options: { api_key: KEY } }, async ($, on) => {
  const w = world(on)
  await start($)
  expect(w.registered.length).toBe(2)
  const r = await run($, { prompt: 'p' })
  expect(r.deny).toContain('no endpoint configured')
  expect(w.sent.length).toBe(0)
})

test('AC16: base_url without model is no endpoint', { options: { base_url: BASE, api_key: KEY } }, async ($, on) => {
  const w = world(on)
  await start($)
  expect((await run($, { prompt: 'p' })).deny).toContain('no endpoint configured')
  expect(w.sent.length).toBe(0)
})

test('a failing host call becomes { deny } with the api key redacted', OPTS, async ($, on) => {
  const w = world(on, { hookEnvDeny: 'boom ' + KEY })
  await start($)
  const r = await run($, { prompt: 'hi' })
  expect(r.result).toBeUndefined()
  expect(r.deny).toContain('boom')
  expect(r.deny).toContain('[redacted]')
  expect(r.deny).not.toContain(KEY)
  expect(w.sent.length).toBe(0)
})

test('a failing host call becomes { deny } when no api key is set', { options: { base_url: BASE, model: MODEL } }, async ($, on) => {
  world(on, { hookEnvDeny: 'boom plain' })
  await start($)
  const r = await run($, { prompt: 'hi' })
  expect(r.deny).toContain('boom plain')
  expect(r.deny).not.toContain('[redacted]')
})

test('an unset CLAUDE_PLUGIN_DATA gives { deny } with no request and no fs call', OPTS, async ($, on) => {
  const w = world(on, { dataDir: '' })
  await start($)
  const r = await run($, { prompt: 'hi' })
  expect(r.deny).toBe('mutualist: CLAUDE_PLUGIN_DATA is not set')
  expect(w.sent.length).toBe(0)
  expect(w.fsCalls.length).toBe(0)
})

test('AC1: config.set on mutualist.base_url refuses invalid non-empty URLs and allows http/https or empty string', OPTS, async ($, on) => {
  world(on)
  await start($)
  const bad = await $.config.set({ key: 'mutualist.base_url', value: 'ftp://bad.example.invalid' })
  expect('deny' in bad && bad.deny).toContain('http')
  const badNoScheme = await $.config.set({ key: 'mutualist.base_url', value: 'localhost:4000/v1' })
  expect('deny' in badNoScheme).toBe(true)
  const okHttps = await $.config.set({ key: 'mutualist.base_url', value: 'https://openrouter.ai/api/v1' })
  expect(okHttps).toEqual({ value: 'https://openrouter.ai/api/v1' })
  const okEmpty = await $.config.set({ key: 'mutualist.base_url', value: '' })
  expect(okEmpty).toEqual({ value: '' })
})

test('AC8: session.start builds dynamic description with endpoints_file entries and zero api keys', {
  options: { base_url: BASE, api_key: KEY, model: MODEL, runner: 'builtin', endpoints_file: '/home/u/ep.json' },
}, async ($, on) => {
  const w = world(on)
  w.files.set('/home/u/ep.json', JSON.stringify({
    endpoints: [
      { name: 'oc', runner: 'opencode', model: 'anthropic/claude', api_key: 'secret-file-key-999' },
      { name: 'pi', runner: 'pi', model: 'gpt-4o' },
    ],
  }))
  await start($)
  const desc = w.registered[0]!.description as string
  expect(desc.length).toBeLessThanOrEqual(4096)
  expect(desc).toContain('default (builtin, ' + MODEL + ')')
  expect(desc).toContain('oc (opencode, anthropic/claude)')
  expect(desc).toContain('pi (pi, gpt-4o)')
  expect(desc).not.toContain(KEY)
  expect(desc).not.toContain('secret-file-key-999')
})

test('AC1: session.start builds dynamic description reflecting only tools available via $.tool.check (even when $.tool.list omits them)', OPTS, async ($, on) => {
  const w1 = world(on, { hostTools: ['Edit', 'Write', 'REPL'], availableHostTools: ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash'] })
  await start($)
  const desc1 = w1.registered[0]!.description as string
  expect(desc1).toContain('Read, Edit, Write, Grep, Glob, Bash, ask_caller')
})

test('AC1: session.start notes unavailable tools when $.tool.check rejects Edit/Write/Bash', OPTS, async ($, on) => {
  const w = world(on, { availableHostTools: ['Read', 'Grep', 'Glob'] })
  await start($)
  const desc = w.registered[0]!.description as string
  expect(desc).toContain('Read, Grep, Glob, ask_caller')
  expect(desc).toContain('unavailable for write: Edit, Write, Bash')
})

test('AC8 (P2.3): no endpoint configured names mutualist@inline and warns about --plugin-dir separate options', { options: {} }, async ($, on) => {
  world(on, { dataDir: '/home/u/.claude/plugins/data/mutualist-inline' })
  await start($)
  const r = await run($, { prompt: 'p' })
  expect(r.deny).toContain('no endpoint configured')
  expect(r.deny).toContain('mutualist@inline')
  expect(r.deny).toContain('--plugin-dir')
  const err = JSON.parse(r.deny!) as { kind: string; message: string }
  expect(err.kind).toBe('config')
  expect(err.message).toContain('pluginConfigs["mutualist@inline"]')
})

test('AC8 (P2.3): no endpoint configured names mutualist@mutualist-local when loaded from local marketplace', { options: {} }, async ($, on) => {
  world(on, { dataDir: '/home/u/.claude/plugins/data/mutualist-mutualist-local' })
  await start($)
  const r = await run($, { prompt: 'p' })
  expect(r.deny).toContain('no endpoint configured')
  expect(r.deny).toContain('mutualist@mutualist-local')
  const err = JSON.parse(r.deny!) as { kind: string; message: string }
  expect(err.kind).toBe('config')
  expect(err.message).toContain('pluginConfigs["mutualist@mutualist-local"]')
})

test('AC6 (P2.2 / P2.4 / N12 / N18): Doctor reports plugin_id, version (MUTUALIST_VERSION), missing tools, permission_sample details, and gates runner --version', OPTS, async ($, on) => {
  const w = world(on, { dataDir: '/home/u/.claude/plugins/data/mutualist-mutualist-local', availableHostTools: ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash'] })
  w.checkTool = (tool) => (tool === 'Bash' ? { decision: 'ask', reason: 'confirm shell' } : { decision: 'allow' })
  w.replies.push(
    { status: 200, ok: true, headers: {}, text: JSON.stringify({ data: [{ id: MODEL, context_length: 65536 }, { id: 'other' }] }) },
    { status: 200, ok: true, headers: {}, text: JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }] }) },
  )
  await start($)
  const res = await runDoctorTool($, { probe_model: true })
  expect(res.result).toBeDefined()
  expect(res.result).not.toContain(KEY)
  const doc = JSON.parse(res.result!)
  expect(doc.plugin_id).toBe('mutualist@mutualist-local')
  expect(doc.version).toBe(MUTUALIST_VERSION)
  expect(doc.data_dir).toBe('/home/u/.claude/plugins/data/mutualist-mutualist-local')
  expect(doc.endpoints[0]).toMatchObject({
    name: 'default',
    runner: 'builtin',
    model: MODEL,
    base_url_host: 'api.example.invalid',
    reachable: true,
    models_count: 2,
    context_tokens: 65536,
    probe_ok: true,
  })
  expect(doc.available_tools).toEqual(['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash', 'ask_caller'])
  expect(doc.missing_required_tools).toEqual({ read_only: [], write: [] })
  expect(doc.missing_optional_tools).toEqual([])
  expect(doc.permission_sample.Read).toEqual({ decision: 'allow', sample: '/work/.mutualist-probe' })
  expect(doc.permission_sample.Edit).toEqual({ decision: 'allow', sample: '/work/.mutualist-probe' })
  expect(doc.permission_sample.Bash).toEqual({ decision: 'ask', reason: 'confirm shell', sample: "python3 -c 'print(1)'" })
})

test('AC6: invalid reasoning_off_mode in plugin options fails closed with config deny instead of silently dropping', {
  options: { base_url: BASE, model: MODEL, reasoning_off_mode: 'bogus_mode' },
}, async ($, on) => {
  const w = world(on)
  await start($)
  const r = await run($, { prompt: 'hi' })
  expect(r.deny).toBeDefined()
  const err = JSON.parse(r.deny!) as { kind: string; message: string }
  expect(err.kind).toBe('config')
  expect(err.message).toContain('reasoning_off_mode')
  expect(w.sent).toHaveLength(0)
})

test('AC2 (F2 / R5-1): Doctor handles sandbox_unavailable vs allow_unsandboxed_runners with [UNSANDBOXED] permission gate', {
  options: { endpoints_file: '/home/u/doc-sb.json' },
}, async ($, on) => {
  const w = world(on)
  w.files.set('/home/u/doc-sb.json', JSON.stringify({
    endpoints: [
      { name: 'oc_strict', runner: 'opencode', model: 'm1' },
      { name: 'oc_optin', runner: 'opencode', model: 'm2', allow_unsandboxed_runners: true },
    ],
  }))
  w.checkTool = (tool) => (tool === 'Bash' ? { decision: 'ask', reason: 'confirm cli' } : { decision: 'allow' })
  w.exec = () => new Error('the sandbox is off or not available in this session')
  // G5 (R6-2): 1 dialog for oc_strict, 1 [UNSANDBOXED] dialog for oc_optin; sandboxKnownOff skips doomed sandbox:true on oc_optin
  let calls = 0
  w.askUser = () => {
    calls++
    return 'Allow once'
  }
  await start($)

  let runIdx = 0
  const origExec = w.exec
  w.exec = () => {
    runIdx++
    if (runIdx === 1) return origExec(['opencode'])
    return { exitCode: 0, stdout: 'opencode 1.18.15\n', stderr: '' }
  }
  const doc = JSON.parse((await runDoctorTool($)).result!)
  expect(doc.endpoints[0]).toMatchObject({ name: 'oc_strict', reachable: false })
  expect(doc.endpoints[0].error).toContain('sandbox_unavailable')
  expect(doc.endpoints[1]).toMatchObject({ name: 'oc_optin', reachable: true, runner_version: 'opencode 1.18.15' })
  expect(doc.endpoints[1].warnings?.some((x: string) => x.includes('without a sandbox'))).toBe(true)
  expect(w.runs.some(r => r.sandbox === undefined)).toBe(true)
  expect(w.askCalls).toHaveLength(2)
  expect(w.askCalls[1]!.question).toContain('[UNSANDBOXED]')
  expect(calls).toBe(2)
})

test('AC6 (N12): Doctor gates runner --version spawns via P0.3 permission check and uses sandbox: true when allowed', {
  options: { runner: 'opencode', model: 'oc-model' },
}, async ($, on) => {
  const w = world(on)
  w.checkTool = (tool) => (tool === 'Bash' ? { decision: 'ask', reason: 'confirm cli' } : { decision: 'allow' })
  w.askUser = undefined
  await start($)
  const deniedDoc = JSON.parse((await runDoctorTool($)).result!)
  expect(w.runs).toHaveLength(0)
  expect(deniedDoc.endpoints[0].reachable).toBe(false)
  expect(deniedDoc.endpoints[0].error).toContain('permission_denied')

  w.askUser = () => 'Allow once'
  w.exec = () => ({ exitCode: 0, stdout: '1.18.15', stderr: '' })
  const allowedDoc = JSON.parse((await runDoctorTool($)).result!)
  expect(w.runs).toHaveLength(1)
  expect(w.runs[0]!.sandbox).toBe(true)
  expect(allowedDoc.endpoints[0].reachable).toBe(true)
})

test('AC5 (D21): session.start prunes expired conversations and spilled outputs older than retention_days', {
  options: { base_url: BASE, api_key: KEY, model: MODEL, retention_days: 7 },
}, async ($, on) => {
  const w = world(on)
  const now = Date.now()
  const oldTime = now - 10 * 86_400_000
  const freshTime = now - 2 * 86_400_000
  w.files.set(DATA + '/conversations/old1.json', '{}')
  w.fileMtimes.set(DATA + '/conversations/old1.json', oldTime)
  w.files.set(DATA + '/conversations/old1.transcript.json', '{}')
  w.fileMtimes.set(DATA + '/conversations/old1.transcript.json', oldTime)
  w.files.set(DATA + '/conversations/keep1.json', '{}')
  w.fileMtimes.set(DATA + '/conversations/keep1.json', freshTime)
  w.files.set(DATA + '/outputs/old1/1.txt', 'old output')
  w.fileMtimes.set(DATA + '/outputs/old1/1.txt', oldTime)
  w.files.set(DATA + '/outputs/keep1/1.txt', 'new output')
  w.fileMtimes.set(DATA + '/outputs/keep1/1.txt', freshTime)

  await start($)
  expect(w.files.has(DATA + '/conversations/old1.json')).toBe(false)
  expect(w.files.has(DATA + '/conversations/old1.transcript.json')).toBe(false)
  expect(w.files.has(DATA + '/outputs/old1/1.txt')).toBe(false)
  expect(w.files.has(DATA + '/conversations/keep1.json')).toBe(true)
  expect(w.files.has(DATA + '/outputs/keep1/1.txt')).toBe(true)
})

test('AC5 (G5 / R6-2): fresh session with allow_unsandboxed_runners=true under ask shows exactly ONE [UNSANDBOXED] dialog on Doctor and caches sandboxKnownOff', {
  options: { runner: 'opencode', model: 'oc-m', allow_unsandboxed_runners: true },
}, async ($, on) => {
  const w = world(on)
  w.checkTool = (tool) => (tool === 'Bash' ? { decision: 'ask', reason: 'confirm' } : { decision: 'allow' })
  w.askUser = () => 'Allow once'
  let execCount = 0
  w.exec = () => {
    execCount++
    if (execCount === 1) return new Error('the sandbox is off or not available in this session')
    return { exitCode: 0, stdout: 'opencode 1.18.15\n', stderr: '' }
  }
  await start($)

  const d1 = JSON.parse((await runDoctorTool($)).result!)
  expect(w.askCalls).toHaveLength(1)
  expect(w.askCalls[0]!.question).toContain('[UNSANDBOXED]')
  expect(w.runs).toHaveLength(2) // sandbox: true rejected, then unsandboxed succeeded without 2nd dialog
  expect(w.runs[0]!.sandbox).toBe(true)
  expect(w.runs[1]!.sandbox).toBeUndefined()
  expect(d1.endpoints[0].reachable).toBe(true)
  expect(d1.endpoints[0].warnings?.some((x: string) => x.includes('without a sandbox'))).toBe(true)

  // Second call in same session skips doomed sandbox: true and still shows 1 dialog
  w.askCalls.length = 0
  w.runs.length = 0
  const d2 = JSON.parse((await runDoctorTool($)).result!)
  expect(w.askCalls).toHaveLength(1)
  expect(w.askCalls[0]!.question).toContain('[UNSANDBOXED]')
  expect(w.runs).toHaveLength(1)
  expect(w.runs[0]!.sandbox).toBeUndefined()
  expect(d2.endpoints[0].reachable).toBe(true)
})

test('AC7: Doctor forwards endpoint filter and reports config_error with no GET /models for unknown endpoint', {
  options: { base_url: BASE, api_key: KEY, model: MODEL, endpoints_file: '/home/u/doc-filter.json' },
}, async ($, on) => {
  const w = world(on)
  w.files.set('/home/u/doc-filter.json', JSON.stringify({
    endpoints: [{ name: 'second', base_url: 'https://b.example.invalid/v1', model: 'model-b' }],
  }))
  await start($)

  w.modelsReplies.push({ status: 404, ok: false, headers: {}, text: 'not found' })
  const one = JSON.parse((await runDoctorTool($, { endpoint: 'second' })).result!)
  expect(one.config_error).toBeUndefined()
  expect(one.endpoints).toHaveLength(1)
  expect(one.endpoints[0]).toMatchObject({ name: 'second', order: 2, is_default: false, key_configured: false })
  expect(w.modelGets).toEqual(['https://b.example.invalid/v1/models'])

  w.modelGets.length = 0
  const unk = JSON.parse((await runDoctorTool($, { endpoint: 'zzz' })).result!)
  expect(unk.config_error).toBe('endpoint zzz is not configured; configured endpoints: default, second')
  expect(unk.endpoints).toEqual([])
  expect(w.modelGets).toEqual([])
})

test('AC2 (MUT-05): Claude Code adapter delivers exact 0.7.1 empty-list deny for mutualist@inline on Agent run and description', { options: {} }, async ($, on) => {
  const w = world(on, { dataDir: '/home/u/.claude/plugins/data/mutualist-inline' })
  await start($)
  const expected = 'no endpoint configured for mutualist@inline: set base_url and model in /config, or endpoints_file (loaded via --plugin-dir; options live under pluginConfigs["mutualist@inline"] separately from installed marketplace plugins such as mutualist@mutualist-local or mutualist@junk-drawer)'
  const r = await run($, { prompt: 'p' })
  const msg = (JSON.parse(r.deny!) as { message: string }).message
  expect(msg.startsWith(expected)).toBe(true)
  expect(msg.slice(expected.length)).toMatch(/^$|^ \[root: /)
  const desc = w.registered[0]!.description as string
  expect(desc).toContain(expected)
})

test('AC2 (MUT-05): Claude Code adapter delivers exact 0.7.1 empty-list deny for mutualist@mutualist-local on Agent run and description', { options: {} }, async ($, on) => {
  const w = world(on, { dataDir: '/home/u/.claude/plugins/data/mutualist-mutualist-local' })
  await start($)
  const expected = 'no endpoint configured for mutualist@mutualist-local: set base_url and model in /config, or endpoints_file (options live under pluginConfigs["mutualist@mutualist-local"] via /plugin or /config; --plugin-dir loads as mutualist@inline with separate empty options)'
  const r = await run($, { prompt: 'p' })
  const msg = (JSON.parse(r.deny!) as { message: string }).message
  expect(msg.startsWith(expected)).toBe(true)
  expect(msg.slice(expected.length)).toMatch(/^$|^ \[root: /)
  const desc = w.registered[0]!.description as string
  expect(desc).toContain(expected)
})

test('AC2 (MUT-05): claudeCodeHostText returns /config and exact hints for @inline, marketplace, and undefined pluginId', () => {
  const ccExtra = {
    commandName: '/mutualist:source',
    reloadHint: 'The next Agent call uses it; the Agent tool description shows it after /reload-plugins or in a new session.',
  }
  expect(claudeCodeHostText('mutualist@inline')).toEqual({
    settingsName: '/config',
    noEndpointHint: ' (loaded via --plugin-dir; options live under pluginConfigs["mutualist@inline"] separately from installed marketplace plugins such as mutualist@mutualist-local or mutualist@junk-drawer)',
    ...ccExtra,
  })
  expect(claudeCodeHostText('mutualist@mutualist-local')).toEqual({
    settingsName: '/config',
    noEndpointHint: ' (options live under pluginConfigs["mutualist@mutualist-local"] via /plugin or /config; --plugin-dir loads as mutualist@inline with separate empty options)',
    ...ccExtra,
  })
  expect(claudeCodeHostText(undefined)).toEqual({
    settingsName: '/config',
    noEndpointHint: '',
    ...ccExtra,
  })
})
