import type { Register } from 'claude-code'
import { INPUT_SCHEMA } from '../../core/contract'
import type { AgentInput, Deps, Settings } from '../../core/contract'
import { loadEndpoints, redact } from '../../core/endpoints'
import { runAgent } from '../../core/loop'

// Claude Code adapter: registers the Agent tool and serves its calls with the core loop over $.
const DESCRIPTION =
  'Runs a task on a non-Anthropic model with its own agent loop (it can read and write files and run shell commands). ' +
  'Returns JSON { status, mutualist_id, result | question }: status done, needs_input (answer the question with the same mutualist_id) ' +
  'or incomplete (call again with the same mutualist_id to continue).'

export const register: Register = (on, options) => {
  const str = (v: unknown) => (v ? String(v) : '')
  const config: Settings = {
    baseUrl: str(options.base_url),
    apiKey: str(options.api_key).trim(),
    model: str(options.model),
    endpointsFile: str(options.endpoints_file),
  }

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.tool.register({
      name: 'Agent', // TOOL_NAME, spelled as a literal for validate
      description: DESCRIPTION,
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
      const deps: Deps = {
        fetch: async (url, init) => {
          const r = await $.http.fetch(url, init)
          return { status: r.status, ok: r.ok, headers: r.headers, text: r.text }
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
        newId: () => crypto.randomUUID(),
        dataDir,
        sessionCwd: await $.session.cwd(),
        signal,
      }
      const { prompt, mutualist_id, model, cwd } = e as unknown as AgentInput
      return await runAgent({ prompt, mutualist_id, model, cwd }, config, deps)
    } catch (err) {
      // A hook that throws is skipped by the engine: answer with the error instead, never with a key of any endpoint.
      const keys = [config.apiKey]
      const listed = await loadEndpoints(config, { readFile: (p: string) => $.fs.read(p) } as Deps).catch(() => undefined)
      if (listed && 'endpoints' in listed) keys.push(...listed.endpoints.map(x => x.apiKey))
      return { deny: redact('mutualist: ' + String(err), keys) }
    }
  }).catch(() => ({ deny: 'mutualist: the tool call failed or ran past its time budget' })) // e.g. a long backoff sleep
}
