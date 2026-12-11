// colab-gpu Claude Code hooks module: native list-driven interactive pane (/colab-gpu) + PromptHint badge.
// Delegates all provisioning, install, 2-step OAuth2 login, SSH tunneling, history/presets, and mutualist sync to `bin/colab-gpu`.
import type { Register, RenderInput } from 'claude-code'
import {
  AUTH_ACTIONS,
  GPUS,
  PANE_ID,
  applyRecipeToDraft,
  buildDeployArgv,
  clampIndex,
  initialState,
  parseDoctorJson,
  parseHistoryJson,
  parsePresetsJson,
  parseRecipesJson,
  parseStatusJson,
  safeJsonParse,
  type AuthActionId,
  type ConfigSnapshot,
  type GpuId,
  type PaneState,
  type Tab,
} from './state'
import { colabView, type Els } from './views'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type $ = any

const S: PaneState = initialState()
let isOpen = false

const reason = (err: unknown) => (err as Error)?.message ?? String(err)

function cliPath($: $): string {
  return `${$.plugin.root}/bin/colab-gpu`
}

function redraw($: $) {
  return $.ui.invalidate('ui.render')
}

async function runCli($: $, args: string[]) {
  return $.process.run([cliPath($), ...args])
}

async function refreshAll($: $): Promise<void> {
  S.busy = true
  void redraw($)
  try {
    const [st, his, pre, doc, rec, cfg, mpath] = await Promise.all([
      runCli($, ['status', '--local', '--json']).catch(() => undefined),
      runCli($, ['history', '-n', '20', '--json']).catch(() => undefined),
      runCli($, ['preset', 'ls', '--json']).catch(() => undefined),
      runCli($, ['doctor', '--json']).catch(() => undefined),
      runCli($, ['recipes', '--json']).catch(() => undefined),
      runCli($, ['config', 'list', '--json']).catch(() => undefined),
      runCli($, ['mutualist', 'path']).catch(() => undefined),
    ])
    if (st?.exitCode === 0) S.active = parseStatusJson(st.stdout)
    if (his?.exitCode === 0) S.history = parseHistoryJson(his.stdout)
    if (pre?.exitCode === 0) S.presets = parsePresetsJson(pre.stdout)
    if (doc?.exitCode === 0 || doc?.stdout) S.checks = parseDoctorJson(doc.stdout)
    if (rec?.exitCode === 0) S.recipes = parseRecipesJson(rec.stdout)
    if (cfg?.exitCode === 0) {
      const parsedCfg = safeJsonParse<Partial<ConfigSnapshot>>(cfg.stdout)
      if (parsedCfg) S.config = { ...S.config, ...parsedCfg }
    }
    if (mpath?.exitCode === 0 && mpath.stdout.trim()) S.mutualistPath = mpath.stdout.trim()
    S.selRecipe = clampIndex(S.selRecipe, S.recipes.length)
    S.selGpu = clampIndex(S.selGpu, GPUS.length)
    S.selActive = clampIndex(S.selActive, S.active.length)
    S.selHistory = clampIndex(S.selHistory, S.history.length)
    S.selPreset = clampIndex(S.selPreset, S.presets.length)
    S.selAuth = clampIndex(S.selAuth, AUTH_ACTIONS.length)
  } catch (err) {
    S.note = `✗ ${reason(err)}`
  } finally {
    S.busy = false
    void redraw($)
  }
}

async function togglePane($: $, initialTab?: Tab): Promise<void> {
  if (isOpen && !initialTab) {
    isOpen = false
    await $.ui.close({ id: PANE_ID })
    return
  }
  if (initialTab) S.tab = initialTab
  const opening = $.ui.open({ id: PANE_ID, title: 'colab-gpu', focus: true })
  isOpen = true
  S.note = ''
  void refreshAll($)
  await opening
}

async function doDeploy($: $): Promise<void> {
  S.busy = true
  S.note = `deploying ${S.draft.model} on ${S.draft.gpu}…`
  void redraw($)
  try {
    const r = await $.process.run(buildDeployArgv(cliPath($), S.draft))
    if (r.exitCode !== 0) {
      S.note = `✗ ${(r.stderr || r.stdout || 'deploy failed').trim()}`
    } else {
      const d = safeJsonParse<{ session?: string; url?: string }>(r.stdout)
      S.note = `✓ deployed ${d?.session ?? S.draft.recipe} -> ${d?.url ?? '127.0.0.1'}`
      S.tab = 'active'
    }
  } catch (err) {
    S.note = `✗ ${reason(err)}`
  }
  await refreshAll($)
}

async function doStop($: $, session?: string, all = false): Promise<void> {
  S.busy = true
  void redraw($)
  const args = all ? ['down', '--all', '--json'] : ['down', ...(session ? [session] : []), '--json']
  const r = await runCli($, args).catch(err => ({ exitCode: 1, stdout: '', stderr: reason(err) }))
  S.note = r.exitCode === 0 ? `✓ stopped ${all ? 'all' : (session ?? 'active')}` : `✗ ${(r.stderr || r.stdout).trim()}`
  await refreshAll($)
}

async function doRevealToggle($: $): Promise<void> {
  S.revealKey = !S.revealKey
  if (S.revealKey) {
    const sel = S.active[S.selActive]
    if (sel) {
      const r = await runCli($, ['info', sel.session, '--json', '--reveal']).catch(() => undefined)
      const d = r?.exitCode === 0 ? safeJsonParse<{ api_key?: string }>(r.stdout) : undefined
      if (d?.api_key) sel.api_key_plain = d.api_key
    }
  }
  void redraw($)
}

async function doSyncMutualist($: $): Promise<void> {
  const r = await runCli($, ['mutualist', 'sync']).catch(err => ({ exitCode: 1, stdout: '', stderr: reason(err) }))
  S.note = r.exitCode === 0 ? '✓ synced mutualist endpoints_file' : `✗ ${(r.stderr || r.stdout).trim()}`
  await refreshAll($)
}

async function doReplayAt($: $, idx: number): Promise<void> {
  const item = S.history[idx]
  if (!item) {
    S.note = '✗ no history entry selected'
    void redraw($)
    return
  }
  S.selHistory = idx
  S.busy = true
  S.note = `replaying #${item.id} (${item.model})…`
  void redraw($)
  const r = await runCli($, ['replay', String(item.id), '--no-wait', '--json']).catch(err => ({ exitCode: 1, stdout: '', stderr: reason(err) }))
  if (r.exitCode === 0) {
    S.note = `✓ replayed #${item.id}`
    S.tab = 'active'
  } else {
    S.note = `✗ ${(r.stderr || r.stdout).trim()}`
  }
  await refreshAll($)
}

async function doSavePreset($: $): Promise<void> {
  const item = S.history[S.selHistory]
  if (!item) return
  const name = `${item.recipe}-${(item.gpu || 'gpu').toLowerCase()}`
  const r = await runCli($, ['preset', 'save', name, String(item.id), '--json']).catch(err => ({ exitCode: 1, stdout: '', stderr: reason(err) }))
  S.note = r.exitCode === 0 ? `✓ saved preset ${name}` : `✗ ${(r.stderr || r.stdout).trim()}`
  await refreshAll($)
}

async function doRunPresetAt($: $, idx: number): Promise<void> {
  const p = S.presets[idx]
  if (!p) return
  S.selPreset = idx
  S.busy = true
  S.note = `launching preset ${p.name}…`
  void redraw($)
  const r = await runCli($, ['preset', 'run', p.name, '--no-wait', '--json']).catch(err => ({ exitCode: 1, stdout: '', stderr: reason(err) }))
  if (r.exitCode === 0) {
    S.note = `✓ launched preset ${p.name}`
    S.tab = 'active'
  } else {
    S.note = `✗ ${(r.stderr || r.stdout).trim()}`
  }
  await refreshAll($)
}

async function doRemovePreset($: $): Promise<void> {
  const p = S.presets[S.selPreset]
  if (!p) return
  const r = await runCli($, ['preset', 'rm', p.name]).catch(err => ({ exitCode: 1, stdout: '', stderr: reason(err) }))
  S.note = r.exitCode === 0 ? `✓ removed preset ${p.name}` : `✗ ${(r.stderr || r.stdout).trim()}`
  await refreshAll($)
}

async function doSubmitOauthCode($: $, code: string): Promise<void> {
  const trimmed = code.trim()
  if (!trimmed) {
    S.note = '✗ paste the authorization code from Google first'
    void redraw($)
    return
  }
  S.busy = true
  S.note = 'exchanging authorization code…'
  void redraw($)
  const r = await runCli($, ['auth-finish', '--code', trimmed, '--json']).catch(err => ({ exitCode: 1, stdout: '', stderr: reason(err) }))
  const d = safeJsonParse<{ ok?: boolean; usage?: string; error?: string }>(r.stdout)
  if (r.exitCode === 0 && d?.ok) {
    S.oauthUrl = ''
    S.oauthCode = ''
    if (d.usage) S.usageText = d.usage
    S.note = '✓ logged into Google Colab'
  } else {
    S.note = `✗ ${d?.error || (r.stderr || r.stdout || 'auth failed').trim()}`
  }
  await refreshAll($)
}

async function doAuthAction($: $, action: AuthActionId, idx?: number): Promise<void> {
  if (idx !== undefined) S.selAuth = idx
  S.busy = true
  void redraw($)
  if (action === 'install') {
    S.note = 'installing google-colab-cli into isolated venv…'
    void redraw($)
    const r = await runCli($, ['install', '--json']).catch(err => ({ exitCode: 1, stdout: '', stderr: reason(err) }))
    S.note = r.exitCode === 0 ? '✓ installed google-colab-cli' : `✗ ${(r.stderr || r.stdout).trim()}`
  } else if (action === 'login') {
    S.note = 'generating Google OAuth2 link…'
    void redraw($)
    const r = await runCli($, ['auth-url', '--json']).catch(err => ({ exitCode: 1, stdout: '', stderr: reason(err) }))
    const d = safeJsonParse<{ ok?: boolean; url?: string; error?: string }>(r.stdout)
    if (r.exitCode === 0 && d?.ok && d.url) {
      S.oauthUrl = d.url
      S.oauthCode = ''
      S.note = '✓ open the URL above, copy the code, paste it below & press Enter'
    } else {
      S.note = `✗ ${d?.error || (r.stderr || r.stdout || 'could not generate OAuth URL').trim()}`
    }
    S.busy = false
    void redraw($)
    return
  } else if (action === 'usage') {
    const r = await runCli($, ['usage', '--json']).catch(err => ({ exitCode: 1, stdout: '', stderr: reason(err) }))
    const d = safeJsonParse<{ ok?: boolean; stdout?: string; stderr?: string }>(r.stdout)
    S.usageText = (d?.stdout || d?.stderr || r.stderr || '').replace(/\s+/g, ' ').trim()
    S.note = d?.ok ? '✓ updated CU balance' : `✗ ${S.usageText || 'usage check failed'}`
    S.busy = false
    void redraw($)
    return
  } else if (action === 'toggle-key-mode') {
    const nextMode = S.config.api_key_mode === 'fixed' ? 'ephemeral' : 'fixed'
    const r = await runCli($, ['config', 'set', `api_key_mode=${nextMode}`]).catch(err => ({ exitCode: 1, stdout: '', stderr: reason(err) }))
    S.note = r.exitCode === 0 ? `✓ api_key_mode = ${nextMode}` : `✗ ${(r.stderr || r.stdout).trim()}`
  } else if (action === 'rotate-key') {
    const r = await runCli($, ['config', 'rotate-key']).catch(err => ({ exitCode: 1, stdout: '', stderr: reason(err) }))
    S.note = r.exitCode === 0 ? '✓ rotated fixed API key' : `✗ ${(r.stderr || r.stdout).trim()}`
  } else if (action === 'toggle-drive') {
    const nextVal = !S.config.drive_cache
    const r = await runCli($, ['config', 'set', `drive_cache=${nextVal}`]).catch(err => ({ exitCode: 1, stdout: '', stderr: reason(err) }))
    S.note = r.exitCode === 0 ? `✓ drive_cache = ${nextVal ? 'ON' : 'off'}` : `✗ ${(r.stderr || r.stdout).trim()}`
  } else if (action === 'logout') {
    const r = await runCli($, ['logout']).catch(err => ({ exitCode: 1, stdout: '', stderr: reason(err) }))
    S.oauthUrl = ''
    S.oauthCode = ''
    S.usageText = ''
    S.note = r.exitCode === 0 ? '✓ logged out of Google Colab' : `✗ ${(r.stderr || r.stdout).trim()}`
  }
  await refreshAll($)
}

export const register: Register = (on, _options) => {
  on('session.start', async ($, e, next) => {
    isOpen = (await $.ui.panes().catch(() => [])).some((p: { id: string }) => p.id === PANE_ID)
    const st = await runCli($, ['status', '--local', '--json']).catch(() => undefined)
    if (st?.exitCode === 0) S.active = parseStatusJson(st.stdout)
    if (isOpen) void refreshAll($)
    return next(e)
  })

  on('command.run', { command: 'colab-gpu' }, async ($, ev, next) => {
    const arg = String(ev?.args ?? '').trim()
    if (!arg || (['deploy', 'active', 'history', 'auth'] as readonly string[]).includes(arg)) {
      await togglePane($, (arg || undefined) as Tab | undefined)
      return {}
    }
    return next(ev)
  })

  on('command.run', { command: 'colab-gpu:colab-gpu' }, async ($, ev, next) => {
    const arg = String(ev?.args ?? '').trim()
    if (!arg || (['deploy', 'active', 'history', 'auth'] as readonly string[]).includes(arg)) {
      await togglePane($, (arg || undefined) as Tab | undefined)
      return {}
    }
    return next(ev)
  })

  on('ui.focus', { requestId: PANE_ID }, ($, e, next) => {
    S.focused = e.element
    void redraw($)
    return next(e)
  })

  on('ui.close', { id: PANE_ID }, async (_$, e, next) => {
    isOpen = false
    S.focused = undefined
    return next(e)
  })

  on('ui.render', { component: 'PromptHint' }, ($, e: RenderInput<'PromptHint'>, next) => {
    const base = next(e)
    const { Box, Button, Text } = $.ui.resolve(e) as Els
    const first = S.active[0]
    const label = first ? `${first.gpu} · ${first.model.split('/').pop()}` : 'colab-gpu'
    return (
      <Box flexDirection="row" columnGap={2}>
        {base}
        <Button key="colab-gpu-hint" plain label={label} onPress={() => void togglePane($, first ? 'active' : 'deploy')}>
          <Text color={first ? 'success' : 'claude'}>⚡</Text> {label}
        </Button>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE_ID }, ($, e: RenderInput<'Pane'>, next) => {
    if (e.surface === 'mobile') return next(e)
    return colabView($.ui.resolve(e) as Els, e.props, S, {
      close: () => void togglePane($),
      setTab: t => { S.tab = t; S.note = ''; S.oauthUrl = ''; void redraw($) },
      refresh: () => void refreshAll($),
      toggleDeployFocus: () => { S.deployFocus = S.deployFocus === 'recipes' ? 'gpus' : 'recipes'; void redraw($) },
      pickRecipe: (name, idx) => {
        S.selRecipe = idx
        S.draft = applyRecipeToDraft(S.draft, name, S.recipes)
        const gi = GPUS.indexOf(S.draft.gpu)
        if (gi >= 0) S.selGpu = gi
        S.note = `✓ selected ${name} (${S.draft.gpu})`
        void redraw($)
      },
      pickGpu: (gpu: GpuId, idx: number) => {
        S.selGpu = idx
        S.draft = { ...S.draft, gpu }
        S.note = `✓ selected GPU ${gpu}`
        void redraw($)
      },
      setModel: model => { S.draft = { ...S.draft, model }; void redraw($) },
      setPort: port => { S.draft = { ...S.draft, port }; void redraw($) },
      toggleEditFields: () => { S.showEditFields = !S.showEditFields; void redraw($) },
      toggleHighMem: () => { S.draft = { ...S.draft, highMem: !S.draft.highMem }; void redraw($) },
      toggleDriveCache: () => { S.draft = { ...S.draft, driveCache: !S.draft.driveCache }; void redraw($) },
      deploy: () => void doDeploy($),
      selectActive: idx => { S.selActive = clampIndex(idx, S.active.length); void redraw($) },
      stopOne: s => void doStop($, s, false),
      stopAll: () => void doStop($, undefined, true),
      toggleReveal: () => void doRevealToggle($),
      syncMutualist: () => void doSyncMutualist($),
      moveSel: delta => {
        if (S.tab === 'deploy') {
          if (S.deployFocus === 'recipes') {
            S.selRecipe = clampIndex(S.selRecipe + delta, S.recipes.length)
            const r = S.recipes[S.selRecipe]
            if (r) S.draft = applyRecipeToDraft(S.draft, r.name, S.recipes)
          } else {
            S.selGpu = clampIndex(S.selGpu + delta, GPUS.length)
            const g = GPUS[S.selGpu]
            if (g) S.draft = { ...S.draft, gpu: g }
          }
        } else if (S.tab === 'active') {
          S.selActive = clampIndex(S.selActive + delta, S.active.length)
        } else if (S.tab === 'history') {
          if (S.historyFocus === 'history') S.selHistory = clampIndex(S.selHistory + delta, S.history.length)
          else S.selPreset = clampIndex(S.selPreset + delta, S.presets.length)
        } else {
          S.selAuth = clampIndex(S.selAuth + delta, AUTH_ACTIONS.length)
        }
        void redraw($)
      },
      toggleHistoryFocus: () => { S.historyFocus = S.historyFocus === 'history' ? 'presets' : 'history'; void redraw($) },
      replayHistory: idx => void doReplayAt($, idx),
      savePresetFromSelected: () => void doSavePreset($),
      runPreset: idx => void doRunPresetAt($, idx),
      removeSelectedPreset: () => void doRemovePreset($),
      runAuthAction: (action, idx) => void doAuthAction($, action, idx),
      setOauthCode: code => { S.oauthCode = code; void redraw($) },
      submitOauthCode: code => void doSubmitOauthCode($, code),
      cancelOauth: () => { S.oauthUrl = ''; S.oauthCode = ''; S.note = ''; void redraw($) },
    })
  })
}
