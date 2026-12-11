// AC16-AC19 through the engine: endpoints_file read with $.fs.read, failover, pinning.
import { expect, test } from 'claude-code/testing'
import { DATA, KEY, run, start, world } from './test-world'
import { reply, status } from '../../tests/fake-deps'

const FILE = '/home/u/mutualist-endpoints.json'
const OPTS = { options: { base_url: 'https://a.example.invalid/v1', api_key: KEY, model: 'model-a', endpoints_file: FILE } }
const LIST = { endpoints: [{ name: 'backup', base_url: 'https://b.example.invalid/v1', model: 'model-b', api_key: 'test-key-b' }] }
const fail = (code: number) => status(code, {}, 'no')

test('AC16+AC17: endpoints_file is read through $.fs.read; a failing default moves to the file endpoint', OPTS, async ($, on) => {
  const w = world(on)
  w.files.set(FILE, JSON.stringify(LIST))
  await start($)
  w.replies.push(fail(401), reply({ content: 'from backup' }))
  const r = await run($, { prompt: 'p' })
  const o = JSON.parse(r.result!)
  expect(o.endpoint).toBe('backup')
  expect(w.fsCalls).toContain('read ' + FILE)
  expect(w.sent.map(s => s.url)).toEqual(['https://a.example.invalid/v1/chat/completions', 'https://b.example.invalid/v1/chat/completions'])
  const h = w.files.get(DATA + '/conversations/' + o.mutualist_id + '.json')!
  expect(JSON.parse(h).endpoint).toBe('backup')
  expect(h).not.toContain(KEY)
  expect(h).not.toContain('test-key-b')
})

test('AC18: the next turn stays on backup; its failure is a deny, the default is not asked', OPTS, async ($, on) => {
  const w = world(on)
  w.files.set(FILE, JSON.stringify(LIST))
  await start($)
  w.replies.push(fail(500), reply({ content: 'one' }))
  const id = JSON.parse((await run($, { prompt: 'p' })).result!).mutualist_id
  w.replies.push(fail(400))
  const r = await run($, { prompt: 'again', mutualist_id: id })
  expect(r.deny).toContain('endpoint backup failed')
  expect(w.sent.length).toBe(3)
  expect(w.sent[2]!.url).toBe('https://b.example.invalid/v1/chat/completions')
})

test('AC17: all endpoints fail -> deny naming both, no history file', OPTS, async ($, on) => {
  const w = world(on)
  w.files.set(FILE, JSON.stringify(LIST))
  await start($)
  w.replies.push(fail(401), fail(403))
  const r = await run($, { prompt: 'p' })
  expect(r.deny).toContain('default')
  expect(r.deny).toContain('backup')
  expect(r.deny).not.toContain(KEY)
  expect([...w.files.keys()].filter(p => p.startsWith(DATA))).toEqual([])
})

test('AC16: a missing endpoints file -> deny naming it, no request', OPTS, async ($, on) => {
  const w = world(on)
  await start($)
  const r = await run($, { prompt: 'p' })
  expect(r.deny).toContain(FILE)
  expect(w.sent.length).toBe(0)
})

test('AC19: the adapter error catch removes the keys of the endpoints file too', OPTS, async ($, on) => {
  const w = world(on, { hookEnvDeny: 'boom test-key-b and ' + KEY })
  w.files.set(FILE, JSON.stringify(LIST))
  await start($)
  const r = await run($, { prompt: 'p' })
  expect(r.deny).toContain('[redacted]')
  expect(r.deny).not.toContain('test-key-b')
  expect(r.deny).not.toContain(KEY)
})

test('AC7: an invalid mutualist_id with endpoints_file set reads no file', OPTS, async ($, on) => {
  const w = world(on)
  w.files.set(FILE, JSON.stringify(LIST))
  await start($)
  w.fsCalls.length = 0
  const r = await run($, { prompt: 'p', mutualist_id: '../x' })
  expect(r.deny).toContain('invalid mutualist_id')
  expect(w.fsCalls).toEqual([])
  expect(w.sent.length).toBe(0)
})

test('AC19: the adapter error catch removes overlapping keys whole', { options: { ...OPTS.options, api_key: 'AAAAqqqqWWWW1111' } }, async ($, on) => {
  const w = world(on, { hookEnvDeny: 'boom AAAAqqqqWWWW1111ZZZZpppp' })
  w.files.set(FILE, JSON.stringify({ endpoints: [{ ...LIST.endpoints[0], api_key: 'WWWW1111ZZZZpppp' }] }))
  await start($)
  const r = await run($, { prompt: 'p' })
  expect(r.deny!.endsWith(': boom [redacted]')).toBe(true)
})

test('AC19: a padded api_key option is trimmed before the adapter catch redacts it', { options: { ...OPTS.options, api_key: ' ' + KEY + '\n' } }, async ($, on) => {
  const w = world(on, { hookEnvDeny: 'boom ' + KEY }) // no endpoints file: the catch has only the /config key
  await start($)
  const r = await run($, { prompt: 'p' })
  expect(r.deny!.endsWith(': boom [redacted]')).toBe(true)
})
