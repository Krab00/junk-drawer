// In-memory Deps for the core tests: no network, no process, no disk.
import type { AssistantMessage, Deps, ExecResult, FetchInit, HttpResponse } from '../core/contract'

export interface Fake {
  deps: Deps
  files: Map<string, string> // absolute path -> text
  requests: { url: string; init: FetchInit }[]
  replies: (HttpResponse | Error)[] // answered in order by fetch; an Error makes fetch reject
  execs: { command: string; cwd: string; timeoutMs: number }[]
  sleeps: number[]
  abort(): void
}

const renamesMap = new WeakMap<Deps, { from: string; to: string }[]>()
export const renamesOf = (f: Fake): { from: string; to: string }[] => renamesMap.get(f.deps) ?? []

export function fakeDeps(exec?: (command: string, cwd: string, timeoutMs: number) => ExecResult | Error): Fake {
  const files = new Map<string, string>()
  const requests: Fake['requests'] = []
  const replies: Fake['replies'] = []
  const execs: Fake['execs'] = []
  const sleeps: number[] = []
  const signal = { aborted: false }
  let ids = 0
  const renames: { from: string; to: string }[] = []
  const deps: Deps = {
    async fetch(url, init) {
      requests.push({ url, init })
      const r = replies.shift()
      if (!r) throw new Error('fake fetch: no reply queued')
      if (r instanceof Error) throw r
      return r
    },
    async sleep(ms) { sleeps.push(ms) },
    async readFile(path) {
      const t = files.get(path)
      if (t === undefined) throw new Error('ENOENT: ' + path)
      return t
    },
    async writeFile(path, text) { files.set(path, text) },
    async renameFile(from, to) {
      const t = files.get(from)
      if (t === undefined) throw new Error('ENOENT: ' + from)
      files.delete(from)
      files.set(to, t)
      renames.push({ from, to })
    },
    async exec(command, opts) {
      execs.push({ command, cwd: opts.cwd, timeoutMs: opts.timeoutMs })
      const r = exec ? exec(command, opts.cwd, opts.timeoutMs) : { exitCode: 0, stdout: '', stderr: '' }
      if (r instanceof Error) throw r
      return r
    },
    newId: () => 'id' + ++ids,
    dataDir: '/data',
    sessionCwd: '/work',
    signal,
  }
  renamesMap.set(deps, renames)
  return { deps, files, requests, replies, execs, sleeps, abort: () => { signal.aborted = true } }
}

// A 200 chat/completions response holding one assistant message.
export function reply(message: Omit<AssistantMessage, 'role'>): HttpResponse {
  return { status: 200, ok: true, headers: { 'content-type': 'application/json' }, text: JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', ...message } }] }) }
}

// A reply that asks for tool calls: calls = [name, argumentsObjectOrRawString][]; ids are call1, call2, ...
export function toolReply(calls: [string, unknown][]): HttpResponse {
  return reply({
    content: null,
    tool_calls: calls.map(([name, args], i) => ({ id: 'call' + (i + 1), type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } })),
  })
}

export function status(code: number, headers: Record<string, string> = {}, text = ''): HttpResponse {
  return { status: code, ok: code >= 200 && code < 300, headers, text }
}
