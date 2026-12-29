// orch's `$`-free half: the settings and the main-loop guard. orch.tsx does the awaits (the main loop's
// model, the config dir, whether a Write target exists, the SendMessage target's record) and passes the values in.
import type { JunkdOrchField as OrchField, JunkdOrchGuard as OrchGuard, JunkdMergeMethod as MergeMethod, JunkdOrchModelField as OrchModelField } from '../types'
import { rowsOf } from './settings'

export type { OrchModelField }

// One row of the orch group as this file and orch-views.tsx read it: the field (not the `orch_` row key).
export type OrchSchemaEntry = {
  key: OrchField
  type: 'string' | 'number' | 'boolean'
  title: string
  default: string | number | boolean
  main: boolean
  options?: readonly string[]
}

export type AgentRecord = { type?: string; tokens?: number } // SendMessage target: agent type, context tokens
export type OrchState = {
  model: string
  binDir: string // `${plugin root}/bin/`
  configDir: string // CLAUDE_CONFIG_DIR or ~/.claude
  repo: string // the session's git toplevel, whose .orch/ is the task store; '' when the session is in no repo
  cwd?: string // session cwd for WorkerStart when e.cwd is omitted/blank
  protectedDirs?: string[] // extra protected roots (e.g. ~/.claude, ~/.junk-drawer, JUNK_DRAWER_HOME, RELAY_HOME)
  exists?: boolean // Write: whether file_path exists already
  agent?: AgentRecord | null // SendMessage: the target, null = no agent of that id or name is known
  // Read/Write/WorkerStart: where the target path lands (symlinks, case and Unicode aliases resolved) and the dirs
  // resolved the same way; null = it can't be placed (its folder doesn't resolve). Left out, only the spelling is checked.
  placed?: { path: string; configDir: string; binDir: string; repo: string; protectedDirs?: string[] } | null
}

// The orch rows of settings.ts (the one mirror of plugin.json's userConfig; tests/smoke.sh holds it to the
// manifest), keyed by field. `main` marks the rows the /junkd pane draws first. `guard` is the string-with-options row.
export const SCHEMA: readonly OrchSchemaEntry[] = rowsOf('orch').map(f => ({
  key: f.field as OrchField,
  type: f.type,
  title: f.title,
  default: f.default,
  main: f.main,
  ...(f.options ? { options: f.options } : {}),
}))
export const isField = (key: unknown): key is OrchField => SCHEMA.some(f => f.key === key)
// The dashboard's two number rows: any finite number, rounded and clamped to these bounds (the manifest has no
// min/max: the engine would refuse the whole module over a stored value out of range).
export type DashField = 'dashboard_refresh' | 'dashboard_window_h'
export type DashValues = { dashboard_refresh: number; dashboard_window_h: number }
export const DASH_RANGE: Record<DashField, readonly [number, number]> = { dashboard_refresh: [5, 600], dashboard_window_h: [1, 168] }
export const DASH_DEFAULTS: DashValues = { dashboard_refresh: 30, dashboard_window_h: 24 }
export const isDashField = (key: unknown): key is DashField => key === 'dashboard_refresh' || key === 'dashboard_window_h'
export const clampDash = (key: DashField, n: number): number => Math.min(DASH_RANGE[key][1], Math.max(DASH_RANGE[key][0], Math.round(n)))
// A number, or a string holding one (trimmed); NaN for anything else.
const asNumber = (raw: unknown): number => (typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN)
// The number rows take a whole number in these bounds; the manifest has no min/max field, so they live here.
export type OrchNumberField = 'implementer_ctx_k' | 'rounds' | 'idle_stop_minutes' | 'stall_minutes'
export const ORCH_RANGE: Record<OrchNumberField, readonly [number, number]> = { implementer_ctx_k: [50, 1000], rounds: [1, 10], idle_stop_minutes: [1, 120], stall_minutes: [1, 120] }
// The watchdog's minutes are clamped on every write (any finite number is taken, rounded into the bounds); the other
// two number rows refuse a value out of their bounds.
export const CLAMPED: ReadonlySet<string> = new Set(['idle_stop_minutes', 'stall_minutes'])
const clampTo = (key: OrchNumberField, n: number) => Math.min(ORCH_RANGE[key][1], Math.max(ORCH_RANGE[key][0], Math.round(n)))
export type OrchModelValues = Record<OrchModelField, string>
export const ORCH_MODEL_FIELDS: readonly OrchModelField[] = [
  'model_task_draft',
  'model_implement',
  'model_implement_critical',
  'model_implement_fix',
  'model_verify',
  'model_ui',
  'model_test_plan',
  'model_security',
  'model_direction',
  'model_pr_monitor',
  'model_ops',
]
const ORCH_MODEL_FIELD_SET: ReadonlySet<string> = new Set(ORCH_MODEL_FIELDS)
export const isModelField = (key: unknown): key is OrchModelField => typeof key === 'string' && ORCH_MODEL_FIELD_SET.has(key)
export const ORCH_MODEL_DEFAULTS: OrchModelValues = {
  model_task_draft: 'default',
  model_implement: 'default',
  model_implement_critical: 'default',
  model_implement_fix: 'default',
  model_verify: 'default',
  model_ui: 'default',
  model_test_plan: 'default',
  model_security: 'default',
  model_direction: 'default',
  model_pr_monitor: 'default',
  model_ops: 'default',
}
const NATIVE_STAGE_MODELS = new Set(['default', 'opus', 'sonnet', 'haiku', 'fable', 'inherit', 'pro', 'flash', 'flash_lite'])
const RELAY_STAGE_MODEL = /^relay:[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/
const NAMED_STAGE_MODEL = /^[A-Za-z0-9][A-Za-z0-9 ._()/:+-]{0,79}$/
const CONCURRENCY_BUDGET_COUNT = /^[0-9]+$/

// Validates and normalizes a per-stage model override ("" / "default" -> "default", native Claude/agy aliases,
// explicit model IDs such as "Gemini Helium (High)", or "relay:<model>"). Returns undefined on invalid input.
export function parseStageModel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const s = raw.trim()
  if (s === '') return 'default'
  if (/[\r\n\t]/.test(s)) return undefined
  const low = s.toLowerCase()
  if (low === 'default') return 'default'
  if (low.startsWith('relay:')) return RELAY_STAGE_MODEL.test(s) ? s : undefined
  if (NATIVE_STAGE_MODELS.has(low)) return low
  return NAMED_STAGE_MODEL.test(s) ? s : undefined
}

// Validates and normalizes mixed concurrency budgets: empty / "none" / "default" -> "", or comma-separated
// <pool>=<N> pairs (pool: "native" or "relay:<alias>", integer N in 1..64, no duplicates). Returns undefined on invalid input.
export function parseConcurrencyBudgets(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const s = raw.trim()
  if (s === '') return ''
  if (/[\r\n\t]/.test(s)) return undefined
  const low = s.toLowerCase()
  if (low === 'none' || low === 'default') return ''
  const seen = new Set<string>()
  const out: string[] = []
  for (const rawPart of s.split(',')) {
    const part = rawPart.trim()
    if (!part) return undefined
    const eq = part.indexOf('=')
    if (eq < 0 || part.indexOf('=', eq + 1) >= 0) return undefined
    const rawPool = part.slice(0, eq).trim()
    const rawN = part.slice(eq + 1).trim()
    const pool = rawPool.toLowerCase() === 'native' ? 'native' : RELAY_STAGE_MODEL.test(rawPool) ? rawPool : ''
    if (!pool || !CONCURRENCY_BUDGET_COUNT.test(rawN)) return undefined
    const n = Number(rawN)
    if (!Number.isInteger(n) || n < 1 || n > 64) return undefined
    if (seen.has(pool)) return undefined
    seen.add(pool)
    out.push(`${pool}=${n}`)
  }
  return out.join(',')
}

export type OrchValues = {
  enabled: boolean; guard: OrchGuard; allow_fable_agents: boolean; implementer_ctx_k: number; ui_review: boolean; monitor_pr: boolean; inject_rules: boolean; rounds: number; claude_md: boolean
  watchdog: boolean; idle_stop: boolean; idle_stop_minutes: number; stall_minutes: number
  auto_merge: boolean; merge_method: MergeMethod; auto_merge_allow_pm_review: boolean; delegate_tools: string; concurrency_budgets: string
} & DashValues & OrchModelValues
export const DEFAULT_DELEGATE_TOOLS = 'mcp__relay__WorkerStart,mcp__relay__WorkerSend,mcp__relay__WorkerStatus,mcp__relay__WorkerCancel,mcp__relay__WorkerDoctor'
const DELEGATE_TOOL = /^[A-Za-z0-9_.-]+$/
export const O: OrchValues = {
  enabled: true, guard: 'fable', allow_fable_agents: false, implementer_ctx_k: 400, ui_review: true, monitor_pr: false, inject_rules: true, rounds: 3, claude_md: false,
  watchdog: true, idle_stop: true, idle_stop_minutes: 10, stall_minutes: 15, ...DASH_DEFAULTS,
  auto_merge: false, merge_method: 'merge', auto_merge_allow_pm_review: false, delegate_tools: DEFAULT_DELEGATE_TOOLS, concurrency_budgets: '',
  ...ORCH_MODEL_DEFAULTS,
}

// Parses comma-separated exact tool names, a JSON array string of them, or a string[] (empty = none).
// Returns undefined on non-string/non-array, malformed JSON, or any invalid/wildcard/whitespace tool name.
export function parseDelegateTools(raw: unknown): string[] | undefined {
  let items: unknown[]
  let allowEmpty = true
  if (Array.isArray(raw)) {
    items = raw
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed === '') return []
    if (trimmed.startsWith('[')) {
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        return undefined
      }
      if (!Array.isArray(parsed)) return undefined
      items = parsed
    } else {
      items = trimmed.split(',').map(s => s.trim()).filter(Boolean)
      allowEmpty = false
    }
  } else {
    return undefined
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (typeof item !== 'string') return undefined
    const name = item.trim()
    if (!DELEGATE_TOOL.test(name)) return undefined
    if (!seen.has(name)) {
      seen.add(name)
      out.push(name)
    }
  }
  return allowEmpty || out.length > 0 ? out : undefined
}

const delegateToolsSet = (raw: unknown): Set<string> => new Set(parseDelegateTools(raw) ?? [])

// A raw value (typed in the pane, handed to $.junkd.set, or written in the /config menu) to the field's kind;
// `error` when it does not fit. The one check for every write path.
export type Coerced = { value: string | number | boolean; error?: undefined } | { error: string; value?: undefined }
export function coerce(key: OrchField, raw: unknown): Coerced {
  if (key === 'guard') {
    const v = String(raw).trim().toLowerCase()
    return v === 'fable' || v === 'always' || v === 'off' ? { value: v } : { error: `${String(raw)} is not a valid guard (fable, always or off)` }
  }
  if (key === 'merge_method') {
    const v = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
    return v === 'squash' || v === 'merge' || v === 'rebase' ? { value: v } : { error: `${String(raw)} is not a valid merge_method (squash, merge or rebase)` }
  }
  if (key === 'delegate_tools') {
    const parsed = parseDelegateTools(raw)
    return parsed !== undefined
      ? { value: parsed.join(',') }
      : { error: `${String(raw)} is not a valid delegate_tools (comma-separated exact tool names, or empty)` }
  }
  if (isModelField(key)) {
    const parsed = parseStageModel(raw)
    return parsed !== undefined
      ? { value: parsed }
      : { error: `${String(raw)} is not a valid ${key} (default, opus|sonnet|haiku|fable, inherit|pro|flash|flash_lite, model ID, or relay:<model>)` }
  }
  if (key === 'concurrency_budgets') {
    const parsed = parseConcurrencyBudgets(raw)
    return parsed !== undefined
      ? { value: parsed }
      : { error: `${String(raw)} is not a valid concurrency_budgets (empty/none/default, or unique comma-separated native=<1-64> and relay:<alias>=<1-64> pairs)` }
  }
  if (isDashField(key)) {
    const n = asNumber(raw)
    const [lo, hi] = DASH_RANGE[key]
    return Number.isFinite(n) ? { value: clampDash(key, n) } : { error: `${String(raw)} is not a valid ${key} (a number, ${lo}–${hi})` }
  }
  if (key === 'idle_stop_minutes' || key === 'stall_minutes') {
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN
    const [lo, hi] = ORCH_RANGE[key]
    return Number.isFinite(n) ? { value: clampTo(key, n) } : { error: `${String(raw)} is not a valid ${key} (minutes, ${lo}–${hi})` }
  }
  if (key === 'implementer_ctx_k' || key === 'rounds') {
    const [lo, hi] = ORCH_RANGE[key]
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN
    return Number.isInteger(n) && n >= lo && n <= hi ? { value: n } : { error: `${String(raw)} is not a valid ${key} (a whole number ${lo}–${hi})` }
  }
  return { value: raw === true || raw === 'true' || raw === 'on' }
}

// The options the engine fills in from the manifest at load: a key left out or of the wrong type keeps the default,
// a number out of range is clamped (a load is no write, so nothing is refused).
export function applyOrchSettings(v: Record<string, unknown>): void {
  O.enabled = v.enabled === undefined ? true : v.enabled === true
  const g = coerce('guard', v.guard)
  O.guard = g.error === undefined ? (g.value as OrchGuard) : 'fable'
  O.allow_fable_agents = v.allow_fable_agents === true
  O.ui_review = v.ui_review === undefined ? true : v.ui_review === true
  O.monitor_pr = v.monitor_pr === true
  O.inject_rules = v.inject_rules === undefined ? true : v.inject_rules === true
  O.claude_md = v.claude_md === true
  O.watchdog = v.watchdog === undefined ? true : v.watchdog === true
  O.idle_stop = v.idle_stop === undefined ? true : v.idle_stop === true
  // The auto-merge rows are off unless a JSON true says otherwise; a merge method that is not one of the three is merge.
  O.auto_merge = v.auto_merge === true
  O.auto_merge_allow_pm_review = v.auto_merge_allow_pm_review === true
  const m = coerce('merge_method', v.merge_method)
  O.merge_method = m.error === undefined ? (m.value as MergeMethod) : 'merge'
  const d = parseDelegateTools(v.delegate_tools)
  O.delegate_tools = d !== undefined ? d.join(',') : DEFAULT_DELEGATE_TOOLS
  const b = parseConcurrencyBudgets(v.concurrency_budgets)
  O.concurrency_budgets = b !== undefined ? b : ''
  for (const key of ORCH_MODEL_FIELDS) {
    const parsed = parseStageModel(v[key])
    O[key] = parsed ?? 'default'
  }
  for (const key of ['implementer_ctx_k', 'rounds', 'idle_stop_minutes', 'stall_minutes'] as const) {
    const x = v[key]
    const n = Math.round(typeof x === 'number' ? x : typeof x === 'string' && x.trim() ? Number(x) : NaN)
    O[key] = Number.isFinite(n) ? clampTo(key, n) : (SCHEMA.find(f => f.key === key)!.default as number)
  }
  for (const key of ['dashboard_refresh', 'dashboard_window_h'] as const) {
    const n = asNumber(v[key])
    O[key] = Number.isFinite(n) ? clampDash(key, n) : DASH_DEFAULTS[key]
  }
}

// Coordination only. RemoteTrigger runs a claude.ai routine (main-loop-only tool: its OAuth token is in-process, a
// subagent has none). Agent, SendMessage, Read, Write, Edit, Bash, Monitor, CronCreate and ScheduleWakeup have rules below.
const ALLOW = new Set([
  'ListAgents', 'TaskStop', 'AskUserQuestion', 'ToolSearch', 'Skill',
  'CronList', 'CronDelete', 'EnterPlanMode', 'ExitPlanMode', 'PushNotification', 'RemoteTrigger',
  'ReadNotifications', // the session's own notification queue (the handoff chain reads it): nothing to delegate
])
const AGENT_ID = /^a[0-9a-f]{15,}$/ // a subagent's id (`a` + 16 hex); any other recipient is a peer session (by name), `main` or a protocol reply
// A SendMessage recipient as the guard reads it: trimmed, ListAgents' " [ref]" dropped, trimmed again.
export const recipient = (to: unknown): string => String(to).trim().replace(/ \[[^\]]*\]$/, '').trim()
const REVIEWER = /^(junkd:)?(verify-coordinator|ui-reviewer|test-planner)$/
const MODELS = new Set(['opus', 'sonnet', 'haiku']) // an Agent's `model`: never inherit; fable only as below
const FABLE = /fable/i // `fable` or a full Fable id: an Agent's explicit model, only with allow_fable_agents
const PLAIN_PATH = /^\/[\x20-\x7e]*$/ // absolute, printable ASCII: no `~`-relative, no Unicode alias of a name
// The engine already refuses built-ins and disable-model-invocation skills from a scheduled prompt; this rule
// keeps the main loop to /junkd:orch and /loop (of an allowed prompt) or a plain prompt, as defence in depth.
const LOOP = /^\/loop(\s+\d+[smhd])?(\s+|$)/
const ORCH_CMD = /^\/(junkd:)?orch(\s|$)/ // the plugin's skill, namespaced or bare
const scheduled = (p: string): boolean => {
  if (!p.startsWith('/') || ORCH_CMD.test(p)) return true
  const loop = LOOP.exec(p)
  return loop !== null && scheduled(p.slice(loop[0].length))
}
const SCRATCHPAD = /^(\/private)?\/tmp\/claude-\d+\/[^/]+\/[^/]+\/scratchpad\// // <tmp>/claude-<uid>/<project>/<session>/scratchpad/
const MEMORY = /^projects\/[^/]+\/memory\// // under the config dir: a project's auto-memory
const DOTDOT = /(^|\/)\.\.(\/|$)/
// Never written, even inside a root: settings and whatever Claude Code loads as config or instructions (a new skill
// or agent would be live in this session): a .claude dir (the config dir's own roots aside), any plugin under a
// plugins/ path (a marketplace's, the plugin cache, a --plugin-dir checkout), a .claude-plugin/ manifest dir, and
// this module's own control state (junkd/orch-off and junkd/orch-rules-off, the enabled and inject_rules flags, or
// anything under those names: a directory there would read as the flag; junkd/orch/_agents/, the SubagentStop
// records the SendMessage rule reads). Case-insensitive: macOS paths are.
const NEVER_WRITE =
  /\/junkd\/orch-(rules-)?off(\/|$)|\/junkd\/orch\/_agents(\/|$)|\/\.claude\/settings[^/]*\.json$|\/plugins\/(.*\/)?(agents|commands|skills|hooks|rules|output-styles)\/|\/\.claude-plugin\/|(^|\/)(CLAUDE|CLAUDE\.local|AGENTS|SKILL)\.md$/i
const DOT_CLAUDE = /\/\.claude\//i
const LOADED = /\/(agents|commands|skills|hooks|rules|output-styles)\//i
const SCRIPT = /^([A-Za-z0-9][A-Za-z0-9._-]*)([\s\S]*)$/ // a file right in bin/: no slash, so no `..` can lead out of it
const ARGS = /^( [A-Za-z0-9 _./:=@+-]*)?$/ // plain words: no quote, $, `, ;, &, |, <, >, newline

export const PREFIX = 'Orchestrator mode (orch):'
const deny = (what: string) =>
  `${PREFIX} the main loop may not run ${what}. Delegate it to a subagent with the Agent tool (sonnet for reads, opus for code); have it write a report to the scratchpad and return one line, then Read that path.`

// `/./` and `//` segments dropped, so a path is matched as the file system resolves it (`..` is refused apart).
const norm = (path: string) => path.split('/').filter((seg, i) => i === 0 || (seg !== '' && seg !== '.')).join('/')
const under = (path: string, dir: string) => path.toLowerCase().startsWith(`${dir.toLowerCase()}/`)

// The session scratchpad, and in the config dir the orch state, the handoffs and the projects' auto-memory.
const inRoots = (path: string, cfg: string) => {
  const rest = path.startsWith(`${cfg}/`) ? path.slice(cfg.length + 1) : undefined
  return SCRATCHPAD.test(path) || (rest !== undefined && (rest.startsWith('orch/') || rest.startsWith('handoffs/') || MEMORY.test(rest)))
}

// The repo's task store (.orch/: the config, the task files, notes), which /junkd:orch reads and writes first.
const inStore = (path: string, repo: string) => repo !== '' && under(path, `${repo}/.orch`)
// `${plugin root}/bin/` for a non-empty, non-root plugin root; '' otherwise.
export const pluginBinDir = (root: string): string => {
  const trimmed = root.length > 1 ? root.replace(/\/+$/, '') || '/' : root
  return root && trimmed !== '/' ? `${trimmed}/bin/` : ''
}
// This plugin's root, derived from binDir (`${plugin root}/bin/`). '' when binDir is empty, malformed, or `/`.
const pluginRootOf = (binDir: string): string => {
  if (!binDir.startsWith('/') || !binDir.endsWith('/bin/')) return ''
  const root = norm(binDir.slice(0, -'/bin/'.length))
  return root === '' || root === '/' || DOTDOT.test(root) ? '' : root
}
// Read of this plugin's own skill Markdown files (`<plugin root>/skills/**/*.md`).
const inPluginSkills = (path: string, binDir: string) => {
  const root = pluginRootOf(binDir)
  return root !== '' && under(path, `${root}/skills`) && /\.md$/i.test(path)
}
// Write in the store: a .md only (task files, notes), never the existing config: its tasks_dir steers the
// bin scripts. A new config.md passes as any new .md does; changing one is delegated.
const storeWrite = (path: string, repo: string) =>
  inStore(path, repo) && /\.md$/i.test(path) && path.toLowerCase() !== `${repo}/.orch/config.md`.toLowerCase()

// Write: never the deny list, a `..` path, a .claude dir or the config dir outside the roots, this plugin (its root
// is bin/'s parent) or a loaded dir anywhere in its marketplace (`<marketplace>/plugins/<name>/bin/`; a plugin may
// sit at its root).
const forbidden = (path: string, s: OrchState) => {
  const market = /^(.*)\/plugins\/[^/]+\/bin\/$/i.exec(s.binDir)?.[1]
  return NEVER_WRITE.test(path) || DOTDOT.test(path) || ((DOT_CLAUDE.test(path) || under(path, s.configDir)) && !inRoots(path, s.configDir)) ||
    (s.binDir !== '' && under(path, s.binDir.replace(/\/bin\/$/, ''))) ||
    (market !== undefined && under(path, market) && LOADED.test(path.slice(market.length)))
}

// Read and Write of one spelling of the path, against the dirs spelled alike.
function pathRule(tool: string, path: string, s: OrchState): string | undefined {
  if (tool === 'Read')
    return (inRoots(path, s.configDir) || inStore(path, s.repo) || inPluginSkills(path, s.binDir)) && !DOTDOT.test(path)
      ? undefined
      : deny("Read outside the scratchpad, the repo's .orch/ task store, this plugin's skills/ .md files, the orch state dir, the handoffs and the project memory")
  if (!forbidden(path, s) && (inRoots(path, s.configDir) || storeWrite(path, s.repo) || (path.endsWith('.md') && s.exists === false))) return undefined
  return `${PREFIX} the main loop may Write only to the scratchpad, a .md in the repo's .orch/ task store (not an existing config.md), the orch state dir, the handoffs, the project memory or a new .md file, never to settings, Claude Code config (a .claude dir, the skills, agents, rules, commands, hooks of any plugin, CLAUDE.md, AGENTS.md, SKILL.md, anything else in the config dir) or this plugin. For ${path}, ask the user for a target path or delegate.`
}

// Edit: two of Write's path classes, with Write's conditions: a .md in .orch/taskdraft/<id>/ (storeWrite) and the
// project memory (projects/<p>/memory/ in the config dir). Any path Write refuses (forbidden), Edit refuses too.
const editOk = (path: string, s: OrchState) => {
  const rest = path.startsWith(`${s.configDir}/`) ? path.slice(s.configDir.length + 1) : undefined
  const dir = `${s.repo}/.orch/taskdraft`
  const draft = s.repo !== '' && under(path, dir) && /^[^/]+\/./.test(path.slice(dir.length + 1)) // <id>/<file>, not a file right in taskdraft/
  return !forbidden(path, s) && ((draft && storeWrite(path, s.repo)) || (rest !== undefined && MEMORY.test(rest)))
}
const EDIT_DENY = `${deny('Edit')} Edit passes only on a .md in the repo's .orch/taskdraft/<id>/ and on a file in the project memory (projects/*/memory/ in the config dir), where Write passes too.`

// `<bin>/<script> <plain args>`, one optional pair of quotes around the script path.
function isBinCall(command: string, binDir: string): boolean {
  if (!binDir) return false
  let rest = command.trim()
  const quote = rest[0] === '"' || rest[0] === "'" ? rest[0] : ''
  rest = rest.slice(quote.length)
  if (!rest.startsWith(binDir)) return false
  const m = SCRIPT.exec(rest.slice(binDir.length))
  if (!m) return false
  let args = m[2]!
  if (quote) {
    if (args[0] !== quote) return false
    args = args.slice(1)
  }
  return ARGS.test(args)
}

const stripSlash = (p: string) => (p === '' || p === '/' ? '/' : p.replace(/\/+$/, '') || '/')
const sameOrUnder = (a: string, b: string) => {
  const al = stripSlash(a).toLowerCase()
  const bl = stripSlash(b).toLowerCase()
  return al === bl || (bl === '/' ? al.startsWith('/') : al.startsWith(`${bl}/`))
}

// Whether a relay worker's cwd targets or encloses a protected config/plugin directory.
function unsafeWorkerDir(dir: string, s: OrchState): boolean {
  const d = stripSlash(dir)
  if (d === '/' || /\/\.claude(\/|$)/i.test(d) || /\/\.junk-drawer(\/|$)/i.test(d) || NEVER_WRITE.test(`${d}/`)) return true
  if (s.configDir !== '') {
    const cfg = stripSlash(norm(s.configDir))
    if (sameOrUnder(d, cfg) || sameOrUnder(cfg, d)) return true
  }
  for (const raw of s.protectedDirs ?? []) {
    if (!raw) continue
    const p = stripSlash(norm(raw))
    if (sameOrUnder(d, p) || sameOrUnder(p, d)) return true
  }
  const pluginRoot = s.binDir !== '' ? stripSlash(s.binDir.replace(/\/bin\/$/, '')) : ''
  if (pluginRoot !== '') {
    const repo = s.repo !== '' ? stripSlash(s.repo) : ''
    if (sameOrUnder(d, pluginRoot)) return true
    if (sameOrUnder(pluginRoot, d) && (!repo || !sameOrUnder(pluginRoot, repo) || !sameOrUnder(d, repo))) return true
  }
  const market = /^(.*)\/plugins\/[^/]+\/bin\/$/i.exec(s.binDir)?.[1]
  if (market !== undefined) {
    const m = stripSlash(market)
    if (sameOrUnder(d, m) && LOADED.test(`${d}/`.slice(m === '/' ? 0 : m.length))) return true
  }
  return false
}

// Guard arguments of mcp__relay__WorkerStart when it is allowed via orch_delegate_tools: no endpoint override,
// no unsandboxed or conflicting sandbox/read_only mode, and no cwd targeting/enclosing protected config or plugin dirs.
function workerStartRule(e: { [k: string]: unknown }, s: OrchState): string | undefined {
  if (e.base_url !== undefined && e.base_url !== null && (typeof e.base_url !== 'string' || e.base_url.trim() !== ''))
    return `${PREFIX} mcp__relay__WorkerStart may not override base_url from the guarded main loop.`
  if (e.sandbox !== undefined && e.sandbox !== null && e.sandbox !== 'read-only' && e.sandbox !== 'workspace-write')
    return `${PREFIX} mcp__relay__WorkerStart sandbox must be "read-only" or "workspace-write" from the guarded main loop.`
  if (e.read_only === true && typeof e.sandbox === 'string' && e.sandbox !== 'read-only')
    return `${PREFIX} mcp__relay__WorkerStart read_only conflicts with writable sandbox "${e.sandbox}".`
  const hasExplicitCwd = e.cwd !== undefined && e.cwd !== null && (typeof e.cwd !== 'string' || e.cwd.trim() !== '')
  if (hasExplicitCwd) {
    if (typeof e.cwd !== 'string')
      return `${PREFIX} mcp__relay__WorkerStart cwd must be a plain absolute ASCII path.`
    const raw = e.cwd
    if (raw !== raw.trim() || !PLAIN_PATH.test(raw) || DOTDOT.test(raw))
      return `${PREFIX} mcp__relay__WorkerStart cwd "${raw}": use a plain absolute ASCII path without "..".`
    if (unsafeWorkerDir(norm(raw), s))
      return `${PREFIX} mcp__relay__WorkerStart cwd "${raw}" targets or encloses a protected config/plugin directory.`
    if (s.placed === null)
      return `${PREFIX} mcp__relay__WorkerStart cwd ${raw}: the path can't be placed (its folder doesn't resolve, or it is a link to nothing).`
    if (s.placed && unsafeWorkerDir(norm(s.placed.path), { ...s, ...s.placed }))
      return `${PREFIX} mcp__relay__WorkerStart cwd "${raw}" resolves to a protected config/plugin directory.`
  } else if (typeof s.cwd === 'string' && s.cwd.length > 0) {
    const raw = s.cwd
    if (raw !== raw.trim() || !PLAIN_PATH.test(raw) || DOTDOT.test(raw))
      return `${PREFIX} mcp__relay__WorkerStart inherited session cwd "${raw}" is not a plain absolute ASCII path without "..".`
    if (unsafeWorkerDir(norm(raw), s))
      return `${PREFIX} mcp__relay__WorkerStart inherited session cwd "${raw}" targets or encloses a protected config/plugin directory.`
    if (s.placed === null)
      return `${PREFIX} mcp__relay__WorkerStart inherited session cwd ${raw}: the path can't be placed (its folder doesn't resolve, or it is a link to nothing).`
    if (s.placed && unsafeWorkerDir(norm(s.placed.path), { ...s, ...s.placed }))
      return `${PREFIX} mcp__relay__WorkerStart inherited session cwd "${raw}" resolves to a protected config/plugin directory.`
  }
  return undefined
}

// Whether the guard holds the main loop right now: never while orch is disabled; else `fable` = the main loop's
// model is a Fable, `always` = any model, `off` = never.
export const guardActive = (model: string, o = O): boolean => o.enabled && (o.guard === 'always' || (o.guard === 'fable' && FABLE.test(model)))

// A deny text, or undefined to let the call through. Only the main loop is guarded (a subagent's call passes),
// and only while orch is enabled and `guard` matches (guardActive).
export function orchGuard(e: { tool: string; agentId?: string; [k: string]: unknown }, s: OrchState, o = O): string | undefined {
  if (e.agentId || !guardActive(s.model, o)) return undefined
  switch (e.tool) {
    case 'Read':
    case 'Write': {
      // Both spellings must pass: the path as given and where it lands, each against the dirs spelled alike.
      const raw = String(e.file_path ?? '')
      if (raw !== raw.trim() || !PLAIN_PATH.test(raw))
        return `${PREFIX} ${e.tool} of "${raw}": use a plain absolute ASCII path (no ~, no relative path, no surrounding spaces, no non-ASCII letters).`
      if (s.placed === null) return `${PREFIX} ${e.tool} of ${raw}: the path can't be placed (its folder doesn't resolve, or it is a link to nothing). Delegate it, or use an existing folder.`
      return pathRule(e.tool, norm(raw), s) ?? (s.placed ? pathRule(e.tool, norm(s.placed.path), { ...s, ...s.placed }) : undefined)
    }
    case 'Edit': {
      // Write's checks: a plain path, both spellings placed and passing, here against Edit's two classes.
      const raw = String(e.file_path ?? '')
      if (raw !== raw.trim() || !PLAIN_PATH.test(raw) || s.placed === null) return EDIT_DENY
      return editOk(norm(raw), s) && (!s.placed || editOk(norm(s.placed.path), { ...s, ...s.placed })) ? undefined : EDIT_DENY
    }
    case 'CronCreate':
    case 'ScheduleWakeup': {
      const prompt = typeof e.prompt === 'string' ? e.prompt.trimStart() : undefined
      if (prompt === undefined || e.stop === true || scheduled(prompt)) return undefined
      return `${PREFIX} ${e.tool} may schedule only /junkd:orch, /loop or a plain prompt; a scheduled ${prompt.split(/\s/)[0]} would run as a command in this loop.`
    }
    case 'Bash':
      return isBinCall(String(e.command ?? ''), s.binDir) ? undefined : deny("Bash (only the junkd plugin's own bin/ scripts, plain arguments)")
    case 'Monitor': // a command runs in Bash's shell: the same rule; a WebSocket monitor runs nothing
      return e.command === undefined || isBinCall(String(e.command), s.binDir) ? undefined : deny("Monitor with a command (only the junkd plugin's own bin/ scripts)")
    case 'Agent': {
      const type = String(e.subagent_type ?? '')
      const model = e.model === undefined ? undefined : String(e.model).trim().toLowerCase()
      if (type === 'fork' || (model === undefined ? !type.startsWith('junkd:') : !MODELS.has(model) && !(o.allow_fable_agents && FABLE.test(model))))
        return `${PREFIX} a fork, an Agent without a model (other than a junkd: type) or with a model other than opus, sonnet or haiku runs on the main loop's model or a costlier one. Set model: opus|sonnet|haiku, or use a junkd: agent type without a model (theirs is pinned). A Fable subagent needs the user's ask and allow_fable_agents on (/junkd:orch panel).`
      return undefined
    }
    case 'SendMessage': {
      const a = s.agent
      // Unknown: refused only when it is spelled as a subagent id of this session. A name nobody carries (a peer
      // session, ListAgents' " [ref]" dropped) is the engine's to resolve; it reaches no subagent of this loop.
      if (a === null) return AGENT_ID.test(recipient(e.to).toLowerCase()) ? `${PREFIX} no agent "${String(e.to)}" is known (not in the agent list, no SubagentStop record). Spawn a fresh agent.` : undefined
      const type = a?.type ?? ''
      if (REVIEWER.test(type)) return `${PREFIX} ${type.replace(/^junkd:/, '')} is a reviewer, and reviewers are always fresh: spawn a new one.`
      if (a?.tokens !== undefined && a.tokens > o.implementer_ctx_k * 1000)
        return `${PREFIX} implementer context ${Math.round(a.tokens / 1000)}k exceeds cap ${o.implementer_ctx_k}k: spawn a fresh implementer, hand it \`git diff <base>...<branch>\` and why previous rounds failed.`
      return undefined
    }
  }
  if (ALLOW.has(e.tool)) return undefined
  if (!delegateToolsSet(o.delegate_tools).has(e.tool)) return deny(e.tool)
  if (e.tool === 'mcp__relay__WorkerStart') return workerStartRule(e, s)
  return undefined
}

// agent.spawn, as the engine resolved the Agent call: the backstop of the Agent rule above, on the main loop only.
// A fork, or a model that resolves to a Fable (given; `inherit`, which is the parent's; or none on a non-junkd
// type, whose own definition has none pinned), is refused; a Fable given explicitly passes with allow_fable_agents.
// A `context: fork` skill raises no agent.spawn (its loop starts without one), so it is not seen here.
export function orchSpawn(
  e: { fork: boolean; model?: string; subagentType: string; parentModel: string; parentAgentId?: string },
  o = O,
): string | undefined {
  if (e.parentAgentId || !guardActive(e.parentModel, o)) return undefined
  const given = e.model?.trim() ?? ''
  const inherits = given === '' || given.toLowerCase() === 'inherit'
  const model = given.toLowerCase() === 'inherit' ? e.parentModel : given || (e.subagentType.startsWith('junkd:') ? '' : e.parentModel)
  if (e.fork || (FABLE.test(model) && (inherits || !o.allow_fable_agents)))
    return `${PREFIX} this subagent would run on ${e.fork ? "the main loop's model (a fork)" : model}. Set model: opus|sonnet|haiku, or use a junkd: agent type without a model.`
  return undefined
}

// The tokens of an agent's context from its transcript: the last usage record's input + cache-write + cache-read
// (its last iteration when the request ran server tools: the top level then sums iterations). undefined: none found.
export function transcriptTokens(text: string): number | undefined {
  const lines = text.split('\n').filter(l => l.includes('"usage"'))
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const u = (JSON.parse(lines[i]!) as { message?: { usage?: Record<string, unknown> } }).message?.usage
      if (typeof u !== 'object' || u === null) continue
      const iterations = u.iterations
      const last = (Array.isArray(iterations) && iterations.length ? iterations[iterations.length - 1] : u) as Record<string, unknown>
      const n = (k: string) => (typeof last[k] === 'number' ? (last[k] as number) : 0)
      return n('input_tokens') + n('cache_creation_input_tokens') + n('cache_read_input_tokens')
    } catch {
      continue
    }
  }
  return undefined
}
