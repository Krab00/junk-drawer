import { spawn } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import type { Stats } from 'node:fs'
import { access, chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { AgentMode, Deps, ExecResult, FetchInit, FetchStreamResult, FsDirEntry, FsStat, HttpResponse } from '../../core/contract'
import { discoverContextTokens } from '../../core/endpoints'
import { isWithinRoot, realPathOf } from '../../core/tools'
import { runnerRefusal, shellRefusal } from './policy'
import type { Policy } from './policy'
import { buildSandboxCommand, isSandboxWrapperExecError, probeSandbox, scrubEnv } from './sandbox'
import type { SandboxProbeResult } from './sandbox'

const MAX_EXEC_STREAM_BYTES = 4 * 1024 * 1024 // 4 MiB per stream (core/runners.ts limit)

const kindOfStat = (st: Stats): FsStat['kind'] =>
  st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other'

export async function statFileNode(p: string, opts?: { resolve?: boolean }): Promise<FsStat> {
  const lst = await lstat(p)
  const isLink = lst.isSymbolicLink()
  if (!isLink) {
    const out: FsStat = {
      kind: kindOfStat(lst),
      size: lst.size,
      mtimeMs: lst.mtimeMs,
      isLink: false,
    }
    if (opts?.resolve) out.realPath = await realpath(p)
    return out
  }
  try {
    const st = await stat(p)
    const out: FsStat = {
      kind: kindOfStat(st),
      size: st.size,
      mtimeMs: st.mtimeMs,
      isLink: true,
    }
    if (opts?.resolve) out.realPath = await realpath(p)
    return out
  } catch {
    return {
      kind: kindOfStat(lst),
      size: lst.size,
      mtimeMs: lst.mtimeMs,
      isLink: true,
    }
  }
}

export async function fileExistsNode(p: string): Promise<boolean> {
  try {
    await stat(p)
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false
    throw err
  }
}

export async function listDirNode(p: string): Promise<FsDirEntry[]> {
  const names = await readdir(p)
  const out: FsDirEntry[] = []
  for (const name of names) {
    try {
      const st = await lstat(join(p, name))
      out.push({
        name,
        kind: kindOfStat(st),
        size: st.size,
        mtimeMs: st.mtimeMs,
        isLink: st.isSymbolicLink(),
      })
    } catch {
      // entry vanished between readdir and lstat
    }
  }
  return out
}

export async function removeFileNode(p: string): Promise<void> {
  const st = await lstat(p)
  if (st.isDirectory()) await rmdir(p)
  else await rm(p)
}

function collectBounded(
  stream: NodeJS.ReadableStream,
  state: { chunks: Buffer[]; bytes: number; truncated: boolean },
): void {
  stream.on('data', (chunk: Buffer | string) => {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    if (state.truncated) return
    const left = MAX_EXEC_STREAM_BYTES - state.bytes
    if (buf.length > left) {
      if (left > 0) {
        state.chunks.push(buf.subarray(0, left))
        state.bytes += left
      }
      state.truncated = true
      return
    }
    state.chunks.push(buf)
    state.bytes += buf.length
  })
}

function spawnBounded(
  cmd: string,
  args: string[],
  opts: {
    cwd: string
    timeoutMs: number
    signal: AbortSignal
    rejectOnSpawnError: boolean
    env?: Record<string, string>
    stdin?: string // written to the child's standard input, then closed (repo hooks)
    killGroup?: boolean // run in its own process group and kill the whole group on a timeout or an abort (repo hooks)
  },
): Promise<ExecResult> {
  if (opts.signal.aborted) {
    return opts.rejectOnSpawnError
      ? Promise.reject(new Error('aborted'))
      : Promise.resolve({ exitCode: -1, stdout: '', stderr: 'aborted', spawnError: true })
  }
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? scrubEnv(process.env),
      stdio: [opts.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      shell: false,
      ...(opts.killGroup ? { detached: true } : {}),
    })
    const killChild = () => {
      try {
        if (opts.killGroup && child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
        else child.kill('SIGKILL')
      } catch { /* ignore */ }
    }
    if (opts.stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => { /* the hook may exit without reading its input */ })
      child.stdin.end(opts.stdin)
    }
    const outState = { chunks: [] as Buffer[], bytes: 0, truncated: false }
    const errState = { chunks: [] as Buffer[], bytes: 0, truncated: false }
    if (child.stdout) collectBounded(child.stdout, outState)
    if (child.stderr) collectBounded(child.stderr, errState)

    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      killChild()
      reject(new Error('aborted'))
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      opts.signal.removeEventListener('abort', onAbort)
      killChild()
      reject(new Error('timeout'))
    }, opts.timeoutMs)

    const cleanup = () => {
      clearTimeout(timer)
      opts.signal.removeEventListener('abort', onAbort)
    }

    opts.signal.addEventListener('abort', onAbort, { once: true })
    child.on('error', err => {
      if (settled) return
      settled = true
      cleanup()
      if (opts.rejectOnSpawnError) {
        reject(err)
      } else {
        resolve({
          exitCode: -1,
          stdout: '',
          stderr: err instanceof Error ? err.message : String(err),
          spawnError: true,
        })
      }
    })
    child.on('close', code => {
      if (settled) return
      settled = true
      cleanup()
      resolve({
        exitCode: code ?? 1,
        stdout: Buffer.concat(outState.chunks).toString('utf8'),
        stderr: Buffer.concat(errState.chunks).toString('utf8'),
        ...(outState.truncated ? { stdoutTruncated: true } : {}),
        ...(errState.truncated ? { stderrTruncated: true } : {}),
      })
    })
  })
}

async function checkExecutableForExecArgv(
  cmd: string,
  cwd: string,
  pathEnv: string | undefined,
): Promise<ExecResult | undefined> {
  if (!cmd || cmd.includes('\0')) {
    return { exitCode: -1, stdout: '', stderr: `spawn ${cmd} ENOENT`, spawnError: true }
  }
  const inspectCandidate = async (candidate: string): Promise<'ok' | 'ENOENT' | 'EACCES' | 'EISDIR' | 'ENOTDIR'> => {
    try {
      const st = await stat(candidate)
      if (st.isDirectory()) return 'EISDIR'
      await access(candidate, fsConstants.X_OK)
      return 'ok'
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'EACCES') return 'EACCES'
      if (code === 'ENOTDIR') return 'ENOTDIR'
      return 'ENOENT'
    }
  }
  if (cmd.includes('/')) {
    const status = await inspectCandidate(resolve(cwd, cmd))
    if (status === 'ok') return undefined
    return { exitCode: -1, stdout: '', stderr: `spawn ${cmd} ${status}`, spawnError: true }
  }
  const dirs = (pathEnv !== undefined ? pathEnv : '/usr/bin:/bin').split(':')
  let sawAccessErr = false
  for (const dir of dirs) {
    const candidate = resolve(dir || cwd, cmd)
    const status = await inspectCandidate(candidate)
    if (status === 'ok') return undefined
    if (status === 'EACCES') sawAccessErr = true
  }
  const code = sawAccessErr ? 'EACCES' : 'ENOENT'
  return { exitCode: -1, stdout: '', stderr: `spawn ${cmd} ${code}`, spawnError: true }
}

async function runWithSandbox(
  cmd: string,
  args: readonly string[],
  opts: {
    cwd: string
    timeoutMs: number
    signal: AbortSignal
    rejectOnSpawnError: boolean
    backend: 'bwrap' | 'seatbelt'
    writeRoot?: string
    home?: string
    secretPaths: readonly string[]
    stdin?: string
    extraEnv?: Record<string, string>
    killGroup?: boolean
  },
): Promise<ExecResult> {
  const baseEnv = scrubEnv(process.env)
  if (!opts.rejectOnSpawnError) {
    const preErr = await checkExecutableForExecArgv(cmd, opts.cwd, baseEnv.PATH)
    if (preErr) return preErr
  }
  const rawTmpDir = await mkdtemp(join(tmpdir(), 'mutualist-sbx-'))
  const tmpDir = await realpath(rawTmpDir).catch(() => rawTmpDir)
  try {
    const wrapped = buildSandboxCommand(opts.backend, {
      cmd,
      args,
      cwd: opts.cwd,
      tmpDir,
      ...(opts.writeRoot !== undefined ? { writeRoot: opts.writeRoot } : {}),
      ...(opts.home !== undefined ? { home: opts.home } : {}),
      secretPaths: opts.secretPaths,
    })
    const env: Record<string, string> = {
      ...baseEnv,
      ...(opts.extraEnv ?? {}),
      TMPDIR: tmpDir,
      TMP: tmpDir,
      TEMP: tmpDir,
    }
    const res = await spawnBounded(wrapped.cmd, wrapped.args, {
      cwd: opts.cwd,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      rejectOnSpawnError: opts.rejectOnSpawnError,
      env,
      ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
      ...(opts.killGroup ? { killGroup: true } : {}),
    })
    if (!opts.rejectOnSpawnError && !res.spawnError && isSandboxWrapperExecError(opts.backend, res)) {
      return {
        exitCode: -1,
        stdout: '',
        stderr: res.stderr,
        spawnError: true,
      }
    }
    return res
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

export function makeNodeDeps(opts: {
  dataDir: string
  configDir?: string
  home?: string
  readDenyRoots: string[]
  sessionCwd: string
  writeRoot?: string
  mode?: AgentMode
  policy: Policy
  newId: () => string
  signal: AbortSignal
  sandboxProbe?: () => SandboxProbeResult
}): Deps {
  const headersToObject = (h: Headers): Record<string, string> => {
    const headers: Record<string, string> = {}
    h.forEach((v, k) => { headers[k.toLowerCase()] = v })
    return headers
  }

  const nodeFetch = async (url: string, init: FetchInit): Promise<HttpResponse> => {
    const res = await fetch(url, {
      method: init.method,
      headers: init.headers,
      ...(init.method !== 'GET' && init.body !== undefined ? { body: init.body } : {}),
      signal: AbortSignal.any([AbortSignal.timeout(init.timeoutMs), opts.signal]),
    })
    return { status: res.status, ok: res.ok, headers: headersToObject(res.headers), text: await res.text() }
  }

  const fetchStream = (url: string, init: FetchInit): FetchStreamResult => {
    const ac = new AbortController()
    const onAbort = () => ac.abort(opts.signal.reason)
    if (opts.signal.aborted) ac.abort(opts.signal.reason)
    else opts.signal.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => ac.abort(), init.timeoutMs)

    let resolveResult!: (r: HttpResponse) => void
    let rejectResult!: (e: unknown) => void
    const result = new Promise<HttpResponse>((res, rej) => {
      resolveResult = res
      rejectResult = rej
    })
    result.catch(() => {})

    async function* chunks(): AsyncIterable<string> {
      try {
        const res = await fetch(url, {
          method: init.method,
          headers: init.headers,
          ...(init.method !== 'GET' && init.body !== undefined ? { body: init.body } : {}),
          signal: ac.signal,
        })
        const headers = headersToObject(res.headers)
        if (res.body) {
          const reader = res.body.getReader()
          const dec = new TextDecoder()
          while (true) {
            const { value, done } = await reader.read()
            if (done) break
            const text = dec.decode(value, { stream: true })
            if (text) yield text
          }
          const tail = dec.decode()
          if (tail) yield tail
        }
        resolveResult({ status: res.status, ok: res.ok, headers, text: '' })
      } catch (err) {
        rejectResult(err)
        throw err
      } finally {
        clearTimeout(timer)
        opts.signal.removeEventListener('abort', onAbort)
      }
    }

    const iter = chunks()
    return {
      [Symbol.asyncIterator]: () => iter[Symbol.asyncIterator](),
      result,
    }
  }

  const refusal = shellRefusal(opts.policy)
  const getProbe = opts.sandboxProbe ?? (() => probeSandbox())
  const effectiveWriteRoot = opts.writeRoot ?? (opts.mode === 'write' ? opts.policy.writeRoot : undefined)
  const sandboxHome =
    opts.home ?? (typeof process.env.HOME === 'string' && process.env.HOME.startsWith('/') ? process.env.HOME : undefined)

  return {
    fetch: nodeFetch,
    fetchStream,
    sleep(ms: number) {
      if (opts.signal.aborted) return Promise.resolve()
      return new Promise<void>(resolve => {
        const onAbort = () => {
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          opts.signal.removeEventListener('abort', onAbort)
          resolve()
        }, ms)
        opts.signal.addEventListener('abort', onAbort, { once: true })
      })
    },
    readFile: p => readFile(p, 'utf8'),
    async writeFile(p: string, text: string, writeOpts?: { mode?: number }) {
      const isHostOwned = isWithinRoot(p, opts.dataDir) || (opts.configDir !== undefined && isWithinRoot(p, opts.configDir))
      const mode = isHostOwned ? 0o600 : writeOpts?.mode
      if (mode !== undefined) {
        await mkdir(dirname(p), { recursive: true, mode: 0o700 })
        await writeFile(p, text, { encoding: 'utf8', mode })
        await chmod(p, mode)
      } else {
        await mkdir(dirname(p), { recursive: true })
        await writeFile(p, text, 'utf8')
      }
    },
    fileExists: fileExistsNode,
    endpointsFileExists: p => stat(p).then(() => true, () => false),
    statFile: statFileNode,
    realPath: p => realPathOf(statFileNode, opts.sessionCwd, p),
    listDir: listDirNode,
    removeFile: removeFileNode,
    renameFile: (from, to) => rename(from, to),
    async exec(cmd, execOpts) {
      const probe = getProbe()
      if (probe.available && probe.backend !== 'none') {
        return await runWithSandbox('bash', ['-c', cmd], {
          cwd: execOpts.cwd,
          timeoutMs: execOpts.timeoutMs,
          signal: opts.signal,
          rejectOnSpawnError: true,
          backend: probe.backend,
          ...(effectiveWriteRoot !== undefined ? { writeRoot: effectiveWriteRoot } : {}),
          ...(sandboxHome !== undefined ? { home: sandboxHome } : {}),
          secretPaths: opts.readDenyRoots,
        })
      }
      if (opts.policy.allowUnsandboxedShell !== true) {
        const reason = probe.reason ?? 'OS sandbox is unavailable'
        const hint = probe.backend === 'seatbelt' ? 'enable sandbox-exec' : 'install/enable bwrap'
        throw new Error(
          `sandbox_unavailable: ${reason} (${hint} or set "allow_unsandboxed_shell": true in ${opts.policy.configPath})`,
        )
      }
      const res = await spawnBounded('bash', ['-c', cmd], {
        cwd: execOpts.cwd,
        timeoutMs: execOpts.timeoutMs,
        signal: opts.signal,
        rejectOnSpawnError: true,
        env: scrubEnv(process.env),
      })
      return { ...res, ranUnsandboxed: true }
    },
    ...(refusal !== undefined ? { shellRefusal: refusal } : {}),
    // Repo hooks: the same sandbox and fail-closed rules as exec; stdin from the core; the environment is the scrubbed
    // allowlist plus CLAUDE_PROJECT_DIR (never an api key). A timeout kills the whole process group.
    async execHook(cmd, hookOpts) {
      if (refusal !== undefined) throw new Error(refusal)
      const probe = getProbe()
      try {
        if (probe.available && probe.backend !== 'none') {
          return await runWithSandbox('bash', ['-c', cmd], {
            cwd: hookOpts.cwd,
            timeoutMs: hookOpts.timeoutMs,
            signal: opts.signal,
            rejectOnSpawnError: true,
            backend: probe.backend,
            ...(effectiveWriteRoot !== undefined ? { writeRoot: effectiveWriteRoot } : {}),
            ...(sandboxHome !== undefined ? { home: sandboxHome } : {}),
            secretPaths: opts.readDenyRoots,
            stdin: hookOpts.stdin,
            extraEnv: hookOpts.env,
            killGroup: true,
          })
        }
        if (opts.policy.allowUnsandboxedShell !== true) {
          const reason = probe.reason ?? 'OS sandbox is unavailable'
          const hint = probe.backend === 'seatbelt' ? 'enable sandbox-exec' : 'install/enable bwrap'
          throw new Error(
            `sandbox_unavailable: ${reason} (${hint} or set "allow_unsandboxed_shell": true in ${opts.policy.configPath})`,
          )
        }
        const res = await spawnBounded('bash', ['-c', cmd], {
          cwd: hookOpts.cwd,
          timeoutMs: hookOpts.timeoutMs,
          signal: opts.signal,
          rejectOnSpawnError: true,
          env: { ...scrubEnv(process.env), ...hookOpts.env },
          stdin: hookOpts.stdin,
          killGroup: true,
        })
        return { ...res, ranUnsandboxed: true }
      } catch (err) {
        if (err instanceof Error && err.message === 'timeout') {
          return { exitCode: -1, stdout: '', stderr: 'timeout', timedOut: true }
        }
        throw err
      }
    },
    askHooksPermission: async () =>
      opts.policy.allowShell
        ? { allowed: true }
        : { allowed: false, reason: `shell commands are off ("allow_shell" in ${opts.policy.configPath})` },
    async execArgv(argv, execOpts) {
      if (argv.length === 0) {
        return { exitCode: -1, stdout: '', stderr: 'empty argv', spawnError: true }
      }
      const probe = getProbe()
      if (probe.available && probe.backend !== 'none') {
        const runnerWriteRoot = execOpts.mode === 'write' ? (opts.writeRoot ?? opts.policy.writeRoot) : undefined
        return await runWithSandbox(argv[0]!, argv.slice(1), {
          cwd: execOpts.cwd,
          timeoutMs: execOpts.timeoutMs,
          signal: opts.signal,
          rejectOnSpawnError: false,
          backend: probe.backend,
          ...(runnerWriteRoot !== undefined ? { writeRoot: runnerWriteRoot } : {}),
          ...(sandboxHome !== undefined ? { home: sandboxHome } : {}),
          secretPaths: opts.readDenyRoots,
        })
      }
      const allowUnsandboxed = opts.policy.allowUnsandboxedRunners === true || execOpts.allowUnsandboxed === true
      if (!allowUnsandboxed) {
        const reason = probe.reason ?? 'OS sandbox is unavailable'
        const hint = probe.backend === 'seatbelt' ? 'enable sandbox-exec' : 'install/enable bwrap'
        return {
          exitCode: -1,
          stdout: '',
          stderr: `sandbox_unavailable: ${reason} (${hint} or set "allow_unsandboxed_runners": true in ${opts.policy.configPath})`,
          spawnError: true,
          sandboxUnavailable: true,
        }
      }
      const res = await spawnBounded(argv[0]!, argv.slice(1), {
        cwd: execOpts.cwd,
        timeoutMs: execOpts.timeoutMs,
        signal: opts.signal,
        rejectOnSpawnError: false,
        env: scrubEnv(process.env),
      })
      return { ...res, ranUnsandboxed: true }
    },
    readDenyRoots: opts.readDenyRoots,
    ...(sandboxHome ? { homeDir: sandboxHome } : {}),
    checkRunnerPermission: async runner => runnerRefusal(opts.policy, runner),
    discoverContextTokens: ep => discoverContextTokens({ fetch: nodeFetch }, async () => Date.now(), ep),
    newId: opts.newId,
    dataDir: opts.dataDir,
    sessionCwd: opts.sessionCwd,
    signal: opts.signal,
    now: () => Date.now(),
    envContext: {
      os: process.platform === 'darwin' ? 'macos' : process.platform,
      date: new Date().toISOString().slice(0, 10),
    },
  }
}
