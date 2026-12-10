import type { Register, ToolCallArgs } from 'claude-code'
import { INPUT_SCHEMA } from '../../core/contract'
import type { AgentInput, Deps, RunnerKind, Settings } from '../../core/contract'
import { buildToolDescription, loadEndpoints, redact, validateBaseUrl } from '../../core/endpoints'
import { runAgent } from '../../core/loop'

// Claude Code adapter: registers the Agent tool and serves its calls with the core loop over $.
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))
const normDir = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') : p)

function decodeBase64Utf8(b64: string): string {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new TextDecoder().decode(bytes)
}

export const register: Register = (on, options) => {
  const str = (v: unknown) => (v ? String(v) : '')
  const runnerOpt = str(options.runner)
  const config: Settings = {
    baseUrl: str(options.base_url),
    apiKey: str(options.api_key).trim(),
    model: str(options.model),
    endpointsFile: str(options.endpoints_file),
    ...(runnerOpt ? { runner: runnerOpt as RunnerKind } : {}),
  }

  on('config.set', { key: 'mutualist.base_url' }, (_$, e, next) => {
    if (typeof e.value === 'string' && e.value !== '' && !validateBaseUrl(e.value)) {
      return { deny: 'mutualist: base_url must start with http:// or https://' }
    }
    return next(e)
  }).catch((_$, e, next) => (next.called ? next(e) : { deny: 'mutualist: invalid base_url' }))

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    const listed = await loadEndpoints(config, { readFile: (p: string) => $.fs.read(p) } as Deps)
      .catch((err: unknown) => ({ deny: message(err) }))
    await $.tool.register({
      name: 'Agent', // TOOL_NAME, spelled as a literal for validate
      description: buildToolDescription(config, listed, true),
      isDeferred: false,
      isDestructive: true,
      runsCode: true,
      inputSchema: INPUT_SCHEMA,
    })
    return started
  })

  on('tool.run', { tool: 'mcp__mutualist__Agent' }, async ($, e, next) => {
    try {
      const dataDir = (await $.process.hookEnv()).CLAUDE_PLUGIN_DATA
      if (!dataDir) return { deny: 'mutualist: CLAUDE_PLUGIN_DATA is not set' }
      const signal = next.signal
      const sessionCwd = await $.session.cwd()
      const { prompt, mutualist_id, model, cwd, mode, reasoning, max_output_tokens } = e as unknown as AgentInput
      const effectiveCwd = typeof cwd === 'string' && cwd !== ''
        ? (cwd.startsWith('/') ? cwd : (normDir(sessionCwd) === '/' ? '' : normDir(sessionCwd)) + '/' + cwd)
        : sessionCwd

      const listedTools = await $.tool.list().catch(() => undefined)
      const hostTools = listedTools && listedTools.length > 0 ? listedTools.map(t => t.name) : undefined

      const deps: Deps = {
        fetch: async (url, init) => {
          const r = await $.http.fetch(url, init)
          return { status: r.status, ok: r.ok, headers: r.headers, text: r.text }
        },
        fetchStream: (url, init) => {
          const stream = $.http.stream(url, init, { signal })
          const resultPromise = stream.result.then(r => ({ status: r.status, ok: r.ok, headers: r.headers, text: r.text }))
          resultPromise.catch(() => {})
          async function* chunks(): AsyncIterable<string> {
            for await (const chunk of stream) {
              if (chunk.text !== undefined) yield chunk.text
              else if (chunk.base64 !== undefined) yield decodeBase64Utf8(chunk.base64)
            }
          }
          const iter = chunks()
          return {
            [Symbol.asyncIterator]: () => iter[Symbol.asyncIterator](),
            result: resultPromise,
          }
        },
        // An abort ends the wait; the core then sees signal.aborted and sends nothing more.
        sleep: ms => $.clock.sleep(ms, { signal }).catch(err => { if (!signal.aborted) throw err }),
        readFile: path => $.fs.read(path),
        writeFile: (path, text) => $.fs.write(path, text), // creates missing folders
        exec: async (command, opts) => {
          // No sandbox: the agent's commands need the network (gh). Rejects on timeout.
          const r = await $.process.run(['bash', '-c', command], { cwd: opts.cwd, timeoutMs: opts.timeoutMs })
          return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr }
        },
        execArgv: async (argv, opts) => {
          const r = await $.process.run(argv, { cwd: opts.cwd, timeoutMs: opts.timeoutMs })
          return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr }
        },
        hostTools,
        callHostTool: async (name, input) => {
          const resolved: Record<string, unknown> = { ...input }
          for (const k of ['file_path', 'path'] as const) {
            const v = resolved[k]
            if (typeof v === 'string' && v !== '' && !v.startsWith('/')) {
              const base = normDir(effectiveCwd)
              resolved[k] = v === '.' || v === './'
                ? base
                : (base === '/' ? '/' + v.replace(/^\.\//, '') : base + '/' + v.replace(/^\.\//, ''))
            }
          }
          const chk = await $.tool.check({ tool: name, input: resolved })
          if (chk.decision === 'deny') {
            return `error: tool ${name} denied by permission policy${chk.reason ? ': ' + chk.reason : ''}`
          }
          const callArgs: Record<string, unknown> = { ...resolved }
          delete callArgs.tool
          delete callArgs.tool_use_id
          delete callArgs.consent
          delete callArgs.agentId
          const res = await $.tool.call({ ...callArgs, tool: name } as ToolCallArgs)
          if ('deny' in res && typeof res.deny === 'string') {
            return `error: tool ${name} denied: ${res.deny}`
          }
          if ('isError' in res && res.isError) {
            const detail = typeof res.text === 'string'
              ? res.text
              : typeof res.result === 'string'
                ? res.result
                : JSON.stringify(res.result ?? 'tool failed')
            return detail.toLowerCase().startsWith('error') ? detail : `error: ${detail}`
          }
          if (typeof res.text === 'string') return res.text
          if (Array.isArray(res.content) && res.content.length > 0) {
            return res.content
              .map(b => (typeof b === 'object' && b !== null && 'text' in b && typeof (b as { text?: unknown }).text === 'string'
                ? (b as { text: string }).text
                : JSON.stringify(b)))
              .join('\n')
          }
          if (typeof res.result === 'string') return res.result
          if (res.result === undefined) return ''
          return JSON.stringify(res.result)
        },
        newId: () => crypto.randomUUID(),
        dataDir,
        sessionCwd,
        signal,
      }
      return await runAgent({ prompt, mutualist_id, model, cwd, mode, reasoning, max_output_tokens }, config, deps)
    } catch (err) {
      // A hook that throws is skipped by the engine: answer with the error instead, never with a key of any endpoint.
      const keys = [config.apiKey]
      const listed = await loadEndpoints(config, { readFile: (p: string) => $.fs.read(p) } as Deps).catch(() => undefined)
      if (listed && 'endpoints' in listed) keys.push(...listed.endpoints.map(x => x.apiKey))
      return { deny: redact('mutualist: ' + String(err), keys) }
    }
  }).catch(() => ({ deny: 'mutualist: the tool call failed or ran past its time budget' })) // e.g. a long backoff sleep
}
