import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AssistantMessage } from '../../core/contract'

const here = dirname(fileURLToPath(import.meta.url))
export const PLUGIN_ROOT = resolve(here, '..', '..')
export const BIN_PATH = join(PLUGIN_ROOT, 'bin', 'mutualist')
export const STUB_KEY = 'mut06-stub-key-a1b2'

const CLEAR_EXACT = new Set([
  'CLAUDECODE',
  'CLAUDE_PLUGIN_ROOT',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_THREAD_ID',
  'CODEX_HOME',
  'PLUGIN_ROOT',
  'OPENCODE',
  'OPENCODE_PID',
  'PLUGIN_DATA',
  'JD_DATA',
  'XDG_DATA_HOME',
  'JUNK_DRAWER_RUNTIME',
  'XDG_CONFIG_HOME',
  'MUTUALIST_ENDPOINTS_FILE',
])

const CLEAR_PREFIXES = ['KIMI_', 'OPENCODE', 'ANTIGRAVITY_']

export function tempHome(): { root: string; home: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'mut06-node-'))
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  return {
    root,
    home,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

export function cleanEnv(
  home: string,
  extra?: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (CLEAR_EXACT.has(k)) continue
    if (CLEAR_PREFIXES.some(p => k.startsWith(p))) continue
    out[k] = v
  }
  out.HOME = home
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete out[k]
      else out[k] = v
    }
  }
  return out
}

export interface CliRunOpts {
  home?: string
  env?: Record<string, string | undefined>
  stdin?: string
  cwd?: string
  binPath?: string
}

export interface CliRunResult {
  stdout: string
  stderr: string
  exitCode: number
}

export async function runCli(args: string[], opts: CliRunOpts = {}): Promise<CliRunResult> {
  const owned = opts.home === undefined ? tempHome() : undefined
  const home = opts.home ?? owned!.home
  try {
    const env = cleanEnv(home, opts.env)
    const bin = opts.binPath ?? BIN_PATH
    return await new Promise<CliRunResult>((resolveRun, rejectRun) => {
      const child = spawn(bin, args, {
        env,
        cwd: opts.cwd ?? home,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const outChunks: Buffer[] = []
      const errChunks: Buffer[] = []
      child.stdout.on('data', (c: Buffer) => outChunks.push(c))
      child.stderr.on('data', (c: Buffer) => errChunks.push(c))
      child.on('error', rejectRun)
      child.on('close', code => {
        resolveRun({
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8'),
          exitCode: code ?? 1,
        })
      })
      if (opts.stdin !== undefined) child.stdin.write(opts.stdin)
      child.stdin.end()
    })
  } finally {
    owned?.cleanup()
  }
}

export interface RecordedRequest {
  method: string
  url: string
  headers: Record<string, string | string[] | undefined>
  bodyText: string
  bodyJson?: unknown
}

export type StubReplySpec =
  | { message: Omit<AssistantMessage, 'role'>; finishReason?: string; delayMs?: number }
  | { status: number; headers?: Record<string, string>; body: unknown; delayMs?: number }

export function msgReply(
  message: Omit<AssistantMessage, 'role'>,
  extra?: { finishReason?: string; delayMs?: number },
): StubReplySpec {
  return { message, ...extra }
}

export function toolCallReply(
  calls: [string, unknown][],
  extra?: { delayMs?: number },
): StubReplySpec {
  return msgReply(
    {
      content: null,
      tool_calls: calls.map(([name, args], i) => ({
        id: 'call' + (i + 1),
        type: 'function',
        function: {
          name,
          arguments: typeof args === 'string' ? args : JSON.stringify(args),
        },
      })),
    },
    extra,
  )
}

export interface StubServer {
  baseUrl: string
  requests: RecordedRequest[]
  chatRequests: RecordedRequest[]
  replies: StubReplySpec[]
  modelsStatus: number
  modelsBody: unknown
  close: () => Promise<void>
}

export async function startStub(initialReplies: StubReplySpec[] = []): Promise<StubServer> {
  const requests: RecordedRequest[] = []
  const chatRequests: RecordedRequest[] = []
  const replies = [...initialReplies]

  const stub: StubServer = {
    baseUrl: '',
    requests,
    chatRequests,
    replies,
    modelsStatus: 200,
    modelsBody: { data: [{ id: 'm', context_length: 32768 }] },
    close: async () => undefined,
  }

  const readReqBody = (req: IncomingMessage): Promise<string> =>
    new Promise((res, rej) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => res(Buffer.concat(chunks).toString('utf8')))
      req.on('error', rej)
    })

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const bodyText = await readReqBody(req)
    let bodyJson: unknown
    if (bodyText) {
      try { bodyJson = JSON.parse(bodyText) } catch { bodyJson = undefined }
    }
    const rec: RecordedRequest = {
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      headers: { ...req.headers },
      bodyText,
      ...(bodyJson !== undefined ? { bodyJson } : {}),
    }
    requests.push(rec)

    if ((req.url ?? '').endsWith('/models')) {
      const payload = typeof stub.modelsBody === 'string' ? stub.modelsBody : JSON.stringify(stub.modelsBody)
      res.writeHead(stub.modelsStatus, { 'content-type': 'application/json' })
      res.end(payload)
      return
    }

    if ((req.url ?? '').endsWith('/chat/completions')) {
      chatRequests.push(rec)
      const next = stub.replies.shift()
      if (!next) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'stub: no reply queued' } }))
        return
      }
      if (next.delayMs) {
        await new Promise(r => setTimeout(r, next.delayMs))
      }
      if ('status' in next) {
        res.writeHead(next.status, { 'content-type': 'application/json', ...(next.headers ?? {}) })
        res.end(typeof next.body === 'string' ? next.body : JSON.stringify(next.body))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          choices: [
            {
              index: 0,
              message: { role: 'assistant', ...next.message },
              finish_reason: next.finishReason ?? (next.message.tool_calls ? 'tool_calls' : 'stop'),
            },
          ],
        }),
      )
      return
    }

    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found')
  })

  await new Promise<void>((res, rej) => {
    server.once('error', rej)
    server.listen(0, '127.0.0.1', () => res())
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('unexpected server address')
  const url = new URL('http://localhost/v1')
  url.port = String(addr.port)
  stub.baseUrl = url.toString()

  stub.close = async () => {
    server.closeAllConnections?.()
    await new Promise<void>(res => server.close(() => res()))
  }
  return stub
}

export function listAllFiles(dir: string): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    for (const ent of readdirSync(d)) {
      const full = join(d, ent)
      const st = statSync(full)
      if (st.isDirectory()) walk(full)
      else out.push(full)
    }
  }
  walk(dir)
  return out.sort()
}

export function filesHoldingSecret(dir: string, secret: string): string[] {
  return listAllFiles(dir).filter(f => readFileSync(f, 'utf8').includes(secret))
}
