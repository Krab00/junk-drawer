// In-memory Deps for the core tests: no network, no process, no disk.
import { expect } from 'claude-code/testing'
import type { AssistantMessage, Deps, ExecResult, FetchInit, FsDirEntry, FsStat, HttpResponse } from '../core/contract'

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

const utf8Len = (s: string) => new TextEncoder().encode(s).length
const normTreePath = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') : p)

export function fakeTree(opts?: {
  links?: Map<string, string>
  badDirs?: Set<string>
  refused?: Set<string>
}): Fake {
  const f = fakeDeps()
  const links = opts?.links ?? new Map<string, string>()
  const badDirs = opts?.badDirs ?? new Set<string>()
  const refused = opts?.refused ?? new Set<string>()

  const isFolder = (raw: string): boolean => {
    const d = normTreePath(raw)
    if (d === '/' || d === '/work') return true
    const prefix = d + '/'
    for (const k of f.files.keys()) if (k.startsWith(prefix)) return true
    for (const k of links.keys()) if (k.startsWith(prefix)) return true
    for (const k of badDirs) {
      const nb = normTreePath(k)
      if (nb === d || nb.startsWith(prefix)) return true
    }
    return false
  }

  const resolveViaLinks = (raw: string): string | undefined => {
    let cur = normTreePath(raw)
    for (let hop = 0; hop < 20; hop++) {
      if (links.has(cur)) {
        cur = normTreePath(links.get(cur)!)
        continue
      }
      let replaced = false
      for (const [lk, target] of links.entries()) {
        const nl = normTreePath(lk)
        if (cur.startsWith(nl + '/')) {
          const base = normTreePath(target)
          const rest = cur.slice(nl.length + 1)
          cur = base === '/' ? '/' + rest : base + '/' + rest
          replaced = true
          break
        }
      }
      if (!replaced) return cur
    }
    return undefined
  }

  f.deps.listDir = async dir => {
    const d = normTreePath(dir)
    if (badDirs.has(d) || !isFolder(d)) throw new Error('ENOENT: ' + dir)
    const prefix = d === '/' ? '/' : d + '/'
    const children = new Map<string, FsDirEntry>()
    for (const [k, text] of f.files.entries()) {
      if (!k.startsWith(prefix)) continue
      const rest = k.slice(prefix.length)
      if (!rest) continue
      const slash = rest.indexOf('/')
      if (slash === -1) {
        if (!links.has(k)) {
          children.set(rest, { name: rest, kind: 'file', size: utf8Len(text), mtimeMs: 1, isLink: false })
        }
      } else {
        const name = rest.slice(0, slash)
        if (!links.has(prefix + name) && !children.has(name)) {
          children.set(name, { name, kind: 'dir', size: 0, mtimeMs: 1, isLink: false })
        }
      }
    }
    for (const [lk] of links.entries()) {
      if (!lk.startsWith(prefix)) continue
      const rest = lk.slice(prefix.length)
      if (!rest) continue
      const slash = rest.indexOf('/')
      if (slash === -1) {
        const resolved = resolveViaLinks(lk)
        const kind: FsDirEntry['kind'] = resolved !== undefined && f.files.has(resolved)
          ? 'file'
          : resolved !== undefined && isFolder(resolved)
            ? 'dir'
            : 'other'
        children.set(rest, { name: rest, kind, size: 0, mtimeMs: 1, isLink: true })
      } else {
        const name = rest.slice(0, slash)
        if (!links.has(prefix + name) && !children.has(name)) {
          children.set(name, { name, kind: 'dir', size: 0, mtimeMs: 1, isLink: false })
        }
      }
    }
    for (const bd of badDirs) {
      const nb = normTreePath(bd)
      if (!nb.startsWith(prefix)) continue
      const rest = nb.slice(prefix.length)
      if (!rest) continue
      const name = rest.split('/')[0]!
      if (!links.has(prefix + name) && !children.has(name)) {
        children.set(name, { name, kind: 'dir', size: 0, mtimeMs: 1, isLink: false })
      }
    }
    return [...children.values()]
  }

  f.deps.statFile = async (path, _opts) => {
    const p = normTreePath(path)
    if (refused.has(p)) return { kind: 'other', size: 0, mtimeMs: 0, isLink: true }
    const target = resolveViaLinks(p)
    if (target === undefined) throw new Error('ENOENT: ' + path)
    if (refused.has(target)) return { kind: 'other', size: 0, mtimeMs: 0, isLink: true }
    const text = f.files.get(target)
    if (text !== undefined) {
      return { kind: 'file', size: utf8Len(text), mtimeMs: 1, isLink: false, realPath: target }
    }
    if (isFolder(target)) {
      return { kind: 'dir', size: 0, mtimeMs: 1, isLink: false, realPath: target }
    }
    throw new Error('ENOENT: ' + path)
  }

  f.deps.realPath = async path => {
    const p = normTreePath(path)
    const viaLink = resolveViaLinks(p)
    if (viaLink !== undefined && viaLink !== p) return viaLink
    if (f.files.has(p) || isFolder(p)) return p
    return undefined
  }

  return f
}

export function noHostWords(text: string): void {
  for (const term of ['/config', 'pluginConfigs', '--plugin-dir', 'mcp__mutualist__']) {
    expect(text).not.toContain(term)
  }
}
