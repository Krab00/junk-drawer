// The stage picker of /junkd:orch, `$`-free: which stages a run shows, their defaults, when the module asks, and the
// args a confirmed pick runs with. orch.tsx opens the pane (orch-views.tsx draws it) and runs the command again with
// these args; commands/orch.md §0a is the rule every host follows (and the model's fallback when no pane opens).
import type { OrchModelField, OrchModelValues } from './orch-lib'

export type StageId = 'implement' | 'verify' | 'test-audit' | 'ui' | 'e2e' | 'test-plan' | 'security' | 'direction' | 'pr-monitor'
export type StageRow = { id: StageId; hint: string; on: boolean; def: boolean; locked: boolean; model: string }

// Pipeline order. `implement` and `verify` are always on (verify gates `done`).
const HINTS: Record<StageId, string> = {
  implement: 'the implementer',
  verify: "verify-coordinator's criteria check; gates done",
  'test-audit': "the coordinator's own test audit (the mutants pass)",
  ui: 'ui-reviewer on the UI criteria',
  e2e: 'E2E-layer tests in verification',
  'test-plan': 'test-planner on every task (default: critical tasks only)',
  security: 'security-auditor on the combined diff, end of run',
  direction: 'the end-of-run direction check',
  'pr-monitor': 'pr-wait on each draft PR',
}
export const STAGE_IDS = Object.keys(HINTS) as StageId[]
export const LOCKED: readonly StageId[] = ['implement', 'verify']

// Maps each picker stage that spawns its own model-configurable agent to its OrchValues field.
export const STAGE_MODEL_FIELD: Partial<Record<StageId, OrchModelField>> = {
  implement: 'model_implement',
  verify: 'model_verify',
  ui: 'model_ui',
  'test-plan': 'model_test_plan',
  security: 'model_security',
  direction: 'model_direction',
  'pr-monitor': 'model_pr_monitor',
}
export const PICKER_MODELS = ['default', 'opus', 'sonnet', 'haiku'] as const
export function nextStageModel(current: string): string {
  const idx = (PICKER_MODELS as readonly string[]).indexOf(current)
  return idx < 0 ? 'default' : PICKER_MODELS[(idx + 1) % PICKER_MODELS.length]!
}

// `panel`, `watchdog` and `dashboard` are the module's own subcommands, not runs.
export const isRun = (args: string): boolean => !/^(panel|watchdog|dashboard)(\s|$)/i.test(args.trim())
// The run already carries the pick (`--skip`, `--with`), `--models`, or nobody is there to ask (`--unattended`).
export const hasStageFlags = (args: string): boolean => /(^|\s)--(skip|with)(=|\s|$)/.test(args)
export const hasModelFlags = (args: string): boolean => /(^|\s)--models(=|\s|$)/.test(args)
export const isUnattended = (args: string): boolean => /(^|\s)--unattended(\s|$)/.test(args)
// `direction` belongs to an `all` or a `--single-pr` run only: `all` is the mode word (the first one), and a `free`
// run has no direction stage, so a word `all` in typed text or a free run's `--single-pr` gives no row.
const drains = (args: string): boolean => {
  const t = args.trim()
  return /^all(\s|$)/.test(t) || (!/^free(\s|$)/.test(t) && /(^|\s)--single-pr(=\S*)?(\s|$)/.test(t))
}

// Whether a config's `capabilities` block declares `security` (a key indented under `capabilities:`).
export function declaresSecurity(config: string): boolean {
  const block = /^capabilities:[^\n]*\n((?:[ \t]+[^\n]*\n?|\s*\n)*)/m.exec(config.replace(/\r\n?/g, '\n'))
  return block !== null && /^[ \t]+security[ \t]*:/m.test(block[1]!)
}

// The config's `backend` when the bin scripts refuse it (orch-state takes none, adhoc, manifest or linear-mcp), else
// undefined. Read as orch-state's _fm_get reads it: a frontmatter key, quotes and a trailing ` # comment` stripped.
export function unsupportedBackend(config: string): string | undefined {
  const lines = config.replace(/\r\n?/g, '\n').split('\n')
  if (!/^---[ \t]*$/.test(lines[0] ?? '')) return undefined
  for (const line of lines.slice(1)) {
    if (/^---[ \t]*$/.test(line)) return undefined
    const m = /^backend:(.*)$/.exec(line)
    if (!m) continue
    let v = m[1]!.trim()
    const q = v[0]
    if (q === '"' || q === "'") {
      const e = v.indexOf(q, 1)
      v = e > 0 ? v.slice(1, e) : v.slice(1)
    } else v = v.replace(/[ \t]+#.*$/, '')
    return ['', 'adhoc', 'manifest', 'linear-mcp'].includes(v) ? undefined : v
  }
  return undefined
}

// The rows a run shows, each with its default: ui and pr-monitor follow ui_review and monitor_pr; security shows only
// when the config declares it, direction only in an `all` or `--single-pr` run; each stage's model comes from O.
export function stageRows(args: string, o: { ui_review: boolean; monitor_pr: boolean } & Partial<OrchModelValues>, security: boolean): StageRow[] {
  const defaults: Partial<Record<StageId, boolean>> = { 'test-audit': true, ui: o.ui_review, e2e: true, 'test-plan': false, 'pr-monitor': o.monitor_pr }
  if (security) defaults.security = true
  if (drains(args)) defaults.direction = true
  return STAGE_IDS.flatMap(id => {
    const locked = LOCKED.includes(id)
    const def = locked || defaults[id]
    if (def === undefined) return []
    const field = STAGE_MODEL_FIELD[id]
    const model = (field ? o[field] : undefined) || 'default'
    return [{ id, hint: HINTS[id], on: def, def, locked, model }]
  })
}

// Serializes the confirmed per-stage model choices (`--models default` or `--models implement=sonnet,verify=opus`),
// so orch.md §0a knows the stage models were already settled by the picker.
export function modelArgs(rows: readonly StageRow[]): string {
  const overrides = rows.filter(r => STAGE_MODEL_FIELD[r.id] !== undefined && r.model && r.model !== 'default')
  if (!overrides.length) return '--models default'
  const spec = overrides.map(r => `${r.id}=${r.model}`).join(',')
  return /\s/.test(spec) ? `--models "${spec}"` : `--models ${spec}`
}

// The args a confirmed pick runs with: `--skip` the default-on stages turned off (`none` when there are none, so the
// run knows it was asked), `--with` the default-off ones turned on, and `--models` when not already given.
export function stageArgs(args: string, rows: readonly StageRow[]): string {
  const skip = rows.filter(r => r.def && !r.on).map(r => r.id)
  const add = rows.filter(r => !r.def && r.on).map(r => r.id)
  const models = hasModelFlags(args) ? '' : ` ${modelArgs(rows)}`
  return `${args.trim()} --skip ${skip.length ? skip.join(',') : 'none'}${add.length ? ` --with ${add.join(',')}` : ''}${models}`.trim()
}
