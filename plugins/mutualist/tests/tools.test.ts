import { expect, test } from 'claude-code/testing'
import {
  applyFileChange,
  commandMayWriteOutsideWriteRoot,
  isWithinRoot,
  OPTIONAL_HOST_TOOLS,
  pickHostToolArgs,
  realPathOf,
  recordSnapshotDiff,
  REQUIRED_HOST_TOOLS_READ_ONLY,
  REQUIRED_HOST_TOOLS_WRITE,
  runTool,
  runToolDetailed,
  snapshotWriteRoot,
  takeWriteRootSnapshot,
  TOOL_SCHEMAS,
  toolSchemas,
  wrapBashCommand,
} from '../core/tools'
import type { ToolRunContext, WriteRootSnapshot } from '../core/tools'
import type { Deps, FileChange, FsDirEntry, FsStat, Settings, ToolCall } from '../core/contract'
import { runAgent } from '../core/loop'
import { fakeDeps, fakeTree, reply, toolReply } from './fake-deps'

const call = (name: string, args: unknown): ToolCall =>
  ({ id: 'c1', type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } })
const isError = (t: string) => t.startsWith('Error')

test('TOOL_SCHEMAS lists the seven tools with their parameters', () => {
  const byName = Object.fromEntries(TOOL_SCHEMAS.map(s => [s.function.name, s]))
  expect(Object.keys(byName).sort()).toEqual(['ask_caller', 'edit_file', 'glob', 'grep', 'read_file', 'shell', 'write_file'])
  const req = (n: string) => (byName[n]!.function.parameters as { required: string[] }).required.sort()
  expect(req('read_file')).toEqual(['path'])
  expect(req('grep')).toEqual(['pattern'])
  expect(req('glob')).toEqual(['pattern'])
  expect(req('write_file')).toEqual(['content', 'path'])
  expect(req('edit_file')).toEqual(['new_string', 'old_string', 'path'])
  expect(req('shell')).toEqual(['command'])
  expect(req('ask_caller')).toEqual(['question'])
  const shellProps = (byName.shell!.function.parameters as { properties: Record<string, { type: string }> }).properties
  expect(shellProps.timeout_s!.type).toBe('number')
  for (const s of TOOL_SCHEMAS) {
    expect(s.type).toBe('function')
    expect(s.function.description.length).toBeGreaterThan(10)
    expect((s.function.parameters as { type: string }).type).toBe('object')
  }
})

test('AC6: read_file reads a relative path against cwd and an absolute path as it is', async () => {
  const f = fakeDeps()
  f.files.set('/work/a.txt', 'rel')
  f.files.set('/etc/b.txt', 'abs')
  expect(await runTool(call('read_file', { path: 'a.txt' }), '/work', f.deps)).toBe('rel')
  expect(await runTool(call('read_file', { path: '/etc/b.txt' }), '/work', f.deps)).toBe('abs')
})

test('AC6: a cwd with a trailing slash gives no double slash; cwd / works', async () => {
  const f = fakeDeps()
  f.files.set('/work/a.txt', 'one')
  f.files.set('/r.txt', 'root')
  expect(await runTool(call('read_file', { path: 'a.txt' }), '/work/', f.deps)).toBe('one')
  expect(await runTool(call('read_file', { path: 'r.txt' }), '/', f.deps)).toBe('root')
})

test('AC6: read_file of a missing file is an error text naming the path', async () => {
  const f = fakeDeps()
  const t = await runTool(call('read_file', { path: 'gone.txt' }), '/work', f.deps)
  expect(isError(t)).toBe(true)
  expect(t).toContain('/work/gone.txt')
})

test('AC6: write_file writes a relative and an absolute path and confirms', async () => {
  const f = fakeDeps()
  const t = await runTool(call('write_file', { path: 'sub/n.txt', content: 'hello' }), '/proj', f.deps)
  expect(isError(t)).toBe(false)
  expect(t).toContain('/proj/sub/n.txt')
  expect(f.files.get('/proj/sub/n.txt')).toBe('hello')
  await runTool(call('write_file', { path: '/abs/x', content: '' }), '/proj', f.deps)
  expect(f.files.get('/abs/x')).toBe('')
})

test('AC6: a failing write is an error text', async () => {
  const f = fakeDeps()
  const deps: Deps = { ...f.deps, writeFile: async () => { throw new Error('EACCES: denied') } }
  const t = await runTool(call('write_file', { path: 'x', content: 'y' }), '/work', deps)
  expect(isError(t)).toBe(true)
  expect(t).toContain('EACCES')
})

test('AC6: edit_file replaces the single match, relative to cwd', async () => {
  const f = fakeDeps()
  f.files.set('/work/e.ts', 'const a = 1\nconst b = 2\n')
  const t = await runTool(call('edit_file', { path: 'e.ts', old_string: 'b = 2', new_string: 'b = 3' }), '/work', f.deps)
  expect(isError(t)).toBe(false)
  expect(f.files.get('/work/e.ts')).toBe('const a = 1\nconst b = 3\n')
})

test('AC6: edit_file inserts new_string literally (no $& expansion)', async () => {
  const f = fakeDeps()
  f.files.set('/work/e', 'x-y')
  await runTool(call('edit_file', { path: '/work/e', old_string: '-', new_string: "$&$'$1" }), '/w', f.deps)
  expect(f.files.get('/work/e')).toBe("x$&$'$1y")
})

test('AC6: edit_file with no match, two matches, an overlapping match or an empty old_string is an error and leaves the file', async () => {
  const cases: [string, string][] = [['hello', 'zzz'], ['a b a', 'a'], ['aaa', 'aa'], ['abc', '']]
  for (const [text, old] of cases) {
    const f = fakeDeps()
    f.files.set('/work/f', text)
    const t = await runTool(call('edit_file', { path: 'f', old_string: old, new_string: 'N' }), '/work', f.deps)
    expect(isError(t)).toBe(true)
    expect(f.files.get('/work/f')).toBe(text)
  }
})

test('AC6: edit_file names the cause: not found vs more than once', async () => {
  const f = fakeDeps()
  f.files.set('/work/f', 'a a')
  expect(await runTool(call('edit_file', { path: 'f', old_string: 'q', new_string: 'N' }), '/work', f.deps)).toContain('not found')
  expect(await runTool(call('edit_file', { path: 'f', old_string: 'a', new_string: 'N' }), '/work', f.deps)).toContain('more than once')
})

test('AC6: edit_file with an empty old_string says so', async () => {
  const f = fakeDeps()
  f.files.set('/work/f', '')
  const t = await runTool(call('edit_file', { path: 'f', old_string: '', new_string: 'N' }), '/work', f.deps)
  expect(t).toContain('must not be empty')
  expect(f.files.get('/work/f')).toBe('')
})

test('AC6: edit_file of a missing file is an error text', async () => {
  const f = fakeDeps()
  const t = await runTool(call('edit_file', { path: 'nope', old_string: 'a', new_string: 'b' }), '/work', f.deps)
  expect(isError(t)).toBe(true)
  expect(f.files.has('/work/nope')).toBe(false)
})

test('AC6: shell runs through deps.exec in cwd with the default timeout and reports code, stdout, stderr', async () => {
  const f = fakeDeps(() => ({ exitCode: 0, stdout: 'out-text', stderr: 'err-text' }))
  const t = await runTool(call('shell', { command: 'gh pr list' }), '/work', f.deps)
  expect(f.execs).toEqual([{ command: 'gh pr list', cwd: '/work', timeoutMs: 120_000 }])
  expect(t).toContain('exit code: 0')
  expect(t).toContain('out-text')
  expect(t).toContain('err-text')
})

test('AC6: shell timeout_s: 5 -> 5000 ms, 600 -> 600000, 601 is clamped to 600000', async () => {
  const f = fakeDeps()
  for (const s of [5, 600, 601, 100000]) await runTool(call('shell', { command: 'x', timeout_s: s }), '/w', f.deps)
  expect(f.execs.map(e => e.timeoutMs)).toEqual([5000, 600_000, 600_000, 600_000])
})

test('AC6: shell with a bad timeout_s spelling is an error text and runs nothing', async () => {
  for (const s of ['10', 0, -1, null, true]) {
    const f = fakeDeps()
    const t = await runTool(call('shell', { command: 'x', timeout_s: s }), '/w', f.deps)
    expect(isError(t)).toBe(true)
    expect(f.execs.length).toBe(0)
  }
  // 1e999 parses to Infinity
  const f = fakeDeps()
  expect(isError(await runTool(call('shell', '{"command":"x","timeout_s":1e999}'), '/w', f.deps))).toBe(true)
  expect(f.execs.length).toBe(0)
})

test('AC6: a non-zero exit is reported as text, not thrown', async () => {
  const f = fakeDeps(() => ({ exitCode: 2, stdout: 'partial', stderr: 'boom' }))
  const t = await runTool(call('shell', { command: 'false' }), '/w', f.deps)
  expect(t).toContain('exit code: 2')
  expect(t).toContain('partial')
  expect(t).toContain('boom')
})

test('AC6: a rejected exec (timeout) is an error text', async () => {
  const f = fakeDeps(() => new Error('timed out after 5000 ms'))
  const t = await runTool(call('shell', { command: 'sleep 99', timeout_s: 5 }), '/w', f.deps)
  expect(isError(t)).toBe(true)
  expect(t).toContain('timed out')
})

test('AC6: malformed or non-object arguments are an error text', async () => {
  for (const a of ['{bad', '', 'null', '[]', '"x"', '3']) {
    const f = fakeDeps()
    const t = await runTool(call('read_file', a), '/w', f.deps)
    expect(isError(t)).toBe(true)
    expect(t).toContain(a.startsWith('{') || a === '' ? 'not valid JSON' : 'must be a JSON object')
  }
})

test('AC6: a missing or non-string field is an error text and does nothing', async () => {
  const cases: [string, unknown][] = [
    ['read_file', {}],
    ['read_file', { path: 1 }],
    ['write_file', { path: 'a' }],
    ['write_file', { path: 'a', content: 5 }],
    ['edit_file', { path: 'a', old_string: 'x' }],
    ['edit_file', { path: 'a', old_string: 1, new_string: 'y' }],
    ['shell', {}],
    ['shell', { command: ['ls'] }],
  ]
  for (const [name, args] of cases) {
    const f = fakeDeps()
    f.files.set('/w/a', 'x')
    const t = await runTool(call(name, args), '/w', f.deps)
    expect(isError(t)).toBe(true)
    expect(f.execs.length).toBe(0)
    expect(f.files.get('/w/a')).toBe('x')
    expect(f.files.size).toBe(1)
  }
})

test('AC6: an unknown tool name is an error text naming it', async () => {
  const t = await runTool(call('rm_rf', {}), '/w', fakeDeps().deps)
  expect(isError(t)).toBe(true)
  expect(t).toContain('rm_rf')
})

test('ask_caller given to runTool is an error text (the loop handles it)', async () => {
  const f = fakeDeps()
  const t = await runTool(call('ask_caller', { question: 'q?' }), '/w', f.deps)
  expect(isError(t)).toBe(true)
  expect(t).toContain('ask_caller')
})

test('runTool never throws, even for a call with no function', async () => {
  const t = await runTool({ id: 'x' } as unknown as ToolCall, '/w', fakeDeps().deps)
  expect(typeof t).toBe('string')
  expect(isError(t)).toBe(true)
  const deps: Deps = { ...fakeDeps().deps, exec: async () => { throw 'plain string' }, readFile: async () => { throw undefined } }
  expect(isError(await runTool(call('shell', { command: 'x' }), '/w', deps))).toBe(true)
  expect(isError(await runTool(call('read_file', { path: 'x' }), '/w', deps))).toBe(true)
})

test('runTool does not truncate long output (the loop does)', async () => {
  const f = fakeDeps()
  f.files.set('/w/big', 'z'.repeat(40_000))
  expect(await runTool(call('read_file', { path: 'big' }), '/w', f.deps)).toBe('z'.repeat(40_000))
})

test('AC2: toolSchemas returns Claude Code built-ins when callHostTool is set, filtered by hostTools and mode', () => {
  const hostCalls: unknown[] = []
  const base = fakeDeps().deps
  const hostDeps: Deps = { ...base, callHostTool: async (n, i) => { hostCalls.push([n, i]); return 'ok' } }

  const writeNames = toolSchemas(hostDeps, 'write').map(s => s.function.name).sort()
  expect(writeNames).toEqual(['Bash', 'Edit', 'Glob', 'Grep', 'Read', 'Write', 'ask_caller'])

  const readOnlyNames = toolSchemas(hostDeps, 'read_only').map(s => s.function.name).sort()
  expect(readOnlyNames).toEqual(['Glob', 'Grep', 'Read', 'ask_caller'])

  const filtered = toolSchemas({ ...hostDeps, hostTools: ['Read', 'Bash'] }, 'write').map(s => s.function.name).sort()
  expect(filtered).toEqual(['Bash', 'Read', 'ask_caller'])

  // Portable fallback when callHostTool is absent
  expect(toolSchemas(base, 'write').map(s => s.function.name).sort()).toEqual(['ask_caller', 'edit_file', 'read_file', 'shell', 'write_file'])
  expect(toolSchemas(base, 'read_only').map(s => s.function.name).sort()).toEqual(['ask_caller', 'read_file'])
})

test('AC2: host tools resolve relative paths, wrap Bash cd when cwd differs from sessionCwd, and enforce read_only mode', async () => {
  const calls: { name: string; input: Record<string, unknown> }[] = []
  const deps: Deps = {
    ...fakeDeps().deps,
    sessionCwd: '/session',
    callHostTool: async (name, input) => {
      calls.push({ name, input })
      return 'done:' + name
    },
  }

  expect(await runTool(call('Read', { file_path: 'sub/a.ts', offset: 1, limit: 10 }), '/proj', deps)).toBe('done:Read')
  expect(await runTool(call('Edit', { file_path: 'b.ts', old_string: 'x', new_string: 'y' }), '/proj', deps)).toBe('done:Edit')
  expect(await runTool(call('Write', { file_path: '/abs/c.ts', content: 'hi' }), '/proj', deps)).toBe('done:Write')
  expect(await runTool(call('Grep', { pattern: 'foo', path: 'src' }), '/proj', deps)).toBe('done:Grep')
  expect(await runTool(call('Grep', { pattern: 'bar' }), '/proj', deps)).toBe('done:Grep')
  expect(await runTool(call('Glob', { pattern: '*.ts' }), '/session', deps)).toBe('done:Glob')
  expect(await runTool(call('Bash', { command: 'ls -la', timeout: 5000 }), "/proj/with'quote", deps)).toBe('done:Bash')
  expect(await runTool(call('Bash', { command: 'pwd' }), '/session', deps)).toBe('done:Bash')

  expect(calls).toEqual([
    { name: 'Read', input: { file_path: '/proj/sub/a.ts', offset: 1, limit: 10 } },
    { name: 'Edit', input: { file_path: '/proj/b.ts', old_string: 'x', new_string: 'y' } },
    { name: 'Write', input: { file_path: '/abs/c.ts', content: 'hi' } },
    { name: 'Grep', input: { pattern: 'foo', path: '/proj/src' } },
    { name: 'Grep', input: { pattern: 'bar', path: '/proj' } },
    { name: 'Glob', input: { pattern: '*.ts' } },
    { name: 'Bash', input: { command: "(cd '/proj/with'\\''quote' && ls -la)", timeout: 5000 } },
    { name: 'Bash', input: { command: '(pwd)' } },
  ])

  // read_only blocks Edit, Write, Bash without calling callHostTool
  calls.length = 0
  for (const [toolName, toolArgs] of [
    ['Edit', { file_path: 'a', old_string: 'x', new_string: 'y' }],
    ['Write', { file_path: 'a', content: 'x' }],
    ['Bash', { command: 'rm -rf /' }],
  ] as const) {
    const res = await runTool(call(toolName, toolArgs), '/proj', deps, 'read_only')
    expect(isError(res)).toBe(true)
    expect(res).toContain('read_only')
  }
  expect(calls).toHaveLength(0)

  // read_only also blocks portable write/exec tools
  const f = fakeDeps()
  for (const [toolName, toolArgs] of [
    ['write_file', { path: 'a', content: 'x' }],
    ['edit_file', { path: 'a', old_string: 'x', new_string: 'y' }],
    ['shell', { command: 'ls' }],
  ] as const) {
    const res = await runTool(call(toolName, toolArgs), '/w', f.deps, 'read_only')
    expect(isError(res)).toBe(true)
    expect(f.execs).toHaveLength(0)
    expect(f.files.size).toBe(0)
  }
})

test('host tools allowlist only declared schema parameters, normalize paths, and validate optional types', async () => {
  const calls: { name: string; input: Record<string, unknown> }[] = []
  const deps: Deps = {
    ...fakeDeps().deps,
    sessionCwd: '/work',
    callHostTool: async (name, input) => {
      calls.push({ name, input })
      return 'ok:' + name
    },
  }

  expect(await runTool(call('Bash', {
    command: 'ls',
    timeout: 5000,
    description: 'List files',
    dangerouslyDisableSandbox: true,
    run_in_background: true,
    tool: 'Write',
    tool_use_id: 'tu_x',
    consent: true,
    agentId: 'ag_x',
    extra: 'ignored',
  }), '/work', deps)).toBe('ok:Bash')

  expect(await runTool(call('Read', {
    file_path: '../outside.txt',
    offset: 2,
    limit: 5,
    pages: '1-2',
    allow_large: true,
    dangerouslyDisableSandbox: true,
    extra: 1,
  }), '/work/sub', deps)).toBe('ok:Read')

  expect(await runTool(call('Edit', {
    file_path: './sub/../a.ts',
    old_string: 'a',
    new_string: 'b',
    replace_all: true,
    unknown: true,
  }), '/work', deps)).toBe('ok:Edit')

  expect(await runTool(call('Write', {
    file_path: '/work/../other/c.ts',
    content: 'hi',
    mode: 'override',
  }), '/work', deps)).toBe('ok:Write')

  expect(await runTool(call('Grep', {
    pattern: 'foo',
    path: '../src',
    glob: '*.ts',
    type: 'ts',
    output_mode: 'content',
    '-i': true,
    '-o': false,
    '-n': true,
    '-B': 1,
    '-A': 2,
    '-C': 3,
    context: 3,
    head_limit: 10,
    offset: 0,
    multiline: false,
    extra: 'drop',
  }), '/work/sub', deps)).toBe('ok:Grep')

  expect(await runTool(call('Glob', {
    pattern: '*.ts',
    path: 'pkg',
    hiddenFlag: true,
  }), '/work', deps)).toBe('ok:Glob')

  expect(calls).toEqual([
    { name: 'Bash', input: { command: '(ls)', timeout: 5000, description: 'List files' } },
    { name: 'Read', input: { file_path: '/work/outside.txt', offset: 2, limit: 5, pages: '1-2', allow_large: true } },
    { name: 'Edit', input: { file_path: '/work/a.ts', old_string: 'a', new_string: 'b', replace_all: true } },
    { name: 'Write', input: { file_path: '/other/c.ts', content: 'hi' } },
    {
      name: 'Grep',
      input: {
        pattern: 'foo',
        path: '/work/src',
        glob: '*.ts',
        type: 'ts',
        output_mode: 'content',
        '-i': true,
        '-o': false,
        '-n': true,
        '-B': 1,
        '-A': 2,
        '-C': 3,
        context: 3,
        head_limit: 10,
        offset: 0,
        multiline: false,
      },
    },
    { name: 'Glob', input: { pattern: '*.ts', path: '/work/pkg' } },
  ])

  calls.length = 0
  const invalidOptional: [string, Record<string, unknown>][] = [
    ['Read', { file_path: 'a.txt', offset: '1' }],
    ['Read', { file_path: 'a.txt', allow_large: 'yes' }],
    ['Edit', { file_path: 'a.txt', old_string: 'a', new_string: 'b', replace_all: 1 }],
    ['Grep', { pattern: 'foo', output_mode: 'raw' }],
    ['Bash', { command: 'ls', description: 123 }],
  ]
  for (const [toolName, toolArgs] of invalidOptional) {
    expect(isError(await runTool(call(toolName, toolArgs), '/work', deps))).toBe(true)
  }
  expect(calls).toHaveLength(0)
})

test('AC4 (P0.4): pickHostToolArgs drops dangerouslyDisableSandbox, run_in_background, reserved keys, and undeclared args per tool', () => {
  const blocked = {
    dangerouslyDisableSandbox: true,
    run_in_background: true,
    tool: 'Bash',
    tool_use_id: 'tu_9',
    consent: 'allow',
    agentId: 'ag_9',
    __proto__: { evil: 1 },
    extraField: 'nope',
  }
  expect(pickHostToolArgs('Read', { file_path: '/w/a.ts', offset: 1, limit: 2, ...blocked })).toEqual({
    args: { file_path: '/w/a.ts', offset: 1, limit: 2 },
  })
  expect(pickHostToolArgs('Edit', { file_path: '/w/a.ts', old_string: 'a', new_string: 'b', replace_all: true, ...blocked })).toEqual({
    args: { file_path: '/w/a.ts', old_string: 'a', new_string: 'b', replace_all: true },
  })
  expect(pickHostToolArgs('Write', { file_path: '/w/a.ts', content: 'hi', ...blocked })).toEqual({
    args: { file_path: '/w/a.ts', content: 'hi' },
  })
  expect(pickHostToolArgs('Grep', { pattern: 'foo', path: '/w', ...blocked })).toEqual({
    args: { pattern: 'foo', path: '/w' },
  })
  expect(pickHostToolArgs('Glob', { pattern: '*.ts', path: '/w', ...blocked })).toEqual({
    args: { pattern: '*.ts', path: '/w' },
  })
  expect(pickHostToolArgs('Bash', { command: 'ls', timeout: 5000, description: 'List', ...blocked })).toEqual({
    args: { command: 'ls', timeout: 5000, description: 'List' },
  })
})

test('AC5 (P0.5): isWithinRoot enforces / boundary (never /tmp/foo matching /tmp/foobar) and normalizes dot segments', () => {
  expect(isWithinRoot('/tmp/foo', '/tmp/foo')).toBe(true)
  expect(isWithinRoot('/tmp/foo/bar.txt', '/tmp/foo')).toBe(true)
  expect(isWithinRoot('/tmp/foobar/bar.txt', '/tmp/foo')).toBe(false)
  expect(isWithinRoot('/tmp/foo/../foobar/bar.txt', '/tmp/foo')).toBe(false)
  expect(isWithinRoot('/tmp/foo/sub/../bar.txt', '/tmp/foo')).toBe(true)
  expect(isWithinRoot('/etc/passwd', '/')).toBe(true)
})

test('AC2 + AC5: runTool enforces write_root, symlink realPath containment, and read-before-write in host and portable modes', async () => {
  const symlinks = new Map<string, string>([
    ['/work/escape', '/outside'],
    ['/work/link.txt', '/outside/secret.txt'],
  ])
  const hostCalls: string[] = []
  const f = fakeDeps()
  f.files.set('/work/existing.txt', 'hello world')
  f.files.set('/outside/secret.txt', 'secret')
  const deps: Deps = {
    ...f.deps,
    fileExists: async p => f.files.has(p) || symlinks.has(p),
    realPath: async p => {
      if (symlinks.has(p)) return symlinks.get(p)
      if (p.startsWith('/work/escape/')) return '/outside/' + p.slice('/work/escape/'.length)
      return p
    },
    execHostTool: async (name, input, opts) => {
      hostCalls.push(`${name}:${String(input.file_path ?? '')}:outside=${String(Boolean(opts?.outsideWriteRoot))}`)
      if (name === 'Read') return { text: f.files.get(String(input.file_path)) ?? 'ENOENT', ok: f.files.has(String(input.file_path)) }
      if (name === 'Write') { f.files.set(String(input.file_path), String(input.content)); return { text: 'ok', ok: true } }
      if (name === 'Edit') { f.files.set(String(input.file_path), 'edited'); return { text: 'ok', ok: true } }
      return { text: 'ok', ok: true }
    },
  }
  const ctx: ToolRunContext = {
    writeRoot: '/work',
    filesRead: new Set(),
    filesCreated: new Set(),
    filesChanged: new Map(),
  }

  // Unread existing file: Write and Edit refused before calling host tool
  expect(isError(await runTool(call('Write', { file_path: 'existing.txt', content: 'x' }), '/work', deps, 'write', ctx))).toBe(true)
  expect(isError(await runTool(call('Edit', { file_path: 'existing.txt', old_string: 'hello', new_string: 'bye' }), '/work', deps, 'write', ctx))).toBe(true)
  expect(hostCalls).toHaveLength(0)

  // Outside write_root via .., absolute path, and symlink: refused
  expect(isError(await runTool(call('Write', { file_path: '../pwn.txt', content: 'x' }), '/work', deps, 'write', ctx))).toBe(true)
  expect(isError(await runTool(call('Write', { file_path: '/outside/pwn.txt', content: 'x' }), '/work', deps, 'write', ctx))).toBe(true)
  expect(isError(await runTool(call('Write', { file_path: '/work/escape/pwn.txt', content: 'x' }), '/work', deps, 'write', ctx))).toBe(true)
  expect(isError(await runTool(call('Edit', { file_path: '/work/link.txt', old_string: 'a', new_string: 'b' }), '/work', deps, 'write', ctx))).toBe(true)
  expect(hostCalls).toHaveLength(0)

  // Read outside write_root flags outsideWriteRoot=true; Read inside sets outsideWriteRoot=false and records filesRead
  await runTool(call('Read', { file_path: '/outside/secret.txt' }), '/work', deps, 'write', ctx)
  await runTool(call('Read', { file_path: 'existing.txt' }), '/work', deps, 'write', ctx)
  expect(hostCalls).toEqual([
    'Read:/outside/secret.txt:outside=true',
    'Read:/work/existing.txt:outside=false',
  ])
  expect(ctx.filesRead!.has('/work/existing.txt')).toBe(true)

  // After Read, Edit succeeds and records modified; new Write succeeds and records created
  expect(isError(await runTool(call('Edit', { file_path: 'existing.txt', old_string: 'hello', new_string: 'bye' }), '/work', deps, 'write', ctx))).toBe(false)
  expect(isError(await runTool(call('Write', { file_path: 'new.txt', content: 'fresh' }), '/work', deps, 'write', ctx))).toBe(false)
  expect(ctx.filesChanged!.get('/work/existing.txt')).toBe('modified')
  expect(ctx.filesChanged!.get('/work/new.txt')).toBe('created')
})

test('AC5 (N5): Bash passes bare command as checkCommand and ALWAYS wraps in subshell (with cd when cwd !== sessionCwd)', async () => {
  const seen: { name: string; command: string; checkCommand?: string }[] = []
  const deps: Deps = {
    ...fakeDeps().deps,
    sessionCwd: '/session',
    execHostTool: async (name, input, opts) => {
      seen.push({ name, command: String(input.command), checkCommand: opts?.checkCommand })
      return { text: 'ok', ok: true }
    },
  }
  await runTool(call('Bash', { command: 'npm test' }), '/proj', deps)
  await runTool(call('Bash', { command: 'npm test' }), '/session', deps)
  expect(seen).toEqual([
    { name: 'Bash', command: "(cd '/proj' && npm test)", checkCommand: 'npm test' },
    { name: 'Bash', command: '(npm test)', checkCommand: 'npm test' },
  ])

  expect(wrapBashCommand('echo hi # note', '/session', '/session')).toEqual({
    command: '(echo hi # note\n)',
    checkCommand: 'echo hi # note',
  })
  expect(wrapBashCommand('(echo nested)', '/session', '/session')).toEqual({
    command: '( (echo nested))',
    checkCommand: '(echo nested)',
  })
})

test('AC6 (P2-1): Grep and Glob are optional host tools', () => {
  expect([...REQUIRED_HOST_TOOLS_READ_ONLY]).toEqual(['Read'])
  expect([...REQUIRED_HOST_TOOLS_WRITE].sort()).toEqual(['Bash', 'Edit', 'Read', 'Write'])
  expect([...OPTIONAL_HOST_TOOLS].sort()).toEqual(['Glob', 'Grep'])
})

test('AC2 (P1-1 / N4): snapshotWriteRoot skips .git/node_modules, enforces cap, and merges created/modified/deleted cleanly', async () => {
  const f = fakeDeps()
  const mtimes = new Map<string, number>([
    ['/work/a.txt', 100],
    ['/work/b.txt', 100],
    ['/work/.git/HEAD', 100],
    ['/work/node_modules/pkg/index.js', 100],
  ])
  f.files.set('/work/a.txt', 'alpha')
  f.files.set('/work/b.txt', 'beta')
  f.files.set('/work/.git/HEAD', 'ref: refs/heads/main')
  f.files.set('/work/node_modules/pkg/index.js', 'module.exports = 1')

  const makeFsDeps = (): Deps => ({
    ...f.deps,
    statFile: async (p): Promise<FsStat> => {
      if (p === '/work' || p === '/work/.git' || p === '/work/node_modules' || p === '/work/node_modules/pkg') {
        return { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: p }
      }
      const txt = f.files.get(p)
      if (txt !== undefined) return { kind: 'file', size: txt.length, mtimeMs: mtimes.get(p) ?? 0, isLink: false, realPath: p }
      throw new Error('ENOENT: ' + p)
    },
    listDir: async (dir): Promise<FsDirEntry[]> => {
      const prefix = dir === '/' ? '/' : dir + '/'
      const entries = new Map<string, FsDirEntry>()
      for (const [p, txt] of f.files) {
        if (!p.startsWith(prefix)) continue
        const rest = p.slice(prefix.length)
        const slash = rest.indexOf('/')
        if (slash === -1) entries.set(rest, { name: rest, kind: 'file', size: txt.length, mtimeMs: mtimes.get(p) ?? 0, isLink: false })
        else {
          const sub = rest.slice(0, slash)
          if (!entries.has(sub)) entries.set(sub, { name: sub, kind: 'dir', size: 0, mtimeMs: 0, isLink: false })
        }
      }
      return [...entries.values()]
    },
  })

  const d = makeFsDeps()
  const pre = await snapshotWriteRoot('/work', d)
  expect(pre.complete).toBe(true)
  expect([...pre.files.keys()].sort()).toEqual(['/work/a.txt', '/work/b.txt'])

  // Create c.txt, modify a.txt, delete b.txt, touch .git (ignored)
  f.files.set('/work/c.txt', 'new')
  mtimes.set('/work/c.txt', 200)
  f.files.set('/work/a.txt', 'alpha-modified')
  mtimes.set('/work/a.txt', 200)
  f.files.delete('/work/b.txt')
  f.files.set('/work/.git/index', 'ignored')

  const post = await snapshotWriteRoot('/work', d)
  const ctx: ToolRunContext = {
    writeRoot: '/work',
    filesCreated: new Set(['/work/d.txt']),
    filesChanged: new Map<string, FileChange['change']>([['/work/d.txt', 'created']]),
  }
  recordSnapshotDiff(pre, post, ctx)
  expect(ctx.filesChangedComplete).not.toBe(false)
  expect([...ctx.filesChanged!.entries()].sort()).toEqual([
    ['/work/a.txt', 'modified'],
    ['/work/b.txt', 'deleted'],
    ['/work/c.txt', 'created'],
    ['/work/d.txt', 'created'],
  ])

  // created + modified => created; created + deleted => removed
  applyFileChange(ctx.filesChanged!, '/work/c.txt', 'modified')
  expect(ctx.filesChanged!.get('/work/c.txt')).toBe('created')
  applyFileChange(ctx.filesChanged!, '/work/d.txt', 'deleted', ctx.filesCreated)
  expect(ctx.filesChanged!.has('/work/d.txt')).toBe(false)
  expect(ctx.filesCreated!.has('/work/d.txt')).toBe(false)

  // Cap overflow sets complete: false and ctx.filesChangedComplete = false
  const capped = await snapshotWriteRoot('/work', d, 1)
  expect(capped.complete).toBe(false)
  recordSnapshotDiff(pre, capped, ctx)
  expect(ctx.filesChangedComplete).toBe(false)
})

test('AC7 + AC8 (P2-3 / N3, P2-5 / N15, N7): spill reads work in-plugin, partial/stale reads block Write/Edit, and Grep/Glob enforce write_root read containment', async () => {
  const f = fakeDeps()
  const mtimes = new Map<string, number>([
    ['/work/doc.txt', 100],
    ['/outside/secret.txt', 100],
  ])
  f.files.set('/work/doc.txt', 'line1\nline2\nline3\n')
  f.files.set('/outside/secret.txt', 'top-secret')
  f.files.set('/data/outputs/conv1/1.txt', 's1\ns2\ns3\ns4\ns5')
  f.files.set('/data/outputs/other/1.txt', 'other-conv-secret')
  const symlinks = new Map<string, string>([['/data/outputs/conv1/esc.txt', '/outside/secret.txt']])
  const hostCalls: { name: string; outside?: boolean }[] = []

  const deps: Deps = {
    ...f.deps,
    fileExists: async p => f.files.has(p) || symlinks.has(p),
    statFile: async (p): Promise<FsStat> => {
      if (p === '/work' || p === '/outside' || p === '/data/outputs/conv1') return { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: p }
      const txt = f.files.get(p)
      if (txt !== undefined) return { kind: 'file', size: txt.length, mtimeMs: mtimes.get(p) ?? 0, isLink: false, realPath: p }
      throw new Error('ENOENT: ' + p)
    },
    realPath: async p => symlinks.get(p) ?? p,
    execHostTool: async (name, input, opts) => {
      hostCalls.push({ name, outside: opts?.outsideWriteRoot })
      if (opts?.outsideWriteRoot && (name === 'Read' || name === 'Grep' || name === 'Glob')) {
        return { text: `error: ${name} outside write_root refused`, ok: false, denied: true }
      }
      if (name === 'Read') {
        const txt = f.files.get(String(input.file_path))!
        return { text: txt, ok: true }
      }
      if (name === 'Edit') {
        const p = String(input.file_path)
        f.files.set(p, 'edited')
        mtimes.set(p, (mtimes.get(p) ?? 0) + 1)
        return { text: 'ok', ok: true }
      }
      if (name === 'Write') {
        const p = String(input.file_path)
        f.files.set(p, String(input.content))
        mtimes.set(p, (mtimes.get(p) ?? 0) + 1)
        return { text: 'ok', ok: true }
      }
      return { text: 'ok', ok: true }
    },
  }

  const ctx: ToolRunContext = {
    writeRoot: '/work',
    conversationId: 'conv1',
    filesRead: new Map(),
    filesCreated: new Set(),
    createdMtimes: new Map(),
    filesChanged: new Map(),
  }

  // 1. Spill read inside own outputs dir is served in-plugin with offset/limit without calling execHostTool
  const spillSlice = await runToolDetailed(call('Read', { file_path: '/data/outputs/conv1/1.txt', offset: 2, limit: 2 }), '/work', deps, 'read_only', ctx)
  expect(spillSlice.ok).toBe(true)
  expect(spillSlice.text).toContain('lines 2-3 of 5')
  expect(spillSlice.text).toContain('s2\ns3')
  expect(hostCalls).toHaveLength(0)

  // Traversal / symlink escape / other conversation spill dir NOT served in-plugin
  const symRes = await runToolDetailed(call('Read', { file_path: '/data/outputs/conv1/esc.txt' }), '/work', deps, 'read_only', ctx)
  expect(symRes.ok).toBe(false)
  expect(symRes.text).toContain('refusing')
  const otherConv = await runToolDetailed(call('Read', { file_path: '/data/outputs/other/1.txt' }), '/work', deps, 'read_only', ctx)
  expect(otherConv.ok).toBe(false)
  expect(otherConv.executed).toBe(false)

  // 2. N7: Grep and Glob outside write_root get outsideWriteRoot: true
  const grepOut = await runToolDetailed(call('Grep', { pattern: 'secret', path: '/outside' }), '/work', deps, 'read_only', ctx)
  expect(grepOut.ok).toBe(false)
  expect(grepOut.executed).toBe(false)
  const globOut = await runToolDetailed(call('Glob', { pattern: '*.txt', path: '../outside' }), '/work', deps, 'read_only', ctx)
  expect(globOut.ok).toBe(false)
  expect(globOut.executed).toBe(false)

  // 3. P2-5 / N15: Partial Read (limit: 1) blocks Write on existing file, allows Edit
  await runToolDetailed(call('Read', { file_path: 'doc.txt', limit: 1 }), '/work', deps, 'write', ctx)
  const blindOverwrite = await runToolDetailed(call('Write', { file_path: 'doc.txt', content: 'new full' }), '/work', deps, 'write', ctx)
  expect(blindOverwrite.ok).toBe(false)
  expect(blindOverwrite.text).toContain('partial')
  const editAfterPartial = await runToolDetailed(call('Edit', { file_path: 'doc.txt', old_string: 'line1', new_string: 'L1' }), '/work', deps, 'write', ctx)
  expect(editAfterPartial.ok).toBe(true)

  // 4. Full Read allows Write, then external mtime bump blocks stale Edit & Write until re-read
  await runToolDetailed(call('Read', { file_path: 'doc.txt' }), '/work', deps, 'write', ctx)
  mtimes.set('/work/doc.txt', 999)
  const staleEdit = await runToolDetailed(call('Edit', { file_path: 'doc.txt', old_string: 'x', new_string: 'y' }), '/work', deps, 'write', ctx)
  expect(staleEdit.ok).toBe(false)
  expect(staleEdit.text).toContain('stale')
  const staleWrite = await runToolDetailed(call('Write', { file_path: 'doc.txt', content: 'overwrite' }), '/work', deps, 'write', ctx)
  expect(staleWrite.ok).toBe(false)
  expect(staleWrite.text).toContain('stale')

  // 5. Same-millisecond size change in Bash snapshot invalidates filesRead (and createdMtimes)
  await runToolDetailed(call('Read', { file_path: 'doc.txt' }), '/work', deps, 'write', ctx)
  expect((ctx.filesRead as Map<string, { full: boolean; mtimeMs?: number }>).has('/work/doc.txt')).toBe(true)
  const snapPre: WriteRootSnapshot = {
    complete: true,
    files: new Map([['/work/doc.txt', { size: 17, mtimeMs: 999 }]]),
  }
  const snapPostSameMs: WriteRootSnapshot = {
    complete: true,
    files: new Map([['/work/doc.txt', { size: 42, mtimeMs: 999 }]]),
  }
  recordSnapshotDiff(snapPre, snapPostSameMs, ctx)
  expect((ctx.filesRead as Map<string, { full: boolean; mtimeMs?: number }>).has('/work/doc.txt')).toBe(false)
  const afterBashSameMs = await runToolDetailed(call('Write', { file_path: 'doc.txt', content: 'overwrite' }), '/work', deps, 'write', ctx)
  expect(afterBashSameMs.ok).toBe(false)
  expect(afterBashSameMs.text).toContain('unread')

  // 6. Multi-byte UTF-8 files (e.g. Polish text / multi-byte characters) compare UTF-8 bytes vs sourceSize without false truncation
  const multiByte = 'zażółć gęślą jaźń — '.repeat(120)
  const multiByteSize = new TextEncoder().encode(multiByte).length
  expect(multiByteSize - multiByte.length).toBeGreaterThan(512)
  f.files.set('/work/pl.txt', multiByte)
  mtimes.set('/work/pl.txt', 200)
  const utf8StatDeps: Deps = {
    ...deps,
    statFile: async (p): Promise<FsStat> => {
      if (p === '/work/pl.txt') return { kind: 'file', size: multiByteSize, mtimeMs: mtimes.get(p) ?? 0, isLink: false, realPath: p }
      return deps.statFile!(p)
    },
  }
  const plRead = await runToolDetailed(call('Read', { file_path: 'pl.txt' }), '/work', utf8StatDeps, 'write', ctx)
  expect(plRead.ok).toBe(true)
  expect(plRead.readMeta?.hostTruncated).toBeUndefined()
  expect((ctx.filesRead as Map<string, { full: boolean }>).get('/work/pl.txt')?.full).toBe(true)
  const plWrite = await runToolDetailed(call('Write', { file_path: 'pl.txt', content: 'updated pl' }), '/work', utf8StatDeps, 'write', ctx)
  expect(plWrite.ok).toBe(true)
})

test('AC6 (G8 / R6-6): commandMayWriteOutsideWriteRoot catches variable/relative/absolute writes while ignoring read-only commands and comments', () => {
  expect(commandMayWriteOutsideWriteRoot('echo x > ../f.txt', '/work', '/work')).toBe(true)
  expect(commandMayWriteOutsideWriteRoot('echo x > $PWD/../f1b.txt', '/work', '/work')).toBe(true)
  expect(commandMayWriteOutsideWriteRoot('echo x > "$OLDPWD/f"', '/work', '/work')).toBe(true)
  expect(commandMayWriteOutsideWriteRoot('touch ${PWD%/*}/f', '/work', '/work')).toBe(true)
  expect(commandMayWriteOutsideWriteRoot('echo x > /tmp/seq.txt', '/work', '/work')).toBe(true)
  expect(commandMayWriteOutsideWriteRoot('touch ~/secret', '/work', '/work')).toBe(true)
  expect(commandMayWriteOutsideWriteRoot('FOO=~/bar tee out.txt', '/work', '/work')).toBe(true)
  expect(commandMayWriteOutsideWriteRoot('cd .. && touch ../escape.txt', '/work/sub', '/work')).toBe(true)

  // Read-only commands, inside paths, standard streams, leading wrappers, and comments -> false
  expect(commandMayWriteOutsideWriteRoot('cat /etc/hostname', '/work', '/work')).toBe(false)
  expect(commandMayWriteOutsideWriteRoot('cd /tmp && pwd', '/work', '/work')).toBe(false)
  expect(commandMayWriteOutsideWriteRoot('/usr/bin/env python3 t.py', '/work', '/work')).toBe(false)
  expect(commandMayWriteOutsideWriteRoot('pytest -q 2>/dev/stderr', '/work', '/work')).toBe(false)
  expect(commandMayWriteOutsideWriteRoot('cp a.txt b.txt # /etc/outside', '/work', '/work')).toBe(false)
  expect(commandMayWriteOutsideWriteRoot('echo x > /dev/null 2>&1', '/work', '/work')).toBe(false)
  expect(commandMayWriteOutsideWriteRoot('cat /work/sub/a.txt', '/work', '/work')).toBe(false)
  expect(commandMayWriteOutsideWriteRoot('git show HEAD~1 && git diff a..b', '/work', '/work')).toBe(false)
  expect(commandMayWriteOutsideWriteRoot('curl -s https://api.example.invalid/v1/models', '/work', '/work')).toBe(false)
})

test('B-3 (N5 / N6 / G8): possible_outside_write is judged per command; reads are not flagged, wrapped and piped writes are', () => {
  const mustNot = [
    'ls /usr/lib 2>/dev/null | head -3',
    'cat /etc/hostname > /dev/null',
    'grep foo /etc/hosts > result.txt',
    'ls /etc > out.txt',
    'git -C /other/repo log',
    'python3 /usr/lib/x/tool.py --help',
    "echo '>' ; cat /etc/hosts",
    'cat /etc/hostname',
    'ls ..',
    'cd /tmp && pwd',
    'echo x > /work/sub/out.txt',
    'cp /work/a.txt /work/sub/b.txt',
    'cp /etc/hosts .',
    'ln -s /etc/passwd link',
    'dd if=/dev/zero of=out.bin count=1',
    'echo x 2>&1 > /dev/fd/2',
    'git commit -am "fix /tmp handling"',
    'ls | xargs rm',
    'command -v rm',
    'echo $(dirname "$PWD")',
    'mv a.txt b.txt',
    'rsync -a /etc/skel/ ./skel/',
  ]
  const must = [
    'sudo rm -rf /tmp/w/other',
    'cat a | sudo tee /etc/x',
    'find /tmp -name x -delete',
    'find /tmp -name x -exec rm {} \\;',
    'ls /tmp/x | xargs rm',
    'xargs -I{} cp {} /tmp < list',
    'echo x >| /tmp/f',
    'echo x > ../f',
    'cp a /tmp/f',
    'cd .. && echo x > f',
    'git -C /other/repo commit -am x',
    `python3 -c "open('../escape.txt','w').write('x')"`,
    // kept from 0.5.0
    'cd /tmp && echo x > f.txt',
    'echo x > $PWD/../f',
    'echo x > "$(dirname "$PWD")/f"',
    'touch "$(dirname "$PWD")/x"',
    'echo x | tee /tmp/out',
    'mv a.txt ../b',
    'touch ~/x',
    'echo x>/tmp/f',
    'nohup sh -c "echo x > /tmp/x"',
    'timeout 5 nice -n 3 rm /tmp/x',
    'env A=1 stdbuf -oL tee /tmp/x',
    'cat list | xargs rm',
    'tar xzf a.tgz -C /tmp',
    'sed -i s/a/b/ ../x',
    'mv /tmp/x .',
    'mv ../secret.txt .',
    'rsync -a --remove-source-files /tmp/in/ ./in/',
  ]
  for (const c of mustNot) {
    if (commandMayWriteOutsideWriteRoot(c, '/work', '/work')) throw new Error('flagged but must not be: ' + c)
  }
  for (const c of must) {
    if (!commandMayWriteOutsideWriteRoot(c, '/work', '/work')) throw new Error('not flagged but must be: ' + c)
  }
})

test('B-R9 / B-R10 / B-R11: the reviewer table (132 rows), nesting past the depth limit, and the length bound', () => {
  const rows: [string, boolean][] = [
    ["cat > /etc/x <<EOF\nhello\nEOF", true],
    ["cat <<EOF > out.txt\nrm -rf /etc/passwd\nEOF", false],
    ["cat <<'EOF' > notes.md\nRun: echo hi > /tmp/log\nEOF", false],
    ["python3 - <<EOF\nopen(\"/etc/x\",\"w\").write(\"y\")\nEOF", true],
    ["cat <<< \"data\" > /tmp/f", true],
    ["grep foo <<< \"$x\"", false],
    ["tee >(gzip > /tmp/x.gz) < in.txt", true],
    ["diff <(ls) <(ls /etc)", false],
    ["ls > >(tee log.txt)", false],
    ["(cd /tmp && ls) && rm -f out.txt", false],
    ["(cd /tmp && rm -f out.txt)", true],
    ["f() { rm -rf /etc/x; }; f", true],
    ["touch /tmp/{a,b}", true],
    ["rm -rf {/etc,/usr}/junk", true],
    ["touch {a,b}.txt", false],
    ["rm /tmp/*.log", true],
    ["rm ../*", true],
    ["D=/etc/foo; rm -rf \"$D\"", true],
    ["D=/etc/foo; rm -rf $D/x", true],
    ["OUT=/tmp/o; echo x > \"$OUT\"", true],
    ["rm -rf \\\n  /etc/x", true],
    ["echo hi > \\\n/tmp/x", true],
    ["echo x # > /etc/x", false],
    ["echo \"#\" > /tmp/x", true],
    ["echo a#b > /tmp/x", true],
    ["echo \"a; rm /etc/x\"", false],
    ["echo 'x > /etc/y'", false],
    ["command -- rm /etc/x", true],
    ["rm -- /etc/x", true],
    ["cp -rt /tmp a b", true],
    ["cp -t /tmp a", true],
    ["cp a b /tmp/", true],
    ["tee -a /etc/hosts < x", true],
    ["printf x | sudo tee -a /etc/hosts >/dev/null", true],
    ["install -D build/app /usr/local/bin/app", true],
    ["install -m755 -d /opt/app", true],
    ["rsync -a src/ /backup/", true],
    ["rsync -a /etc/ ./etc-copy/", false],
    ["tar xzf a.tgz -C /opt", true],
    ["tar -C /opt -xzf a.tgz", true],
    ["tar czf /tmp/a.tgz src", true],
    ["tar czf a.tgz /etc", false],
    ["tar -xzf a.tgz", false],
    ["dd if=/dev/zero of=/tmp/x bs=1 count=1", true],
    ["dd if=/dev/sda of=disk.img", false],
    ["sed -i s/a/b/ /etc/x", true],
    ["sed --in-place=.bak s/a/b/ /etc/x", true],
    ["sed -n p /etc/x", false],
    ["perl -pi -e \"s/a/b/\" /etc/x", true],
    ["truncate -s 0 /var/log/x", true],
    ["ln -s /etc/passwd", false],
    ["ln -sf ./x /etc/link", true],
    ["ln -s /etc/passwd link", false],
    ["mkdir -p /opt/x", true],
    ["chmod -R 755 /usr/local/x", true],
    ["eval \"rm -rf /etc/x\"", true],
    ["busybox rm /etc/x", true],
    ["scp a.txt /tmp/", true],
    ["sort -o /etc/x in.txt", true],
    ["gzip /tmp/f", true],
    ["git -C /other log --oneline", false],
    ["git -C /other checkout -- .", true],
    ["git clone https://example.invalid/r.git /tmp/r", true],
    ["git worktree add ../wt", true],
    ["git stash", false],
    ["git commit -am x", false],
    ["git branch -D old", false],
    ["find /tmp -name x -delete", true],
    ["find . -name \"*.o\" -delete", false],
    ["find . -exec cp {} /tmp \\;", true],
    ["find /etc -name x -exec cat {} \\;", false],
    ["find /tmp -type f -print0 | xargs -0 rm", true],
    ["xargs -0 rm < list", true],
    ["ls | xargs rm", false],
    ["cat list | xargs rm", true],
    ["time rm /etc/x", true],
    ["nice -n 10 rm /etc/x", true],
    ["timeout -s KILL 5 rm /etc/x", true],
    ["sudo -u root rm /etc/x", true],
    ["sudo -E rm /etc/x", true],
    ["env -i PATH=/bin rm /etc/x", true],
    ["nohup rm /etc/x &", true],
    ["exec 3>/etc/x", true],
    ["cat f 1<>/etc/x", true],
    ["echo x >&2", false],
    ["echo x 2>&-", false],
    ["echo x >& /tmp/f", true],
    ["ls >/dev/null 2>&1", false],
    ["bash -c 'echo x > /tmp/f'", true],
    ["sh -c \"cd /tmp && rm x\"", true],
    ["python3 -c \"import shutil; shutil.rmtree('/tmp/w/other')\"", true],
    ["python3 /usr/lib/x/tool.py --help", false],
    ["node -e \"console.log(require('fs').readFileSync('/etc/hosts','utf8'))\"", true], // reviewer wants false; inline interpreter code naming an outside path stays flagged (read vs write is not told apart)
    ["python3 -c \"print(open('/etc/hosts').read())\"", true], // reviewer wants false; inline interpreter code naming an outside path stays flagged (read vs write is not told apart)
    ["cd /tmp && pwd", false],
    ["cd /tmp; rm x", true],
    ["cd sub && cd ../.. && rm x", true],
    ["pushd /tmp; popd; rm local.txt", false],
    ["cat /etc/hosts | grep x > out.txt", false],
    ["ls -la /etc /usr 2>/dev/null | head", false],
    ["grep -r foo /usr/include > hits.txt", false],
    ["wc -l /etc/passwd", false],
    ["cat /etc/os-release", false],
    ["head -c 100 /dev/urandom > rnd.bin", false],
    ["curl -s https://example.invalid/x -o /tmp/x", true],
    ["curl -sO https://example.invalid/x", false],
    ["wget -qO- https://example.invalid | head", false],
    ["wget https://example.invalid/x", false],
    ["wget -P /tmp https://example.invalid/x", true],
    ["unzip a.zip -d /opt/a", true],
    ["unzip -l /tmp/a.zip", false],
    ["mktemp", false],
    ["mktemp -d", false],
    ["TMPDIR=/tmp mktemp", false],
    ["mv /tmp/x .", true],
    ["mv a.txt b.txt", false],
    ["echo ok > \"./out file.txt\"", false],
    ["echo x > $PWD/../f", true],
    ["echo x >\"$HOME/f\"", true],
    ["make install", false],
    ["npm test 2>&1 | tail -5", false],
    ["if [ -f /etc/x ]; then cat /etc/x; fi", false],
    ["test -d /usr/lib && echo yes", false],
    ["for f in /etc/*.conf; do cp \"$f\" .; done", false],
    ["for f in *.txt; do cp \"$f\" /tmp/; done", true],
    ["while read l; do echo \"$l\" >> /tmp/log; done < in", true],
    ["[ -w /etc ] || echo no", false],
    ["echo $((1>2))", false],
    ["echo \"$(ls /etc)\" > list.txt", false],
    ["x=$(cat /etc/hosts); echo \"$x\" > h.txt", false],
    ["crontab -l > cron.txt", false],
    ["ssh host \"rm -rf /tmp/x\"", false],
    // past the nesting depth the inner command is not analysed: flagged
    [(() => { let s = 'rm /etc/x'; for (let i = 0; i < 12; i++) s = 'bash -c ' + JSON.stringify(s); return s })(), true],
    ["D=sub; rm -rf \"$D\"", false],
    ['cp -rt sub a b', false],
    ['sed --in-place s/a/b/ local.txt', false],
    ['gzip -c /etc/x > x.gz', false],
    ['scp a.txt host:/tmp/', false],
  ]
  const wrong: string[] = []
  for (const [c, want] of rows) if (commandMayWriteOutsideWriteRoot(c, '/home/u/proj', '/home/u/proj') !== want) wrong.push(JSON.stringify(c) + ' want ' + want)
  expect(wrong).toEqual([])

  // B-R9: a 300 KB line is not analysed; it is flagged with a warning, well under a second.
  const ctx = { writeRoot: '/w' } as ToolRunContext
  for (const big of ['rm ' + '$('.repeat(100000), 'cd a; '.repeat(50000) + 'rm x', 'rm ${' + 'PWD'.repeat(100000), 'echo ' + 'a '.repeat(150000)]) {
    const t0 = performance.now()
    expect(commandMayWriteOutsideWriteRoot(big, '/w', '/w', ctx)).toBe(true)
    expect(performance.now() - t0).toBeLessThan(200)
  }
  expect(ctx.snapshotWarnings!.some(w => /too long to analyse/.test(w))).toBe(true)
  // Just under the bound the analysis runs and stays fast.
  const procSub = (() => { let s = 'x'; while (s.length < 19800) s = 'cat > >(' + s + ')'; return 'echo ' + s })()
  expect(commandMayWriteOutsideWriteRoot(procSub, '/w', '/w')).toBe(true) // nesting past the depth limit fails closed
  const manyVars = Array.from({ length: 2600 }, (_, i) => 'v' + i.toString(36) + '=x').join(';')
  const subshellCopies = (manyVars + ';' + '('.repeat(20000)).slice(0, 19990)
  expect(commandMayWriteOutsideWriteRoot(subshellCopies, '/w', '/w')).toBe(true) // subshell nesting past the limit fails closed
  expect(commandMayWriteOutsideWriteRoot('(' .repeat(64) + 'rm x' + ')'.repeat(64), '/w', '/w')).toBe(false)
  for (const mid of [subshellCopies, 'rm ' + '$('.repeat(6000), 'cd a; '.repeat(3300) + 'rm x', 'rm ${' + 'PWD'.repeat(6600), 'echo x > ${' + 'PWD'.repeat(6600), procSub, 'rm {' + ','.repeat(19990), 'rm ' + '{a'.repeat(9990)]) {
    const t0 = performance.now()
    commandMayWriteOutsideWriteRoot(mid, '/w', '/w')
    expect(performance.now() - t0).toBeLessThan(500)
  }
})

test('r8 round 3 (review2 N7 / N8): the second reviewer table (85 rows): here-strings, heredoc piped to a shell, $\'..\' quoting, nested braces, substitutions, wrappers, git config --global, tar list', () => {
  const rows: [string, boolean][] = [
    ["grep foo <<< \"$x\"\nrm -rf /tmp/build", true], // here-string then outside rm
    ["cat <<< hello > out.txt\nrm -rf /etc/x\nhello", true], // here-string word reused as delimiter
    ["tr a b <<<abc\necho done > /tmp/log", true], // here-string then outside redirect
    ["cat <<'EOF' | sh\nrm -rf /etc/x\nEOF", true], // heredoc piped into sh
    ["cat <<EOF | bash\ntouch /tmp/x\nEOF", true], // heredoc piped into bash
    ["bash <<EOF\nrm /etc/x\nEOF", true], // heredoc to bash
    ["sh -s <<EOF\nrm /etc/x\nEOF", true], // heredoc to sh -s
    ["cat <<EOF > out.txt\nrm -rf /etc/passwd\nEOF", false], // heredoc data
    ["cat <<-EOF > out.txt\n\trm /etc/x\n\tEOF\ntouch ok.txt", false], // <<- data
    ["cat <<A <<B > o.txt\nrm /etc/a\nA\nrm /etc/b\nB\nrm /etc/c", true], // two heredocs then outside rm
    ["cat <<EOF > a.txt; rm /etc/x\nbody\nEOF", true], // cmd after heredoc op on same line
    ["echo \"<<EOF\" > out.txt\nrm /etc/x", true], // << inside quotes
    ["cat <<EOF > out.txt\nunterminated", false], // unterminated heredoc
    ["rm -rf $'/etc/x'", true], // ANSI-C quoted abs path
    ["cp a.txt $'/tmp/b'", true], // ANSI-C cp dest
    ["rm $\"/etc/x\"", true], // locale quoted
    ["rm {a,{/etc,/usr}/x}", true], // nested braces
    ["rm {/etc/x,a}", true], // one-level brace
    ["echo $(rm /etc/x)", true], // cmd subst
    ["tmp=$(mktemp); echo x > \"$tmp\"", true], // mktemp then write
    ["echo `touch /tmp/x`", true], // backtick
    ["mktemp", false], // mktemp no args writes /tmp -- reviewer wants true; coordinator decision: mktemp with no target argument is not flagged
    ["mktemp -d", false], // mktemp -d -- reviewer wants true; coordinator decision: mktemp with no target argument is not flagged
    ["setsid rm /etc/x", true], // setsid wrapper
    ["ionice -c3 rm /etc/x", true], // ionice wrapper
    ["taskset -c 0 rm /etc/x", true], // taskset wrapper
    ["git config --global user.name x", true], // git config --global
    ["git config --system core.x y", true], // git config --system
    ["bash -c -- \"rm /etc/x\"", true], // bash -c --
    ["(D=sub); rm -rf $D/x", true], // var set in subshell, used outside (rm /x)
    ["echo hi >/tmp/x", true], // redirect no space
    [">/tmp/x echo hi", true], // redirect first
    ["echo hi >|/tmp/x", true], // clobber
    ["echo hi &>>/tmp/x", true], // &>>
    ["echo hi >& /tmp/x", true], // >& file
    ["exec 3>/tmp/fd", true], // exec fd
    [": > /tmp/x", true], // colon truncate
    ["echo x | sudo tee -a /etc/hosts >/dev/null", true], // sudo tee
    ["ls /etc | xargs -I{} cp {} /tmp/", true], // xargs cp
    ["curl -sSLo /tmp/x https://example.invalid/a", true], // curl cluster o
    ["tar -xzf a.tgz -C /opt", true], // tar -C
    ["sort -uo /tmp/x in", true], // sort cluster
    ["git -C /tmp/repo commit -m x", true], // git -C outside
    ["perl -pi -e \"s/a/b/\" /etc/hosts", true], // perl -pi
    ["cd .. && rm -rf build", true], // cd parent
    ["{ cd /tmp; rm x; }", true], // brace group cd
    ["if cd /tmp; then rm x; fi", true], // if cd
    ["f() { rm /etc/x; }; f", true], // function
    ["install -m 755 a.sh ~/bin/", true], // install home
    ["rsync -av ./ /backup/", true], // rsync dest
    ["ln -sf /etc/passwd /tmp/link", true], // ln dest outside
    ["rm \\\n/etc/x", true], // continuation
    ["echo a#b > /tmp/x", true], // # inside word
    ["rm /et\\c/x", true], // escaped char
    ["rm \"/e\"'tc/x'", true], // mixed quotes
    ["tar -tzf /tmp/a.tgz", false], // tar list outside archive
    ["tar -tvf ~/backup.tar", false], // tar list home archive
    ["tar --list -f /tmp/a.tar", false], // tar --list
    ["zstd -d /tmp/x.zst -o out", false], // zstd -o inside
    ["ls -la /etc", false], // ls
    ["cat /etc/passwd | grep root > users.txt", false], // read + inside redirect
    ["cp /etc/hosts .", false], // copy in
    ["cp -r /etc/ssh ./ssh-copy", false], // copy dir in
    ["diff <(sort /etc/a) <(sort /etc/b) > d.txt", false], // procsub reads
    ["echo hi # > /tmp/x", false], // comment
    ["echo hi 2>/dev/null >/dev/stderr", false], // dev
    ["find /etc -name \"*.conf\" -exec cp {} . \\;", false], // find exec cp in
    ["find . -name \"*.o\" -exec rm {} +", false], // find exec rm inside
    ["git clone https://git.example.invalid/a/b", false], // git clone into cwd
    ["scp a.txt host:/tmp/", false], // scp remote dest
    ["rsync -a src/ user@host:/x", false], // rsync remote
    ["gzip -dc /tmp/a.gz > out", false], // gzip stdout
    ["python3 script.py > out.txt", false], // python script
    ["git log --oneline > /dev/null", false], // git log
    ["cd sub && rm ../x", false], // cd sub then parent inside
    ["D=build; rm -rf $D", false], // var inside
    ["for f in *.txt; do mv \"$f\" \"${f%.txt}.md\"; done", true], // rename loop inside -- reviewer wants false; documented rule: a write target holding an unresolved expansion is flagged
    ["while read f; do touch \"$f.bak\"; done < list.txt", true], // loop touch inside -- reviewer wants false; documented rule: a write target holding an unresolved expansion is flagged
    ["ln /etc/passwd hard", false], // hard link in cwd
    ["sed -n 1p /etc/hosts > first.txt", false], // sed read
    ["awk \"{print}\" /etc/hosts > h.txt", false], // awk read
    ["printf \"%s\\n\" \"it's\" > notes.txt", false], // quote in double
    ["jq . /etc/x.json > out.json", false], // jq read
    ["make -C ../lib", false], // make other dir (no path write known)
    ["cmake -B build -S .", false], // cmake
    // controls
    ['echo "$(ls /etc)" > list.txt', false],
    ['echo $((1>2))', false],
    ["cat <<EOF > out.txt\n$(rm /etc/x)\nEOF", true],
    ["cat <<'EOF' > out.txt\n$(rm /etc/x)\nEOF", false],
    ['git config --global --get user.name', false],
    ['(cd /tmp; D=/x); rm -rf sub/$D', true],
    ['D=sub; (true); rm -rf $D/x', false],
    ['rm ' + Array.from({ length: 70 }, (_, i) => 'a' + i).join(',').replace(/^/, '{') + '}', true], // more than 64 brace words: flagged
  ]
  const wrong: string[] = []
  for (const [c, want] of rows) if (commandMayWriteOutsideWriteRoot(c, '/home/u/proj', '/home/u/proj') !== want) wrong.push(JSON.stringify(c) + ' want ' + want)
  expect(wrong).toEqual([])
})

test('r8 round 4 (review3 B3-3 / B3-7): the third reviewer table (rows.json, rows2.json, fn.json rows now right) plus the generic option rule, function/coproc, backslashes, sudo clusters, chdir, opaque code, git path options, awk, ln -s', () => {
  const rows: [string, boolean][] = [
    ["npm install --prefix /opt/app express", true],
    ["pip install --target /usr/local/lib/py requests", true],
    ["pip install -r requirements.txt", false],
    ["make -C /tmp/build install", true],
    ["make install DESTDIR=/srv/pkg", true],
    ["cargo build --target-dir /tmp/tgt", true],
    ["cargo test", false],
    ["docker build -t app .", false],
    ["cat src/a.ts 2>/tmp/err.log", true],
    ["node build.js 1>>/var/log/build.log", true],
    ["exec 3>/tmp/fd3; echo hi >&3", true],
    ["exec >/tmp/all.log 2>&1\nls", true],
    ["exec 2>/dev/null; ls", false],
    ["FOO=1 BAR=2 ./run.sh > /tmp/out", true],
    ["sudo -u postgres psql -c 'select 1' > /tmp/q.txt", true],
    ["sudo -u www-data tee /var/www/index.html < index.html", true],
    ["echo data | tee >(gzip > /tmp/d.gz) local.txt", true],
    ["echo data | tee local.txt >/dev/null", false],
    ["rsync -av src/ /backup/src/", true],
    ["rsync -av /etc/hosts ./hosts.copy", false],
    ["rsync -av --delete src/ user@host:/srv/src/", false],
    ["scp build.tar /tmp/", true],
    ["scp user@host:/etc/hosts ./", false],
    ["curl -o /tmp/x.tgz https://example.invalid/x.tgz", true],
    ["curl -sSL https://example.invalid/x.tgz -o vendor/x.tgz", false],
    ["curl https://example.invalid --output=/tmp/o", true],
    ["wget -O /usr/local/bin/tool https://e.example.invalid/tool", true],
    ["wget -P /tmp https://e.example.invalid/f", true],
    ["wget https://e.example.invalid/f", false],
    ["git clone https://git.example.invalid/a/b /opt/b", true],
    ["git clone https://git.example.invalid/a/b vendor/b", false],
    ["git -C /other/repo commit -am x", true],
    ["git worktree add /tmp/wt main", true],
    ["git log --oneline > /tmp/log.txt", true],
    ["git diff HEAD~1 -- src", false],
    ["git status && git log -3", false],
    ["git archive -o /tmp/a.tar HEAD", true],
    ["git format-patch -o /tmp/patches HEAD~3", true],
    ["f() { echo x > /tmp/f.txt; }; f", true],
    ["function g { cp a.txt /srv/; }\ng", true],
    ["case $1 in a) rm -rf /var/tmp/cache ;; *) ls ;; esac", true],
    ["if [ -f a ]; then mv a /tmp/; fi", true],
    ["if [ -f a ]; then cat a; else echo none; fi", false],
    ["for f in src/*.ts; do cp \"$f\" /tmp/bak/; done", true],
    ["for f in src/*.ts; do wc -l \"$f\"; done", false],
    ["while read l; do echo \"$l\"; done < list.txt", false],
    ["cd /tmp && touch marker", true],
    ["cd src && touch marker", false],
    ["pushd /etc >/dev/null; cat hosts; popd", false],
    ["mkdir -p build && cd build && cmake .. && make", false],
    ["ln -sf $(pwd)/bin/tool ~/.local/bin/tool", true],
    ["cp -t /usr/local/bin ./tool", true],
    ["install -D -m755 tool /usr/local/bin/tool", true],
    ["mv -t /tmp a b c", true],
    ["tar -xzf a.tgz -C /opt", true],
    ["tar -czf /tmp/a.tgz src", true],
    ["tar -czf out.tgz src", false],
    ["unzip a.zip -d /opt/a", true],
    ["unzip -l a.zip", false],
    ["dd if=/dev/zero of=/tmp/img bs=1M count=1", true],
    ["sed -i 's/a/b/' /etc/hosts", true],
    ["sed -n '1,5p' /etc/hosts", false],
    ["perl -pi -e 's/a/b/' ../other/file", true],
    ["python3 -c \"open('/tmp/x','w').write('1')\"", true],
    ["python3 -m pytest -q", false],
    ["npx prettier --write src", false],
    ["echo hi >> ~/.bashrc", true],
    ["printf '%s\\n' x > \"$HOME/notes\"", true],
    ["cat <<'EOF' > /tmp/conf\nk=v\nEOF", true],
    ["cat <<EOF\n> /tmp/not-a-redirect\nEOF", false],
    ["ls -la /etc /usr | head", false],
    ["grep -rn foo /etc 2>/dev/null", false],
    ["find /var/log -name '*.log' -mtime +7 -delete", true],
    ["find . -name '*.pyc' -delete", false],
    ["find /etc -name hosts", false],
    ["chmod -R 755 /srv/www", true],
    ["chown kris: ./a", false],
    ["truncate -s 0 /var/log/app.log", true],
    ["ssh host 'rm -rf /tmp/x'", false],
    ["env -C /tmp touch x", true],
    ["timeout 5 bash -c 'echo 1 > /tmp/t'", true],
    ["nohup ./server > /tmp/server.log 2>&1 &", true],
    ["node -e \"require('fs').writeFileSync('/tmp/q','x')\"", true],
    ["export OUT=/tmp/o; echo x > $OUT", true],
    ["OUT=out.txt; echo x > \"$OUT\"", false],
    ["cp a.txt b.txt; cp b.txt c.txt", false],
    ["cp a.txt ..", true],
    ["cp a.txt ../sibling/", true],
    ["echo x > ./../../escape", true],
    ["tee -a /tmp/log <<< 'x'", true],
    ["sort -o /tmp/sorted data.txt", true],
    ["sort data.txt -o sorted.txt", false],
    ["patch -p1 < fix.diff", false],
    ["docker compose up -d", false],
    ["(cd /tmp; touch x)", true],
    ["mkdir /tmp/x 2>/dev/null || true", true],
    ["ls > /dev/null 2>&1", false],
    ["echo x >/dev/stderr", false],
    ["go build -o /usr/local/bin/app ./cmd/app", true],
    ["go build -o bin/app ./cmd/app", false],
    ["gcc -o /tmp/a.out main.c", true],
    ["openssl req -new -key k.pem -out /etc/ssl/req.csr", true],
    ["cp a.txt b.txt", false],
    ["echo \"> /tmp/notaredirect\"", false],
    ["echo '$(rm -rf /tmp)'", false],
    ["echo $(cat /etc/hostname) > host.txt", false],
    ["diff <(sort a) <(sort b)", false],
    ["awk '{print > \"/tmp/awk.out\"}' data.txt", false],
    ["jq . data.json > /tmp/pretty.json", true],
    ["yes | head -5 > five.txt", false],
    ["function g { cp a.txt /srv/; }", true],
    ["function g() { cp a.txt /srv/; }", true],
    ["function g {\n  rm -rf /var/cache/app\n}", true],
    ["g() {\n  rm -rf /var/cache/app\n}", true],
    ["{ cp a.txt /srv/; }", true],
    ["select x in a b; do cp $x /tmp; done", true],
    ["until false; do cp a /tmp; break; done", true],
    ["coproc cp a /tmp/x", true],
    ["[[ -f a ]] && cp a /tmp/", true],
    ["test -f a && cp a /tmp/", true],
    ["true || cp a /tmp/", true],
    ["cp a /tmp/ &", true],
    ["echo a |& tee /tmp/x", true],
    ["cat a > /tmp/x | cat", true],
    ["ls; >/tmp/empty", true],
    ["> /tmp/empty", true],
    ["echo x 1<>/tmp/rw", true],
    ["echo x >| /tmp/clob", true],
    ["echo x &>/tmp/both", true],
    ["echo x &>>/tmp/both", true],
    ["echo x 2>>/tmp/e", true],
    ["echo x >/tmp/a 2>&1 </dev/null", true],
    ["exec 4<>/tmp/lock", true],
    ["exec {fd}>/tmp/lockfile", true],
    ["env -i PATH=/bin cp a /tmp", true],
    ["env -u FOO cp a /tmp", true],
    ["sudo -E -u root cp a /etc/", true],
    ["sudo -iu root sh -c 'cp a /etc'", true],
    ["sudo --user=root cp a /etc/", true],
    ["doas -u root cp a /etc", true],
    ["nice -n 10 cp a /tmp", true],
    ["timeout -s KILL 5 cp a /tmp", true],
    ["command -v cp", false],
    ["builtin echo x > /tmp/b", true],
    ["eval 'cp a /tmp'", true],
    ["eval \"$CMD\"", true],
    ["source ./script.sh", false],
    ["bash script.sh", false],
    ["sh -c \"cp a /tmp\"", true],
    ["bash -lc 'cp a /tmp'", true],
    ["bash -euo pipefail -c 'cp a /tmp'", true],
    ["python3 - <<'EOF'\nopen('/tmp/x','w')\nEOF", true],
    ["cat <<EOF | sh\ncp a /tmp\nEOF", true],
    ["cp a.txt $TMPDIR/", true],
    ["cp a.txt \"${HOME}/x\"", true],
    ["cp a.txt ~user/x", true],
    ["cp a.txt /w/proj/sub/", false],
    ["cp a.txt /w/project-other/", true],
    ["cp a.txt /w/proj/../other", true],
    ["cp a.txt /w/proj//sub", false],
    ["cp -r src{,.bak}", false],
    ["cp a /tmp/{x,y}", true],
    ["mv src/{a,b}.ts /tmp", true],
    ["git -c core.hooksPath=/tmp/h commit -m x", false],
    ["git --git-dir=/other/.git --work-tree=/other checkout .", true],
    ["git stash", false],
    ["git checkout -- .", false],
    ["git apply --directory=/tmp x.patch", true],
    ["git config user.name x", false],
    ["git config --global user.name x", true],
    ["rm -rf -- /tmp/x", true],
    ["rm -rf \"/tmp/x\"", true],
    ["rm -rf '/tmp/x'", true],
    ["r\\m -rf /tmp/x", true],
    ["\"rm\" -rf /tmp/x", true],
    ["/bin/rm -rf /tmp/x", true],
    ["shred -u /tmp/x", true],
    ["ln -s /etc etc-link", false],
    ["ln -s /etc/passwd pw && echo x >> pw", true],
    ["touch $(mktemp)", true],
    ["cd \"$(mktemp -d)\" && touch x", true],
    ["cd - && touch x", true],
    ["cd && touch x", true],
    ["cd ~ && touch x", true],
    ["cd .. && touch x", true],
    ["cd src/.. && touch x", false],
    ["\\rm -rf /tmp/x", true],
    ["bash -c \"$X\"", true],
    ["sh -c \"$1\"", true],
    ["$CMD /tmp/x", true],
    ["command rm /tmp/x", true],
    ["sudo -su root cp a /etc", true],
    ["env --chdir=/tmp touch x", true],
    ["exec -a nm cp a /tmp", true],
    ["sudo -u root -- cp a /etc", true],
    ["sudo -nu root cp a /etc", true],
    // controls for this round
    ["gcc -o /tmp/a.out x.c", true],
    ["go build -o /usr/local/bin/app", true],
    ["openssl req -out /etc/ssl/x", true],
    ["npm install --prefix /opt/app", true],
    ["pip install --target /usr/lib/x pkg", true],
    ["DESTDIR=/srv/pkg make install", true],
    ["patch -d /opt/src -p1", true],
    ["ls -C /etc", false],
    ["grep -o /usr/bin file.txt", false],
    ["grep -C 3 foo /etc/hosts", false],
    ["ps -o pid", false],
    ["find . -name a -o -name b", false],
    ["git -C /other/repo log", false],
    ["gcc -o out x.c", false],
    ["make -C sub", false],
    ["curl -o /dev/null https://x.example.invalid", false],
    ["cargo build --target x86_64-unknown-linux-gnu", false],
    ["make -C /", false],
    ["foo --output-file=/tmp/x", true],
    ["foo --output /tmp/x", true],
    ["foo -o ../../x", false],
    ["foo -o ../x/../y", false],
    ["function g { cp a.txt b; }", false],
    ["coproc NAME { cp a /tmp/x; }", true],
    ["coproc cp a b", false],
    ["\\rm -rf x", false],
    ["sudo -nu root cp a b", false],
    ["sudo -D /tmp touch x", true],
    ["sudo --chdir=/tmp touch x", true],
    ["sudo -D sub touch x", false],
    ["env --chdir /tmp touch x", true],
    ["env -C sub touch x", false],
    ["$CMD x", false],
    ["X='ls'; bash -c \"$X\"", false],
    ["CMD=rm; $CMD /tmp/x", true],
    ["eval \"$(ssh-agent -s)\"", false],
    ["eval 'ls'", false],
    ["git apply --directory=sub x.patch", false],
    ["git --git-dir /other/.git --work-tree /other checkout .", true],
    ["git --work-tree /w/proj/sub checkout .", false],
    ["awk '{print $1}' data.txt", false],
    ["awk '{print > \"out.txt\"}' data.txt", false],
    ["awk '{print | \"cat > /tmp/x\"}' d", false],
    ["awk -F, '{print >> \"/tmp/a\"}' d", false],
    ["awk -f prog.awk d", false],
    ["ln -s /srv/shared od; echo x > od/new.txt", true],
    ["ln -s sub/real lk && echo x > lk", false],
    ["make -C ../lib", false],
    ["make -C ../../x install", false],
    ["foo --prefix ../../x", false],
  ]
  const wrong: string[] = []
  let slowest = 0
  for (const [c, want] of rows) {
    const t0 = performance.now()
    if (commandMayWriteOutsideWriteRoot(c, '/w/proj', '/w/proj') !== want) wrong.push(JSON.stringify(c) + ' want ' + want)
    slowest = Math.max(slowest, performance.now() - t0)
  }
  expect(wrong).toEqual([])
  expect(slowest).toBeLessThan(100)
})

test('r8 round 5 (review4 R4B-1 / 2 / 3 / 4 / 7 / 8): sudo and env clusters, git --output, the --out* rule and the tool table, wrappers excluded, awk not inspected but -i inplace, in-line ln -s forms', () => {
  const rows: [string, boolean][] = [
    ["sudo -uroot rm -rf /etc/x", true],
    ["sudo -uhttp rm /etc/x", true],
    ["env -uCC rm -rf /etc/x", true],
    ["sudo -iu root sh -c 'cp a /etc'", true],
    ["sudo -nu root cp a /etc", true],
    ["sudo -u postgres psql -c 'select 1'", false],
    ["sudo -uroot rm -rf x", false],
    ["sudo -D/tmp touch x", true],
    ["env -iC /tmp touch x", true],
    ["env -C/tmp touch x", true],
    ["sudo -xu root cp a /etc", false],
    ["git log --output=/tmp/x.txt", true],
    ["git diff --output /tmp/x.patch HEAD", true],
    ["git show --output=/tmp/s HEAD", true],
    ["git log --output=log.txt", false],
    ["./configure --prefix=/usr/local", false],
    ["./configure --prefix=/usr --sysconfdir=/etc", false],
    ["meson setup build --prefix=/usr", false],
    ["tree -C /etc/nginx", false],
    ["tree -L 2 -C /usr/share/doc", false],
    ["nm -o /usr/lib/x86_64-linux-gnu/libc.a", false],
    ["nm -C /usr/lib/libstdc++.so.6", false],
    ["objdump -d -C /usr/bin/ls", false],
    ["npm ls --prefix /opt/app", false],
    ["rpm --root /mnt/sysimage -qa", false],
    ["docker run --rm -v \"$PWD\":/src -w /src golang go build -o /src/bin/app", false],
    ["ssh host make -C /opt/app", false],
    ["kubectl exec pod -- tar -C /data -xf x.tar", false],
    ["foo -o /tmp/x", false],
    ["tsc --outDir /tmp/dist", true],
    ["tsc --outFile /tmp/bundle.js", true],
    ["esbuild src/a.ts --outfile=/tmp/x.js", true],
    ["babel src --out-file /tmp/x.js", true],
    ["gcc -o/tmp/a.out main.c", true],
    ["7z x a.7z -o/tmp/out", true],
    ["gcc -o /tmp/a.out main.c", true],
    ["go build -o /usr/local/bin/app", true],
    ["openssl req -out /etc/ssl/x", true],
    ["npm install --prefix /opt/app", true],
    ["pip install --target /usr/lib/x pkg", true],
    ["make -C /tmp/build install", true],
    ["make install DESTDIR=/srv/pkg", true],
    ["cargo build --target-dir /tmp/tgt", true],
    ["cmake -B /tmp/b -S .", true],
    ["patch -p1 -d /opt/src", true],
    ["tsc --outDir dist", false],
    ["gcc -o out main.c", false],
    ["7z x a.7z -o /tmp/out", false],
    ["go vet -o /tmp/x", false],
    ["make -C ../lib", false],
    ["ninja -C /tmp/b", true],
    ["DESTDIR=/srv/pkg make install", true],
    ["pnpm add --prefix /opt/x pkg", true],
    ["yarn add --cwd /opt/x pkg", true],
    ["yarn --cwd /opt/x add pkg", true],
    ["pip3 download -t/tmp/d pkg", true],
    ["pip show --target /usr/lib/x pkg", false],
    ["cargo install --root /opt/c ripgrep", true],
    ["cargo build --root /opt/c", false],
    ["cmake --install build --prefix /opt/p", true],
    ["cmake -S . --prefix /opt/p", false],
    ["meson install --destdir /srv/d", true],
    ["patch --directory=/opt/src -p1", true],
    ["cargo build --target x86_64-unknown-linux-gnu", false],
    ["valgrind --log-file=/tmp/vg.log ./a", false],
    ["foo --output /tmp/x", true],
    ["foo --out_dir=/tmp/x", true],
    ["cat --output /tmp/x", false],
    ["awk '{ if ($3 > \"/usr\") print }' data.txt", false],
    ["awk '{print > \"/tmp/awk.out\"}' data.txt", false],
    ["gawk -i inplace '{gsub(/a/,\"b\")}1' /etc/hosts", true],
    ["awk -i inplace '1' /etc/hosts", true],
    ["mawk -i inplace '{print $1}' data.txt", false],
    ["nawk -i inplace '1' /etc/hosts", true],
    ["awk -i inplace -f prog.awk /etc/hosts", true],
    ["ln -s /etc/passwd && echo x >> passwd", true],
    ["env -C sub ln -s ../../../etc/passwd pw && echo x >> sub/pw", true],
    ["ln -s /usr/bin/python3 bin/ && echo x > bin/readme", false],
    ["ln -s /usr/bin/python3 bin/ && echo x > bin/python3", true],
    ["ln -s /etc/passwd ./ && echo x > notes.txt", false],
    ["ln -s /etc/passwd ./ && echo x > passwd", true],
    ["ln -s /etc/a /etc/b dir && echo x > dir/a", true],
    ["ln -s /etc/a /etc/b dir && echo x > dir/c", false],
    ["ln -s /etc/passwd pw", false],
    ["ln -s /etc/passwd pw && mv pw pw.bak", false],
  ]
  const wrong: string[] = []
  let slowest = 0
  for (const [c, want] of rows) {
    const t0 = performance.now()
    if (commandMayWriteOutsideWriteRoot(c, '/w/proj', '/w/proj') !== want) wrong.push(JSON.stringify(c) + ' want ' + want)
    slowest = Math.max(slowest, performance.now() - t0)
  }
  expect(wrong).toEqual([])
  expect(slowest).toBeLessThan(100)
  // R4B-8 (d): write_root reached through a link (/alias -> /w): a source inside the real root is inside
  const ctx = { snapshotRealRoot: '/w' } as ToolRunContext
  expect(commandMayWriteOutsideWriteRoot('ln -s /w/real/sub lk && echo x > lk/a', '/alias', '/alias', ctx)).toBe(false)
  expect(commandMayWriteOutsideWriteRoot('ln -s /other/sub lk && echo x > lk/a', '/alias', '/alias', ctx)).toBe(true)
})

test('r8 round 6 (review5 R5B-1 / 2 / 3 / 4): --out* for shells and interpreters without inline code, python -m pip, ln / cp -t forms, ln -s value options, subcommand search', () => {
  const rows: [string, boolean][] = [
    ["python3 -m build --outdir /tmp/dist", true],
    ["deno compile --output /usr/local/bin/app main.ts", true],
    ["bun build ./i.ts --outdir /tmp/out", true],
    ["node build.mjs --outfile=/tmp/x.js", true],
    ["bash build.sh --output /tmp/x", true],
    ["python3 tool.py --out /tmp/x", true],
    ["python3 -m pip install --target /opt/lib x", true],
    ["python3 tool.py --out build/x", false],
    ["node build.mjs --outfile=dist/x.js", false],
    ["bash build.sh", false],
    ["python3 -m http.server --directory /srv", false],
    ["python3 script.py /etc/hosts", false],
    ["node -e 'console.log(1)'", false],
    ["python3 -m pip list --target /opt/lib", false],
    ["ln -s -t d /etc/a", false],
    ["ln -st d /etc/a", false],
    ["cp -t conf/ /etc/nginx/nginx.conf", false],
    ["cp -t /etc a.txt", true],
    ["cp --target-directory=/etc a.txt", true],
    ["ln -S .bak -s /etc/a pw && echo x > pw", true],
    ["ln -s -t d /etc/a && echo x > d/a", true],
    ["ln -s --target-directory=d /etc/a && echo x > d/a", true],
    ["ln -st . /etc/passwd && echo x >> passwd", true],
    ["npm --loglevel warn install --prefix /opt/x", true],
    ["cargo +nightly install --root /opt/c rg", true],
    ["pnpm --filter web add --prefix /opt/x react", true],
    ["pip --cache-dir /tmp/c install -t /opt/x y", true],
    ["npm ls --prefix /opt/app", false],
    ["npm --prefix /opt/app run build", false],
  ]
  const wrong: string[] = []
  let slowest = 0
  for (const [c, want] of rows) {
    const t0 = performance.now()
    if (commandMayWriteOutsideWriteRoot(c, '/w/proj', '/w/proj') !== want) wrong.push(JSON.stringify(c) + ' want ' + want)
    slowest = Math.max(slowest, performance.now() - t0)
  }
  expect(wrong).toEqual([])
  expect(slowest).toBeLessThan(100)
})

test('AC1: snapshotWriteRoot ignores .remember and snapshot_ignore, preserves __pycache__, aborts immediately at cap, and catches refused-stat sentinels', async () => {
  const f = fakeDeps()
  f.files.set('/work/a.py', '1')
  f.files.set('/work/__pycache__/a.cpython-312.pyc', 'pyc')
  f.files.set('/work/.remember/tmp/hook.json', 'remember')
  f.files.set('/work/dist/bundle.js', 'dist')
  f.files.set('/work/debug.log', 'log')
  let statCalls = 0
  let listCalls = 0
  const dirs = new Set(['/work', '/work/__pycache__', '/work/.remember', '/work/.remember/tmp', '/work/dist'])
  const d: Deps = {
    ...f.deps,
    statFile: async (p): Promise<FsStat> => {
      statCalls++
      if (dirs.has(p)) return { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: p }
      const t = f.files.get(p)
      if (t !== undefined) return { kind: 'file', size: t.length, mtimeMs: 100, isLink: false, realPath: p }
      throw new Error('ENOENT')
    },
    listDir: async (dir): Promise<FsDirEntry[]> => {
      listCalls++
      const prefix = dir === '/' ? '/' : dir + '/'
      const out = new Map<string, FsDirEntry>()
      for (const [p, txt] of f.files) {
        if (!p.startsWith(prefix)) continue
        const rest = p.slice(prefix.length)
        const slash = rest.indexOf('/')
        if (slash === -1) out.set(rest, { name: rest, kind: 'file', size: txt.length, mtimeMs: 100, isLink: false })
        else {
          const sub = rest.slice(0, slash)
          if (!out.has(sub)) out.set(sub, { name: sub, kind: 'dir', size: 0, mtimeMs: 0, isLink: false })
        }
      }
      return [...out.values()]
    },
  }

  const snap = await snapshotWriteRoot('/work', d, 5000, ['dist', '*.log'])
  expect(snap.complete).toBe(true)
  expect([...snap.files.keys()].sort()).toEqual(['/work/__pycache__/a.cpython-312.pyc', '/work/a.py'])

  // Cap overflow stops immediately without extra statFile/listDir calls on remaining entries
  for (let i = 0; i < 50; i++) f.files.set(`/work/extra/f${i}.txt`, 'x')
  dirs.add('/work/extra')
  statCalls = 0
  listCalls = 0
  const capped = await snapshotWriteRoot('/work', d, 2)
  expect(capped.complete).toBe(false)
  expect(listCalls).toBe(1) // only root listDir before cap hit
  expect(statCalls).toBeLessThanOrEqual(3) // root + at most first 2 entries

  // Refused-stat sentinel on a subdirectory: that folder is not tracked (r8 G1), the rest is complete
  const sentinelDeps: Deps = {
    ...d,
    statFile: async (p): Promise<FsStat> => {
      if (p === '/work/extra') return { kind: 'other', size: 0, mtimeMs: 0, isLink: true }
      return d.statFile!(p, { resolve: true })
    },
  }
  const sentSnap = await snapshotWriteRoot('/work', sentinelDeps, 5000)
  expect(sentSnap.complete).toBe(true)
  expect([...(sentSnap.notTracked ?? new Map()).entries()]).toEqual([['/work/extra', { rel: 'extra', why: 'list' }]])
  expect(sentSnap.files.has('/work/a.py')).toBe(true)
  expect([...sentSnap.files.keys()].some(p => p.startsWith('/work/extra/'))).toBe(false)
})

test('AC4 (F4): numbered Read with HOST_TRUNCATED_RE text in file content marks full: true without note and allows Write; real truncation blocks Write', async () => {
  const f = fakeDeps()
  const content1 = 'the token limit is 5\nshowing lines here\n'
  const content2 = 'const notice = "[truncated tool calls]"\n'
  f.files.set('/work/trunc.txt', content1)
  f.files.set('/work/loop_sample.ts', content2)
  f.files.set('/work/big.txt', 'l1\nl2\nl3\nl4\nl5\n')
  const mtimes = new Map<string, number>([
    ['/work/trunc.txt', 100],
    ['/work/loop_sample.ts', 100],
    ['/work/big.txt', 100],
  ])
  let readOverride: Record<string, string> = {
    '/work/trunc.txt': '     1→the token limit is 5\n     2→showing lines here\n',
    '/work/loop_sample.ts': '     1→const notice = "[truncated tool calls]"\n',
    '/work/big.txt': '     1→l1\n     2→l2\n... [3 lines omitted]',
  }
  const deps: Deps = {
    ...f.deps,
    fileExists: async p => f.files.has(p),
    statFile: async (p): Promise<FsStat> => {
      if (p === '/work') return { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: p }
      const txt = f.files.get(p)
      if (txt !== undefined) return { kind: 'file', size: txt.length, mtimeMs: mtimes.get(p) ?? 0, isLink: false, realPath: p }
      throw new Error('ENOENT')
    },
    realPath: async p => p,
    execHostTool: async (name, input) => {
      if (name === 'Read') {
        const p = String(input.file_path)
        return { text: readOverride[p] ?? f.files.get(p)!, ok: true }
      }
      if (name === 'Write') {
        const p = String(input.file_path)
        f.files.set(p, String(input.content))
        mtimes.set(p, (mtimes.get(p) ?? 0) + 1)
        return { text: 'wrote ' + p, ok: true }
      }
      return { text: 'ok', ok: true }
    },
  }
  const ctx: ToolRunContext = {
    writeRoot: '/work',
    filesRead: new Map(),
    filesCreated: new Set(),
    createdMtimes: new Map(),
    filesChanged: new Map(),
    hostTools: ['Read', 'Write', 'Edit', 'Bash'], // no Grep
  }

  const r1 = await runToolDetailed(call('Read', { file_path: 'trunc.txt' }), '/work', deps, 'write', ctx)
  expect(r1.ok).toBe(true)
  expect(r1.readMeta?.hostTruncated).toBeUndefined()
  expect(r1.text).not.toContain('truncated by host')
  expect((ctx.filesRead as Map<string, { full: boolean }>).get('/work/trunc.txt')?.full).toBe(true)
  const w1 = await runToolDetailed(call('Write', { file_path: 'trunc.txt', content: 'updated' }), '/work', deps, 'write', ctx)
  expect(w1.ok).toBe(true)

  const r2 = await runToolDetailed(call('Read', { file_path: 'loop_sample.ts' }), '/work', deps, 'write', ctx)
  expect(r2.readMeta?.hostTruncated).toBeUndefined()
  expect(r2.text).not.toContain('truncated by host')
  const w2 = await runToolDetailed(call('Write', { file_path: 'loop_sample.ts', content: 'updated2' }), '/work', deps, 'write', ctx)
  expect(w2.ok).toBe(true)

  // Real truncation on numbered output -> hostTruncated: true, note omits Grep when absent, Write blocked
  const r3 = await runToolDetailed(call('Read', { file_path: 'big.txt' }), '/work', deps, 'write', ctx)
  expect(r3.readMeta?.hostTruncated).toBe(true)
  expect(r3.text).toContain('truncated by host')
  expect(r3.text).toContain('5 lines total')
  expect(r3.text).not.toContain('Grep')
  const w3 = await runToolDetailed(call('Write', { file_path: 'big.txt', content: 'overwrite' }), '/work', deps, 'write', ctx)
  expect(w3.ok).toBe(false)
  expect(w3.text).toContain('truncated')
})

test('AC6 (F10 + R5-6): checkWriteContainment includes cwd and write_root; readSpillInPlugin caps unbounded spill reads', async () => {
  const f = fakeDeps()
  const bigSpill = Array.from({ length: 600 }, (_, i) => `row-${i + 1}-${'x'.repeat(60)}`).join('\n')
  f.files.set('/data/outputs/c1/1.txt', bigSpill)
  const deps: Deps = {
    ...f.deps,
    fileExists: async () => false,
    realPath: async p => p,
    execHostTool: async () => ({ text: 'ok', ok: true }),
  }
  const ctx: ToolRunContext = { writeRoot: '/work', conversationId: 'c1', filesRead: new Map(), filesCreated: new Set(), filesChanged: new Map() }
  const denied = await runToolDetailed(call('Write', { file_path: '../../escape.txt', content: 'x' }), '/work/sub', deps, 'write', ctx)
  expect(denied.ok).toBe(false)
  expect(denied.text).toContain('write_root (/work')
  expect(denied.text).toContain('cwd=/work/sub')
  expect(denied.text).toContain('Relative paths resolve from cwd, not write_root.')

  const spillRes = await runToolDetailed(call('Read', { file_path: '/data/outputs/c1/1.txt' }), '/work', deps, 'read_only', ctx)
  expect(spillRes.ok).toBe(true)
  expect(spillRes.text.length).toBeLessThan(30_000)
  expect(spillRes.text).toContain('spill file truncated to fit')
  expect(spillRes.text).toContain('offset/limit')
})

test('AC6 + AC7 (G9 / G10 / G15-R6-8): everReadPaths prevents repeat unread_overwrite, pycache excluded, walk snapshot + cap reuse, and numbered Read long-line byte safeguard', async () => {
  // G9: repeated Bash appends after a Read keep unread_overwrite off, while Write staleness still invalidates filesRead; pycache excluded
  const f = fakeDeps()
  f.files.set('/work/a.txt', '0\n')
  f.files.set('/work/unread.txt', 'u0\n')
  f.files.set('/work/__pycache__/mod.cpython-312.pyc', 'pyc0')
  const mtimes = new Map<string, number>([
    ['/work/a.txt', 100],
    ['/work/unread.txt', 100],
    ['/work/__pycache__/mod.cpython-312.pyc', 100],
  ])
  const dirs = new Set(['/work', '/work/__pycache__'])
  const d: Deps = {
    ...f.deps,
    fileExists: async p => f.files.has(p),
    statFile: async (p): Promise<FsStat> => {
      if (dirs.has(p)) return { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: p }
      const txt = f.files.get(p)
      if (txt !== undefined) return { kind: 'file', size: txt.length, mtimeMs: mtimes.get(p) ?? 0, isLink: false, realPath: p }
      throw new Error('ENOENT')
    },
    realPath: async p => p,
    listDir: async (dir): Promise<FsDirEntry[]> => {
      const prefix = dir === '/' ? '/' : dir + '/'
      const out = new Map<string, FsDirEntry>()
      for (const [p, txt] of f.files) {
        if (!p.startsWith(prefix)) continue
        const rest = p.slice(prefix.length)
        const slash = rest.indexOf('/')
        if (slash === -1) out.set(rest, { name: rest, kind: 'file', size: txt.length, mtimeMs: mtimes.get(p) ?? 0, isLink: false })
        else {
          const sub = rest.slice(0, slash)
          if (!out.has(sub)) out.set(sub, { name: sub, kind: 'dir', size: 0, mtimeMs: 0, isLink: false })
        }
      }
      return [...out.values()]
    },
    exec: async cmd => {
      if (cmd.includes('echo 1')) {
        f.files.set('/work/a.txt', '0\n1\n')
        mtimes.set('/work/a.txt', 200)
        f.files.set('/work/__pycache__/mod.cpython-312.pyc', 'pyc1')
        mtimes.set('/work/__pycache__/mod.cpython-312.pyc', 200)
      } else if (cmd.includes('echo 2')) {
        f.files.set('/work/a.txt', '0\n1\n2\n')
        mtimes.set('/work/a.txt', 300)
      } else if (cmd.includes('echo bad')) {
        f.files.set('/work/unread.txt', 'u1\n')
        mtimes.set('/work/unread.txt', 400)
      }
      return { exitCode: 0, stdout: 'ok', stderr: '' }
    },
  }
  const ctx: ToolRunContext = {
    writeRoot: '/work',
    filesRead: new Map(),
    everReadPaths: new Set(),
    filesCreated: new Set(),
    createdMtimes: new Map(),
    filesChanged: new Map(),
    filesChangedMeta: new Map(),
  }
  await runToolDetailed(call('read_file', { path: 'a.txt' }), '/work', d, 'write', ctx)
  await runToolDetailed(call('shell', { command: 'echo 1 >> a.txt' }), '/work', d, 'write', ctx)
  await runToolDetailed(call('shell', { command: 'echo 2 >> a.txt' }), '/work', d, 'write', ctx)
  await runToolDetailed(call('shell', { command: 'echo bad >> unread.txt' }), '/work', d, 'write', ctx)
  expect(ctx.filesChangedMeta?.get('/work/a.txt')).toEqual({ source: 'snapshot' })
  expect(ctx.filesChangedMeta?.get('/work/__pycache__/mod.cpython-312.pyc')).toEqual({ source: 'snapshot' })
  expect(ctx.filesChangedMeta?.get('/work/unread.txt')).toEqual({ source: 'snapshot', unread_overwrite: true })
  // Write staleness protection still active because filesRead entry was invalidated on Bash change!
  const staleWrite = await runToolDetailed(call('write_file', { path: 'a.txt', content: 'overwrite' }), '/work', d, 'write', ctx)
  expect(staleWrite.ok).toBe(false)
  expect(staleWrite.text).toContain('Read it first')
  await runToolDetailed(call('read_file', { path: 'a.txt' }), '/work', d, 'write', ctx)
  const freshWrite = await runToolDetailed(call('write_file', { path: 'a.txt', content: 'overwrite' }), '/work', d, 'write', ctx)
  expect(freshWrite.ok).toBe(true)

  // G10: snapshotCapExceeded short-circuits subsequent takeWriteRootSnapshot calls in the same turn
  let walks = 0
  const capDeps: Deps = {
    ...d,
    listDir: async dir => { walks++; return d.listDir!(dir) },
  }
  const capCtx: ToolRunContext = { writeRoot: '/work' }
  await snapshotWriteRoot('/work', capDeps, 1, undefined, capCtx)
  expect(capCtx.snapshotCapExceeded).toBe(true)
  expect(walks).toBe(1)
  const skippedSnap = await takeWriteRootSnapshot('/work', capDeps, capCtx)
  expect(skippedSnap.complete).toBe(false)
  expect(walks).toBe(1) // did NOT walk again!
  const capDiffCtx: ToolRunContext = { ...capCtx, filesChanged: new Map() }
  recordSnapshotDiff(skippedSnap, skippedSnap, capDiffCtx)
  expect(capDiffCtx.filesChangedComplete).toBe(false)
  expect(capDiffCtx.snapshotWarnings).toEqual(['files_changed may be incomplete: the snapshot entry cap was reached'])

  // G10: in a git repo takeWriteRootSnapshot is the directory walk: .git, .remember and snapshot_ignore are
  // skipped, every other file is listed, and the snapshot is complete (no process runner in deps)
  const gitCtx: ToolRunContext = { writeRoot: '/work', snapshotIgnore: ['ignored.log'] }
  f.files.set('/work/.git/HEAD', 'ref: refs/heads/main')
  f.files.set('/work/dirty.ts', '0123456789')
  f.files.set('/work/ignored.log', 'x')
  f.files.set('/work/.remember/x.json', 'x')
  dirs.add('/work/.git')
  dirs.add('/work/.remember')
  const gSnap = await takeWriteRootSnapshot('/work', d, gitCtx)
  expect(gSnap.complete).toBe(true)
  expect([...gSnap.files.keys()].sort()).toEqual(['/work/__pycache__/mod.cpython-312.pyc', '/work/a.txt', '/work/dirty.ts', '/work/unread.txt'])
  expect(gitCtx.snapshotWarnings).toBeUndefined()

  // G15 (R6-8): numbered single-line Read >30k whose content is truncated inside the single line by host -> hostTruncated: true
  const singleLine50k = 'Z'.repeat(50_000)
  f.files.set('/work/one-line.txt', singleLine50k)
  mtimes.set('/work/one-line.txt', 500)
  const r8Deps: Deps = {
    ...d,
    execHostTool: async (name) => {
      if (name === 'Read') return { text: '     1→' + 'Z'.repeat(2000), ok: true }
      return { text: 'ok', ok: true }
    },
  }
  const r8Ctx: ToolRunContext = { writeRoot: '/work', filesRead: new Map(), filesCreated: new Set(), createdMtimes: new Map(), filesChanged: new Map() }
  const r8 = await runToolDetailed(call('Read', { file_path: 'one-line.txt' }), '/work', r8Deps, 'write', r8Ctx)
  expect(r8.readMeta?.hostTruncated).toBe(true)
  const w8 = await runToolDetailed(call('Write', { file_path: 'one-line.txt', content: 'short' }), '/work', r8Deps, 'write', r8Ctx)
  expect(w8.ok).toBe(false)
  expect(w8.text).toContain('truncated')
})

// Portable read_file ranges: offset/limit have the host Read meaning (1-based), null counts as absent.
const rfCtx = (): ToolRunContext => ({ conversationId: 'c1', writeRoot: '/work', filesRead: new Map(), filesCreated: new Set(), filesChanged: new Map() })
const FIVE = 'l1\nl2\nl3\nl4\nl5'
const PARTIAL_PORTABLE = 'Error: refusing to overwrite existing file /work/r.txt after a partial or truncated read_file. Read the full file with read_file (no offset/limit) first, or use edit_file.'

test('portable read_file: the schema lists optional number offset and limit and the range description', () => {
  const rf = TOOL_SCHEMAS.find(s => s.function.name === 'read_file')!.function
  expect(rf.description).toBe('Read a text file and return its content; pass offset and limit to read a line range.')
  const params = rf.parameters as { properties: Record<string, { type: string; description: string }>; required: string[] }
  expect(params.properties.offset).toEqual({ type: 'number', description: 'Line number to start reading from' })
  expect(params.properties.limit).toEqual({ type: 'number', description: 'Number of lines to read' })
  expect(params.required).toEqual(['path'])
})

test('portable read_file: offset and limit return a 1-based line range with a header; the result is ok and carries the whole-file line count', async () => {
  const f = fakeDeps()
  f.files.set('/work/r.txt', FIVE)
  const ctx = rfCtx()
  const r = await runToolDetailed(call('read_file', { path: 'r.txt', offset: 2, limit: 2 }), '/work', f.deps, 'write', ctx)
  expect([r.ok, r.executed, r.toolName, r.text]).toEqual([true, true, 'read_file', '[file /work/r.txt: lines 2-3 of 5]\nl2\nl3'])
  expect(r.readMeta).toEqual({ filePath: '/work/r.txt', sourceLines: 5 })
  const only = await runToolDetailed(call('read_file', { path: 'r.txt', offset: 4 }), '/work', f.deps, 'write', rfCtx())
  expect(only.text).toBe('[file /work/r.txt: lines 4-5 of 5]\nl4\nl5')
  const limitOnly = await runToolDetailed(call('read_file', { path: 'r.txt', limit: 2 }), '/work', f.deps, 'write', rfCtx())
  expect(limitOnly.text).toBe('[file /work/r.txt: lines 1-2 of 5]\nl1\nl2')
  const past = await runToolDetailed(call('read_file', { path: 'r.txt', offset: 5, limit: 99 }), '/work', f.deps, 'write', rfCtx())
  expect(past.text).toBe('[file /work/r.txt: lines 5-5 of 5]\nl5')
  const floored = await runToolDetailed(call('read_file', { path: 'r.txt', offset: 2.9, limit: 1.9 }), '/work', f.deps, 'write', rfCtx())
  expect(floored.text).toBe('[file /work/r.txt: lines 2-2 of 5]\nl2')
})

test('portable read_file: a value that is not a number >= 1 falls back to offset 1 / no limit but the read still counts as ranged', async () => {
  const f = fakeDeps()
  f.files.set('/work/r.txt', FIVE)
  const whole = '[file /work/r.txt: lines 1-5 of 5]\n' + FIVE
  for (const args of [{ offset: 0 }, { offset: -3 }, { offset: '2' }, { limit: 0 }, { limit: -1 }, { limit: '2' }, { offset: 0, limit: 0 }]) {
    const ctx = rfCtx()
    const r = await runToolDetailed(call('read_file', { path: 'r.txt', ...args }), '/work', f.deps, 'write', ctx)
    expect([JSON.stringify(args), r.text]).toEqual([JSON.stringify(args), whole])
    const w = await runToolDetailed(call('write_file', { path: 'r.txt', content: 'new' }), '/work', f.deps, 'write', ctx)
    expect([JSON.stringify(args), w.ok, w.text]).toEqual([JSON.stringify(args), false, PARTIAL_PORTABLE])
  }
})

test('portable read_file: null offset and limit count as absent, so the raw text comes back and a later write_file is allowed', async () => {
  const f = fakeDeps()
  f.files.set('/work/r.txt', FIVE)
  for (const args of [{ offset: null, limit: null }, { offset: null }, { limit: null }, {}]) {
    const ctx = rfCtx()
    const r = await runToolDetailed(call('read_file', { path: 'r.txt', ...args }), '/work', f.deps, 'write', ctx)
    expect([JSON.stringify(args), r.text]).toEqual([JSON.stringify(args), FIVE])
    const w = await runToolDetailed(call('write_file', { path: 'r.txt', content: 'new' }), '/work', f.deps, 'write', ctx)
    expect([JSON.stringify(args), w.ok]).toEqual([JSON.stringify(args), true])
    f.files.set('/work/r.txt', FIVE)
  }
  // null on one side with a real value on the other is still ranged
  const mixed = await runToolDetailed(call('read_file', { path: 'r.txt', offset: null, limit: 2 }), '/work', f.deps, 'write', rfCtx())
  expect(mixed.text).toBe('[file /work/r.txt: lines 1-2 of 5]\nl1\nl2')
})

test('portable read_file: an empty file and an offset past the end are successful results; a trailing newline gives the same N as readMeta.sourceLines', async () => {
  const f = fakeDeps()
  f.files.set('/work/empty.txt', '')
  f.files.set('/work/nl.txt', 'a\nb\nc\n')
  f.files.set('/work/crlf.txt', 'a\r\nb\r\n')
  const empty = await runToolDetailed(call('read_file', { path: 'empty.txt', offset: 1 }), '/work', f.deps, 'write', rfCtx())
  expect([empty.ok, empty.text]).toEqual([true, '[file /work/empty.txt is empty (0 lines)]'])
  const emptyAhead = await runToolDetailed(call('read_file', { path: 'empty.txt', offset: 7, limit: 1 }), '/work', f.deps, 'write', rfCtx())
  expect([emptyAhead.ok, emptyAhead.text]).toEqual([true, '[file /work/empty.txt is empty (0 lines)]'])
  const past = await runToolDetailed(call('read_file', { path: 'nl.txt', offset: 4 }), '/work', f.deps, 'write', rfCtx())
  expect([past.ok, past.text, past.readMeta?.sourceLines]).toEqual([true, '[offset 4 is past end of file /work/nl.txt (3 lines)]', 3])
  const last = await runToolDetailed(call('read_file', { path: 'nl.txt', offset: 3 }), '/work', f.deps, 'write', rfCtx())
  expect([last.text, last.readMeta?.sourceLines]).toEqual(['[file /work/nl.txt: lines 3-3 of 3]\nc', 3])
  const crlf = await runToolDetailed(call('read_file', { path: 'crlf.txt', offset: 1 }), '/work', f.deps, 'write', rfCtx())
  expect([crlf.text, crlf.readMeta?.sourceLines]).toEqual(['[file /work/crlf.txt: lines 1-2 of 2]\na\nb', 2])
})

test('portable read_file: a ranged read is recorded as partial, so write_file is refused with the portable text; a full read allows it; a missing file is an error', async () => {
  const f = fakeDeps()
  f.files.set('/work/r.txt', FIVE)
  const ctx = rfCtx()
  await runToolDetailed(call('read_file', { path: 'r.txt', offset: 1, limit: 2 }), '/work', f.deps, 'write', ctx)
  const refused = await runToolDetailed(call('write_file', { path: 'r.txt', content: 'x' }), '/work', f.deps, 'write', ctx)
  expect([refused.ok, refused.executed, refused.text]).toEqual([false, false, PARTIAL_PORTABLE])
  expect(f.files.get('/work/r.txt')).toBe(FIVE)
  await runToolDetailed(call('read_file', { path: 'r.txt' }), '/work', f.deps, 'write', ctx)
  const allowed = await runToolDetailed(call('write_file', { path: 'r.txt', content: 'x' }), '/work', f.deps, 'write', ctx)
  expect(allowed.ok).toBe(true)
  const missing = await runToolDetailed(call('read_file', { path: 'nope.txt', offset: 1 }), '/work', f.deps, 'write', rfCtx())
  expect([missing.ok, missing.text.startsWith('Error: cannot read /work/nope.txt')]).toEqual([false, true])
})

test('portable read_file: a spill path of the conversation goes to the spill reader, ranged or not, and reports toolName read_file', async () => {
  const f = fakeDeps()
  const spill = Array.from({ length: 10 }, (_, i) => 'row-' + (i + 1)).join('\n')
  f.files.set('/data/outputs/c1/1.txt', spill)
  f.files.set('/data/outputs/c1/2.txt', '')
  const ranged = await runToolDetailed(call('read_file', { path: '/data/outputs/c1/1.txt', offset: 3, limit: 2 }), '/work', f.deps, 'write', rfCtx())
  expect([ranged.ok, ranged.toolName, ranged.text]).toEqual([true, 'read_file', '[spill file /data/outputs/c1/1.txt: lines 3-4 of 10]\nrow-3\nrow-4'])
  expect(ranged.readMeta).toEqual({ filePath: '/data/outputs/c1/1.txt', sourceLines: 10, isSpill: true })
  const whole = await runToolDetailed(call('read_file', { path: '/data/outputs/c1/1.txt' }), '/work', f.deps, 'write', rfCtx())
  expect([whole.toolName, whole.text]).toEqual(['read_file', '[spill file /data/outputs/c1/1.txt: lines 1-10 of 10]\n' + spill])
  const past = await runToolDetailed(call('read_file', { path: '/data/outputs/c1/1.txt', offset: 11 }), '/work', f.deps, 'write', rfCtx())
  expect([past.toolName, past.text]).toEqual(['read_file', '[offset 11 is past end of spill file /data/outputs/c1/1.txt (10 lines)]'])
  const empty = await runToolDetailed(call('read_file', { path: '/data/outputs/c1/2.txt' }), '/work', f.deps, 'write', rfCtx())
  expect([empty.toolName, empty.text]).toEqual(['read_file', '[spill file /data/outputs/c1/2.txt is empty (0 lines)]'])
  const gone = await runToolDetailed(call('read_file', { path: '/data/outputs/c1/9.txt' }), '/work', f.deps, 'write', rfCtx())
  expect([gone.ok, gone.toolName, gone.text.startsWith('Error: cannot read spill file /data/outputs/c1/9.txt')]).toEqual([false, 'read_file', true])
  // the spill reader keeps its own cap: 600 long lines are cut with its footer
  f.files.set('/data/outputs/c1/3.txt', Array.from({ length: 600 }, (_, i) => 'r' + i).join('\n'))
  const capped = await runToolDetailed(call('read_file', { path: '/data/outputs/c1/3.txt' }), '/work', f.deps, 'write', rfCtx())
  expect(capped.text).toContain('[spill file /data/outputs/c1/3.txt: lines 1-400 of 600]')
  expect(capped.text).toContain('[spill file truncated to fit (lines 1-400 of 600); pass offset/limit to read further lines]')
})

test('portable read_file: only a path strictly inside the conversation\'s spill folder is a spill read (another conversation, a sibling folder, the folder itself and a ".." path are normal files)', async () => {
  const f = fakeDeps()
  f.files.set('/data/outputs/c2/1.txt', 'other\nconv')
  f.files.set('/data/outputs/c1x/1.txt', 'sibling\nfolder')
  f.files.set('/data/outputs/c1/1.txt', 'own\nspill')
  f.files.set('/data/outputs/c1', 'folder as file')
  for (const [path, expected] of [
    ['/data/outputs/c2/1.txt', 'other\nconv'],
    ['/data/outputs/c1x/1.txt', 'sibling\nfolder'],
    ['/data/outputs/c1', 'folder as file'],
    ['/data/outputs/c1/../c2/1.txt', undefined],
  ] as const) {
    const r = await runToolDetailed(call('read_file', { path }), '/work', f.deps, 'write', rfCtx())
    if (expected !== undefined) expect([path, r.text]).toEqual([path, expected])
    else expect([path, r.text.startsWith('[spill file')]).toEqual([path, false])
  }
  // without a conversation id the spill path is read as a normal file (a direct runTool call)
  const noConv = await runToolDetailed(call('read_file', { path: '/data/outputs/c1/1.txt' }), '/work', f.deps, 'write', { ...rfCtx(), conversationId: undefined })
  expect(noConv.text).toBe('own\nspill')
})

test('portable read_file: a symlink escaping the spill folder is refused by the spill reader', async () => {
  const f = fakeDeps()
  f.files.set('/data/outputs/c1/1.txt', 'secret')
  const deps: Deps = { ...f.deps, realPath: async p => (p === '/data/outputs/c1/1.txt' ? '/etc/secret' : p) }
  const r = await runToolDetailed(call('read_file', { path: '/data/outputs/c1/1.txt' }), '/work', deps, 'write', rfCtx())
  expect([r.ok, r.executed, r.toolName]).toEqual([false, false, 'read_file'])
  expect(r.text).toBe('Error: refusing to read symlink escaping spill outputs directory: /data/outputs/c1/1.txt')
})

test('host Read with offset/limit then Write keeps the host partial-read refusal text verbatim', async () => {
  const f = fakeDeps()
  f.files.set('/work/h.txt', 'one\ntwo\nthree')
  const deps: Deps = { ...f.deps, callHostTool: async () => 'two' }
  const ctx = rfCtx()
  const read = await runToolDetailed(call('Read', { file_path: '/work/h.txt', offset: 2, limit: 1 }), '/work', deps, 'write', ctx)
  expect(read.ok).toBe(true)
  const refused = await runToolDetailed(call('Write', { file_path: '/work/h.txt', content: 'x' }), '/work', deps, 'write', ctx)
  expect([refused.ok, refused.text]).toEqual([false, 'Error: refusing to overwrite existing file /work/h.txt after a partial or truncated Read. Read the full file without offset/limit first, or use Edit.'])
  // execHostTool alone selects host mode too
  const viaExec: Deps = { ...f.deps, execHostTool: async () => ({ text: 'two', ok: true }) }
  const ctx2 = rfCtx()
  await runToolDetailed(call('Read', { file_path: '/work/h.txt', offset: 2, limit: 1 }), '/work', viaExec, 'write', ctx2)
  const refused2 = await runToolDetailed(call('Write', { file_path: '/work/h.txt', content: 'x' }), '/work', viaExec, 'write', ctx2)
  expect(refused2.text).toBe('Error: refusing to overwrite existing file /work/h.txt after a partial or truncated Read. Read the full file without offset/limit first, or use Edit.')
})

test('portable read_file: limit: 1 reads exactly one line rather than falling back to unlimited', async () => {
  const f = fakeDeps()
  f.files.set('/work/r.txt', FIVE)
  const r = await runToolDetailed(call('read_file', { path: 'r.txt', offset: 2, limit: 1 }), '/work', f.deps, 'write', rfCtx())
  expect([r.ok, r.toolName, r.text]).toEqual([true, 'read_file', '[file /work/r.txt: lines 2-2 of 5]\nl2'])
})

test('host Read: reading a spill file in host mode reports toolName Read', async () => {
  const f = fakeDeps()
  f.files.set('/data/outputs/c1/1.txt', 's1\ns2\ns3')
  const deps: Deps = { ...f.deps, execHostTool: async () => ({ text: 'unused', ok: true }) }
  const r = await runToolDetailed(call('Read', { file_path: '/data/outputs/c1/1.txt', offset: 1, limit: 1 }), '/work', deps, 'read_only', rfCtx())
  expect([r.ok, r.toolName, r.text]).toEqual([true, 'Read', '[spill file /data/outputs/c1/1.txt: lines 1-1 of 3]\ns1'])
})

test('AC1 (MUT-05): toolSchemas gates portable grep/glob on listDir, realPath and statFile; read_only omits write_file, edit_file, shell', async () => {
  const f = fakeTree()
  expect(toolSchemas(f.deps, 'read_only').map(s => s.function.name).sort()).toEqual(['ask_caller', 'glob', 'grep', 'read_file'])
  expect(toolSchemas(f.deps, 'read_only', undefined, false).map(s => s.function.name).sort()).toEqual(['glob', 'grep', 'read_file'])
  expect(toolSchemas(f.deps, 'write').map(s => s.function.name).sort()).toEqual([
    'ask_caller', 'edit_file', 'glob', 'grep', 'read_file', 'shell', 'write_file',
  ])

  for (const drop of ['listDir', 'realPath', 'statFile'] as const) {
    const partial: Deps = { ...f.deps, [drop]: undefined }
    expect(toolSchemas(partial, 'read_only').map(s => s.function.name).sort()).toEqual(['ask_caller', 'read_file'])
    expect(toolSchemas(partial, 'write').map(s => s.function.name).sort()).toEqual(['ask_caller', 'edit_file', 'read_file', 'shell', 'write_file'])
    expect(await runTool(call('grep', { pattern: 'x' }), '/work', partial, 'read_only')).toBe('Error: unknown tool grep')
    expect(await runTool(call('glob', { pattern: '*.ts' }), '/work', partial, 'read_only')).toBe('Error: unknown tool glob')
  }

  // Without listDir specifically (base fakeDeps)
  expect(await runTool(call('grep', { pattern: 'x' }), '/work', fakeDeps().deps)).toBe('Error: unknown tool grep')
  expect(await runTool(call('glob', { pattern: '*' }), '/work', fakeDeps().deps)).toBe('Error: unknown tool glob')
})

test('AC1 (MUT-05): portable grep modes, ignore_case, line cuts, match window, single file target, glob filter and no match', async () => {
  const f = fakeTree()
  f.files.set('/work/a.ts', 'const alpha = 1\r\nconst beta = 2\nABC here\n')
  f.files.set('/work/sub/b.ts', 'const gamma = 3\nother line')
  f.files.set('/work/sub/c.md', 'const markdown = 4')

  const det = await runToolDetailed(call('grep', { pattern: 'const', output_mode: 'content' }), '/work', f.deps, 'read_only')
  expect(det).toEqual({
    ok: true,
    executed: true,
    toolName: 'grep',
    text: '/work/a.ts:1:const alpha = 1\n/work/a.ts:2:const beta = 2\n/work/sub/b.ts:1:const gamma = 3\n/work/sub/c.md:1:const markdown = 4',
  })

  // files_with_matches (default and explicit) + count
  expect(await runTool(call('grep', { pattern: 'const' }), '/work', f.deps, 'read_only')).toBe('/work/a.ts\n/work/sub/b.ts\n/work/sub/c.md')
  expect(await runTool(call('grep', { pattern: 'const', output_mode: 'files_with_matches', glob: '*.ts' }), '/work', f.deps, 'read_only')).toBe('/work/a.ts')
  expect(await runTool(call('grep', { pattern: 'const', output_mode: 'files_with_matches', glob: '**/*.ts' }), '/work', f.deps, 'read_only')).toBe('/work/a.ts\n/work/sub/b.ts')
  expect(await runTool(call('grep', { pattern: 'const', output_mode: 'count' }), '/work', f.deps, 'read_only')).toBe('/work/a.ts:2\n/work/sub/b.ts:1\n/work/sub/c.md:1')

  // ignore_case
  expect(await runTool(call('grep', { pattern: 'abc' }), '/work', f.deps, 'read_only')).toBe('No matches')
  expect(await runTool(call('grep', { pattern: 'abc', ignore_case: true, output_mode: 'content' }), '/work', f.deps, 'read_only')).toBe('/work/a.ts:3:ABC here')

  // 300-char vs 301-char display cut and 4096-char match window (exact boundary 4096 vs 4097)
  f.files.set('/work/long.txt', 'X'.repeat(300) + '\n' + 'Y'.repeat(301) + '\n' + 'Z'.repeat(4095) + 'W\n' + 'Z'.repeat(4096) + 'Q')
  const r300 = await runTool(call('grep', { pattern: '^X', path: 'long.txt', output_mode: 'content' }), '/work', f.deps, 'read_only')
  expect(r300).toBe('/work/long.txt:1:' + 'X'.repeat(300))
  const r301 = await runTool(call('grep', { pattern: '^Y', path: 'long.txt', output_mode: 'content' }), '/work', f.deps, 'read_only')
  expect(r301).toBe('/work/long.txt:2:' + 'Y'.repeat(300) + '...')
  expect(await runTool(call('grep', { pattern: 'W', path: 'long.txt' }), '/work', f.deps, 'read_only')).toBe('/work/long.txt')
  expect(await runTool(call('grep', { pattern: 'Q', path: 'long.txt' }), '/work', f.deps, 'read_only')).toBe('No matches')

  // Single file target with glob filter matched against file name
  expect(await runTool(call('grep', { pattern: 'alpha', path: 'a.ts', glob: '*.ts' }), '/work', f.deps, 'read_only')).toBe('/work/a.ts')
  expect(await runTool(call('grep', { pattern: 'alpha', path: 'a.ts', glob: '*.md' }), '/work', f.deps, 'read_only')).toBe('No matches')

  // No match returns ok: true, executed: true, toolName: 'grep'
  const none = await runToolDetailed(call('grep', { pattern: 'not-anywhere' }), '/work', f.deps, 'read_only')
  expect(none).toEqual({ ok: true, executed: true, toolName: 'grep', text: 'No matches' })

  // grep never records files in ctx.filesRead; write_file after grep is still refused as unread
  const ctx: ToolRunContext = { writeRoot: '/work', filesRead: new Map(), everReadPaths: new Set() }
  await runToolDetailed(call('grep', { pattern: 'alpha' }), '/work', f.deps, 'write', ctx)
  expect(ctx.filesRead!.size).toBe(0)
  expect(ctx.everReadPaths!.size).toBe(0)
  const writeAfterGrep = await runToolDetailed(call('write_file', { path: 'a.ts', content: 'overwrite' }), '/work', f.deps, 'write', ctx)
  expect(writeAfterGrep.ok).toBe(false)
  expect(writeAfterGrep.text).toContain('refusing to modify existing unread file')
})

test('AC1 (MUT-05): portable grep and glob enforce write_root containment, symlinks, refused/missing/kind targets, and validation errors', async () => {
  const f = fakeTree({
    links: new Map([
      ['/work/out-link', '/etc/passwd'],
      ['/work/in-link.ts', '/work/real.ts'],
      ['/work/broken-link', '/etc/missing'],
    ]),
    refused: new Set(['/work/r']),
  })
  f.files.set('/etc/passwd', 'root:x:0:0')
  f.files.set('/work-other/secret.ts', 'const s = 1')
  f.files.set('/work/real.ts', 'const real = 1')
  f.files.set('/work/r/inside.ts', 'const inside = 1')
  f.files.set('/work/sub/keep.ts', 'const keep = 1')

  // Outside write_root refused with exact text (lexical, .. escape, sibling prefix, realPath symlink)
  for (const [tool, args] of [
    ['grep', { pattern: 'root', path: '/etc' }],
    ['grep', { pattern: 'root', path: '../etc' }],
    ['grep', { pattern: 's', path: '/work-other' }],
    ['grep', { pattern: 'root', path: 'out-link' }],
    ['glob', { pattern: '*', path: '/etc' }],
    ['glob', { pattern: '*', path: '../work-other' }],
    ['glob', { pattern: '*', path: 'out-link' }],
  ] as const) {
    const r = await runToolDetailed(call(tool, args), '/work', f.deps, 'read_only', { writeRoot: '/work' })
    const resolved = tool === 'grep' && args.path === '/etc'
      ? '/etc'
      : args.path === 'out-link'
        ? '/work/out-link'
        : args.path.startsWith('..')
          ? '/' + args.path.slice(3)
          : args.path
    expect(r).toEqual({
      ok: false,
      executed: false,
      toolName: tool,
      text: `Error: ${tool} searches only inside write_root /work; ${resolved} is outside`,
    })
  }

  // Symlink entries below target are skipped (even when pointing inside write_root)
  expect(await runTool(call('grep', { pattern: 'real' }), '/work', f.deps, 'read_only')).toBe('/work/real.ts')
  expect(await runTool(call('glob', { pattern: '*.ts' }), '/work', f.deps, 'read_only')).toBe('/work/real.ts')

  // Missing target and broken symlink inside write_root -> does not exist
  expect(await runTool(call('grep', { pattern: 'x', path: 'nope' }), '/work', f.deps, 'read_only')).toBe('Error: grep: /work/nope does not exist')
  expect(await runTool(call('glob', { pattern: '*', path: 'broken-link' }), '/work', f.deps, 'read_only')).toBe('Error: glob: /work/broken-link does not exist')

  // Refused stat sentinel on target -> could not be read
  expect(await runToolDetailed(call('grep', { pattern: 'inside', path: '/work/r' }), '/work', f.deps, 'read_only')).toEqual({
    ok: false,
    executed: false,
    toolName: 'grep',
    text: 'Error: grep: /work/r could not be read',
  })
  expect(await runTool(call('glob', { pattern: '*', path: '/work/r' }), '/work', f.deps, 'read_only')).toBe('Error: glob: /work/r could not be read')

  // File target in glob -> is not a folder; kind other -> is not a file or folder
  expect(await runTool(call('glob', { pattern: '*', path: 'real.ts' }), '/work', f.deps, 'read_only')).toBe('Error: glob: /work/real.ts is not a folder')
  const origStat = f.deps.statFile!
  f.deps.statFile = async (p, o) => p === '/work/fifo' ? { kind: 'other', size: 0, mtimeMs: 1, isLink: false, realPath: p } : origStat(p, o)
  f.deps.realPath = async p => p === '/work/fifo' ? '/work/fifo' : p
  expect(await runTool(call('grep', { pattern: 'x', path: '/work/fifo' }), '/work', f.deps, 'read_only')).toBe('Error: grep: /work/fifo is not a file or folder')
  expect(await runTool(call('glob', { pattern: '*', path: '/work/fifo' }), '/work', f.deps, 'read_only')).toBe('Error: glob: /work/fifo is not a file or folder')

  // Empty path defaults to write_root even when write_root is narrower than cwd
  expect(await runTool(call('glob', { pattern: '**/*.ts', path: '' }), '/work', f.deps, 'read_only', { writeRoot: '/work/sub' })).toBe('/work/sub/keep.ts')
  expect(await runTool(call('glob', { pattern: '**/*.ts' }), '/work', f.deps, 'read_only', { writeRoot: '/work/sub' })).toBe('/work/sub/keep.ts')

  // Argument & syntax errors (with exact check order before containment)
  expect(await runTool(call('grep', {}), '/work', f.deps)).toBe('Error: grep needs a string pattern')
  expect(await runTool(call('grep', { pattern: '' }), '/work', f.deps)).toBe('Error: grep needs a string pattern')
  expect(await runTool(call('glob', { pattern: 42 }), '/work', f.deps)).toBe('Error: glob needs a string pattern')
  expect(await runTool(call('grep', { pattern: 'x', path: 12 }), '/work', f.deps)).toBe('Error: grep: path must be a string')
  expect(await runTool(call('grep', { pattern: 'x', glob: 12 }), '/work', f.deps)).toBe('Error: grep: glob must be a string')
  expect(await runTool(call('grep', { pattern: 'x', ignore_case: 'yes' }), '/work', f.deps)).toBe('Error: grep: ignore_case must be a boolean')
  expect(await runTool(call('grep', { pattern: 'x', output_mode: 'lines' }), '/work', f.deps)).toBe('Error: grep: output_mode must be files_with_matches, content or count')
  expect(await runTool(call('grep', { pattern: 'x', glob: '{a,b}', path: '/etc' }), '/work', f.deps)).toBe('Error: grep: { } and [ ] are not supported in glob patterns; use *, ? and **/ (one call per alternative)')
  expect(await runTool(call('glob', { pattern: '[ab].ts', path: '/etc' }), '/work', f.deps)).toBe('Error: glob: { } and [ ] are not supported in glob patterns; use *, ? and **/ (one call per alternative)')
  expect(await runTool(call('glob', { pattern: '/x/*.ts' }), '/work', f.deps)).toBe('Error: glob: the glob pattern is relative to the searched folder; put the folder in path')
  expect(await runTool(call('grep', { pattern: 'x', glob: '/x/*.ts' }), '/work', f.deps)).toBe('Error: grep: the glob pattern is relative to the searched folder; put the folder in path')
  expect(await runTool(call('grep', { pattern: '(', path: '/etc' }), '/work', f.deps)).toContain('Error: grep: invalid regular expression:')
})

test('AC1 (MUT-05): portable grep and glob refuse missing paths outside write_root lexically without calling statFile', async () => {
  const f = fakeTree()
  const statCalls: string[] = []
  const realPathCalls: string[] = []
  const listDirCalls: string[] = []
  const origStat = f.deps.statFile!
  const origReal = f.deps.realPath!
  const origList = f.deps.listDir!
  f.deps.statFile = async (p, o) => { statCalls.push(p); return origStat(p, o) }
  f.deps.realPath = async p => { realPathCalls.push(p); return origReal(p) }
  f.deps.listDir = async p => { listDirCalls.push(p); return origList(p) }

  for (const [tool, rawPath, resolved] of [
    ['grep', '/etc/nonexistent', '/etc/nonexistent'],
    ['grep', '../missing-outside', '/missing-outside'],
    ['glob', '/etc/nonexistent', '/etc/nonexistent'],
    ['glob', '../missing-outside', '/missing-outside'],
  ] as const) {
    const r = await runToolDetailed(
      call(tool, { pattern: 'x', path: rawPath }),
      '/work',
      f.deps,
      'read_only',
      { writeRoot: '/work' },
    )
    expect(r).toEqual({
      ok: false,
      executed: false,
      toolName: tool,
      text: `Error: ${tool} searches only inside write_root /work; ${resolved} is outside`,
    })
  }
  expect(statCalls).toEqual([])
  expect(realPathCalls).toEqual([])
  expect(listDirCalls).toEqual([])
})

test('AC1 (MUT-05): portable grep/glob ignores, hidden folders last, target-in-ignored-folder, entry cap, and unreadable folder', async () => {
  const f = fakeTree({ badDirs: new Set(['/work/bad']) })
  f.files.set('/work/src/a.ts', 'hit 1')
  f.files.set('/work/.cache/z.ts', 'hit 2')
  f.files.set('/work/node_modules/pkg/i.ts', 'hit ignored')
  f.files.set('/work/.git/HEAD', 'hit git')
  f.files.set('/work/sub/ok.ts', 'hit sub')
  f.files.set('/work/sub/build/x.ts', 'hit build')
  f.files.set('/work/sub/a.log', 'hit log')

  // Hidden folders (.cache) searched after src and sub at depth 1; BFS visits depth-2 sub/build after depth-1 .cache; DEFAULT_SNAPSHOT_IGNORES skipped
  expect(await runTool(call('grep', { pattern: 'hit' }), '/work', f.deps, 'read_only')).toBe(
    '/work/src/a.ts\n/work/sub/a.log\n/work/sub/ok.ts\n/work/.cache/z.ts\n/work/sub/build/x.ts\n[1 folder(s) could not be read]',
  )

  // With path 'sub' below write_root '/work' and snapshotIgnore ['sub/build', '*.log']: matcher gets write_root-relative paths
  const fIg = fakeTree()
  fIg.files.set('/work/sub/ok.ts', 'hit ok')
  fIg.files.set('/work/sub/build/x.ts', 'hit build')
  fIg.files.set('/work/sub/a.log', 'hit log')
  fIg.deps.snapshotIgnore = ['sub/build', '*.log']
  fIg.deps.snapshotMaxEntries = 1 // only 'ok.ts' is unignored (1 <= 1), proving ignored entries don't count toward cap
  expect(await runTool(call('grep', { pattern: 'hit', path: 'sub' }), '/work', fIg.deps, 'read_only')).toBe('/work/sub/ok.ts')

  // Target inside ignored folder: node_modules searched when explicitly named as path (and matcher is disabled below it)
  f.files.set('/work/node_modules/node_modules/deep.ts', 'hit deep')
  expect(await runTool(call('grep', { pattern: 'hit', path: 'node_modules' }), '/work', f.deps, 'read_only')).toBe(
    '/work/node_modules/node_modules/deep.ts\n/work/node_modules/pkg/i.ts',
  )

  // Entry cap boundary: 5 root files + folder a (6 entries) + folder a holding 6 files -> stops after 6 entries; holding 4 -> no notice
  const makeCapTree = (aCount: number) => {
    const t = fakeTree()
    t.deps.snapshotMaxEntries = 10
    for (let i = 1; i <= 5; i++) t.files.set(`/work/f${i}.ts`, 'hit root')
    for (let i = 1; i <= aCount; i++) t.files.set(`/work/a/s${i}.ts`, 'hit sub')
    return t
  }
  const over = makeCapTree(6)
  expect(await runTool(call('grep', { pattern: 'hit' }), '/work', over.deps, 'read_only')).toBe(
    '/work/f1.ts\n/work/f2.ts\n/work/f3.ts\n/work/f4.ts\n/work/f5.ts\n[search stopped after 6 entries; give a narrower path]',
  )
  const exact = makeCapTree(4)
  const exactRes = await runTool(call('grep', { pattern: 'hit' }), '/work', exact.deps, 'read_only')
  expect(exactRes).not.toContain('search stopped')
  expect(exactRes.split('\n')).toHaveLength(9)
})

test('AC1 (MUT-05): portable grep/glob output caps, closing-line order, skipped files, abort, and 32 MiB budget', async () => {
  // 201 matching lines + skipped files (size > 1 MiB, NUL, read error) + unreadable dir -> exact closing order
  const fCap = fakeTree({ badDirs: new Set(['/work/bad']) })
  fCap.files.set('/work/many.ts', Array.from({ length: 201 }, (_, i) => `match-${i + 1}`).join('\n'))
  fCap.files.set('/work/big.ts', 'match\n' + 'a'.repeat(1_048_577))
  fCap.files.set('/work/bin.ts', 'match\0binary')
  fCap.files.set('/work/exact1m.ts', 'm'.repeat(1_048_576))
  const rCap = await runTool(call('grep', { pattern: 'match', output_mode: 'content' }), '/work', fCap.deps, 'read_only')
  const rLines = rCap.split('\n')
  expect(rLines).toHaveLength(203)
  expect(rLines[0]).toBe('/work/many.ts:1:match-1')
  expect(rLines[199]).toBe('/work/many.ts:200:match-200')
  expect(rLines[200]).toBe('[1 more not shown; give a narrower path, glob or pattern]')
  expect(rLines[201]).toBe('[1 folder(s) could not be read]')
  expect(rLines[202]).toBe('[2 file(s) skipped: larger than 1 MiB, binary or unreadable]')

  // glob **/*.ts includes top-level and nested; *.ts only top level; ? single char; ctx.snapshotIgnore respected
  const fGlobDepth = fakeTree()
  fGlobDepth.files.set('/work/top.ts', '')
  fGlobDepth.files.set('/work/a1.ts', '')
  fGlobDepth.files.set('/work/sub/nested.ts', '')
  fGlobDepth.files.set('/work/ign/skip.ts', '')
  expect(await runTool(call('glob', { pattern: '**/*.ts' }), '/work', fGlobDepth.deps, 'read_only', { writeRoot: '/work', snapshotIgnore: ['ign'] })).toBe(
    '/work/a1.ts\n/work/sub/nested.ts\n/work/top.ts',
  )
  expect(await runTool(call('glob', { pattern: '*.ts' }), '/work', fGlobDepth.deps, 'read_only', { writeRoot: '/work', snapshotIgnore: ['ign'] })).toBe(
    '/work/a1.ts\n/work/top.ts',
  )
  expect(await runTool(call('glob', { pattern: 'a?.ts' }), '/work', fGlobDepth.deps, 'read_only')).toBe('/work/a1.ts')

  // glob 201 files sorted -> 200 + closing line; 0 files -> No files
  const fGlob = fakeTree()
  for (let i = 1; i <= 201; i++) {
    fGlob.files.set(`/work/d/f-${String(i).padStart(3, '0')}.ts`, '')
  }
  const gRes = await runTool(call('glob', { pattern: '**/*.ts' }), '/work', fGlob.deps, 'read_only')
  const gLines = gRes.split('\n')
  expect(gLines).toHaveLength(201)
  expect(gLines[0]).toBe('/work/d/f-001.ts')
  expect(gLines[199]).toBe('/work/d/f-200.ts')
  expect(gLines[200]).toBe('[1 more not shown; give a narrower path or pattern]')
  expect(await runTool(call('glob', { pattern: '*.ts' }), '/work', fGlob.deps, 'read_only')).toBe('No files')

  // files_with_matches and count modes cap at 200 too
  for (let i = 1; i <= 201; i++) {
    fGlob.files.set(`/work/d/f-${String(i).padStart(3, '0')}.ts`, 'hit\n')
  }
  const fwLines = (await runTool(call('grep', { pattern: 'hit' }), '/work', fGlob.deps, 'read_only')).split('\n')
  expect(fwLines).toHaveLength(201)
  expect(fwLines[200]).toBe('[1 more not shown; give a narrower path, glob or pattern]')
  const cntLines = (await runTool(call('grep', { pattern: 'hit', output_mode: 'count' }), '/work', fGlob.deps, 'read_only')).split('\n')
  expect(cntLines).toHaveLength(201)
  expect(cntLines[0]).toBe('/work/d/f-001.ts:1')
  expect(cntLines[200]).toBe('[1 more not shown; give a narrower path, glob or pattern]')

  // grep skipped file when listDir reports size 0 but read text exceeds 1 MiB, and when readFile rejects
  const fZero = fakeTree()
  fZero.files.set('/work/ok.ts', 'hit')
  fZero.files.set('/work/grew.ts', 'hit' + 'b'.repeat(1_048_576))
  fZero.files.set('/work/unreadable.ts', 'hit')
  const origListZero = fZero.deps.listDir!
  fZero.deps.listDir = async d => (await origListZero(d)).map(e => (e.name === 'grew.ts' ? { ...e, size: 0 } : e))
  const origReadZero = fZero.deps.readFile
  fZero.deps.readFile = async p => {
    if (p === '/work/unreadable.ts') throw new Error('EACCES')
    return origReadZero(p)
  }
  expect(await runTool(call('grep', { pattern: 'hit' }), '/work', fZero.deps, 'read_only')).toBe(
    '/work/ok.ts\n[2 file(s) skipped: larger than 1 MiB, binary or unreadable]',
  )

  // Abort stops before next file
  const fAbort = fakeTree()
  fAbort.files.set('/work/a.ts', 'hit')
  fAbort.files.set('/work/b.ts', 'hit')
  const origRead = fAbort.deps.readFile
  let readCount = 0
  fAbort.deps.readFile = async p => {
    readCount++
    const t = await origRead(p)
    if (readCount === 1) fAbort.abort()
    return t
  }
  expect(await runTool(call('grep', { pattern: 'hit' }), '/work', fAbort.deps, 'read_only')).toBe('/work/a.ts\n[search aborted]')
  expect(readCount).toBe(1)

  // 33 files of 1 MiB each -> 32 read, then stops with 32 MiB notice
  const f32 = fakeTree()
  const oneMiB = 'A'.repeat(1_048_576)
  for (let i = 1; i <= 33; i++) {
    f32.files.set(`/work/f-${String(i).padStart(2, '0')}.txt`, oneMiB)
  }
  let reads32 = 0
  const orig32 = f32.deps.readFile
  f32.deps.readFile = async p => { reads32++; return orig32(p) }
  const res32 = await runTool(call('grep', { pattern: 'ZZZ' }), '/work', f32.deps, 'read_only')
  expect(reads32).toBe(32)
  expect(res32).toBe('No matches\n[search stopped after reading 32 MiB; give a narrower path or glob]')
})

test('MUT-06 (D10): shellRefusal omits shell from portable schemas and refuses shell calls without exec or possible_outside_write', async () => {
  const f = fakeTree()
  const refusal = 'mutualist: shell commands are off'
  f.deps.shellRefusal = refusal
  expect(toolSchemas(f.deps, 'read_only').map(s => s.function.name)).not.toContain('shell')
  expect(toolSchemas(f.deps, 'write').map(s => s.function.name)).not.toContain('shell')

  const res = await runToolDetailed(call('shell', { command: 'rm -rf /etc/x' }), '/work', f.deps, 'write', { writeRoot: '/work' })
  expect(res).toEqual({ text: refusal, ok: false, executed: false, toolName: 'shell' })
  expect(f.execs).toEqual([])

  // Checked before need('command')
  const resNoCmd = await runToolDetailed(call('shell', {}), '/work', f.deps, 'write')
  expect(resNoCmd).toEqual({ text: refusal, ok: false, executed: false, toolName: 'shell' })

  // End-to-end runAgent with shellRefusal: no exec, no possible_outside_write
  f.replies.push(
    toolReply([['shell', { command: 'echo x > /etc/outside' }]]),
    reply({ content: 'done without shell' }),
  )
  const settings: Settings = { baseUrl: 'https://a.example.invalid/v1', apiKey: '', model: 'm' }
  const out = await runAgent({ prompt: 'try shell', mode: 'write' }, settings, f.deps)
  expect('result' in out).toBe(true)
  if ('result' in out) {
    const parsed = JSON.parse(out.result) as { result: string; possible_outside_write?: boolean }
    expect(parsed.result).toBe('done without shell')
    expect(parsed.possible_outside_write).toBeUndefined()
  }
  expect(f.execs).toEqual([])
  const sentReq = JSON.parse(JSON.stringify(f.requests[0]!.init.body)) as string
  expect(sentReq).not.toContain('"name":"shell"')

  // Host-tool mode ignores shellRefusal
  const hostDeps: Deps = {
    ...f.deps,
    execHostTool: async () => ({ text: 'ok', ok: true }),
  }
  expect(toolSchemas(hostDeps, 'write').map(s => s.function.name)).toContain('Bash')
})

test('MUT-06 (D26): readDenyRoots blocks portable read_file, grep, glob including symlinks while allowing spill files', async () => {
  const f = fakeTree({
    links: new Map([
      ['/link', '/cfg'],
      ['/alias', '/real'],
    ]),
  })
  f.files.set('/cfg/keys/a.key', 'SECRET-KEY-TOKEN')
  f.files.set('/cfg-other/ok.txt', 'SECRET-KEY-TOKEN')
  f.files.set('/work/ok.txt', 'SECRET-KEY-TOKEN')
  f.files.set('/real/protected/secret.txt', 'SECRET-KEY-TOKEN')
  f.files.set('/data/outputs/c1/1.txt', 'spill line 1\nspill line 2')
  f.files.set('/data/outputs/c2/1.txt', 'other conv secret')
  f.files.set('/data/conversations/c1.json', '{"endpoint":"lab"}')

  const deps: Deps = { ...f.deps, readDenyRoots: ['/cfg'] }
  // Direct read_file, grep, glob targeting /cfg are refused
  const rf = await runToolDetailed(call('read_file', { path: '/cfg/keys/a.key' }), '/work', deps, 'read_only')
  expect(rf).toEqual({
    text: 'Error: refusing to read inside a protected folder (/cfg)',
    executed: false,
    ok: false,
    toolName: 'read_file',
  })
  const gp = await runToolDetailed(call('grep', { pattern: 'SECRET', path: '/cfg' }), '/work', deps, 'read_only', { writeRoot: '/' })
  expect(gp).toEqual({
    text: 'Error: refusing to read inside a protected folder (/cfg)',
    executed: false,
    ok: false,
    toolName: 'grep',
  })
  const gl = await runToolDetailed(call('glob', { pattern: '**/*.key', path: '/cfg' }), '/work', deps, 'read_only', { writeRoot: '/' })
  expect(gl).toEqual({
    text: 'Error: refusing to read inside a protected folder (/cfg)',
    executed: false,
    ok: false,
    toolName: 'glob',
  })

  // Prefix sibling /cfg-other and /work/ok.txt are still readable
  expect(await runTool(call('read_file', { path: '/cfg-other/ok.txt' }), '/work', deps, 'read_only')).toBe('SECRET-KEY-TOKEN')
  expect(await runTool(call('read_file', { path: '/work/ok.txt' }), '/work', deps, 'read_only')).toBe('SECRET-KEY-TOKEN')

  // grep and glob from '/' list nothing under /cfg and never read /cfg/keys/a.key
  const readHits: string[] = []
  const origRead = deps.readFile
  const trackedDeps: Deps = {
    ...deps,
    readFile: async p => { readHits.push(p); return origRead(p) },
  }
  const rootGrep = await runTool(call('grep', { pattern: 'SECRET', path: '/' }), '/work', trackedDeps, 'read_only', { writeRoot: '/' })
  expect(rootGrep).not.toContain('/cfg/')
  expect(rootGrep).toContain('/work/ok.txt')
  expect(rootGrep).toContain('/cfg-other/ok.txt')
  expect(readHits).not.toContain('/cfg/keys/a.key')

  const rootGlob = await runTool(call('glob', { pattern: '**/*.key', path: '/' }), '/work', trackedDeps, 'read_only', { writeRoot: '/' })
  expect(rootGlob).toBe('No files')

  // Symlink /link -> /cfg with readDenyRoots: ['/link'] blocks /cfg/keys/a.key
  const linkRootDeps: Deps = { ...f.deps, readDenyRoots: ['/link'] }
  const viaLink = await runToolDetailed(call('read_file', { path: '/cfg/keys/a.key' }), '/work', linkRootDeps, 'read_only')
  expect(viaLink.ok).toBe(false)
  expect(viaLink.text).toBe('Error: refusing to read inside a protected folder (/link)')

  // Symlinked path /link/keys/a.key with readDenyRoots: ['/cfg'] is blocked too
  const targetViaLink = await runToolDetailed(call('read_file', { path: '/link/keys/a.key' }), '/work', deps, 'read_only')
  expect(targetViaLink.ok).toBe(false)
  expect(targetViaLink.text).toBe('Error: refusing to read inside a protected folder (/cfg)')

  // Symlinked ancestor /alias -> /real: walk starting at /real skips /real/protected
  const aliasDeps: Deps = { ...f.deps, readDenyRoots: ['/alias/protected'] }
  const walkReal = await runTool(call('grep', { pattern: 'SECRET', path: '/real' }), '/real', aliasDeps, 'read_only', { writeRoot: '/real' })
  expect(walkReal).toBe('No matches')

  // readDenyRoots: ['/data'] still allows active conversation's spill file under /data/outputs/c1/
  const dataDenyDeps: Deps = { ...f.deps, readDenyRoots: ['/data'] }
  const spillRead = await runToolDetailed(
    call('read_file', { path: '/data/outputs/c1/1.txt', offset: 1, limit: 1 }),
    '/work',
    dataDenyDeps,
    'read_only',
    { conversationId: 'c1' },
  )
  expect(spillRead.ok).toBe(true)
  expect(spillRead.text).toContain('spill line 1')

  // Other conversation's spill file and conversation history under /data are refused
  const otherConv = await runToolDetailed(
    call('read_file', { path: '/data/outputs/c2/1.txt' }),
    '/work',
    dataDenyDeps,
    'read_only',
    { conversationId: 'c1' },
  )
  expect(otherConv.ok).toBe(false)
  expect(otherConv.text).toBe('Error: refusing to read inside a protected folder (/data)')

  const histRead = await runToolDetailed(
    call('read_file', { path: '/data/conversations/c1.json' }),
    '/work',
    dataDenyDeps,
    'read_only',
    { conversationId: 'c1' },
  )
  expect(histRead.ok).toBe(false)
  expect(histRead.text).toBe('Error: refusing to read inside a protected folder (/data)')
})

test('MUT-06 (D21): realPathOf resolves existing ancestor symlinks and appends missing segments', async () => {
  const f = fakeTree({ links: new Map([['/work/sub', '/real/target']]) })
  f.files.set('/real/target/exists.txt', 'hi')
  const stat = f.deps.statFile!
  expect(await realPathOf(stat, '/work', 'sub/missing/file.txt')).toBe('/real/target/missing/file.txt')
  expect(await realPathOf(stat, '/work', '/work/sub/exists.txt')).toBe('/real/target/exists.txt')

  const failingStat: NonNullable<Deps['statFile']> = async () => {
    throw new Error('EACCES: permission denied')
  }
  expect(await realPathOf(failingStat, '/work', '/work/sub')).toBeUndefined()
})
