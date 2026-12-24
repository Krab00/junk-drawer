// handoff: /junkd:handoff, /junkd:handon, /junkd:ahandoff, the auto handoff loop (a context threshold, the 5h-limit
// resume), the 🪃 segment and its pane. The `$`-free parts are handoff-lib.ts (state, options), handoff-ui.tsx and
// handoff-views.tsx (the pane). index.tsx runs handoffStart at session start, handoffToolCall inside the one tool.call
// hook and handoffSegment inside the one PromptHint render.
import { atom, read, update } from 'claude-code'
import type { Next, On, RenderInput, RenderSurface, ToolCallInput } from 'claude-code'

import type { JunkdAhandoff as Ahandoff } from '../types'
import type { HideInput, OpenInput, SetResult, ShowInput } from './feature'
import { isSets, shutSet } from './set'
import { configKey, configKeys, fieldOf, groupOptions, keyOf } from './settings'
import { CLEAR_TIMEOUT_MS, DAY, DEFAULT_PROMPT, LIMIT_GRACE, LIMIT_PROMPT, MAX_ASKS, MAX_CLEAR_RETRIES, MAX_RESUME_RETRIES, PROMPT_DELAY_MS, S, coerce, current, idOf, isField, isLegacy, kTokens, limit, loadOptions, loopState, setPhase, status, thresholdText, thresholdTokens, type $, type Entry, type Field, type Route } from './handoff-lib'
import { Footer, P, Rule, TABS, Tabs, fields, type Api, type Ctx, type Elements } from './handoff-ui'
import { VIEWS } from './handoff-views'
import { toolsTurnEnd } from './tools-pane'
import { dashboardTurnEnd } from './dashboard.tsx'
import { ctxWindow } from './ctx'

const PANE = 'ahandoff'
const EDGE = 2 // empty columns at the pane's right edge (a docked pane's last column may not show)
const HANDOFF_FILE = /\/handoffs\/[^/]+\.md$/
// What arming says while the `enabled` setting is off; /junkd:handoff, /junkd:handon and the pane keep working.
const OFF = 'handoff: auto handoff is disabled (the enabled setting is off: /config, or the pane\'s Settings tab)'

function redraw($: $) {
  $.ui.invalidate('ui.render')
}

const STORE = 'ahandoff'

const view = atom({ plugin: 'junkd', key: 'ahandoff' } as const, {
  on: false, phase: 'idle', percent: 0, threshold: 300, checkEvery: 5,
  prompt: '', lastId: '', count: 0, route: 'auto', paneOpen: false, base: 0, fresh: false,
} satisfies Ahandoff)

// ponytail: plugin commands are namespaced (`junkd:handon`) — junkd's own first, else any plugin's by suffix.
async function findCommand($: $, suffix: 'handoff' | 'handon'): Promise<string> {
  const names = (await $.command.list()).map(c => c.name)
  return names.find(n => n === `junkd:${suffix}`) ?? names.find(n => n.endsWith(`:${suffix}`)) ?? `junkd:${suffix}`
}

let home = ''
async function homeDir($: $): Promise<string> {
  if (home) return home
  home = (await $.env.get('HOME')) ?? ''
  if (!home) home = (await $.process.run(['sh', '-c', 'echo $HOME'])).stdout.trim()
  return home
}

// Paths follow CLAUDE_CONFIG_DIR like Claude Code itself (unset or empty: the home's .claude).
async function configDir($: $): Promise<string> {
  return (await $.env.get('CLAUDE_CONFIG_DIR')) || `${await homeDir($)}/.claude`
}

// Where bin/handoff-path writes: `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/handoffs`.
async function handoffDir($: $): Promise<string> {
  return `${await configDir($)}/handoffs`
}

// ------------------------------------------------------------------ the measurement log
// Every measurement the loop makes or skips writes one line to `${CLAUDE_CONFIG_DIR:-~/.claude}/junkd/handoff/<session>.log`:
//   <iso> <hook> percent=<n> used=<tokens> limit=<tokens> armed=<bool> fresh=<bool> decision=<fire|skip:reason> base=<n> threshold=<n> phase=<p> window=<n>
// (a trailing `note=<words>` where the hook did something besides decide; `legacy-percent` while the threshold is 100 or less). Appended with `>>`, never read back; a log
// that cannot be written is dropped, the loop never waits on it for more than the one append, and a toast says so once
// per phase (diskTrouble). The last line (without its time) is also kept in S.last, for `/junkd:ahandoff status`.
const PLAIN_ID = /^[A-Za-z0-9_-]+$/
type Hook = 'session.start' | 'tool.call' | 'turn.complete' | 'session.measure' | 'config.set' | 'cycle'
async function logPath($: $): Promise<string | undefined> {
  const sid = await $.session.id().catch(() => '')
  return PLAIN_ID.test(sid) ? `${await configDir($)}/junkd/handoff/${sid}.log` : undefined
}
async function measured($: $, hook: Hook, percent: number, decision: string, note = '', used = S.tokens): Promise<void> {
  if (isLegacy()) note = note ? `${note},legacy-percent` : 'legacy-percent'
  const body = `${hook} percent=${percent} used=${used} limit=${limit()} armed=${S.armed} fresh=${S.fresh} decision=${decision} base=${S.base} threshold=${S.threshold} phase=${S.phase} window=${S.window}${note ? ` note=${note}` : ''}`
  S.last = body
  S.lastAt = Date.now()
  try {
    const path = await logPath($)
    if (!path) return
    S.logPath = path
    const dir = path.slice(0, path.lastIndexOf('/'))
    const r = await $.process.run(['sh', '-c', 'mkdir -p -- "$1" && printf \'%s\\n\' "$3" >> "$2"', 'sh', dir, path, `${new Date(S.lastAt).toISOString()} ${body}`])
    if (r.exitCode !== 0) throw new Error(r.stderr.trim() || `exit ${r.exitCode}`) // a full disk fails the >> with a status, not a throw
  } catch {
    diskTrouble($)
  }
}

// Free text (an error's message, a path) as one token of a log note: no whitespace, no `,` (the note's separator).
// ponytail: cut at 200 characters so one line stays one line; a longer message is only ever a stack nobody greps.
const token = (v: unknown): string => String(v instanceof Error ? v.message : v).replace(/[\s,]+/g, '_').slice(0, 200) || '?'

// The log or the store could not be written (seen live: a full disk swallowed both and nothing said so): one toast per
// phase epoch (setPhase), never one per turn.
function diskTrouble($: $) {
  if (S.warned === S.epoch) return
  S.warned = S.epoch
  try {
    $.ui.toast('auto-handoff: cannot write log/state — disk full?')
  } catch {}
}

// What a hook stage threw, in the log: `hook:error` with `stage=<s>,err=<message>`.
function hookError($: $, hook: Hook, stage: string, err: unknown): Promise<void> {
  return measured($, hook, S.percent, 'hook:error', `stage=${stage},err=${token(err)}`)
}

// A promise nobody waits for (a step the next turn runs, a redraw, a press): what it rejects with is logged, never left
// unhandled. Every detached promise of this module goes through here.
function detach($: $, stage: string, p: Promise<unknown>): void {
  p.catch(err => hookError($, 'cycle', stage, err))
}

async function listHandoffs($: $, force?: boolean): Promise<Entry[]> {
  if (S.entries && !force) return S.entries
  const dir = await handoffDir($)
  const home = await homeDir($)
  S.dir = home && dir.startsWith(`${home}/`) ? `~${dir.slice(home.length)}` : dir
  let files: Awaited<ReturnType<$['fs']['list']>> = []
  try {
    files = await $.fs.list(dir)
  } catch {
    files = [] // ponytail: no folder yet = no handoffs
  }
  const now = Date.now()
  const entries = await Promise.all(
    files
      .filter(f => f.kind === 'file' && f.name.endsWith('.md'))
      .map(async f => {
        const path = `${dir}/${f.name}`
        let title = ''
        try {
          title = (await $.fs.read(path)).split('\n').find(l => l.startsWith('# '))?.slice(2).trim() ?? ''
        } catch {}
        return { id: idOf(f.name) ?? f.name.replace(/\.md$/, ''), path, mtimeMs: f.mtimeMs, title, stale: now - f.mtimeMs > S.staleDays * DAY }
      }),
  )
  S.entries = entries.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return S.entries
}

// The live window's fill: the host's used tokens (what the limit compares with) and its percent (shown); 0 before the
// first response of a window.
async function readUsage($: $) {
  const { context } = await $.session.usage()
  S.tokens = context.tokens ?? S.tokens
  S.window = context.window ?? S.window
  return { percent: context.percent ?? 0, used: context.tokens ?? 0 }
}

// Mirror S into $.state and redraw the pane and the segment.
function sync($: $, percent?: number) {
  if (percent !== undefined) S.percent = percent
  $.ui.invalidate('ui.render')
  return update($, view, v => ({
    ...v, on: S.armed, phase: S.phase, prompt: S.prompt, lastId: S.lastId ?? '', count: S.count,
    threshold: S.threshold, checkEvery: S.checkEvery, percent: S.percent, route: S.route, paneOpen: S.paneOpen,
    base: S.base, fresh: S.fresh,
  }))
}

// Best effort, never rejects: a store that cannot be written (a full disk) is logged (`cycle:persist-failed`) and said
// in a toast, and the caller goes on — the loop's state is S, the store only what a new process starts from.
async function persist($: $): Promise<void> {
  try {
    await $.store.set(STORE, {
      on: S.armed, prompt: S.prompt,
      pending: S.phase === 'resume' && S.lastId ? { id: S.lastId, prompt: S.prompt } : undefined,
      resumeAt: S.blocked ? S.resumeAt : undefined,
    })
  } catch (err) {
    await measured($, 'cycle', S.percent, 'cycle:persist-failed', `err=${token(err)}`)
    diskTrouble($)
  }
}

// Ends the cycle where it stands and starts the loop idle again, still armed: what was written, asked or pending is
// dropped, and a chain still waiting to start (continueFrom) stops when it does.
function resetCycle() {
  setPhase('idle')
  S.written = null
  S.candidate = null
  S.pending = null
  S.external = null
  S.clearTries = 0
  S.resumeTries = 0
  S.fresh = false
  S.staleFills = []
  S.chain++
}

// A handoff file the cycle may go on from: directly in the handoffs folder, under a name idOf reads an id from, and on
// disk. HANDOFF_FILE takes any `/handoffs/<name>.md`; a Write elsewhere (another `handoffs` folder, a `..` out of the
// real one, a nested folder) would have the loop /clear for a file /junkd:handon never finds there. Undefined when the
// file is one, else why not: `outside-handoffs`, `not-a-handoff-name` or `not-on-disk`. A check that fails is no file.
async function notHandoff($: $, path: string): Promise<string | undefined> {
  const dir = normalPath(await handoffDir($))
  const p = normalPath(path)
  if (dir === undefined || p === undefined || p.slice(0, p.lastIndexOf('/')) !== dir) return 'outside-handoffs'
  if (idOf(p.slice(p.lastIndexOf('/') + 1)) === null) return 'not-a-handoff-name'
  return (await $.fs.exists(p).catch(() => false)) ? undefined : 'not-on-disk'
}

// An absolute path with its doubled slashes and `.` segments dropped; undefined for a relative path or one with a `..`
// segment (never resolved: a path that climbs is not the loop's).
function normalPath(path: string): string | undefined {
  if (!path.startsWith('/')) return undefined
  const parts = path.split('/').filter(x => x !== '' && x !== '.')
  return parts.includes('..') ? undefined : `/${parts.join('/')}`
}

// A turn died on the 5h limit: one timer to 2 min past the window's reset, then the continuation prompt.
// ponytail: no 5h interval — the next limit hit schedules the next timer. The timer lives in this
// process only; after a restart session.start just tells you it was pending.
let limitTimer: { cancel(): void } | null = null
async function scheduleResume($: $) {
  if (S.blocked || !S.resetsAt) return
  S.blocked = true
  S.resumeAt = Date.parse(S.resetsAt) + LIMIT_GRACE
  const delay = Math.max(0, S.resumeAt - (await $.clock.now()))
  limitTimer = $.clock.after(delay, () => detach($, 'limit-resume', resumeAfterLimit($)))
  await persist($)
  $.ui.toast(`handoff: 5h limit hit — resuming at ${hhmm(S.resumeAt)}`)
  await sync($)
}
async function resumeAfterLimit($: $) {
  limitTimer = null
  if (!S.blocked) return
  S.blocked = false
  S.resumeAt = null
  await persist($)
  await sync($)
  if (S.armed) await sendPrompt($, S.prompt === DEFAULT_PROMPT ? LIMIT_PROMPT : S.prompt)
}
function cancelResume() {
  limitTimer?.cancel()
  limitTimer = null
  S.blocked = false
  S.resumeAt = null
}
const hhmm = (ms: number) => new Date(ms).toTimeString().slice(0, 5)


// A handoff file written this session: its id becomes the last one, the list is read again.
function record(path: string) {
  const name = path.replace(/^.*\//, '')
  const id = idOf(name) ?? name.replace(/\.md$/, '')
  S.lastId = id
  if (!S.session.includes(id)) S.session.push(id)
  S.entries = null
  return id
}

// The handoff file is there: its id is the last one, /clear and /junkd:handon <id> follow. The asks count belongs to the
// loop's own requests for a file, so a file nobody asked for does not touch it beyond the reset.
// The chain is started before the persist (seen live: a persist that rejected on a full disk came first, and the phase
// sat at resume with nothing running); the persist is best effort, never rejects, and the turn does not wait on it.
function follow($: $, path: string) {
  const id = record(path)
  S.calls = 0
  S.asks = 0
  S.external = null
  S.count++
  S.resumeTries = 0
  setPhase('resume')
  continueFrom($, id)
  detach($, 'persist', persist($))
}

async function load($: $) {
  if (S.entries === null) {
    await listHandoffs($)
    redraw($)
  }
}

// /junkd:handoff in the next turn. ponytail: detached — $.command.run is refused inside a hook the turn waits on.
function queueHandoff($: $) {
  detach($, 'queue-handoff', $.clock.sleep(0).then(async () => $.command.run({ command: await findCommand($, 'handoff') })))
}

// Why the /clear did not happen: `timeout` (no answer in CLEAR_TIMEOUT_MS), `error` (the call rejected or threw) or `denied`
// (it resolved without a string `text`: a hook above answered `{ deny }` and the engine hands that back as `{}`; a clear that
// ran resolves `{ text: "" }` and opens a fresh window); undefined when it ran.
async function clearFailure($: $, cleared: Promise<unknown>): Promise<'timeout' | 'error' | 'denied' | undefined> {
  let timer: { cancel(): void } | undefined
  const timeout = new Promise<'timeout'>(done => { timer = $.clock.after(CLEAR_TIMEOUT_MS, () => done('timeout')) })
  try {
    const r = await Promise.race([cleared, timeout])
    if (r === 'timeout') return 'timeout'
    return clearRan(r) ? undefined : 'denied'
  } catch {
    return 'error'
  } finally {
    timer?.cancel()
    cleared.catch(() => {}) // a clear that fails after the timeout is not an unhandled rejection
  }
}

// The success shape of a resolved /clear: an object whose `text` is a string (empty is fine). A refused
// one has a `text` key too, holding undefined (it prints as `{}`), so the value is what tells them apart.
function clearRan(r: unknown): boolean {
  return typeof r === 'object' && r !== null && typeof (r as { text?: unknown }).text === 'string'
}

// /clear → /junkd:handon <id> carrying the continuation prompt, detached like queueHandoff.
// One turn does both: the continuation rides the handon submission as hidden context (handoffContinuation), so the
// model loads the handoff and goes on in the same turn, however it loads it (under the orch guard an agent does,
// and a turn that ends with that agent running would let a separate prompt start before the handoff is in). Only
// when no handon submission took it (a handon that raised none) is it sent as a prompt of its own, as before.
// Each call is a numbered chain: one that a newer call (a retry) or a reset (resetCycle) superseded stops at its next
// step. S.inFlight is up from the chain's start to its end, the handon included, so no turn end retries over it.
function continueFrom($: $, id: string) {
  const text = S.prompt || DEFAULT_PROMPT
  const chain = ++S.chain
  const latest = () => chain === S.chain
  detach($, 'continue', $.clock.sleep(0).then(async () => {
    if (!latest()) return
    S.inFlight = true
    try {
      S.fresh = S.armed // the guard is the loop's: a manual resume while off needs none
      S.staleFills = [S.tokens] // the old window's last fill (readUsage at this turn end)
      setPhase('clear')
      // ponytail: queue /clear before any other await — a headless session exits right after the turn.
      const cleared = $.command.run({ command: 'clear' })
      detach($, 'sync', sync($))
      detach($, 'log', measured($, 'cycle', S.percent, 'cycle:clear-issued'))
      // The host may never answer, a hook may refuse it (denied) or it may throw (seen live: the clear was never queued and the phase stayed
      // `clear` for good): any of the three leaves the phase at `clear` with fresh off, and the next turn end retries.
      const failed = await clearFailure($, cleared)
      if (!latest()) return
      if (failed) {
        S.fresh = false // the window was not cleared: the next turn end is judged as a turn end, not as a fresh window
        S.staleFills = [] // kept only while fresh is on
        await measured($, 'cycle', S.percent, `cycle:clear-failed:${failed}`)
        await sync($)
        return
      }
      S.clearTries = 0
      setPhase('resume')
      detach($, 'sync', sync($))
      const pending = (S.pending = { id, text, delivered: false })
      try {
        await $.command.run({ command: await findCommand($, 'handon'), args: id })
      } finally {
        if (S.pending === pending) S.pending = null
      }
      // a handon that threw left the phase at resume: the chain ends here, and the next turn end retries (resumeTries)
      if (!latest()) return
      setPhase('idle')
      S.resumeTries = 0
      await persist($)
      S.tokens = 0
      await sync($, 0)
      if (!pending.delivered) await sendPrompt($, text)
    } finally {
      if (latest()) S.inFlight = false
    }
  }))
}

// What the handon submission of a continuing loop carries to the model: the person's continuation prompt, said as
// theirs, to follow in the same turn. Called by the module's one prompt.submit hook (index.tsx) with each submission;
// undefined for every other one. The first matching submission takes it.
export function handoffContinuation(e: { command?: { name: string; args: string } }): string | undefined {
  const p = S.pending
  if (!p || p.delivered || !e.command || !/(^|:)handon$/.test(e.command.name) || e.command.args.trim() !== p.id) return undefined
  p.delivered = true
  const how = p.text.startsWith('/')
    ? `run this slash command (the Skill tool, the command name as the skill and the rest as its arguments): ${p.text}`
    : p.text
  return `ahandoff: the person has already told you what to do once the handoff is loaded, so do not stop after loading it or wait for them. In this same turn, after loading it, continue as they asked: ${how}`
}

// Runs the armed prompt as the next turn, detached like queueHandoff ($.prompt.submit is refused
// inside a hook the turn waits on), PROMPT_DELAY_MS after the command that armed it ended. The host refuses a
// submitted text starting with /, so a slash command goes through $.command.run instead.
function runPrompt($: $, text: string) {
  detach($, 'prompt', $.clock.sleep(PROMPT_DELAY_MS).then(() => sendPrompt($, text)))
}
async function sendPrompt($: $, text: string) {
  const [, command, args = ''] = /^\/(\S+)\s*([\s\S]*)$/.exec(text) ?? []
  if (command) {
    await $.command.run({ command, args })
    return
  }
  const r = await $.prompt.submit({ text })
  // a hook or a settings hook that refuses the prompt leaves no turn: say so instead of leaving the loop silent
  if (r.drop !== undefined) $.ui.toast(`ahandoff: the prompt was refused — ${r.drop}`)
}

// `/junkd:ahandoff status`: armed or off, the limit as it stands, the last measurement, and the log's path; then the
// loop's own state (loopState), one `label value` line each, the threshold's source last.
async function statusText($: $): Promise<string> {
  const path = await logPath($)
  const last = S.last ? `${new Date(S.lastAt).toISOString()} ${S.last}` : 'none yet'
  const head = `handoff auto ${S.armed ? 'on' : 'off'} — threshold ${thresholdText()} — limit ${kTokens(limit())} — last measurement: ${last} — log: ${path ?? 'none (no session id)'}`
  return [head, ...loopState().map(([k, v]) => `${k} ${v}`)].join('\n')
}

async function panel($: $) {
  await toggle($)
  return {}
}
async function auto($: $, prompt: string, pane = true) {
  if (!S.enabled) return { text: OFF }
  // the pane opens first: only an open made while the command runs is placed at any width
  const opened = pane ? openPane($, 'auto') : undefined
  await arm($)
  await opened
  if (!prompt) return { text: `handoff auto on — threshold ${thresholdText()}` }
  runPrompt($, prompt)
  return { text: `handoff auto on — threshold ${thresholdText()} — running: ${prompt}` }
}
async function off($: $) {
  await disarm($)
  return { text: 'handoff auto off.' }
}

// Who opened the pane through handoffShow({ owner }) (the /junkd set of panes); any other open or close clears
// it, so `hide({ owner })` closes only a pane that owner opened and nobody reopened since.
let owner: string | undefined

// `$.ui.open` before any await: only an open made while the press or command runs counts as asked.
async function openPane($: $, route?: Route, focus = true) {
  const opened = $.ui.open({ id: PANE, title: 'handoff', focus: focus || undefined })
  owner = undefined
  if (route) S.route = route
  S.paneOpen = (await opened).isPlaced
  await sync($)
  detach($, 'load', load($))
}

// The engine does not raise our own `$.ui.close` to our `ui.close` hook, so we clear the flag here.
async function closePane($: $) {
  S.paneOpen = false
  owner = undefined
  await $.ui.close({ id: PANE })
  await sync($)
}

function toggle($: $, route?: Route) {
  return S.paneOpen ? closePane($) : openPane($, route)
}

// A threshold the host's window can't hold would never fire; say so in the pane and a toast. ponytail: a warning, not a
// clamp — the window is not known before the first measurement, and what to lower it to is the person's call.
function warnUnreachable($: $) {
  if (S.window <= 0 || thresholdTokens() < S.window) return
  const text = `ahandoff: threshold ${thresholdText()} is not below the ${kTokens(S.window)} window — it will never fire, lower it`
  S.note = `✗ ${text}`
  $.ui.toast(text)
}

async function arm($: $) {
  if (!S.enabled) {
    S.note = `✗ ${OFF}`
    redraw($)
    return
  }
  S.armed = true
  setPhase('idle')
  S.resumeTries = 0
  S.calls = 0
  S.asks = 0
  S.external = null
  S.armedAt = Date.now()
  warnUnreachable($)
  await persist($)
  await sync($)
}

// Drops the cycle too: a handoff written but not yet acted on, and the fresh-window guard, are the old loop's.
async function disarm($: $) {
  S.armed = false
  cancelResume()
  setPhase('idle')
  S.written = null
  S.candidate = null
  S.clearTries = 0
  S.resumeTries = 0
  S.fresh = false
  S.staleFills = []
  S.base = 0 // the baseline belongs to the window a handoff of this loop started; a loop armed again starts from none
  S.armedAt = null
  S.asks = 0
  S.external = null
  await persist($)
  await sync($)
}

async function remove($: $, ids: string[]) {
  const entries = await listHandoffs($)
  const paths = entries.filter(x => ids.includes(x.id)).map(x => x.path)
  if (paths.length) await $.process.run(['rm', '--', ...paths])
  S.entries = null
  S.confirm = null
  await listHandoffs($)
  return paths.length
}

// Writes one field to its `/config` row (`junkd.handoff_<field>`) and mirrors it into S. `{ deny }` when the value
// does not fit or a hook refused; the pane's note says which either way.
async function setOption($: $, field: Field, raw: string | number | boolean) {
  const c = coerce(field, raw)
  if (c.error !== undefined) {
    S.note = `✗ ${c.error}`
    redraw($)
    return { deny: c.error }
  }
  const value = c.value
  const { deny } = await $.config.set({ key: configKey(keyOf('handoff', field)), value })
  if (deny) {
    S.note = `✗ ${deny}`
    redraw($)
    return { deny }
  }
  S.note = `✓ ${field} = ${String(value)}`
  await apply($, field, value)
  return { value: current(field) } as const
}

// A threshold changed while the loop is armed: limit() reads S.threshold on every measurement, so the next one compares with
// the new limit; the baseline (S.base) is the window's, not the threshold's, and stays. Say so in the log and a toast.
async function rearmed($: $, hook: Hook) {
  await measured($, hook, S.percent, 'skip:threshold-changed', 'rearmed')
  $.ui.toast(`ahandoff: threshold now ${thresholdText()}`)
}

// One field as its row took it, into S — the one place a write lands, from setOption or the /config menu's hook.
async function apply($: $, field: Field, value: number | boolean) {
  if (field === 'threshold') {
    const changed = S.threshold !== value // a write can reach apply twice (the hook and setOption): the second changes nothing
    S.threshold = value as number
    S.thresholdSrc = 'settings'
    if (changed && S.armed) await rearmed($, 'config.set')
  }
  else if (field === 'checkEvery') S.checkEvery = value as number
  else if (field === 'staleDays') { S.staleDays = value as number; S.entries = null; detach($, 'load', load($)) }
  else if (field === 'segment') S.segment = value as boolean
  else if (field === 'autoOn') S.autoOn = value as boolean
  else if (field === 'resumeAfterLimit') { S.resumeAfterLimit = value as boolean; if (!value) cancelResume() }
  else if (field === 'enabled') await applyEnabled($, value as boolean)
  await sync($)
}

// `enabled` as the row took it. Off disarms the loop (and drops a pending 5h-limit resume), and arm() refuses while
// it is off, so the loop's hooks need only `S.armed`. On arms nothing: the loop waits for /junkd:ahandoff (autoOn arms at
// load only).
async function applyEnabled($: $, on: boolean) {
  S.enabled = on
  if (!on && S.armed) await disarm($)
}

function api($: $): Api {
  return {
    go: route => {
      S.route = route
      S.note = ''
      S.confirm = null
      S.viewing = null
      detach($, 'sync', sync($))
      detach($, 'load', load($))
    },
    arm: () => arm($),
    disarm: () => detach($, 'disarm', disarm($)),
    handoffNow: async () => {
      if (S.armed) {
        setPhase('handoff')
        S.asks = 1 // the queued /junkd:handoff is the first ask, as the turn-end fire counts it
      }
      S.note = '✓ handoff queued'
      queueHandoff($)
      await sync($)
    },
    resume: async id => continueFrom($, id),
    handon: async id => {
      await $.command.run({ command: await findCommand($, 'handon'), args: id })
    },
    copy: async (id, surface) => {
      const r = await $.ui.copy({ text: id, surface: surface as RenderSurface })
      S.note = r.isCopied ? `✓ copied ${id}` : `✗ could not copy ${id}`
      redraw($)
    },
    remove: async id => {
      S.note = (await remove($, [id])) ? `✓ deleted ${id}` : `✗ ${id} not found`
      redraw($)
    },
    deleteStale: async () => {
      const stale = (await listHandoffs($, true)).filter(x => x.stale).map(x => x.id)
      S.note = `✓ deleted ${await remove($, stale)} stale handoff(s)`
      redraw($)
    },
    openFolder: async () => {
      const r = await $.process.run(['open', await handoffDir($)])
      if (r.exitCode !== 0) S.note = `✗ ${r.stderr.trim() || 'could not open the folder'}`
      redraw($)
    },
    set: async (field, value) => { await setOption($, field, value) },
    refresh: () => {
      redraw($)
      detach($, 'load', load($))
    },
  }
}

// ------------------------------------------------------------------ what index.tsx and dispatch.ts call

// $.junkd.open's route is any pane's tab: past this check it is one of handoff's own.
function checkRoute(route: unknown): asserts route is Route | undefined {
  if (route !== undefined && !TABS.some(t => t[2] === route)) throw new Error(`handoff: no tab ${String(route)}`)
}

export async function handoffGet(_$: $, field: string): Promise<number | boolean> {
  return current(field as Field)
}
export async function handoffSet($: $, field: string, raw: unknown): Promise<SetResult> {
  if (!isField(field)) return { deny: `junkd: no setting ${keyOf('handoff', field)}` }
  const r = await setOption($, field, raw as string | number | boolean)
  return r.deny !== undefined ? { deny: r.deny } : { value: r.value }
}
// A route while the pane is up switches its tab; otherwise the call toggles the pane, as /junkd:handoff panel does.
export async function handoffOpen($: $, input: OpenInput = {}): Promise<void> {
  const route = input.route
  checkRoute(route)
  if (route && S.paneOpen) {
    S.route = route
    await sync($)
    detach($, 'load', load($))
  } else await toggle($, route)
}
// show never closes: the pane opens (or, up already, is asked again: retitled, its tab switched, the keys asked
// for), on `route` when given; `owner` marks it as that caller's, for hide.
export async function handoffShow($: $, input: ShowInput = {}): Promise<void> {
  checkRoute(input.route)
  const opened = openPane($, input.route, input.focus === true)
  owner = input.owner
  await opened
}
// hide closes the pane; with `owner`, only while the pane is still the one that owner's show opened.
export async function handoffHide($: $, input: HideInput = {}): Promise<void> {
  if (input.owner !== undefined && input.owner !== owner) return
  await closePane($)
}
export function handoffStatus() {
  return status()
}

// A reload of the module (a change in the /config menu, /reload-plugins, a save in a watched plugin folder) runs
// register again with S back at its defaults and the loop disarmed, while $.state still holds what the session's loop
// was doing. Carry the loop on from there; a new process finds nothing and stays as its settings say.
async function restore($: $) {
  if (S.armed || !S.enabled) return
  const kept = await read($, view).catch(() => undefined)
  if (!kept?.on) return
  S.armed = true
  S.armedAt ??= Date.now()
  S.prompt = kept.prompt || S.prompt
  S.count = kept.count
  S.lastId = kept.lastId || null
  S.base = kept.base ?? 0
  S.fresh = kept.fresh ?? false
  await measured($, 'session.start', S.percent, 'skip:restored', 'reload')
  $.ui.toast(`handoff: the plugin reloaded — auto handoff still on, threshold ${thresholdText()}`)
  if (kept.threshold !== undefined && kept.threshold !== S.threshold) await rearmed($, 'session.start') // the reload carried a new threshold
}

export async function handoffStart($: $): Promise<void> {
  // A phase other than idle at a session start the loop's own chain is not running (seen live: a `resume` with nothing
  // behind it, carried through a /clear by hand, S being the same module object): that cycle is over. The loop stays
  // armed and starts idle; a chain still waiting to start stops (resetCycle).
  if (S.phase !== 'idle' && !S.inFlight) {
    const from = S.phase
    resetCycle()
    await measured($, 'session.start', S.percent, 'session:reset-phase', `from=${from}`)
  }
  const saved = (await $.store.get(STORE)) as { on?: boolean; prompt?: string | null; pending?: { id: string }; resumeAt?: number } | undefined
  if (saved?.pending) $.ui.toast(`handoff: pending handoff ${saved.pending.id} — run /junkd:handon ${saved.pending.id}`)
  if (saved?.resumeAt && saved.resumeAt > Date.now()) {
    const how = S.enabled ? 're-arm with /junkd:ahandoff' : 'auto handoff is disabled: turn the enabled setting on (/config, or the pane\'s Settings tab), then /junkd:ahandoff'
    $.ui.toast(`handoff: a 5h-limit resume was due at ${hhmm(saved.resumeAt)} — ${how}`)
  }
  if (saved?.resumeAt) await $.store.set(STORE, { ...saved, resumeAt: undefined })
  await restore($)
  await sync($)
}

export async function handoffToolCall($: $, e: ToolCallInput, next: Next<'tool.call'>) {
  if (e.agentId) return next(e)
  const isHandoffWrite = e.tool === 'Write' && HANDOFF_FILE.test(String(e.file_path))
  if (!S.armed) {
    if (!isHandoffWrite) return next(e)
    const r = await next(e)
    record(String(e.file_path))
    await sync($)
    return r
  }
  if (S.fresh || S.phase !== 'idle') {
    await measured($, 'tool.call', S.percent, S.fresh ? 'skip:fresh' : `skip:phase-${S.phase}`)
  } else if (++S.calls % S.checkEvery === 0) {
    const { percent, used } = await readUsage($)
    const fire = used >= limit()
    await measured($, 'tool.call', percent, fire ? 'fire' : 'skip:below-limit', '', used)
    if (fire) {
      setPhase('handoff')
      S.asks = 1 // the deny text is the first ask, as the turn-end fire counts it
    }
    await sync($, percent)
  }
  if (S.phase !== 'handoff') {
    if (!isHandoffWrite || S.phase !== 'idle') return next(e)
    // A handoff this session's main loop writes while the loop is idle (the person's /junkd:handoff by hand) continues the
    // chain at the turn end like its own. The handoffs folder is global: other sessions' files are not this loop's.
    const r = await next(e)
    if (r.deny === undefined && !r.isError) S.external = String(e.file_path)
    return r
  }
  const isHandoffPath = e.tool === 'Bash' && /handoff-path/.test(String(e.command))
  const isHandoffSkill = e.tool === 'Skill' && /handoff/.test(String((e as { skill?: unknown }).skill))
  if (isHandoffWrite) {
    // Only a Write the tool reports done is the cycle's file (seen live: a Write that failed on a full disk, to a path the
    // model made up when bin/handoff-path could not run, was taken as written); the turn end checks it is on disk too.
    const path = String(e.file_path)
    S.candidate = path
    let done = false
    try {
      const r = await next(e)
      done = r.deny === undefined && !r.isError
      return r
    } finally {
      if (S.candidate === path) S.candidate = null
      if (done) S.written = path
      else await measured($, 'tool.call', S.percent, 'cycle:written-missing', `path=${token(path)},write-failed`)
    }
  }
  if (isHandoffPath || isHandoffSkill) return next(e)
  return {
    deny: 'ahandoff: context limit reached. Stop the current work now. Call the Skill tool with skill "junkd:handoff" and follow it (run its bin/handoff-path, then Write the handoff markdown to the path it prints — include task ids, branch, worktree, round and what to do next). Then end the turn with one line. Every other tool is denied until the handoff is written.',
  }
}

// The status-line segment: 🪃 <used>k/<limit>k (green, yellow within 10% of the limit, red past it). undefined while
// handoff is off or the segment setting is.
export function handoffSegment($: $, e: RenderInput<'PromptHint'>) {
  if (!S.enabled || !S.segment) return undefined
  const { Button, Text } = $.ui.resolve(e)
  const label = !S.armed
    ? '🪃 off'
    : S.blocked && S.resumeAt ? `🪃 limit → ${hhmm(S.resumeAt)}`
    : S.phase === 'handoff' ? '🪃 handoff…' : S.phase === 'idle' ? `🪃 ${kTokens(S.tokens)}/${kTokens(limit())}` : '🪃 resume…'
  const color = !S.armed || S.phase !== 'idle'
    ? P.secondary
    : S.blocked ? P.warn
    : S.tokens >= limit() ? P.bad : S.tokens >= limit() * 0.9 ? P.warn : P.ok
  return (
    <Button key="handoff-segment" plain label={label} onPress={() => detach($, 'segment', toggle($))}>
      <Text color={color}>{label}</Text>
    </Button>
  )
}

// The loop's turn end, without the next(e) that its hook runs in a finally; `at.stage` names the step it is on.
async function turnEnd($: $, e: { agentId?: string; reason?: string }, at: { stage: string }): Promise<void> {
  toolsTurnEnd($)
  at.stage = 'dashboard'
  detach($, 'dashboard', dashboardTurnEnd($)) // the orch dashboard's status.js, while it is open; never throws
  if (e.agentId) return
  // One loop turn end at a time (seen in a probe: two in flight both read the written file, both logged cycle:continue and
  // both followed; two at resume spent two retries). Taken before the loop's first await, so a second one that comes
  // while the first runs decides nothing: it logs skip:turn-busy, and the next turn end sees what the first one left.
  if (S.turnBusy) return measured($, 'turn.complete', S.percent, 'skip:turn-busy')
  S.turnBusy = true
  try {
    await loopTurnEnd($, e, at)
  } finally {
    S.turnBusy = false
  }
}

// The loop's part of a turn end, under S.turnBusy (turnEnd).
async function loopTurnEnd($: $, e: { reason?: string }, at: { stage: string }): Promise<void> {
  at.stage = 'disarmed'
  if (!S.armed) return measured($, 'turn.complete', S.percent, 'skip:disarmed')
  // ponytail: the host names no error kind here — an error with the 5h window at 99%+ is the limit.
  if (e.reason === 'error' && S.resumeAfterLimit && S.fiveHour >= 99) {
    at.stage = 'five-hour-limit'
    await measured($, 'turn.complete', S.percent, 'skip:five-hour-limit')
    return scheduleResume($)
  }
  at.stage = 'usage'
  const { percent, used } = await readUsage($)
  const m = (decision: string, note = '') => measured($, 'turn.complete', percent, decision, note, used)
  at.stage = 'written'
  // The loop's own handoff (its Write reported done) and an external one must be in the handoffs folder, on disk under a
  // handoff name, before a cycle goes on from them (notHandoff); one that is not is dropped, and for the loop's own the turn counts as one more ask.
  const own = S.phase === 'handoff' && S.written ? await notHandoff($, S.written) : undefined
  if (own !== undefined) {
    await m('cycle:written-missing', `path=${token(S.written)},${own}`)
    S.written = null
  }
  const other = S.phase === 'idle' && S.external ? await notHandoff($, S.external) : undefined
  if (other !== undefined) {
    await m('cycle:written-missing', `path=${token(S.external)},${other}`)
    S.external = null
  }
  // A handoff this session's main loop wrote while armed that the loop did not ask for (handoffToolCall noted it).
  const external = S.phase === 'idle' ? S.external : null
  at.stage = 'decide'
  if (S.fresh) {
    // nothing: the first measurement of the new window decides (session.measure)
    await m('skip:fresh')
  } else if (S.phase === 'handoff' && !S.written && S.asks >= MAX_ASKS) {
    // asked MAX_ASKS times, no file: stop here instead of asking every turn for ever
    at.stage = 'give-up-asks'
    await m(`give-up:${MAX_ASKS}-tries`)
    await disarm($)
    $.ui.toast(`ahandoff: handoff not written after ${MAX_ASKS} tries — disarmed`)
  } else if (S.phase === 'clear') {
    // the cycle's /clear was lost (a clear in flight has fresh on, and the branch above skips): ask again, MAX_CLEAR_RETRIES times
    at.stage = 'retry-clear'
    if (S.clearTries >= MAX_CLEAR_RETRIES) {
      await m('give-up:clear')
      await disarm($)
      $.ui.toast(`ahandoff: /clear failed ${MAX_CLEAR_RETRIES + 1} times — disarmed`)
    } else {
      S.clearTries++
      await m('cycle:retry-clear')
      continueFrom($, S.lastId!)
    }
  } else if (S.phase === 'resume' && !S.inFlight) {
    // the cycle's resume has nothing running it (seen live: the chain was never started): start it again,
    // MAX_RESUME_RETRIES times, then back to idle, still armed. A handon in flight (S.inFlight) is never retried over.
    at.stage = 'retry-resume'
    if (S.resumeTries >= MAX_RESUME_RETRIES || !S.lastId) {
      const tries = S.resumeTries + 1
      await m('give-up:resume', `n=${tries}`)
      resetCycle()
      await persist($)
      $.ui.toast(`auto-handoff: resume failed ${tries} times, loop reset to idle; still armed`)
    } else {
      S.resumeTries++
      await m('cycle:retry-resume', `n=${S.resumeTries}`)
      continueFrom($, S.lastId)
    }
  } else if (S.phase === 'handoff' && !S.written) {
    at.stage = 'ask-handoff'
    await m('cycle:ask-handoff')
    S.asks++
    queueHandoff($) // model never wrote it mid-turn: ask /junkd:handoff as the next turn
  } else if (external) {
    at.stage = 'external'
    await m('fire:external-handoff')
    follow($, external)
  } else if (S.phase === 'idle' && used >= limit()) {
    at.stage = 'fire'
    await m('fire')
    setPhase('handoff')
    S.asks = 1
    queueHandoff($)
  } else if (S.phase === 'handoff' && S.written) {
    at.stage = 'continue'
    const path = S.written
    await m('cycle:continue', `path=${token(path)}`)
    S.written = null
    follow($, path)
  } else {
    await m(S.phase === 'idle' ? 'skip:below-limit' : `skip:phase-${S.phase}`)
  }
  at.stage = 'sync'
  await sync($, percent)
}

export function registerHandoff(on: On, options: Record<string, unknown>): void {
  loadOptions(groupOptions(options, 'handoff'))

  // /junkd:handoff panel | auto [prompt] | off — anything else is the plain skill.
  on('command.run', { command: 'junkd:handoff' }, async ($, e, next) => {
    const [sub = '', ...rest] = e.args.trim().split(/\s+/)
    if (sub === 'panel') return panel($)
    if (sub === 'auto') return auto($, rest.join(' '))
    if (sub === 'off') return off($)
    return next(e)
  })

  // /junkd:ahandoff [prompt] | off | panel — the short form: anything else is the prompt. Its skill's text runs
  // only when this module is not loaded.
  on('command.run', { command: 'junkd:ahandoff' }, async ($, e) => {
    const args = e.args.trim()
    if (args === 'panel') return panel($)
    if (args === 'off') return off($)
    if (args === 'status') return { text: await statusText($) }
    return auto($, args, false) // ponytail: the short form arms and runs the prompt; the pane is /junkd:ahandoff panel
  })

  // The /config menu's own writes to every handoff row pass here (a hook never sees its plugin's own
  // `$.config.set`): read as `set` reads it, refused where `set` refuses, and applied live once the row took it.
  on('config.set', { key: configKeys('handoff') }, async ($, e, next) => {
    const field = fieldOf('handoff', e.key)
    if (!isField(field)) return next(e)
    const c = coerce(field, e.value)
    if (c.error !== undefined) return { deny: c.error }
    const r = await next({ ...e, value: c.value })
    if (r.deny === undefined) await apply($, field, c.value)
    return r
  })

  // The module's one turn.complete hook: the tools pane reads its tree again at every turn's end, first. Whatever a stage
  // throws is logged (`hook:error stage=<s>`) and the turn still passes on: sync and next(e) run whatever happened
  // (seen live: a rejection here skipped both and nothing said so).
  on('turn.complete', async ($, e, next) => {
    const at = { stage: 'tools-pane' }
    let r!: ReturnType<typeof next>
    try {
      await turnEnd($, e, at)
    } catch (err) {
      await hookError($, 'turn.complete', at.stage, err)
      try {
        await sync($)
      } catch {}
    } finally {
      r = next(e)
    }
    return r
  })

  on('session.measure', async ($, e, next) => {
    const fiveHour = e.rateLimits.find(r => r.kind === 'five_hour')
    if (fiveHour) {
      S.fiveHour = fiveHour.percentUsed
      S.resetsAt = fiveHour.resetsAt ?? S.resetsAt
    }
    if (e.changed.includes('context')) {
      S.tokens = e.context.tokens ?? S.tokens
      const was = S.window
      S.window = e.context.window ?? S.window
      if (S.armed && !S.fresh && S.window !== was) warnUnreachable($) // the window is known only now
      await ctxWindow($, e.context.window) // for bin/ctx-tokens, which cannot ask the host
      const percent = e.context.percent ?? S.percent
      const used = e.context.tokens ?? S.tokens
      let note = e.context.percent === undefined ? 'no-percent' : ''
      // The baseline is the fill of a window THIS loop's handoff started (system prompt + handon): a limit that
      // sits at or under it counts growth from it. Any other window (a fresh session, the one the loop was armed
      // in) has none: its limit is the threshold itself, whatever the first turns already filled.
      // The old window's own end-of-turn measurement can come after the cycle's /clear was issued (the host raises
      // turn.complete and session.measure in either order): taken as the baseline it raised the limit to old fill +
      // threshold. While the clear has not answered, or with the old window's last fill, it is none: fresh stays on.
      // Every value dropped while the clear is in flight joins the cycle's old fills beside the turn-end reading (the
      // host may deliver it again after the clear answered, and it may differ from that reading); none replaces another.
      const stale = S.fresh && e.context.tokens !== undefined && (S.phase === 'clear' || S.staleFills.includes(used))
      if (stale) {
        note = note ? `${note},stale-window` : 'stale-window'
        if (S.phase === 'clear' && !S.staleFills.includes(used)) S.staleFills.push(used)
      } else if (e.context.tokens !== undefined && S.fresh) {
        S.base = used
        S.staleFills = []
        note = 'base-set'
        if (S.armed && S.fresh) {
          note = 'base-set,fresh-cleared'
          S.fresh = false
          if (S.window > 0 && limit() >= S.window) {
            // ponytail: a limit no window can reach would never hand off — disarm instead.
            S.armed = false
            setPhase('idle')
            note = 'base-set,fresh-cleared,auto-disarmed'
            await persist($)
            $.ui.toast(`handoff: fresh window at ${kTokens(used)}, ${thresholdText()} more can't fit — auto disarmed`)
          } else if (thresholdTokens() <= S.base) {
            $.ui.toast(`handoff: fresh window at ${kTokens(used)}, next handoff at ${kTokens(limit())}`)
          }
        }
      }
      await measured($, 'session.measure', percent, 'skip:measure-only', note, used)
      await sync($, percent)
    }
    return next(e)
  })

  on('ui.focus', { requestId: PANE }, async ($, e, next) => {
    const r = await next(e)
    if (!r.deny) S.ring = e.element ?? null
    return r
  })

  // The person's closes (q, ✕) pass here; ours go through closePane.
  on('ui.close', { id: PANE }, async ($, e, next) => {
    const isSet = isSets(owner)
    S.paneOpen = false
    owner = undefined
    const r = await next(e)
    if (isSet) await shutSet($)
    return r
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, ($, e, next) => {
    if (e.surface === 'mobile') return next(e)
    S.cols = Math.max(20, (e.props.bodyColumns ?? 100) - EDGE)
    const a = api($)
    const ui = fields($.ui.resolve(e) as Elements, a, e.surface, key => detach($, 'focus', $.ui.focus({ requestId: PANE, key })))
    const c: Ctx = { api: a, ui, surface: e.surface }
    const screen = VIEWS[S.route](c)
    // Docked, the pane is floor to ceiling: the body takes what is left, the footer sits at the bottom.
    const rows = e.props.placement === 'dock' ? e.props.scroll?.bodyRows : undefined
    return (
      <ui.Box flexDirection="column" paddingRight={EDGE} minHeight={rows}>
        <Tabs c={c} close={() => detach($, 'close', isSets(owner) ? shutSet($) : closePane($))} />
        <Rule c={c} />
        <ui.Box flexDirection="column" flexGrow={1} marginTop={1}>
          {screen.body}
        </ui.Box>
        <Footer c={c} note={S.note || screen.note} hints={screen.keys} />
      </ui.Box>
    )
  })
}
