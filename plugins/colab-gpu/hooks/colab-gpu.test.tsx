// Tests for the colab-gpu Claude Code hooks module: pure state helpers + full pane interactions in memory.
import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import {
  FALLBACK_RECIPES,
  PANE_ID,
  applyRecipeToDraft,
  buildDeployArgv,
  computeServerPollMs,
  defaultDriveCacheForRecipe,
  fit,
  formatActiveBudget,
  formatAge,
  formatDeployBudgetSummary,
  formatRelayStatusLine,
  initialState,
  isLargeCheckpointRecipe,
  maskSecret,
  pad,
  parseHistoryJson,
  parsePresetsJson,
  parseRecipesJson,
  parseStatusJson,
  progressBar,
  recipeAutoGpus,
  sanitizeRelayStatus,
  sanitizeServerState,
} from './state'

const composer = { origin: { kind: 'composer' as const }, presentation: { isFullscreen: false, columns: 120 } }
const runCmd = ($: Engine, command: string, args = '') => $.command.run({ command, args, ...composer })
const startSession = ($: Engine) => $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
const mountPane = ($: Engine) =>
  $.ui.mount({
    plugin: 'colab-gpu',
    surface: 'terminal',
    component: 'Pane',
    requestId: PANE_ID,
    props: { title: 'colab-gpu', isFocused: true, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
  })
type Mounted = Awaited<ReturnType<typeof mountPane>>
const allText = async (ui: Mounted) => {
  const texts = (await ui.findAll({ type: 'Text' })).map(t => t.text)
  const btns = (await ui.findAll({ type: 'Button' })).map(b => b.text)
  return [...texts, ...btns].join('\n')
}

test('state helpers: recipe selection, AUTO failover preservation, argv builder, masking, JSON parsing', () => {
  const s = initialState()
  expect(s.draft.recipe).toBe('qwen4-fp8')
  expect(s.draft.gpu).toBe('AUTO')
  expect(s.draft.model).toBe('Qwen/Qwen4-35B-A3B-FP8')
  expect(recipeAutoGpus(FALLBACK_RECIPES, 'qwen4-fp8')).toEqual(['G4', 'H100', 'A100'])
  expect(recipeAutoGpus(FALLBACK_RECIPES, 'qwen4-gguf')).toEqual(['L4', 'G4', 'T4'])

  // Switching recipe while on AUTO preserves AUTO
  const ggufAuto = applyRecipeToDraft(s.draft, 'qwen4-gguf', FALLBACK_RECIPES)
  expect(ggufAuto.gpu).toBe('AUTO')
  expect(ggufAuto.highMem).toBe(true)

  // Switching recipe after explicitly picking a GPU updates to the recipe default GPU
  const ggufExplicit = applyRecipeToDraft({ ...s.draft, gpu: 'G4' }, 'qwen4-gguf', FALLBACK_RECIPES)
  expect(ggufExplicit.gpu).toBe('L4')
  expect(ggufExplicit.highMem).toBe(true)

  const argv = buildDeployArgv('/p/bin/colab-gpu', s.draft)
  expect(argv).toEqual([
    '/p/bin/colab-gpu', 'up',
    '--recipe', 'qwen4-fp8',
    '--gpu', 'AUTO',
    '--model', 'Qwen/Qwen4-35B-A3B-FP8',
    '--port', '8000',
    '--no-high-mem', '--no-drive-cache', '--no-wait', '--json',
  ])

  const waitArgv = buildDeployArgv('/p/bin/colab-gpu', { ...s.draft, waitGpu: true })
  expect(waitArgv).toContain('--wait-gpu')
  expect(waitArgv).toContain('--detach')

  const budgetArgv = buildDeployArgv('/p/bin/colab-gpu', { ...s.draft, maxRuntimeMin: '90', maxCu: '12.5' })
  expect(budgetArgv).toContain('--max-runtime-min')
  expect(budgetArgv[budgetArgv.indexOf('--max-runtime-min') + 1]).toBe('90')
  expect(budgetArgv).toContain('--max-cu')
  expect(budgetArgv[budgetArgv.indexOf('--max-cu') + 1]).toBe('12.5')

  const zeroBudgetArgv = buildDeployArgv('/p/bin/colab-gpu', { ...s.draft, maxRuntimeMin: '0', maxCu: '0' })
  expect(zeroBudgetArgv[zeroBudgetArgv.indexOf('--max-runtime-min') + 1]).toBe('0')
  expect(zeroBudgetArgv[zeroBudgetArgv.indexOf('--max-cu') + 1]).toBe('0')

  expect(maskSecret('')).toBe('(unset)')
  expect(maskSecret(null)).toBe('(unset)')
  expect(maskSecret('sk-colab-1234567890abcdef')).toBe('sk-colab-...cdef')
  expect(progressBar(2, 4, 8)).toBe('████░░░░')
  expect(fit(null, 8)).toBe('')
  expect(fit(undefined, 8)).toBe('')
  expect(pad(null, 4)).toBe('    ')
  expect(fit('abcdef', 4)).toBe('abc…')

  expect(parseStatusJson('{"active":[{"session":"q","recipe":"qwen4-fp8","model":"Qwen/Qwen4-35B-A3B-FP8","gpu":"G4","url":"http://127.0.0.1:8000/v1","api_key_masked":"sk-colab-...1111","tunnel_alive":true,"http_ready":true,"http_status":"HTTP 200"}]}')).toHaveLength(1)
  expect(parseHistoryJson('{"history":[{"id":2,"ts":"2026-12-10T00:00:00Z","session":"q","recipe":"qwen4-fp8","model":"Qwen/Qwen4-35B-A3B-FP8","gpu":"G4","local_port":8000,"status":"ready"}]}')[0]?.id).toBe(2)
  const sanitizedHis = parseHistoryJson('{"history":[{"id":null,"recipe":null,"model":null,"gpu":null,"status":null}]}')
  expect(sanitizedHis[0]).toEqual({ id: 1, ts: '', session: '', recipe: '', model: '', gpu: '', local_port: 8000, status: 'unknown' })
  expect(parsePresetsJson('{"presets":{"q4":{"recipe":"qwen4-fp8","gpu":"G4","model":"Qwen/Qwen4-35B-A3B-FP8","local_port":8000}}}')[0]?.name).toBe('q4')
})

function stubCli(
  on: On,
  opts?: {
    holdUp?: boolean
    holdServerStatus?: boolean
    history?: unknown[]
    presets?: Record<string, unknown>
    serverState?: Record<string, unknown> | null
    pollIdleS?: number
    pollActiveS?: number
    driveCache?: boolean
    relaySync?: boolean
    relayStatus?: Record<string, unknown>
    relaySyncResult?: Record<string, unknown>
    maxRuntimeMin?: number
    maxCu?: number
    activeExtra?: Record<string, unknown>
  },
) {
  mock.store(on)
  const clock = mock.clock(on)
  const calls: string[][] = []
  const timeouts: number[] = []
  const opened: string[] = []
  const toasts: string[] = []
  let deployed = false
  let relaySyncEnabled = opts?.relaySync ?? true
  let detachedProgress: Record<string, unknown> | null = null
  let lastDeploy: Record<string, unknown> | null = null
  let serverState: Record<string, unknown> | null = opts?.serverState === undefined ? {
    ok: true,
    cached: false,
    stale: false,
    auth_required: false,
    error: '',
    fetched_at: '2026-12-13T06:00:00Z',
    fetched_epoch: Math.floor(Date.now() / 1000),
    age_s: 5,
    usage: { balance_cu: 2000.0, rate_cu_hr: 0.0, assignments_count: 0, stdout: 'Balance: 2000.00 CU (rate: 0.00 CU/h)' },
    sessions: [],
    count: 0,
    managed_count: 0,
    unmanaged_count: 0,
    billing_warning: false,
    billing_warning_text: '',
  } : opts.serverState
  let holdNextServerStatus = Boolean(opts?.holdServerStatus)
  let releaseServerStatusFn: (() => void) | null = null
  const presetsState: Record<string, unknown> = { ...(opts?.presets ?? {}) }
  const historyState: unknown[] = opts?.history ?? [
    { id: 1, ts: '2026-12-10T23:00:00Z', session: 'qwen4-fp8-g4', recipe: 'qwen4-fp8', model: 'Qwen/Qwen4-35B-A3B-FP8', gpu: 'G4', local_port: 8000, status: 'ready' },
  ]
  let releaseUp: ((v: { value: { exitCode: number; stdout: string; stderr: string; isStdoutTruncated: boolean; isStderrTruncated: boolean } }) => void) | null = null
  const ok = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })

  on('session.start', (_$, ev) => ({ cwd: (ev as { cwd?: string }).cwd ?? '/tmp' }))
  on('ui.open', (_$, ev) => {
    const id = String((ev as { id?: string }).id ?? '')
    if (id && !opened.includes(id)) opened.push(id)
    return { value: undefined }
  })
  on('ui.close', (_$, ev) => {
    const id = String((ev as { id?: string }).id ?? '')
    const i = opened.indexOf(id)
    if (i >= 0) opened.splice(i, 1)
    return { value: undefined }
  })
  on('ui.panes', () => ({ value: opened.map(id => ({ id, title: id })) }))
  on('ui.toast', (_$, ev) => {
    toasts.push(String((ev as { text?: string }).text ?? ''))
    return { value: undefined }
  })

  on('process.run', (_$, ev) => {
    const argv = ev.argv as string[]
    calls.push(argv)
    timeouts.push(Number((ev as { init?: { timeoutMs?: number } }).init?.timeoutMs ?? 0))
    // argv is ['python3', '<plugin_root>/skills/colab-gpu/bin/colab-gpu', sub, ...]
    const sub = argv[0] === 'python3' ? argv[2] : argv[1]
    const activeNow = deployed ? [{
      session: 'qwen4-fp8-g4',
      recipe: 'qwen4-fp8',
      model: 'Qwen/Qwen4-35B-A3B-FP8',
      gpu: 'G4',
      url: 'http://127.0.0.1:8000/v1',
      api_key_masked: 'sk-colab-...beef',
      tunnel_alive: true,
      http_ready: true,
      http_status: 'HTTP 200',
      elapsed_min: 42,
      max_runtime_min: opts?.maxRuntimeMin ?? 120,
      remaining_min: 78,
      max_cu: opts?.maxCu ?? 20,
      est_cu_spent: 1.4,
      remaining_cu: 18.6,
      guard_pid: 4321,
      guard_alive: true,
      ...(opts?.activeExtra ?? {}),
    }] : []
    const defaultRelayStatus = opts?.relayStatus ?? {
      available: true,
      enabled: relaySyncEnabled,
      status: relaySyncEnabled ? 'configured' : 'disabled',
      config_path: '/tmp/relay-config.json',
      relayctl: '/usr/local/bin/relayctl',
      synced_aliases: deployed ? ['colab-qwen4-fp8-g4'] : [],
      warning: '',
    }
    if (sub === 'snapshot') {
      return ok(JSON.stringify({
        progress: detachedProgress,
        last_deploy: lastDeploy,
        active: activeNow,
        history: historyState,
        presets: presetsState,
        doctor: { ok: true, checks: [{ name: 'google-colab-cli', status: 'PASS', detail: '0.8.1' }] },
        recipes: FALLBACK_RECIPES,
        config: {
          default_gpu: 'G4',
          default_recipe: 'qwen4-fp8',
          default_port: 8000,
          api_key_mode: 'fixed',
          api_key: 'sk-colab-...beef',
          hf_token: '(unset)',
          drive_cache: Boolean(opts?.driveCache),
          relay_sync: relaySyncEnabled,
          relay_config_file: '',
          relay_bin: '',
          max_runtime_min: opts?.maxRuntimeMin ?? 120,
          max_cu: opts?.maxCu ?? 20,
          notify_webhook: 'https://ntfy.sh/...opic',
          wait_interval_s: 60,
          wait_max_min: 30,
          server_poll_idle_s: opts?.pollIdleS ?? 60,
          server_poll_active_s: opts?.pollActiveS ?? 300,
        },
        relay_status: defaultRelayStatus,
        gpu_busy: { G4: { ts: '2026-12-11T23:45:00Z', epoch: Math.floor(Date.now() / 1000), reason: '503' } },
        server_state: serverState,
      }))
    }
    if (sub === 'server-status' || sub === 'sessions') {
      if (holdNextServerStatus) {
        holdNextServerStatus = false
        return new Promise(resolve => {
          releaseServerStatusFn = () => resolve(ok(JSON.stringify(serverState ?? {})))
        })
      }
      return ok(JSON.stringify(serverState ?? { ok: false, error: 'no cached server state', sessions: [], count: 0, managed_count: 0, unmanaged_count: 0, billing_warning: false, billing_warning_text: '', usage: { balance_cu: null, rate_cu_hr: null, assignments_count: null, stdout: '' } }))
    }
    if (sub === 'progress') {
      return ok(JSON.stringify({
        progress: detachedProgress,
        last_deploy: lastDeploy,
        active: activeNow,
        logs: deployed ? { 'qwen4-fp8-g4': ['[stage] GPU check: RTX PRO 6000', 'Fetching 12 files: 50%'] } : {},
        gpu_busy: { G4: { ts: '2026-12-11T23:45:00Z', epoch: Math.floor(Date.now() / 1000), reason: '503' } },
      }))
    }
    if (sub === 'status') {
      return ok(JSON.stringify({ active: activeNow, count: activeNow.length }))
    }
    if (sub === 'up') {
      if (argv.includes('--detach')) {
        detachedProgress = {
          active: true,
          state: 'running',
          pid: 7777,
          step: 1,
          total: 4,
          round: 2,
          stage: 'All GPUs busy (round 2) — retrying in 58s (27m left)…',
          session: 'qwen4-fp8-g4',
          gpu: 'AUTO',
          model: 'Qwen/Qwen4-35B-A3B-FP8',
        }
        return ok(JSON.stringify({ detached: true, pid: 7777, session: 'qwen4-fp8-g4', gpu: 'AUTO', model: 'Qwen/Qwen4-35B-A3B-FP8', url: 'http://127.0.0.1:8000/v1', wait_gpu: true }))
      }
      if (opts?.holdUp) {
        return new Promise(resolve => {
          releaseUp = resolve
        })
      }
      deployed = true
      return ok(JSON.stringify({ session: 'qwen4-fp8-g4', url: 'http://127.0.0.1:8000/v1' }))
    }
    if (sub === 'cancel') {
      detachedProgress = null
      if (releaseUp) {
        releaseUp({ value: { exitCode: 1, stdout: JSON.stringify({ error: 'Deploy cancelled.' }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
        releaseUp = null
      }
      return ok(JSON.stringify({ cancelled: true, pid: 4242, killed: true, session: 'qwen4-fp8-g4', session_stopped: false, warnings: [] }))
    }
    if (sub === 'down') {
      const remIdx = argv.indexOf('--remote')
      if (remIdx >= 0 && argv[remIdx + 1]) {
        const target = argv[remIdx + 1]!
        if (serverState && Array.isArray(serverState.sessions)) {
          const remaining = (serverState.sessions as Array<{ endpoint?: string }>).filter(s => s.endpoint !== target)
          serverState = {
            ...serverState,
            sessions: remaining,
            count: remaining.length,
            unmanaged_count: remaining.filter(s => !(s as { managed?: boolean }).managed).length,
            usage: { ...(serverState.usage as Record<string, unknown>), rate_cu_hr: remaining.length ? 12.35 : 0.0, assignments_count: remaining.length },
            billing_warning: remaining.length > 0,
            billing_warning_text: remaining.length > 0 ? 'still active' : '',
          }
        }
        return ok(JSON.stringify({ ok: true, target, stopped: [target], warnings: [] }))
      }
      deployed = false
      return ok(JSON.stringify({ stopped: ['qwen4-fp8-g4'], stopped_remote: [], warnings: [] }))
    }
    if (sub === 'info') {
      return ok(JSON.stringify({ url: 'http://127.0.0.1:8000/v1', model: 'Qwen/Qwen4-35B-A3B-FP8', api_key: 'sk-colab-000011112222beef' }))
    }
    if (sub === 'history') {
      return ok(JSON.stringify({ history: historyState }))
    }
    if (sub === 'replay') {
      deployed = true
      return ok(JSON.stringify({ session: 'qwen4-fp8-g4', url: 'http://127.0.0.1:8000/v1' }))
    }
    if (sub === 'preset') {
      const action = argv[0] === 'python3' ? argv[3] : argv[2]
      const name = argv[0] === 'python3' ? argv[4] : argv[3]
      if (action === 'save' && name) {
        presetsState[name] = { recipe: 'qwen4-fp8', gpu: 'G4', model: 'Qwen/Qwen4-35B-A3B-FP8', local_port: 8000 }
        return ok(JSON.stringify({ saved: name }))
      }
      if (action === 'rm' && name) {
        delete presetsState[name]
        return ok(JSON.stringify({ removed: name }))
      }
      if (action === 'run' && name) {
        deployed = true
        return ok(JSON.stringify({ session: 'qwen4-fp8-g4', url: 'http://127.0.0.1:8000/v1' }))
      }
      return ok(JSON.stringify({ presets: presetsState }))
    }
    if (sub === 'doctor') {
      return ok(JSON.stringify({ ok: true, checks: [{ name: 'google-colab-cli', status: 'PASS', detail: '0.8.1' }] }))
    }
    if (sub === 'recipes') {
      return ok(JSON.stringify({ recipes: FALLBACK_RECIPES }))
    }
    if (sub === 'config') {
      const setArg = argv.find(a => a.startsWith('relay_sync='))
      if (setArg) relaySyncEnabled = setArg.endsWith('true')
      return ok(JSON.stringify({
        default_gpu: 'G4',
        default_recipe: 'qwen4-fp8',
        default_port: 8000,
        api_key_mode: 'fixed',
        api_key: 'sk-colab-...beef',
        hf_token: '(unset)',
        drive_cache: false,
        relay_sync: relaySyncEnabled,
        relay_config_file: '',
        relay_bin: '',
        max_runtime_min: opts?.maxRuntimeMin ?? 120,
        max_cu: opts?.maxCu ?? 20,
      }))
    }
    if (sub === 'relay') {
      const res = opts?.relaySyncResult ?? {
        synced: true,
        status: 'synced',
        available: true,
        warning: '',
        config_path: '/tmp/relay-config.json',
        relayctl: '/usr/local/bin/relayctl',
        aliases: deployed ? ['colab-qwen4-fp8-g4'] : [],
      }
      return ok(JSON.stringify(res))
    }
    if (sub === 'install') {
      return ok(JSON.stringify({ ok: true, stdout: 'Installed colab-gpu', stderr: '' }))
    }
    if (sub === 'auth-url') {
      return ok(JSON.stringify({ ok: true, url: 'https://accounts.google.com/o/oauth2/auth?mock=1' }))
    }
    if (sub === 'auth-finish') {
      return ok(JSON.stringify({ ok: true, token_path: '/tmp/token.json', usage: 'Balance: 2000.00 CU' }))
    }
    if (sub === 'usage') {
      return ok(JSON.stringify({ ok: true, stdout: 'Balance: 2000.00 CU', stderr: '' }))
    }
    if (sub === 'notify-test') {
      return ok(JSON.stringify({ ok: true, bell: false, desktop: false, webhook: true, webhook_configured: true, webhook_error: '' }))
    }
    return ok('')
  })

  return {
    clock,
    calls,
    timeouts,
    opened,
    toasts,
    setServerState(nextState: Record<string, unknown> | null) {
      serverState = nextState
    },
    releaseServerStatus() {
      if (releaseServerStatusFn) {
        const fn = releaseServerStatusFn
        releaseServerStatusFn = null
        fn()
      }
    },
    finishDetached(status: 'ok' | 'error' = 'ok') {
      detachedProgress = null
      if (status === 'ok') {
        deployed = true
        lastDeploy = {
          status: 'ok',
          session: 'qwen4-fp8-g4',
          gpu: 'G4',
          model: 'Qwen/Qwen4-35B-A3B-FP8',
          url: 'http://127.0.0.1:8000/v1',
          error: '',
          ts: '2026-12-12T07:05:00Z',
          worker_pid: 7777,
        }
      } else {
        lastDeploy = {
          status: 'error',
          session: 'qwen4-fp8-g4',
          gpu: 'G4',
          model: 'Qwen/Qwen4-35B-A3B-FP8',
          url: '',
          error: 'Timed out waiting for a free GPU',
          ts: '2026-12-12T07:05:01Z',
          worker_pid: 7777,
        }
      }
    },
  }
}

test('pane lifecycle: /colab-gpu opens pane, deploys Qwen4 on G4, reveals key, stops cleanly', async ($, on) => {
  const rec = stubCli(on)
  await startSession($)

  await runCmd($, 'colab-gpu')
  expect(rec.opened).toContain(PANE_ID)

  const ui = await mountPane($)
  await new Promise(r => setTimeout(r, 20))
  let txt = await allText(ui)
  expect(txt).toContain('qwen4-fp8')
  expect(txt).toContain('[0] AUTO')
  expect(txt).toContain('first free (G4→H100→A100)')
  expect(txt).toContain('[busy 503]')
  expect(txt).toContain('96 GB')

  // Switching recipe while on AUTO keeps AUTO active and updates dynamic failover order
  await ui.press({ key: 'rec-qwen4-gguf' })
  await new Promise(r => setTimeout(r, 10))
  txt = await allText(ui)
  expect(txt).toContain('unsloth/Qwen4-35B-A3B-GGUF:Q4_K_M')
  expect(txt).toContain('first free (L4→G4→T4)')
  expect(txt).toContain('Deploy qwen4-gguf on AUTO')

  // Explicitly select G4, switch back to qwen4-fp8, then re-select AUTO via hotkey [0]
  await ui.press({ key: 'gpu-G4' })
  await ui.press({ key: 'rec-qwen4-fp8' })
  await new Promise(r => setTimeout(r, 10))
  txt = await allText(ui)
  expect(txt).toContain('Deploy qwen4-fp8 on G4')

  await ui.press({ key: 'gpu-AUTO' })
  await new Promise(r => setTimeout(r, 10))
  txt = await allText(ui)
  expect(txt).toContain('Deploy qwen4-fp8 on AUTO')

  // Press Deploy button -> calls bin/colab-gpu up --gpu AUTO (with timeoutMs >= 180_000) and switches to Active tab
  await ui.press({ key: 'cg-deploy' })
  await new Promise(r => setTimeout(r, 20))
  const upIdx = rec.calls.findIndex(argv => argv.includes('up'))
  expect(upIdx).toBeGreaterThanOrEqual(0)
  expect(rec.calls[upIdx]).toContain('AUTO')
  expect(rec.timeouts[upIdx]!).toBeGreaterThanOrEqual(180_000)
  txt = await allText(ui)
  expect(txt).toContain('http://127.0.0.1:8000/v1')
  expect(txt).toContain('Qwen/Qwen4-35B-A3B-FP8')
  expect(txt).toContain('sk-colab-...beef')

  // Reveal API key
  await ui.press({ key: 'cg-reveal' })
  await new Promise(r => setTimeout(r, 20))
  txt = await allText(ui)
  expect(txt).toContain('sk-colab-000011112222beef')

  // Stop all -> calls bin/colab-gpu down --all and clears active view
  await ui.press({ key: 'cg-stopall' })
  await new Promise(r => setTimeout(r, 20))
  txt = await allText(ui)
  expect(txt).toContain('No active Colab deployments')

  // Switch to Auth tab -> pick Install and Check CU directly from the action list
  await ui.press({ key: 'tab-auth' })
  await new Promise(r => setTimeout(r, 20))
  await ui.press({ key: 'auth-install' })
  await new Promise(r => setTimeout(r, 20))
  txt = await allText(ui)
  expect(txt).toContain('installed google-colab-cli')

  await ui.press({ key: 'auth-usage' })
  await new Promise(r => setTimeout(r, 20))
  txt = await allText(ui)
  expect(txt).toContain('Balance: 2000.00 CU')

  // In-pane 2-step OAuth2 login: press login -> shows URL -> enter code + submit
  await ui.press({ key: 'auth-login' })
  await new Promise(r => setTimeout(r, 20))
  txt = await allText(ui)
  expect(txt).toContain('https://accounts.google.com/o/oauth2/auth?mock=1')
  await ui.input({ key: 'cg-oauth-code', text: '4/mock-auth-code', kind: 'change' })
  await ui.press({ key: 'cg-oauth-submit' })
  await new Promise(r => setTimeout(r, 20))
  txt = await allText(ui)
  expect(txt).toContain('logged into Google Colab')
})

test('cancelDeploy: pressing [c] Cancel deploy during deploying calls cancel --json and resets banner', async ($, on) => {
  const rec = stubCli(on, { holdUp: true })
  await startSession($)

  await runCmd($, 'colab-gpu')
  const ui = await mountPane($)
  await new Promise(r => setTimeout(r, 20))

  // Start deploy (stays in-flight because holdUp is true)
  await ui.press({ key: 'cg-deploy' })
  await new Promise(r => setTimeout(r, 20))

  let txt = await allText(ui)
  expect(txt).toContain('[c] Cancel deploy')
  expect(txt).toContain('Provisioning')

  // Recipe hotkeys must be disabled while deploying (no hotkey collision with [c])
  const ggufBtn = await ui.find({ key: 'rec-qwen4-gguf' })
  expect(ggufBtn.text).not.toContain('[c]')

  // Double-deploy guard: pressing cg-deploy again while in-flight must NOT trigger a second `up` call
  const deployBtn = await ui.find({ key: 'cg-deploy' })
  expect(deployBtn.text).toContain('Deploying')
  await ui.press({ key: 'cg-deploy' })
  await new Promise(r => setTimeout(r, 15))
  expect(rec.calls.filter(argv => argv.includes('up'))).toHaveLength(1)

  // Cancel deploy -> invokes `cancel --json`, clears progress banner, shows confirmation note
  await ui.press({ key: 'cg-cancel-deploy' })
  await new Promise(r => setTimeout(r, 30))

  const cancelCall = rec.calls.find(argv => argv.includes('cancel'))
  expect(cancelCall).toBeDefined()
  expect(cancelCall).toContain('--json')

  txt = await allText(ui)
  expect(txt).toContain('cancelled deploy')
  expect(txt).not.toContain('[c] Cancel deploy')
})

test('wait-gpu detached deploy: [w] spawns --wait-gpu --detach, polls last_deploy, fires toast, and [b] tests notifications', async ($, on) => {
  const rec = stubCli(on)
  await startSession($)

  await runCmd($, 'colab-gpu')
  const ui = await mountPane($)
  await new Promise(r => setTimeout(r, 20))

  let txt = await allText(ui)
  expect(txt).toContain('[w] wait-gpu:off')

  // Toggle wait-gpu ON via cg-waitgpu
  await ui.press({ key: 'cg-waitgpu' })
  await new Promise(r => setTimeout(r, 10))
  txt = await allText(ui)
  expect(txt).toContain('[w] wait-gpu:ON')

  // Deploy with wait-gpu enabled -> spawns detached worker (--wait-gpu --detach) with short spawn timeout
  await ui.press({ key: 'cg-deploy' })
  await new Promise(r => setTimeout(r, 25))
  const upIdx = rec.calls.findIndex(argv => argv.includes('up'))
  expect(upIdx).toBeGreaterThanOrEqual(0)
  expect(rec.calls[upIdx]).toContain('--wait-gpu')
  expect(rec.calls[upIdx]).toContain('--detach')
  expect(rec.timeouts[upIdx]!).toBeLessThanOrEqual(30_000)

  // While waiting in background, progress banner shows [c] Cancel deploy and double-deploy is blocked
  txt = await allText(ui)
  expect(txt).toContain('[c] Cancel deploy')
  await ui.press({ key: 'cg-deploy' })
  expect(rec.calls.filter(argv => argv.includes('up'))).toHaveLength(1)

  // First poll tick shows live round 2 retry countdown from progress.json
  await rec.clock.advance(6_000)
  await new Promise(r => setTimeout(r, 25))
  txt = await allText(ui)
  expect(txt).toContain('round 2')

  // Worker completes -> next poll observes last_deploy=ok, fires $.ui.toast, switches to Active tab
  rec.finishDetached('ok')
  await rec.clock.advance(6_000)
  await new Promise(r => setTimeout(r, 30))
  expect(rec.toasts.some(t => t.includes('GPU assigned'))).toBe(true)
  txt = await allText(ui)
  expect(txt).toContain('http://127.0.0.1:8000/v1')
  expect(txt).not.toContain('[c] Cancel deploy')

  // Toggle wait-gpu back OFF so module-level state is clean
  await ui.press({ key: 'tab-deploy' })
  await new Promise(r => setTimeout(r, 10))
  await ui.press({ key: 'cg-waitgpu' })

  // Switch to Auth tab -> verify webhook status & [b] Test notification
  await ui.press({ key: 'tab-auth' })
  await new Promise(r => setTimeout(r, 20))
  txt = await allText(ui)
  expect(txt).toContain('[b] Test notification (webhook: configured)')
  await ui.press({ key: 'auth-test-notify' })
  await new Promise(r => setTimeout(r, 20))
  expect(rec.calls.some(argv => argv.includes('notify-test'))).toBe(true)
  expect(rec.toasts.some(t => t.includes('test notification sent'))).toBe(true)
})

test('PromptHint segment: renders ⚡ colab-gpu beside existing hint and opens pane on press', async ($, on) => {
  const rec = stubCli(on)
  on('ui.render', { component: 'PromptHint' }, (ctx, ev) => {
    const { Text } = ctx.ui.resolve(ev)
    return <Text key="engine-hint">engine-hint</Text>
  })
  await startSession($)

  const hint = await $.ui.mount({
    plugin: 'colab-gpu',
    surface: 'terminal',
    component: 'PromptHint',
    props: {} as never,
  })
  const txt = await allText(hint)
  expect(txt).toContain('engine-hint')
  expect(txt).toContain('⚡')
  expect(txt).toContain('colab-gpu')

  await hint.press({ key: 'colab-gpu-hint' })
  await new Promise(r => setTimeout(r, 20))
  expect(rec.opened).toContain(PANE_ID)
})

test('history tab: renders realistic and edge-case history & presets, navigates j/k, toggles t, saves preset s, and replays p', async ($, on) => {
  const rec = stubCli(on, {
    history: [
      { id: 2, ts: '2026-12-12T12:37:27Z', session: 'qwen4-fp8-g4', recipe: 'qwen4-fp8', model: 'Qwen/Qwen4-35B-A3B-FP8', gpu: 'G4', local_port: 8000, status: 'starting' },
      { id: 1, ts: '2026-12-12T05:40:34Z', session: 'llamacpp-l4', recipe: 'llamacpp', model: 'unsloth/Qwen4-35B-A3B-GGUF:Q4_K_M', gpu: null, local_port: 8000 },
      { id: 1, ts: '2026-12-12T04:00:00Z', session: 'custom-row', recipe: null, model: undefined, gpu: undefined, status: null },
    ],
    presets: {
      fast: { recipe: 'qwen4-fp8', gpu: 'G4', model: 'Qwen/Qwen4-35B-A3B-FP8', local_port: 8000 },
      sparse: { recipe: null, gpu: null, model: undefined },
    },
  })
  await startSession($)
  await runCmd($, 'colab-gpu')
  const ui = await mountPane($)
  await new Promise(r => setTimeout(r, 20))

  // Enter 3:history tab — must render without throwing (regression: `h` shadowed JSX factory `h`)
  await ui.press({ key: 'tab-history' })
  await new Promise(r => setTimeout(r, 20))

  let txt = await allText(ui)
  expect(txt).toContain('Saved Presets (2)')
  expect(txt).toContain('Recent History (3)')
  expect(txt).toContain('qwen4-fp8')
  expect(txt).toContain('llamacpp')
  expect(txt).toContain('starting')
  expect(txt).toContain('[p] replay selected')
  expect(txt).toContain('[s] save as preset')

  // Move selection down and back up (j / k)
  await ui.press({ key: 'cg-h-down' })
  await new Promise(r => setTimeout(r, 10))
  await ui.press({ key: 'cg-h-up' })
  await new Promise(r => setTimeout(r, 10))

  // Save selected history entry (#2) as a preset (s)
  await ui.press({ key: 'cg-savep' })
  await new Promise(r => setTimeout(r, 25))
  expect(rec.calls.some(argv => argv.includes('preset') && argv.includes('save') && argv.includes('2'))).toBe(true)
  txt = await allText(ui)
  expect(txt).toContain('saved preset qwen4-fp8-g4')
  expect(txt).toContain('Saved Presets (3)')

  // Toggle focus to presets (t), move selection (j), then toggle back to history (t)
  await ui.press({ key: 'cg-h-toggle' })
  await new Promise(r => setTimeout(r, 15))
  txt = await allText(ui)
  expect(txt).toContain('[p] run selected')
  expect(txt).toContain('[x] delete')
  await ui.press({ key: 'cg-h-down' })
  await new Promise(r => setTimeout(r, 10))

  await ui.press({ key: 'cg-h-toggle' })
  await new Promise(r => setTimeout(r, 15))
  txt = await allText(ui)
  expect(txt).toContain('[p] replay selected')

  // Replay selected history entry (p) -> calls `replay 2` and switches to Active tab
  await ui.press({ key: 'cg-replay' })
  await new Promise(r => setTimeout(r, 25))
  expect(rec.calls.some(argv => argv.includes('replay') && argv.includes('2'))).toBe(true)
  txt = await allText(ui)
  expect(txt).toContain('replayed #2')
  expect(txt).toContain('http://127.0.0.1:8000/v1')
})

test('server-state pure helpers: computeServerPollMs, sanitizeServerState, formatAge', () => {
  const idle = initialState()
  expect(computeServerPollMs(idle)).toBe(60_000)

  // Custom idle/active intervals + min clamping
  expect(computeServerPollMs({ ...idle, config: { ...idle.config, server_poll_idle_s: 5, server_poll_active_s: 10 } })).toBe(15_000)
  expect(computeServerPollMs({ ...idle, deploying: true })).toBe(300_000)
  expect(computeServerPollMs({ ...idle, deploying: true, config: { ...idle.config, server_poll_active_s: 10 } })).toBe(30_000)
  expect(computeServerPollMs({ ...idle, active: [{ session: 's', recipe: 'r', model: 'm', gpu: 'G4', url: 'u', api_key_masked: 'k', tunnel_alive: true, http_ready: true, http_status: 'HTTP 200' }] })).toBe(300_000)

  const burning = sanitizeServerState({
    ok: true,
    age_s: 12,
    usage: { balance_cu: 2973.84, rate_cu_hr: 12.35, assignments_count: 1, stdout: 'Current balance: 2973.84 compute units' },
    sessions: [{ name: '?', endpoint: 'm-s-orphan1', hardware: 'NVIDIA L4', shape: 'High-RAM', variant: 'GPU', status: 'RUNNING', managed: false }],
    billing_warning: true,
    billing_warning_text: 'Colab burning 12.35 CU/hr (1 assigned) with 0 helper sessions — open Active to stop',
  })
  expect(burning).not.toBeNull()
  expect(burning!.sessions[0]?.orphan).toBe(true)
  expect(computeServerPollMs({ ...idle, serverState: burning })).toBe(300_000)
  expect(sanitizeServerState(null)).toBeNull()
  expect(formatAge(0)).toBe('0s ago')
  expect(formatAge(42)).toBe('42s ago')
  expect(formatAge(125)).toBe('2m ago')
  expect(formatAge(7200)).toBe('2h ago')
  expect(formatAge(null)).toBe('')
})

test('server-state visibility: persistent status bar, billing warning banner across tabs, orphan stop via down --remote', async ($, on) => {
  const orphanState = {
    ok: true,
    cached: false,
    stale: false,
    auth_required: false,
    error: '',
    fetched_at: '2026-12-13T06:10:00Z',
    fetched_epoch: Math.floor(Date.now() / 1000),
    age_s: 12,
    usage: {
      balance_cu: 2973.84,
      rate_cu_hr: 12.35,
      assignments_count: 1,
      stdout: 'Current balance: 2973.84 compute units\nUsage rate: 12.35/hr\nActive assignments: 1',
    },
    sessions: [
      {
        name: '?',
        endpoint: 'm-s-orphan999',
        hardware: 'NVIDIA RTX PRO 6000',
        shape: 'Standard',
        variant: 'GPU',
        status: 'RUNNING',
        managed: false,
        orphan: true,
        local_session: '',
      },
    ],
    count: 1,
    managed_count: 0,
    unmanaged_count: 1,
    billing_warning: true,
    billing_warning_text: 'Colab burning 12.35 CU/hr (1 assigned) with 0 helper sessions — open Active to stop',
  }
  const rec = stubCli(on, { serverState: orphanState })
  await startSession($)
  await runCmd($, 'colab-gpu')
  const ui = await mountPane($)
  await new Promise(r => setTimeout(r, 30))

  // Deploy tab shows persistent server status bar AND billing warning banner with jump button to [2:active]
  let txt = await allText(ui)
  expect(txt).toContain('Colab: 2973.84 CU · 12.35/hr · 1 assigned')
  expect(txt).toContain('Colab burning 12.35 CU/hr')
  expect(txt).toContain('[2:active]')

  // Jump to Active tab via warning banner button
  await ui.press({ key: 'cg-warn-active' })
  await new Promise(r => setTimeout(r, 20))
  txt = await allText(ui)
  expect(txt).toContain('Server Assignments on Colab (1)')
  expect(txt).toContain('[? ORPHAN]')
  expect(txt).toContain('m-s-orphan999')
  expect(txt).toContain('Stop on Colab')

  // Stop orphan on Colab -> calls `down --remote m-s-orphan999 --json` and clears warning banner
  await ui.press({ key: 'cg-stop-remote-sel' })
  await new Promise(r => setTimeout(r, 35))
  expect(rec.calls.some(argv => argv.includes('down') && argv.includes('--remote') && argv.includes('m-s-orphan999'))).toBe(true)
  txt = await allText(ui)
  expect(txt).toContain('stopped m-s-orphan999 on Colab')
  expect(txt).toContain('Server Assignments on Colab (0)')
  expect(txt).not.toContain('Colab burning 12.35 CU/hr')

  // Close pane cleanly
  await runCmd($, 'colab-gpu')
})

test('PromptHint warning badge & non-blocking session.start without continuous polling when pane closed', async ($, on) => {
  const warnState = {
    ok: true,
    cached: false,
    stale: false,
    auth_required: false,
    error: '',
    fetched_at: '2026-12-13T06:15:00Z',
    age_s: 4,
    usage: { balance_cu: 2500.0, rate_cu_hr: 12.35, assignments_count: 1, stdout: '' },
    sessions: [{ name: '?', endpoint: 'm-s-burn1', hardware: 'NVIDIA L4', shape: 'High-RAM', variant: 'GPU', status: 'RUNNING', managed: false, orphan: true, local_session: '' }],
    count: 1,
    managed_count: 0,
    unmanaged_count: 1,
    billing_warning: true,
    billing_warning_text: 'Colab burning 12.35 CU/hr (1 assigned) with 0 helper sessions — open Active to stop',
  }
  const rec = stubCli(on, { serverState: warnState, holdServerStatus: true })
  on('ui.render', { component: 'PromptHint' }, (ctx, ev) => {
    const { Text } = ctx.ui.resolve(ev)
    return <Text key="engine-hint">engine-hint</Text>
  })

  // session.start must return immediately even while server-status is still in-flight!
  await startSession($)
  expect(rec.calls.filter(argv => argv.includes('server-status'))).toHaveLength(1)

  // Release the background server-status call -> PromptHint shows warning badge `colab-gpu ⚠ 12.35/hr`
  rec.releaseServerStatus()
  await new Promise(r => setTimeout(r, 25))

  const hint = await $.ui.mount({
    plugin: 'colab-gpu',
    surface: 'terminal',
    component: 'PromptHint',
    props: {} as never,
  })
  const txt = await allText(hint)
  expect(txt).toContain('⚡')
  expect(txt).toContain('colab-gpu ⚠ 12.35/hr')

  // Pane is closed -> advancing clock 600s must NOT fire any additional server-status polls!
  await rec.clock.advance(60_000)
  await rec.clock.advance(300_000)
  await rec.clock.advance(300_000)
  await new Promise(r => setTimeout(r, 15))
  expect(rec.calls.filter(argv => argv.includes('server-status'))).toHaveLength(1)
})

test('adaptive server polling: 60s when idle, 300s when active, stops immediately on pane close', async ($, on) => {
  const idleState = {
    ok: true,
    cached: false,
    stale: false,
    auth_required: false,
    error: '',
    fetched_at: '2026-12-13T06:20:00Z',
    age_s: 2,
    usage: { balance_cu: 2000.0, rate_cu_hr: 0.0, assignments_count: 0, stdout: '' },
    sessions: [],
    count: 0,
    managed_count: 0,
    unmanaged_count: 0,
    billing_warning: false,
    billing_warning_text: '',
  }
  const activeState = {
    ...idleState,
    usage: { balance_cu: 1995.0, rate_cu_hr: 8.5, assignments_count: 1, stdout: '' },
    sessions: [{ name: 'manual-nb', endpoint: 'm-s-act1', hardware: 'G4', shape: 'Standard', variant: 'GPU', status: 'RUNNING', managed: false, orphan: false, local_session: '' }],
    count: 1,
    unmanaged_count: 1,
    billing_warning: true,
    billing_warning_text: 'Colab burning 8.50 CU/hr (1 assigned) with 0 helper sessions — open Active to stop',
  }

  const rec = stubCli(on, { serverState: idleState })
  await startSession($)
  await new Promise(r => setTimeout(r, 20))
  await runCmd($, 'colab-gpu')
  await new Promise(r => setTimeout(r, 30))

  const countPolls = () => rec.calls.filter(argv => argv.includes('server-status')).length
  const basePolls = countPolls()

  // Idle interval = 60s: advancing 59s does not poll; advancing +1s (60s) fires 1 poll
  await rec.clock.advance(59_000)
  await new Promise(r => setTimeout(r, 15))
  expect(countPolls()).toBe(basePolls)

  // Switch stub to active BEFORE the 60s tick fires so the response switches timer to 300s active interval
  rec.setServerState(activeState)
  await rec.clock.advance(1_000)
  await new Promise(r => setTimeout(r, 25))
  expect(countPolls()).toBe(basePolls + 1)

  // Now active (rate > 0, count = 1) -> timer rescheduled to 300s!
  // Advancing 240s (4 min) must NOT fire a poll yet
  await rec.clock.advance(240_000)
  await new Promise(r => setTimeout(r, 15))
  expect(countPolls()).toBe(basePolls + 1)

  // Advancing remaining 60s (total 300s) fires 1 poll
  await rec.clock.advance(60_000)
  await new Promise(r => setTimeout(r, 25))
  expect(countPolls()).toBe(basePolls + 2)

  // Close pane -> timer cancelled immediately; advancing 600s fires ZERO polls
  await runCmd($, 'colab-gpu')
  await new Promise(r => setTimeout(r, 15))
  await rec.clock.advance(600_000)
  await new Promise(r => setTimeout(r, 15))
  expect(countPolls()).toBe(basePolls + 2)
})

test('Defect 6 drive_cache guard: qwen4-fp8 skips global drive_cache=true, vllm inherits true, manual [m] toggle shows Drive FUSE/quota warning', async ($, on) => {
  // Pure state helper checks
  const parsedRecs = parseRecipesJson(JSON.stringify({
    recipes: [
      { name: 'qwen4-fp8', title: 'Qwen4 FP8', backend: 'vllm', default_model: 'Qwen/Qwen4-35B-A3B-FP8', default_gpu: 'G4', default_high_mem: false, default_drive_cache: false, checkpoint_gb: 56 },
      { name: 'vllm', title: 'Generic vLLM', backend: 'vllm', default_model: 'Qwen/Qwen3-32B', default_gpu: 'G4', default_high_mem: false },
    ],
  }))
  expect(parsedRecs[0]?.checkpoint_gb).toBe(56)
  expect(parsedRecs[0]?.default_drive_cache).toBe(false)
  expect(isLargeCheckpointRecipe(parsedRecs[0])).toBe(true)
  expect(isLargeCheckpointRecipe(parsedRecs[1])).toBe(false)
  expect(defaultDriveCacheForRecipe(parsedRecs[0], true)).toBe(false)
  expect(defaultDriveCacheForRecipe(parsedRecs[1], true)).toBe(true)

  const baseDraft = initialState().draft
  expect(applyRecipeToDraft(baseDraft, 'vllm', parsedRecs, true).driveCache).toBe(true)
  expect(applyRecipeToDraft(baseDraft, 'qwen4-fp8', parsedRecs, true).driveCache).toBe(false)

  // Live pane interaction with global config.drive_cache = true
  stubCli(on, { driveCache: true })
  await startSession($)
  await runCmd($, 'colab-gpu', 'deploy')
  const ui = await mountPane($)
  await new Promise(r => setTimeout(r, 30))

  // Default recipe qwen4-fp8 skips global drive_cache=true -> [m] drive:off and no warning
  let txt = await allText(ui)
  expect(txt).toContain('[m] drive:off')
  expect(txt).not.toContain('Drive FUSE')

  // Switching to generic vllm recipe inherits config.drive_cache = true -> [m] drive:ON without large-checkpoint warning
  await ui.press({ key: 'rec-vllm' })
  await new Promise(r => setTimeout(r, 15))
  txt = await allText(ui)
  expect(txt).toContain('[m] drive:ON')
  expect(txt).not.toContain('Drive FUSE')

  // Switching back to qwen4-fp8 resets driveCache to false -> [m] drive:off
  await ui.press({ key: 'rec-qwen4-fp8' })
  await new Promise(r => setTimeout(r, 15))
  txt = await allText(ui)
  expect(txt).toContain('[m] drive:off')

  // Manually toggling [m] ON for qwen4-fp8 shows explicit Drive FUSE & quota warning
  await ui.press({ key: 'cg-drv' })
  await new Promise(r => setTimeout(r, 15))
  txt = await allText(ui)
  expect(txt).toContain('[m] drive:ON')
  expect(txt).toContain('~56 GiB')
  expect(txt).toContain('Drive FUSE')
  expect(txt).toContain('Drive quota')

  // Toggle back OFF and close pane cleanly
  await ui.press({ key: 'cg-drv' })
  await new Promise(r => setTimeout(r, 10))
  await runCmd($, 'colab-gpu')
})

test('relay sync & budget guardrails: helpers, configured vs missing warning, active budget display, deploy overrides, auth config', async ($, on) => {
  // Pure helpers
  const configured = sanitizeRelayStatus({
    available: true,
    enabled: true,
    status: 'configured',
    config_path: '/home/u/.config/relay/config.json',
    relayctl: '/usr/local/bin/relayctl',
    synced_aliases: ['colab-qwen4-fp8-g4'],
    warning: '',
  })
  expect(formatRelayStatusLine(configured)).toEqual({ text: 'relay: synced (colab-qwen4-fp8-g4)', tone: 'ok' })

  const missing = sanitizeRelayStatus({
    available: false,
    enabled: true,
    status: 'missing',
    config_path: '/home/u/.config/relay/config.json',
    relayctl: '',
    synced_aliases: [],
    warning: 'relay config not found (/home/u/.config/relay/config.json) — skipping relay sync',
  })
  expect(formatRelayStatusLine(missing)).toEqual({ text: 'relay: not configured (optional)', tone: 'secondary' })

  const warned = sanitizeRelayStatus({
    available: false,
    enabled: true,
    status: 'warning',
    config_path: '/tmp/bad',
    relayctl: '',
    synced_aliases: [],
    warning: 'relay config path is a symlink — skipping relay sync',
  })
  expect(formatRelayStatusLine(warned).tone).toBe('warn')
  expect(formatRelayStatusLine(warned).text).toContain('symlink')

  expect(formatActiveBudget({
    session: 's', recipe: 'qwen4-fp8', model: 'm', gpu: 'G4', url: 'u', api_key_masked: 'k',
    tunnel_alive: true, http_ready: true, http_status: 'HTTP 200',
    elapsed_min: 42, max_runtime_min: 120, est_cu_spent: 1.4, max_cu: 20,
  })).toBe('42m / 120m · ~1.4 / 20 CU')
  expect(formatActiveBudget({
    session: 's', recipe: 'qwen4-fp8', model: 'm', gpu: 'G4', url: 'u', api_key_masked: 'k',
    tunnel_alive: true, http_ready: true, http_status: 'HTTP 200',
    elapsed_min: 15, max_runtime_min: 0, max_cu: 0,
  })).toBe('15m · no limit')

  const base = initialState()
  expect(formatDeployBudgetSummary(base.draft, base.config)).toBe('auto-stop: 120m / 20 CU')
  expect(formatDeployBudgetSummary({ ...base.draft, maxRuntimeMin: '0', maxCu: '0' }, base.config)).toBe('auto-stop: off')
  expect(formatDeployBudgetSummary({ ...base.draft, maxRuntimeMin: '45', maxCu: '5' }, base.config)).toBe('auto-stop: 45m / 5 CU')

  // 1) Configured relay + deploy override + active budget rendering + syncRelay
  const rec = stubCli(on)
  await startSession($)
  await runCmd($, 'colab-gpu', 'deploy')
  const ui = await mountPane($)
  await new Promise(r => setTimeout(r, 25))

  let txt = await allText(ui)
  expect(txt).toContain('auto-stop: 120m / 20 CU')

  // Open override inputs, set maxRuntimeMin & maxCu, deploy -> passes --max-runtime-min & --max-cu
  await ui.press({ key: 'cg-edit' })
  await new Promise(r => setTimeout(r, 10))
  await ui.input({ key: 'cg-maxrt-in', text: '60', kind: 'change' })
  await ui.input({ key: 'cg-maxcu-in', text: '8', kind: 'change' })
  await ui.press({ key: 'cg-edit' })
  await new Promise(r => setTimeout(r, 10))
  txt = await allText(ui)
  expect(txt).toContain('auto-stop: 60m / 8 CU')

  await ui.press({ key: 'cg-deploy' })
  await new Promise(r => setTimeout(r, 25))
  const upCall = rec.calls.find(argv => argv.includes('up'))
  expect(upCall).toContain('--max-runtime-min')
  expect(upCall![upCall!.indexOf('--max-runtime-min') + 1]).toBe('60')
  expect(upCall).toContain('--max-cu')
  expect(upCall![upCall!.indexOf('--max-cu') + 1]).toBe('8')

  // Active tab renders budget limit and configured relay status + [m] sync relay
  txt = await allText(ui)
  expect(txt).toContain('42m / 120m · ~1.4 / 20 CU')
  expect(txt).toContain('relay: synced (colab-qwen4-fp8-g4)')
  expect(txt).toContain('[m] sync relay')

  await ui.press({ key: 'cg-sync' })
  await new Promise(r => setTimeout(r, 25))
  expect(rec.calls.some(argv => argv.includes('relay') && argv.includes('sync') && argv.includes('--json'))).toBe(true)
  txt = await allText(ui)
  expect(txt).toContain('synced relay models (colab-qwen4-fp8-g4)')

  // Auth tab displays relay_sync and max_runtime_min / max_cu config values and allows toggling relay_sync
  await ui.press({ key: 'tab-auth' })
  await new Promise(r => setTimeout(r, 20))
  txt = await allText(ui)
  expect(txt).toContain('relay_sync')
  expect(txt).toContain('max_runtime_min=120m')
  expect(txt).toContain('max_cu=20 CU')
  await ui.press({ key: 'auth-toggle-relay' })
  await new Promise(r => setTimeout(r, 20))
  expect(rec.calls.some(argv => argv.includes('config') && argv.includes('relay_sync=false'))).toBe(true)

  // Reset override fields cleanly and close pane
  await ui.press({ key: 'tab-deploy' })
  await ui.press({ key: 'cg-edit' })
  await ui.input({ key: 'cg-maxrt-in', text: '', kind: 'change' })
  await ui.input({ key: 'cg-maxcu-in', text: '', kind: 'change' })
  await ui.press({ key: 'cg-edit' })
  await runCmd($, 'colab-gpu')
})

test('missing relay: shows optional status and non-blocking warning toast on [m] sync relay', async ($, on) => {
  const rec = stubCli(on, {
    maxRuntimeMin: 0,
    maxCu: 0,
    relayStatus: {
      available: false,
      enabled: true,
      status: 'missing',
      config_path: '/tmp/missing-relay.json',
      relayctl: '',
      synced_aliases: [],
      warning: 'relay config not found (/tmp/missing-relay.json) — skipping relay sync',
    },
    relaySyncResult: {
      synced: false,
      status: 'missing',
      available: false,
      warning: 'relay config not found (/tmp/missing-relay.json) — skipping relay sync',
      config_path: '/tmp/missing-relay.json',
      relayctl: '',
      aliases: [],
    },
  })
  await startSession($)
  await runCmd($, 'colab-gpu', 'deploy')
  const ui = await mountPane($)
  await new Promise(r => setTimeout(r, 25))

  // Deploy tab shows auto-stop: off when config limits are 0
  let txt = await allText(ui)
  expect(txt).toContain('auto-stop: off')

  // Deploy -> Active tab shows `no limit` and `relay: not configured (optional)`
  await ui.press({ key: 'cg-deploy' })
  await new Promise(r => setTimeout(r, 25))
  txt = await allText(ui)
  expect(txt).toContain('no limit')
  expect(txt).toContain('relay: not configured (optional)')

  // Sync relay when relay is missing -> non-blocking warning note + toast (never hard error `✗`)
  await ui.press({ key: 'cg-sync' })
  await new Promise(r => setTimeout(r, 25))
  txt = await allText(ui)
  expect(txt).toContain('relay config not found')
  expect(txt).not.toContain('✗')
  expect(rec.toasts.some(t => t.includes('relay config not found'))).toBe(true)

  await runCmd($, 'colab-gpu')
})
