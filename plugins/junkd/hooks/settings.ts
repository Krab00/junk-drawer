// junkd's settings: a mirror of plugin.json's `userConfig` (a hooks module cannot import JSON; tests/smoke.sh holds
// every row to the manifest), and the spelling of a row's key. `$`-free.
//
// A row's key is `<group>_<field>` (the host takes only identifier keys in userConfig); its /config key is
// `junkd.<group>_<field>`; the register options carry it as `<group>_<field>`. Each group's `enabled` comes first.
import type { JunkdGroup, JunkdKey, JunkdSchemaEntry, JunkdValue } from '../types'

export const PLUGIN = 'junkd'
export const GROUPS: readonly JunkdGroup[] = ['core', 'handoff', 'orch', 'tldr', 'ctx', 'statusline', 'tools', 'egm']

export const SCHEMA: readonly JunkdSchemaEntry[] = [
  { key: 'core_output_style', group: 'core', field: 'output_style', type: 'string', title: 'Output style', default: 'ste', main: true, options: ['ste', 'off'] },
  { key: 'core_cache_check_sessions', group: 'core', field: 'cache_check_sessions', type: 'number', title: 'Cache check: sessions read', default: 10, main: true },
  { key: 'handoff_enabled', group: 'handoff', field: 'enabled', type: 'boolean', title: 'Auto handoff: enabled', default: true, main: true },
  { key: 'handoff_threshold', group: 'handoff', field: 'threshold', type: 'number', title: 'Auto handoff: context threshold (thousand tokens)', default: 300, main: true },
  { key: 'handoff_checkEvery', group: 'handoff', field: 'checkEvery', type: 'number', title: 'Auto handoff: check every N tool calls', default: 5, main: false },
  { key: 'handoff_autoOn', group: 'handoff', field: 'autoOn', type: 'boolean', title: 'Auto handoff: armed at session start', default: false, main: true },
  { key: 'handoff_resumeAfterLimit', group: 'handoff', field: 'resumeAfterLimit', type: 'boolean', title: 'Auto handoff: resume after the 5h rate limit', default: true, main: true },
  { key: 'handoff_staleDays', group: 'handoff', field: 'staleDays', type: 'number', title: 'Handoffs: mark stale after N days', default: 30, main: false },
  { key: 'handoff_segment', group: 'handoff', field: 'segment', type: 'boolean', title: 'Status line: show the 🪃 segment', default: true, main: true },
  { key: 'orch_enabled', group: 'orch', field: 'enabled', type: 'boolean', title: 'Orchestrator: enabled', default: true, main: true },
  { key: 'orch_guard', group: 'orch', field: 'guard', type: 'string', title: 'Main-loop guard', default: 'fable', main: true, options: ['fable', 'always', 'off'] },
  { key: 'orch_allow_fable_agents', group: 'orch', field: 'allow_fable_agents', type: 'boolean', title: 'Allow Fable subagents', default: false, main: true },
  { key: 'orch_implementer_ctx_k', group: 'orch', field: 'implementer_ctx_k', type: 'number', title: 'Implementer context cap (k tokens)', default: 400, main: true },
  { key: 'orch_ui_review', group: 'orch', field: 'ui_review', type: 'boolean', title: 'UI review', default: true, main: false },
  { key: 'orch_monitor_pr', group: 'orch', field: 'monitor_pr', type: 'boolean', title: 'Monitor PR', default: false, main: false },
  { key: 'orch_inject_rules', group: 'orch', field: 'inject_rules', type: 'boolean', title: 'Inject orchestrator rules', default: true, main: false },
  { key: 'orch_rounds', group: 'orch', field: 'rounds', type: 'number', title: 'Fix rounds', default: 3, main: false },
  { key: 'orch_claude_md', group: 'orch', field: 'claude_md', type: 'boolean', title: 'CLAUDE.md pointer block', default: false, main: true },
  { key: 'orch_dashboard_refresh', group: 'orch', field: 'dashboard_refresh', type: 'number', title: 'Dashboard: write every N seconds', default: 30, main: false },
  { key: 'orch_dashboard_window_h', group: 'orch', field: 'dashboard_window_h', type: 'number', title: 'Dashboard: timeline window (hours)', default: 24, main: false },
  { key: 'orch_watchdog', group: 'orch', field: 'watchdog', type: 'boolean', title: 'Agent watchdog', default: true, main: false },
  { key: 'orch_idle_stop', group: 'orch', field: 'idle_stop', type: 'boolean', title: 'Watchdog: stop idle leftovers', default: true, main: false },
  { key: 'orch_idle_stop_minutes', group: 'orch', field: 'idle_stop_minutes', type: 'number', title: 'Watchdog: idle minutes before a stop', default: 10, main: false },
  { key: 'orch_stall_minutes', group: 'orch', field: 'stall_minutes', type: 'number', title: 'Watchdog: stall after N minutes', default: 15, main: false },
  { key: 'orch_auto_merge', group: 'orch', field: 'auto_merge', type: 'boolean', title: 'Auto-merge', default: false, main: false },
  { key: 'orch_merge_method', group: 'orch', field: 'merge_method', type: 'string', title: 'Auto-merge: method', default: 'merge', main: false, options: ['squash', 'merge', 'rebase'] },
  { key: 'orch_auto_merge_allow_pm_review', group: 'orch', field: 'auto_merge_allow_pm_review', type: 'boolean', title: 'Auto-merge: allow PM-REVIEW rows', default: false, main: false },
  { key: 'orch_delegate_tools', group: 'orch', field: 'delegate_tools', type: 'string', title: 'Main-loop delegate tools', default: 'mcp__relay__WorkerStart,mcp__relay__WorkerSend,mcp__relay__WorkerStatus,mcp__relay__WorkerCancel,mcp__relay__WorkerDoctor', main: false },
  { key: 'orch_model_task_draft', group: 'orch', field: 'model_task_draft', type: 'string', title: 'Stage model: task-draft', default: 'default', main: false },
  { key: 'orch_model_implement', group: 'orch', field: 'model_implement', type: 'string', title: 'Stage model: implement', default: 'default', main: false },
  { key: 'orch_model_implement_critical', group: 'orch', field: 'model_implement_critical', type: 'string', title: 'Stage model: implement-critical', default: 'default', main: false },
  { key: 'orch_model_implement_fix', group: 'orch', field: 'model_implement_fix', type: 'string', title: 'Stage model: implement-fix', default: 'default', main: false },
  { key: 'orch_model_verify', group: 'orch', field: 'model_verify', type: 'string', title: 'Stage model: verify', default: 'default', main: false },
  { key: 'orch_model_ui', group: 'orch', field: 'model_ui', type: 'string', title: 'Stage model: ui', default: 'default', main: false },
  { key: 'orch_model_test_plan', group: 'orch', field: 'model_test_plan', type: 'string', title: 'Stage model: test-plan', default: 'default', main: false },
  { key: 'orch_model_security', group: 'orch', field: 'model_security', type: 'string', title: 'Stage model: security', default: 'default', main: false },
  { key: 'orch_model_direction', group: 'orch', field: 'model_direction', type: 'string', title: 'Stage model: direction', default: 'default', main: false },
  { key: 'orch_model_pr_monitor', group: 'orch', field: 'model_pr_monitor', type: 'string', title: 'Stage model: pr-monitor', default: 'default', main: false },
  { key: 'orch_model_ops', group: 'orch', field: 'model_ops', type: 'string', title: 'Stage model: ops', default: 'default', main: false },
  { key: 'orch_concurrency_budgets', group: 'orch', field: 'concurrency_budgets', type: 'string', title: 'Concurrency budgets', default: '', main: false },
  { key: 'tldr_enabled', group: 'tldr', field: 'enabled', type: 'boolean', title: 'TL;DR: enabled', default: true, main: true },
  { key: 'tldr_terse', group: 'tldr', field: 'terse', type: 'boolean', title: 'Terse mode', default: false, main: true },
  { key: 'tldr_sentences', group: 'tldr', field: 'sentences', type: 'number', title: 'Sentences in a summary', default: 3, main: true },
  { key: 'ctx_enabled', group: 'ctx', field: 'enabled', type: 'boolean', title: 'Context limit: enabled', default: false, main: true },
  { key: 'ctx_threshold', group: 'ctx', field: 'threshold', type: 'number', title: 'Context limit: threshold (tokens)', default: 300000, main: true },
  { key: 'ctx_action', group: 'ctx', field: 'action', type: 'string', title: 'Context limit: action past it', default: 'block', main: true, options: ['block', 'warn', 'cmd'] },
  { key: 'ctx_cmd', group: 'ctx', field: 'cmd', type: 'string', title: 'Context limit: command of action cmd', default: '', main: false },
  { key: 'statusline_enabled', group: 'statusline', field: 'enabled', type: 'boolean', title: 'Status line: wired into settings.json', default: true, main: true },
  { key: 'statusline_ctx', group: 'statusline', field: 'ctx', type: 'boolean', title: 'Segment: context free/used', default: true, main: false },
  { key: 'statusline_branch', group: 'statusline', field: 'branch', type: 'boolean', title: 'Segment: git branch', default: true, main: false },
  { key: 'statusline_worktree', group: 'statusline', field: 'worktree', type: 'boolean', title: 'Segment: linked worktree', default: true, main: false },
  { key: 'statusline_model', group: 'statusline', field: 'model', type: 'boolean', title: 'Segment: model', default: true, main: false },
  { key: 'statusline_effort', group: 'statusline', field: 'effort', type: 'boolean', title: 'Segment: effort', default: true, main: false },
  { key: 'statusline_limits', group: 'statusline', field: 'limits', type: 'boolean', title: 'Segment: 5h/week rate limits', default: true, main: false },
  { key: 'tools_enabled', group: 'tools', field: 'enabled', type: 'boolean', title: 'Tools pane: enabled', default: true, main: true },
  { key: 'tools_refresh', group: 'tools', field: 'refresh', type: 'number', title: 'Tools pane: refresh every N seconds', default: 60, main: false },
  { key: 'tools_agents_only', group: 'tools', field: 'agents_only', type: 'boolean', title: 'Tools pane: only worktrees with an agent', default: false, main: false },
  { key: 'egm_enabled', group: 'egm', field: 'enabled', type: 'boolean', title: 'EGM task drafting', default: false, main: true },
  { key: 'egm_models', group: 'egm', field: 'models', type: 'boolean', title: 'EGM model comprehension loop', default: false, main: true },
  { key: 'egm_answers', group: 'egm', field: 'answers', type: 'string', title: 'Questions', default: 'manual', main: true, options: ['manual', 'auto'] },
]

export const isKey = (key: unknown): key is JunkdKey => SCHEMA.some(f => f.key === key)
export const entryOf = (key: JunkdKey): JunkdSchemaEntry => SCHEMA.find(f => f.key === key)!
// A group's rows, in manifest order (`enabled` first).
export const rowsOf = (group: JunkdGroup): JunkdSchemaEntry[] => SCHEMA.filter(f => f.group === group)
// `handoff`, `threshold` -> `handoff_threshold`.
export const keyOf = (group: JunkdGroup, field: string): JunkdKey => `${group}_${field}` as JunkdKey
// The /config row of a key: `junkd.handoff_threshold`.
export const configKey = (key: JunkdKey): string => `${PLUGIN}.${key}`
// The filter a feature's config.set hook takes: every /config row of its group, `junkd.<group>_...`.
export const configKeys = (group: JunkdGroup): RegExp => new RegExp(`^${PLUGIN}\\.${group}_`)
// A /config key (`junkd.handoff_threshold`) to its group's field (`threshold`); undefined when it is no row of that group.
export function fieldOf(group: JunkdGroup, key: string): string | undefined {
  const prefix = `${PLUGIN}.${group}_`
  if (!key.startsWith(prefix)) return undefined
  const field = key.slice(prefix.length)
  return SCHEMA.some(f => f.group === group && f.field === field) ? field : undefined
}
// The register options (keyed by row) of one group, by field: `{ handoff_threshold: 70 }` -> `{ threshold: 70 }`.
export function groupOptions(options: Record<string, unknown>, group: JunkdGroup): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const f of rowsOf(group)) if (f.key in options) out[f.field] = options[f.key]
  return out
}
export type { JunkdGroup, JunkdKey, JunkdSchemaEntry, JunkdValue }
