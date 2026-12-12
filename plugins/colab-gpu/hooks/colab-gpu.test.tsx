// Tests for the colab-gpu Claude Code hooks module: pure state helpers + full pane interactions in memory.
import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import {
  FALLBACK_RECIPES,
  PANE_ID,
  applyRecipeToDraft,
  buildDeployArgv,
  fit,
  initialState,
  maskSecret,
  pad,
  parseHistoryJson,
  parsePresetsJson,
  parseStatusJson,
  progressBar,
  recipeAutoGpus,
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
    history?: unknown[]
    presets?: Record<string, unknown>
  },
) {
  mock.store(on)
  const clock = mock.clock(on)
  const calls: string[][] = []
  const timeouts: number[] = []
  const opened: string[] = []
  const toasts: string[] = []
  let deployed = false
  let detachedProgress: Record<string, unknown> | null = null
  let lastDeploy: Record<string, unknown> | null = null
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
    }] : []
    if (sub === 'snapshot') {
      return ok(JSON.stringify({
        progress: detachedProgress,
        last_deploy: lastDeploy,
        active: activeNow,
        history: historyState,
        presets: presetsState,
        doctor: { ok: true, checks: [{ name: 'google-colab-cli', status: 'PASS', detail: '0.8.1' }] },
        recipes: FALLBACK_RECIPES,
        config: { default_gpu: 'G4', default_recipe: 'qwen4-fp8', default_port: 8000, api_key_mode: 'fixed', api_key: 'sk-colab-...beef', hf_token: '(unset)', drive_cache: false, mutualist_endpoints_file: '', notify_webhook: 'https://ntfy.sh/...opic', wait_interval_s: 60, wait_max_min: 30 },
        mutualist_path: '/tmp/mutualist-endpoints.json',
        gpu_busy: { G4: { ts: '2026-12-11T23:45:00Z', epoch: Math.floor(Date.now() / 1000), reason: '503' } },
      }))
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
      deployed = false
      return ok(JSON.stringify({ stopped: ['qwen4-fp8-g4'], warnings: [] }))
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
      return ok(JSON.stringify({ default_gpu: 'G4', default_recipe: 'qwen4-fp8', default_port: 8000, api_key_mode: 'fixed', api_key: 'sk-colab-...beef', hf_token: '(unset)', drive_cache: false, mutualist_endpoints_file: '' }))
    }
    if (sub === 'mutualist') {
      return ok('/tmp/mutualist-endpoints.json\n')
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
