// colab-gpu Claude Code hooks module: native list-driven interactive pane (/colab-gpu) + PromptHint badge.
// Delegates all provisioning, install, 2-step OAuth2 login, SSH tunneling, history/presets, and optional relay sync to `bin/colab-gpu`.
import type { Register, RenderInput } from 'claude-code'
import {
  AUTH_ACTIONS,
  GPUS,
  PANE_ID,
  applyRecipeToDraft,
  buildDeployArgv,
  clampIndex,
  computeServerPollMs,
  defaultDriveCacheForRecipe,
  initialState,
  isLargeCheckpointRecipe,
  parseStatusJson,
  recipeAutoGpus,
  safeJsonParse,
  sanitizeActive,
  sanitizeChecks,
  sanitizeHistory,
  sanitizePresets,
  sanitizeRecipes,
  sanitizeRelayStatus,
  sanitizeServerState,
  type ActiveSession,
  type AuthActionId,
  type ConfigSnapshot,
  type DoctorCheck,
  type GpuBusyMap,
  type GpuId,
  type HistoryEntry,
  type LastDeployInfo,
  type PaneState,
  type PresetEntry,
  type ProgressInfo,
  type RecipeInfo,
  type Tab,
} from './state'
import { colabView, type Els } from './views'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type $ = any

type SnapshotPayload = {
  progress?: ProgressInfo | null
  last_deploy?: LastDeployInfo | null
  active?: ActiveSession[]
  history?: HistoryEntry[]
  presets?: Record<string, Partial<PresetEntry>>
  doctor?: { checks?: DoctorCheck[] }
  recipes?: RecipeInfo[]
  config?: Partial<ConfigSnapshot>
  relay_status?: unknown
  gpu_busy?: GpuBusyMap
  server_state?: unknown
}

type ProgressPayload = {
  progress?: ProgressInfo | null
  last_deploy?: LastDeployInfo | null
  active?: ActiveSession[]
  logs?: Record<string, string[]>
  gpu_busy?: GpuBusyMap
}

const S: PaneState = initialState()
let isOpen = false
let pollTimer: { cancel(): void } | null = null
let pollInFlight = false
let serverTimer: { cancel(): void } | null = null
let serverTimerMs = 0
let serverInFlight = false
let deployCancelled = false
let draftDriveTouched = false

const reason = (err: unknown) => (err as Error)?.message ?? String(err)

function cliError(r: { exitCode: number; stdout: string; stderr: string }, fallback: string): string {
  const parsed = safeJsonParse<{ error?: string }>(r.stdout)
  if (parsed?.error) return parsed.error
  return (r.stderr || r.stdout || `${fallback} (exit ${r.exitCode})`).trim()
}

function cliScript($: $): string {
  return `${$.plugin.root}/skills/colab-gpu/bin/colab-gpu`
}

function redraw($: $) {
  return $.ui.invalidate('ui.render')
}

async function runCli($: $, args: string[], timeoutMs = 15_000) {
  return $.process.run(['python3', cliScript($), ...args], { timeoutMs })
}

function needsPolling(): boolean {
  if (!isOpen) return false
  return S.deploying || Boolean(S.progress) || S.active.some(a => !a.http_ready) || S.showLogs
}

function stopPoll() {
  pollTimer?.cancel()
  pollTimer = null
}

function stopServerPoll() {
  serverTimer?.cancel()
  serverTimer = null
  serverTimerMs = 0
}

function syncPoll($: $) {
  if (needsPolling()) {
    if (!pollTimer) pollTimer = $.clock.every(6_000, () => void pollProgress($))
  } else {
    stopPoll()
  }
}

function syncServerPoll($: $) {
  if (!isOpen) {
    stopServerPoll()
    return
  }
  const targetMs = computeServerPollMs(S)
  if (serverTimer && serverTimerMs === targetMs) return
  stopServerPoll()
  serverTimerMs = targetMs
  serverTimer = $.clock.every(targetMs, () => void refreshServerState($, false))
}

async function refreshServerState($: $, force = false): Promise<void> {
  if (serverInFlight) return
  serverInFlight = true
  S.serverRefreshing = true
  if (isOpen) void redraw($)
  try {
    const args = ['server-status', '--json', ...(force ? [] : ['--max-age', '15'])]
    const r = await runCli($, args, 28_000).catch(() => undefined)
    if (r?.stdout) {
      const parsed = sanitizeServerState(safeJsonParse<unknown>(r.stdout))
      if (parsed) {
        S.serverState = parsed
        if (parsed.usage.stdout) {
          S.usageText = parsed.usage.stdout.replace(/\s+/g, ' ').trim()
        }
        S.selServer = clampIndex(S.selServer, parsed.sessions.length)
        if (S.active.length === 0 && parsed.sessions.length > 0) {
          S.activeFocus = 'server'
        } else if (parsed.sessions.length === 0 && S.activeFocus === 'server') {
          S.activeFocus = 'local'
        }
      }
    }
  } finally {
    serverInFlight = false
    S.serverRefreshing = false
    syncServerPoll($)
    void redraw($)
  }
}

async function pollProgress($: $): Promise<void> {
  if (!isOpen) {
    stopPoll()
    return
  }
  S.spinTick = (S.spinTick + 1) % 10
  void redraw($)
  if (pollInFlight) return
  pollInFlight = true
  try {
    const args = ['progress', '--json', ...(S.showLogs ? ['--logs', '-n', '10'] : ['-n', '6'])]
    const r = await runCli($, args, 10_000).catch(() => undefined)
    if (r?.exitCode === 0) {
      const p = safeJsonParse<ProgressPayload>(r.stdout)
      if (p) {
        const trackingDetached = S.deploying && S.deployWorkerPid !== null
        if (!deployCancelled) S.progress = p.progress ?? null
        if (Array.isArray(p.active)) {
          // Preserve revealed plaintext key for existing sessions
          const prevKeys = new Map(S.active.map(a => [a.session, a.api_key_plain]))
          S.active = sanitizeActive(p.active).map(a => ({ ...a, api_key_plain: prevKeys.get(a.session) }))
        }
        if (p.logs && typeof p.logs === 'object') {
          const cleanLogs: Record<string, string[]> = {}
          for (const [k, v] of Object.entries(p.logs)) {
            if (Array.isArray(v)) cleanLogs[k] = v.map(line => String(line ?? ''))
          }
          S.remoteLogs = { ...S.remoteLogs, ...cleanLogs }
        }
        if (p.gpu_busy && typeof p.gpu_busy === 'object') {
          S.gpuBusy = p.gpu_busy
        }
        if (trackingDetached && !p.progress) {
          const workerPid = S.deployWorkerPid
          S.deploying = false
          S.deployStartedAt = 0
          S.deployWorkerPid = null
          S.progress = null
          const ld = p.last_deploy
          const prevTs = S.lastDeployTs
          if (ld?.ts) S.lastDeployTs = ld.ts
          if (!deployCancelled && ld && (!workerPid || !ld.worker_pid || ld.worker_pid === workerPid || ld.ts !== prevTs)) {
            if (ld.status === 'ok') {
              const gpuTag = ld.gpu ? ` on ${ld.gpu}` : ''
              const sessName = ld.session ?? S.draft.recipe
              S.note = `✓ VM & tunnel up (${sessName}${gpuTag}) — streaming model startup logs below…`
              $.ui.toast(`colab-gpu: GPU assigned (${sessName}${gpuTag}) -> ${ld.url ?? `http://127.0.0.1:${S.draft.port}/v1`}`)
              S.tab = 'active'
              void refreshAll($)
              void refreshServerState($, true)
            } else if (ld.status === 'error') {
              const msg = ld.error || 'deploy failed'
              S.note = `✗ ${msg}`
              $.ui.toast(`colab-gpu: deploy failed — ${msg}`)
              void refreshServerState($, true)
            } else if (ld.status === 'cancelled') {
              S.note = '✓ cancelled deploy'
              void refreshServerState($, true)
            }
          }
        }
      }
    }
  } finally {
    pollInFlight = false
    syncPoll($)
    void redraw($)
  }
}

async function refreshAll($: $): Promise<void> {
  if (!S.deploying) deployCancelled = false
  S.busy = true
  void redraw($)
  try {
    const r = await runCli($, ['snapshot', '--json'], 12_000)
    if (r.exitCode !== 0) {
      const msg = (r.stderr || r.stdout || `exit ${r.exitCode}`).trim()
      S.checks = [{ name: 'colab-gpu', status: 'FAIL', detail: msg }]
      if (!S.note) S.note = `✗ ${msg}`
      return
    }
    const snap = safeJsonParse<SnapshotPayload>(r.stdout)
    if (!snap) {
      const msg = `invalid JSON from snapshot: ${r.stdout.slice(0, 120)}`
      S.checks = [{ name: 'colab-gpu', status: 'FAIL', detail: msg }]
      if (!S.note) S.note = `✗ ${msg}`
      return
    }
    S.progress = snap.progress ?? null
    if (snap.last_deploy?.ts && !S.lastDeployTs) S.lastDeployTs = snap.last_deploy.ts
    if (snap.progress?.active && snap.progress.pid && !S.deploying && !deployCancelled) {
      S.deploying = true
      S.deployWorkerPid = snap.progress.pid
      if (!S.deployStartedAt) S.deployStartedAt = Date.now()
    }
    if (Array.isArray(snap.active)) {
      const prevKeys = new Map(S.active.map(a => [a.session, a.api_key_plain]))
      S.active = sanitizeActive(snap.active).map(a => ({ ...a, api_key_plain: prevKeys.get(a.session) }))
    }
    if (Array.isArray(snap.history)) S.history = sanitizeHistory(snap.history)
    if (snap.presets && typeof snap.presets === 'object') {
      S.presets = sanitizePresets(snap.presets)
    }
    if (Array.isArray(snap.doctor?.checks)) S.checks = sanitizeChecks(snap.doctor.checks)
    if (Array.isArray(snap.recipes) && snap.recipes.length > 0) S.recipes = sanitizeRecipes(snap.recipes)
    if (snap.config) S.config = { ...S.config, ...snap.config }
    if (!draftDriveTouched) {
      const curRec = S.recipes.find(r => r.name === S.draft.recipe)
      S.draft = { ...S.draft, driveCache: defaultDriveCacheForRecipe(curRec, Boolean(S.config.drive_cache)) }
    }
    if (snap.relay_status !== undefined) {
      S.relayStatus = sanitizeRelayStatus(snap.relay_status)
    }
    if (snap.gpu_busy && typeof snap.gpu_busy === 'object') S.gpuBusy = snap.gpu_busy
    if (snap.server_state !== undefined) {
      const parsedServer = sanitizeServerState(snap.server_state)
      if (parsedServer) {
        S.serverState = parsedServer
        S.selServer = clampIndex(S.selServer, parsedServer.sessions.length)
      }
    }
    S.selRecipe = clampIndex(S.selRecipe, S.recipes.length)
    S.selGpu = clampIndex(S.selGpu, GPUS.length)
    S.selActive = clampIndex(S.selActive, S.active.length)
    S.selServer = clampIndex(S.selServer, S.serverState?.sessions.length ?? 0)
    S.selHistory = clampIndex(S.selHistory, S.history.length)
    S.selPreset = clampIndex(S.selPreset, S.presets.length)
    S.selAuth = clampIndex(S.selAuth, AUTH_ACTIONS.length)
  } catch (err) {
    const msg = reason(err)
    S.checks = [{ name: 'colab-gpu', status: 'FAIL', detail: msg }]
    S.note = `✗ ${msg}`
  } finally {
    S.busy = false
    syncPoll($)
    syncServerPoll($)
    void redraw($)
  }
}

async function togglePane($: $, initialTab?: Tab): Promise<void> {
  if (isOpen && !initialTab) {
    isOpen = false
    stopPoll()
    stopServerPoll()
    await $.ui.close({ id: PANE_ID })
    return
  }
  if (initialTab) S.tab = initialTab
  const opening = $.ui.open({ id: PANE_ID, title: 'colab-gpu', focus: true })
  isOpen = true
  S.note = ''
  void refreshAll($)
  void refreshServerState($, false)
  await opening
}

async function doDeploy($: $): Promise<void> {
  if (S.deploying) return
  deployCancelled = false
  const waitGpu = S.draft.waitGpu
  S.busy = true
  S.deploying = true
  S.deployWorkerPid = null
  S.deployStartedAt = Date.now()
  const firstCand = recipeAutoGpus(S.recipes, S.draft.recipe)[0] ?? 'G4'
  const initStage = waitGpu
    ? `Provisioning ${S.draft.gpu === 'AUTO' ? firstCand : S.draft.gpu} (wait-gpu enabled)…`
    : S.draft.gpu === 'AUTO'
      ? `Provisioning ${firstCand} (AUTO failover)…`
      : `Provisioning ${S.draft.gpu} VM on Google Colab…`
  S.progress = { active: true, step: 1, total: 4, stage: initStage }
  S.note = waitGpu
    ? `waiting for free GPU (${S.draft.gpu}) to deploy ${S.draft.model}…`
    : `deploying ${S.draft.model} on ${S.draft.gpu}…`
  syncPoll($)
  syncServerPoll($)
  void redraw($)
  const argv = ['python3', ...buildDeployArgv(cliScript($), S.draft)]
  if (waitGpu) {
    try {
      const r = await $.process.run(argv, { timeoutMs: 15_000 })
      if (deployCancelled) return
      if (r.exitCode !== 0) {
        S.note = `✗ ${cliError(r, 'deploy failed')}`
        S.deploying = false
        S.deployStartedAt = 0
        S.deployWorkerPid = null
        S.progress = null
      } else {
        const d = safeJsonParse<{ detached?: boolean; pid?: number; session?: string; gpu?: string; url?: string }>(r.stdout)
        S.deployWorkerPid = typeof d?.pid === 'number' ? d.pid : 0
        S.progress = { active: true, pid: d?.pid, step: 1, total: 4, stage: initStage }
        S.note = `waiting in background for free GPU (${d?.gpu ?? S.draft.gpu}) — press [c] anytime to cancel`
      }
    } catch (err) {
      if (deployCancelled) return
      S.note = `✗ ${reason(err)}`
      S.deploying = false
      S.deployStartedAt = 0
      S.deployWorkerPid = null
      S.progress = null
    } finally {
      S.busy = false
      syncPoll($)
      syncServerPoll($)
      void redraw($)
    }
    return
  }
  try {
    const r = await $.process.run(argv, { timeoutMs: 180_000 })
    if (deployCancelled) return
    if (r.exitCode !== 0) {
      S.note = `✗ ${cliError(r, 'deploy failed')}`
    } else {
      const d = safeJsonParse<{ session?: string; gpu?: string; url?: string }>(r.stdout)
      const gpuTag = d?.gpu ? ` on ${d.gpu}` : ''
      const sessName = d?.session ?? S.draft.recipe
      S.note = `✓ VM & tunnel up (${sessName}${gpuTag}) — streaming model startup logs below…`
      S.tab = 'active'
    }
  } catch (err) {
    if (deployCancelled) return
    S.note = `✗ ${reason(err)}`
    void runCli($, ['cancel', '--json'], 10_000).catch(() => undefined)
  } finally {
    S.deploying = false
    S.deployStartedAt = 0
    S.deployWorkerPid = null
    S.progress = null
    S.busy = false
  }
  if (deployCancelled) return
  await refreshAll($)
  void refreshServerState($, true)
  if (S.active.some(a => !a.http_ready)) void pollProgress($)
}

async function doCancelDeploy($: $): Promise<void> {
  deployCancelled = true
  S.deploying = false
  S.deployStartedAt = 0
  S.deployWorkerPid = null
  S.progress = null
  S.busy = false
  stopPoll()
  S.note = 'cancelling deploy…'
  void redraw($)
  try {
    const r = await runCli($, ['cancel', '--json'], 25_000)
    S.note = r.exitCode === 0 ? '✓ cancelled deploy' : `✗ ${cliError(r, 'cancel failed')}`
  } catch (err) {
    S.note = `✗ ${reason(err)}`
  } finally {
    S.deploying = false
    S.deployStartedAt = 0
    S.deployWorkerPid = null
    S.progress = null
    S.busy = false
    stopPoll()
    syncServerPoll($)
    void redraw($)
  }
  void refreshServerState($, true)
}

async function doStop($: $, session?: string, all = false): Promise<void> {
  S.busy = true
  void redraw($)
  try {
    const args = all ? ['down', '--all', '--json'] : ['down', ...(session ? [session] : []), '--json']
    const r = await runCli($, args, 25_000)
    S.note = r.exitCode === 0 ? `✓ stopped ${all ? 'all managed' : (session ?? 'active')}` : `✗ ${cliError(r, 'stop failed')}`
  } catch (err) {
    S.note = `✗ ${reason(err)}`
  } finally {
    S.busy = false
  }
  await refreshAll($)
  void refreshServerState($, true)
}

async function doStopRemote($: $, target: string): Promise<void> {
  const trimmed = String(target || '').trim()
  if (!trimmed) return
  S.busy = true
  S.note = `stopping ${trimmed} on Colab…`
  void redraw($)
  try {
    const r = await runCli($, ['down', '--remote', trimmed, '--json'], 35_000)
    const d = safeJsonParse<{ ok?: boolean; warnings?: string[]; error?: string }>(r.stdout)
    if (r.exitCode === 0 && d?.ok !== false) {
      S.note = `✓ stopped ${trimmed} on Colab`
    } else {
      S.note = `✗ ${d?.error || d?.warnings?.[0] || cliError(r, 'stop remote failed')}`
    }
  } catch (err) {
    S.note = `✗ ${reason(err)}`
  } finally {
    S.busy = false
  }
  await refreshAll($)
  void refreshServerState($, true)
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

async function doSyncRelay($: $): Promise<void> {
  try {
    const r = await runCli($, ['relay', 'sync', '--json'])
    const d = safeJsonParse<{ synced?: boolean; status?: string; aliases?: string[]; warning?: string }>(r.stdout)
    if (d?.synced) {
      const aliases = Array.isArray(d.aliases) ? d.aliases.filter(Boolean) : []
      const detail = aliases.length > 0 ? ` (${aliases.join(', ')})` : ''
      S.note = `✓ synced relay models${detail}`
    } else if (d?.status === 'disabled') {
      S.note = '⚠ relay sync is disabled (optional — toggle in [4:auth])'
      $.ui.toast('colab-gpu: relay sync is disabled')
    } else if (d?.status === 'missing' || d?.warning) {
      const warn = d?.warning || 'relay not configured (optional)'
      S.note = `⚠ ${warn}`
      $.ui.toast(`colab-gpu: ${warn}`)
    } else if (r.exitCode === 0) {
      S.note = '✓ synced relay'
    } else {
      const warn = (r.stderr || r.stdout || 'relay sync warning').trim()
      S.note = `⚠ ${warn}`
      $.ui.toast(`colab-gpu: ${warn}`)
    }
  } catch (err) {
    const msg = reason(err)
    S.note = `⚠ relay sync skipped: ${msg}`
    $.ui.toast(`colab-gpu: relay sync skipped — ${msg}`)
  }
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
  try {
    const r = await runCli($, ['replay', String(item.id), '--no-wait', '--json'], 90_000)
    if (r.exitCode === 0) {
      S.note = `✓ replayed #${item.id}`
      S.tab = 'active'
    } else {
      S.note = `✗ ${cliError(r, 'replay failed')}`
    }
  } catch (err) {
    S.note = `✗ ${reason(err)}`
  } finally {
    S.busy = false
  }
  await refreshAll($)
}

async function doSavePreset($: $): Promise<void> {
  const item = S.history[S.selHistory]
  if (!item) return
  const name = `${item.recipe || 'preset'}-${(item.gpu || 'gpu').toLowerCase()}`
  try {
    const r = await runCli($, ['preset', 'save', name, String(item.id), '--json'])
    S.note = r.exitCode === 0 ? `✓ saved preset ${name}` : `✗ ${(r.stderr || r.stdout).trim()}`
  } catch (err) {
    S.note = `✗ ${reason(err)}`
  }
  await refreshAll($)
}

async function doRunPresetAt($: $, idx: number): Promise<void> {
  const p = S.presets[idx]
  if (!p) return
  S.selPreset = idx
  S.busy = true
  S.note = `launching preset ${p.name}…`
  void redraw($)
  try {
    const r = await runCli($, ['preset', 'run', p.name, '--no-wait', '--json'], 90_000)
    if (r.exitCode === 0) {
      S.note = `✓ launched preset ${p.name}`
      S.tab = 'active'
    } else {
      S.note = `✗ ${cliError(r, 'preset launch failed')}`
    }
  } catch (err) {
    S.note = `✗ ${reason(err)}`
  } finally {
    S.busy = false
  }
  await refreshAll($)
}

async function doRemovePreset($: $): Promise<void> {
  const p = S.presets[S.selPreset]
  if (!p) return
  try {
    const r = await runCli($, ['preset', 'rm', p.name])
    S.note = r.exitCode === 0 ? `✓ removed preset ${p.name}` : `✗ ${(r.stderr || r.stdout).trim()}`
  } catch (err) {
    S.note = `✗ ${reason(err)}`
  }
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
  try {
    const r = await runCli($, ['auth-finish', '--code', trimmed, '--json'], 25_000)
    const d = safeJsonParse<{ ok?: boolean; usage?: string; error?: string }>(r.stdout)
    if (r.exitCode === 0 && d?.ok) {
      S.oauthUrl = ''
      S.oauthCode = ''
      if (d.usage) S.usageText = d.usage
      S.note = '✓ logged into Google Colab'
    } else {
      S.note = `✗ ${d?.error || (r.stderr || r.stdout || 'auth failed').trim()}`
    }
  } catch (err) {
    S.note = `✗ ${reason(err)}`
  } finally {
    S.busy = false
  }
  await refreshAll($)
  void refreshServerState($, true)
}

async function doAuthAction($: $, action: AuthActionId, idx?: number): Promise<void> {
  if (idx !== undefined) S.selAuth = idx
  S.busy = true
  void redraw($)
  try {
    if (action === 'install') {
      S.note = 'installing google-colab-cli into isolated venv…'
      void redraw($)
      const r = await runCli($, ['install', '--json'], 90_000)
      S.note = r.exitCode === 0 ? '✓ installed google-colab-cli' : `✗ ${(r.stderr || r.stdout || `exit ${r.exitCode}`).trim()}`
    } else if (action === 'login') {
      S.note = 'generating Google OAuth2 link…'
      void redraw($)
      const r = await runCli($, ['auth-url', '--json'], 15_000)
      const d = safeJsonParse<{ ok?: boolean; url?: string; error?: string }>(r.stdout)
      if (r.exitCode === 0 && d?.ok && d.url) {
        S.oauthUrl = d.url
        S.oauthCode = ''
        S.note = '✓ open the URL above, copy the code, paste it below & press Enter'
      } else {
        S.note = `✗ ${d?.error || (r.stderr || r.stdout || 'could not generate OAuth URL').trim()}`
      }
      return
    } else if (action === 'usage') {
      const r = await runCli($, ['usage', '--json'], 15_000)
      const d = safeJsonParse<{ ok?: boolean; stdout?: string; stderr?: string }>(r.stdout)
      S.usageText = (d?.stdout || d?.stderr || r.stderr || '').replace(/\s+/g, ' ').trim()
      S.note = d?.ok ? '✓ updated CU balance' : `✗ ${S.usageText || 'usage check failed'}`
      void refreshServerState($, true)
      return
    } else if (action === 'toggle-key-mode') {
      const nextMode = S.config.api_key_mode === 'fixed' ? 'ephemeral' : 'fixed'
      const r = await runCli($, ['config', 'set', `api_key_mode=${nextMode}`])
      S.note = r.exitCode === 0 ? `✓ api_key_mode = ${nextMode}` : `✗ ${(r.stderr || r.stdout).trim()}`
    } else if (action === 'rotate-key') {
      const r = await runCli($, ['config', 'rotate-key'])
      S.note = r.exitCode === 0 ? '✓ rotated fixed API key' : `✗ ${(r.stderr || r.stdout).trim()}`
    } else if (action === 'toggle-drive') {
      const nextVal = !S.config.drive_cache
      const r = await runCli($, ['config', 'set', `drive_cache=${nextVal}`])
      S.note = r.exitCode === 0 ? `✓ drive_cache = ${nextVal ? 'ON' : 'off'}` : `✗ ${(r.stderr || r.stdout).trim()}`
    } else if (action === 'toggle-relay') {
      const nextVal = !S.config.relay_sync
      const r = await runCli($, ['config', 'set', `relay_sync=${nextVal}`])
      S.note = r.exitCode === 0 ? `✓ relay_sync = ${nextVal ? 'ON' : 'off'}` : `✗ ${(r.stderr || r.stdout).trim()}`
    } else if (action === 'test-notify') {
      const r = await runCli($, ['notify-test', '--json'], 10_000)
      const d = safeJsonParse<{ ok?: boolean; webhook?: boolean; webhook_configured?: boolean; webhook_error?: string }>(r.stdout)
      if (r.exitCode === 0 && d?.ok) {
        const wh = d.webhook_configured ? (d.webhook ? 'webhook ok' : `webhook error: ${d.webhook_error || 'failed'}`) : 'webhook unset'
        S.note = `✓ test notification sent (${wh})`
        $.ui.toast(`colab-gpu: test notification sent (${wh})`)
      } else {
        S.note = `✗ ${cliError(r, 'notification test failed')}`
      }
      return
    } else if (action === 'logout') {
      const r = await runCli($, ['logout'])
      S.oauthUrl = ''
      S.oauthCode = ''
      S.usageText = ''
      S.serverState = null
      S.note = r.exitCode === 0 ? '✓ logged out of Google Colab' : `✗ ${(r.stderr || r.stdout).trim()}`
    }
  } catch (err) {
    S.note = `✗ ${reason(err)}`
  } finally {
    S.busy = false
    void redraw($)
  }
  if (action !== 'login' && action !== 'usage') await refreshAll($)
}

export const register: Register = (on, _options) => {
  on('session.start', async ($, e, next) => {
    stopPoll()
    stopServerPoll()
    pollInFlight = false
    serverInFlight = false
    draftDriveTouched = false
    S.serverState = null
    S.serverRefreshing = false
    S.selServer = 0
    S.activeFocus = 'local'
    isOpen = (await $.ui.panes().catch(() => [])).some((p: { id: string }) => p.id === PANE_ID)
    const st = await runCli($, ['status', '--local', '--json'], 8_000).catch(() => undefined)
    if (st?.exitCode === 0) S.active = parseStatusJson(st.stdout)
    if (isOpen) void refreshAll($)
    void refreshServerState($, false)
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
    stopPoll()
    stopServerPoll()
    S.focused = undefined
    return next(e)
  })

  on('ui.render', { component: 'PromptHint' }, async ($, e: RenderInput<'PromptHint'>, next) => {
    const { Box, Button, Text } = $.ui.resolve(e) as Els
    const below = await next(e).catch(() => undefined)
    const first = S.active[0]
    const ss = S.serverState
    const warn = Boolean(ss?.billing_warning)
    const rate = ss?.usage?.rate_cu_hr ?? 0
    const unmanaged = ss?.unmanaged_count ?? 0
    const modelShort = String(first?.model ?? '').split('/').pop() || first?.recipe || 'model'
    let label: string
    let iconColor: 'success' | 'error' | 'claude'
    let openTab: Tab
    if (first) {
      label = `${first.gpu || 'GPU'} · ${modelShort}${warn ? ' ⚠' : ''}`
      iconColor = warn ? 'error' : 'success'
      openTab = 'active'
    } else if (warn) {
      const detail = rate > 0 ? `${rate.toFixed(2)}/hr` : `${Math.max(unmanaged, ss?.usage?.assignments_count ?? 0)} VM`
      label = `colab-gpu ⚠ ${detail}`
      iconColor = 'error'
      openTab = 'active'
    } else {
      label = 'colab-gpu'
      iconColor = 'claude'
      openTab = 'deploy'
    }
    const btn = (
      <Button key="colab-gpu-hint" plain label={label} onPress={() => void togglePane($, openTab)}>
        <Text color={iconColor}>⚡</Text> {warn && !first ? <Text color="error">{label}</Text> : label}
      </Button>
    )
    const parts = [below, btn].filter(Boolean)
    if (parts.length === 1) return parts[0]!
    return (
      <Box flexDirection="row" gap={2}>
        {parts}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE_ID }, ($, e: RenderInput<'Pane'>, next) => {
    if (e.surface === 'mobile') return next(e)
    return colabView($.ui.resolve(e) as Els, e.props, S, {
      close: () => void togglePane($),
      setTab: t => {
        S.tab = t
        S.note = ''
        S.oauthUrl = ''
        S.selActive = clampIndex(S.selActive, S.active.length)
        S.selServer = clampIndex(S.selServer, S.serverState?.sessions.length ?? 0)
        S.selHistory = clampIndex(S.selHistory, S.history.length)
        S.selPreset = clampIndex(S.selPreset, S.presets.length)
        void redraw($)
      },
      refresh: () => {
        void refreshAll($)
        void refreshServerState($, true)
      },
      refreshServer: () => void refreshServerState($, true),
      toggleDeployFocus: () => { S.deployFocus = S.deployFocus === 'recipes' ? 'gpus' : 'recipes'; void redraw($) },
      pickRecipe: (name, idx) => {
        S.selRecipe = idx
        draftDriveTouched = false
        S.draft = applyRecipeToDraft(S.draft, name, S.recipes, Boolean(S.config.drive_cache))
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
      setMaxRuntimeMin: maxRuntimeMin => { S.draft = { ...S.draft, maxRuntimeMin }; void redraw($) },
      setMaxCu: maxCu => { S.draft = { ...S.draft, maxCu }; void redraw($) },
      toggleEditFields: () => { S.showEditFields = !S.showEditFields; void redraw($) },
      toggleHighMem: () => { S.draft = { ...S.draft, highMem: !S.draft.highMem }; void redraw($) },
      toggleDriveCache: () => {
        draftDriveTouched = true
        const nextDrive = !S.draft.driveCache
        S.draft = { ...S.draft, driveCache: nextDrive }
        const curRec = S.recipes.find(r => r.name === S.draft.recipe)
        if (nextDrive && isLargeCheckpointRecipe(curRec)) {
          const sz = curRec?.checkpoint_gb ? `~${curRec.checkpoint_gb} GiB` : 'large'
          S.note = `⚠ Drive cache ON for ${sz} checkpoint (slow Drive FUSE & counts against Drive quota)`
        }
        void redraw($)
      },
      toggleWaitGpu: () => { S.draft = { ...S.draft, waitGpu: !S.draft.waitGpu }; void redraw($) },
      deploy: () => void doDeploy($),
      cancelDeploy: () => void doCancelDeploy($),
      selectActive: idx => {
        S.activeFocus = 'local'
        S.selActive = clampIndex(idx, S.active.length)
        void redraw($)
      },
      selectServer: idx => {
        S.activeFocus = 'server'
        S.selServer = clampIndex(idx, S.serverState?.sessions.length ?? 0)
        void redraw($)
      },
      toggleActiveFocus: () => {
        S.activeFocus = S.activeFocus === 'local' ? 'server' : 'local'
        void redraw($)
      },
      stopOne: s => void doStop($, s, false),
      stopRemote: endpoint => void doStopRemote($, endpoint),
      stopAll: () => void doStop($, undefined, true),
      toggleReveal: () => void doRevealToggle($),
      toggleLogs: () => {
        S.showLogs = !S.showLogs
        syncPoll($)
        if (S.showLogs) void pollProgress($)
        else void redraw($)
      },
      syncRelay: () => void doSyncRelay($),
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
          const srvLen = S.serverState?.sessions.length ?? 0
          if (S.activeFocus === 'server' || (S.active.length === 0 && srvLen > 0)) {
            S.selServer = clampIndex(S.selServer + delta, srvLen)
          } else {
            S.selActive = clampIndex(S.selActive + delta, S.active.length)
          }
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
