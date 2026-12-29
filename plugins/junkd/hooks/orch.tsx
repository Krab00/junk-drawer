// orch: the main-loop guard of orchestrator mode (tool.call, agent.spawn), the settings pane (/junkd:orch panel),
// the stage picker of a run (orch-stages.ts) and the `orch` settings group. The `$`-free parts are orch-lib.ts (settings, the guard's rules) and orch-views.tsx
// (the pane). index.tsx runs orchToolDeny inside the one tool.call hook and orchStart at session start.
// `enabled` off switches the guard off whole (tool.call, agent.spawn and their .catch pass, guardState is inactive)
// and, through the flag file junkd/orch-off, the rule sheet scripts/orch-context.sh prints; the pane still works.
import type { CommandRunResult, EngineInterface, On, RenderInput, ToolCallInput } from 'claude-code'
import type { JunkdOrchField as OrchField, JunkdValue } from '../types'
import type { HideInput, OpenInput, SetResult, ShowInput } from './feature'
import { isSets, shutSet } from './set'
import { O, PREFIX, applyOrchSettings, coerce, guardActive, isField, orchGuard, orchSpawn, recipient, transcriptTokens, type AgentRecord, type OrchState } from './orch-lib'
import { orchView, stagesView, type Els } from './orch-views'
import { STAGE_MODEL_FIELD, declaresSecurity, hasModelFlags, hasStageFlags, isRun, isUnattended, nextStageModel, stageArgs, stageRows, unsupportedBackend, type StageRow } from './orch-stages'
import { configKey, configKeys, fieldOf, groupOptions, keyOf } from './settings'
import { toolsSpawned } from './tools-pane'
import { dashboardAgentStop, dashboardClose, dashboardOpen, dashboardRetime, dashboardSpawned } from './dashboard.tsx'
import { watchSpawned, watchStopped, watchdogApplied, watchdogReport } from './watchdog.tsx'

type $ = EngineInterface

const PANE = 'orch'

let home = ''
async function homeDir($: $): Promise<string> {
  if (home) return home
  home = (await $.env.get('HOME')) ?? ''
  if (!home) home = (await $.process.run(['sh', '-c', 'echo $HOME'])).stdout.trim()
  return home
}
// Paths follow CLAUDE_CONFIG_DIR like Claude Code itself; tests point it at a fake tree.
async function configDir($: $) {
  return (await $.env.get('CLAUDE_CONFIG_DIR')) || `${await homeDir($)}/.claude`
}

// ------------------------------------------------------------------ the guard's inputs

// The agents that stopped this session, by id and by name: their type and the context tokens of their transcript's
// last usage record (classic.SubagentStop below). SendMessage reaches a stopped agent, and this is what tells
// whether it is a reviewer or over the context cap. Lost with the module (a /reload-plugins): the record on disk
// comes first.
const records = new Map<string, AgentRecord>()

// The record scripts/orch-agent-stop.sh wrote at an agent's SubagentStop: ${CLAUDE_CONFIG_DIR}/junkd/orch/_agents/
// <session id>/<agent id or name>.json, {type, tokens}. undefined when there is none, it does not parse, it holds
// neither field, or the session id or the key is no plain id (never read as a path).
const PLAIN_ID = /^[A-Za-z0-9_-]+$/
async function savedRecord($: $, key: string): Promise<AgentRecord | undefined> {
  const sid = await $.session.id().catch(() => '')
  if (!PLAIN_ID.test(sid) || !PLAIN_ID.test(key)) return undefined
  const text = await $.fs.read(`${await configDir($)}/junkd/orch/_agents/${sid}/${key}.json`).catch(() => undefined)
  let saved: unknown
  try {
    saved = text === undefined ? undefined : JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof saved !== 'object' || saved === null) return undefined
  const { type, tokens } = saved as Record<string, unknown>
  const record: AgentRecord = { type: typeof type === 'string' ? type : undefined, tokens: typeof tokens === 'number' ? tokens : undefined }
  return record.type === undefined && record.tokens === undefined ? undefined : record
}

// SendMessage's target: its type from the engine's agent list (by id, or by name, " [ref]" dropped), else from its
// SubagentStop record (by id, and by name for a named agent), which also holds its context tokens: the one on disk,
// else the one in memory. null: none of them knows it.
async function orchAgent($: $, to: string): Promise<AgentRecord | null> {
  const key = recipient(to)
  const low = key.toLowerCase() // ids are hex: their case does not tell agents apart
  const listed = (await $.agent.list().catch(() => [])).find(a => a.id.toLowerCase() === low || a.name === key)
  const id = listed?.id ?? (/^a[0-9a-f]+$/.test(low) ? low : key)
  const saved = (await savedRecord($, id)) ?? records.get(id) ?? records.get(key)
  if (!listed && !saved) return null
  return { type: listed?.type ?? saved?.type, tokens: saved?.tokens }
}

// Where a path lands, the d.ts `placed` pattern: the file's real path when it exists, else its folder's plus the
// name; undefined when neither resolves. Only absolute paths reach it (the guard refuses any other spelling first).
// A link that leads nowhere is undefined too: Write would follow it and create its target, wherever that is. stat
// follows a link, so the folder's listing (each entry as it stands, an lstat) tells; an unreadable folder is
// undefined. Names compare case-blind, as macOS resolves them.
async function realPath($: $, path: string): Promise<string | undefined> {
  return (await $.fs.stat(path, { resolve: true }).catch(() => undefined))?.realPath
}
async function placed($: $, path: string): Promise<string | undefined> {
  const cut = path.lastIndexOf('/')
  const name = path.slice(cut + 1)
  if (cut < 0 || name === '' || name === '.' || name === '..') return undefined
  const own = await $.fs.stat(path, { resolve: true }).catch(() => undefined)
  if (own) return own.realPath
  const dir = (await realPath($, path.slice(0, cut + 1)))?.replace(/\/$/, '')
  if (dir === undefined) return undefined
  const entries = await $.fs.list(dir || '/').catch(() => undefined)
  const lower = name.toLowerCase()
  return entries && !entries.some(x => x.isLink && x.name.toLowerCase() === lower) ? `${dir}/${name}` : undefined
}

// A Read, Write, Edit or WorkerStart path as it lands, with the config dir, the plugin's bin/, the repo and any
// extra protected dirs resolved alike (a dir that doesn't resolve keeps its spelling).
const stripSlash = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') || '/' : p)
const pluginBinDir = (root: string) => (root && stripSlash(root) !== '/' ? `${stripSlash(root)}/bin/` : '')
async function orchPlace($: $, path: string, cfg: string, repo: string, protectedDirs?: string[]): Promise<OrchState['placed']> {
  const to = path.startsWith('/') ? await placed($, path) : undefined
  if (to === undefined) return null
  const root = $.plugin.root ? ((await realPath($, $.plugin.root)) ?? $.plugin.root) : ''
  const resolvedProtected = protectedDirs
    ? await Promise.all(protectedDirs.map(async p => (await placed($, stripSlash(p))) ?? (await realPath($, p)) ?? p))
    : undefined
  return {
    path: to,
    configDir: (await realPath($, cfg)) ?? cfg,
    binDir: pluginBinDir(root),
    repo: repo && ((await realPath($, repo)) ?? repo),
    ...(resolvedProtected ? { protectedDirs: resolvedProtected } : {}),
  }
}

// Extra protected roots for mcp__relay__WorkerStart even when CLAUDE_CONFIG_DIR is outside $HOME.
async function workerProtectedDirs($: $): Promise<string[]> {
  const envHome = (await $.env.get('HOME').catch(() => undefined)) || (await homeDir($).catch(() => ''))
  const jdHome = await $.env.get('JUNK_DRAWER_HOME').catch(() => undefined)
  const relayHome = await $.env.get('RELAY_HOME').catch(() => undefined)
  const raw = [
    envHome ? `${envHome.replace(/\/+$/, '')}/.claude` : '',
    envHome ? `${envHome.replace(/\/+$/, '')}/.junk-drawer` : '',
    jdHome ?? '',
    relayHome ?? '',
  ]
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const p = item.trim()
    if (!p.startsWith('/')) continue
    if (!seen.has(p)) {
      seen.add(p)
      out.push(p)
    }
  }
  return out
}

// The session's repo (git's toplevel of its cwd), whose .orch/ is the task store /junkd:orch reads first; '' when the
// cwd is in no repo or git fails. Cached per cwd: a `/cd` moves it.
const repos = new Map<string, string>()
async function sessionRepo($: $): Promise<string> {
  const cwd = await $.session.cwd().catch(() => '')
  if (!cwd) return ''
  let repo = repos.get(cwd)
  if (repo === undefined) {
    const r = await $.process.run(['git', '-C', cwd, 'rev-parse', '--show-toplevel']).catch(() => undefined)
    repo = r?.exitCode === 0 ? r.stdout.trim() : ''
    repos.set(cwd, repo)
  }
  return repo
}

// The main loop's model, read live so a /model switch counts at once. ponytail: a model that can't be read is no
// Fable: the guard fails open rather than block a session, and says so once per session.
let warned = false
async function liveModel($: $): Promise<string> {
  const model = await $.session.model().catch(() => '')
  if (!model && !warned) {
    warned = true
    $.ui.toast('orch: the main-loop model could not be read, so the fable guard is off this session')
  }
  return model
}

// The guard's inputs, awaited here so orchGuard stays pure.
async function orchCheck($: $, e: { tool: string; agentId?: string; [k: string]: unknown }) {
  if (!O.enabled || e.agentId || O.guard === 'off') return undefined
  const model = O.guard === 'fable' ? await liveModel($) : ''
  if (!guardActive(model)) return undefined
  const cfg = await configDir($)
  const exists = e.tool === 'Write' ? await $.fs.exists(String(e.file_path ?? '')).catch(() => true) : undefined
  const agent = e.tool === 'SendMessage' ? await orchAgent($, String(e.to)) : undefined
  const pathTool = e.tool === 'Read' || e.tool === 'Write' || e.tool === 'Edit'
  const isWorkerStart = e.tool === 'mcp__relay__WorkerStart'
  let workerRawCwd: string | undefined
  let sessionCwd: string | undefined
  if (isWorkerStart) {
    if (typeof e.cwd === 'string' && e.cwd.trim() !== '') {
      workerRawCwd = e.cwd
    } else if (e.cwd === undefined || e.cwd === null || (typeof e.cwd === 'string' && e.cwd.trim() === '')) {
      sessionCwd = (await $.session.cwd().catch(() => '')) || '/'
      workerRawCwd = sessionCwd
    }
  }
  const workerPlaceTarget = workerRawCwd !== undefined ? stripSlash(workerRawCwd) : undefined
  const protectedDirs = isWorkerStart ? await workerProtectedDirs($) : undefined
  const repo = pathTool || isWorkerStart ? await sessionRepo($) : ''
  const where = pathTool
    ? await orchPlace($, String(e.file_path ?? ''), cfg, repo)
    : workerPlaceTarget !== undefined
      ? await orchPlace($, workerPlaceTarget, cfg, repo, protectedDirs)
      : undefined
  return orchGuard(e, { model, binDir: pluginBinDir($.plugin.root ?? ''), configDir: cfg, repo, cwd: sessionCwd, protectedDirs, exists, agent, placed: where })
}

// ------------------------------------------------------------------ settings

let note = ''
let paneOpen = false
function redraw($: $) {
  return $.ui.invalidate('ui.render')
}

// enabled off and inject_rules off are the flag files scripts/orch-context.sh falls back to when settings.json holds
// no value it can read (a shell hook reads no `$.config`): ${CLAUDE_CONFIG_DIR}/junkd/orch-off and
// .../junkd/orch-rules-off, each written at every change of its row and at session start.
const FLAGS = { enabled: 'orch-off', inject_rules: 'orch-rules-off' } as const
async function writeFlag($: $, key: keyof typeof FLAGS): Promise<void> {
  const flag = `${await configDir($)}/junkd/${FLAGS[key]}`
  // Something that is no file under the flag's name (a directory) is not ours: the hook reads only a file (`-f`), so
  // it is left alone and said once, never written over or removed.
  if ((await $.fs.exists(flag)) && (await $.fs.stat(flag)).kind !== 'file') {
    $.ui.toast(`orch: ${flag} is not a file, so the ${key} setting is not mirrored there; remove it`)
    return
  }
  if (O[key]) await $.process.run(['rm', '-f', '--', flag])
  else await $.fs.write(flag, '')
}

// claude_md: scripts/orch-claude-md.sh on|off over ${CLAUDE_CONFIG_DIR}/CLAUDE.md, at once (scripts/setup.sh runs it
// again at every session start). Not while orch is disabled, as at session start. Its `updated` line, or the reason
// it refused, is a toast; a run that cannot start is one too, and never fails the write.
async function runClaudeMd($: $): Promise<void> {
  if (!O.enabled) return
  const mode = O.claude_md ? 'on' : 'off'
  try {
    const r = await $.process.run([`${$.plugin.root}/scripts/orch-claude-md.sh`, mode], { env: { CLAUDE_CONFIG_DIR: await configDir($) } })
    const line = r.exitCode === 0 ? r.stdout.split('\n').find(l => l.startsWith('updated ')) : r.stderr.trim().split('\n').at(-1) || `exit ${r.exitCode}`
    if (line) $.ui.toast(`orch: ${line}`)
  } catch (err) {
    $.ui.toast(`orch: orch-claude-md.sh ${mode} did not run: ${String((err as Error).message ?? err)}`)
  }
}

// A value the row took lands in O (and, for enabled and inject_rules, in the flag file; claude_md runs its script).
// Idempotent: a write of ours passes the other plugins' config.set hooks and skips our own, so setOption applies it;
// the menu's write reaches the hook.
async function apply($: $, key: OrchField, value: JunkdValue): Promise<void> {
  ;(O as Record<string, unknown>)[key] = value
  if (key === 'enabled' || key === 'inject_rules') await writeFlag($, key)
  if (key === 'claude_md') await runClaudeMd($)
  if (key === 'dashboard_refresh') dashboardRetime($)
  await watchdogApplied($) // the watchdog's timer follows enabled and watchdog
  redraw($)
}

// Writes one field to its `/config` row (`junkd.orch_<field>`) and mirrors it into O. `{ deny }` when the value does not
// fit or a hook refused; the pane's note says which either way.
async function setOption($: $, key: OrchField, raw: unknown) {
  const c = coerce(key, raw)
  if (c.error !== undefined) {
    note = `✗ ${c.error}`
    redraw($)
    return { deny: c.error }
  }
  const { deny } = await $.config.set({ key: configKey(keyOf('orch', key)), value: c.value })
  if (deny !== undefined) {
    note = `✗ ${deny}`
    redraw($)
    return { deny }
  }
  await apply($, key, c.value)
  note = `✓ ${key} = ${String(c.value)}`
  redraw($)
  return { value: O[key] }
}

// Who opened the pane through orchShow({ owner }) (the /junkd set of panes); any other open or close clears it,
// so `hide({ owner })` closes only a pane that owner opened and nobody reopened since.
let owner: string | undefined

// `$.ui.open` before any await: only an open made while the press or command runs counts as asked.
async function openPane($: $, focus = true) {
  const opened = $.ui.open({ id: PANE, title: 'orch', focus: focus || undefined })
  owner = undefined
  note = ''
  paneOpen = (await opened).isPlaced
  redraw($)
}
// The engine does not raise our own `$.ui.close` to our `ui.close` hook, so the flag is cleared here.
async function closePane($: $) {
  paneOpen = false
  owner = undefined
  await $.ui.close({ id: PANE })
}
function togglePane($: $) {
  return (paneOpen ? closePane($) : openPane($))
}

// ------------------------------------------------------------------ the stage picker (orch-stages.ts, commands/orch.md §0a)

// A /junkd:orch run the person typed, with no `--skip`/`--with` and not `--unattended`, opens the picker pane and
// answers the command itself; `run ▸` starts the same command again with the pick as flags. Nothing is held while the
// pane is up: a hook's own budget runs on through a wait for a press (10 s), so the run is started anew instead
// (`$.command.run` skips this plugin's own hook, and the flags would pass it anyway).
const STAGES = 'orch-stages'
let picker: { command: string; args: string; rows: StageRow[] } | undefined
const FOCUS_SETTLE_MS = 60

// The session repo's config (.orch/config.md, else the read-only fallback .claude/orch.config.md); no repo or no
// config: undefined.
async function sessionConfig($: $): Promise<string | undefined> {
  const repo = await sessionRepo($)
  if (!repo) return undefined
  for (const path of [`${repo}/.orch/config.md`, `${repo}/.claude/orch.config.md`]) {
    const text = await $.fs.read(path).catch(() => undefined)
    if (text !== undefined) return text
  }
  return undefined
}

// Whether the pane got the keys: the grant lands a moment after the open resolves, so it is asked a few times;
// a pane the engine does not list is not up at all.
async function stagesFocused($: $): Promise<boolean> {
  for (let i = 0; i < 5; i++) {
    const pane = (await $.ui.panes().catch(() => [])).find(p => p.id === STAGES)
    if (!pane) return false
    if (pane.isFocused) return true
    await $.clock.sleep(150).catch(() => undefined)
  }
  return false
}

// The pane, or, when it is not placed or gets no keys, the command passed through unchanged (orch.md §0a then asks).
// `$.ui.open` before any await: only an open made while the command runs counts as asked. A config whose backend
// the scripts refuse closes the pane again and passes the command through: orch.md §0 stops the run before §0a.
async function pickStages($: $, e: { command: string; args: string }, next: () => Promise<CommandRunResult>): Promise<CommandRunResult> {
  picker = { command: e.command, args: e.args, rows: stageRows(e.args, O, false) }
  const tall = stageRows(e.args, O, true).length + 8 // the rows with security's, the title, rules, buttons and keys
  const opened = $.ui.open({ id: STAGES, title: 'orch stages', focus: true, closeOnEscape: true, holdToasts: true, rows: tall }).catch(() => undefined)
  const config = await sessionConfig($)
  if (config !== undefined && unsupportedBackend(config) !== undefined) {
    picker = undefined
    await opened
    await $.ui.close({ id: STAGES }).catch(() => undefined)
    return next()
  }
  if (config !== undefined && declaresSecurity(config)) {
    picker.rows = stageRows(e.args, O, true)
    redraw($)
  }
  const placed = (await opened)?.isPlaced === true
  if (placed && (await stagesFocused($))) {
    await focusRun($)
    return {}
  }
  picker = undefined
  await $.ui.close({ id: STAGES }).catch(() => undefined)
  return next()
}

// The ring onto run ▸, so enter runs: at the open, and again after a flip, whose redraw moves the ring off it.
async function focusRun($: $): Promise<void> {
  await $.clock.sleep(FOCUS_SETTLE_MS).catch(() => undefined)
  await $.ui.focus({ requestId: STAGES, key: 'stages:run' }).catch(() => undefined)
}

async function runStages($: $): Promise<void> {
  const p = picker
  if (!p) return
  picker = undefined
  await $.ui.close({ id: STAGES }).catch(() => undefined)
  await $.command.run({ command: p.command, args: stageArgs(p.args, p.rows) }).catch(err => $.ui.log(`orch: the run did not start: ${String((err as Error).message ?? err)}`))
}
async function cancelStages($: $): Promise<void> {
  picker = undefined
  await $.ui.close({ id: STAGES }).catch(() => undefined)
  $.ui.log('orch: cancelled')
}

// ------------------------------------------------------------------ what index.tsx and dispatch.ts call

export async function orchGet(_$: $, field: string): Promise<string | number | boolean> {
  return (O as Record<string, string | number | boolean>)[field]!
}
export async function orchSet($: $, field: string, raw: unknown): Promise<SetResult> {
  if (!isField(field)) return { deny: `junkd: no setting ${keyOf('orch', field)}` }
  const r = await setOption($, field, raw)
  return r.deny !== undefined ? { deny: r.deny } : { value: r.value }
}
// open toggles the pane (orch has no tabs: a route is refused).
export async function orchOpen($: $, input: OpenInput = {}): Promise<void> {
  if (input.route !== undefined) throw new Error(`junkd: the orch pane has no tab ${String(input.route)}`)
  await togglePane($)
}
// show never closes: the pane opens (or, up already, is asked again: retitled, the keys asked for); `owner` marks
// it as that caller's, for hide.
export async function orchShow($: $, input: ShowInput = {}): Promise<void> {
  const opened = openPane($, input.focus === true)
  owner = input.owner
  await opened
}
// hide closes the pane; with `owner`, only while the pane is still the one that owner's show opened.
export async function orchHide($: $, input: HideInput = {}): Promise<void> {
  if (input.owner !== undefined && input.owner !== owner) return
  await closePane($)
}
// Each flag on its own: one that fails leaves the other written.
export async function orchStart($: $): Promise<void> {
  await Promise.all([writeFlag($, 'enabled').catch(() => undefined), writeFlag($, 'inject_rules').catch(() => undefined)])
}
// Inactive while orch is disabled; the model is read either way (only the fable guard's read toasts).
export async function orchGuardState($: $): Promise<{ active: boolean; model: string }> {
  const model = O.enabled && O.guard === 'fable' ? await liveModel($) : await $.session.model().catch(() => '')
  return { active: guardActive(model), model }
}
// The guard: the model's own calls on the main loop (index.tsx asks only for those). A deny's reason, or undefined.
export async function orchToolDeny($: $, e: ToolCallInput): Promise<string | undefined> {
  return orchCheck($, e as unknown as { tool: string; agentId?: string; [k: string]: unknown })
}
// tool.call's and agent.spawn's .catch: a hook that throws is skipped and the call runs, so a main loop the guard may
// hold (orch enabled, guard not off) refuses instead; a subagent's call (agentId, parentAgentId) passes.
export function orchCatchDeny(agentId?: string): string | undefined {
  return O.enabled && O.guard !== 'off' && !agentId ? `${PREFIX} guard error` : undefined
}

// /junkd:orch watchdog: the verdict table (watchdog.tsx); `on` and `off` flip orch_watchdog as the pane does.
async function orchWatchdog($: $, arg: string): Promise<{ text?: string }> {
  const mode = arg.toLowerCase()
  if (mode === '') {
    await watchdogReport($)
    return {}
  }
  if (mode !== 'on' && mode !== 'off') return { text: `junkd: /junkd:orch watchdog takes on, off or nothing, not "${arg}"` }
  const r = await setOption($, 'watchdog', mode === 'on')
  return { text: r.deny !== undefined ? `✗ ${r.deny}` : `watchdog ${mode}` }
}

export function registerOrch(on: On, options: Record<string, unknown>): void {
  applyOrchSettings(groupOptions(options, 'orch'))

  // The /config menu's own writes to an orch row pass here (a hook never sees its plugin's own `$.config.set`): a
  // value `set` would refuse is refused the same way, and one the row took lands in O through `apply`.
  on('config.set', { key: configKeys('orch') }, async ($, e, next) => {
    const key = fieldOf('orch', e.key)
    if (!isField(key)) return next(e)
    const c = coerce(key, e.value)
    if (c.error !== undefined) return { deny: c.error }
    const r = await next({ ...e, value: c.value })
    if (r.deny === undefined) await apply($, key, c.value)
    return r
  })

  // The spawn as the engine resolved it (fork, model), behind the Agent rule of the guard; the model's own spawns
  // only, as for tool.call. The module's one agent.spawn hook: the tools pane records each started agent's model and
  // directory here too (toolsSpawned never throws).
  on('agent.spawn', async ($, e, next) => {
    const deny = next.origin.plugin === 'engine' ? orchSpawn(e) : undefined
    if (deny) return { deny }
    const r = await next(e)
    await toolsSpawned($, e, r)
    await dashboardSpawned($, e, r)
    await watchSpawned($, e, r) // the watchdog: when, where and by whom (never throws)
    return r
  }).catch(($, e, next) => {
    if (next.called) return next(e)
    const deny = orchCatchDeny(e.parentAgentId)
    return deny ? { deny } : next(e)
  })

  // A stopped agent's type and context, for the SendMessage rule: by its id, and by its name when it has one.
  // ponytail: the transcript is read whole; tail it through the shell if it ever shows.
  on('classic.SubagentStop', async ($, e, next) => {
    const text = await $.fs.read(e.agent_transcript_path).catch(() => '')
    const record: AgentRecord = { type: e.agent_type, tokens: transcriptTokens(text) }
    records.set(e.agent_id, record)
    const name = (await $.agent.list().catch(() => [])).find(a => a.id === e.agent_id)?.name
    if (name) records.set(name, record)
    await dashboardAgentStop($, e.agent_id, record.tokens)
    await watchStopped($, e.agent_id) // the watchdog: this agent reported
    return next(e)
  })

  // /junkd:orch panel toggles the pane; a run the person typed without its stages opens the stage picker; anything
  // else is the plain skill.
  on('command.run', { command: 'junkd:orch' }, async ($, e, next) => {
    // `dashboard` and `dashboard close`: /junkd:dashboard's own path (dashboard.tsx).
    const dash = /^dashboard(?:\s+(open|close))?$/i.exec(e.args.trim())
    if (dash) {
      const text = dash[1]?.toLowerCase() === 'close' ? await dashboardClose($) : await dashboardOpen($)
      return text ? { text } : {}
    }
    if (/^watchdog(\s|$)/.test(e.args.trim())) return orchWatchdog($, e.args.trim().slice('watchdog'.length).trim())
    if (e.args.trim() === 'panel') {
      await togglePane($)
      return {}
    }
    // A run the person typed, its stages/models not given: the stage picker first.
    if (e.origin.kind === 'composer' && isRun(e.args) && !hasStageFlags(e.args) && !hasModelFlags(e.args) && !isUnattended(e.args)) return pickStages($, e, () => next(e))
    return next(e)
  })

  // The person's close of the picker (esc, ×) cancels the run; run ▸ and cancel close it themselves.
  on('ui.close', { id: STAGES }, async ($, e, next) => {
    if (picker) {
      picker = undefined
      $.ui.log('orch: cancelled')
    }
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: STAGES }, ($, e: RenderInput<'Pane'>, next) => {
    const p = picker
    if (e.surface === 'mobile' || !p) return next(e)
    return stagesView($.ui.resolve(e) as Els, e.props, p.args, p.rows, {
      flip: id => {
        const row = p.rows.find(r => r.id === id)
        if (row && !row.locked) row.on = !row.on
        redraw($)
        void focusRun($)
      },
      cycleModel: id => {
        const row = p.rows.find(r => r.id === id)
        if (row && STAGE_MODEL_FIELD[id]) row.model = nextStageModel(row.model)
        redraw($)
        void focusRun($)
      },
      run: () => void runStages($),
      cancel: () => void cancelStages($),
    })
  })

  // The person's closes (q, ×) pass here; ours go through closePane.
  on('ui.close', { id: PANE }, async ($, e, next) => {
    const isSet = isSets(owner)
    paneOpen = false
    owner = undefined
    const r = await next(e)
    if (isSet) await shutSet($)
    return r
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, ($, e: RenderInput<'Pane'>, next) => {
    if (e.surface === 'mobile') return next(e)
    return orchView($.ui.resolve(e) as Els, e.props, { ...O }, note, {
      close: () => void (isSets(owner) ? shutSet($) : closePane($)),
      set: (key, value) => void setOption($, key, value),
      focus: key => void $.ui.focus({ requestId: PANE, key }).catch(() => undefined), // a refused ring is no error
      refuse: text => {
        note = text
        redraw($)
      },
      dashboard: () => void dashboardOpen($).then(text => { if (text) { note = text; redraw($) } }),
    })
  })
}
