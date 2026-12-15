// MUT-14 through the Claude Code adapter: verify repair rounds over $.tool.check / $.tool.call (AC10), report_path over
// $.fs.* (AC13-AC21) and the security claim that a refused Edit/Write leaves no content in the report.
import { expect, test } from 'claude-code/testing'
import { reply, toolReply } from '../../tests/fake-deps'
import { OPTS, run, start, world } from './test-world'

const out = (r: { result?: string; deny?: string }) => JSON.parse(r.result!) as Record<string, any>

test('AC10: a failing verify is repaired through the same Bash permission path; a denying policy gives verify_failed without a repair round', OPTS, async ($, on) => {
  const w = world(on)
  let runs = 0
  w.exec = () => (++runs === 1 ? { exitCode: 2, stdout: 'type error on line 4', stderr: '' } : { exitCode: 0, stdout: 'ok', stderr: '' })
  await start($)
  w.replies.push(reply({ content: 'first answer' }), reply({ content: 'fixed' }))
  const r = out(await run($, { prompt: 'implement', verify: 'tsc --noEmit' }))
  expect(r.status).toBe('done')
  expect(r.result).toBe('fixed')
  expect(r.verify_attempts).toBe(2)
  expect(r.verify).toMatchObject({ command: 'tsc --noEmit', exit_code: 0 })
  // both runs asked the host's permission check with the bare command, and ran as the wrapped command
  const bashChecks = w.toolChecks.filter(c => c.tool === 'Bash' && !c.tool_use_id)
  // (the probe of the available tools at start also checks Bash, with the command `true`)
  expect(bashChecks.map(c => (c.input as { command: string }).command).filter(c => c !== 'true')).toEqual(['tsc --noEmit', 'tsc --noEmit'])
  expect(w.toolCalls.filter(c => c.tool === 'Bash')).toHaveLength(2)
  expect(w.runs.every(x => x.argv[2]!.includes("mutualist-verify 'tsc --noEmit'"))).toBe(true)
  // the first request told the model the command; the second carries the failure
  expect(w.body(0).messages[1]!.content).toContain('this exact shell command: tsc --noEmit')
  const repair = w.body(1).messages.at(-1)!
  expect(repair.role).toBe('user')
  expect(repair.content).toContain('exited with code 2')
  expect(repair.content).toContain('type error on line 4')

  // a policy that denies Bash: verify_failed, verify.denied, one request, no repair
  w.checkTool = tool => (tool === 'Bash' ? { decision: 'deny', reason: 'policy blocks bash' } : { decision: 'allow' })
  w.sent.length = 0
  w.toolCalls.length = 0
  w.replies.push(reply({ content: 'answer' }), reply({ content: 'must not be requested' }))
  const d = out(await run($, { prompt: 'again', verify: 'tsc --noEmit' }))
  expect(d.status).toBe('verify_failed')
  expect(d.verify).toMatchObject({ exit_code: null, denied: true })
  expect(d.verify.output).toContain('policy blocks bash')
  expect(d.requests).toBe(1)
  expect(w.sent).toHaveLength(1)
  expect(w.toolCalls).toHaveLength(0)
})

test('verify_retries and report_path are passed through the adapter: bad values are validation errors, the schema and description name them', OPTS, async ($, on) => {
  const w = world(on)
  await start($)
  w.replies.push(reply({ content: 'must not be requested' }))
  for (const bad of [{ verify_retries: 6 }, { verify_retries: -1 }, { verify_retries: 1.5 }, { report_path: '/etc/r.md' }]) {
    const r = await run($, { prompt: 'p', verify: 'true', ...bad })
    expect(JSON.parse(r.deny!)).toMatchObject({ kind: 'validation' })
  }
  expect(w.sent).toHaveLength(0)
  const desc = w.registered[0] as unknown as { name: string; description: string; inputSchema: { properties: Record<string, { type: string }> } }
  expect(desc.name).toBe('Agent')
  expect(desc.inputSchema.properties.verify_retries!.type).toBe('integer')
  expect(desc.inputSchema.properties.report_path!.type).toBe('string')
  for (const word of ['verify_retries', 'verify_failed', 'verify_attempts', 'report_path', 'report_written']) expect(desc.description).toContain(word)
})

test('AC13-AC21 over $.fs: the report is written inside write_root with the diff of an Edit and a Write, and replaces an older one', OPTS, async ($, on) => {
  const w = world(on)
  w.files.set('/work/a.txt', 'alpha\nbeta\n')
  w.files.set('/work/rep/report.md', 'OLD REPORT')
  await start($)
  w.replies.push(
    toolReply([['Read', { file_path: '/work/a.txt' }]]),
    toolReply([['Edit', { file_path: '/work/a.txt', old_string: 'beta', new_string: 'BETA' }], ['Write', { file_path: '/work/new.txt', content: 'fresh\n' }]]),
    reply({ content: 'edited' }),
  )
  const r = out(await run($, { prompt: 'p', report_path: 'rep/report.md' }))
  expect(r.status).toBe('done')
  expect(r.report_path).toBe('/work/rep/report.md')
  expect(r.report_written).toBe(true)
  expect(r.files_changed.map((c: { path: string }) => c.path).sort()).toEqual(['/work/a.txt', '/work/new.txt'])
  const md = w.files.get('/work/rep/report.md')!
  expect(md).not.toContain('OLD REPORT')
  expect(md).toContain('- status: done')
  expect(md).toContain('-beta\n+BETA\n')
  expect(md).toContain('--- /dev/null\n+++ b/work/new.txt\n@@ -0,0 +1,1 @@\n+fresh\n')

  // read_only mode accepts report_path as well
  w.replies.push(reply({ content: 'only reading' }))
  const ro = out(await run($, { prompt: 'p', mode: 'read_only', report_path: 'ro.md' }))
  expect([ro.status, ro.report_written]).toEqual(['done', true])
  expect(w.files.get('/work/ro.md')).toContain('only reading')
})

test('security: an Edit or Write the policy refuses, or one outside write_root, leaves no content and no diff in the report', OPTS, async ($, on) => {
  const w = world(on)
  w.dirs.add('/outside')
  w.files.set('/work/guarded.txt', 'GUARDED CONTENT\n')
  w.files.set('/outside/secret.txt', 'OUTSIDE SECRET\n')
  w.checkTool = (tool, input) => {
    const p = String((input as { file_path?: string }).file_path ?? '')
    return (tool === 'Edit' || tool === 'Write') && p === '/work/guarded.txt' ? { decision: 'deny', reason: 'protected file' } : { decision: 'allow' }
  }
  await start($)
  w.replies.push(
    toolReply([['Read', { file_path: '/work/guarded.txt' }]]),
    toolReply([
      ['Edit', { file_path: '/work/guarded.txt', old_string: 'GUARDED', new_string: 'x' }],
      ['Write', { file_path: '/work/guarded.txt', content: 'replaced' }],
      ['Edit', { file_path: '/outside/secret.txt', old_string: 'OUTSIDE', new_string: 'x' }],
      ['Write', { file_path: '/outside/secret.txt', content: 'replaced' }],
    ]),
    reply({ content: 'nothing was changed' }),
  )
  const r = out(await run($, { prompt: 'p', report_path: 'report.md' }))
  expect(r.status).toBe('done')
  expect(r.files_changed).toEqual([])
  expect(w.toolCalls.filter(c => c.tool === 'Edit' || c.tool === 'Write')).toHaveLength(0)
  const md = w.files.get('/work/report.md')!
  expect(md).toContain('## Files changed\n\n(none)')
  expect(md).toContain('## Diffs\n\n(none)')
  expect(md).not.toContain('GUARDED')
  expect(md).not.toContain('OUTSIDE SECRET')
  expect(w.fsCalls).not.toContain('read /outside/secret.txt')
  expect(w.files.get('/work/guarded.txt')).toBe('GUARDED CONTENT\n')
  expect(w.files.get('/outside/secret.txt')).toBe('OUTSIDE SECRET\n')
})

test('security: a file whose Edit the policy refused and that Bash changed later is listed as changed by Bash, with no diff and no content', OPTS, async ($, on) => {
  const w = world(on)
  w.files.set('/work/guarded.txt', 'GUARDED CONTENT\n')
  w.fileMtimes.set('/work/guarded.txt', 1000)
  w.checkTool = (tool, input) => (tool === 'Edit' && (input as { file_path?: string }).file_path === '/work/guarded.txt'
    ? { decision: 'deny', reason: 'protected file' }
    : { decision: 'allow' })
  w.exec = () => {
    w.files.set('/work/guarded.txt', 'CHANGED BY SHELL AFTER THE REFUSAL\n')
    w.fileMtimes.set('/work/guarded.txt', 5000)
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  await start($)
  w.replies.push(
    toolReply([['Read', { file_path: '/work/guarded.txt' }]]),
    toolReply([['Edit', { file_path: '/work/guarded.txt', old_string: 'GUARDED', new_string: 'x' }]]),
    toolReply([['Bash', { command: 'sed -i s/a/b/ guarded.txt' }]]),
    reply({ content: 'ok' }),
  )
  const r = out(await run($, { prompt: 'p', report_path: 'report.md' }))
  expect(r.files_changed.map((c: { path: string; source: string }) => [c.path, c.source])).toEqual([['/work/guarded.txt', 'snapshot']])
  const md = w.files.get('/work/report.md')!
  expect(md).toContain('- /work/guarded.txt: no diff (changed by Bash)')
  expect(md).not.toContain('GUARDED')
  expect(md).not.toContain('CHANGED BY SHELL')
})

test('security: a host Write the policy refused and that Bash changed later is listed as changed by Bash, with no diff and no content', OPTS, async ($, on) => {
  const w = world(on)
  w.files.set('/work/guarded.txt', 'GUARDED CONTENT\n')
  w.fileMtimes.set('/work/guarded.txt', 1000)
  w.checkTool = (tool, input) => (tool === 'Write' && (input as { file_path?: string }).file_path === '/work/guarded.txt'
    ? { decision: 'deny', reason: 'protected file' }
    : { decision: 'allow' })
  w.exec = () => {
    w.files.set('/work/guarded.txt', 'CHANGED BY SHELL\n')
    w.fileMtimes.set('/work/guarded.txt', 5000)
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  await start($)
  w.replies.push(
    toolReply([['Read', { file_path: '/work/guarded.txt' }]]),
    toolReply([['Write', { file_path: '/work/guarded.txt', content: 'replaced' }]]),
    toolReply([['Bash', { command: 'sed -i s/a/b/ guarded.txt' }]]),
    reply({ content: 'ok' }),
  )
  const r = out(await run($, { prompt: 'p', report_path: 'report.md' }))
  expect(r.status).toBe('done')
  expect(w.toolCalls.filter(c => c.tool === 'Write')).toHaveLength(0)
  const md = w.files.get('/work/report.md')!
  expect(md).toContain('- /work/guarded.txt: no diff (changed by Bash)')
  expect(md).not.toContain('GUARDED')
  expect(md).not.toContain('CHANGED BY SHELL')
})
