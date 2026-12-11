import { expect, test } from 'claude-code/testing'
import { runDoctor } from '../core/doctor'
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
    models_count: 2,
    sample_models: ['model-a', 'model-a2'],
    probe_ok: true,
  })
  expect(report.endpoints[1]).toMatchObject({
    name: 'backup',
    runner: 'builtin',
    model: 'model-b',
    base_url_host: 'b.example.invalid',
    reachable: false,
  })
  expect(report.endpoints[1]!.error).toContain('[redacted]')
  expect(report.endpoints[2]).toMatchObject({
    name: 'oc',
    runner: 'opencode',
    model: 'oc-model',
    reachable: true,
  })
  expect(f.requests[0]!.init.method).toBe('GET')
  expect(f.requests[0]!.url).toBe('https://a.example.invalid/v1/models')
  expect(f.requests[1]!.init.method).toBe('POST')
  expect(JSON.parse(f.requests[1]!.init.body!).max_tokens).toBe(1)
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
