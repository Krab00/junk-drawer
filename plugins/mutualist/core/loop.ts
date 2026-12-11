import {
  AGENT_MODES,
  DEFAULT_COMPACT_AT_PCT,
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
  Deps,
  Endpoint,
  EndpointInfo,
  ErrorKind,
  FileChange,
  History,
  Message,
  RunnerKind,
  Settings,
  Timing,
  ToolOutcome,
  TurnMeta,
  TurnResult,
  Usage,
  VerifyResult,
} from './contract'
import { effectiveRunner, endpointHost, keysFingerprint, loadEndpoints, redact, redactMessage } from './endpoints'
import type { PluginContext } from './endpoints'
import {
  applyStep1ContextReduction,
  loadHistory,
  loadTranscript,
  partitionForHandoff,
  redactHistoryMessages,
  saveHistory,
  saveTranscript,
  spilledOutputPath,
  stripCompletedReasoning,
  trimToFit,
  truncateToolOutput,
  utf8Bytes,
} from './history'
import { requestCompletion } from './http'
import type { CompletionResult } from './http'
import { runCliRunner } from './runners'
import { requiredHostTools, resolvePath, runTool, toolSchemas, wrapBashCommand } from './tools'
import type { ToolRunContext } from './tools'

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
  const envParts = [`cwd=${cwd}`]
  if (mode === 'write') envParts.push(`write_root=${writeRoot}`)
  if (deps.envContext?.os) envParts.push(`os=${deps.envContext.os}`)
  if (deps.envContext?.date) envParts.push(`date=${deps.envContext.date}`)
  if (deps.envContext?.git) envParts.push(`git=${deps.envContext.git}`)
  const envLine = 'Environment: ' + envParts.join(', ') + '.'

  const rulesLine = [
    'Rules: Read a file before editing or overwriting it; never rewrite an unread file — ask the caller via ask_caller instead.',
    'Take small steps, verify changes by running checks when in write mode, and use ask_caller only when you cannot proceed without an answer.',
  ].join(' ')

  const reportLine = 'Final report format: End with sections:\n- Done: summary\n- Files changed: paths or "none"\n- Commands & exit codes: commands and exit codes, or "none"\n- Not verified: anything untested'

  if (!usesHost) {
    const modeNote = mode === 'read_only' ? ' Mode: read_only — you may only use read_file and ask_caller.' : ''
    return [
      'You are a coding agent working for a calling agent, which gives you a task and reads your final reply.',
      'Tools: read_file, write_file, edit_file and shell work in your working directory; ask_caller sends one question to the calling agent.' + modeNote,
      envLine,
      rulesLine,
      reportLine,
    ].join('\n')
  }

  const names = toolSchemas(deps, mode, hostToolsOverride).map(t => t.function.name).join(', ')
  const modeNote = mode === 'read_only'
    ? ' Mode: read_only — only read and search tools are allowed; do not modify files or execute commands.'
    : ` Write containment: Edit and Write are restricted to write_root (${writeRoot}).`
  return [
    'You are a coding agent working for a calling agent, which gives you a task and reads your final reply.',
    `Tools: ${names} work in your working directory; ask_caller sends one question to the calling agent.${modeNote}`,
    envLine,
    rulesLine,
    reportLine,
  ].join('\n')
}

// Ids with a tool call in progress: a second call on one of them is refused.
const busy = new Set<string>()

const done = (r: TurnResult): ToolOutcome => ({ result: JSON.stringify(r) })

function makeDeny(
  kind: ErrorKind,
  retryable: boolean,
  message: string,
  extra?: { endpoint?: string; mutualist_id?: string; files_changed?: FileChange[] },
): ToolOutcome {
  return {
    deny: JSON.stringify({
      kind,
      retryable,
      ...(extra?.endpoint ? { endpoint: extra.endpoint } : {}),
      ...(extra?.mutualist_id ? { mutualist_id: extra.mutualist_id } : {}),
      ...(extra?.files_changed && extra.files_changed.length > 0 ? { files_changed: extra.files_changed } : {}),
      message,
    }),
  }
}

function classifyHttpError(r: Extract<CompletionResult, { error: string }>): { kind: ErrorKind; retryable: boolean } {
  if (r.httpStatus === 401 || r.httpStatus === 403) return { kind: 'auth', retryable: false }
  if (r.httpStatus === 429 || r.httpStatus === 503 || r.httpStatus === 529) return { kind: 'rate_limit', retryable: true }
  if (r.httpStatus === 504) return { kind: 'timeout', retryable: false }
  if (r.httpStatus !== undefined) return { kind: 'http', retryable: r.httpStatus >= 500 }
  if (r.midStream || /network|socket|connect|reset|ECONN|ETIMEDOUT|stream/i.test(r.error)) return { kind: 'network', retryable: true }
  return { kind: 'http', retryable: false }
}

interface RunState {
  saved: boolean
  filesChanged: Map<string, FileChange['change']>
}

function isValidToolArgsJson(args: string): boolean {
  try {
    const v = JSON.parse(args)
    return typeof v === 'object' && v !== null && !Array.isArray(v)
  } catch {
    return false
  }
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
  if (i.prompt !== undefined && typeof i.prompt !== 'string') {
    return makeDeny('validation', false, 'prompt must be a string')
  }
  if (i.continue !== undefined && typeof i.continue !== 'boolean') {
    return makeDeny('validation', false, 'continue must be a boolean')
  }
  for (const k of ['mutualist_id', 'model', 'cwd']) {
    if (i[k] !== undefined && typeof i[k] !== 'string') {
      return makeDeny('validation', false, k + ' must be a string')
    }
  }
  if (i.mutualist_id === undefined) {
    if (i.continue === true) return makeDeny('validation', false, 'continue requires mutualist_id')
    if (typeof i.prompt !== 'string' || i.prompt === '') {
      return makeDeny('validation', false, 'prompt must be a non-empty string')
    }
  } else if (i.prompt === undefined && i.continue !== true) {
    return makeDeny('validation', false, 'prompt must be a non-empty string unless continue is true')
  }
  if (i.write_root !== undefined && (typeof i.write_root !== 'string' || i.write_root === '')) {
    return makeDeny('validation', false, 'write_root must be a non-empty string')
  }
  if (i.mode !== undefined && (typeof i.mode !== 'string' || !(AGENT_MODES as readonly string[]).includes(i.mode))) {
    return makeDeny('validation', false, 'mode must be read_only or write')
  }
  if (i.reasoning !== undefined && (typeof i.reasoning !== 'string' || !(REASONING_LEVELS as readonly string[]).includes(i.reasoning))) {
    return makeDeny('validation', false, 'reasoning must be off, low, medium, or high')
  }
  if (
    i.max_output_tokens !== undefined &&
    (typeof i.max_output_tokens !== 'number' || !Number.isInteger(i.max_output_tokens) || i.max_output_tokens < 1)
  ) {
    return makeDeny('validation', false, 'max_output_tokens must be a positive integer')
  }
  if (
    i.max_steps !== undefined &&
    (typeof i.max_steps !== 'number' || !Number.isInteger(i.max_steps) || i.max_steps < 1 || i.max_steps > MAX_STEPS_CAP)
  ) {
    return makeDeny('validation', false, `max_steps must be an integer between 1 and ${MAX_STEPS_CAP}`)
  }
  if (
    i.timeout_s !== undefined &&
    (typeof i.timeout_s !== 'number' || !Number.isFinite(i.timeout_s) || i.timeout_s < 1 || i.timeout_s > 600)
  ) {
    return makeDeny('validation', false, 'timeout_s must be a number between 1 and 600')
  }
  if (i.verify !== undefined && (typeof i.verify !== 'string' || i.verify.trim() === '')) {
    return makeDeny('validation', false, 'verify must be a non-empty string command')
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
  const state: RunState = { saved: false, filesChanged: new Map() }
  const formatSuffix = () => {
    const parts: string[] = []
    if (state.filesChanged.size > 0) {
      parts.push('files_changed: ' + JSON.stringify([...state.filesChanged.entries()].map(([path, change]) => ({ path, change }))))
    }
    if (state.saved) parts.push('mutualist_id ' + id)
    return parts.length ? ' (' + parts.join('; ') + ')' : ''
  }
  try {
    const listed = await loadEndpoints(settings, deps, pluginContext)
    if ('endpoints' in listed) keys.push(...listed.endpoints.map(e => e.apiKey))
    const out = 'deny' in listed
      ? makeDeny('config', false, listed.deny)
      : await turn(input, id, listed.endpoints, keys, settings, deps, state)
    return 'deny' in out ? { deny: redact(out.deny, keys) } : { result: redact(out.result, keys) }
  } catch (err) {
    return {
      deny: redact(
        JSON.stringify({
          kind: 'internal' satisfies ErrorKind,
          retryable: false,
          ...(state.saved ? { mutualist_id: id } : {}),
          ...(state.filesChanged.size > 0
            ? { files_changed: [...state.filesChanged.entries()].map(([path, change]) => ({ path, change })) }
            : {}),
          message: 'mutualist failed: ' + String(err) + formatSuffix(),
        }),
        keys,
      ),
    }
  } finally {
    busy.delete(id)
  }
}

async function runVerifyCommand(
  command: string,
  cwd: string,
  mode: AgentMode,
  id: string,
  deps: Deps,
  keys: string[],
): Promise<VerifyResult> {
  if (mode === 'read_only') {
    return { command, exit_code: -1, output: 'refused: verify shell command is not allowed in read_only mode' }
  }
  if (deps.execHostTool || deps.callHostTool) {
    const wrapped = wrapBashCommand(command, cwd, deps.sessionCwd)
    const r = deps.execHostTool
      ? await deps.execHostTool('Bash', { command: wrapped.command }, { checkCommand: wrapped.checkCommand, conversationId: id })
      : await (async () => {
          const text = await deps.callHostTool!('Bash', { command: wrapped.command })
          return { text, ok: !text.startsWith('Error:') && !text.startsWith('error:') }
        })()
    const clean = redact(r.text, keys)
    const clipped = truncateToolOutput(clean, 8000)
    if (r.ok) return { command, exit_code: 0, output: clipped }
    const m = /exit code:\s*(-?\d+)/i.exec(clean)
    const code = m ? Number(m[1]) : -1
    return { command, exit_code: Number.isFinite(code) ? code : -1, output: clipped }
  }
  try {
    const r = await deps.exec(command, { cwd, timeoutMs: SHELL_DEFAULT_TIMEOUT_S * 1000 })
    const raw = `exit code: ${r.exitCode}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`
    // If stdout/stderr concise (like fakeDeps tests returning stdout), preserve clean output or combined
    const combined = r.stderr ? raw : (r.stdout || raw)
    return { command, exit_code: r.exitCode, output: truncateToolOutput(redact(combined, keys), 8000) }
  } catch (err) {
    return { command, exit_code: -1, output: redact('error: ' + String(err), keys) }
  }
}

async function turn(
  input: AgentInput,
  id: string,
  endpoints: Endpoint[],
  keys: string[],
  settings: Settings,
  deps: Deps,
  state: RunState,
): Promise<ToolOutcome> {
  const now = deps.now ?? Date.now
  const callStartMs = now()
  const keyFp = keysFingerprint(keys)
  const maxSteps = input.max_steps ?? MAX_REQUESTS
  const promptText = input.prompt ?? ''

  let history: History
  let transcriptMessages: Message[]
  let effectiveMode: AgentMode
  let modeChanged: string | undefined
  let writeRoot: string
  let endpoint: Endpoint | undefined

  if (input.mutualist_id !== undefined) {
    const r = await loadHistory(deps, id)
    if ('deny' in r) return makeDeny('unknown_id', false, r.deny)
    history = r.history
    state.saved = true
    deps.onConversationUpdate?.({ id, saved: true, filesChanged: [] })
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

    if (history.pending_tool_call_id) {
      if (promptText === '') {
        return makeDeny('validation', false, 'prompt must be a non-empty answer to the pending ask_caller question', { mutualist_id: id })
      }
      const toolAnswer = redactMessage({ role: 'tool', tool_call_id: history.pending_tool_call_id, content: promptText }, keys)
      history.messages.push(toolAnswer)
      transcriptMessages.push(toolAnswer)
      delete history.pending_tool_call_id
    } else if (input.continue === true) {
      // Explicit continuation: push no user turn
    } else if (promptText === '') {
      const canContinueIncomplete = history.last_status === 'incomplete' || history.messages.at(-1)?.role !== 'assistant'
      if (!canContinueIncomplete) {
        return makeDeny('validation', false, 'prompt must be a non-empty string unless continuing an incomplete conversation (set continue: true)', { mutualist_id: id })
      }
    } else {
      const userMsg = redactMessage({ role: 'user', content: promptText }, keys)
      history.messages.push(userMsg)
      transcriptMessages.push(userMsg)
    }
  } else {
    effectiveMode = input.mode ?? 'write'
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
      files_read: [],
      files_created: [],
      messages: [sysMsg, userMsg],
      redacted_fp: keyFp,
    }
    transcriptMessages = [sysMsg, userMsg]
  }

  const filesReadSet = new Set<string>(history.files_read ?? [])
  const filesCreatedSet = new Set<string>(history.files_created ?? [])
  const filesChangedList = (): FileChange[] =>
    [...state.filesChanged.entries()].map(([path, change]) => ({ path, change }))

  let steps = 0
  const stats = { requests: 0, generationMs: 0 }
  const budget = { remainingMs: MAX_INLINE_RETRY_AFTER_S * 1000 }
  const usage: Usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
  let firstTokenMs: number | undefined
  let servedBy: string | undefined
  let compacted = false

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
    const out: TurnMeta = {
      runner,
      model,
      endpoint_info: buildEndpointInfo(epName, model, epObj),
      mode: effectiveMode,
      ...(modeChanged ? { mode_changed: modeChanged } : {}),
      files_changed: filesChangedList(),
      steps,
      requests: stats.requests,
      usage,
      timing,
    }
    if (servedBy !== undefined) out.served_by = servedBy
    if (retryAfterS !== undefined) out.retry_after_s = retryAfterS
    if (compacted) out.compacted = true
    if (verifyResult) out.verify = verifyResult
    return out
  }

  const save = async (finalStatus?: 'done' | 'needs_input' | 'incomplete') => {
    if (finalStatus !== undefined) {
      history.last_status = finalStatus
      history.messages = stripCompletedReasoning(history.messages, false)
    }
    history.files_read = [...filesReadSet]
    history.files_created = [...filesCreatedSet]
    history.redacted_fp = keyFp
    await saveHistory(deps, id, history, keys, { alreadyRedacted: true })
    await saveTranscript(
      deps,
      id,
      { id, endpoint: history.endpoint, model: history.model, cwd: history.cwd, messages: transcriptMessages },
      keys,
      { alreadyRedacted: true },
    )
    state.saved = true
    deps.onConversationUpdate?.({ id, saved: true, filesChanged: filesChangedList() })
  }

  const fail = (kind: ErrorKind, retryable: boolean, text: string, epName?: string): ToolOutcome => {
    const fc = filesChangedList()
    const parts: string[] = []
    if (fc.length > 0) parts.push('files_changed: ' + JSON.stringify(fc))
    if (state.saved) parts.push('mutualist_id ' + id)
    const msg = parts.length ? text + ' (' + parts.join('; ') + ')' : text
    return makeDeny(kind, retryable, msg, {
      ...(epName ? { endpoint: epName } : endpoint ? { endpoint: endpoint.name } : {}),
      ...(state.saved ? { mutualist_id: id } : {}),
      ...(fc.length > 0 ? { files_changed: fc } : {}),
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
      resolvedHostTools = await deps.probeHostTools(required)
    }
    const available = resolvedHostTools ?? required
    const missing = required.filter(t => !available.includes(t))
    if (missing.length > 0) {
      return {
        deny: JSON.stringify({
          kind: 'missing_tools' satisfies ErrorKind,
          retryable: false,
          mode: effectiveMode,
          missing,
          ...(state.saved ? { mutualist_id: id } : {}),
          ...(state.filesChanged.size > 0 ? { files_changed: filesChangedList() } : {}),
          message: `missing required host tools for ${effectiveMode} mode: ${missing.join(', ')}`,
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

  const buildReq = (model: string): ChatRequest | null => {
    const schemas = toolSchemas(deps, effectiveMode, resolvedHostTools)
    const base: ChatRequest = { model, messages: history.messages, tools: schemas }
    if (input.max_output_tokens !== undefined) base.max_tokens = input.max_output_tokens
    if (input.reasoning === 'off') {
      base.chat_template_kwargs = { enable_thinking: false }
    } else if (input.reasoning !== undefined) {
      base.reasoning_effort = input.reasoning
      base.chat_template_kwargs = { enable_thinking: true }
    }
    if (deps.fetchStream) base.stream = true
    return trimToFit(base)
  }

  const maybeCompactContext = async (ep: Endpoint, model: string): Promise<void> => {
    const ctxLimit = ep.contextTokens ?? settings.contextTokens ?? 0
    if (ctxLimit <= 0 || history.last_prompt_tokens === undefined) return
    const pct = ep.compactAtPct ?? settings.compactAtPct ?? DEFAULT_COMPACT_AT_PCT
    const threshold = Math.floor(ctxLimit * (pct / 100))
    if (history.last_prompt_tokens < threshold) return

    // Step 1: lossless reasoning strip + spill large older tool outputs to disk
    const step1 = await applyStep1ContextReduction(deps, id, history, keys)
    const estAfterStep1 = Math.max(0, history.last_prompt_tokens - Math.floor(step1.removedBytes / 4))
    if (estAfterStep1 < threshold) {
      history.last_prompt_tokens = estAfterStep1
      return
    }

    // Step 2: Handoff-compact via local model using junkd:handoff structure
    const part = partitionForHandoff(history.messages)
    if (part.oldMessages.length < 2) return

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
      chat_template_kwargs: { enable_thinking: false },
    })
    if (!compactReq) return
    const cRes = await requestCompletion(ep, compactReq, deps, keys, { budget, stats })
    if ('error' in cRes) return
    addUsage(cRes.usage)
    const rawSummary = cRes.message.content?.trim()
    if (!rawSummary) return

    const summary = redact(rawSummary, keys)
    history.handoff_summary = summary
    const handoffMsg = redactMessage({ role: 'user', content: '[Conversation handoff summary]\n' + summary }, keys)
    history.messages = [
      ...(part.systemMessage ? [part.systemMessage] : []),
      handoffMsg,
      ...part.recentMessages,
    ]
    history.last_prompt_tokens = Math.ceil(utf8Bytes(JSON.stringify(history.messages)) / 4)
    compacted = true
  }

  const pinnedFailText = (epName: string, errText: string) =>
    'endpoint ' + epName + ' failed: ' + errText + '. This conversation stays on ' + epName +
    '; a new conversation (no mutualist_id) tries the next endpoint'

  // Pinned CLI runner continuation
  if (endpoint && effectiveRunner(endpoint) !== 'builtin') {
    const runner = effectiveRunner(endpoint) as 'opencode' | 'pi'
    stats.requests++
    const cli = await runCliRunner(
      runner,
      endpoint,
      { prompt: promptText, cwd: history.cwd, model: history.model, mode: effectiveMode, sessionId: history.runner_session_id, conversationId: id },
      deps,
      keys,
    )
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
    const verifyRes = input.verify !== undefined
      ? await runVerifyCommand(input.verify, history.cwd, effectiveMode, id, deps, keys)
      : undefined
    await save('done')
    return done({
      status: 'done',
      mutualist_id: id,
      endpoint: history.endpoint,
      result: cli.text,
      ...meta(runner, history.model, history.endpoint, endpoint, undefined, verifyRes),
    })
  }

  const toolCtx: ToolRunContext = {
    writeRoot,
    conversationId: id,
    filesRead: filesReadSet,
    filesCreated: filesCreatedSet,
    filesChanged: state.filesChanged,
    get hostTools() { return resolvedHostTools },
  }

  let lengthToolRetried = false

  for (let n = 0; n < maxSteps; n++) {
    if (deps.signal?.aborted) {
      if (endpoint) await save('incomplete')
      return fail('aborted', false, 'interrupted: the call was aborted, no further model request was sent')
    }
    if (input.timeout_s !== undefined && now() - callStartMs >= input.timeout_s * 1000) {
      if (endpoint) await save('incomplete')
      return done({
        status: 'incomplete',
        mutualist_id: id,
        endpoint: history.endpoint || endpoints[0]?.name || '',
        result: `[incomplete: whole-call timeout_s (${input.timeout_s}s) exceeded; call again with this mutualist_id to continue]`,
        ...meta('builtin', history.model || endpoints[0]?.model || '', history.endpoint || endpoints[0]?.name || '', endpoint),
      })
    }

    let r: CompletionResult
    if (endpoint) {
      const missingErr = await ensureBuiltinTools()
      if (missingErr) return missingErr
      await maybeCompactContext(endpoint, history.model)
      const body = buildReq(history.model)
      if (!body) return fail('context_too_large', false, 'the conversation is too large to send to the model', endpoint.name)
      history.messages = body.messages
      r = await requestCompletion(endpoint, { ...body, model: history.model }, deps, keys, { budget, stats })
      if ('error' in r) {
        if (deps.signal?.aborted) return fail('aborted', false, r.error, endpoint.name)
        if (r.retryAfterS !== undefined) {
          await save('incomplete')
          return done({
            status: 'incomplete',
            mutualist_id: id,
            endpoint: history.endpoint,
            result: `rate limited / busy on ${endpoint.name}; retry after ${r.retryAfterS}s with this mutualist_id`,
            ...meta('builtin', history.model, history.endpoint, endpoint, r.retryAfterS),
          })
        }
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
          const cli = await runCliRunner(
            epRunner,
            e,
            { prompt: promptText, cwd: history.cwd, model, mode: effectiveMode, conversationId: id },
            deps,
            keys,
          )
          if (!('error' in cli)) {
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
            const verifyRes = input.verify !== undefined
              ? await runVerifyCommand(input.verify, history.cwd, effectiveMode, id, deps, keys)
              : undefined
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
        const body = buildReq(model)
        if (!body) return fail('context_too_large', false, 'the conversation is too large to send to the model', e.name)
        history.messages = body.messages
        r = await requestCompletion(e, { ...body, model }, deps, keys, { budget, stats })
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
          await save('incomplete')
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
          await save('incomplete')
          return done({
            status: 'incomplete',
            mutualist_id: id,
            endpoint: history.endpoint,
            result: '[incomplete: reasoning consumed max_output_tokens before producing visible output (finish_reason: length); retry with a larger max_output_tokens or reasoning: "off"]',
            ...meta('builtin', history.model, history.endpoint, endpoint),
          })
        }
        history.messages.push(safeMsg)
        await save('incomplete')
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
        await save('incomplete')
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
      await save()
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
      await save('incomplete')
      const prefix = safeClean.content ? safeClean.content + '\n\n' : ''
      return done({
        status: 'incomplete',
        mutualist_id: id,
        endpoint: history.endpoint,
        result: prefix + `[incomplete: model stopped with finish_reason: ${r.finishReason}]`,
        ...meta('builtin', history.model, history.endpoint, endpoint),
      })
    }

    history.messages.push(safeMsg)
    transcriptMessages.push(safeMsg)
    if (!safeMsg.tool_calls?.length) {
      const verifyRes = input.verify !== undefined
        ? await runVerifyCommand(input.verify, history.cwd, effectiveMode, id, deps, keys)
        : undefined
      await save('done')
      return done({
        status: 'done',
        mutualist_id: id,
        endpoint: history.endpoint,
        result: safeMsg.content ?? '',
        ...meta('builtin', history.model, history.endpoint, endpoint, undefined, verifyRes),
      })
    }

    let question: string | undefined
    for (const call of safeMsg.tool_calls) {
      let content: string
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
        steps++
        try {
          content = await runTool(call, history.cwd, deps, effectiveMode, toolCtx)
          deps.onConversationUpdate?.({ id, saved: state.saved, filesChanged: filesChangedList() })
        } catch (err) {
          content = 'error: ' + String(err)
        }
      }
      // Keys are removed before spill or cut: a key across a cut would leave a fragment that no later redaction finds.
      const clean = redact(content, keys)
      let activeToolText = clean
      if (clean.length > MAX_TOOL_OUTPUT_CHARS) {
        const seq = (history.next_output_seq ?? 0) + 1
        history.next_output_seq = seq
        const spillPath = spilledOutputPath(deps.dataDir, id, seq)
        const lines = clean === '' ? 0 : clean.split('\n').length
        await deps.writeFile(spillPath, clean)
        history.tool_output_refs ??= {}
        history.tool_output_refs[call.id] = { path: spillPath, lines }
        activeToolText = truncateToolOutput(clean, MAX_TOOL_OUTPUT_CHARS, { path: spillPath, lines })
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
    await save()
  }
  await save('incomplete')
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
