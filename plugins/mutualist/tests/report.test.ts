// MUT-14: the report_path input (0.8.2): the Markdown report the plugin writes itself, its diffs, cap, redaction, failures.
import { expect, test } from 'claude-code/testing'
import { runAgent } from '../core/loop'
import { REPORT_DIFF_CAP_BYTES, buildReport, captureBefore, finishReport, unifiedDiff } from '../core/report'
import type { ReportState } from '../core/report'
import type { Config, ExecResult } from '../core/contract'
import { fakeDeps, fakeTree, reply, toolReply } from './fake-deps'

const KEY = 'test-key-123'
const CFG: Config = { baseUrl: 'https://api.example.invalid/v1/', apiKey: KEY, model: 'test-model' }

let seq = 0
function tag<T extends { deps: { newId: () => string } }>(f: T): T & { tag: string } {
  const t = 'rp' + ++seq + 'x'
  let n = 0
  f.deps.newId = () => t + ++n
  return Object.assign(f, { tag: t })
}
const mk = (exec?: (command: string, cwd: string, timeoutMs: number) => ExecResult | Error) => tag(fakeDeps(exec))
// fakeTree resolves only paths that exist; like a real host, resolve a new file through its nearest existing folder.
function mkTree(opts?: Parameters<typeof fakeTree>[0]) {
  const f = tag(fakeTree(opts))
  const real = f.deps.realPath!
  f.deps.realPath = async p => {
    for (let cur = p; ; cur = cur.slice(0, cur.lastIndexOf('/')) || '/') {
      const r = await real(cur)
      if (r !== undefined) return r === '/' ? p : r + p.slice(cur.length)
      if (cur === '/') return undefined
    }
  }
  return f
}
const parse = (o: unknown) => JSON.parse((o as { result: string }).result)
const denied = (o: unknown) => JSON.parse((o as { deny: string }).deny) as { kind: string; message: string }
const REPORT = '/work/report.md'

test('AC13: report_path is resolved against cwd and must be inside write_root; a bad path is a validation error before any request', async () => {
  const f = mk()
  f.replies.push(reply({ content: 'ok' }))
  const r = parse(await runAgent({ prompt: 'p', report_path: 'out/report.md' }, CFG, f.deps))
  expect(r.report_path).toBe('/work/out/report.md')
  expect(r.report_written).toBe(true)
  expect(f.files.has('/work/out/report.md')).toBe(true)

  // cwd moves the base
  const g = mk()
  g.replies.push(reply({ content: 'ok' }))
  const rg = parse(await runAgent({ prompt: 'p', cwd: '/work/sub', report_path: 'r.md' }, CFG, g.deps))
  expect(rg.report_path).toBe('/work/sub/r.md')
  expect(g.files.has('/work/sub/r.md')).toBe(true)

  const cases: { input: Record<string, unknown>; why: string }[] = [
    { input: { report_path: '../x.md' }, why: 'dot-dot out of the root' },
    { input: { report_path: '/etc/report.md' }, why: 'absolute outside' },
    { input: { report_path: '/work/b/r.md', write_root: '/work/a' }, why: 'sibling folder' },
    { input: { report_path: '/work/ab/r.md', write_root: '/work/a' }, why: 'prefix collision' },
    { input: { report_path: '/work/a/../b/r.md', write_root: '/work/a' }, why: 'dot-dot inside' },
    { input: { report_path: '' }, why: 'empty' },
    { input: { report_path: 5 }, why: 'not a string' },
  ]
  for (const c of cases) {
    const h = mk()
    h.replies.push(reply({ content: 'must not be requested' }))
    const out = await runAgent({ prompt: 'p', ...c.input } as never, CFG, h.deps)
    expect('deny' in out, c.why).toBe(true)
    expect(denied(out).kind, c.why).toBe('validation')
    expect(h.requests, c.why).toHaveLength(0)
    expect([...h.files.keys()].some(p => p.endsWith('.md')), c.why).toBe(false)
  }
  // the check names report_path
  const m = mk()
  expect(denied(await runAgent({ prompt: 'p', report_path: '/etc/r.md' }, CFG, m.deps)).message).toContain('report_path')
})

test('AC13: a report_path behind a link that leaves write_root is refused', async () => {
  const f = mkTree({ links: new Map([['/work/link', '/outside']]) })
  f.files.set('/outside/keep.txt', 'x')
  f.replies.push(reply({ content: 'must not be requested' }))
  const out = await runAgent({ prompt: 'p', report_path: 'link/r.md' }, CFG, f.deps)
  expect(denied(out).kind).toBe('validation')
  expect(f.requests).toHaveLength(0)
  expect(f.files.has('/outside/r.md')).toBe(false)
})

test('AC14: report_path works in write mode and in read_only mode', async () => {
  for (const mode of ['write', 'read_only'] as const) {
    const f = mk()
    f.replies.push(reply({ content: 'answer in ' + mode }))
    const r = parse(await runAgent({ prompt: 'p', mode, report_path: REPORT }, CFG, f.deps))
    expect(r.status).toBe('done')
    expect(r.report_written).toBe(true)
    expect(f.files.get(REPORT)).toContain('answer in ' + mode)
  }
})

test('AC15: the report is written on done, verify_failed and incomplete, not on needs_input', async () => {
  const done = mk()
  done.replies.push(reply({ content: 'a' }))
  const rd = parse(await runAgent({ prompt: 'p', report_path: REPORT }, CFG, done.deps))
  expect([rd.status, rd.report_written, done.files.get(REPORT)?.includes('- status: done')]).toEqual(['done', true, true])

  const vf = mk(() => ({ exitCode: 1, stdout: 'red', stderr: '' }))
  vf.replies.push(reply({ content: 'a' }))
  const rv = parse(await runAgent({ prompt: 'p', verify: 'npm test', verify_retries: 0, report_path: REPORT }, CFG, vf.deps))
  expect([rv.status, rv.report_written, vf.files.get(REPORT)?.includes('- status: verify_failed')]).toEqual(['verify_failed', true, true])

  const inc = mk()
  inc.replies.push(toolReply([['shell', { command: 'echo x' }]]))
  const ri = parse(await runAgent({ prompt: 'p', max_steps: 1, report_path: REPORT }, CFG, inc.deps))
  expect([ri.status, ri.report_written, inc.files.get(REPORT)?.includes('- status: incomplete')]).toEqual(['incomplete', true, true])

  const ask = mk()
  ask.replies.push(toolReply([['ask_caller', { question: 'which one?' }]]))
  const rn = parse(await runAgent({ prompt: 'p', report_path: REPORT }, CFG, ask.deps))
  expect(rn.status).toBe('needs_input')
  expect(rn.report_path).toBe(REPORT)
  expect(rn.report_written).toBe(false)
  expect(ask.files.has(REPORT)).toBe(false)

  // without the input there is no report field and no file
  const none = mk()
  none.replies.push(reply({ content: 'a' }))
  const rx = parse(await runAgent({ prompt: 'p' }, CFG, none.deps))
  expect('report_path' in rx || 'report_written' in rx).toBe(false)
})

test('AC16: the report holds status, endpoint, model, steps, result, files_changed and the verify block', async () => {
  const f = mk(cmd => ({ exitCode: cmd === 'npm test' ? 0 : 0, stdout: cmd === 'npm test' ? 'ran 3 tests\n3 passed' : '', stderr: '' }))
  f.replies.push(toolReply([['write_file', { path: 'new.txt', content: 'hello\n' }]]), reply({ content: 'Final text of the worker' }))
  const r = parse(await runAgent({ prompt: 'p', verify: 'npm test', report_path: REPORT }, CFG, f.deps))
  const md = f.files.get(REPORT)!
  expect(md).toContain('- status: done')
  expect(md).toContain('- endpoint: default')
  expect(md).toContain('- model: test-model')
  expect(md).toContain('- steps: 1')
  expect(md).toContain('- mutualist_id: ' + r.mutualist_id)
  expect(md).toContain('## Result\n\nFinal text of the worker\n')
  expect(md).toContain('## Files changed\n\n- /work/new.txt (created)')
  expect(md).toContain('## Verify')
  expect(md).toContain('- command: npm test')
  expect(md).toContain('- exit code: 0')
  expect(md).toContain('ran 3 tests\n3 passed')
  // the report file itself is not listed
  expect(r.files_changed.map((c: { path: string }) => c.path)).toEqual(['/work/new.txt'])

  // without verify there is no verify block, and an empty change list is said
  const g = mk()
  g.replies.push(reply({ content: 'nothing to do' }))
  await runAgent({ prompt: 'p', report_path: REPORT }, CFG, g.deps)
  const mg = g.files.get(REPORT)!
  expect(mg).not.toContain('## Verify')
  expect(mg).toContain('## Files changed\n\n(none)')
})

test('AC16: the sections for instructions_loaded and hooks_run are left out when the result object has neither field, and shown as (none) for an empty list', () => {
  const base = { status: 'done', endpoint: 'default', model: 'm', steps: 0, result: 'text', files_changed: [] }
  const without = buildReport(base, [], [])
  expect(without).not.toContain('## Instructions loaded')
  expect(without).not.toContain('## Hooks run')
  const empty = buildReport({ ...base, instructions_loaded: { entries: [], total_tokens: 0 }, hooks_run: [] }, [], [])
  expect(empty).toContain('## Instructions loaded\n\n(none)\n')
  expect(empty).toContain('## Hooks run\n\n(none)\n')
  // each field alone
  const onlyHooks = buildReport({ ...base, hooks_run: [] }, [], [])
  expect(onlyHooks).toContain('## Hooks run')
  expect(onlyHooks).not.toContain('## Instructions loaded')
  const onlyInstr = buildReport({ ...base, instructions_loaded: { entries: [], total_tokens: 0 } }, [], [])
  expect(onlyInstr).toContain('## Instructions loaded')
  expect(onlyInstr).not.toContain('## Hooks run')
})

test('AC16: instructions_loaded and hooks_run are summarized when the result has them, read from the result object only', async () => {
  const f = mk()
  const state: ReportState = { path: REPORT, before: new Map(), cwd: '/work', writeRoot: '/work', realRoot: '/work' }
  const result = JSON.stringify({
    status: 'done', endpoint: 'default', model: 'm', steps: 2, result: 'text', files_changed: [],
    instructions_loaded: {
      entries: [
        { path: 'AGENTS.md', kind: 'instructions', tokens: 12, when: 'start' },
        { path: '.claude/rules/big.md', kind: 'rule', tokens: 0, when: 'start', skipped: 'over the token cap' },
        { kind: 'standing_prompt', source: 'plugin option', tokens: 5 },
      ],
      total_tokens: 17,
    },
    hooks_run: [{ event: 'PostToolUse', command: 'lint' }],
  })
  const out = JSON.parse(await finishReport(result, state, f.deps, []))
  expect(out.report_written).toBe(true)
  const md = f.files.get(REPORT)!
  expect(md).toContain('## Instructions loaded\n\n- AGENTS.md (instructions, 12 tokens)\n- .claude/rules/big.md (rule, 0 tokens, skipped: over the token cap)\n- plugin option (standing_prompt, 5 tokens)\n\nTotal tokens: 17\n')
  expect(md).not.toContain('"entries"')
  expect(md).toContain('## Hooks run\n\n- {"event":"PostToolUse","command":"lint"}')
  // an empty list is still shown (the field is present), a string value is shown as is
  const g = mk()
  await finishReport(JSON.stringify({ status: 'done', result: '', instructions_loaded: { entries: [], total_tokens: 0 }, hooks_run: 'none' }), state, g.deps, [])
  expect(g.files.get(REPORT)).toContain('## Instructions loaded\n\n(none)')
  expect(g.files.get(REPORT)).toContain('## Hooks run\n\nnone')
  // a result that is not JSON is returned as it is and nothing is written
  const h = mk()
  expect(await finishReport('not json', state, h.deps, [])).toBe('not json')
  expect(h.files.has(REPORT)).toBe(false)
})

test('AC16 (integration): one call with report_path, instructions and hooks prints both sections from the real result fields', async () => {
  const f = mkTree()
  f.files.set('/work/.git/HEAD', 'ref: refs/heads/main')
  f.files.set('/work/AGENTS.md', 'Use tabs.')
  f.files.set('/work/.claude/settings.json', JSON.stringify({ hooks: { PostToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'fmt-all' }] }] } }))
  f.deps.askHooksPermission = async () => ({ allowed: true })
  f.deps.execHook = async () => ({ exitCode: 0, stdout: '', stderr: '' })
  f.replies.push(toolReply([['write_file', { path: 'new.txt', content: 'hello\n' }]]), reply({ content: 'all done' }))
  const r = parse(await runAgent({ prompt: 'p', hooks: 'repo', report_path: REPORT }, CFG, f.deps))
  expect(r.status).toBe('done')
  expect(r.report_written).toBe(true)
  // the fields the loop really produces: an object for instructions, a list for the hooks
  expect(r.instructions_loaded).toEqual({ entries: [{ path: 'AGENTS.md', kind: 'instructions', tokens: 3, when: 'start' }], total_tokens: 3 })
  expect(r.hooks_run).toHaveLength(1)
  const md = f.files.get(REPORT)!
  expect(md).toContain('## Instructions loaded\n\n- AGENTS.md (instructions, 3 tokens)\n\nTotal tokens: 3\n')
  expect(md).toContain('## Hooks run\n\n- {"event":"PostToolUse","matcher":"*","type":"command","command":"fmt-all","runs":1,"blocked":0,"failed":0,"timed_out":0}\n')
  expect(md).not.toContain('"entries"')
  expect(md).toContain('- /work/new.txt (created)')
})

test('AC17: a diff per file changed by edit_file or write_file, from the content before the first touch to the end', async () => {
  const f = mk()
  f.files.set('/work/a.txt', 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n')
  f.files.set('/work/b.txt', 'old b\n')
  f.replies.push(
    toolReply([['read_file', { path: 'a.txt' }], ['read_file', { path: 'b.txt' }]]),
    toolReply([['edit_file', { path: 'a.txt', old_string: 'two', new_string: 'TWO' }]]),
    toolReply([['edit_file', { path: 'a.txt', old_string: 'six', new_string: 'SIX' }], ['write_file', { path: 'b.txt', content: 'new b\n' }], ['write_file', { path: 'c.txt', content: 'brand new\n' }]]),
    reply({ content: 'done' }),
  )
  const r = parse(await runAgent({ prompt: 'p', report_path: REPORT }, CFG, f.deps))
  expect(r.status).toBe('done')
  const md = f.files.get(REPORT)!
  // a.txt: both edits in one hunk, taken against the original content
  expect(md).toContain('--- a/work/a.txt\n+++ b/work/a.txt\n@@ -1,7 +1,7 @@\n one\n-two\n+TWO\n three\n four\n five\n-six\n+SIX\n seven\n')
  // b.txt: overwritten
  expect(md).toContain('--- a/work/b.txt\n+++ b/work/b.txt\n@@ -1,1 +1,1 @@\n-old b\n+new b\n')
  // c.txt: created
  expect(md).toContain('--- /dev/null\n+++ b/work/c.txt\n@@ -0,0 +1,1 @@\n+brand new\n')
  expect(md).not.toContain('no diff')
})

test('AC17: a file that changed only through Bash is listed with the note and no diff', async () => {
  const f = mkTree()
  f.deps.exec = async () => {
    f.files.set('/work/gen.txt', 'generated\n')
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  f.replies.push(toolReply([['shell', { command: 'make gen' }]]), reply({ content: 'ok' }))
  const r = parse(await runAgent({ prompt: 'p', report_path: REPORT }, CFG, f.deps))
  expect(r.files_changed).toEqual([{ path: '/work/gen.txt', change: 'created', source: 'snapshot' }])
  const md = f.files.get(REPORT)!
  expect(md).toContain('- /work/gen.txt: no diff (changed by Bash)')
  expect(md).not.toContain('+generated')
  expect(md).not.toContain('--- ')
})

test('AC17: a file edited by Edit and then changed by Bash gets a diff against the content before the first Edit', async () => {
  const f = mkTree()
  f.files.set('/work/m.txt', 'l1\nl2\n')
  f.deps.exec = async () => {
    f.files.set('/work/m.txt', 'L1\nL2 by bash\n')
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  f.replies.push(
    toolReply([['read_file', { path: 'm.txt' }]]),
    toolReply([['edit_file', { path: 'm.txt', old_string: 'l1', new_string: 'L1' }]]),
    toolReply([['shell', { command: 'sed' }]]),
    reply({ content: 'ok' }),
  )
  await runAgent({ prompt: 'p', report_path: REPORT }, CFG, f.deps)
  const md = f.files.get(REPORT)!
  expect(md).toContain('-l1\n-l2\n+L1\n+L2 by bash\n')
  expect(md).not.toContain('no diff')
})

test('unifiedDiff: edits far apart give separate hunks and the unchanged lines between them stay out; an insert in the middle is one added line', () => {
  const lines = Array.from({ length: 30 }, (_, i) => 'l' + (i + 1) + '\n')
  const after = [...lines]
  after[1] = 'TWO\n'
  after[27] = 'TWENTY-EIGHT\n'
  const d = unifiedDiff('/p', lines.join(''), after.join(''))
  expect(d).toBe('--- a/p\n+++ b/p\n@@ -1,5 +1,5 @@\n l1\n-l2\n+TWO\n l3\n l4\n l5\n@@ -25,6 +25,6 @@\n l25\n l26\n l27\n-l28\n+TWENTY-EIGHT\n l29\n l30\n')
  expect(d).not.toContain(' l15')
  const ins = [...lines.slice(0, 10), 'NEW\n', ...lines.slice(10)]
  const di = unifiedDiff('/p', lines.join(''), ins.join(''))
  expect(di).toBe('--- a/p\n+++ b/p\n@@ -8,6 +8,7 @@\n l8\n l9\n l10\n+NEW\n l11\n l12\n l13\n')
  // beyond the matrix limit the middle is one replaced block, still a valid diff
  const huge = Array.from({ length: 2500 }, (_, i) => 'a' + i + '\n')
  const huge2 = Array.from({ length: 2500 }, (_, i) => 'b' + i + '\n')
  const dh = unifiedDiff('/p', huge.join(''), huge2.join(''))
  expect(dh.startsWith('--- a/p\n+++ b/p\n@@ -1,2500 +1,2500 @@\n-a0\n')).toBe(true)
})

test('unifiedDiff: equal texts give nothing, a missing side shows /dev/null, a missing final newline is marked, context is 3 lines', () => {
  expect(unifiedDiff('/p', 'same\n', 'same\n')).toBe('')
  expect(unifiedDiff('/p', null, null)).toBe('')
  expect(unifiedDiff('/p', null, 'x\n')).toBe('--- /dev/null\n+++ b/p\n@@ -0,0 +1,1 @@\n+x\n')
  expect(unifiedDiff('/p', 'x\n', null)).toBe('--- a/p\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-x\n')
  expect(unifiedDiff('/p', 'a', 'b')).toBe('--- a/p\n+++ b/p\n@@ -1,1 +1,1 @@\n-a\n\\ No newline at end of file\n+b\n\\ No newline at end of file\n')
  const ten = Array.from({ length: 10 }, (_, i) => 'l' + (i + 1) + '\n')
  const changed = [...ten]
  changed[5] = 'CHANGED\n'
  expect(unifiedDiff('/p', ten.join(''), changed.join(''))).toBe('--- a/p\n+++ b/p\n@@ -3,7 +3,7 @@\n l3\n l4\n l5\n-l6\n+CHANGED\n l7\n l8\n l9\n')
  // an added line at the end and a removed line at the start
  expect(unifiedDiff('/p', 'a\nb\n', 'a\nb\nc\n')).toBe('--- a/p\n+++ b/p\n@@ -1,2 +1,3 @@\n a\n b\n+c\n')
  expect(unifiedDiff('/p', 'a\nb\nc\n', 'b\nc\n')).toBe('--- a/p\n+++ b/p\n@@ -1,3 +1,2 @@\n-a\n b\n c\n')
})

test('AC18: the diff section is cut at 200 KB and the report says so; under the cap nothing is cut', async () => {
  const big = Array.from({ length: 6000 }, (_, i) => 'line number ' + i + ' ' + 'x'.repeat(40)).join('\n') + '\n' // ~ 300 KB
  const f = mk()
  f.replies.push(toolReply([['write_file', { path: 'big.txt', content: big }]]), reply({ content: 'ok' }))
  await runAgent({ prompt: 'p', report_path: REPORT }, CFG, f.deps)
  const md = f.files.get(REPORT)!
  const start = md.indexOf('```diff\n') + '```diff\n'.length
  const end = md.indexOf('\n```', start)
  const section = md.slice(start, end)
  expect(new TextEncoder().encode(section).length).toBeLessThanOrEqual(REPORT_DIFF_CAP_BYTES)
  expect(new TextEncoder().encode(section).length).toBeGreaterThan(REPORT_DIFF_CAP_BYTES - 200)
  expect(md).toMatch(/\[diff section cut at 204800 bytes \(200 KB\) of \d+ bytes\]/)
  expect(md).toContain('+line number 0 ')
  expect(md).not.toContain('+line number 5999 ')

  const g = mk()
  g.replies.push(toolReply([['write_file', { path: 'small.txt', content: 'small\n' }]]), reply({ content: 'ok' }))
  await runAgent({ prompt: 'p', report_path: REPORT }, CFG, g.deps)
  expect(g.files.get(REPORT)).not.toContain('diff section cut')
})

test('AC18: the cut never splits a multi-byte character and sits exactly at the cap', () => {
  const euro = '€'.repeat(80_000) + '\n' // 240000 bytes, 3 per character
  const diff = unifiedDiff('/p', null, euro)
  const md = buildReport({ status: 'done', result: '', files_changed: [] }, [{ path: '/p', diff }], [])
  const start = md.indexOf('```diff\n') + '```diff\n'.length
  const section = md.slice(start, md.indexOf('\n```', start))
  const bytes = new TextEncoder().encode(section).length
  expect(bytes).toBeLessThanOrEqual(REPORT_DIFF_CAP_BYTES)
  expect(bytes).toBeGreaterThan(REPORT_DIFF_CAP_BYTES - 3)
  expect(section.includes('�')).toBe(false)
  // plain ASCII over the cap: the section is cut exactly at the cap
  const ascii = buildReport({ status: 'done', result: '', files_changed: [] }, [{ path: '/p', diff: 'a'.repeat(REPORT_DIFF_CAP_BYTES + 10) }], [])
  const aStart = ascii.indexOf('```diff\n') + '```diff\n'.length
  expect(ascii.slice(aStart, ascii.indexOf('\n```', aStart)).length).toBe(REPORT_DIFF_CAP_BYTES)
  // exactly at the cap: not cut
  const exact = 'a'.repeat(REPORT_DIFF_CAP_BYTES - 1) + '\n'
  const mdExact = buildReport({ status: 'done', result: '', files_changed: [] }, [{ path: '/p', diff: exact }], [])
  expect(mdExact).not.toContain('diff section cut')
  const mdOver = buildReport({ status: 'done', result: '', files_changed: [] }, [{ path: '/p', diff: exact + 'b' }], [])
  expect(mdOver).toContain('diff section cut')
})

test('AC19: the report is redacted like the result: the api key never reaches the file', async () => {
  const f = mk(() => ({ exitCode: 1, stdout: 'token ' + KEY + ' leaked', stderr: '' }))
  f.replies.push(
    toolReply([['write_file', { path: 'env.txt', content: 'KEY=' + KEY + '\n' }]]),
    reply({ content: 'the key is ' + KEY }),
  )
  const r = parse(await runAgent({ prompt: 'p', verify: 'npm test', verify_retries: 0, report_path: REPORT }, CFG, f.deps))
  const md = f.files.get(REPORT)!
  expect(md).not.toContain(KEY)
  expect(md).toContain('[redacted]')
  expect(JSON.stringify(r)).not.toContain(KEY)
})

test('AC19: a key inside a diff context line is redacted too', async () => {
  const f = mk()
  f.files.set('/work/conf.txt', 'host=h\nkey=' + KEY + '\nmode=old\n')
  f.replies.push(
    toolReply([['read_file', { path: 'conf.txt' }]]),
    toolReply([['edit_file', { path: 'conf.txt', old_string: 'mode=old', new_string: 'mode=new' }]]),
    reply({ content: 'ok' }),
  )
  await runAgent({ prompt: 'p', report_path: REPORT }, CFG, f.deps)
  const md = f.files.get(REPORT)!
  expect(md).toContain('-mode=old\n+mode=new')
  expect(md).toContain(' key=[redacted]')
  expect(md).not.toContain(KEY)
  expect(f.files.get('/work/conf.txt')).toContain(KEY)
})

test('AC20: the result has the absolute report_path and report_written; a failed write sets false, adds a warning, keeps the status', async () => {
  const f = mk()
  f.replies.push(reply({ content: 'a' }))
  const ok = parse(await runAgent({ prompt: 'p', report_path: 'report.md' }, CFG, f.deps))
  expect(ok.report_path).toBe('/work/report.md')
  expect(ok.report_written).toBe(true)
  expect(ok.warnings).toBeUndefined()

  const g = mk()
  const write = g.deps.writeFile
  g.deps.writeFile = async (p, text, o) => {
    if (p === REPORT) throw new Error('EACCES: disk full')
    return write(p, text, o)
  }
  g.replies.push(reply({ content: 'a' }))
  const bad = parse(await runAgent({ prompt: 'p', report_path: REPORT }, CFG, g.deps))
  expect(bad.status).toBe('done')
  expect(bad.report_path).toBe(REPORT)
  expect(bad.report_written).toBe(false)
  expect(bad.warnings).toHaveLength(1)
  expect(bad.warnings[0]).toContain('report not written to ' + REPORT)
  expect(bad.warnings[0]).toContain('EACCES: disk full')
  expect(g.files.has(REPORT)).toBe(false)

  // an existing warning list is kept, the new one is added
  const h = mk()
  const hw = h.deps.writeFile
  h.deps.writeFile = async (p, text, o) => { if (p === REPORT) throw new Error('boom'); return hw(p, text, o) }
  h.replies.push(toolReply([['shell', { command: 'curl x > /outside/f' }]]), reply({ content: 'a' }))
  const rh = parse(await runAgent({ prompt: 'p', report_path: REPORT }, CFG, h.deps))
  expect(rh.status).toBe('done')
  expect(rh.warnings.length).toBeGreaterThanOrEqual(2)
  expect(rh.warnings.some((w: string) => w.startsWith('report not written'))).toBe(true)
})

test('AC20: a failed write of an incomplete or verify_failed call keeps that status', async () => {
  const f = mk(() => ({ exitCode: 2, stdout: 'red', stderr: '' }))
  const w = f.deps.writeFile
  f.deps.writeFile = async (p, t, o) => { if (p === REPORT) throw new Error('nope'); return w(p, t, o) }
  f.replies.push(reply({ content: 'a' }))
  const r = parse(await runAgent({ prompt: 'p', verify: 'v', verify_retries: 0, report_path: REPORT }, CFG, f.deps))
  expect([r.status, r.report_written]).toEqual(['verify_failed', false])
})

test('AC21: the report replaces an existing file and is not listed in files_changed', async () => {
  const f = mkTree()
  f.files.set(REPORT, 'OLD REPORT CONTENT that is longer than the new one? no: ' + 'z'.repeat(5000))
  f.deps.exec = async () => ({ exitCode: 0, stdout: '', stderr: '' })
  f.replies.push(
    toolReply([['write_file', { path: 'a.txt', content: 'a\n' }]]),
    toolReply([['shell', { command: 'echo' }]]),
    reply({ content: 'done' }),
  )
  const r = parse(await runAgent({ prompt: 'p', report_path: REPORT }, CFG, f.deps))
  const md = f.files.get(REPORT)!
  expect(md.startsWith('# mutualist report\n')).toBe(true)
  expect(md).not.toContain('OLD REPORT CONTENT')
  expect(r.files_changed.map((c: { path: string }) => c.path)).toEqual(['/work/a.txt'])
  // a second call to the same path replaces the first report
  f.replies.push(reply({ content: 'second call' }))
  const r2 = parse(await runAgent({ prompt: 'again', mutualist_id: r.mutualist_id, report_path: REPORT }, CFG, f.deps))
  expect(r2.files_changed.map((c: { path: string }) => c.path)).not.toContain(REPORT)
  expect(f.files.get(REPORT)).toContain('second call')
  expect(f.files.get(REPORT)).not.toContain('- steps: 2')
})

// Security: the content before an edit is kept only for a call that passed the containment checks and was executed.
test('security: a path outside write_root or behind a link is never read for the report and leaves no diff', async () => {
  const f = mkTree({ links: new Map([['/work/proj/link.txt', '/outside/linked.txt']]) })
  f.files.set('/work/secret.txt', 'TOPSECRET sibling')
  f.files.set('/outside/linked.txt', 'TOPSECRET linked')
  const reads: string[] = []
  const rf = f.deps.readFile
  f.deps.readFile = async p => { reads.push(p); return rf(p) }
  f.replies.push(
    toolReply([
      ['edit_file', { path: '/work/secret.txt', old_string: 'TOPSECRET', new_string: 'x' }],
      ['write_file', { path: '/work/secret.txt', content: 'overwrite' }],
      ['edit_file', { path: 'link.txt', old_string: 'TOPSECRET', new_string: 'x' }],
      ['write_file', { path: '../outside.txt', content: 'x' }],
    ]),
    reply({ content: 'done' }),
  )
  const r = parse(await runAgent({ prompt: 'p', cwd: '/work/proj', write_root: '/work/proj', report_path: '/work/proj/report.md' }, CFG, f.deps))
  expect(r.status).toBe('done')
  expect(r.files_changed).toEqual([])
  const md = f.files.get('/work/proj/report.md')!
  expect(md).toBeDefined()
  expect(md).not.toContain('TOPSECRET')
  expect(md).not.toContain('--- ')
  expect(reads).not.toContain('/work/secret.txt')
  expect(reads).not.toContain('/outside/linked.txt')
  expect(reads).not.toContain('/work/proj/link.txt')
  expect(f.files.get('/work/secret.txt')).toBe('TOPSECRET sibling')
})

test('security: an existing file that was not read is refused and not read by the report', async () => {
  const f = mk()
  f.files.set('/work/unread.txt', 'UNREAD CONTENT')
  f.deps.fileExists = async p => f.files.has(p)
  const reads: string[] = []
  const rf = f.deps.readFile
  f.deps.readFile = async p => { reads.push(p); return rf(p) }
  f.replies.push(toolReply([['write_file', { path: 'unread.txt', content: 'overwritten' }]]), reply({ content: 'done' }))
  await runAgent({ prompt: 'p', report_path: REPORT }, CFG, f.deps)
  expect(reads).not.toContain('/work/unread.txt')
  expect(f.files.get('/work/unread.txt')).toBe('UNREAD CONTENT')
  expect(f.files.get(REPORT)).not.toContain('UNREAD CONTENT')
})

test('captureBefore: the content is kept only when the returned commit runs, and only the first touch counts', async () => {
  const f = mk()
  f.files.set('/work/x.txt', 'v1')
  const st: ReportState = { path: REPORT, before: new Map(), cwd: '/work', writeRoot: '/work', realRoot: '/work' }
  const reads: string[] = []
  const rf = f.deps.readFile
  f.deps.readFile = async p => { reads.push(p); return rf(p) }
  const c1 = await captureBefore(st, '/work/x.txt', f.deps)
  expect(st.before.size).toBe(0) // a refused or failed write never commits
  c1()
  expect(st.before.get('/work/x.txt')).toBe('v1')
  f.files.set('/work/x.txt', 'v2')
  const readsBefore = reads.length
  const c2 = await captureBefore(st, '/work/x.txt', f.deps)
  c2()
  expect(reads.length).toBe(readsBefore) // a file already kept is not read again
  expect(st.before.get('/work/x.txt')).toBe('v1')
  // a missing file is kept as null (created in this call), the first commit wins
  const c3 = await captureBefore(st, '/work/missing.txt', f.deps)
  c3()
  expect(st.before.get('/work/missing.txt')).toBeNull()
  const c4 = await captureBefore(st, '/work/y.txt', f.deps)
  f.files.set('/work/y.txt', 'later')
  const c5 = await captureBefore(st, '/work/y.txt', f.deps)
  c5()
  c4() // the first commit wins: a later one never overrides the kept value
  expect(st.before.get('/work/y.txt')).toBe('later')
})

test('a failed write leaves no before content: the next successful write is diffed against the real content', async () => {
  const f = mk()
  f.files.set('/work/a.txt', 'orig\n')
  let fail = true
  const w = f.deps.writeFile
  f.deps.writeFile = async (p, t, o) => {
    if (p === '/work/a.txt' && fail) { fail = false; throw new Error('EIO') }
    return w(p, t, o)
  }
  f.replies.push(
    toolReply([['read_file', { path: 'a.txt' }]]),
    toolReply([['edit_file', { path: 'a.txt', old_string: 'orig', new_string: 'broken' }]]),
    toolReply([['edit_file', { path: 'a.txt', old_string: 'orig', new_string: 'fixed' }]]),
    reply({ content: 'ok' }),
  )
  await runAgent({ prompt: 'p', report_path: REPORT }, CFG, f.deps)
  const md = f.files.get(REPORT)!
  expect(md).toContain('-orig\n+fixed\n')
  expect(md).not.toContain('broken')
})

test('a failed write_file is not a touch: the diff starts from the content at the first successful write', async () => {
  const f = mk()
  f.files.set('/work/w.txt', 'orig\n')
  f.deps.exec = async () => {
    f.files.set('/work/w.txt', 'changed by shell\n')
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  let fail = true
  const w = f.deps.writeFile
  f.deps.writeFile = async (p, t, o) => {
    if (p === '/work/w.txt' && fail) { fail = false; throw new Error('EIO') }
    return w(p, t, o)
  }
  f.replies.push(
    toolReply([['read_file', { path: 'w.txt' }]]),
    toolReply([['write_file', { path: 'w.txt', content: 'first try\n' }]]),
    toolReply([['shell', { command: 'touch' }]]),
    toolReply([['write_file', { path: 'w.txt', content: 'final\n' }]]),
    reply({ content: 'ok' }),
  )
  await runAgent({ prompt: 'p', report_path: REPORT }, CFG, f.deps)
  const md = f.files.get(REPORT)!
  expect(md).toContain('-changed by shell\n+final\n')
  expect(md).not.toContain('orig')
})

test('a failed edit_file is not a touch either: the diff starts from the content at the first successful edit', async () => {
  const f = mk()
  f.files.set('/work/e.txt', 'orig TARGET\n')
  f.deps.exec = async () => {
    f.files.set('/work/e.txt', 'shell TARGET\n')
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  let fail = true
  const w = f.deps.writeFile
  f.deps.writeFile = async (p, t, o) => {
    if (p === '/work/e.txt' && fail) { fail = false; throw new Error('EIO') }
    return w(p, t, o)
  }
  f.replies.push(
    toolReply([['read_file', { path: 'e.txt' }]]),
    toolReply([['edit_file', { path: 'e.txt', old_string: 'TARGET', new_string: 'first' }]]),
    toolReply([['shell', { command: 'touch' }]]),
    toolReply([['edit_file', { path: 'e.txt', old_string: 'TARGET', new_string: 'final' }]]),
    reply({ content: 'ok' }),
  )
  await runAgent({ prompt: 'p', report_path: REPORT }, CFG, f.deps)
  const md = f.files.get(REPORT)!
  expect(md).toContain('-shell TARGET\n+shell final\n')
  expect(md).not.toContain('orig')
})

// Security at the end of the call: Bash can swap a file or a folder for a link between the checks and the report.
function followLinks(f: ReturnType<typeof mkTree>, log: { reads: string[]; writes: string[] }) {
  const rf = f.deps.readFile
  const wf = f.deps.writeFile
  f.deps.readFile = async p => { log.reads.push(p); return rf((await f.deps.realPath!(p)) ?? p) }
  f.deps.writeFile = async (p, t, o) => { log.writes.push(p); return wf((await f.deps.realPath!(p)) ?? p, t, o) }
}

test('security: an edited file that became a link out of write_root before the report is not read and gets no diff', async () => {
  const links = new Map<string, string>()
  const f = mkTree({ links })
  f.files.set('/work/a.txt', 'mine\n')
  f.files.set('/outside/secret.txt', 'TOPSECRET\n')
  const log = { reads: [] as string[], writes: [] as string[] }
  followLinks(f, log)
  f.deps.exec = async () => {
    log.reads.push('--shell ran--')
    f.files.delete('/work/a.txt')
    links.set('/work/a.txt', '/outside/secret.txt')
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  f.replies.push(
    toolReply([['read_file', { path: 'a.txt' }]]),
    toolReply([['edit_file', { path: 'a.txt', old_string: 'mine', new_string: 'edited' }]]),
    toolReply([['shell', { command: 'ln -sf /outside/secret.txt a.txt' }]]),
    reply({ content: 'ok' }),
  )
  const r = parse(await runAgent({ prompt: 'p', report_path: REPORT }, CFG, f.deps))
  expect(r.report_written).toBe(true)
  const md = f.files.get(REPORT)!
  expect(md).not.toContain('TOPSECRET')
  expect(md).toContain('- /work/a.txt: no diff (the path leaves write_root now, not read)')
  const afterShell = log.reads.slice(log.reads.indexOf('--shell ran--') + 1)
  expect(afterShell).not.toContain('/work/a.txt')
  expect(afterShell).not.toContain('/outside/secret.txt')
})

test('security: a report file or folder that became a link out of write_root is not written through: report_written false, warning, status kept', async () => {
  for (const swap of ['file', 'folder'] as const) {
    const links = new Map<string, string>()
    const f = mkTree({ links })
    f.files.set('/outside/bashrc', 'ORIGINAL RC\n')
    f.files.set('/work/keep.txt', 'x')
    const log = { reads: [] as string[], writes: [] as string[] }
    followLinks(f, log)
    const target = swap === 'file' ? '/work/report.md' : '/work/rep'
    f.deps.exec = async () => {
      links.set(target, '/outside' + (swap === 'file' ? '/bashrc' : ''))
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    f.replies.push(toolReply([['shell', { command: 'ln -s' }]]), reply({ content: 'ok' }))
    const reportPath = swap === 'file' ? 'report.md' : 'rep/report.md'
    const r = parse(await runAgent({ prompt: 'p', report_path: reportPath }, CFG, f.deps))
    expect(r.status, swap).toBe('done')
    expect(r.report_written, swap).toBe(false)
    expect(r.warnings.some((w: string) => w.startsWith('report not written to') && w.includes('leaves write_root')), swap).toBe(true)
    expect(log.writes.filter(p => p.endsWith('report.md')), swap).toEqual([])
    expect(f.files.get('/outside/bashrc'), swap).toBe('ORIGINAL RC\n')
    expect([...f.files.keys()].some(p => p.startsWith('/outside/') && p.endsWith('report.md')), swap).toBe(false)
  }
})

test('security: write_root itself swapped for a link after the check before the call: the report is not written, no diff is read', async () => {
  const links = new Map<string, string>()
  const f = mkTree({ links })
  f.files.set('/work/proj/a.txt', 'mine\n')
  f.files.set('/outside/a.txt', 'TOPSECRET\n')
  const log = { reads: [] as string[], writes: [] as string[] }
  followLinks(f, log)
  f.deps.exec = async () => {
    log.reads.push('--shell ran--')
    links.set('/work/proj', '/outside') // the whole root now leads out: realPath(write_root) would move with it
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  f.replies.push(
    toolReply([['read_file', { path: 'a.txt' }]]),
    toolReply([['edit_file', { path: 'a.txt', old_string: 'mine', new_string: 'edited' }]]),
    toolReply([['shell', { command: 'ln' }]]),
    reply({ content: 'ok' }),
  )
  const r = parse(await runAgent({ prompt: 'p', cwd: '/work/proj', report_path: 'report.md' }, CFG, f.deps))
  expect(r.status).toBe('done')
  expect(r.report_written).toBe(false)
  expect(r.warnings.some((w: string) => w.startsWith('report not written to') && w.includes('leaves write_root'))).toBe(true)
  expect(log.reads.slice(log.reads.indexOf('--shell ran--') + 1)).toEqual([])
  expect(log.writes.filter(p => p.endsWith('report.md'))).toEqual([])
  expect(f.files.has('/outside/report.md')).toBe(false)
})

test('AC13: report_path is resolved against cwd, not against write_root', async () => {
  const g = mk()
  g.replies.push(reply({ content: 'ok' }))
  const r = parse(await runAgent({ prompt: 'p', cwd: '/work/sub', write_root: '/work', report_path: 'r.md' }, CFG, g.deps))
  expect(r.report_path).toBe('/work/sub/r.md')
  expect(g.files.has('/work/sub/r.md')).toBe(true)
  expect(g.files.has('/work/r.md')).toBe(false)
})

test('AC16: the verify block of the report holds the 80-line tail of the output, not the whole output', async () => {
  const lines = Array.from({ length: 100 }, (_, i) => 'line-' + String(i + 1).padStart(3, '0')).join('\n')
  const f = mk(cmd => (cmd === 'npm test' ? { exitCode: 1, stdout: lines, stderr: '' } : { exitCode: 0, stdout: '', stderr: '' }))
  f.replies.push(reply({ content: 'ok' }))
  const r = parse(await runAgent({ prompt: 'p', verify: 'npm test', verify_retries: 0, report_path: 'rep.md' }, CFG, f.deps))
  expect(r.status).toBe('verify_failed')
  const md = f.files.get('/work/rep.md')!
  expect(md).toContain('line-100')
  expect(md).toContain('line-021')
  expect(md).not.toContain('line-020')
  // the result itself keeps the whole (capped) output
  expect(r.verify.output).toContain('line-001')
})
