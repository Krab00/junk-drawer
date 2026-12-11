import {
  AGENT_MODES,
  DEFAULT_COMPACT_AT_PCT,
  DEFAULT_CONTEXT_TOKENS,
  ID_PATTERN,
  MAX_INLINE_RETRY_AFTER_S,
  MAX_REQUESTS,
  MAX_STEPS_CAP,
  MAX_TOOL_OUTPUT_CHARS,
  REASONING_LEVELS,
  SHELL_DEFAULT_TIMEOUT_S,
} from './contract'
import type {
  AgentInput,
  AgentMode,
  ChatRequest,
  CompactionMeta,
  Deps,
  Endpoint,
  EndpointInfo,
  ErrorKind,
  FileChange,
  History,
  Message,
  ReasoningLevel,
  RunnerKind,
  Settings,
  SystemMessage,
  Timing,
  ToolOutcome,
  TurnMeta,
  TurnResult,
  Usage,
  VerifyResult,
} from './contract'
import {
  effectiveRunner,
  endpointHost,
  getDiscoveredContextTokens,
  keysFingerprint,
  loadEndpoints,
  parseSnapshotIgnore,
  redact,
  redactMessage,
} from './endpoints'
import type { PluginContext } from './endpoints'
import {
  applyStep1ContextReduction,
  loadHistory,
  loadTranscript,
  normalizeFilesRead,
  partitionForHandoff,
  redactHistoryMessages,
  saveHistory,
  saveTranscript,
  serializeFilesRead,
  spilledOutputPath,
  stripCompletedReasoning,
  trimToFit,
  truncateToolOutput,
  utf8Bytes,
} from './history'
import { requestCompletion } from './http'
import type { CompletionResult } from './http'
import { runCliRunner } from './runners'
import {
  ALL_HOST_TOOLS,
  commandMayAccessOutsideWriteRoot,
  isRefusedStatSentinel,
  recordSnapshotDiff,
  requiredHostTools,
  resolvePath,
  runToolDetailed,
  snapshotWriteRoot,
  toolSchemas,
} from './tools'
import type { FileChangeMeta, FileReadState, ToolRunContext } from './tools'

export const SYSTEM_PROMPT = [
  'You are a coding agent working for a calling agent, which gives you a task and reads your final reply.',
  'Tools: read_file, write_file, edit_file and shell work in your working directory; ask_caller sends one question to the calling agent.',
  'Read a file before editing or overwriting it; never rewrite an unread file, ask the caller instead.',
  'Do the task with the tools, then reply with a short final answer and no tool call.',
  'Use ask_caller only when you cannot proceed without an answer.',
].join(' ')

const HANDOFF_COMPACT_SYSTEM = [
  'Summarize the earlier conversation into a concrete Markdown handoff document so work can continue seamlessly with zero prior context.',
  'Use this exact structure:',
  '# Handoff',
  '## Objective',
  '## Current state',
  '## Completed work',
  '## Files changed',
  '## Decisions & gotchas',
  '## Next actions',
  'Preserve exact file paths, symbol names, command results, errors, and unresolved questions. Never invent facts.',
].join('\n')

function systemPrompt(
  deps: Deps,
  mode: AgentMode,
  cwd: string,
  writeRoot: string,
  hostToolsOverride?: readonly string[],
): string {
  const usesHost = Boolean(deps.execHostTool || deps.callHostTool)
  const activeTools = hostToolsOverride ?? deps.hostTools
  const hasGrep = usesHost && (activeTools === undefined || activeTools.includes('Grep'))
  const envParts = [`cwd=${cwd}`]
  if (mode === 'write') envParts.push(`write_root=${writeRoot}`)
  if (deps.envContext?.os) envParts.push(`os=${deps.envContext.os}`)
  if (deps.envContext?.date) envParts.push(`date=${deps.envContext.date}`)
  if (deps.envContext?.git) envParts.push(`git=${deps.envContext.git}`)
  const envLine = 'Env: ' + envParts.join(', ') + '.'

  const formatRule = "The caller's requested output format and language ALWAYS take precedence over any default format."
  const largeFileRule = hasGrep
    ? 'Use Grep to search large files; never claim you read an entire file after a truncated/partial Read.'
    : 'Use Read with offset/limit on large files; never claim you read an entire file after a truncated/partial Read.'
  const sharedRules = [
    'Read a file before editing; Read in full before overwriting; never rewrite an unread file.',
    largeFileRule,
    ...(mode === 'read_only'
      ? ['Direct text answers are always allowed in read_only mode. Use ask_caller ONLY when required input data is genuinely missing; never ask for confirmation before answering.']
      : []),
    'Use ask_caller only when blocked.',
    formatRule,
  ]

  if (!usesHost) {
    const modeLine = mode === 'read_only'
      ? 'Tools: read_file, ask_caller (read_only).'
      : `Tools: read_file, write_file, edit_file, shell, ask_caller. Write root: ${writeRoot}. Always invoke file tools rather than self-refusing paths; the host enforces write_root.`
    const lines = [
      'Coding agent for a calling agent.',
      modeLine,
      envLine,
      sharedRules.join(' '),
    ]
    if (mode === 'write') {
      lines.push('Final report format (skip if caller requested another format/language or no tools used): end with Done, Files changed, Commands & exit codes, Not verified.')
    }
    return lines.join('\n')
  }

  const names = toolSchemas(deps, mode, hostToolsOverride).map(t => t.function.name).join(', ')
  const modeLine = mode === 'read_only'
    ? `Tools: ${names} (read_only; do not modify files or run commands).`
    : `Tools: ${names}. Write root: ${writeRoot} (Edit/Write confined here). Always invoke file tools rather than self-refusing paths; the host enforces write_root.`
  const lines = [
    'Coding agent for a calling agent.',
    modeLine,
    envLine,
    sharedRules.join(' '),
  ]
  if (mode === 'write') {
    lines.push('Final report format (skip if caller requested another format/language or no tools used): end with Done, Files changed, Commands & exit codes, Not verified.')
  }
  return lines.join('\n')
}

// Ids with a tool call in progress: a second call on one of them is refused.
const busy = new Set<string>()

const done = (r: TurnResult): ToolOutcome => ({ result: JSON.stringify(r) })

const CONTEXT_OVERFLOW_RE = /context.?length|maximum context|too many tokens|exceed_context|n_ctx|prompt is too long/i

function makeDeny(
  kind: ErrorKind,
  retryable: boolean,
  message: string,
  extra?: { endpoint?: string; mutualist_id?: string; files_changed?: FileChange[]; files_changed_complete?: boolean },
): ToolOutcome {
  return {
    deny: JSON.stringify({
      kind,
      retryable,
      ...(extra?.endpoint ? { endpoint: extra.endpoint } : {}),
      ...(extra?.mutualist_id ? { mutualist_id: extra.mutualist_id } : {}),
      ...(extra?.files_changed && extra.files_changed.length > 0
        ? { files_changed: extra.files_changed, files_changed_scope: 'write_root' as const }
        : {}),
      ...(extra?.files_changed_complete === false ? { files_changed_complete: false } : {}),
      message,
    }),
  }
}

function classifyHttpError(r: Extract<CompletionResult, { error: string }>): { kind: ErrorKind; retryable: boolean } {
  if (r.httpStatus === 401 || r.httpStatus === 403) return { kind: 'auth', retryable: false }
  if (r.httpStatus === 429 || r.httpStatus === 503 || r.httpStatus === 529) return { kind: 'rate_limit', retryable: true }
  if (r.httpStatus === 504) return { kind: 'timeout', retryable: false }
  if (r.httpStatus === 400 && CONTEXT_OVERFLOW_RE.test(r.error)) return { kind: 'context_too_large', retryable: false }
  if (r.httpStatus !== undefined) return { kind: 'http', retryable: r.httpStatus >= 500 }
  if (r.midStream || /network|socket|connect|reset|ECONN|ETIMEDOUT|stream/i.test(r.error)) return { kind: 'network', retryable: true }
  return { kind: 'http', retryable: false }
}

interface RunState {
  saved: boolean
  filesChanged: Map<string, FileChange['change']>
  filesChangedMeta: Map<string, FileChangeMeta>
  filesChangedComplete: boolean
  snapshotTaken: boolean
  warnings: string[]
}

function buildFilesChanged(state: Pick<RunState, 'filesChanged' | 'filesChangedMeta'>): FileChange[] {
  return [...state.filesChanged.entries()].map(([path, change]) => {
    const m = state.filesChangedMeta.get(path)
    return {
      path,
      change,
      ...(m?.source ? { source: m.source } : {}),
      ...(m?.unread_overwrite ? { unread_overwrite: true } : {}),
    }
  })
}

// One tool call: checks the input, loads or creates the history, runs the runner/tool loop, saves the history.
// A new conversation tries the endpoints in order on its first request; a later turn stays on its recorded endpoint.
export async function runAgent(
  input: AgentInput,
  settings: Settings,
  deps: Deps,
  pluginContext?: PluginContext,
): Promise<ToolOutcome> {
  const i = (input ?? {}) as unknown as Record<string, unknown>
  const validInputId = typeof i.mutualist_id === 'string' && ID_PATTERN.test(i.mutualist_id)
    ? i.mutualist_id
    : undefined
  const idExtra = validInputId ? { mutualist_id: validInputId } : undefined

  if (i.prompt !== undefined && typeof i.prompt !== 'string') {
    return makeDeny('validation', false, 'prompt must be a string', idExtra)
  }
  if (i.continue !== undefined && typeof i.continue !== 'boolean') {
    return makeDeny('validation', false, 'continue must be a boolean', idExtra)
  }
  for (const k of ['mutualist_id', 'model', 'cwd']) {
    if (i[k] !== undefined && typeof i[k] !== 'string') {
      return makeDeny('validation', false, k + ' must be a string', idExtra)
    }
  }
  if (i.mutualist_id === undefined) {
    if (i.continue === true) return makeDeny('validation', false, 'continue requires mutualist_id')
    if (typeof i.prompt !== 'string' || i.prompt === '') {
      return makeDeny('validation', false, 'prompt must be a non-empty string')
    }
  } else if (i.prompt === undefined && i.continue !== true) {
    return makeDeny('validation', false, 'prompt must be a non-empty string unless continue is true', idExtra)
  }
  if (i.write_root !== undefined && (typeof i.write_root !== 'string' || i.write_root === '')) {
    return makeDeny('validation', false, 'write_root must be a non-empty string', idExtra)
  }
  if (i.mode !== undefined && (typeof i.mode !== 'string' || !(AGENT_MODES as readonly string[]).includes(i.mode))) {
    return makeDeny('validation', false, 'mode must be read_only or write', idExtra)
  }
  if (i.reasoning !== undefined && (typeof i.reasoning !== 'string' || !(REASONING_LEVELS as readonly string[]).includes(i.reasoning))) {
    return makeDeny('validation', false, 'reasoning must be off, low, medium, or high', idExtra)
  }
  if (
    i.max_output_tokens !== undefined &&
    (typeof i.max_output_tokens !== 'number' || !Number.isInteger(i.max_output_tokens) || i.max_output_tokens < 1)
  ) {
    return makeDeny('validation', false, 'max_output_tokens must be a positive integer', idExtra)
  }
  if (
    i.max_steps !== undefined &&
    (typeof i.max_steps !== 'number' || !Number.isInteger(i.max_steps) || i.max_steps < 1 || i.max_steps > MAX_STEPS_CAP)
  ) {
    return makeDeny('validation', false, `max_steps must be an integer between 1 and ${MAX_STEPS_CAP}`, idExtra)
  }
  if (
    i.timeout_s !== undefined &&
    (typeof i.timeout_s !== 'number' || !Number.isFinite(i.timeout_s) || i.timeout_s < 1 || i.timeout_s > 600)
  ) {
    return makeDeny('validation', false, 'timeout_s must be a number between 1 and 600', idExtra)
  }
  if (i.verify !== undefined && (typeof i.verify !== 'string' || i.verify.trim() === '')) {
    return makeDeny('validation', false, 'verify must be a non-empty string command', idExtra)
  }

  // Before anything reads a file (the endpoints file, the history).
  if (input.mutualist_id !== undefined && !ID_PATTERN.test(input.mutualist_id)) {
    return makeDeny('validation', false, 'invalid mutualist_id')
  }
  const id = input.mutualist_id ?? deps.newId()
  if (busy.has(id)) {
    return makeDeny('busy', true, 'mutualist_id ' + id + ' is busy with another call', { mutualist_id: id })
  }
  busy.add(id)
  // Every api_key of every endpoint, removed from whatever the call returns.
  const keys = [settings.apiKey.trim()] // a key is trimmed where it is loaded (loadEndpoints)
  const state: RunState = {
    saved: false,
    filesChanged: new Map(),
    filesChangedMeta: new Map(),
    filesChangedComplete: true,
    snapshotTaken: false,
    warnings: [],
  }
  const formatSuffix = () => {
    const parts: string[] = []
    if (state.filesChanged.size > 0) {
      parts.push('files_changed: ' + JSON.stringify(buildFilesChanged(state)))
    }
    if (state.saved || validInputId !== undefined) parts.push('mutualist_id ' + id)
    return parts.length ? ' (' + parts.join('; ') + ')' : ''
  }
  try {
    const listed = await loadEndpoints(settings, deps, pluginContext)
    if ('endpoints' in listed) keys.push(...listed.endpoints.map(e => e.apiKey))
    const out = 'deny' in listed
      ? makeDeny('config', false, listed.deny, idExtra)
      : await turn(input, id, validInputId !== undefined, listed.endpoints, keys, settings, deps, state, listed.snapshotIgnore)
    return 'deny' in out ? { deny: redact(out.deny, keys) } : { result: redact(out.result, keys) }
  } catch (err) {
    const fc = buildFilesChanged(state)
    return {
      deny: redact(
        JSON.stringify({
          kind: 'internal' satisfies ErrorKind,
          retryable: false,
          ...(state.saved || validInputId !== undefined ? { mutualist_id: id } : {}),
          ...(fc.length > 0 ? { files_changed: fc, files_changed_scope: 'write_root' as const } : {}),
          ...(!state.filesChangedComplete ? { files_changed_complete: false } : {}),
          message: 'mutualist failed: ' + String(err) + formatSuffix(),
        }),
        keys,
      ),
    }
  } finally {
    busy.delete(id)
  }
}

const normDir = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') : p)
const shellQuote = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'"

async function runVerifyCommand(
  command: string,
  cwd: string,
  mode: AgentMode,
  id: string,
  deps: Deps,
  keys: string[],
  toolCtx: ToolRunContext,
): Promise<VerifyResult> {
  if (mode === 'read_only') {
    return { command, exit_code: null, denied: true, output: 'refused: verify shell command is not allowed in read_only mode' }
  }
  const snapRoot = toolCtx.writeRoot ?? cwd
  if (deps.execHostTool || deps.callHostTool) {
    const needsNewline = command.includes('\n') || command.includes('#')
    const end = needsNewline ? '\n)' : ')'
    const inner = normDir(cwd) === normDir(deps.sessionCwd)
      ? '( ' + command + end
      : '(cd ' + shellQuote(normDir(cwd)) + ' && ' + command + end
    const wrapped = `_mf=$(mktemp 2>/dev/null); if [ -n "$_mf" ]; then ${inner} >"$_mf" 2>&1; _rc=$?; tail -c 6000 "$_mf" 2>/dev/null; rm -f "$_mf"; printf '\\n__MUTUALIST_RC__=%d\\n' "$_rc"; else ${inner}; printf '\\n__MUTUALIST_RC__=%d\\n' $?; fi`
    const pre = await snapshotWriteRoot(snapRoot, deps, undefined, toolCtx.snapshotIgnore)
    const r = deps.execHostTool
      ? await deps.execHostTool('Bash', { command: wrapped }, { checkCommand: command, conversationId: id, cwd })
      : await (async () => {
          const text = await deps.callHostTool!('Bash', { command: wrapped })
          const denied = /^error:\s*tool Bash (?:denied|requires permission)/i.test(text)
          return { text, ok: !text.startsWith('Error:') && !text.startsWith('error:'), ...(denied ? { denied: true } : {}) }
        })()
    if (r.denied) {
      return { command, exit_code: null, denied: true, output: truncateToolOutput(redact(r.text, keys), 8000) }
    }
    const post = await snapshotWriteRoot(snapRoot, deps, undefined, toolCtx.snapshotIgnore)
    recordSnapshotDiff(pre, post, toolCtx)
    if (commandMayAccessOutsideWriteRoot(command, cwd, snapRoot)) {
      toolCtx.filesChangedComplete = false
    }

    const cleanRaw = redact(r.text, keys)
    const m = /\r?\n?__MUTUALIST_RC__=(-?\d+)\s*$/.exec(cleanRaw)
    if (!m) {
      return {
        command,
        exit_code: null,
        error: 'verify exit code marker missing (output truncated or shell aborted)',
        output: truncateToolOutput(cleanRaw, 8000),
      }
    }
    const parsedRc = Number(m[1])
    const exitCode = Number.isFinite(parsedRc) ? parsedRc : null
    const stripped = cleanRaw.slice(0, m.index)
    return {
      command,
      exit_code: exitCode,
      ...(exitCode === null ? { error: 'verify exit code marker invalid' } : {}),
      output: truncateToolOutput(stripped, 8000),
    }
  }
  const pre = await snapshotWriteRoot(snapRoot, deps, undefined, toolCtx.snapshotIgnore)
  try {
    const r = await deps.exec(command, { cwd, timeoutMs: SHELL_DEFAULT_TIMEOUT_S * 1000 })
    const post = await snapshotWriteRoot(snapRoot, deps, undefined, toolCtx.snapshotIgnore)
    recordSnapshotDiff(pre, post, toolCtx)
    if (commandMayAccessOutsideWriteRoot(command, cwd, snapRoot)) {
      toolCtx.filesChangedComplete = false
    }
    const raw = `exit code: ${r.exitCode}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`
    const combined = r.stderr ? raw : (r.stdout || raw)
    return { command, exit_code: r.exitCode, output: truncateToolOutput(redact(combined, keys), 8000) }
  } catch (err) {
    const post = await snapshotWriteRoot(snapRoot, deps, undefined, toolCtx.snapshotIgnore)
    recordSnapshotDiff(pre, post, toolCtx)
    if (commandMayAccessOutsideWriteRoot(command, cwd, snapRoot)) {
      toolCtx.filesChangedComplete = false
    }
    const errText = redact(String(err), keys)
    return { command, exit_code: null, error: errText, output: 'error: ' + errText }
  }
}

function formatVerifyTranscriptMessage(v: VerifyResult, keys: string[]): SystemMessage {
  return redactMessage({
    role: 'system',
    content: '[verify] ' + JSON.stringify({
      command: v.command,
      exit_code: v.exit_code,
      ...(v.denied !== undefined ? { denied: v.denied } : {}),
      ...(v.error !== undefined ? { error: v.error } : {}),
      output: v.output,
    }),
  }, keys)
}

async function turn(
  input: AgentInput,
  id: string,
  hasValidInputId: boolean,
  endpoints: Endpoint[],
  keys: string[],
  settings: Settings,
  deps: Deps,
  state: RunState,
  fileSnapshotIgnore?: string[],
): Promise<ToolOutcome> {
  const now = deps.now ?? Date.now
  const callStartMs = now()
  const keyFp = keysFingerprint(keys)
  const maxSteps = input.max_steps ?? MAX_REQUESTS
  const promptText = input.prompt ?? ''
  const idExtra = hasValidInputId ? { mutualist_id: id } : undefined

  let history: History
  let transcriptMessages: Message[]
  let effectiveMode: AgentMode
  let effectiveReasoning: ReasoningLevel | undefined
  let modeChanged: string | undefined
  let writeRoot: string
  let endpoint: Endpoint | undefined

  if (input.mutualist_id !== undefined) {
    const r = await loadHistory(deps, id)
    if ('deny' in r) return makeDeny('unknown_id', false, r.deny, idExtra)
    history = r.history
    state.saved = true
    deps.onConversationUpdate?.({ id, saved: true, filesChanged: [], filesChangedComplete: state.filesChangedComplete })
    transcriptMessages = await loadTranscript(deps, id, history.messages)

    if (history.redacted_fp !== keyFp) {
      redactHistoryMessages(history, keys)
      transcriptMessages = transcriptMessages.map(m => redactMessage(m, keys))
    }
    history.redacted_fp = keyFp
    history.messages = stripCompletedReasoning(history.messages, false)

    const prevMode: AgentMode = history.mode ?? 'write'
    effectiveMode = input.mode ?? prevMode
    if (prevMode !== effectiveMode) modeChanged = `${prevMode}->${effectiveMode}`
    history.mode = effectiveMode

    effectiveReasoning = input.reasoning ?? history.reasoning
    if (effectiveReasoning !== undefined) history.reasoning = effectiveReasoning

    endpoint = endpoints.find(e => e.name === history.endpoint)
    if (!endpoint) {
      return makeDeny('config', false, 'endpoint ' + history.endpoint + ' of mutualist_id ' + id + ' is no longer configured', {
        endpoint: history.endpoint,
        mutualist_id: id,
      })
    }
    const epRunner = effectiveRunner(endpoint)
    if (history.runner && history.runner !== epRunner) {
      return makeDeny(
        'config',
        false,
        'endpoint ' + endpoint.name + ' changed runner from ' + history.runner + ' to ' + epRunner + ' (mutualist_id ' + id + ')',
        { endpoint: endpoint.name, mutualist_id: id },
      )
    }
    if (input.model !== undefined) history.model = input.model
    if (input.cwd !== undefined) history.cwd = resolvePath(deps.sessionCwd, input.cwd)
    history.cwd ??= deps.sessionCwd
    if (input.write_root !== undefined) history.write_root = resolvePath(history.cwd, input.write_root)
    writeRoot = history.write_root ?? history.cwd
    history.write_root = writeRoot

    if (input.continue === true && history.last_status === 'done' && !history.pending_tool_call_id) {
      return makeDeny(
        'validation',
        false,
        'cannot use continue: true on a completed (done) conversation; provide a non-empty prompt for a follow-up turn',
        { mutualist_id: id },
      )
    }

    const wasLengthCutoff = history.last_status === 'incomplete' && history.last_incomplete_reason === 'length'
    if (history.pending_tool_call_id) {
      if (promptText === '') {
        return makeDeny('validation', false, 'prompt must be a non-empty answer to the pending ask_caller question', { mutualist_id: id })
      }
      const toolAnswer = redactMessage({ role: 'tool', tool_call_id: history.pending_tool_call_id, content: promptText }, keys)
      history.messages.push(toolAnswer)
      transcriptMessages.push(toolAnswer)
      delete history.pending_tool_call_id
    } else if (input.continue === true) {
      if (wasLengthCutoff) {
        const contMsg = redactMessage({
          role: 'user',
          content: 'Continue directly from the exact cutoff point of your previous response without repeating or restarting from the beginning.',
        }, keys)
        history.messages.push(contMsg)
        transcriptMessages.push(contMsg)
        delete history.last_incomplete_reason
      }
    } else if (promptText === '') {
      const canContinueIncomplete = history.last_status === 'incomplete' || history.messages.at(-1)?.role !== 'assistant'
      if (!canContinueIncomplete) {
        return makeDeny('validation', false, 'prompt must be a non-empty string unless continuing an incomplete conversation (set continue: true)', { mutualist_id: id })
      }
      if (wasLengthCutoff) {
        const contMsg = redactMessage({
          role: 'user',
          content: 'Continue directly from the exact cutoff point of your previous response without repeating or restarting from the beginning.',
        }, keys)
        history.messages.push(contMsg)
        transcriptMessages.push(contMsg)
        delete history.last_incomplete_reason
      }
    } else {
      const text = wasLengthCutoff
        ? promptText + '\n\n(Continue directly from the exact cutoff point without repeating or restarting from the beginning.)'
        : promptText
      const userMsg = redactMessage({ role: 'user', content: text }, keys)
      history.messages.push(userMsg)
      transcriptMessages.push(userMsg)
      if (wasLengthCutoff) delete history.last_incomplete_reason
    }
  } else {
    effectiveMode = input.mode ?? 'write'
    effectiveReasoning = input.reasoning
    const effectiveCwd = input.cwd !== undefined ? resolvePath(deps.sessionCwd, input.cwd) : deps.sessionCwd
    writeRoot = input.write_root !== undefined ? resolvePath(effectiveCwd, input.write_root) : effectiveCwd
    const sysMsg = redactMessage({ role: 'system', content: systemPrompt(deps, effectiveMode, effectiveCwd, writeRoot) }, keys)
    const userMsg = redactMessage({ role: 'user', content: promptText }, keys)
    history = {
      endpoint: '',
      model: input.model ?? '',
      cwd: effectiveCwd,
      write_root: writeRoot,
      mode: effectiveMode,
      ...(effectiveReasoning !== undefined ? { reasoning: effectiveReasoning } : {}),
      files_read: [],
      files_created: [],
      messages: [sysMsg, userMsg],
      redacted_fp: keyFp,
    }
    transcriptMessages = [sysMsg, userMsg]
  }

  // P3 + R5-13: Validate cwd exists and is a directory before first LLM / CLI runner request
  if (deps.statFile) {
    try {
      const st = await deps.statFile(history.cwd, { resolve: true })
      if (isRefusedStatSentinel(st)) {
        if (deps.listDir) {
          try {
            await deps.listDir(history.cwd)
            state.warnings.push(`cwd stat was refused by host permission rules (${history.cwd}); verified via directory listing`)
          } catch {
            return makeDeny('validation', false, `cwd stat was refused by host permission rules: ${history.cwd}`, idExtra)
          }
        } else {
          return makeDeny('validation', false, `cwd stat was refused by host permission rules: ${history.cwd}`, idExtra)
        }
      } else if (st.kind !== 'dir') {
        return makeDeny('validation', false, `cwd is not a directory: ${history.cwd}`, idExtra)
      }
    } catch {
      return makeDeny('validation', false, `cwd does not exist or is not accessible: ${history.cwd}`, idExtra)
    }
  }

  const filesReadMap: Map<string, FileReadState> = normalizeFilesRead(history.files_read)
  const filesCreatedSet = new Set<string>(history.files_created ?? [])
  const createdMtimes = new Map<string, number>()
  const filesChangedList = (): FileChange[] => buildFilesChanged(state)

  let steps = 0
  const stats = { requests: 0, generationMs: 0 }
  const budget = { remainingMs: MAX_INLINE_RETRY_AFTER_S * 1000 }
  const usage: Usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
  let firstTokenMs: number | undefined
  let servedBy: string | undefined
  let compacted = false
  let compactionError: string | undefined
  const compactionInfo: CompactionMeta = {}
  let dirty = false

  const addUsage = (u: Usage | undefined) => {
    if (!u) return
    usage.prompt_tokens += u.prompt_tokens
    usage.completion_tokens += u.completion_tokens
    usage.total_tokens += u.total_tokens
    if (u.cached_tokens !== undefined) usage.cached_tokens = (usage.cached_tokens ?? 0) + u.cached_tokens
    if (u.reasoning_tokens !== undefined) usage.reasoning_tokens = (usage.reasoning_tokens ?? 0) + u.reasoning_tokens
  }

  const buildEndpointInfo = (epName: string, model: string, epObj?: Endpoint): EndpointInfo => {
    const baseHost = epObj ? endpointHost(epObj.baseUrl) : undefined
    return {
      name: epName,
      ...(baseHost ? { base_url_host: baseHost } : {}),
      model,
      ...(servedBy !== undefined ? { served_by: servedBy } : {}),
    }
  }

  const meta = (
    runner: RunnerKind,
    model: string,
    epName: string,
    epObj?: Endpoint,
    retryAfterS?: number,
    verifyResult?: VerifyResult,
  ): TurnMeta => {
    const wallMs = Math.max(0, now() - callStartMs)
    const timing: Timing = { wall_ms: wallMs, generation_ms: stats.generationMs }
    if (firstTokenMs !== undefined) timing.first_token_ms = firstTokenMs
    if (usage.completion_tokens > 0 && stats.generationMs > 0) {
      timing.tokens_per_s = Math.round((usage.completion_tokens / (stats.generationMs / 1000)) * 10) / 10
    }
    const hasCompactionMeta = compactionInfo.step1_pruned_bytes !== undefined
      || compactionInfo.step2_handoff !== undefined
      || compactionInfo.error !== undefined
    const warningsOut = state.warnings.slice()
    if (
      !input.cwd
      && normDir(history.cwd) === normDir(deps.sessionCwd)
      && (state.snapshotTaken || !state.filesChangedComplete)
    ) {
      warningsOut.push('cwd was not specified; defaulted to session directory for write_root and snapshots')
    }
    const out: TurnMeta = {
      runner,
      model,
      endpoint_info: buildEndpointInfo(epName, model, epObj),
      mode: effectiveMode,
      ...(modeChanged ? { mode_changed: modeChanged } : {}),
      files_changed: filesChangedList(),
      files_changed_scope: 'write_root',
      ...(!state.filesChangedComplete ? { files_changed_complete: false } : {}),
      ...(warningsOut.length > 0 ? { warnings: warningsOut } : {}),
      steps,
      requests: stats.requests,
      usage,
      timing,
    }
    if (servedBy !== undefined) out.served_by = servedBy
    if (retryAfterS !== undefined) out.retry_after_s = retryAfterS
    if (compacted) out.compacted = true
    if (compactionError !== undefined) out.compaction_error = compactionError
    if (hasCompactionMeta) out.compaction = { ...compactionInfo }
    if (verifyResult) out.verify = verifyResult
    return out
  }

  const saveHistoryOnly = async () => {
    history.files_read = serializeFilesRead(filesReadMap)
    history.files_created = [...filesCreatedSet]
    history.redacted_fp = keyFp
    await saveHistory(deps, id, history, keys, { alreadyRedacted: true })
    state.saved = true
    deps.onConversationUpdate?.({ id, saved: true, filesChanged: filesChangedList(), filesChangedComplete: state.filesChangedComplete })
  }

  const save = async (
    finalStatus?: 'done' | 'needs_input' | 'incomplete',
    incompleteReason?: History['last_incomplete_reason'],
  ) => {
    if (finalStatus !== undefined) {
      history.last_status = finalStatus
      if (finalStatus === 'incomplete') {
        if (incompleteReason !== undefined) history.last_incomplete_reason = incompleteReason
      } else {
        delete history.last_incomplete_reason
      }
      history.messages = stripCompletedReasoning(history.messages, false)
    }
    await saveHistoryOnly()
    await saveTranscript(
      deps,
      id,
      { id, endpoint: history.endpoint, model: history.model, cwd: history.cwd, messages: transcriptMessages },
      keys,
      { alreadyRedacted: true },
    )
  }

  const fail = (kind: ErrorKind, retryable: boolean, text: string, epName?: string): ToolOutcome => {
    const fc = filesChangedList()
    const hasId = state.saved || hasValidInputId
    const parts: string[] = []
    if (fc.length > 0) parts.push('files_changed: ' + JSON.stringify(fc))
    if (hasId) parts.push('mutualist_id ' + id)
    const msg = parts.length ? text + ' (' + parts.join('; ') + ')' : text
    return makeDeny(kind, retryable, msg, {
      ...(epName ? { endpoint: epName } : endpoint ? { endpoint: endpoint.name } : {}),
      ...(hasId ? { mutualist_id: id } : {}),
      ...(fc.length > 0 ? { files_changed: fc } : {}),
      ...(!state.filesChangedComplete ? { files_changed_complete: false } : {}),
    })
  }

  const usesHostTools = Boolean(deps.execHostTool || deps.callHostTool)
  let hostToolsChecked = false
  let resolvedHostTools: readonly string[] | undefined = deps.hostTools

  const ensureBuiltinTools = async (): Promise<ToolOutcome | undefined> => {
    if (!usesHostTools || hostToolsChecked) return undefined
    hostToolsChecked = true
    const required = requiredHostTools(effectiveMode)
    if (resolvedHostTools === undefined && deps.probeHostTools) {
      resolvedHostTools = await deps.probeHostTools(ALL_HOST_TOOLS)
    }
    const available = resolvedHostTools ?? ALL_HOST_TOOLS
    const missing = required.filter(t => !available.includes(t))
    if (missing.length > 0) {
      return {
        deny: JSON.stringify({
          kind: 'missing_tools' satisfies ErrorKind,
          retryable: false,
          mode: effectiveMode,
          missing,
          ...(state.saved || hasValidInputId ? { mutualist_id: id } : {}),
          ...(state.filesChanged.size > 0 ? { files_changed: filesChangedList() } : {}),
          ...(!state.filesChangedComplete ? { files_changed_complete: false } : {}),
          message: `missing required host tools for ${effectiveMode} mode: ${missing.join(', ')}. Workaround for headless sessions: pass --tools Bash,Read,Edit,Write,Grep,Glob,ToolSearch`,
        }),
      }
    }
    if (history.messages[0]?.role === 'system') {
      const refreshedSys = redactMessage({ role: 'system', content: systemPrompt(deps, effectiveMode, history.cwd, writeRoot, resolvedHostTools) }, keys)
      history.messages[0] = refreshedSys
      if (transcriptMessages[0]?.role === 'system') transcriptMessages[0] = refreshedSys
    }
    return undefined
  }

  // Refresh system prompt on continuation (cwd/write_root/mode/envContext/git)
  if (history.messages[0]?.role === 'system' && (input.mutualist_id !== undefined || modeChanged || input.write_root !== undefined)) {
    const refreshedSys = redactMessage({ role: 'system', content: systemPrompt(deps, effectiveMode, history.cwd, writeRoot, resolvedHostTools) }, keys)
    history.messages[0] = refreshedSys
    if (transcriptMessages[0]?.role === 'system') transcriptMessages[0] = refreshedSys
  }

  const buildReq = (model: string, ep?: Endpoint): ChatRequest | null => {
    const schemas = toolSchemas(deps, effectiveMode, resolvedHostTools)
    const base: ChatRequest = { model, messages: history.messages, tools: schemas }
    if (input.max_output_tokens !== undefined) base.max_tokens = input.max_output_tokens
    if (effectiveReasoning !== undefined) {
      const sendKwargs = ep?.sendChatTemplateKwargs !== false
      const offMode = ep?.reasoningOffMode ?? 'chat_template_kwargs'
      if (effectiveReasoning === 'off') {
        switch (offMode) {
          case 'chat_template_kwargs':
            if (sendKwargs) base.chat_template_kwargs = { enable_thinking: false }
            break
          case 'reasoning_effort_none':
            base.reasoning_effort = 'none'
            break
          case 'map_to_low':
            base.reasoning_effort = 'low'
            if (sendKwargs) base.chat_template_kwargs = { enable_thinking: true }
            break
          case 'omit':
            break
        }
      } else {
        base.reasoning_effort = effectiveReasoning
        if (sendKwargs) base.chat_template_kwargs = { enable_thinking: true }
      }
    }
    if (deps.fetchStream) base.stream = true
    return trimToFit(base)
  }

  const runCompaction = async (ep: Endpoint, model: string, force: boolean): Promise<boolean> => {
    let threshold = 0
    if (!force) {
      const explicitLimit = ep.contextTokens ?? settings.contextTokens
      if (explicitLimit === -1) return false
      if (history.last_prompt_tokens === undefined) return false
      let ctxLimit = explicitLimit !== undefined && explicitLimit > 0
        ? explicitLimit
        : getDiscoveredContextTokens(ep.baseUrl, model)
      if (ctxLimit === undefined && deps.discoverContextTokens) {
        ctxLimit = await deps.discoverContextTokens({ ...ep, model })
      }
      ctxLimit ??= DEFAULT_CONTEXT_TOKENS
      const pct = ep.compactAtPct ?? settings.compactAtPct ?? DEFAULT_COMPACT_AT_PCT
      threshold = Math.floor(ctxLimit * (pct / 100))
      if (history.last_prompt_tokens < threshold) return false
    }

    // Step 1: lossless reasoning strip + spill large older tool outputs to disk (never current turn)
    const step1 = await applyStep1ContextReduction(deps, id, history, keys)
    if (step1.removedBytes > 0 || step1.modified) {
      compacted = true
      compactionInfo.step1_pruned_bytes = (compactionInfo.step1_pruned_bytes ?? 0) + step1.removedBytes
    }
    if (!force && history.last_prompt_tokens !== undefined) {
      const estAfterStep1 = Math.max(0, history.last_prompt_tokens - Math.floor(step1.removedBytes / 4))
      if (estAfterStep1 < threshold) {
        history.last_prompt_tokens = estAfterStep1
        return step1.modified
      }
    }

    // Step 2: Handoff-compact via local model using junkd:handoff structure (preserving initial task prompt verbatim)
    const part = partitionForHandoff(history.messages)
    if (part.oldMessages.length === 0 || (!force && part.oldMessages.length < 2)) return step1.modified

    const serializeTurns = (msgs: Message[]) =>
      msgs.map(m => {
        if (m.role === 'assistant' && m.tool_calls?.length) {
          const calls = m.tool_calls.map(tc => `${tc.function.name}(${tc.function.arguments.slice(0, 200)})`).join(', ')
          return `ASSISTANT: ${m.content ?? ''} [tool_calls: ${calls}]`
        }
        if (m.role === 'tool') return `TOOL(${m.tool_call_id}): ${m.content.slice(0, 2000)}`
        return `${m.role.toUpperCase()}: ${m.content ?? ''}`
      }).join('\n\n')

    const compactReq: ChatRequest | null = trimToFit({
      model,
      messages: [
        { role: 'system', content: HANDOFF_COMPACT_SYSTEM },
        { role: 'user', content: 'Summarize the following conversation turns into the # Handoff format:\n\n' + serializeTurns(part.oldMessages) },
      ],
      tools: [],
      max_tokens: 2048,
      ...(ep.sendChatTemplateKwargs !== false ? { chat_template_kwargs: { enable_thinking: false } } : {}),
    })
    if (!compactReq) {
      compactionError = 'compaction summary request exceeded body size limit'
      compactionInfo.error = compactionError
      return step1.modified
    }
    const cRes = await requestCompletion(ep, compactReq, deps, keys, { budget, stats })
    if ('error' in cRes) {
      compactionError = redact(cRes.error, keys)
      compactionInfo.error = compactionError
      return step1.modified
    }
    addUsage(cRes.usage)
    const rawSummary = cRes.message.content?.trim()
    if (!rawSummary) {
      compactionError = 'compaction returned empty summary'
      compactionInfo.error = compactionError
      return step1.modified
    }

    const summary = redact(rawSummary, keys)
    history.handoff_summary = summary
    const handoffMsg = redactMessage({ role: 'user', content: '[Conversation handoff summary]\n' + summary }, keys)
    history.messages = [
      ...(part.systemMessage ? [part.systemMessage] : []),
      ...(part.initialTaskMessage ? [part.initialTaskMessage] : []),
      handoffMsg,
      ...part.recentMessages,
    ]
    history.last_prompt_tokens = Math.ceil(utf8Bytes(JSON.stringify(history.messages)) / 4)
    compacted = true
    compactionInfo.step2_handoff = true
    compactionError = undefined
    delete compactionInfo.error
    return true
  }

  const snapshotIgnoreFor = (ep?: Endpoint): string[] => [
    ...parseSnapshotIgnore(settings.snapshotIgnore),
    ...(fileSnapshotIgnore ?? []),
    ...(ep?.snapshotIgnore ?? []),
  ]

  const toolCtx: ToolRunContext = {
    writeRoot,
    conversationId: id,
    filesRead: filesReadMap,
    filesCreated: filesCreatedSet,
    createdMtimes,
    filesChanged: state.filesChanged,
    filesChangedMeta: state.filesChangedMeta,
    get filesChangedComplete() { return state.filesChangedComplete },
    set filesChangedComplete(v: boolean) { state.filesChangedComplete = v },
    get snapshotTaken() { return state.snapshotTaken },
    set snapshotTaken(v: boolean) { state.snapshotTaken = v },
    get hostTools() { return resolvedHostTools },
    get snapshotIgnore() { return snapshotIgnoreFor(endpoint) },
  }

  const executeVerify = async (): Promise<VerifyResult | undefined> => {
    if (input.verify === undefined) return undefined
    const v = await runVerifyCommand(input.verify, history.cwd, effectiveMode, id, deps, keys, toolCtx)
    transcriptMessages.push(formatVerifyTranscriptMessage(v, keys))
    return v
  }

  const pinnedFailText = (epName: string, errText: string) =>
    'endpoint ' + epName + ' failed: ' + errText + '. This conversation stays on ' + epName +
    '; a new conversation (no mutualist_id) tries the next endpoint'

  // Pinned CLI runner continuation
  if (endpoint && effectiveRunner(endpoint) !== 'builtin') {
    const runner = effectiveRunner(endpoint) as 'opencode' | 'pi'
    stats.requests++
    const preSnap = await snapshotWriteRoot(writeRoot, deps, undefined, snapshotIgnoreFor(endpoint))
    const cli = await runCliRunner(
      runner,
      endpoint,
      { prompt: promptText, cwd: history.cwd, model: history.model, mode: effectiveMode, sessionId: history.runner_session_id, conversationId: id },
      deps,
      keys,
    )
    if (!('error' in cli) || cli.spawned) {
      state.filesChangedComplete = false
      const postSnap = await snapshotWriteRoot(writeRoot, deps, undefined, snapshotIgnoreFor(endpoint))
      recordSnapshotDiff(preSnap, postSnap, toolCtx)
      deps.onConversationUpdate?.({ id, saved: state.saved, filesChanged: filesChangedList(), filesChangedComplete: state.filesChangedComplete })
    }
    if ('error' in cli) {
      if (deps.signal?.aborted) return fail('aborted', false, cli.error, endpoint.name)
      return fail(cli.permissionDenied ? 'permission_denied' : 'runner', false, pinnedFailText(endpoint.name, cli.error), endpoint.name)
    }
    stats.generationMs += cli.generationMs
    history.runner = runner
    if (cli.sessionId) history.runner_session_id = redact(cli.sessionId, keys)
    const assistantCliMsg = redactMessage({ role: 'assistant', content: cli.text }, keys)
    history.messages.push(assistantCliMsg)
    transcriptMessages.push(assistantCliMsg)
    steps += cli.steps
    addUsage(cli.usage)
    const verifyRes = await executeVerify()
    await save('done')
    return done({
      status: 'done',
      mutualist_id: id,
      endpoint: history.endpoint,
      result: cli.text,
      ...meta(runner, history.model, history.endpoint, endpoint, undefined, verifyRes),
    })
  }

  let lengthToolRetried = false

  for (let n = 0; n < maxSteps; n++) {
    if (deps.signal?.aborted) {
      if (endpoint && dirty) await save('incomplete', 'aborted')
      return fail('aborted', false, 'interrupted: the call was aborted, no further model request was sent')
    }
    if (input.timeout_s !== undefined && now() - callStartMs >= input.timeout_s * 1000) {
      if (endpoint) await save('incomplete', 'timeout')
      return done({
        status: 'incomplete',
        mutualist_id: id,
        endpoint: history.endpoint || endpoints[0]?.name || '',
        result: `[incomplete: whole-call timeout_s (${input.timeout_s}s) exceeded; call again with this mutualist_id to continue]`,
        ...meta('builtin', history.model || endpoints[0]?.model || '', history.endpoint || endpoints[0]?.name || '', endpoint),
      })
    }

    let overflowRetried = false
    let r: CompletionResult
    if (endpoint) {
      const missingErr = await ensureBuiltinTools()
      if (missingErr) return missingErr
      await runCompaction(endpoint, history.model, false)
      let body = buildReq(history.model, endpoint)
      if (!body) {
        if (dirty) await save('incomplete', 'other')
        return fail('context_too_large', false, 'the conversation is too large to send to the model', endpoint.name)
      }
      history.messages = body.messages
      r = await requestCompletion(endpoint, { ...body, model: history.model }, deps, keys, { budget, stats })
      if ('error' in r && r.httpStatus === 400 && CONTEXT_OVERFLOW_RE.test(r.error) && !overflowRetried) {
        overflowRetried = true
        const didCompact = await runCompaction(endpoint, history.model, true)
        if (didCompact) {
          body = buildReq(history.model, endpoint)
          if (!body) {
            if (dirty) await save('incomplete', 'other')
            return fail('context_too_large', false, 'the conversation is too large to send to the model', endpoint.name)
          }
          history.messages = body.messages
          r = await requestCompletion(endpoint, { ...body, model: history.model }, deps, keys, { budget, stats })
        }
      }
      if ('error' in r) {
        if (deps.signal?.aborted) {
          if (dirty) await save('incomplete', 'aborted')
          return fail('aborted', false, r.error, endpoint.name)
        }
        if (r.retryAfterS !== undefined) {
          await save('incomplete', 'rate_limit')
          return done({
            status: 'incomplete',
            mutualist_id: id,
            endpoint: history.endpoint,
            result: `rate limited / busy on ${endpoint.name}; retry after ${r.retryAfterS}s with this mutualist_id`,
            ...meta('builtin', history.model, history.endpoint, endpoint, r.retryAfterS),
          })
        }
        if (dirty) await save('incomplete', 'other')
        const cls = classifyHttpError(r)
        return fail(cls.kind, cls.retryable, pinnedFailText(endpoint.name, r.error), endpoint.name)
      }
    } else {
      // A new conversation: the first endpoint that answers serves it; the model input replaces each one's model.
      const failures: string[] = []
      let retryFallback: { endpoint: Endpoint; model: string; retryAfterS: number } | undefined
      let lastErrCls: { kind: ErrorKind; retryable: boolean } = { kind: 'http', retryable: false }
      r = { error: '' }
      for (const e of endpoints) {
        const epRunner = effectiveRunner(e)
        const model = input.model ?? e.model
        if (epRunner !== 'builtin') {
          stats.requests++
          const preSnap = await snapshotWriteRoot(writeRoot, deps, undefined, snapshotIgnoreFor(e))
          const cli = await runCliRunner(
            epRunner,
            e,
            { prompt: promptText, cwd: history.cwd, model, mode: effectiveMode, conversationId: id },
            deps,
            keys,
          )
          if (!('error' in cli) || cli.spawned) {
            state.filesChangedComplete = false
            const postSnap = await snapshotWriteRoot(writeRoot, deps, undefined, snapshotIgnoreFor(e))
            recordSnapshotDiff(preSnap, postSnap, toolCtx)
            deps.onConversationUpdate?.({ id, saved: state.saved, filesChanged: filesChangedList(), filesChangedComplete: state.filesChangedComplete })
          }
          if (!('error' in cli)) {
            endpoint = e
            stats.generationMs += cli.generationMs
            history.endpoint = e.name
            history.model = model
            history.runner = epRunner
            if (cli.sessionId) history.runner_session_id = redact(cli.sessionId, keys)
            const assistantCliMsg = redactMessage({ role: 'assistant', content: cli.text }, keys)
            history.messages.push(assistantCliMsg)
            transcriptMessages.push(assistantCliMsg)
            steps += cli.steps
            addUsage(cli.usage)
            const verifyRes = await executeVerify()
            await save('done')
            return done({
              status: 'done',
              mutualist_id: id,
              endpoint: history.endpoint,
              result: cli.text,
              ...meta(epRunner, history.model, history.endpoint, e, undefined, verifyRes),
            })
          }
          if (deps.signal?.aborted) return fail('aborted', false, cli.error, e.name)
          if (cli.permissionDenied) return fail('permission_denied', false, cli.error, e.name)
          // D4: NEVER fail over after a CLI runner process started!
          if (cli.spawned) {
            return fail('runner', false, `endpoint ${e.name} failed after starting: ${cli.error}; not failing over to avoid duplicate side effects`, e.name)
          }
          lastErrCls = { kind: 'runner', retryable: false }
          failures.push(e.name + ': ' + cli.error)
          continue
        }
        const missingErr = await ensureBuiltinTools()
        if (missingErr) return missingErr
        let body = buildReq(model, e)
        if (!body) return fail('context_too_large', false, 'the conversation is too large to send to the model', e.name)
        history.messages = body.messages
        r = await requestCompletion(e, { ...body, model }, deps, keys, { budget, stats })
        if ('error' in r && r.httpStatus === 400 && CONTEXT_OVERFLOW_RE.test(r.error) && !overflowRetried && history.messages.length >= 4) {
          overflowRetried = true
          const didCompact = await runCompaction(e, model, true)
          if (didCompact) {
            body = buildReq(model, e)
            if (body) {
              history.messages = body.messages
              r = await requestCompletion(e, { ...body, model }, deps, keys, { budget, stats })
            }
          }
        }
        if (!('error' in r)) {
          endpoint = e
          history.endpoint = e.name
          history.model = model
          history.runner = 'builtin'
          break
        }
        if (deps.signal?.aborted) return fail('aborted', false, r.error, e.name)
        if (r.retryAfterS !== undefined && !retryFallback) {
          retryFallback = { endpoint: e, model, retryAfterS: r.retryAfterS }
        }
        lastErrCls = classifyHttpError(r)
        failures.push(e.name + ': ' + r.error)
      }
      if ('error' in r) {
        if (retryFallback) {
          history.endpoint = retryFallback.endpoint.name
          history.model = retryFallback.model
          history.runner = effectiveRunner(retryFallback.endpoint)
          await save('incomplete', 'rate_limit')
          return done({
            status: 'incomplete',
            mutualist_id: id,
            endpoint: history.endpoint,
            result: `rate limited / busy on ${history.endpoint}; retry after ${retryFallback.retryAfterS}s with this mutualist_id`,
            ...meta(history.runner, history.model, history.endpoint, retryFallback.endpoint, retryFallback.retryAfterS),
          })
        }
        return fail(
          lastErrCls.kind,
          lastErrCls.retryable,
          'every endpoint failed: ' + failures.join('; '),
          endpoints.length === 1 ? endpoints[0]!.name : undefined,
        )
      }
    }

    dirty = true
    addUsage(r.usage)
    if (r.usage?.prompt_tokens !== undefined) history.last_prompt_tokens = r.usage.prompt_tokens
    if (firstTokenMs === undefined && r.firstTokenMs !== undefined) firstTokenMs = r.firstTokenMs
    if (r.servedBy !== undefined) servedBy = r.servedBy

    const safeMsg = redactMessage(r.message, keys)
    if (r.finishReason === 'length') {
      if (!safeMsg.tool_calls?.length) {
        transcriptMessages.push(safeMsg)
        const visible = safeMsg.content ?? ''
        if (visible.trim() === '') {
          // Reasoning exhausted max_output_tokens with zero visible text: do not push a blank assistant turn into active history
          await save('incomplete', 'length')
          return done({
            status: 'incomplete',
            mutualist_id: id,
            endpoint: history.endpoint,
            result: '[incomplete: reasoning consumed max_output_tokens before producing visible output (finish_reason: length); retry with a larger max_output_tokens or reasoning: "off"]',
            ...meta('builtin', history.model, history.endpoint, endpoint),
          })
        }
        history.messages.push(safeMsg)
        await save('incomplete', 'length')
        return done({
          status: 'incomplete',
          mutualist_id: id,
          endpoint: history.endpoint,
          result: visible + '\n\n[incomplete: output token limit reached (finish_reason: length); call again with this mutualist_id to continue]',
          ...meta('builtin', history.model, history.endpoint, endpoint),
        })
      }

      // D11: drop truncated tool_calls on finish_reason === 'length' before pushing so broken JSON or orphaned tool_calls never enter history.
      transcriptMessages.push(safeMsg)
      const noticeText = (safeMsg.content ? safeMsg.content + '\n\n' : '') + '[truncated tool calls dropped at output token limit (finish_reason: length)]'
      const cleanAssistant = redactMessage({ role: 'assistant', content: noticeText }, keys)
      history.messages.push(cleanAssistant)
      if (lengthToolRetried) {
        await save('incomplete', 'length')
        return done({
          status: 'incomplete',
          mutualist_id: id,
          endpoint: history.endpoint,
          result: 'stopped: tool call truncated at output token limit (finish_reason: length) after retry; call again with this mutualist_id or increase max_output_tokens',
          ...meta('builtin', history.model, history.endpoint, endpoint),
        })
      }
      const retryPrompt = redactMessage({
        role: 'user',
        content: 'Your previous tool call was truncated at the output token limit (finish_reason: length). Retry with shorter arguments or break into smaller steps.',
      }, keys)
      history.messages.push(retryPrompt)
      transcriptMessages.push(retryPrompt)
      if (!state.saved || n % 5 === 0) await save()
      else await saveHistoryOnly()
      lengthToolRetried = true
      continue
    }

    // D10: finish_reason other than undefined / stop / tool_calls / function_call -> incomplete stating the reason
    if (
      r.finishReason !== undefined
      && r.finishReason !== 'stop'
      && r.finishReason !== 'tool_calls'
      && r.finishReason !== 'function_call'
    ) {
      const safeClean = redactMessage({ role: 'assistant', content: safeMsg.content ?? '' }, keys)
      history.messages.push(safeClean)
      transcriptMessages.push(safeMsg)
      await save('incomplete', 'other')
      const prefix = safeClean.content ? safeClean.content + '\n\n' : ''
      return done({
        status: 'incomplete',
        mutualist_id: id,
        endpoint: history.endpoint,
        result: prefix + `[incomplete: model stopped with finish_reason: ${r.finishReason}]`,
        ...meta('builtin', history.model, history.endpoint, endpoint),
      })
    }

    transcriptMessages.push(safeMsg)
    if (!safeMsg.tool_calls?.length) {
      if ((safeMsg.content ?? '').trim() === '') {
        await save('incomplete', 'other')
        return done({
          status: 'incomplete',
          mutualist_id: id,
          endpoint: history.endpoint,
          result: '[incomplete: model returned empty visible output (reasoning may have consumed the response); retry with reasoning: "low" or increase max_output_tokens]',
          ...meta('builtin', history.model, history.endpoint, endpoint),
        })
      }
      history.messages.push(safeMsg)
      const verifyRes = await executeVerify()
      await save('done')
      return done({
        status: 'done',
        mutualist_id: id,
        endpoint: history.endpoint,
        result: safeMsg.content ?? '',
        ...meta('builtin', history.model, history.endpoint, endpoint, undefined, verifyRes),
      })
    }

    history.messages.push(safeMsg)
    let question: string | undefined
    for (const call of safeMsg.tool_calls) {
      let content: string
      let readMeta: { filePath: string; sourceLines?: number; sourceSize?: number; isSpill?: boolean } | undefined
      let toolName: string | undefined
      if (call.function?.name === 'ask_caller') {
        const q = askedQuestion(call.function.arguments)
        if (q !== undefined && question === undefined) {
          question = q
          history.pending_tool_call_id = call.id
          continue
        }
        content = q === undefined
          ? 'error: ask_caller needs the arguments {"question": "<text>"}'
          : 'error: only one ask_caller per reply; ask it again after this answer'
      } else if (deps.signal?.aborted) {
        content = 'error: not run, the call was aborted'
      } else {
        try {
          const res = await runToolDetailed(call, history.cwd, deps, effectiveMode, toolCtx)
          content = res.text
          if (res.executed) steps++
          readMeta = res.readMeta
          toolName = res.toolName
          deps.onConversationUpdate?.({ id, saved: state.saved, filesChanged: filesChangedList(), filesChangedComplete: state.filesChangedComplete })
        } catch (err) {
          content = 'error: ' + String(err)
        }
      }
      // Keys are removed before spill or cut: a key across a cut would leave a fragment that no later redaction finds.
      const clean = redact(content, keys)
      let activeToolText = clean
      if (clean.length > MAX_TOOL_OUTPUT_CHARS) {
        if ((toolName === 'Read' || toolName === 'read_file') && readMeta && !readMeta.isSpill) {
          const head = Math.floor(MAX_TOOL_OUTPUT_CHARS / 2)
          const tail = MAX_TOOL_OUTPUT_CHARS - head
          const hasGrep = usesHostTools && (resolvedHostTools === undefined || resolvedHostTools.includes('Grep'))
          const grepHint = hasGrep ? ' or search with Grep' : ''
          const sourceInfo = readMeta.sourceLines !== undefined
            ? ` (${readMeta.sourceLines} lines in source file)`
            : readMeta.sourceSize !== undefined
              ? ` (${readMeta.sourceSize} bytes in source file)`
              : ''
          const marker = `\n[output truncated: ${clean.length} characters, first ${head} and last ${tail} kept${sourceInfo}; full source file was NOT saved to spill — use Read with offset/limit on ${readMeta.filePath}${grepHint}]\n`
          activeToolText = clean.slice(0, head) + marker + (tail > 0 ? clean.slice(clean.length - tail) : '')
        } else if (readMeta?.isSpill) {
          activeToolText = truncateToolOutput(clean, MAX_TOOL_OUTPUT_CHARS)
        } else {
          const seq = (history.next_output_seq ?? 0) + 1
          history.next_output_seq = seq
          const spillPath = spilledOutputPath(deps.dataDir, id, seq)
          const lines = clean === '' ? 0 : clean.split('\n').length
          await deps.writeFile(spillPath, clean)
          history.tool_output_refs ??= {}
          history.tool_output_refs[call.id] = { path: spillPath, lines }
          activeToolText = truncateToolOutput(clean, MAX_TOOL_OUTPUT_CHARS, { path: spillPath, lines })
        }
      }
      history.messages.push({ role: 'tool', tool_call_id: call.id, content: activeToolText })
      transcriptMessages.push({ role: 'tool', tool_call_id: call.id, content: clean })
    }
    if (question !== undefined) {
      await save('needs_input')
      return done({
        status: 'needs_input',
        mutualist_id: id,
        endpoint: history.endpoint,
        question,
        ...meta('builtin', history.model, history.endpoint, endpoint),
      })
    }
    // R5-10 / D14: save history.json after every tool step; checkpoint transcript on step 1, every 5th request, and completion/error/abort
    if (!state.saved || n % 5 === 0) {
      await save()
    } else {
      await saveHistoryOnly()
    }
  }
  await save('incomplete', 'max_steps')
  return done({
    status: 'incomplete',
    mutualist_id: id,
    endpoint: history.endpoint,
    result: 'stopped after ' + maxSteps + ' model requests without a final reply; call again with this mutualist_id to continue',
    ...meta('builtin', history.model, history.endpoint, endpoint),
  })
}

function askedQuestion(args: string): string | undefined {
  try {
    const q = JSON.parse(args)?.question
    return typeof q === 'string' && q !== '' ? q : undefined
  } catch {
    return undefined
  }
}
