#!/usr/bin/env node
// Opt-in live baseline suite for mutualist (4 scenarios). Never run by `claude plugin test`.
// Usage:
//   MUTUALIST_LIVE=1 MUTUALIST_BASE_URL=http://localhost:4000/v1 MUTUALIST_MODEL=<model> node plugins/mutualist/scripts/live-baseline.mjs

import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

if (process.env.MUTUALIST_LIVE !== '1') {
  console.error('Refusing to run live baseline: set MUTUALIST_LIVE=1 to opt in.')
  process.exit(1)
}

const runner = (process.env.MUTUALIST_RUNNER || 'builtin').trim()
const baseUrl = (process.env.MUTUALIST_BASE_URL || '').trim()
const apiKey = (process.env.MUTUALIST_API_KEY || '').trim()
const model = (process.env.MUTUALIST_MODEL || '').trim()
const command = (process.env.MUTUALIST_COMMAND || '').trim() || undefined

if (!model || (runner === 'builtin' && !baseUrl)) {
  console.error('Missing required env vars: MUTUALIST_MODEL' + (runner === 'builtin' ? ' and MUTUALIST_BASE_URL (e.g. http://localhost:4000/v1)' : ''))
  process.exit(1)
}

// Register an in-process TypeScript loader for extensionless ./core/*.ts imports.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !specifier.endsWith('.ts') && !specifier.endsWith('.js') && !specifier.endsWith('.mjs')) {
      const parentDir = context.parentURL ? dirname(fileURLToPath(context.parentURL)) : process.cwd()
      const candidate = resolve(parentDir, specifier + '.ts')
      if (existsSync(candidate)) {
        return { url: pathToFileURL(candidate).href, shortCircuit: true }
      }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.endsWith('.ts')) {
      const source = readFileSync(fileURLToPath(url), 'utf8')
      return {
        format: 'module',
        source: stripTypeScriptTypes(source, { mode: 'transform', sourceUrl: url }),
        shortCircuit: true,
      }
    }
    return nextLoad(url, context)
  },
})

const scriptDir = dirname(realpathSync(fileURLToPath(import.meta.url)))
const pluginRoot = resolve(scriptDir, '..', '..', '..')
const { runAgent } = await import(pathToFileURL(join(pluginRoot, 'core', 'loop.ts')).href)

const execFileAsync = promisify(execFile)

function makeDeps(dataDir, sessionCwd) {
  return {
    async fetch(url, init) {
      const res = await fetch(url, {
        method: init.method,
        headers: init.headers,
        body: init.body,
        signal: AbortSignal.timeout(init.timeoutMs),
      })
      const headers = {}
      res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v })
      return { status: res.status, ok: res.ok, headers, text: await res.text() }
    },
    fetchStream(url, init) {
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), init.timeoutMs)
      let resolveResult
      let rejectResult
      const result = new Promise((res, rej) => { resolveResult = res; rejectResult = rej })
      result.catch(() => {})
      async function* chunks() {
        try {
          const res = await fetch(url, {
            method: init.method,
            headers: init.headers,
            body: init.body,
            signal: ac.signal,
          })
          const headers = {}
          res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v })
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
        }
      }
      const iter = chunks()
      return { [Symbol.asyncIterator]: () => iter[Symbol.asyncIterator](), result }
    },
    sleep: ms => new Promise(r => setTimeout(r, ms)),
    readFile: p => readFile(p, 'utf8'),
    async writeFile(p, text) {
      await mkdir(dirname(p), { recursive: true })
      await writeFile(p, text, 'utf8')
    },
    exec(cmd, opts) {
      return new Promise((resolveExec, rejectExec) => {
        const child = spawn('bash', ['-c', cmd], { cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'] })
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', d => { stdout += String(d) })
        child.stderr.on('data', d => { stderr += String(d) })
        const timer = setTimeout(() => { child.kill('SIGKILL'); rejectExec(new Error('timeout')) }, opts.timeoutMs)
        child.on('error', err => { clearTimeout(timer); rejectExec(err) })
        child.on('close', code => { clearTimeout(timer); resolveExec({ exitCode: code ?? 1, stdout, stderr }) })
      })
    },
    execArgv(argv, opts) {
      return new Promise((resolveExec, rejectExec) => {
        const child = spawn(argv[0], argv.slice(1), { cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'], shell: false })
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', d => { stdout += String(d) })
        child.stderr.on('data', d => { stderr += String(d) })
        const timer = setTimeout(() => { child.kill('SIGKILL'); rejectExec(new Error('timeout')) }, opts.timeoutMs)
        child.on('error', err => { clearTimeout(timer); rejectExec(err) })
        child.on('close', code => { clearTimeout(timer); resolveExec({ exitCode: code ?? 1, stdout, stderr }) })
      })
    },
    newId: () => randomUUID(),
    dataDir,
    sessionCwd,
  }
}

const workRoot = await mkdtemp(join(tmpdir(), 'mutualist-live-'))
const dataDir = join(workRoot, 'data')
const settings = { baseUrl, apiKey, model, runner, ...(command ? { command } : {}) }
const rows = []

function parseOutcome(out) {
  if ('deny' in out) throw new Error('Tool denied: ' + out.deny)
  return JSON.parse(out.result)
}

try {
  // 1. Knowledge
  {
    const cwd = join(workRoot, 's1')
    await mkdir(cwd, { recursive: true })
    const r = parseOutcome(await runAgent({ prompt: 'Compute 17 * 23 + 11. Reply with the integer only.', mode: 'read_only' }, settings, makeDeps(dataDir, cwd)))
    const ok = r.status === 'done' && String(r.result).includes('402')
    rows.push({ name: '1. Knowledge', ...r, ok })
  }

  // 2. Coding + unittest
  {
    const cwd = join(workRoot, 's2')
    await mkdir(cwd, { recursive: true })
    const r = parseOutcome(await runAgent({
      prompt: 'Create calc.py with add(a, b) and mul(a, b), plus test_calc.py using Python unittest covering both, and run python3 -m unittest to verify.',
      cwd,
    }, settings, makeDeps(dataDir, cwd)))
    const check = await execFileAsync('python3', ['-m', 'unittest', 'discover', '-s', cwd], { cwd }).then(() => true, () => false)
    rows.push({ name: '2. Coding + unittest', ...r, ok: r.status === 'done' && check })
  }

  // 3. Interactive ask_caller + 3 follow-ups
  {
    const cwd = join(workRoot, 's3')
    await mkdir(cwd, { recursive: true })
    const deps = makeDeps(dataDir, cwd)
    const answers = ['note.txt', 'hello-from-mutualist', 'yes, write it now']
    let res = parseOutcome(await runAgent({
      prompt: 'Before writing any file, use ask_caller 3 separate times in sequence: first ask for the filename, second ask for the exact text content, third ask for confirmation. After all 3 answers, write the file and confirm.',
      cwd,
    }, settings, deps))
    let turns = 0
    while (res.status === 'needs_input' && turns < answers.length) {
      res = parseOutcome(await runAgent({ prompt: answers[turns++], mutualist_id: res.mutualist_id, cwd }, settings, deps))
    }
    const content = await readFile(join(cwd, 'note.txt'), 'utf8').catch(() => '')
    rows.push({ name: '3. Interactive ask_caller + 3 follow-ups', ...res, ok: res.status === 'done' && content.includes('hello-from-mutualist') })
  }

  // 4. Shell HTTP server e2e + cleanup
  {
    const cwd = join(workRoot, 's4')
    await mkdir(cwd, { recursive: true })
    const r = parseOutcome(await runAgent({
      prompt: 'In one shell command, start a temporary Python HTTP server in the background on an ephemeral port (127.0.0.1:0) serving "ok" from this folder, fetch it with curl or python3, verify status 200, and kill the server with trap EXIT so nothing remains running.',
      cwd,
    }, settings, makeDeps(dataDir, cwd)))
    const psOut = await execFileAsync('pgrep', ['-f', cwd]).then(x => x.stdout.trim(), () => '')
    rows.push({ name: '4. Shell HTTP e2e + cleanup', ...r, ok: r.status === 'done' && psOut === '' })
  }

  console.log('| Scenario | Status | Runner | Endpoint | Model | Steps | Requests | Tokens (P/C/T) | Wall ms | First Token ms | Tok/s | Verified |')
  console.log('|---|---|---|---|---|---:|---:|---|---:|---:|---:|---|')
  for (const r of rows) {
    const u = r.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
    const t = r.timing || { wall_ms: 0 }
    console.log(
      `| ${r.name} | ${r.status} | ${r.runner} | ${r.endpoint} | ${r.model} | ${r.steps} | ${r.requests} | ` +
      `${u.prompt_tokens}/${u.completion_tokens}/${u.total_tokens} | ${t.wall_ms} | ${t.first_token_ms ?? '-'} | ${t.tokens_per_s ?? '-'} | ${r.ok ? 'PASS' : 'FAIL'} |`,
    )
  }
  if (rows.some(r => !r.ok)) process.exitCode = 1
} finally {
  await rm(workRoot, { recursive: true, force: true })
}
