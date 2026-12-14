import { REQUEST_TIMEOUT_MS } from './contract'
import type { AgentMode, Deps, Endpoint, Usage } from './contract'
import { redact } from './endpoints'

export type CliRunner = 'opencode' | 'pi'

export interface RunnerExecOptions {
  prompt: string
  cwd: string
  model: string
  mode: AgentMode
  sessionId?: string
  conversationId?: string
}

export interface ParsedRunnerOutput {
  text: string
  sessionId?: string
  usage?: Usage
  steps: number
  error?: string
}

export type CliRunnerOutcome =
  | { text: string; sessionId?: string; usage?: Usage; steps: number; generationMs: number; ranUnsandboxed?: boolean }
  | { error: string; spawned: boolean; permissionDenied?: boolean; ranUnsandboxed?: boolean }

const SNIPPET_CHARS = 400
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

export function validateRunnerArgs(
  _runner: CliRunner,
  ep: Endpoint,
  mode: AgentMode,
  opts?: Partial<Pick<RunnerExecOptions, 'model' | 'sessionId'>>,
): string | undefined {
  const model = opts && 'model' in opts ? opts.model : ep.model
  if (model && model.startsWith('-')) {
    return `invalid model ${model}: must not start with "-"`
  }
  if (opts?.sessionId && opts.sessionId.startsWith('-')) {
    return `invalid sessionId ${opts.sessionId}: must not start with "-"`
  }
  if (!ep.args?.length) return undefined
  if (mode === 'read_only') {
    for (const raw of ep.args) {
      const lower = raw.toLowerCase()
      if (
        lower === '--auto'
        || lower === '--agent'
        || lower.startsWith('--agent=')
        || lower === '--tools'
        || lower.startsWith('--tools=')
        || lower.startsWith('--dangerously-')
      ) {
        return `conflicting mode flag ${raw} in args is not allowed in read_only mode`
      }
    }
  }
  return undefined
}

export function buildRunnerArgv(runner: CliRunner, ep: Endpoint, opts: RunnerExecOptions): string[] {
  if (runner === 'opencode') {
    return [
      ep.command || 'opencode',
      'run',
      '--format', 'json',
      '--dir', opts.cwd,
      ...(opts.model ? ['-m', opts.model] : []),
      ...(opts.sessionId ? ['-s', opts.sessionId] : []),
      ...(ep.args ?? []),
      ...(opts.mode === 'read_only' ? ['--agent', 'plan'] : ['--auto']),
      '--',
      opts.prompt,
    ]
  }
  return [
    ep.command || 'pi',
    '-p',
    '--mode', 'json',
    ...(opts.model ? ['--model', opts.model] : []),
    ...(opts.sessionId ? ['--session', opts.sessionId] : []),
    ...(ep.args ?? []),
    ...(opts.mode === 'read_only' ? ['--tools', 'read,grep,find,ls'] : []),
    '--',
    opts.prompt,
  ]
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    const rec = asRecord(item)
    if (!rec) continue
    if (rec.type === 'text' && typeof rec.text === 'string') parts.push(rec.text)
    else if (typeof rec.content === 'string') parts.push(rec.content)
  }
  return parts.join('')
}

function readNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined
}

function parseUsageObj(v: unknown): Usage | undefined {
  const u = asRecord(v)
  if (!u) return undefined
  const prompt = readNum(u.prompt_tokens) ?? readNum(u.input_tokens) ?? readNum(u.input)
  const completion = readNum(u.completion_tokens) ?? readNum(u.output_tokens) ?? readNum(u.output)
  const total = readNum(u.total_tokens) ?? readNum(u.totalTokens) ?? readNum(u.total)
  if (prompt === undefined && completion === undefined && total === undefined) return undefined
  const p = prompt ?? 0
  const c = completion ?? 0
  return { prompt_tokens: p, completion_tokens: c, total_tokens: total ?? p + c }
}

function addUsage(acc: Usage | undefined, delta: Usage | undefined): Usage | undefined {
  if (!delta) return acc
  if (!acc) return { ...delta }
  return {
    prompt_tokens: acc.prompt_tokens + delta.prompt_tokens,
    completion_tokens: acc.completion_tokens + delta.completion_tokens,
    total_tokens: acc.total_tokens + delta.total_tokens,
  }
}

export function parseRunnerOutput(_runner: CliRunner, stdout: string): ParsedRunnerOutput {
  const events: Record<string, unknown>[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith('{')) continue
    try {
      const parsed = JSON.parse(line)
      const rec = asRecord(parsed)
      if (rec) events.push(rec)
    } catch { /* ignore non-JSON line */ }
  }
  if (events.length === 0) {
    const trimmed = stdout.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const whole = JSON.parse(trimmed)
        if (Array.isArray(whole)) {
          for (const item of whole) {
            const rec = asRecord(item)
            if (rec) events.push(rec)
          }
        } else {
          const rec = asRecord(whole)
          if (rec) events.push(rec)
        }
      } catch { /* fall through to plain text */ }
    }
  }
  if (events.length === 0) return { text: stdout.trim(), steps: 0 }

  let sessionId: string | undefined
  let steps = 0
  let usage: Usage | undefined
  let agentEndUsage: Usage | undefined
  let explicitResult: string | undefined
  const finalMessages: string[] = []
  const textBlocks: string[] = []
  const agentEndMessages: string[] = []
  const textDeltas: string[] = []
  const errorMsgs: string[] = []

  for (const ev of events) {
    const sid = ev.sessionID ?? ev.session_id ?? ev.sessionId
      ?? (asRecord(ev.session)?.id)
      ?? (ev.type === 'session' ? ev.id : undefined)
    if (typeof sid === 'string' && sid !== '' && !sid.startsWith('-')) sessionId = sid

    const type = typeof ev.type === 'string' ? ev.type : undefined
    if (type === 'tool_use' || type === 'tool_execution_end' || type === 'tool_result') steps++

    const part = asRecord(ev.part)
    const msgObj = asRecord(ev.message)
    usage = addUsage(usage, parseUsageObj(ev.usage) ?? parseUsageObj(part?.tokens) ?? parseUsageObj(ev.tokens) ?? parseUsageObj(msgObj?.usage))

    if (type === 'error') {
      const errObj = asRecord(ev.error)
      const msg = typeof ev.error === 'string'
        ? ev.error
        : typeof errObj?.message === 'string'
          ? errObj.message
          : typeof ev.message === 'string'
            ? ev.message
            : JSON.stringify(ev)
      errorMsgs.push(msg)
      continue
    }

    if (type === 'text') {
      const t = typeof part?.text === 'string' ? part.text : typeof ev.text === 'string' ? ev.text : undefined
      if (t !== undefined) textBlocks.push(t)
      continue
    }

    if (type === 'content' || type === 'assistant') {
      if (typeof ev.text === 'string') textBlocks.push(ev.text)
      else if (typeof ev.content === 'string') textBlocks.push(ev.content)
      continue
    }

    if (type === 'message' || type === 'message_end') {
      const target = msgObj ?? ev
      if (target.role === 'assistant') {
        const t = extractTextFromContent(target.content)
        if (t !== '') finalMessages.push(t)
      }
      continue
    }

    if (type === 'message_update') {
      const ame = asRecord(ev.assistantMessageEvent)
      if (ame?.type === 'text_delta' && typeof ame.delta === 'string') textDeltas.push(ame.delta)
      continue
    }

    if (type === 'result') {
      if (typeof ev.result === 'string') explicitResult = ev.result
      else if (typeof ev.text === 'string') explicitResult = ev.text
      continue
    }

    if (type === 'agent_end' && Array.isArray(ev.messages)) {
      for (const m of ev.messages) {
        const rec = asRecord(m)
        if (!rec) continue
        if (rec.role === 'assistant') {
          const t = extractTextFromContent(rec.content)
          if (t !== '') agentEndMessages.push(t)
          agentEndUsage = addUsage(agentEndUsage, parseUsageObj(rec.usage))
        }
      }
      continue
    }

    if (!type) {
      if (typeof ev.result === 'string') explicitResult = ev.result
      else if (typeof ev.text === 'string') textBlocks.push(ev.text)
      else if (typeof ev.content === 'string') textBlocks.push(ev.content)
    }
  }

  const finalUsage = usage ?? agentEndUsage
  let text = ''
  if (explicitResult !== undefined) text = explicitResult
  else if (finalMessages.length > 0) text = finalMessages.join('\n')
  else if (textBlocks.length > 0) text = textBlocks.join('\n')
  else if (agentEndMessages.length > 0) text = agentEndMessages.join('\n')
  else if (textDeltas.length > 0) text = textDeltas.join('')
  else if (errorMsgs.length > 0) {
    const out: ParsedRunnerOutput = { text: '', steps, error: errorMsgs.join('; ') }
    if (sessionId !== undefined) out.sessionId = sessionId
    if (finalUsage !== undefined) out.usage = finalUsage
    return out
  }

  const out: ParsedRunnerOutput = { text, steps }
  if (sessionId !== undefined) out.sessionId = sessionId
  if (finalUsage !== undefined) out.usage = finalUsage
  return out
}

const isPreSpawnErrorText = (msg: string) =>
  /\b(ENOENT|EACCES|EPERM|EISDIR|ENOEXEC|ENOTDIR|spawn)\b|cannot start|not found/i.test(msg)

export async function runCliRunner(
  runner: CliRunner,
  ep: Endpoint,
  opts: RunnerExecOptions,
  deps: Deps,
  secrets: string[] = [],
): Promise<CliRunnerOutcome> {
  const keys = [ep.apiKey, ...secrets]
  const scrub = (s: string) => redact(s, keys)
  if (deps.signal?.aborted) {
    return { error: 'interrupted: the call was aborted before running ' + runner, spawned: false }
  }
  const argErr = validateRunnerArgs(runner, ep, opts.mode, opts)
  if (argErr) {
    return { error: scrub(`${runner} ${argErr}`), spawned: false }
  }
  if (!deps.execArgv) {
    return { error: `runner ${runner} requires execArgv`, spawned: false }
  }
  const argv = buildRunnerArgv(runner, ep, opts)
  if (deps.checkRunnerPermission) {
    const perm = await deps.checkRunnerPermission(runner, argv, {
      cwd: opts.cwd,
      mode: opts.mode,
      conversationId: opts.conversationId ?? '',
      ...(ep.allowUnsandboxedRunners ? { unsandboxed: true } : {}),
    })
    if (!perm.allowed) {
      return { error: scrub(perm.reason).slice(0, SNIPPET_CHARS), spawned: false, permissionDenied: true }
    }
  }
  const now = deps.now ?? Date.now
  const t0 = now()
  let res
  try {
    res = await deps.execArgv(argv, {
      cwd: opts.cwd,
      timeoutMs: REQUEST_TIMEOUT_MS,
      ...(ep.allowUnsandboxedRunners !== undefined ? { allowUnsandboxed: ep.allowUnsandboxedRunners } : {}),
      runner,
      mode: opts.mode,
      ...(opts.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
    })
  } catch (err) {
    const msg = message(err)
    return { error: scrub(`${runner} failed: ${msg}`).slice(0, SNIPPET_CHARS), spawned: !isPreSpawnErrorText(msg) }
  }
  const generationMs = Math.max(0, now() - t0)
  const ranUnsandboxed = res.ranUnsandboxed ? { ranUnsandboxed: true as const } : {}
  if (res.permissionDenied) {
    const detail = scrub((res.stderr || res.stdout || 'permission denied').trim()).slice(0, SNIPPET_CHARS)
    return { error: detail, spawned: false, permissionDenied: true }
  }
  if (res.spawnError) {
    const detail = scrub((res.stderr || res.stdout || 'spawn failed').trim()).slice(0, SNIPPET_CHARS)
    return { error: `${runner} failed to start: ${detail}`, spawned: false }
  }
  if (res.stdoutTruncated) {
    return { error: `${runner} output was truncated (>4 MiB); refusing incomplete output`, spawned: true, ...ranUnsandboxed }
  }
  if (res.exitCode !== 0) {
    const detail = scrub((res.stderr || res.stdout || '').trim()).slice(0, SNIPPET_CHARS)
    return { error: `${runner} exited with code ${res.exitCode}${detail ? ': ' + detail : ''}`, spawned: true, ...ranUnsandboxed }
  }
  if (res.stdout.trim() === '') {
    return { error: `${runner} returned empty output`, spawned: true, ...ranUnsandboxed }
  }
  const parsed = parseRunnerOutput(runner, res.stdout)
  if (parsed.error) {
    return { error: `${runner} error: ${scrub(parsed.error).slice(0, SNIPPET_CHARS)}`, spawned: true, ...ranUnsandboxed }
  }
  if (parsed.text.trim() === '') {
    return { error: `${runner} returned empty response`, spawned: true, ...ranUnsandboxed }
  }
  const out: CliRunnerOutcome = { text: scrub(parsed.text), steps: parsed.steps, generationMs, ...ranUnsandboxed }
  if (parsed.sessionId !== undefined) out.sessionId = scrub(parsed.sessionId)
  if (parsed.usage !== undefined) out.usage = parsed.usage
  return out
}
