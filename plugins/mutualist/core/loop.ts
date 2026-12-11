import { AGENT_MODES, ID_PATTERN, MAX_INLINE_RETRY_AFTER_S, MAX_REQUESTS, REASONING_LEVELS } from './contract'
import type { AgentInput, AgentMode, ChatRequest, Deps, Endpoint, FileChange, History, RunnerKind, Settings, Timing, ToolOutcome, TurnMeta, TurnResult, Usage } from './contract'
import { effectiveRunner, loadEndpoints, redact } from './endpoints'
import type { PluginContext } from './endpoints'
import { loadHistory, saveHistory, trimToFit, truncateToolOutput } from './history'
import { requestCompletion } from './http'
import type { CompletionResult } from './http'
import { runCliRunner } from './runners'
import { requiredHostTools, resolvePath, runTool, toolSchemas } from './tools'
import type { ToolRunContext } from './tools'

export const SYSTEM_PROMPT = [
  'You are a coding agent working for a calling agent, which gives you a task and reads your final reply.',
  'Tools: read_file, write_file, edit_file and shell work in your working directory; ask_caller sends one question to the calling agent.',
  'Read a file before editing or overwriting it; never rewrite an unread file, ask the caller instead.',
  'Do the task with the tools, then reply with a short final answer and no tool call.',
  'Use ask_caller only when you cannot proceed without an answer.',
].join(' ')

function systemPrompt(
  deps: Deps,
  mode: AgentMode,
  writeRoot: string,
  hostToolsOverride?: readonly string[],
): string {
  const usesHost = Boolean(deps.execHostTool || deps.callHostTool)
  if (!usesHost) {
    const extras: string[] = []
    if (mode === 'read_only') extras.push('Mode: read_only — you may only use read_file and ask_caller.')
    else if (writeRoot !== deps.sessionCwd) extras.push(`Write containment: write_file and edit_file are restricted to write_root (${writeRoot}).`)
    return extras.length ? SYSTEM_PROMPT + ' ' + extras.join(' ') : SYSTEM_PROMPT
  }
  const names = toolSchemas(deps, mode, hostToolsOverride).map(t => t.function.name).join(', ')
  const modeNote = mode === 'read_only'
    ? ' Mode: read_only — only read and search tools are allowed; do not modify files or execute commands.'
    : ` Write containment: Edit and Write are restricted to write_root (${writeRoot}).`
  return [
    'You are a coding agent working for a calling agent, which gives you a task and reads your final reply.',
    `Tools: ${names} work in your working directory; ask_caller sends one question to the calling agent.${modeNote}`,
    'Read a file before editing or overwriting it; never rewrite or invent contents for an unread file — ask the caller via ask_caller instead.',
    'Do the task with the tools, then reply with a short final answer and no tool call.',
    'Use ask_caller only when you cannot proceed without an answer.',
  ].join(' ')
}

// Ids with a tool call in progress: a second call on one of them is refused.
const busy = new Set<string>()

const done = (r: TurnResult): ToolOutcome => ({ result: JSON.stringify(r) })

interface RunState {
  saved: boolean
  filesChanged: Map<string, FileChange['change']>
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
  if (typeof i.prompt !== 'string' || i.prompt === '') return { deny: 'prompt must be a non-empty string' }
  for (const k of ['mutualist_id', 'model', 'cwd']) {
    if (i[k] !== undefined && typeof i[k] !== 'string') return { deny: k + ' must be a string' }
  }
  if (i.write_root !== undefined && (typeof i.write_root !== 'string' || i.write_root === '')) {
    return { deny: 'write_root must be a non-empty string' }
  }
  if (i.mode !== undefined && (typeof i.mode !== 'string' || !(AGENT_MODES as readonly string[]).includes(i.mode))) {
    return { deny: 'mode must be read_only or write' }
  }
  if (i.reasoning !== undefined && (typeof i.reasoning !== 'string' || !(REASONING_LEVELS as readonly string[]).includes(i.reasoning))) {
    return { deny: 'reasoning must be off, low, medium, or high' }
  }
  if (
    i.max_output_tokens !== undefined &&
    (typeof i.max_output_tokens !== 'number' || !Number.isInteger(i.max_output_tokens) || i.max_output_tokens < 1)
  ) {
    return { deny: 'max_output_tokens must be a positive integer' }
  }
  // Before anything reads a file (the endpoints file, the history).
  if (input.mutualist_id !== undefined && !ID_PATTERN.test(input.mutualist_id)) return { deny: 'invalid mutualist_id' }
  const id = input.mutualist_id ?? deps.newId()
  if (busy.has(id)) return { deny: 'mutualist_id ' + id + ' is busy with another call' }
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
    const out = 'deny' in listed ? listed : await turn(input, id, listed.endpoints, keys, deps, state)
    return 'deny' in out ? { deny: redact(out.deny, keys) } : { result: redact(out.result, keys) }
  } catch (err) {
    return { deny: redact('mutualist failed: ' + String(err) + formatSuffix(), keys) }
  } finally {
    busy.delete(id)
  }
}

async function turn(
  input: AgentInput,
  id: string,
  endpoints: Endpoint[],
  keys: string[],
  deps: Deps,
  state: RunState,
): Promise<ToolOutcome> {
  const callStartMs = Date.now()
  let history: History
  let effectiveMode: AgentMode
  let modeChanged: string | undefined
  let writeRoot: string
  // The endpoint of the conversation; undefined until a new conversation's first request is answered.
  let endpoint: Endpoint | undefined
  if (input.mutualist_id !== undefined) {
    const r = await loadHistory(deps, id)
    if ('deny' in r) return r
    history = r.history
    state.saved = true
    deps.onConversationUpdate?.({ id, saved: true, filesChanged: [] })
    const prevMode: AgentMode = history.mode ?? 'write'
    effectiveMode = input.mode ?? prevMode
    if (prevMode !== effectiveMode) modeChanged = `${prevMode}->${effectiveMode}`
    history.mode = effectiveMode

    endpoint = endpoints.find(e => e.name === history.endpoint)
    if (!endpoint) return { deny: 'endpoint ' + history.endpoint + ' of mutualist_id ' + id + ' is no longer configured' }
    const epRunner = effectiveRunner(endpoint)
    if (history.runner && history.runner !== epRunner) {
      return { deny: 'endpoint ' + endpoint.name + ' changed runner from ' + history.runner + ' to ' + epRunner + ' (mutualist_id ' + id + ')' }
    }
    if (input.model !== undefined) history.model = input.model
    if (input.cwd !== undefined) history.cwd = resolvePath(deps.sessionCwd, input.cwd)
    history.cwd ??= deps.sessionCwd
    if (input.write_root !== undefined) history.write_root = resolvePath(history.cwd, input.write_root)
    writeRoot = history.write_root ?? history.cwd
    history.write_root = writeRoot
    if (history.pending_tool_call_id) {
      history.messages.push({ role: 'tool', tool_call_id: history.pending_tool_call_id, content: input.prompt })
      delete history.pending_tool_call_id
    } else {
      history.messages.push({ role: 'user', content: input.prompt })
    }
  } else {
    effectiveMode = input.mode ?? 'write'
    const effectiveCwd = input.cwd !== undefined ? resolvePath(deps.sessionCwd, input.cwd) : deps.sessionCwd
    writeRoot = input.write_root !== undefined ? resolvePath(effectiveCwd, input.write_root) : effectiveCwd
    history = {
      endpoint: '',
      model: input.model ?? '',
      cwd: effectiveCwd,
      write_root: writeRoot,
      mode: effectiveMode,
      files_read: [],
      files_created: [],
      messages: [{ role: 'system', content: systemPrompt(deps, effectiveMode, writeRoot) }, { role: 'user', content: input.prompt }],
    }
  }

  const filesReadSet = new Set<string>(history.files_read ?? [])
  const filesCreatedSet = new Set<string>(history.files_created ?? [])
  const filesChangedList = (): FileChange[] =>
    [...state.filesChanged.entries()].map(([path, change]) => ({ path, change }))

  let steps = 0
  const stats = { requests: 0 }
  const budget = { remainingMs: MAX_INLINE_RETRY_AFTER_S * 1000 }
  const usage: Usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
  let firstTokenMs: number | undefined
  let servedBy: string | undefined

  const addUsage = (u: Usage | undefined) => {
    if (!u) return
    usage.prompt_tokens += u.prompt_tokens
    usage.completion_tokens += u.completion_tokens
    usage.total_tokens += u.total_tokens
  }

  const meta = (runner: RunnerKind, model: string, retryAfterS?: number): TurnMeta => {
    const wallMs = Math.max(0, Date.now() - callStartMs)
    const timing: Timing = { wall_ms: wallMs }
    if (firstTokenMs !== undefined) timing.first_token_ms = firstTokenMs
    if (usage.completion_tokens > 0 && wallMs > 0) {
      timing.tokens_per_s = Math.round((usage.completion_tokens / (wallMs / 1000)) * 10) / 10
    }
    const out: TurnMeta = {
      runner,
      model,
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
    return out
  }

  const save = async () => {
    history.files_read = [...filesReadSet]
    history.files_created = [...filesCreatedSet]
    await saveHistory(deps, id, history, keys)
    state.saved = true
    deps.onConversationUpdate?.({ id, saved: true, filesChanged: filesChangedList() })
  }
  const fail = (text: string): ToolOutcome => {
    const parts: string[] = []
    if (state.filesChanged.size > 0) parts.push('files_changed: ' + JSON.stringify(filesChangedList()))
    if (state.saved) parts.push('mutualist_id ' + id)
    return { deny: parts.length ? text + ' (' + parts.join('; ') + ')' : text }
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
          kind: 'missing_tools',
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
      history.messages[0] = {
        role: 'system',
        content: systemPrompt(deps, effectiveMode, writeRoot, resolvedHostTools),
      }
    }
    return undefined
  }

  if ((modeChanged || input.write_root !== undefined) && history.messages[0]?.role === 'system') {
    history.messages[0] = { role: 'system', content: systemPrompt(deps, effectiveMode, writeRoot, resolvedHostTools) }
  }

  const buildReq = (model: string): ChatRequest | null => {
    const schemas = toolSchemas(deps, effectiveMode, resolvedHostTools)
    const base: ChatRequest = { model, messages: history.messages, tools: schemas }
    if (input.max_output_tokens !== undefined) base.max_tokens = input.max_output_tokens
    if (input.reasoning !== undefined && input.reasoning !== 'off') base.reasoning_effort = input.reasoning
    if (deps.fetchStream) base.stream = true
    return trimToFit(base)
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
      { prompt: input.prompt, cwd: history.cwd, model: history.model, mode: effectiveMode, sessionId: history.runner_session_id },
      deps,
      keys,
    )
    if ('error' in cli) {
      if (deps.signal?.aborted) return fail(cli.error)
      return fail(pinnedFailText(endpoint.name, cli.error))
    }
    history.runner = runner
    if (cli.sessionId) history.runner_session_id = cli.sessionId
    history.messages.push({ role: 'assistant', content: cli.text })
    steps += cli.steps
    addUsage(cli.usage)
    await save()
    return done({
      status: 'done',
      mutualist_id: id,
      endpoint: history.endpoint,
      result: cli.text,
      ...meta(runner, history.model),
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

  for (let n = 0; n < MAX_REQUESTS; n++) {
    if (deps.signal?.aborted) {
      if (endpoint) await save() // a new conversation with no answered request leaves no file
      return fail('interrupted: the call was aborted, no further model request was sent')
    }

    let r: CompletionResult
    if (endpoint) {
      const missingErr = await ensureBuiltinTools()
      if (missingErr) return missingErr
      const body = buildReq(history.model)
      if (!body) return fail('the conversation is too large to send to the model')
      history.messages = body.messages
      r = await requestCompletion(endpoint, { ...body, model: history.model }, deps, keys, { budget, stats })
      if ('error' in r) {
        if (deps.signal?.aborted) return fail(r.error)
        if (r.retryAfterS !== undefined) {
          await save()
          return done({
            status: 'incomplete',
            mutualist_id: id,
            endpoint: history.endpoint,
            result: `rate limited / busy on ${endpoint.name}; retry after ${r.retryAfterS}s with this mutualist_id`,
            ...meta('builtin', history.model, r.retryAfterS),
          })
        }
        return fail(pinnedFailText(endpoint.name, r.error))
      }
    } else {
      // A new conversation: the first endpoint that answers serves it; the model input replaces each one's model.
      const failures: string[] = []
      let retryFallback: { endpoint: Endpoint; model: string; retryAfterS: number } | undefined
      r = { error: '' }
      for (const e of endpoints) {
        const epRunner = effectiveRunner(e)
        const model = input.model ?? e.model
        if (epRunner !== 'builtin') {
          stats.requests++
          const cli = await runCliRunner(
            epRunner,
            e,
            { prompt: input.prompt, cwd: history.cwd, model, mode: effectiveMode },
            deps,
            keys,
          )
          if (!('error' in cli)) {
            history.endpoint = e.name
            history.model = model
            history.runner = epRunner
            if (cli.sessionId) history.runner_session_id = cli.sessionId
            history.messages.push({ role: 'assistant', content: cli.text })
            steps += cli.steps
            addUsage(cli.usage)
            await save()
            return done({
              status: 'done',
              mutualist_id: id,
              endpoint: history.endpoint,
              result: cli.text,
              ...meta(epRunner, history.model),
            })
          }
          if (deps.signal?.aborted) return fail(cli.error)
          failures.push(e.name + ': ' + cli.error)
          continue
        }
        const missingErr = await ensureBuiltinTools()
        if (missingErr) return missingErr
        const body = buildReq(model)
        if (!body) return fail('the conversation is too large to send to the model')
        history.messages = body.messages
        r = await requestCompletion(e, { ...body, model }, deps, keys, { budget, stats })
        if (!('error' in r)) {
          endpoint = e
          history.endpoint = e.name
          history.model = model
          history.runner = 'builtin'
          break
        }
        if (deps.signal?.aborted) return fail(r.error)
        if (r.retryAfterS !== undefined && !retryFallback) {
          retryFallback = { endpoint: e, model, retryAfterS: r.retryAfterS }
        }
        failures.push(e.name + ': ' + r.error)
      }
      if ('error' in r) {
        if (retryFallback) {
          history.endpoint = retryFallback.endpoint.name
          history.model = retryFallback.model
          history.runner = effectiveRunner(retryFallback.endpoint)
          await save()
          return done({
            status: 'incomplete',
            mutualist_id: id,
            endpoint: history.endpoint,
            result: `rate limited / busy on ${history.endpoint}; retry after ${retryFallback.retryAfterS}s with this mutualist_id`,
            ...meta(history.runner, history.model, retryFallback.retryAfterS),
          })
        }
        return fail('every endpoint failed: ' + failures.join('; '))
      }
    }

    addUsage(r.usage)
    if (firstTokenMs === undefined && r.firstTokenMs !== undefined) firstTokenMs = r.firstTokenMs
    if (r.servedBy !== undefined) servedBy = r.servedBy

    const msg = r.message
    if (r.finishReason === 'length') {
      history.messages.push(msg)
      if (!msg.tool_calls?.length) {
        await save()
        const prefix = msg.content ? msg.content + '\n\n' : ''
        return done({
          status: 'incomplete',
          mutualist_id: id,
          endpoint: history.endpoint,
          result: prefix + '[incomplete: output token limit reached (finish_reason: length); call again with this mutualist_id to continue]',
          ...meta('builtin', history.model),
        })
      }
      for (const call of msg.tool_calls) {
        history.messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: 'error: tool call was truncated at output token limit (finish_reason: length); retry with shorter arguments or break into smaller steps',
        })
      }
      await save()
      if (lengthToolRetried) {
        return done({
          status: 'incomplete',
          mutualist_id: id,
          endpoint: history.endpoint,
          result: 'stopped: tool call truncated at output token limit (finish_reason: length) after retry; call again with this mutualist_id or increase max_output_tokens',
          ...meta('builtin', history.model),
        })
      }
      lengthToolRetried = true
      continue
    }

    history.messages.push(msg)
    if (!msg.tool_calls?.length) {
      await save()
      return done({
        status: 'done',
        mutualist_id: id,
        endpoint: history.endpoint,
        result: msg.content ?? '',
        ...meta('builtin', history.model),
      })
    }

    let question: string | undefined
    for (const call of msg.tool_calls) {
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
      // Keys are removed before the cut: a key across it would leave a fragment that no later redaction finds.
      history.messages.push({ role: 'tool', tool_call_id: call.id, content: truncateToolOutput(redact(content, keys)) })
    }
    await save()
    if (question !== undefined) {
      return done({
        status: 'needs_input',
        mutualist_id: id,
        endpoint: history.endpoint,
        question,
        ...meta('builtin', history.model),
      })
    }
  }
  return done({
    status: 'incomplete',
    mutualist_id: id,
    endpoint: history.endpoint,
    result: 'stopped after ' + MAX_REQUESTS + ' model requests without a final reply; call again with this mutualist_id to continue',
    ...meta('builtin', history.model),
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
