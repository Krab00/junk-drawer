// Adapter tests that need no model loop: registration (AC3), option loading (AC1), and the adapter's own denies.
import { expect, test } from 'claude-code/testing'
import { INPUT_SCHEMA, TOOL_NAME } from '../../core/contract'
import { BASE, KEY, MODEL, OPTS, run, start, world } from './test-world'

test('AC3: session.start registers Agent, not deferred, destructive, runs code, with the input schema', OPTS, async ($, on) => {
  const w = world(on)
  await start($)
  expect(w.registered.length).toBe(1)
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
  for (const k of ['prompt', 'mutualist_id', 'model', 'cwd', 'write_root', 'mode', 'reasoning']) expect(schema.properties[k]!.type).toBe('string')
  expect(schema.properties.max_output_tokens!.type).toBe('integer')
  expect(Object.keys(schema.properties).sort()).toEqual(['cwd', 'max_output_tokens', 'mode', 'model', 'mutualist_id', 'prompt', 'reasoning', 'write_root'])
  expect(r.description as string).toContain('default (builtin, ' + MODEL + ')')
  expect(r.description as string).toContain('Read, Edit, Write, Grep, Glob, Bash, ask_caller')
  expect(r.description as string).not.toContain(KEY)
})

test('AC1: the module loads with api_key left out', { options: { base_url: BASE, model: MODEL } }, async ($, on) => {
  const w = world(on)
  await start($)
  expect(w.registered.length).toBe(1)
})

test('AC16: base_url and model are not required; with no endpoint a call is denied with no request', { options: { api_key: KEY } }, async ($, on) => {
  const w = world(on)
  await start($)
  expect(w.registered.length).toBe(1)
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
  expect(r.deny).toContain('pluginConfigs["mutualist@inline"]')
})

test('AC8 (P2.3): no endpoint configured names mutualist@mutualist-local when loaded from local marketplace', { options: {} }, async ($, on) => {
  world(on, { dataDir: '/home/u/.claude/plugins/data/mutualist-mutualist-local' })
  await start($)
  const r = await run($, { prompt: 'p' })
  expect(r.deny).toContain('no endpoint configured')
  expect(r.deny).toContain('mutualist@mutualist-local')
  expect(r.deny).toContain('pluginConfigs["mutualist@mutualist-local"]')
})
