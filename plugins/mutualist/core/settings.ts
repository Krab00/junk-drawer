import { DEFAULT_RETENTION_DAYS } from './contract'
import type { ReasoningOffMode, RunnerKind, Settings } from './contract'

export function settingsFromOptions(options: Record<string, unknown>): Settings {
  const str = (v: unknown) => (v ? String(v) : '')
  const numOpt = (v: unknown): number | undefined => {
    if (typeof v === 'number' && Number.isFinite(v)) return v
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v)
      if (Number.isFinite(n)) return n
    }
    return undefined
  }
  const boolOpt = (v: unknown): boolean | undefined => {
    if (typeof v === 'boolean') return v
    if (typeof v === 'string') {
      if (v === 'true') return true
      if (v === 'false') return false
    }
    return undefined
  }
  const parseBoolSetting = (val: unknown): boolean | undefined => {
    if (val === undefined) return undefined
    const parsed = boolOpt(val)
    return parsed !== undefined ? parsed : (val as boolean)
  }

  const runnerOpt = str(options.runner)
  const ctxTok = numOpt(options.context_tokens)
  const pctOpt = numOpt(options.compact_at_pct)
  const retOpt = numOpt(options.retention_days)
  const retentionDays = retOpt !== undefined && retOpt >= 0 ? retOpt : DEFAULT_RETENTION_DAYS
  const sendKwargsOpt = parseBoolSetting(options.send_chat_template_kwargs)
  const allowUnsandboxedOpt = parseBoolSetting(options.allow_unsandboxed_runners)
  const stripThinkOpt = parseBoolSetting(options.strip_think_tags)
  const prefilledThinkOpt = parseBoolSetting(options.prefilled_think_tag)
  const offModeRaw = options.reasoning_off_mode
  const reasoningOffMode = typeof offModeRaw === 'string'
    ? (offModeRaw === '' ? undefined : offModeRaw as ReasoningOffMode)
    : (offModeRaw !== undefined ? (offModeRaw as ReasoningOffMode) : undefined)
  const snapIgnoreRaw = options.snapshot_ignore
  const snapshotIgnoreOpt = typeof snapIgnoreRaw === 'string'
    ? (snapIgnoreRaw.trim() === '' ? undefined : snapIgnoreRaw)
    : (snapIgnoreRaw !== undefined ? (snapIgnoreRaw as string | string[]) : undefined)
  const denyCommandsRaw = options.deny_commands
  const denyCommandsOpt = typeof denyCommandsRaw === 'string'
    ? (denyCommandsRaw.trim() === '' ? undefined : denyCommandsRaw)
    : (denyCommandsRaw !== undefined ? (denyCommandsRaw as string | string[]) : undefined)
  const contextTokensOpt = options.context_tokens !== undefined && options.context_tokens !== ''
    ? (ctxTok === 0 ? undefined : (ctxTok !== undefined ? ctxTok : (options.context_tokens as number)))
    : undefined
  const compactAtPctOpt = options.compact_at_pct !== undefined && options.compact_at_pct !== ''
    ? (pctOpt !== undefined ? pctOpt : (options.compact_at_pct as number))
    : undefined

  return {
    baseUrl: str(options.base_url),
    apiKey: str(options.api_key).trim(),
    model: str(options.model),
    endpointsFile: str(options.endpoints_file),
    retentionDays,
    ...(runnerOpt ? { runner: runnerOpt as RunnerKind } : {}),
    ...(contextTokensOpt !== undefined ? { contextTokens: contextTokensOpt } : {}),
    ...(compactAtPctOpt !== undefined ? { compactAtPct: compactAtPctOpt } : {}),
    ...(sendKwargsOpt !== undefined ? { sendChatTemplateKwargs: sendKwargsOpt } : {}),
    ...(reasoningOffMode !== undefined ? { reasoningOffMode } : {}),
    ...(allowUnsandboxedOpt !== undefined ? { allowUnsandboxedRunners: allowUnsandboxedOpt } : {}),
    ...(stripThinkOpt !== undefined ? { stripThinkTags: stripThinkOpt } : {}),
    ...(prefilledThinkOpt !== undefined ? { prefilledThinkTag: prefilledThinkOpt } : {}),
    ...(snapshotIgnoreOpt !== undefined ? { snapshotIgnore: snapshotIgnoreOpt } : {}),
    ...(denyCommandsOpt !== undefined ? { denyCommands: denyCommandsOpt } : {}),
    ...(typeof options.standing_prompt === 'string' && options.standing_prompt.trim() !== '' ? { standingPrompt: options.standing_prompt } : {}),
  }
}
