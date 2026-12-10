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
  for (const k of ['prompt', 'mutualist_id', 'model', 'cwd']) expect(schema.properties[k]!.type).toBe('string')
  expect(Object.keys(schema.properties).sort()).toEqual(['cwd', 'model', 'mutualist_id', 'prompt'])
})

test('AC1: the module loads with api_key left out', { options: { base_url: BASE, model: MODEL } }, async ($, on) => {
  const w = world(on)
  await start($)
  expect(w.registered.length).toBe(1)
})

test('AC1: base_url is required', { options: { api_key: KEY, model: MODEL } }, async ($, on) => {
  world(on)
  await expect(start($)).rejects.toThrow(/did not load[\s\S]*Base URL is required/)
})

test('AC1: model is required', { options: { base_url: BASE, api_key: KEY } }, async ($, on) => {
  world(on)
  await expect(start($)).rejects.toThrow(/did not load[\s\S]*Default model is required/)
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
