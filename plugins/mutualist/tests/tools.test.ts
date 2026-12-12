import { expect, test } from 'claude-code/testing'
import {
  applyFileChange,
  commandMayWriteOutsideWriteRoot,
  isWithinRoot,
  OPTIONAL_HOST_TOOLS,
  pickHostToolArgs,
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
import type { Deps, FileChange, FsDirEntry, FsStat, ToolCall } from '../core/contract'
import { fakeDeps } from './fake-deps'

const call = (name: string, args: unknown): ToolCall =>
  ({ id: 'c1', type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } })
const isError = (t: string) => t.startsWith('Error')

test('TOOL_SCHEMAS lists the five tools with their parameters', () => {
  const byName = Object.fromEntries(TOOL_SCHEMAS.map(s => [s.function.name, s]))
  expect(Object.keys(byName).sort()).toEqual(['ask_caller', 'edit_file', 'read_file', 'shell', 'write_file'])
  const req = (n: string) => (byName[n]!.function.parameters as { required: string[] }).required.sort()
  expect(req('read_file')).toEqual(['path'])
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

  // Refused-stat sentinel on subdirectory sets complete: false
  const sentinelDeps: Deps = {
    ...d,
    statFile: async (p): Promise<FsStat> => {
      if (p === '/work/extra') return { kind: 'other', size: 0, mtimeMs: 0, isLink: true }
      return d.statFile!(p, { resolve: true })
    },
  }
  const sentSnap = await snapshotWriteRoot('/work', sentinelDeps, 5000)
  expect(sentSnap.complete).toBe(false)
  expect(sentSnap.files.has('/work/a.py')).toBe(true)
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

test('AC6 + AC7 (G9 / G10 / G15-R6-8): everReadPaths prevents repeat unread_overwrite, pycache excluded, gitStatusSnapshot + cap reuse, and numbered Read long-line byte safeguard', async () => {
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

  // G10: takeWriteRootSnapshot uses gitStatusSnapshot and filters ignore patterns
  const gitCtx: ToolRunContext = { writeRoot: '/work', snapshotIgnore: ['ignored.log'] }
  const gSnap = await takeWriteRootSnapshot('/work', {
    ...d,
    gitStatusSnapshot: async () => ({
      '/work/dirty.ts': { size: 10, mtimeMs: 5, gitStatus: 'modified' },
      '/work/ignored.log': { size: 20, mtimeMs: 5, gitStatus: 'untracked' },
      '/work/.remember/x.json': { size: 5, mtimeMs: 5, gitStatus: 'untracked' },
    }),
  }, gitCtx)
  expect(gSnap.isGitStatus).toBe(true)
  expect([...gSnap.files.keys()]).toEqual(['/work/dirty.ts'])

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
