import { expect, test } from 'claude-code/testing'
import type { DoctorReport, FsDirEntry, Settings } from '../core/contract'
import {
  KEY_ARGUMENT_REFUSAL,
  OPTION_FIELDS,
  hasKeyOption,
  maskKeyOptions,
  runSourceCommand,
  runSourceCommandTokens,
} from '../core/source-command'
import type { SourceCommandEnv } from '../core/source-command'
import { fakeDeps, noHostWords } from './fake-deps'
import type { Fake } from './fake-deps'

const CONFIG_DIR = '/home/u/.config/mutualist'
const SHARED_FILE = CONFIG_DIR + '/endpoints.json'
const CC_HOST_TEXT: NonNullable<SourceCommandEnv['hostText']> = {
  settingsName: '/config',
  commandName: '/mutualist:source',
  reloadHint: 'The next Agent call uses it; the Agent tool description shows it after /reload-plugins or in a new session.',
}
const SETTINGS: Settings = {
  baseUrl: 'https://api.example.invalid/v1',
  apiKey: 'CONF-KEY-1',
  model: 'model-c',
}

function makeEnv(opts?: {
  settings?: Settings
  configDir?: string | undefined
  hostText?: SourceCommandEnv['hostText']
  byPerson?: boolean
  doctorReport?: DoctorReport
  removeFile?: boolean
  listDir?: boolean
  statFile?: Fake['deps']['statFile']
  countPinned?: SourceCommandEnv['countPinned']
}) {
  const f = fakeDeps()
  const calls: string[] = []
  const doctorInputs: { endpoint?: string; probe_model: boolean }[] = []

  f.deps.fileExists = async p => {
    if (f.files.has(p)) return true
    const prefix = p === '/' ? '/' : p + '/'
    for (const k of f.files.keys()) {
      if (k.startsWith(prefix)) return true
    }
    return false
  }
  const origWrite = f.deps.writeFile
  f.deps.writeFile = async (p, t) => {
    calls.push('writeFile ' + p)
    return origWrite(p, t)
  }
  const origRename = f.deps.renameFile!
  f.deps.renameFile = async (a, b) => {
    calls.push('renameFile ' + a + ' -> ' + b)
    return origRename(a, b)
  }
  if (opts?.removeFile !== false) {
    f.deps.removeFile = async p => {
      calls.push('removeFile ' + p)
      f.files.delete(p)
    }
  }
  if (opts?.listDir !== false) {
    f.deps.listDir = async p => {
      const prefix = p === '/' ? '/' : p + '/'
      const out: FsDirEntry[] = []
      for (const [k, text] of f.files.entries()) {
        if (!k.startsWith(prefix)) continue
        const name = k.slice(prefix.length)
        if (!name || name.includes('/')) continue
        out.push({ name, kind: 'file', size: text.length, mtimeMs: 0, isLink: false })
      }
      if (out.length === 0) throw new Error('ENOENT ' + p)
      return out
    }
  }
  if (opts?.statFile) f.deps.statFile = opts.statFile

  const defaultReport: DoctorReport = opts?.doctorReport ?? {
    plugin_id: 'mutualist',
    version: '0.7.1',
    endpoints_file: { path: SHARED_FILE, source: 'shared' },
    endpoints: [
      {
        name: 'fast',
        order: 1,
        is_default: false,
        key_configured: true,
        model_listed: true,
        runner: 'builtin',
        model: 'm-fast',
        base_url_host: 'api.example.invalid',
        reachable: true,
        models_count: 3,
        model_probed: false,
      },
    ],
    available_tools: [],
    missing_required_tools: { read_only: [], write: [] },
    missing_optional_tools: [],
    permission_sample: {
      Read: { decision: 'unavailable' },
      Edit: { decision: 'unavailable' },
      Bash: { decision: 'unavailable' },
    },
  }

  const env: SourceCommandEnv = {
    settings: opts?.settings ?? SETTINGS,
    ...('configDir' in (opts ?? {}) ? { configDir: opts!.configDir } : { configDir: CONFIG_DIR }),
    ...(opts?.hostText !== undefined ? { hostText: opts.hostText } : {}),
    byPerson: opts?.byPerson ?? true,
    deps: f.deps,
    doctor: async input => {
      doctorInputs.push(input)
      return defaultReport
    },
    ...(opts?.countPinned ? { countPinned: opts.countPinned } : {}),
  }

  return { f, env, calls, doctorInputs }
}

test('AC2: list prints try order, hosts, models, priorities, default choice, key statuses, and never reads or leaks keys', async () => {
  const { f, env } = makeEnv({ hostText: { settingsName: '/config' } })
  const keyB = CONFIG_DIR + '/b.key'
  const keyC = CONFIG_DIR + '/c.key'
  f.files.set(keyB, 'FILE-KEY-1')
  f.files.set(SHARED_FILE, JSON.stringify({
    endpoints: [
      { name: 'a', base_url: 'https://user:pass@api.example.invalid/v1/sub', model: 'ma', priority: 5, api_key: 'INLINE-KEY-1' },
      { name: 'b', base_url: 'https://api.example.invalid/v1', model: 'mb', default: true, api_key_file: keyB },
      { name: 'c', base_url: 'https://api.example.invalid/v1', model: 'mc', api_key_file: keyC },
      { name: 'd', base_url: 'https://api.example.invalid/v1', model: 'md', priority: 1 },
    ],
  }))

  const readPaths: string[] = []
  const origRead = f.deps.readFile
  f.deps.readFile = async p => { readPaths.push(p); return origRead(p) }

  const res = await runSourceCommand('list', env)
  expect(res.failed).toBe(false)
  expect(readPaths).toEqual([SHARED_FILE])
  expect(res.text).toBe([
    `Endpoints file: ${SHARED_FILE} (shared file)`,
    '1. b | api.example.invalid | mb | priority - | default | key set',
    '2. d | api.example.invalid | md | priority 1 | - | key not set',
    '3. a | api.example.invalid | ma | priority 5 | - | key set',
    '4. c | api.example.invalid | mc | priority - | - | key file missing',
    '5. default | api.example.invalid | model-c | priority - | - | key set | /config',
  ].join('\n'))
  expect(res.text).not.toContain('INLINE-KEY-1')
  expect(res.text).not.toContain('FILE-KEY-1')
  expect(res.text).not.toContain('CONF-KEY-1')
  expect(res.text).not.toContain('user:pass')

  // Without default mark on b, default (Configure) is first and carries default
  f.files.set(SHARED_FILE, JSON.stringify({
    endpoints: [
      { name: 'a', base_url: 'https://api.example.invalid/v1', model: 'ma', priority: 5, api_key: 'INLINE-KEY-1' },
      { name: 'b', base_url: 'https://api.example.invalid/v1', model: 'mb', api_key_file: keyB },
      { name: 'c', base_url: 'https://api.example.invalid/v1', model: 'mc', api_key_file: keyC },
      { name: 'd', base_url: 'https://api.example.invalid/v1', model: 'md', priority: 1 },
    ],
  }))
  const resNoMark = await runSourceCommand('list', env)
  expect(resNoMark.failed).toBe(false)
  expect(resNoMark.text).toBe([
    `Endpoints file: ${SHARED_FILE} (shared file)`,
    '1. default | api.example.invalid | model-c | priority - | default | key set | /config',
    '2. d | api.example.invalid | md | priority 1 | - | key not set',
    '3. a | api.example.invalid | ma | priority 5 | - | key set',
    '4. b | api.example.invalid | mb | priority - | - | key set',
    '5. c | api.example.invalid | mc | priority - | - | key file missing',
  ].join('\n'))

  // No file with Configure endpoint -> header + Configure row
  const emptyWithCfg = makeEnv({
    settings: { baseUrl: 'https://api.example.invalid/v1', apiKey: '', model: 'model-c' },
    hostText: { settingsName: '/config' },
  })
  const resCfgOnly = await runSourceCommand('list', emptyWithCfg.env)
  expect(resCfgOnly.failed).toBe(false)
  expect(resCfgOnly.text).toBe([
    `Endpoints file: ${SHARED_FILE} (shared file)`,
    '1. default | api.example.invalid | model-c | priority - | default | key not set | /config',
  ].join('\n'))

  // No file and no Configure endpoint -> header + No sources line
  const emptyNone = makeEnv({ settings: { baseUrl: '', apiKey: '', model: '' }, hostText: CC_HOST_TEXT })
  const resNone = await runSourceCommand('list', emptyNone.env)
  expect(resNone.failed).toBe(false)
  expect(resNone.text).toBe([
    `Endpoints file: ${SHARED_FILE} (shared file)`,
    'No sources. Add one with /mutualist:source add <name> --base-url <url> --model <id>.',
  ].join('\n'))

  // Invalid file -> header + MUT-03 error, failed: true
  const invalidEnv = makeEnv()
  invalidEnv.f.files.set(SHARED_FILE, JSON.stringify({ endpoints: [{ name: 'bad', runner: 'bogus', model: 'm' }] }))
  const resBad = await runSourceCommand('list', invalidEnv.env)
  expect(resBad.failed).toBe(true)
  expect(resBad.text).toBe(
    `Endpoints file: ${SHARED_FILE} (shared file)\nmutualist: endpoints_file ${SHARED_FILE}: entry 1: runner must be builtin, opencode, or pi`,
  )

  // Setting header and fileExists refusal -> file missing
  const settingEnv = makeEnv({
    settings: { ...SETTINGS, endpointsFile: '/custom/ep.json' },
    hostText: { settingsName: '/config' },
  })
  settingEnv.f.files.set('/custom/ep.json', JSON.stringify({
    endpoints: [{ name: 'ext', base_url: 'https://api.example.invalid/v1', model: 'm', api_key_file: '/etc/k' }],
  }))
  settingEnv.f.deps.fileExists = async () => { throw new Error('EACCES') }
  const resSetting = await runSourceCommand('list', settingEnv.env)
  expect(resSetting.failed).toBe(false)
  expect(resSetting.text).toBe([
    'Endpoints file: /custom/ep.json (setting)',
    '1. default | api.example.invalid | model-c | priority - | default | key set | /config',
    '2. ext | api.example.invalid | m | priority - | - | key file missing',
  ].join('\n'))
})

test('AC3: add, edit, remove, default, and priority change JSON via core/sources.ts and print T6/T6n/T7', async () => {
  const { f, env } = makeEnv({ hostText: CC_HOST_TEXT })
  const k1 = CONFIG_DIR + '/k1.key'
  f.files.set(k1, 'FILE-KEY-1')

  // add creates missing shared file -> T6 + T7
  const rAdd = await runSourceCommand(
    `add fast --base-url https://api.example.invalid/v1 --model m-fast --models m-fast,m-alt --priority 2 --key-file ${k1} --context-tokens 65536`,
    env,
  )
  expect(rAdd.failed).toBe(false)
  expect(rAdd.text).toBe([
    `Saved ${SHARED_FILE}: added fast. The next Agent call uses it; the Agent tool description shows it after /reload-plugins or in a new session.`,
    `New file: keep its folder readable by you only (chmod 700 ${CONFIG_DIR}).`,
  ].join('\n'))
  expect(JSON.parse(f.files.get(SHARED_FILE)!)).toEqual({
    endpoints: [{
      name: 'fast',
      base_url: 'https://api.example.invalid/v1',
      model: 'm-fast',
      models: ['m-fast', 'm-alt'],
      priority: 2,
      api_key_file: k1,
      context_tokens: 65536,
    }],
  })

  // add --default moves mark (D9) and does not print T7 on existing file
  const rAddDef = await runSourceCommand(
    'add slow --base-url https://api.example.invalid/v1 --model m-slow --default',
    env,
  )
  expect(rAddDef.failed).toBe(false)
  expect(rAddDef.text).toBe(
    `Saved ${SHARED_FILE}: added slow. The next Agent call uses it; the Agent tool description shows it after /reload-plugins or in a new session.`,
  )
  const afterAddDef = JSON.parse(f.files.get(SHARED_FILE)!).endpoints
  expect(afterAddDef[1].default).toBe(true)

  // edit with --key-file removes inline api_key (D15); --priority none removes priority; --key-file none keeps api_key untouched
  f.files.set(SHARED_FILE, JSON.stringify({
    endpoints: [
      { name: 'x', base_url: 'https://api.example.invalid/v1', model: 'mx', api_key: 'INLINE-KEY-1', priority: 3, models: ['m1'], context_tokens: 8192 },
    ],
  }))
  const rEditKey = await runSourceCommand(`edit x --key-file ${k1}`, env)
  expect(rEditKey.failed).toBe(false)
  expect(rEditKey.text).toBe(
    `Saved ${SHARED_FILE}: changed x. The next Agent call uses it; the Agent tool description shows it after /reload-plugins or in a new session.`,
  )
  expect(JSON.parse(f.files.get(SHARED_FILE)!).endpoints[0]).toEqual({
    name: 'x',
    base_url: 'https://api.example.invalid/v1',
    model: 'mx',
    api_key_file: k1,
    priority: 3,
    models: ['m1'],
    context_tokens: 8192,
  })

  const rEditNone = await runSourceCommand('edit x --priority none --key-file none --models none --context-tokens none', env)
  expect(rEditNone.failed).toBe(false)
  expect(JSON.parse(f.files.get(SHARED_FILE)!).endpoints[0]).toEqual({
    name: 'x',
    base_url: 'https://api.example.invalid/v1',
    model: 'mx',
  })

  // default x then default default clears marks; default default on missing file gives T6n and creates nothing
  const rDefX = await runSourceCommand('default x', env)
  expect(rDefX.failed).toBe(false)
  expect(rDefX.text).toContain('x is the default')
  expect(JSON.parse(f.files.get(SHARED_FILE)!).endpoints[0].default).toBe(true)

  const rDefDef = await runSourceCommand('default default', env)
  expect(rDefDef.failed).toBe(false)
  expect(rDefDef.text).toContain('the /config endpoint is the default')
  expect(JSON.parse(f.files.get(SHARED_FILE)!).endpoints[0].default).toBeUndefined()

  const missingEnv = makeEnv()
  const rDefMissing = await runSourceCommand('default default', missingEnv.env)
  expect(rDefMissing.failed).toBe(false)
  expect(rDefMissing.text).toBe(`No change: ${SHARED_FILE} already says so.`)
  expect(missingEnv.f.files.has(SHARED_FILE)).toBe(false)

  // priority x 4 and priority x none
  const rPrio = await runSourceCommand('priority x 4', env)
  expect(rPrio.failed).toBe(false)
  expect(rPrio.text).toContain('priority of x is 4')
  expect(JSON.parse(f.files.get(SHARED_FILE)!).endpoints[0].priority).toBe(4)

  const rPrioNone = await runSourceCommand('priority x none', env)
  expect(rPrioNone.failed).toBe(false)
  expect(rPrioNone.text).toContain('x has no priority')
  expect(JSON.parse(f.files.get(SHARED_FILE)!).endpoints[0].priority).toBeUndefined()

  // remove x
  const rRem = await runSourceCommand('remove x', env)
  expect(rRem.failed).toBe(false)
  expect(rRem.text).toBe(
    `Saved ${SHARED_FILE}: removed x. The next Agent call uses it; the Agent tool description shows it after /reload-plugins or in a new session.`,
  )
  expect(JSON.parse(f.files.get(SHARED_FILE)!).endpoints).toEqual([])
})

test('AC3: edit --key-file none does not write api_key: null and remove/edit/default work on named default when no Configure endpoint exists', async () => {
  const { f, env } = makeEnv({ settings: { baseUrl: '', apiKey: '', model: '' } })
  f.files.set(SHARED_FILE, JSON.stringify({
    endpoints: [{ name: 'default', base_url: 'https://api.example.invalid/v1', model: 'md', api_key_file: CONFIG_DIR + '/k.key' }],
  }))
  const rEdit = await runSourceCommand('edit default --key-file none', env)
  expect(rEdit.failed).toBe(false)
  expect(JSON.parse(f.files.get(SHARED_FILE)!).endpoints[0]).toEqual({
    name: 'default',
    base_url: 'https://api.example.invalid/v1',
    model: 'md',
  })

  const rDef = await runSourceCommand('default default', env)
  expect(rDef.failed).toBe(false)
  expect(rDef.text).toContain('default is the default')
  expect(JSON.parse(f.files.get(SHARED_FILE)!).endpoints[0].default).toBe(true)

  const rPrio = await runSourceCommand('priority default 7', env)
  expect(rPrio.failed).toBe(false)
  expect(JSON.parse(f.files.get(SHARED_FILE)!).endpoints[0].priority).toBe(7)

  const rRem = await runSourceCommand('remove default', env)
  expect(rRem.failed).toBe(false)
  expect(JSON.parse(f.files.get(SHARED_FILE)!).endpoints).toEqual([])
})

test('AC3: invalid input gives an error with reason and leaves endpoints file byte-identical', async () => {
  const seed = JSON.stringify({
    endpoints: [{ name: 'a', base_url: 'https://api.example.invalid/v1', model: 'ma' }],
  }, null, 2) + '\n'
  const kOutside = '/etc/outside.key'

  const cases: [string, string][] = [
    ['add b --base-url ftp://x --model m', 'base_url must start with http:// or https://'],
    ['add b --base-url https://b.example.invalid/v1 --model m --priority 1.5', '--priority must be a whole number'],
    ['add b --runner x --model m', 'runner must be builtin, opencode, or pi'],
    ['edit unknown --model m2', 'no entry named unknown'],
    ['add default --base-url https://b.example.invalid/v1 --model m', 'the name default is reserved for the Configure endpoint'],
    ['edit default --model m', 'default is the /config endpoint; change it in /config'],
    ['remove default', 'default is the /config endpoint; change it in /config'],
    ['priority default 1', 'default is the /config endpoint; change it in /config'],
    ['add a --base-url https://b.example.invalid/v1 --model m', 'an entry named a exists'],
    ['add b --base-url https://b.example.invalid/v1 --model m --key-file rel.key', 'api_key_file must be an absolute path'],
    [`add b --base-url https://b.example.invalid/v1 --model m --key-file ${kOutside}`, `api_key_file of the shared file must be inside ${CONFIG_DIR}`],
    ['add b --bogus x', 'unknown option --bogus'],
    ['add b --model m1 --model m2', '--model is given twice'],
    ['edit a', 'edit needs at least one option'],
    ['add b --priority none', 'none is allowed only on edit'],
    ['add b --model "unclosed', 'a quote is not closed'],
  ]

  for (const [cmd, expectedSub] of cases) {
    const { f, env, calls } = makeEnv({ hostText: { settingsName: '/config' } })
    f.files.set(SHARED_FILE, seed)
    f.files.set(kOutside, 'KEY')
    const res = await runSourceCommand(cmd, env)
    expect(res.failed).toBe(true)
    expect(res.text).toContain(expectedSub)
    expect(f.files.get(SHARED_FILE)).toBe(seed)
    expect(calls).toEqual([])
  }
})

test('AC4: key options are refused without echo or write; no option writes api_key; unknown options/subcommands do not echo values', async () => {
  expect(Object.values(OPTION_FIELDS)).not.toContain('api_key')

  const keyVariants = [
    '--api-key V1',
    '--api-key=V1',
    '--key V1',
    '--key=V1',
    '--api_key V1',
    'add x --model m --api-key V1',
    'add x --model m --api-key=V1',
    'add x --model m --key V1',
    'add x --model m --key=V1',
    'add x --model m --api_key V1',
  ]
  for (const line of keyVariants) {
    const { env, calls } = makeEnv()
    expect(hasKeyOption(line)).toBe(true)
    const res = await runSourceCommand(line, env)
    expect(res.failed).toBe(true)
    expect(res.text).toBe(KEY_ARGUMENT_REFUSAL)
    expect(res.text).toContain('--key-file')
    expect(res.text).not.toContain('V1')
    expect(calls).toEqual([])
  }

  // --key-file /k is NOT refused by key option check
  expect(hasKeyOption('--key-file /k')).toBe(false)
  expect(hasKeyOption('add x --key-file /k')).toBe(false)

  // Unknown option / subcommand never echoes values
  const e1 = makeEnv()
  const rTok = await runSourceCommand('add x --model m --token=V2', e1.env)
  expect(rTok.failed).toBe(true)
  expect(rTok.text).toContain('unknown option --token')
  expect(rTok.text).not.toContain('V2')

  const e2 = makeEnv()
  const rSub = await runSourceCommand('V2x', e2.env)
  expect(rSub.failed).toBe(true)
  expect(rSub.text).toContain('unknown subcommand')
  expect(rSub.text).not.toContain('V2x')

  // add with every option writes no api_key field
  const eAll = makeEnv()
  eAll.f.files.set(CONFIG_DIR + '/k.key', 'FILE-KEY-1')
  const rAll = await runSourceCommand(
    `add allopts --base-url https://api.example.invalid/v1 --model m1 --models m1,m2 --runner builtin --priority 3 --default --key-file ${CONFIG_DIR}/k.key --context-tokens 4096`,
    eAll.env,
  )
  expect(rAll.failed).toBe(false)
  const written = JSON.parse(eAll.f.files.get(SHARED_FILE)!).endpoints[0]
  expect('api_key' in written).toBe(false)

  // Missing --key-file error does not echo the path
  const eMissKey = makeEnv()
  const rMissKey = await runSourceCommand(
    `add x --base-url https://x.example.invalid/v1 --model m --key-file ${CONFIG_DIR}/FILE-KEY-1`,
    eMissKey.env,
  )
  expect(rMissKey.failed).toBe(true)
  expect(rMissKey.text).toBe('mutualist: the --key-file path does not exist (not shown); nothing was changed')
  expect(rMissKey.text).not.toContain('FILE-KEY-1')
})

test('AC5: test formats reachable, models_count, model_listed, key_configured, probe states, and config_error', async () => {
  const report: DoctorReport = {
    plugin_id: 'mutualist',
    version: '0.7.1',
    endpoints_file: { path: SHARED_FILE, source: 'shared' },
    endpoints: [
      {
        name: 'fast',
        order: 1,
        key_configured: true,
        model_listed: true,
        runner: 'builtin',
        model: 'm1',
        reachable: true,
        models_count: 4,
        model_probed: true,
        probe_ok: true,
      },
      {
        name: 'failprobe',
        order: 2,
        key_configured: false,
        model_listed: false,
        runner: 'builtin',
        model: 'm2',
        reachable: true,
        models_count: 1,
        model_probed: true,
        probe_ok: false,
        error: 'probe HTTP 500: err',
      },
      {
        name: 'skipped',
        order: 3,
        key_configured: false,
        model_listed: null,
        runner: 'opencode',
        model: 'm3',
        reachable: false,
        model_probed: false,
        error: 'exec failed',
      },
    ],
    available_tools: [],
    missing_required_tools: { read_only: [], write: [] },
    missing_optional_tools: [],
    permission_sample: {
      Read: { decision: 'unavailable' },
      Edit: { decision: 'unavailable' },
      Bash: { decision: 'unavailable' },
    },
  }

  const w1 = makeEnv({ doctorReport: report })
  const rAll = await runSourceCommand('test', w1.env)
  expect(rAll.failed).toBe(false)
  expect(w1.doctorInputs).toEqual([{ probe_model: false }])
  expect(rAll.text).toBe([
    'fast: reachable yes, models_count 4, model_listed true, key_configured true',
    'failprobe: reachable yes, models_count 1, model_listed false, key_configured false, error: probe HTTP 500: err',
    'skipped: reachable no, models_count -, model_listed null, key_configured false, error: exec failed',
  ].join('\n'))

  const w2 = makeEnv({ doctorReport: report })
  const rOne = await runSourceCommand('test fast', w2.env)
  expect(rOne.failed).toBe(false)
  expect(w2.doctorInputs).toEqual([{ endpoint: 'fast', probe_model: false }])
  expect(rOne.text).not.toContain('probe ok')

  const w3 = makeEnv({ doctorReport: report })
  const rProbe = await runSourceCommand('test fast --probe', w3.env)
  expect(rProbe.failed).toBe(false)
  expect(w3.doctorInputs).toEqual([{ endpoint: 'fast', probe_model: true }])
  expect(rProbe.text).toBe([
    'fast: reachable yes, models_count 4, model_listed true, key_configured true, probe ok',
    'failprobe: reachable yes, models_count 1, model_listed false, key_configured false, probe failed, error: probe HTTP 500: err',
    'skipped: reachable no, models_count -, model_listed null, key_configured false, probe skipped, error: exec failed',
  ].join('\n'))

  const w4 = makeEnv({ doctorReport: { ...report, config_error: 'endpoint nope is not configured; configured endpoints: fast', endpoints: [] } })
  const rCfgErr = await runSourceCommand('test nope', w4.env)
  expect(rCfgErr.failed).toBe(true)
  expect(rCfgErr.text).toBe('mutualist: endpoint nope is not configured; configured endpoints: fast')

  // test --probe with byPerson: false runs (D18 gates writes only)
  const w5 = makeEnv({ byPerson: false, doctorReport: report })
  const rNonPerson = await runSourceCommand('test --probe', w5.env)
  expect(rNonPerson.failed).toBe(false)
  expect(w5.doctorInputs).toEqual([{ probe_model: true }])
})

test('AC6: remove warns with pinned conversation count (T8), unknown count (T9), or omits warning when 0 or failed', async () => {
  const seed = JSON.stringify({ endpoints: [{ name: 'fast', base_url: 'https://api.example.invalid/v1', model: 'm' }] })

  // 2 pinned -> T6 + T8
  const w2 = makeEnv({ hostText: CC_HOST_TEXT })
  w2.f.files.set(SHARED_FILE, seed)
  w2.f.files.set('/data/conversations/a.json', JSON.stringify({ endpoint: 'fast' }))
  w2.f.files.set('/data/conversations/b.json', JSON.stringify({ endpoint: 'fast' }))
  w2.f.files.set('/data/conversations/c.json', JSON.stringify({ endpoint: 'other' }))
  const r2 = await runSourceCommand('remove fast', w2.env)
  expect(r2.failed).toBe(false)
  expect(r2.text).toBe([
    `Saved ${SHARED_FILE}: removed fast. The next Agent call uses it; the Agent tool description shows it after /reload-plugins or in a new session.`,
    'Warning: 2 saved conversation(s) are pinned to fast; their next turn is denied until a source named fast is added again.',
  ].join('\n'))

  // 0 pinned -> T6 only
  const w0 = makeEnv({ hostText: CC_HOST_TEXT })
  w0.f.files.set(SHARED_FILE, seed)
  w0.f.files.set('/data/conversations/c.json', JSON.stringify({ endpoint: 'other' }))
  const r0 = await runSourceCommand('remove fast', w0.env)
  expect(r0.failed).toBe(false)
  expect(r0.text).not.toContain('Warning:')

  // listDir absent -> T6 + T9
  const wUnk = makeEnv({ listDir: false, hostText: CC_HOST_TEXT })
  wUnk.f.files.set(SHARED_FILE, seed)
  const rUnk = await runSourceCommand('remove fast', wUnk.env)
  expect(rUnk.failed).toBe(false)
  expect(rUnk.text).toBe([
    `Saved ${SHARED_FILE}: removed fast. The next Agent call uses it; the Agent tool description shows it after /reload-plugins or in a new session.`,
    'Warning: saved conversations could not be counted; a conversation pinned to fast can no longer continue until a source named fast is added again.',
  ].join('\n'))

  // unknown source -> refused, no warning
  const wMiss = makeEnv()
  wMiss.f.files.set(SHARED_FILE, seed)
  wMiss.f.files.set('/data/conversations/a.json', JSON.stringify({ endpoint: 'nope' }))
  const rMiss = await runSourceCommand('remove nope', wMiss.env)
  expect(rMiss.failed).toBe(true)
  expect(rMiss.text).toBe('mutualist: no entry named nope')
  expect(rMiss.text).not.toContain('Warning:')
})

test('D18, target errors (T3/T4), no-change (T6n), and symlink before/after detection', async () => {
  // Missing configDir + empty endpointsFile -> add gives T3 failed, list gives T3 non-failed with Configure row
  const noTarget = makeEnv({
    settings: { ...SETTINGS, endpointsFile: '' },
    configDir: undefined,
    hostText: { settingsName: '/config' },
  })
  const rAddT3 = await runSourceCommand('add x --base-url https://x.example.invalid/v1 --model m', noTarget.env)
  expect(rAddT3.failed).toBe(true)
  expect(rAddT3.text).toBe('mutualist: no endpoints file: set endpoints_file in /config, or set HOME so that the shared file can be used')

  const rListT3 = await runSourceCommand('list', noTarget.env)
  expect(rListT3.failed).toBe(false)
  expect(rListT3.text).toBe([
    'Endpoints file: none',
    'mutualist: no endpoints file: set endpoints_file in /config, or set HOME so that the shared file can be used',
    '1. default | api.example.invalid | model-c | priority - | default | key set | /config',
  ].join('\n'))

  const noTargetNoCfg = makeEnv({
    settings: { baseUrl: '', apiKey: '', model: '', endpointsFile: '' },
    configDir: undefined,
    hostText: CC_HOST_TEXT,
  })
  const rListT3Empty = await runSourceCommand('list', noTargetNoCfg.env)
  expect(rListT3Empty.failed).toBe(false)
  expect(rListT3Empty.text).toBe([
    'Endpoints file: none',
    'mutualist: no endpoints file: set endpoints_file in /config, or set HOME so that the shared file can be used',
    'No sources. Add one with /mutualist:source add <name> --base-url <url> --model <id>.',
  ].join('\n'))

  // Relative endpointsFile -> list gives T4 alone, failed: true
  const relEnv = makeEnv({ settings: { ...SETTINGS, endpointsFile: 'rel.json' } })
  const rListT4 = await runSourceCommand('list', relEnv.env)
  expect(rListT4.failed).toBe(true)
  expect(rListT4.text).toBe('mutualist: endpoints_file rel.json: the path must be absolute')

  // byPerson: false refuses all 5 write subcommands with T15 and zero fs writes, while list and test run
  for (const writeCmd of [
    'add x --base-url https://x.example.invalid/v1 --model m',
    'edit a --model m2',
    'remove a',
    'default a',
    'priority a 1',
  ]) {
    const wBot = makeEnv({ byPerson: false, hostText: CC_HOST_TEXT })
    wBot.f.files.set(SHARED_FILE, JSON.stringify({ endpoints: [{ name: 'a', base_url: 'https://a.example.invalid/v1', model: 'm' }] }))
    const r = await runSourceCommand(writeCmd, wBot.env)
    expect(r.failed).toBe(true)
    expect(r.text).toBe('mutualist: /mutualist:source changes sources only when you type it; nothing was changed.')
    expect(wBot.calls).toEqual([])
  }
  const wBotRead = makeEnv({ byPerson: false, hostText: CC_HOST_TEXT })
  expect((await runSourceCommand('list', wBotRead.env)).failed).toBe(false)
  expect((await runSourceCommand('test', wBotRead.env)).failed).toBe(false)

  // No change -> T6n
  const wNoop = makeEnv()
  wNoop.f.files.set(SHARED_FILE, JSON.stringify({
    endpoints: [{ name: 'a', base_url: 'https://api.example.invalid/v1', model: 'm', priority: 5 }],
  }, null, 2) + '\n')
  const rNoop = await runSourceCommand('priority a 5', wNoop.env)
  expect(rNoop.failed).toBe(false)
  expect(rNoop.text).toBe(`No change: ${SHARED_FILE} already says so.`)

  // Symlink target resolved by readTargetText gives T6, not T6n
  const wLink = makeEnv({
    hostText: CC_HOST_TEXT,
    statFile: async p => {
      if (p === SHARED_FILE) return { kind: 'file', size: 1, mtimeMs: 0, isLink: true, realPath: '/dot/ep.json' }
      throw new Error('ENOENT')
    },
  })
  wLink.f.files.set('/dot/ep.json', JSON.stringify({ endpoints: [{ name: 'fast', base_url: 'https://api.example.invalid/v1', model: 'm' }] }))
  const rLink = await runSourceCommand('priority fast 2', wLink.env)
  expect(rLink.failed).toBe(false)
  expect(rLink.text).toBe(
    `Saved ${SHARED_FILE}: priority of fast is 2. The next Agent call uses it; the Agent tool description shows it after /reload-plugins or in a new session.`,
  )
})

test('D17: hasKeyOption, maskKeyOptions, and tokenizing handle quotes, unclosed quotes, newlines, and multi-option lines', async () => {
  expect(maskKeyOptions('add x --model m --api-key V1')).toBe('add x --model m --api-key ***')
  expect(maskKeyOptions('add x --key=V1')).toBe('add x --key=***')
  expect(maskKeyOptions('--api-key A --key=B')).toBe('--api-key *** --key=***')
  expect(maskKeyOptions('add x "--api-key" V1')).toBe('add x "--api-key" ***')
  expect(maskKeyOptions('add x --api-key"V1"')).toBe('add x --api-key***')
  expect(maskKeyOptions('add x\n--api-key V1 --model m')).toBe('add x\n--api-key *** --model m')
  expect(maskKeyOptions('add x --api-key "AB CD" --model m')).toBe('add x --api-key *** --model m')
  expect(maskKeyOptions("add x --api-key 'V1")).toBe('add x --api-key ***')
  expect(maskKeyOptions('add x --api-key="V1')).toBe('add x --api-key=***')
  expect(maskKeyOptions('--key-file /k')).toBe('--key-file /k')
  expect(maskKeyOptions('add x --api-key')).toBe('add x --api-key')
  expect(maskKeyOptions('add x --api-key=')).toBe('add x --api-key=')
  expect(maskKeyOptions('add x "--api-key"=V1')).toBe('add x "--api-key"=***')

  for (const unclosed of ["add x --api-key 'V1", 'add x --api-key="V1', 'add x "--api-key" V1', 'add x --api-key"V1"', 'add x\n--api-key V1 --model m']) {
    expect(hasKeyOption(unclosed)).toBe(true)
    const { env } = makeEnv()
    const res = await runSourceCommand(unclosed, env)
    expect(res.failed).toBe(true)
    expect(res.text).toBe(KEY_ARGUMENT_REFUSAL)
  }

  // Quoted option value inside token: --model="a b"
  const { f, env } = makeEnv()
  const rQuoted = await runSourceCommand('add x --model="a b" --base-url https://x.example.invalid/v1', env)
  expect(rQuoted.failed).toBe(false)
  expect(JSON.parse(f.files.get(SHARED_FILE)!).endpoints[0].model).toBe('a b')
})

test('T2: every parse error reason and usage line matches the spec verbatim', async () => {
  const { env } = makeEnv({ hostText: CC_HOST_TEXT })
  const allUsage = [
    '/mutualist:source list',
    '/mutualist:source add <name> [--base-url <url>] [--model <id>] [--models a,b] [--runner builtin|opencode|pi] [--priority N] [--default] [--key-file <path>] [--context-tokens N]',
    '/mutualist:source edit <name> [the add options; none removes --models, --priority, --key-file, --context-tokens]',
    '/mutualist:source remove <name>',
    '/mutualist:source default <name>',
    '/mutualist:source priority <name> <N|none>',
    '/mutualist:source test [<name>] [--probe]',
  ].join('; ')

  const cases: [string, string][] = [
    ['', `mutualist: a subcommand is needed. Usage: ${allUsage}`],
    ['   \t ', `mutualist: a subcommand is needed. Usage: ${allUsage}`],
    ['bogus', `mutualist: unknown subcommand. Usage: ${allUsage}`],
    ['add x --model "unclosed', `mutualist: a quote is not closed. Usage: ${allUsage}`],
    ['list extra', 'mutualist: unexpected argument. Usage: /mutualist:source list'],
    ['list --probe', 'mutualist: --probe does not apply to list. Usage: /mutualist:source list'],
    ['add', 'mutualist: add needs a source name. Usage: /mutualist:source add '],
    ['add --model m', 'mutualist: add needs a source name before the options. Usage: /mutualist:source add '],
    ['edit', 'mutualist: edit needs a source name. Usage: /mutualist:source edit '],
    ['edit --model m', 'mutualist: edit needs a source name before the options. Usage: /mutualist:source edit '],
    ['remove', 'mutualist: remove needs a source name. Usage: /mutualist:source remove <name>'],
    ['remove --default', 'mutualist: remove needs a source name before the options. Usage: /mutualist:source remove <name>'],
    ['remove a extra', 'mutualist: unexpected argument. Usage: /mutualist:source remove <name>'],
    ['default', 'mutualist: default needs a source name. Usage: /mutualist:source default <name>'],
    ['default --default', 'mutualist: default needs a source name before the options. Usage: /mutualist:source default <name>'],
    ['priority', 'mutualist: priority needs a source name. Usage: /mutualist:source priority <name> <N|none>'],
    ['priority --default', 'mutualist: priority needs a source name before the options. Usage: /mutualist:source priority <name> <N|none>'],
    ['priority a', 'mutualist: priority needs a whole number or none. Usage: /mutualist:source priority <name> <N|none>'],
    ['priority a 1.5', 'mutualist: priority needs a whole number or none. Usage: /mutualist:source priority <name> <N|none>'],
    ['add x --default y', 'mutualist: unexpected argument. Usage: /mutualist:source add '],
    ['test --probe fast', 'mutualist: unexpected argument. Usage: /mutualist:source test [<name>] [--probe]'],
    ['test fast slow', 'mutualist: unexpected argument. Usage: /mutualist:source test [<name>] [--probe]'],
    ['add x --token=V2', 'mutualist: unknown option --token. Usage: /mutualist:source add '],
    ['add x --probe', 'mutualist: --probe does not apply to add. Usage: /mutualist:source add '],
    ['test --model m', 'mutualist: --model does not apply to test. Usage: /mutualist:source test [<name>] [--probe]'],
    ['add x --model m1 --model m2', 'mutualist: --model is given twice. Usage: /mutualist:source add '],
    ['test --probe --probe', 'mutualist: --probe is given twice. Usage: /mutualist:source test [<name>] [--probe]'],
    ['add x --model', 'mutualist: --model needs a value. Usage: /mutualist:source add '],
    ['add x --model --base-url u', 'mutualist: --model needs a value. Usage: /mutualist:source add '],
    ['add x --model=', 'mutualist: --model needs a value. Usage: /mutualist:source add '],
    ['add x --default=true', 'mutualist: --default takes no value. Usage: /mutualist:source add '],
    ['test --probe=true', 'mutualist: --probe takes no value. Usage: /mutualist:source test [<name>] [--probe]'],
    ['add x --priority 1.5', 'mutualist: --priority must be a whole number. Usage: /mutualist:source add '],
    ['add x --context-tokens abc', 'mutualist: --context-tokens must be a whole number. Usage: /mutualist:source add '],
    ['add x --models , ,', 'mutualist: --models needs at least one model id. Usage: /mutualist:source add '],
    ['add x --priority none', 'mutualist: none is allowed only on edit for --models, --priority, --key-file and --context-tokens, and as the priority value. Usage: /mutualist:source add '],
    ['edit x --model none', 'mutualist: none is allowed only on edit for --models, --priority, --key-file and --context-tokens, and as the priority value. Usage: /mutualist:source edit '],
    ['edit x', 'mutualist: edit needs at least one option. Usage: /mutualist:source edit '],
  ]

  for (const [cmd, expectedPrefix] of cases) {
    const res = await runSourceCommand(cmd, env)
    expect(res.failed).toBe(true)
    if (cmd === '' || cmd === '   \t ' || cmd === 'bogus' || cmd === 'add x --model "unclosed' || cmd.startsWith('list') || cmd.startsWith('remove') || cmd.startsWith('default') || cmd.startsWith('priority') || cmd.startsWith('test')) {
      expect(res.text).toBe(expectedPrefix)
    } else {
      expect(res.text.startsWith(expectedPrefix)).toBe(true)
    }
  }
})

test('AC2 (MUT-05): source command without hostText uses neutral settings wording (T3, T5, T6, T10) and noHostWords', async () => {
  // T3 without configDir / endpointsFile
  const noTarget = makeEnv({ settings: { ...SETTINGS, endpointsFile: '' }, configDir: undefined })
  const rT3 = await runSourceCommand('add x --base-url https://x.example.invalid/v1 --model m', noTarget.env)
  expect(rT3.failed).toBe(true)
  expect(rT3.text).toBe('mutualist: no endpoints file: set endpoints_file in settings, or set HOME so that the shared file can be used')
  noHostWords(rT3.text)

  // T10 Configure row in list
  const withCfg = makeEnv()
  withCfg.f.files.set(SHARED_FILE, JSON.stringify({ endpoints: [] }))
  const rList = await runSourceCommand('list', withCfg.env)
  expect(rList.failed).toBe(false)
  expect(rList.text).toBe([
    `Endpoints file: ${SHARED_FILE} (shared file)`,
    '1. default | api.example.invalid | model-c | priority - | default | key set | settings',
  ].join('\n'))
  noHostWords(rList.text)

  // T5 on edit/remove/priority default
  for (const cmd of ['edit default --model m', 'remove default', 'priority default 1']) {
    const r = await runSourceCommand(cmd, withCfg.env)
    expect(r.failed).toBe(true)
    expect(r.text).toBe('mutualist: default is the settings endpoint; change it in settings')
    noHostWords(r.text)
  }

  // T6 default default
  const t6Env = makeEnv({
    settings: { ...SETTINGS, endpointsFile: '/home/u/e.json' },
  })
  t6Env.f.files.set('/home/u/e.json', JSON.stringify({
    endpoints: [{ name: 'fast', base_url: 'https://api.example.invalid/v1', model: 'm', default: true }],
  }))
  const rT6 = await runSourceCommand('default default', t6Env.env)
  expect(rT6.failed).toBe(false)
  expect(rT6.text).toBe('Saved /home/u/e.json: the settings endpoint is the default. The next call uses it.')
  noHostWords(rT6.text)
})

test('MUT-06 (D15 / D30): hostText commandName/reloadHint, runSourceCommandTokens, usage flag, and countPinned hook', async () => {
  // Custom hostText commandName & reloadHint
  const custom = makeEnv({ hostText: { commandName: 'mutualist source', reloadHint: 'X.' } })
  const rCustomAdd = await runSourceCommand('add fast --base-url https://a.example.invalid/v1 --model m', custom.env)
  expect(rCustomAdd).toEqual({
    failed: false,
    text: `Saved ${SHARED_FILE}: added fast. X.\nNew file: keep its folder readable by you only (chmod 700 ${CONFIG_DIR}).`,
  })
  const rCustomUsage = await runSourceCommandTokens(['bogus'], custom.env)
  expect(rCustomUsage.failed).toBe(true)
  expect(rCustomUsage.usage).toBe(true)
  expect(rCustomUsage.text).toContain('mutualist source list;')

  const nonPerson = makeEnv({ byPerson: false, hostText: { commandName: 'mutualist source', reloadHint: 'X.' } })
  const rCustomT15 = await runSourceCommandTokens(['add', 'x', '--base-url', 'https://x.example.invalid/v1', '--model', 'm'], nonPerson.env)
  expect(rCustomT15).toEqual({
    failed: true,
    usage: false,
    text: 'mutualist: mutualist source changes sources only when you type it; nothing was changed.',
  })

  // Claude Code hostText produces exact MUT-04 wording
  const cc = makeEnv({ hostText: CC_HOST_TEXT })
  const rCc = await runSourceCommandTokens(['add', 'fast', '--base-url', 'https://a.example.invalid/v1', '--model', 'm'], cc.env)
  expect(rCc).toEqual({
    failed: false,
    usage: false,
    text: `Saved ${SHARED_FILE}: added fast. The next Agent call uses it; the Agent tool description shows it after /reload-plugins or in a new session.\nNew file: keep its folder readable by you only (chmod 700 ${CONFIG_DIR}).`,
  })

  // Empty token value is preserved (not treated as missing option value)
  const emptyVal = makeEnv()
  const rEmptyModel = await runSourceCommandTokens(['add', 'x', '--base-url', 'https://x.example.invalid/v1', '--model', ''], emptyVal.env)
  expect(rEmptyModel.failed).toBe(true)
  expect(rEmptyModel.usage).toBe(false)
  expect(rEmptyModel.text).toContain('needs a non-empty string model')

  // Token key scan -> T1, usage: false
  for (const toks of [['--api-key=v'], ['add', 'x', '--api-key', 'v'], ['edit', 'x', '--key=v'], ['add', 'x', '--api_key', 'v']]) {
    const rKey = await runSourceCommandTokens(toks, emptyVal.env)
    expect(rKey).toEqual({ text: KEY_ARGUMENT_REFUSAL, failed: true, usage: false })
  }

  // usage flag: true for T2, false for T1, T6, and T13
  const rT2 = await runSourceCommandTokens(['list', '--probe'], emptyVal.env)
  expect(rT2.usage).toBe(true)
  expect(rT2.failed).toBe(true)

  const t13Env = makeEnv()
  t13Env.f.files.set(SHARED_FILE, JSON.stringify({ endpoints: [{ name: 'fast', base_url: 'https://a.example.invalid/v1', model: 'm' }] }))
  const origRead = t13Env.f.deps.readFile
  let readN = 0
  t13Env.f.deps.readFile = async p => {
    const txt = await origRead(p)
    if (p === SHARED_FILE && ++readN === 2) return JSON.stringify({ endpoints: [{ name: 'fast', base_url: 'https://a.example.invalid/v1', model: 'other' }] })
    return txt
  }
  const rT13 = await runSourceCommandTokens(['priority', 'fast', '2'], t13Env.env)
  expect(rT13.failed).toBe(true)
  expect(rT13.usage).toBe(false)
  expect(rT13.text).toContain('was changed by another writer')

  // countPinned hook overrides default conversation counting
  const pinnedSeen: string[] = []
  const wHook = makeEnv({
    countPinned: async name => { pinnedSeen.push(name); return 3 },
  })
  wHook.f.files.set(SHARED_FILE, JSON.stringify({ endpoints: [{ name: 'fast', base_url: 'https://a.example.invalid/v1', model: 'm' }] }))
  const rHook = await runSourceCommandTokens(['remove', 'fast'], wHook.env)
  expect(pinnedSeen).toEqual(['fast'])
  expect(rHook.failed).toBe(false)
  expect(rHook.text).toContain('Warning: 3 saved conversation(s) are pinned to fast;')

  const wHookUndef = makeEnv({ countPinned: async () => undefined })
  wHookUndef.f.files.set(SHARED_FILE, JSON.stringify({ endpoints: [{ name: 'fast', base_url: 'https://a.example.invalid/v1', model: 'm' }] }))
  const rHookUndef = await runSourceCommandTokens(['remove', 'fast'], wHookUndef.env)
  expect(rHookUndef.failed).toBe(false)
  expect(rHookUndef.text).toContain('Warning: saved conversations could not be counted;')
})

test('SA-2: prototype property subcommands are rejected with byPerson: false and leave endpoints.json and priority untouched', async () => {
  const seed = JSON.stringify({
    endpoints: [{ name: 'fast', base_url: 'https://api.example.invalid/v1', model: 'm1', priority: 7 }],
  }, null, 2) + '\n'

  for (const protoSub of ['constructor', 'toString', '__proto__', 'valueOf', 'hasOwnProperty']) {
    for (const byPerson of [false, true]) {
      const { f, env, calls } = makeEnv({ byPerson, hostText: CC_HOST_TEXT })
      f.files.set(SHARED_FILE, seed)

      const res = await runSourceCommand(`${protoSub} fast`, env)
      expect(res.failed).toBe(true)
      expect(res.text).toContain('unknown subcommand')
      expect(f.files.get(SHARED_FILE)).toBe(seed)
      expect(JSON.parse(f.files.get(SHARED_FILE)!).endpoints[0].priority).toBe(7)
      expect(f.files.has(SHARED_FILE + '.bak')).toBe(false)
      expect(calls).toEqual([])

      const tokRes = await runSourceCommandTokens([protoSub, 'fast'], env)
      expect(tokRes.failed).toBe(true)
      expect(tokRes.usage).toBe(true)
      expect(tokRes.text).toContain('unknown subcommand')
      expect(f.files.get(SHARED_FILE)).toBe(seed)
      expect(calls).toEqual([])
    }
  }
})
