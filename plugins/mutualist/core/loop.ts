import { MAX_REQUESTS } from './contract'
import type { AgentInput, Config, Deps, History, ToolOutcome, TurnResult } from './contract'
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
export async function runAgent(input: AgentInput, config: Config, deps: Deps): Promise<ToolOutcome> {
  const i = (input ?? {}) as unknown as Record<string, unknown>
  if (typeof i.prompt !== 'string' || i.prompt === '') return { deny: 'prompt must be a non-empty string' }
  for (const k of ['mutualist_id', 'model', 'cwd']) {
    if (i[k] !== undefined && typeof i[k] !== 'string') return { deny: k + ' must be a string' }
  }
  const id = input.mutualist_id ?? deps.newId()
  if (busy.has(id)) return { deny: 'mutualist_id ' + id + ' is busy with another call' }
  busy.add(id)
  try {
    return await turn(input, id, config, deps)
  } catch (err) {
    const t = String(err)
    return { deny: 'mutualist failed: ' + (config.apiKey ? t.split(config.apiKey).join('[redacted]') : t) }
  } finally {
    busy.delete(id)
  }
}

async function turn(input: AgentInput, id: string, config: Config, deps: Deps): Promise<ToolOutcome> {
  let history: History
  let saved = false
  if (input.mutualist_id !== undefined) {
    const r = await loadHistory(deps, id)
    if ('deny' in r) return r
    history = r.history
    saved = true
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
      model: input.model ?? config.model,
      cwd: input.cwd ?? deps.sessionCwd,
      messages: [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: input.prompt }],
    }
  }
  const save = async () => {
    await saveHistory(deps, id, history, config.apiKey)
    saved = true
  }
  const fail = (text: string): ToolOutcome => ({ deny: saved ? text + ' (mutualist_id ' + id + ')' : text })

  for (let n = 0; n < MAX_REQUESTS; n++) {
    if (deps.signal?.aborted) {
      await save()
      return fail('interrupted: the call was aborted, no further model request was sent')
    }
    const body = trimToFit({ model: history.model, messages: history.messages, tools: TOOL_SCHEMAS })
    if (!body) return fail('the conversation is too large to send to the model')
    history.messages = body.messages
    const r = await requestCompletion(config, body, deps)
    if ('error' in r) return fail(r.error)
    const msg = r.message
    history.messages.push(msg)
    if (!msg.tool_calls?.length) {
      await save()
      return done({ status: 'done', mutualist_id: id, result: msg.content ?? '' })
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
      history.messages.push({ role: 'tool', tool_call_id: call.id, content: truncateToolOutput(content) })
    }
    await save()
    if (question !== undefined) return done({ status: 'needs_input', mutualist_id: id, question })
  }
  return done({
    status: 'incomplete',
    mutualist_id: id,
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
