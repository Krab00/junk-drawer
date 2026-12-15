// MUT-16 deny_commands: AC1-AC7 (the list, the patterns, the config error, the refusal, verify, empty list).
import { expect, test } from 'claude-code/testing'
import { runAgent } from '../core/loop'
import { runDoctor } from '../core/doctor'
import { loadEndpointList } from '../core/endpoints'
import { denyCommandText, invalidDenyPattern, matchDenyCommand, parseDenyCommands } from '../core/deny'
import { settingsFromOptions } from '../core/settings'
import type { Settings } from '../core/contract'
import { fakeDeps, reply, toolReply } from './fake-deps'

const KEY = 'test-key-123'
const CFG: Settings = { baseUrl: 'https://api.example.invalid/v1/', apiKey: KEY, model: 'test-model' }
const GIT_RE = '\\bgit\\s+(add|commit|push|checkout|reset|stash)\\b'
const SED_RE = '\\bsed\\s+-i'

let seq = 0
function mk(...args: Parameters<typeof fakeDeps>) {
  const f = fakeDeps(...args)
  const tag = 'dn' + ++seq + 'x'
  let n = 0
  f.deps.newId = () => tag + ++n
  return { ...f, tag }
}
const parse = (o: unknown) => JSON.parse((o as { result: string }).result)
const toolTexts = (f: ReturnType<typeof mk>, req: number): string[] =>
  JSON.parse(f.requests[req]!.init.body).messages.filter((m: { role: string }) => m.role === 'tool').map((m: { content: string }) => m.content)

// A fake of the Claude Code host: Bash goes through execHostTool (the permission gate).
function hostCalls(f: ReturnType<typeof mk>) {
  const calls: { name: string; input: Record<string, unknown>; checkCommand?: string }[] = []
  f.deps.execHostTool = async (name, input, opts) => {
    calls.push({ name, input, ...(opts?.checkCommand !== undefined ? { checkCommand: opts.checkCommand } : {}) })
    return { text: 'ran ' + String(input.command ?? ''), ok: true }
  }
  return calls
}

test('AC1: deny_commands is a list in the snapshot_ignore encoding: comma string or array, trimmed, empty entries dropped', () => {
  expect(parseDenyCommands('a, b ,,c')).toEqual(['a', 'b', 'c'])
  expect(parseDenyCommands(['a ', '', ' b'])).toEqual(['a', 'b'])
  expect(parseDenyCommands('')).toEqual([])
  expect(parseDenyCommands(undefined)).toEqual([])
  expect(parseDenyCommands(7)).toEqual([])
  // the plugin option: a blank string is no option, a string is kept as given
  expect(settingsFromOptions({}).denyCommands).toBeUndefined()
  expect(settingsFromOptions({ deny_commands: '  ' }).denyCommands).toBeUndefined()
  expect(settingsFromOptions({ deny_commands: 'a,b' }).denyCommands).toBe('a,b')
  expect(settingsFromOptions({ deny_commands: ['a', 'b'] }).denyCommands).toEqual(['a', 'b'])
})

test('AC1: the endpoint value replaces the plugin option; an entry without the key inherits it; an empty list clears; default is empty', async () => {
  const f = mk()
  f.files.set('/ep.json', JSON.stringify({
    endpoints: [
      { name: 'inherits', base_url: 'https://a.example.invalid/v1', model: 'm' },
      { name: 'replaces', base_url: 'https://b.example.invalid/v1', model: 'm', deny_commands: 'rm -rf' },
      { name: 'clears', base_url: 'https://c.example.invalid/v1', model: 'm', deny_commands: [] },
      { name: 'array', base_url: 'https://d.example.invalid/v1', model: 'm', deny_commands: ['a,b', ' c '] },
    ],
  }))
  const listed = await loadEndpointList({ ...CFG, denyCommands: 'git push, sed -i', endpointsFile: '/ep.json' }, f.deps)
  if ('deny' in listed) throw new Error(listed.deny)
  const by = Object.fromEntries(listed.endpoints.map(e => [e.name, e.denyCommands]))
  expect(by.default).toEqual(['git push', 'sed -i'])
  expect(by.inherits).toEqual(['git push', 'sed -i'])
  expect(by.replaces).toEqual(['rm -rf'])
  expect(by.clears).toBeUndefined()
  expect(by.array).toEqual(['a,b', 'c'])
  const none = await loadEndpointList(CFG, f.deps)
  if ('deny' in none) throw new Error(none.deny)
  expect(none.endpoints[0]!.denyCommands).toBeUndefined()
})

test('AC2: a pattern is a JavaScript regular expression source tested on the full command text, anywhere in it', () => {
  expect(matchDenyCommand([GIT_RE], 'cd x && git commit -m "m"')).toBe(GIT_RE)
  expect(matchDenyCommand([GIT_RE], 'git status')).toBeUndefined()
  expect(matchDenyCommand([GIT_RE], 'echo digit commit')).toBeUndefined() // \b: not inside a word
  expect(matchDenyCommand(['^git'], 'echo a\ngit push')).toBeUndefined() // no m flag: ^ is the start of the whole text
  expect(matchDenyCommand(['a.c'], 'a\nc')).toBeUndefined() // no s flag
  expect(matchDenyCommand(['GIT'], 'git push')).toBeUndefined() // no i flag
  expect(matchDenyCommand(['push$'], 'git push')).toBe('push$')
  expect(matchDenyCommand([SED_RE, GIT_RE], 'sed -i s/a/b/ f')).toBe(SED_RE)
  expect(matchDenyCommand(['x', 'y'], 'ay')).toBe('y') // the first pattern that matches
  expect(matchDenyCommand([], 'git push')).toBeUndefined()
  expect(matchDenyCommand(['('], 'git push')).toBeUndefined() // never throws
  expect(denyCommandText('Bash', 'git push')).toBe('error: tool Bash denied by deny_commands: git push')
})

test('AC3: an invalid pattern is a configuration error with the pattern; no model request is sent', async () => {
  expect(invalidDenyPattern(['ok', '('])).toMatchObject({ pattern: '(' })
  expect(invalidDenyPattern(['ok', '\\d+'])).toBeUndefined()
  // the plugin option
  const f = mk()
  const r = await runAgent({ prompt: 'p' }, { ...CFG, denyCommands: 'fine, (' }, f.deps)
  expect('deny' in r).toBe(true)
  const err = JSON.parse((r as { deny: string }).deny)
  expect(err.kind).toBe('config')
  expect(err.message).toContain('deny_commands pattern "(" is not a valid regular expression')
  expect(f.requests).toHaveLength(0)
  // an endpoints file entry
  const g = mk()
  g.files.set('/ep.json', JSON.stringify({ endpoints: [{ name: 'bad', base_url: 'https://a.example.invalid/v1', model: 'm', deny_commands: ['[a'] }] }))
  const r2 = await runAgent({ prompt: 'p' }, { baseUrl: '', apiKey: '', model: '', endpointsFile: '/ep.json' }, g.deps)
  const err2 = JSON.parse((r2 as { deny: string }).deny)
  expect(err2.kind).toBe('config')
  expect(err2.message).toContain('"[a"')
  expect(err2.message).toContain('bad')
  expect(g.requests).toHaveLength(0)
  // a wrong type
  g.files.set('/ep.json', JSON.stringify({ endpoints: [{ name: 'bad', base_url: 'https://a.example.invalid/v1', model: 'm', deny_commands: 5 }] }))
  const r3 = await runAgent({ prompt: 'p' }, { baseUrl: '', apiKey: '', model: '', endpointsFile: '/ep.json' }, g.deps)
  expect(JSON.parse((r3 as { deny: string }).deny).message).toContain('deny_commands must be a string or array of strings')
})

test('AC3: Doctor reports an invalid pattern with the pattern', async () => {
  const f = mk()
  const report = await runDoctor(
    {},
    { ...CFG, denyCommands: '(unclosed' },
    f.deps,
    { pluginId: 'mutualist', pluginRoot: '/p' },
    { version: '1', availableTools: ['Read'], permissionSample: { Read: { decision: 'allow' }, Edit: { decision: 'allow' }, Bash: { decision: 'allow' } } },
  )
  expect(report.config_error).toContain('deny_commands pattern "(unclosed" is not a valid regular expression')
})

test('AC4: a matching command on the portable shell tool does not run, the model gets the text, and the loop continues', async () => {
  const f = mk()
  f.replies.push(
    toolReply([['shell', { command: 'git commit -am x' }]]),
    toolReply([['shell', { command: 'ls' }]]),
    reply({ content: 'finished' }),
  )
  const r = parse(await runAgent({ prompt: 'p' }, { ...CFG, denyCommands: GIT_RE }, f.deps))
  expect(r.status).toBe('done')
  expect(r.result).toBe('finished')
  expect(f.execs.map(e => e.command)).toEqual(['ls']) // the denied command never ran
  expect(toolTexts(f, 1)[0]).toBe('error: tool shell denied by deny_commands: ' + GIT_RE)
  expect(f.requests).toHaveLength(3) // the loop went on after the refusal
  expect(r.steps).toBe(1) // a refused call is not a step
})

test('AC4: a matching command on the host Bash tool is refused before the permission gate is asked', async () => {
  const f = mk()
  const calls = hostCalls(f)
  f.replies.push(
    toolReply([['Bash', { command: 'sed -i s/a/b/ file.txt' }]]),
    toolReply([['Bash', { command: 'cat file.txt' }]]),
    reply({ content: 'ok' }),
  )
  const r = parse(await runAgent({ prompt: 'p' }, { ...CFG, denyCommands: [GIT_RE, SED_RE] }, f.deps))
  expect(r.status).toBe('done')
  expect(calls.map(c => c.input.command)).not.toContain('sed -i s/a/b/ file.txt')
  expect(calls.every(c => !String(c.input.command).includes('sed -i'))).toBe(true)
  expect(toolTexts(f, 1)[0]).toBe('error: tool Bash denied by deny_commands: ' + SED_RE)
  expect(calls).toHaveLength(1) // only `cat` reached execHostTool, the gate
  expect(f.requests).toHaveLength(3)
})

test('AC2/AC4: a command that matches several lines or a later pattern is refused; Read, Edit and Write are not affected', async () => {
  const f = mk()
  const calls = hostCalls(f)
  f.replies.push(
    toolReply([['Bash', { command: 'echo start\nls\ngit push origin main' }], ['Read', { file_path: '/work/git push' }]]),
    reply({ content: 'x' }),
  )
  await runAgent({ prompt: 'p' }, { ...CFG, denyCommands: ['nomatch', GIT_RE] }, f.deps)
  const texts = toolTexts(f, 1)
  expect(texts[0]).toBe('error: tool Bash denied by deny_commands: ' + GIT_RE)
  expect(calls.map(c => c.name)).toEqual(['Read']) // a path that looks like a command is not a command
})

test('AC4: the per-endpoint list decides, and a failed-over conversation uses the list of the endpoint that serves it', async () => {
  const f = mk()
  f.files.set('/ep.json', JSON.stringify({
    endpoints: [
      { name: 'strict', base_url: 'https://a.example.invalid/v1', model: 'm', deny_commands: 'rm ' },
      { name: 'lenient', base_url: 'https://b.example.invalid/v1', model: 'm', deny_commands: [] },
    ],
  }))
  f.replies.push(toolReply([['shell', { command: 'rm -rf x' }]]), reply({ content: 'ok' }))
  const r = parse(await runAgent({ prompt: 'p', endpoint: 'strict' }, { baseUrl: '', apiKey: '', model: '', endpointsFile: '/ep.json', denyCommands: 'plugin-level' }, f.deps))
  expect(toolTexts(f, 1)[0]).toBe('error: tool shell denied by deny_commands: rm')
  expect(r.endpoint).toBe('strict')
  const g = mk()
  g.files.set('/ep.json', f.files.get('/ep.json')!)
  g.replies.push(toolReply([['shell', { command: 'rm -rf x' }]]), reply({ content: 'ok' }))
  await runAgent({ prompt: 'p', endpoint: 'lenient' }, { baseUrl: '', apiKey: '', model: '', endpointsFile: '/ep.json', denyCommands: 'rm' }, g.deps)
  expect(g.execs.map(e => e.command)).toEqual(['rm -rf x']) // the endpoint's empty list replaced the plugin option
})

test('AC6: verify is not checked against deny_commands', async () => {
  const f = mk()
  const calls = hostCalls(f)
  const gate = f.deps.execHostTool!
  f.deps.execHostTool = async (name, input, opts) => ({ ...(await gate(name, input, opts)), text: 'out\n__MUTUALIST_RC__=0' })
  f.replies.push(reply({ content: 'done' }))
  const r = parse(await runAgent({ prompt: 'p', verify: 'git add -A && git commit -m x' }, { ...CFG, denyCommands: GIT_RE }, f.deps))
  expect(r.verify.denied).toBeUndefined()
  expect(r.verify.exit_code).toBe(0)
  expect(calls).toHaveLength(1)
  expect(calls[0]!.checkCommand).toBe('git add -A && git commit -m x')
  // the portable path
  const g = mk()
  g.replies.push(reply({ content: 'done' }))
  const r2 = parse(await runAgent({ prompt: 'p', verify: 'git push' }, { ...CFG, denyCommands: GIT_RE }, g.deps))
  expect(r2.verify.exit_code).toBe(0)
  expect(g.execs.map(e => e.command)).toEqual(['git push'])
})

test('AC7: with an empty list the same call behaves as before', async () => {
  for (const settings of [CFG, { ...CFG, denyCommands: '' }, { ...CFG, denyCommands: [] as string[] }, { ...CFG, denyCommands: ' , ' }]) {
    const f = mk()
    f.replies.push(toolReply([['shell', { command: 'git push' }]]), reply({ content: 'ok' }))
    const r = parse(await runAgent({ prompt: 'p' }, settings, f.deps))
    expect(f.execs.map(e => e.command)).toEqual(['git push'])
    expect(r.steps).toBe(1)
    expect(toolTexts(f, 1)[0]).not.toContain('deny_commands')
  }
})
