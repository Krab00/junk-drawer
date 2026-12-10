import { ID_PATTERN, MAX_REQUESTS } from './contract'
import type { AgentInput, Deps, Endpoint, History, Settings, ToolOutcome, TurnResult } from './contract'
import { loadEndpoints, redact } from './endpoints'
import { loadHistory, saveHistory, trimToFit, truncateToolOutput } from './history'
import { requestCompletion } from './http'
import { runTool, TOOL_SCHEMAS } from './tools'

export const SYSTEM_PROMPT = [
  'You are a coding agent working for a calling agent, which gives you a task and reads your final reply.',
  'Tools: read_file, write_file, edit_file and shell work in your working directory; ask_caller sends one question to the calling agent.',
  'Do the task with the tools, then reply with a short final answer and no tool call.',
  'Use ask_caller only when you cannot proceed without an answer.',
].join(' ')

// Ids with a tool call in progress: a second call on one of them is refused.
const busy = new Set<string>()

const done = (r: TurnResult): ToolOutcome => ({ result: JSON.stringify(r) })

// One tool call: checks the input, loads or creates the history, runs the request / tool loop, saves the history.
// A new conversation tries the endpoints in order on its first request; a later turn stays on its recorded endpoint.
export async function runAgent(input: AgentInput, settings: Settings, deps: Deps): Promise<ToolOutcome> {
  const i = (input ?? {}) as unknown as Record<string, unknown>
  if (typeof i.prompt !== 'string' || i.prompt === '') return { deny: 'prompt must be a non-empty string' }
  for (const k of ['mutualist_id', 'model', 'cwd']) {
    if (i[k] !== undefined && typeof i[k] !== 'string') return { deny: k + ' must be a string' }
  }
  // Before anything reads a file (the endpoints file, the history).
  if (input.mutualist_id !== undefined && !ID_PATTERN.test(input.mutualist_id)) return { deny: 'invalid mutualist_id' }
  const id = input.mutualist_id ?? deps.newId()
  if (busy.has(id)) return { deny: 'mutualist_id ' + id + ' is busy with another call' }
  busy.add(id)
  // Every api_key of every endpoint, removed from whatever the call returns.
  const keys = [settings.apiKey.trim()] // a key is trimmed where it is loaded (loadEndpoints)
  try {
    const listed = await loadEndpoints(settings, deps)
    if ('endpoints' in listed) keys.push(...listed.endpoints.map(e => e.apiKey))
    const out = 'deny' in listed ? listed : await turn(input, id, listed.endpoints, keys, deps)
    return 'deny' in out ? { deny: redact(out.deny, keys) } : { result: redact(out.result, keys) }
  } catch (err) {
    return { deny: 'mutualist failed: ' + redact(String(err), keys) }
  } finally {
    busy.delete(id)
  }
}

async function turn(input: AgentInput, id: string, endpoints: Endpoint[], keys: string[], deps: Deps): Promise<ToolOutcome> {
  let history: History
  let saved = false
  // The endpoint of the conversation; undefined until a new conversation's first request is answered.
  let endpoint: Endpoint | undefined
  if (input.mutualist_id !== undefined) {
    const r = await loadHistory(deps, id)
    if ('deny' in r) return r
    history = r.history
    saved = true
    endpoint = endpoints.find(e => e.name === history.endpoint)
    if (!endpoint) return { deny: 'endpoint ' + history.endpoint + ' of mutualist_id ' + id + ' is no longer configured' }
    if (input.model !== undefined) history.model = input.model
    if (input.cwd !== undefined) history.cwd = input.cwd
    history.cwd ??= deps.sessionCwd
    if (history.pending_tool_call_id) {
      history.messages.push({ role: 'tool', tool_call_id: history.pending_tool_call_id, content: input.prompt })
      delete history.pending_tool_call_id
    } else {
      history.messages.push({ role: 'user', content: input.prompt })
    }
  } else {
    history = {
      endpoint: '',
      model: input.model ?? '',
      cwd: input.cwd ?? deps.sessionCwd,
      messages: [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: input.prompt }],
    }
  }
  const save = async () => {
    await saveHistory(deps, id, history, keys)
    saved = true
  }
  const fail = (text: string): ToolOutcome => ({ deny: saved ? text + ' (mutualist_id ' + id + ')' : text })

  for (let n = 0; n < MAX_REQUESTS; n++) {
    if (deps.signal?.aborted) {
      if (endpoint) await save() // a new conversation with no answered request leaves no file
      return fail('interrupted: the call was aborted, no further model request was sent')
    }
    const body = trimToFit({ model: history.model, messages: history.messages, tools: TOOL_SCHEMAS })
    if (!body) return fail('the conversation is too large to send to the model')
    history.messages = body.messages
    let r: Awaited<ReturnType<typeof requestCompletion>>
    if (endpoint) {
      r = await requestCompletion(endpoint, { ...body, model: history.model }, deps, keys)
      if ('error' in r) {
        if (deps.signal?.aborted) return fail(r.error)
        return fail('endpoint ' + endpoint.name + ' failed: ' + r.error + '. This conversation stays on ' + endpoint.name +
          '; a new conversation (no mutualist_id) tries the next endpoint')
      }
    } else {
      // A new conversation: the first endpoint that answers serves it; the model input replaces each one's model.
      const failures: string[] = []
      r = { error: '' }
      for (const e of endpoints) {
        const model = input.model ?? e.model
        r = await requestCompletion(e, { ...body, model }, deps, keys)
        if (!('error' in r)) {
          endpoint = e
          history.endpoint = e.name
          history.model = model
          break
        }
        if (deps.signal?.aborted) return fail(r.error)
        failures.push(e.name + ': ' + r.error)
      }
      if ('error' in r) return fail('every endpoint failed: ' + failures.join('; '))
    }
    const msg = r.message
    history.messages.push(msg)
    if (!msg.tool_calls?.length) {
      await save()
      return done({ status: 'done', mutualist_id: id, endpoint: history.endpoint, result: msg.content ?? '' })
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
        try {
          content = await runTool(call, history.cwd, deps)
        } catch (err) {
          content = 'error: ' + String(err)
        }
      }
      // Keys are removed before the cut: a key across it would leave a fragment that no later redaction finds.
      history.messages.push({ role: 'tool', tool_call_id: call.id, content: truncateToolOutput(redact(content, keys)) })
    }
    await save()
    if (question !== undefined) return done({ status: 'needs_input', mutualist_id: id, endpoint: history.endpoint, question })
  }
  return done({
    status: 'incomplete',
    mutualist_id: id,
    endpoint: history.endpoint,
    result: 'stopped after ' + MAX_REQUESTS + ' model requests without a final reply; call again with this mutualist_id to continue',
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
