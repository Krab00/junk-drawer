// MUT-15: instructions, rules, standing prompt and skills. Fixtures live in the fake file system only.
import { expect, test } from 'claude-code/testing'
import { runAgent } from '../core/loop'
import {
  INSTRUCTIONS_PARAGRAPH,
  INSTRUCTIONS_TOKEN_CAP,
  estimateTokens,
  expandBraces,
  importTokens,
  instructionsTrace,
  lazyInstructions,
  loadStartInstructions,
  matchesGlobs,
  parseRule,
  systemExtraLines,
  standingPromptFor,
  validateInstructionsInput,
  validateSkillsInput,
} from '../core/instructions'
import { runDoctor } from '../core/doctor'
import { buildToolDescription, loadEndpointList } from '../core/endpoints'
import { settingsFromOptions } from '../core/settings'
import { INPUT_SCHEMA } from '../core/contract'
import type { Config, History, InstructionsLoaded, Message } from '../core/contract'
import { realPathOf } from '../core/tools'
import { fakeTree, reply, toolReply } from './fake-deps'
import GOLDEN_JSON from './fixtures/instructions-0.8.1-requests'

const KEY = 'test-key-123'
const CFG: Config = { baseUrl: 'https://api.example.invalid/v1/', apiKey: KEY, model: 'test-model' }
const NO_EP: Config = { baseUrl: '', apiKey: '', model: '' }

let seq = 0
// A fake tree with ids that are unique across tests (the loop's busy set is module-wide).
function world(files: Record<string, string> = {}, links: Record<string, string> = {}) {
  const lm = new Map(Object.entries(links))
  const f = fakeTree({ links: lm })
  const tag = 'i15x' + ++seq + 'x'
  let n = 0
  f.deps.newId = () => tag + ++n
  for (const [p, t] of Object.entries(files)) f.files.set(p, t)
  const reads: string[] = []
  // A readFile that follows links, as a real file system does: a refusal that is missing then shows as a read of the target.
  f.deps.readFile = async p => {
    reads.push(p)
    const t = f.files.get((await f.deps.realPath!(p)) ?? p)
    if (t === undefined) throw new Error('ENOENT: ' + p)
    return t
  }
  return { ...f, links: lm, tag, reads }
}
type W = ReturnType<typeof world>
const body = (f: W, n: number) => JSON.parse(f.requests[n]!.init.body)
const parse = (o: unknown) => JSON.parse((o as { result: string }).result)
const denyOf = (o: unknown) => JSON.parse((o as { deny: string }).deny) as { kind: string; message: string }
const saved = (f: W, id: string): History => JSON.parse(f.files.get('/data/conversations/' + id + '.json')!)
const GIT = { '/work/.git': 'gitdir: x' }
const loaded = (r: { instructions_loaded: InstructionsLoaded }) => r.instructions_loaded

// ---- AC1, AC29: input validation ----

test('AC1: instructions accepts "auto", "off" or an array of paths; any other value is an input error with no request', async () => {
  for (const ok of [undefined, 'auto', 'off', [], ['a.md', 'b/c.md']]) expect(validateInstructionsInput(ok)).toBeUndefined()
  for (const bad of ['on', 'AUTO', '', 5, true, null, {}, [1], ['a', ''], ['a', null]]) expect(validateInstructionsInput(bad)).toBeDefined()
  const f = world()
  for (const bad of ['on', 5, ['ok', 7], {}]) {
    const r = await runAgent({ prompt: 'p', instructions: bad as never }, CFG, f.deps)
    expect(denyOf(r).kind).toBe('validation')
    expect(denyOf(r).message).toContain('instructions must be')
  }
  expect(f.requests).toHaveLength(0)
  expect(INPUT_SCHEMA.properties.instructions.anyOf[0]!.enum).toEqual(['auto', 'off'])
})

test('AC29: skills is an array of 1 to 8 names matching [A-Za-z0-9._-]+; any other name or size is an input error', async () => {
  const eight = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']
  expect(validateSkillsInput(undefined)).toBeUndefined()
  expect(validateSkillsInput(['a'])).toBeUndefined()
  expect(validateSkillsInput(eight)).toBeUndefined()
  expect(validateSkillsInput(['Az09._-x'])).toBeUndefined()
  for (const bad of [[], [...eight, 'i'], 'a', ['a/b'], ['a b'], ['..'], ['.'], [''], ['plugin:skill'], [1], ['ok', null], ['a\n'], ['é']]) {
    expect(validateSkillsInput(bad)).toBeDefined()
  }
  const f = world()
  const r = await runAgent({ prompt: 'p', skills: ['../x'] }, CFG, f.deps)
  expect(denyOf(r).kind).toBe('validation')
  expect(denyOf(r).message).toContain('invalid skill name')
  expect(f.requests).toHaveLength(0)
  expect(INPUT_SCHEMA.properties.skills.maxItems).toBe(8)
  expect(INPUT_SCHEMA.properties.skills.minItems).toBe(1)
})

// ---- AC2, AC5, AC6, AC14: the start chain ----

test('AC2 + AC5 + AC6 + AC14: AGENTS.md and CLAUDE.md from the git root down to cwd are one user message before the prompt, with a fixed system paragraph and a trace', async () => {
  const f = world(
    {
      ...GIT,
      '/AGENTS.md': 'ABOVE ROOT',
      '/work/AGENTS.md': 'ROOT AGENTS',
      '/work/CLAUDE.md': 'ROOT CLAUDE',
      '/work/pkg/AGENTS.md': 'PKG AGENTS',
      '/work/pkg/app/CLAUDE.md': 'APP CLAUDE',
      '/work/other/AGENTS.md': 'SIBLING',
    },
    { '/work/pkg/CLAUDE.md': '/work/pkg/AGENTS.md' }, // two names, one real file: counted once
  )
  f.replies.push(reply({ content: 'ok' }))
  const r = parse(await runAgent({ prompt: 'do it', cwd: '/work/pkg/app' }, CFG, f.deps))
  const b = body(f, 0)
  expect(b.messages).toHaveLength(3)
  expect(b.messages[1]).toEqual({
    role: 'user',
    content: '[instructions: AGENTS.md]\nROOT AGENTS\n\n[instructions: CLAUDE.md]\nROOT CLAUDE\n\n[instructions: pkg/AGENTS.md]\nPKG AGENTS\n\n[instructions: pkg/app/CLAUDE.md]\nAPP CLAUDE',
  })
  expect(b.messages[2]).toEqual({ role: 'user', content: 'do it' })
  expect(b.messages[0].role).toBe('system')
  expect(b.messages[0].content).toContain(INSTRUCTIONS_PARAGRAPH)
  expect(b.messages[0].content.endsWith(INSTRUCTIONS_PARAGRAPH)).toBe(true)
  for (const w of ['ROOT AGENTS', 'ABOVE ROOT', 'SIBLING']) expect(JSON.stringify(b.messages.filter((m: { role: string }) => m.role === 'system'))).not.toContain(w)
  expect(INSTRUCTIONS_PARAGRAPH).toContain('the repo\'s rules for this work')
  expect(INSTRUCTIONS_PARAGRAPH).toContain('The caller\'s prompt wins when they conflict.')
  expect(INSTRUCTIONS_PARAGRAPH).toContain('written for another agent: ignore the parts that name tools you do not have')
  expect(loaded(r)).toEqual({
    entries: [
      { path: 'AGENTS.md', kind: 'instructions', tokens: 3, when: 'start' },
      { path: 'CLAUDE.md', kind: 'instructions', tokens: 3, when: 'start' },
      { path: 'pkg/AGENTS.md', kind: 'instructions', tokens: 3, when: 'start' },
      { path: 'pkg/app/CLAUDE.md', kind: 'instructions', tokens: 3, when: 'start' },
    ],
    total_tokens: 12,
  })
})

test('AC2: outside a git repository only cwd is searched', async () => {
  const f = world({ '/work/AGENTS.md': 'PARENT', '/work/pkg/AGENTS.md': 'HERE', '/AGENTS.md': 'TOP' })
  const res = await loadStartInstructions(f.deps, { cwd: '/work/pkg' })
  expect('state' in res && res.message).toBe('[instructions: AGENTS.md]\nHERE')
  // the parent folders are not even looked at: nothing of them in the trace, loaded or skipped
  expect('state' in res && res.state.entries).toEqual([{ path: 'AGENTS.md', kind: 'instructions', tokens: 1, when: 'start' }])
  expect(f.reads).toEqual(['/work/pkg/AGENTS.md'])
  // with a .git in the parent the walk reaches it
  f.files.set('/work/.git', 'x')
  const res2 = await loadStartInstructions(f.deps, { cwd: '/work/pkg' })
  expect('state' in res2 && res2.message).toBe('[instructions: AGENTS.md]\nPARENT\n\n[instructions: pkg/AGENTS.md]\nHERE')
})

test('AC2: a .git directory marks the root as well as a .git file (a worktree)', async () => {
  const f = world({ '/work/AGENTS.md': 'ROOT', '/work/pkg/AGENTS.md': 'HERE' })
  f.deps.statFile = (orig => async (p: string, o?: { resolve?: boolean }) => (p === '/work/.git' ? { kind: 'dir' as const, size: 0, mtimeMs: 1, isLink: false } : orig!(p, o)))(f.deps.statFile)
  const res = await loadStartInstructions(f.deps, { cwd: '/work/pkg' })
  expect('state' in res && res.message).toContain('[instructions: AGENTS.md]\nROOT')
})

test('AC2: two names that resolve to one real file count once, in either order (the file system follows the link)', async () => {
  const a = world({ ...GIT, '/work/AGENTS.md': 'SAME' }, { '/work/CLAUDE.md': '/work/AGENTS.md' })
  const ra = await loadStartInstructions(a.deps, { cwd: '/work' })
  expect('state' in ra && ra.message).toBe('[instructions: AGENTS.md]\nSAME')
  expect('state' in ra && ra.state.entries.map(e => e.path)).toEqual(['AGENTS.md'])
  // the link is the first name now: the real file is loaded under it, and the second name is not loaded again
  const b = world({ ...GIT, '/work/CLAUDE.md': 'SAME' }, { '/work/AGENTS.md': '/work/CLAUDE.md' })
  const rb = await loadStartInstructions(b.deps, { cwd: '/work' })
  expect('state' in rb && rb.message).toBe('[instructions: AGENTS.md]\nSAME')
  expect('state' in rb && rb.state.entries).toHaveLength(1)
})

test('AC6: no paragraph when every file was skipped (zero loaded, one skipped); one loaded file brings it back', async () => {
  const f = world({ ...GIT, '/work/secret/AGENTS.md': 'S', '/work/AGENTS.md': 'OK' })
  f.deps.readDenyRoots = ['/work/secret']
  const none = await loadStartInstructions(f.deps, { cwd: '/work', instructions: ['secret/AGENTS.md'] })
  if (!('state' in none)) throw new Error('deny')
  expect(none.state.entries).toHaveLength(1)
  expect(none.state.entries[0]!.skipped).toBe('under a read deny root')
  expect(none.message).toBeUndefined()
  expect(systemExtraLines(none.state, undefined)).toEqual([])
  const some = await loadStartInstructions(f.deps, { cwd: '/work', instructions: ['secret/AGENTS.md', 'AGENTS.md'] })
  if (!('state' in some)) throw new Error('deny')
  expect(systemExtraLines(some.state, undefined)).toEqual([INSTRUCTIONS_PARAGRAPH])
  // through the loop: the system prompt of the request has no paragraph
  const g = world({ ...GIT, '/work/secret/AGENTS.md': 'S' })
  g.deps.readDenyRoots = ['/work/secret']
  g.replies.push(reply({ content: 'ok' }))
  await runAgent({ prompt: 'p', instructions: ['secret/AGENTS.md'] }, CFG, g.deps)
  expect(body(g, 0).messages).toHaveLength(2)
  expect(body(g, 0).messages[0].content).not.toContain('the repo\'s rules for this work')
})

// ---- AC3: imports ----

test('AC3: @path imports load after their importer, outside code, nested to depth 5, cycles once', async () => {
  const f = world({
    ...GIT,
    '/work/AGENTS.md': 'Top see @docs/a.md and `run @docs/code.md now` and mail me@x.com\n```\n@docs/fence.md\n```\n~~~\n@docs/tilde.md\n~~~\n@missing.md\nlast',
    '/work/docs/a.md': 'A @b.md @../AGENTS.md',
    '/work/docs/b.md': 'B',
    '/work/docs/code.md': 'CODE',
    '/work/docs/fence.md': 'FENCE',
    '/work/docs/tilde.md': 'TILDE',
    '/work/docs/x.md': 'X',
  })
  const res = await loadStartInstructions(f.deps, { cwd: '/work' })
  if (!('state' in res)) throw new Error('deny')
  expect(res.state.entries.map(e => e.path)).toEqual(['AGENTS.md', 'docs/a.md', 'docs/b.md'])
  expect(res.message!.indexOf('[instructions: docs/a.md]')).toBeGreaterThan(res.message!.indexOf('[instructions: AGENTS.md]'))
  for (const w of ['CODE', 'FENCE', 'TILDE']) expect(res.message).not.toContain(w)
  expect(importTokens('x @a/b.md `run @c.md` y@d.md ``a ` @g.md``\n```\n@e.md\n```\n@f.md')).toEqual(['a/b.md', 'f.md'])
})

test('AC3: imports nest to depth 5 at most', async () => {
  const files: Record<string, string> = { ...GIT, '/work/AGENTS.md': 'L0 @d1.md' }
  for (let i = 1; i <= 7; i++) files[`/work/d${i}.md`] = `L${i} @d${i + 1}.md`
  const f = world(files)
  const res = await loadStartInstructions(f.deps, { cwd: '/work' })
  if (!('state' in res)) throw new Error('deny')
  expect(res.state.entries.map(e => e.path)).toEqual(['AGENTS.md', 'd1.md', 'd2.md', 'd3.md', 'd4.md', 'd5.md'])
  expect(res.message).not.toContain('L6')
})

test('AC3: a ~/ import resolves against the home folder, and is ignored when no home is known', async () => {
  const f = world({ ...GIT, '/work/AGENTS.md': 'T @~/notes.md', '/home/u/notes.md': 'NOTES' })
  f.deps.homeDir = '/home/u'
  const res = await loadStartInstructions(f.deps, { cwd: '/work' })
  if (!('state' in res)) throw new Error('deny')
  // the home folder is outside the git root: listed as skipped (AC4)
  expect(res.state.entries.find(e => e.path === '~/notes.md')?.skipped).toBe('outside the git root')
  expect(res.message).not.toContain('NOTES')
  delete f.deps.homeDir
  const res2 = await loadStartInstructions(f.deps, { cwd: '/work' })
  expect('state' in res2 && res2.state.entries.map(e => e.path)).toEqual(['AGENTS.md'])
})

// ---- AC4: root and deny roots ----

test('AC4: a file outside the git root, behind a link out of the root, or under a read deny root is not read and is listed as skipped', async () => {
  const f = world(
    {
      ...GIT,
      '/work/AGENTS.md': 'MAIN @../outside.md @secret/k.md @lnk.md @ok.md',
      '/outside.md': 'OUT',
      '/work/secret/k.md': 'SECRET',
      '/elsewhere/l.md': 'LNK',
      '/work/ok.md': 'OK',
    },
    { '/work/lnk.md': '/elsewhere/l.md' },
  )
  f.deps.readDenyRoots = ['/work/secret']
  const res = await loadStartInstructions(f.deps, { cwd: '/work' })
  if (!('state' in res)) throw new Error('deny')
  expect(res.state.entries.filter(e => e.skipped !== undefined)).toEqual([
    { path: '/outside.md', kind: 'instructions', tokens: 0, when: 'start', skipped: 'outside the git root' },
    { path: 'secret/k.md', kind: 'instructions', tokens: 0, when: 'start', skipped: 'under a read deny root' },
    { path: 'lnk.md', kind: 'instructions', tokens: 0, when: 'start', skipped: 'outside the git root' },
  ])
  expect(res.message).toContain('OK')
  for (const w of ['OUT', 'SECRET', 'LNK']) expect(res.message).not.toContain(w)
  expect(f.reads).not.toContain('/outside.md')
  expect(f.reads).not.toContain('/work/secret/k.md')
  expect(f.reads).not.toContain('/work/lnk.md')
  // a skipped file counts for nothing in the total
  const t = instructionsTrace(res.state)
  expect(t.total_tokens).toBe(t.entries.filter(e => e.skipped === undefined).reduce((n, e) => n + e.tokens, 0))
})

test('AC4: a sibling folder that shares the root name prefix is outside the root', async () => {
  const f = world({ ...GIT, '/work/AGENTS.md': '@../work2/x.md', '/work2/x.md': 'SIB' })
  const res = await loadStartInstructions(f.deps, { cwd: '/work' })
  if (!('state' in res)) throw new Error('deny')
  expect(res.state.entries.find(e => e.path === '/work2/x.md')?.skipped).toBe('outside the git root')
  expect(f.reads).not.toContain('/work2/x.md')
})

test('AC4 (fail closed): when a real path cannot be resolved the file is skipped, never read', async () => {
  for (const mode of ['missing', 'throws', 'undefined'] as const) {
    const f = world({ ...GIT, '/work/AGENTS.md': 'MAIN' })
    if (mode === 'missing') delete f.deps.realPath
    else if (mode === 'throws') f.deps.realPath = async () => { throw new Error('boom') }
    else f.deps.realPath = async () => undefined
    const res = await loadStartInstructions(f.deps, { cwd: '/work' })
    if (!('state' in res)) throw new Error('deny')
    expect(res.message).toBeUndefined()
    expect(res.state.entries).toEqual([{ path: 'AGENTS.md', kind: 'instructions', tokens: 0, when: 'start', skipped: 'the real path cannot be resolved' }])
    expect(f.reads).not.toContain('/work/AGENTS.md')
  }
})

// ---- AC7, AC18: the cap ----

test('AC7: over the 30000-token cap the files nearest to cwd are kept; the dropped ones are listed as skipped', async () => {
  expect(INSTRUCTIONS_TOKEN_CAP).toBe(30000)
  const f = world({
    ...GIT,
    '/work/AGENTS.md': 'a'.repeat(60000),
    '/work/pkg/AGENTS.md': 'b'.repeat(60000),
    '/work/pkg/app/AGENTS.md': 'c'.repeat(8000),
  })
  const res = await loadStartInstructions(f.deps, { cwd: '/work/pkg/app' })
  if (!('state' in res)) throw new Error('deny')
  expect(res.state.entries).toEqual([
    { path: 'pkg/AGENTS.md', kind: 'instructions', tokens: 15000, when: 'start' },
    { path: 'pkg/app/AGENTS.md', kind: 'instructions', tokens: 2000, when: 'start' },
    { path: 'AGENTS.md', kind: 'instructions', tokens: 15000, when: 'start', skipped: 'over the 30000-token cap' },
  ])
  expect(res.message).not.toContain('aaaa')
  expect(instructionsTrace(res.state).total_tokens).toBe(17000)
})

test('AC7: exactly 30000 tokens fit, one token more does not (the bound and each side)', async () => {
  const run = async (chars: number) => {
    const f = world({ ...GIT, '/work/AGENTS.md': 'x'.repeat(chars) })
    const res = await loadStartInstructions(f.deps, { cwd: '/work' })
    if (!('state' in res)) throw new Error('deny')
    return res
  }
  expect(estimateTokens('x'.repeat(120000))).toBe(30000)
  expect((await run(119996)).state.entries[0]!.skipped).toBeUndefined()
  expect((await run(120000)).state.entries[0]!.skipped).toBeUndefined()
  expect((await run(120001)).state.entries[0]!.skipped).toBe('over the 30000-token cap')
})

test('AC18: rules count toward the cap and are dropped before instruction files', async () => {
  const f = world({
    ...GIT,
    '/work/AGENTS.md': 'i'.repeat(80000), // 20000 tokens
    '/work/.claude/rules/a.md': 'r'.repeat(40000), // 10000
    '/work/.claude/rules/b.md': 'q'.repeat(40000), // 10000
  })
  const res = await loadStartInstructions(f.deps, { cwd: '/work' })
  if (!('state' in res)) throw new Error('deny')
  const skipped = res.state.entries.filter(e => e.skipped !== undefined)
  expect(skipped.map(e => [e.kind, e.path])).toEqual([['rule', '.claude/rules/b.md']])
  expect(res.state.entries.filter(e => e.skipped === undefined).map(e => e.path)).toEqual(['AGENTS.md', '.claude/rules/a.md'])
  // three rules over the cap with a small instruction file: instruction file stays, last rules go first
  const g = world({ ...GIT, '/work/AGENTS.md': 'small', '/work/.claude/rules/a.md': 'a'.repeat(60000), '/work/.claude/rules/b.md': 'b'.repeat(60000) })
  const res2 = await loadStartInstructions(g.deps, { cwd: '/work' })
  if (!('state' in res2)) throw new Error('deny')
  expect(res2.state.entries.filter(e => e.skipped === undefined).map(e => e.path)).toEqual(['AGENTS.md', '.claude/rules/a.md'])
})

// ---- AC8, AC11: lazy loading and continuation ----

const LAZY_FILES = {
  ...GIT,
  '/work/AGENTS.md': 'ROOT',
  '/work/a.ts': 'const a',
  '/work/pkg/AGENTS.md': 'PKG RULES',
  '/work/pkg/deep/CLAUDE.md': 'DEEP RULES',
  '/work/pkg/deep/x.ts': 'const x',
  '/work/pkg/deep/y.ts': 'const y',
  '/work/pkg/deep/z.ts': 'const z',
}
const toolText = (b: { messages: Message[] }) => (b.messages.filter(m => m.role === 'tool').map(m => (m as { content: string }).content))

test('AC8 + AC11 + AC14: a first touch below cwd appends the AGENTS.md/CLAUDE.md of the folders in between, once per conversation, with state in History and across a continuation', async () => {
  const f = world(LAZY_FILES)
  f.replies.push(
    toolReply([['read_file', { path: 'a.ts' }]]), // in cwd: nothing to append
    toolReply([['read_file', { path: 'pkg/deep/x.ts' }]]),
    toolReply([['read_file', { path: 'pkg/deep/y.ts' }]]),
    reply({ content: 'first call done' }),
  )
  const r1 = parse(await runAgent({ prompt: 'go' }, CFG, f.deps))
  expect(r1.status).toBe('done')
  const t = toolText(body(f, 3))
  expect(t[0]).toBe('const a')
  expect(t[1]).toContain('const x')
  expect(t[1]).toContain('\n\n[repo rules that apply to this path]\n[instructions: pkg/AGENTS.md]\nPKG RULES\n\n[instructions: pkg/deep/CLAUDE.md]\nDEEP RULES')
  expect(t[2]).toContain('const y')
  expect(t[2]).not.toContain('RULES') // appended once
  expect(loaded(r1).entries).toEqual([
    { path: 'AGENTS.md', kind: 'instructions', tokens: 1, when: 'start' },
    { path: 'pkg/AGENTS.md', kind: 'instructions', tokens: 3, when: 'lazy' },
    { path: 'pkg/deep/CLAUDE.md', kind: 'instructions', tokens: 3, when: 'lazy' },
  ])
  expect(loaded(r1).total_tokens).toBe(7)
  const h = saved(f, r1.mutualist_id)
  expect(h.instructions?.mode).toBe('auto')
  expect(h.instructions?.seen).toEqual(['/work/AGENTS.md', '/work/pkg/AGENTS.md', '/work/pkg/deep/CLAUDE.md'])
  expect(h.instructions?.entries).toHaveLength(3)

  // AC11: the continuation does not load the start chain again, keeps the lazy state, ignores both inputs with warnings
  f.replies.push(toolReply([['read_file', { path: 'pkg/deep/z.ts' }]]), reply({ content: 'second call done' }))
  const before = f.reads.filter(p => p === '/work/AGENTS.md').length
  const r2 = parse(await runAgent({ prompt: 'more', mutualist_id: r1.mutualist_id, instructions: 'off', skills: ['nope'] }, CFG, f.deps))
  expect(r2.status).toBe('done')
  expect(f.reads.filter(p => p === '/work/AGENTS.md').length).toBe(before)
  expect(r2.warnings).toEqual([
    'instructions is ignored on a continuation: the instructions of the first call stay in effect',
    'skills is ignored on a continuation: the skills of the first call stay in effect',
  ])
  expect(toolText(body(f, 5)).at(-1)).toBe('const z') // not appended a second time
  expect(body(f, 4).messages.filter((m: Message) => m.role === 'user' && (m as { content: string }).content.includes('[instructions: AGENTS.md]'))).toHaveLength(1)
  expect(loaded(r2).entries).toHaveLength(3)
})

test('AC8: the host tool Read appends in the same way', async () => {
  for (const [tool, args, text] of [['Read', { file_path: '/work/pkg/deep/x.ts' }, 'host Read']] as const) {
    const f = world(LAZY_FILES)
    f.deps.hostTools = ['Read', 'Edit', 'Write', 'Bash']
    const seen: string[] = []
    f.deps.execHostTool = async (name: string) => { seen.push(name); return { text: 'host ' + name, ok: true } }
    f.replies.push(toolReply([[tool, args]]), reply({ content: 'done' }))
    const r = parse(await runAgent({ prompt: 'go' }, CFG, f.deps))
    expect(seen).toEqual([tool])
    expect(toolText(body(f, 1))[0]).toBe(text + '\n\n[repo rules that apply to this path]\n[instructions: pkg/AGENTS.md]\nPKG RULES\n\n[instructions: pkg/deep/CLAUDE.md]\nDEEP RULES')
    expect(loaded(r).entries.map(e => e.when)).toEqual(['start', 'lazy', 'lazy'])
  }
})

test('AC8: all six built-in file tools trigger it; other tools, files in cwd and files outside cwd do not', async () => {
  const st = (instructions: 'auto' | 'off' | 'list' = 'auto') => ({ mode: instructions, root: '/work', seen: [] as string[], entries: [] as never[] })
  for (const [name, key] of [['Read', 'file_path'], ['Edit', 'file_path'], ['Write', 'file_path'], ['read_file', 'path'], ['edit_file', 'path'], ['write_file', 'path']] as const) {
    const f = world(LAZY_FILES)
    const out = await lazyInstructions(f.deps, st(), '/work', name, JSON.stringify({ [key]: 'pkg/deep/x.ts' }))
    expect(out).toContain('PKG RULES')
  }
  const f = world(LAZY_FILES)
  const none = async (name: string, args: unknown, mode: 'auto' | 'off' | 'list' = 'auto', cwd = '/work') =>
    lazyInstructions(f.deps, st(mode), cwd, name, typeof args === 'string' ? args : JSON.stringify(args))
  expect(await none('shell', { command: 'cat pkg/deep/x.ts' })).toBe('')
  expect(await none('grep', { path: 'pkg/deep/x.ts' })).toBe('')
  expect(await none('read_file', { path: 'a.ts' })).toBe('')
  expect(await none('read_file', { path: '../x/y.ts' })).toBe('')
  expect(await none('read_file', { path: '/elsewhere/pkg/x.ts' })).toBe('')
  // outside cwd but inside the git root, with an instruction file in the target folder: still nothing
  f.files.set('/work/other/AGENTS.md', 'OTHER RULES')
  f.files.set('/work/other/sub/CLAUDE.md', 'OTHER SUB')
  expect(await none('read_file', { path: '../other/x.ts' }, 'auto', '/work/pkg')).toBe('')
  expect(await none('read_file', { path: '../other/sub/x.ts' }, 'auto', '/work/pkg')).toBe('')
  expect(await none('read_file', { path: '/work/other/sub/x.ts' }, 'auto', '/work/pkg')).toBe('')
  expect(await none('read_file', { path: '../x/y.ts' }, 'auto', '/work/pkg')).toBe('')
  expect(await none('read_file', {})).toBe('')
  expect(await none('read_file', { path: '' })).toBe('')
  expect(await none('read_file', '{not json')).toBe('')
  expect(await none('read_file', { path: 'pkg/deep/x.ts' }, 'off')).toBe('')
  expect(await none('read_file', { path: 'pkg/deep/x.ts' }, 'list')).toBe('')
  expect(await lazyInstructions(f.deps, undefined, '/work', 'read_file', '{"path":"pkg/x.ts"}')).toBe('')
  // a file in a folder below cwd: only the folders strictly between cwd and the file are searched
  expect(await none('read_file', { path: 'x.ts' }, 'auto', '/work/pkg')).toBe('')
  expect(await none('read_file', { path: 'deep/x.ts' }, 'auto', '/work/pkg')).toContain('DEEP RULES')
})

test('AC8: the portable write_file of a new file is a first touch (Edit cannot be: it needs a read first, which is the touch)', async () => {
  const f = world(LAZY_FILES)
  f.deps.realPath = p => realPathOf(f.deps.statFile!, '/work', p) // the fake tree cannot resolve a path that does not exist yet
  f.replies.push(toolReply([['write_file', { path: 'pkg/deep/new.ts', content: 'n' }]]), reply({ content: 'done' }))
  const r = parse(await runAgent({ prompt: 'go' }, CFG, f.deps))
  expect(r.status).toBe('done')
  expect(toolText(body(f, 1))[0]).toContain('[instructions: pkg/AGENTS.md]\nPKG RULES\n\n[instructions: pkg/deep/CLAUDE.md]\nDEEP RULES')
  expect(loaded(r).entries.map(e => e.when)).toEqual(['start', 'lazy', 'lazy'])
})

test('AC7: lazy text counts toward the 30000-token cap; a section that would pass it is skipped with the reason and not appended', async () => {
  const f = world({
    ...LAZY_FILES,
    '/work/AGENTS.md': 'r'.repeat(4 * 29000), // 29000 tokens at the start
    '/work/pkg/AGENTS.md': 'p'.repeat(4 * 900), // 900: fits (29900)
    '/work/pkg/deep/CLAUDE.md': 'd'.repeat(4 * 200), // 200: 30100 > 30000
  })
  const res = await loadStartInstructions(f.deps, { cwd: '/work' })
  if (!('state' in res)) throw new Error('deny')
  const out = await lazyInstructions(f.deps, res.state, '/work', 'read_file', '{"path":"pkg/deep/x.ts"}')
  expect(out).toContain('pppp')
  expect(out).not.toContain('dddd')
  expect(res.state.entries.slice(1)).toEqual([
    { path: 'pkg/AGENTS.md', kind: 'instructions', tokens: 900, when: 'lazy' },
    { path: 'pkg/deep/CLAUDE.md', kind: 'instructions', tokens: 200, when: 'lazy', skipped: 'over the 30000-token cap' },
  ])
  expect(instructionsTrace(res.state).total_tokens).toBe(29900)
  // exactly at the cap still fits
  const g = world({ ...LAZY_FILES, '/work/AGENTS.md': 'r'.repeat(4 * 29800), '/work/pkg/AGENTS.md': 'p'.repeat(4 * 200), '/work/pkg/deep/CLAUDE.md': 'd' })
  const r2 = await loadStartInstructions(g.deps, { cwd: '/work' })
  if (!('state' in r2)) throw new Error('deny')
  const o2 = await lazyInstructions(g.deps, r2.state, '/work', 'read_file', '{"path":"pkg/deep/x.ts"}')
  expect(o2).toContain('pppp')
  expect(o2).not.toContain('[instructions: pkg/deep/CLAUDE.md]') // 30001 tokens: one over
})

test('AC8: a lazy file that links out of the root is listed as skipped and not appended', async () => {
  const f = world({ ...LAZY_FILES, '/elsewhere/p.md': 'STOLEN' }, { '/work/pkg/AGENTS.md': '/elsewhere/p.md' })
  const state = { mode: 'auto' as const, root: '/work', seen: [] as string[], entries: [] as never[] }
  const out = await lazyInstructions(f.deps, state, '/work', 'read_file', '{"path":"pkg/deep/x.ts"}')
  expect(out).not.toContain('STOLEN')
  expect(out).toContain('DEEP RULES')
  expect(state.entries).toEqual([
    { path: 'pkg/deep/CLAUDE.md', kind: 'instructions', tokens: 3, when: 'lazy' },
    { path: 'pkg/AGENTS.md', kind: 'instructions', tokens: 0, when: 'lazy', skipped: 'outside the git root' },
  ])
  expect(f.reads).not.toContain('/work/pkg/AGENTS.md')
})

// ---- AC9: redaction ----

test('AC9 + AC34: the secret redaction covers instruction text, lazy text and skill text', async () => {
  const f = world({
    ...GIT,
    '/work/AGENTS.md': 'start ' + KEY + ' end',
    '/work/pkg/AGENTS.md': 'lazy ' + KEY + ' end',
    '/work/pkg/x.ts': 'x',
    '/work/.claude/skills/s/SKILL.md': 'skill ' + KEY + ' end',
  })
  f.replies.push(toolReply([['read_file', { path: 'pkg/x.ts' }]]), reply({ content: 'ok' }))
  const r = parse(await runAgent({ prompt: 'p', skills: ['s'] }, CFG, f.deps))
  const b1 = body(f, 1)
  expect(JSON.stringify(b1)).not.toContain(KEY)
  expect(b1.messages[1].content).toContain('start [redacted] end')
  expect(b1.messages[1].content).toContain('skill [redacted] end')
  expect(toolText(b1)[0]).toContain('lazy [redacted] end')
  expect(JSON.stringify(f.files.get('/data/conversations/' + r.mutualist_id + '.json'))).not.toContain(KEY)
})

// ---- AC10: compaction ----

test('AC10: after a compaction the start sections are still in the request, before the task and the summary', async () => {
  const f = world({ ...GIT, '/work/AGENTS.md': 'KEEP-THESE-RULES' })
  const usage = (n: number) => ({ prompt_tokens: n, completion_tokens: 5, total_tokens: n + 5 })
  const answer = (text: string, n: number) => ({ status: 200, ok: true, headers: {}, text: JSON.stringify({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: text } }], usage: usage(n) }) })
  f.replies.push(
    answer('turn 1 answer ' + 'A'.repeat(200), 500),
    answer('turn 2 answer ' + 'B'.repeat(200), 900),
    reply({ content: '# Handoff\n## Objective\nGoal\n## Current state\nMid\n## Completed work\nT1-2\n## Files changed\nNone\n## Decisions & gotchas\nNone\n## Next actions\nGo' }),
    reply({ content: 'turn 3 after handoff' }),
  )
  const cfg = { ...CFG, contextTokens: 1000, compactAtPct: 85 }
  const c1 = parse(await runAgent({ prompt: 't1 ' + 'U'.repeat(200) }, cfg, f.deps))
  await runAgent({ prompt: 't2 ' + 'V'.repeat(200), mutualist_id: c1.mutualist_id }, cfg, f.deps)
  const c3 = parse(await runAgent({ prompt: 't3', mutualist_id: c1.mutualist_id }, cfg, f.deps))
  expect(c3.compacted).toBe(true)
  expect(f.requests).toHaveLength(4)
  const m = body(f, 3).messages as { role: string; content: string }[]
  expect(m[0]!.role).toBe('system')
  expect(m[0]!.content).toContain(INSTRUCTIONS_PARAGRAPH)
  expect(m[1]).toEqual({ role: 'user', content: '[instructions: AGENTS.md]\nKEEP-THESE-RULES' })
  expect(m[2]!.content).toContain('t1 ')
  expect(m.some(x => x.content?.includes('[Conversation handoff summary]'))).toBe(true)
  expect(JSON.stringify(body(f, 2))).not.toContain('KEEP-THESE-RULES') // the sections are not summarized
  expect(loaded(c3).entries).toEqual([{ path: 'AGENTS.md', kind: 'instructions', tokens: 4, when: 'start' }])
})

// ---- AC12, AC24: an array of paths ----

test('AC12 + AC24: an array loads exactly those paths (relative to cwd) and their imports, with no walk, no rules and no lazy loading', async () => {
  const f = world({
    ...GIT,
    '/work/AGENTS.md': 'ROOT',
    '/work/pkg/AGENTS.md': 'PKG @more.md',
    '/work/pkg/CLAUDE.md': 'PKG CLAUDE',
    '/work/pkg/more.md': 'MORE',
    '/work/docs/g.md': 'GUIDE',
    '/work/.claude/rules/r.md': 'A RULE',
    '/work/pkg/sub/AGENTS.md': 'SUB',
    '/work/pkg/sub/x.ts': 'x',
    '/outside.md': 'OUT',
  })
  f.replies.push(toolReply([['read_file', { path: 'sub/x.ts' }]]), reply({ content: 'ok' }))
  const r = parse(await runAgent({ prompt: 'p', cwd: '/work/pkg', instructions: ['AGENTS.md', '../docs/g.md', '/outside.md'] }, CFG, f.deps))
  expect(body(f, 0).messages[1].content).toBe('[instructions: pkg/AGENTS.md]\nPKG @more.md\n\n[instructions: pkg/more.md]\nMORE\n\n[instructions: docs/g.md]\nGUIDE')
  expect(toolText(body(f, 1))[0]).toBe('x') // no lazy loading
  expect(loaded(r).entries).toEqual([
    { path: 'pkg/AGENTS.md', kind: 'instructions', tokens: 3, when: 'start' },
    { path: 'pkg/more.md', kind: 'instructions', tokens: 1, when: 'start' },
    { path: 'docs/g.md', kind: 'instructions', tokens: 2, when: 'start' },
    { path: '/outside.md', kind: 'instructions', tokens: 0, when: 'start', skipped: 'outside the git root' }, // AC4 applies
  ])
  expect(JSON.stringify(body(f, 0))).not.toContain('A RULE')
})

test('AC12: a path that does not exist is an input error and no request is made', async () => {
  const f = world({ ...GIT, '/work/AGENTS.md': 'ROOT' })
  const r = await runAgent({ prompt: 'p', instructions: ['AGENTS.md', 'missing.md'] }, CFG, f.deps)
  expect(denyOf(r).kind).toBe('validation')
  expect(denyOf(r).message).toBe('instructions: /work/missing.md does not exist')
  expect(f.requests).toHaveLength(0)
  expect(f.files.size).toBe(2) // nothing saved
  const empty = await loadStartInstructions(f.deps, { cwd: '/work', instructions: [] })
  expect('state' in empty && empty.state.entries).toEqual([])
})

// ---- AC13: the request is the 0.8.1 request ----

interface Golden { model: string; messages: unknown[]; tools: unknown[] }
const GOLDEN = GOLDEN_JSON as Record<string, Golden>

function goldenWorld(kind: 'portable_write' | 'portable_read_only' | 'host_write') {
  const f = world()
  if (kind === 'host_write') {
    f.deps.hostTools = ['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash']
    f.deps.execHostTool = async () => ({ text: 'x', ok: true })
  }
  f.replies.push(reply({ content: 'ok' }))
  const input = kind === 'portable_read_only' ? { prompt: 'look', mode: 'read_only' as const } : { prompt: 'do it', mode: 'write' as const }
  return { f, input }
}

test('AC13: with "off", and with "auto" when no file exists, the request equals the 0.8.1 request', async () => {
  for (const kind of ['portable_write', 'portable_read_only', 'host_write'] as const) {
    for (const instructions of [undefined, 'off', 'auto'] as const) {
      const { f, input } = goldenWorld(kind)
      const r = parse(await runAgent({ ...input, ...(instructions ? { instructions } : {}) }, CFG, f.deps))
      const b = body(f, 0)
      expect({ model: b.model, messages: b.messages, tools: b.tools }).toEqual(GOLDEN[kind])
      expect(loaded(r)).toEqual({ entries: [], total_tokens: 0 }) // AC14: empty with "off" (and when nothing exists)
    }
  }
})

test('AC13: with "off" the request is the 0.8.1 request even when instruction files, rules and a lazy rule exist; with "auto" it is not', async () => {
  const files = { ...GIT, '/work/AGENTS.md': 'ROOT', '/work/.claude/rules/r.md': 'RULE' }
  const { f, input } = goldenWorld('portable_write')
  for (const [p, t] of Object.entries(files)) f.files.set(p, t)
  await runAgent({ ...input, instructions: 'off' }, CFG, f.deps)
  const b = body(f, 0)
  expect({ model: b.model, messages: b.messages, tools: b.tools }).toEqual(GOLDEN.portable_write)
  const g = goldenWorld('portable_write')
  for (const [p, t] of Object.entries(files)) g.f.files.set(p, t)
  await runAgent(g.input, CFG, g.f.deps)
  expect(body(g.f, 0).messages).toHaveLength(3)
})

// ---- AC15, AC35: the opencode and pi runners ----

test('AC15 + AC35: for opencode and pi, instructions, skills and standing_prompt have no effect and instructions_loaded is an empty list', async () => {
  const FILE = '/home/u/ep.json'
  for (const runner of ['opencode', 'pi'] as const) {
    const f = world({ ...GIT, '/work/AGENTS.md': 'ROOT', [FILE]: JSON.stringify({ endpoints: [{ name: 'cli', runner, model: 'm', standing_prompt: 'EP' }] }) })
    const argvs: string[][] = []
    f.deps.execArgv = async argv => {
      argvs.push(argv)
      return runner === 'opencode'
        ? { exitCode: 0, stdout: JSON.stringify({ type: 'text', sessionID: 's1', part: { text: 'cli ok' } }), stderr: '' }
        : { exitCode: 0, stdout: JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'cli ok' }] } }), stderr: '' }
    }
    // a pinned endpoint and an unpinned call whose only candidate is a CLI runner; a missing skill is not an input error
    for (const input of [{ prompt: 'p', endpoint: 'cli', skills: ['missing'], instructions: 'auto' as const }, { prompt: 'p', skills: ['missing'] }]) {
      const r = parse(await runAgent(input, { ...NO_EP, standingPrompt: 'OPT', endpointsFile: FILE }, f.deps))
      expect(r.status).toBe('done')
      expect(r.runner).toBe(runner)
      expect(loaded(r)).toEqual({ entries: [], total_tokens: 0 })
      expect(argvs.at(-1)!.join(' ')).not.toContain('ROOT')
      expect(argvs.at(-1)!.at(-1)).toBe('p')
    }
    expect(f.requests).toHaveLength(0)
  }
})

test('AC15: when the first endpoint is a CLI runner and a builtin endpoint follows, a bad skill is still an input error (the builtin endpoint could serve)', async () => {
  const FILE = '/home/u/ep.json'
  const f = world({ [FILE]: JSON.stringify({ endpoints: [{ name: 'cli', runner: 'pi', model: 'm' }, { name: 'oa', base_url: 'https://oa.example.invalid/v1', model: 'm2', api_key: 'endpoint key 0001' }] }) })
  const r = await runAgent({ prompt: 'p', skills: ['missing'] }, { ...NO_EP, endpointsFile: FILE }, f.deps)
  expect(denyOf(r).message).toContain('no SKILL.md found for missing')
})

// ---- AC17-AC25: rules ----

const RULE_FILES = {
  ...GIT,
  '/work/AGENTS.md': 'ROOT',
  '/work/.claude/rules/always.md': '---\ndescription: about\n---\nALWAYS RULE',
  '/work/.claude/rules/bad.md': '---\npaths: [src/*.ts\n---\nBAD RULE',
  '/work/.claude/rules/sub/plain.md': 'PLAIN RULE',
  '/work/.claude/rules/ts.md': '---\npaths:\n  - "src/**/*.ts"\n  - docs/*.md\n---\nTS RULE',
  '/work/.claude/rules/web.md': '---\npaths: "apps/web/**, **/*.tsx"\n---\nWEB RULE',
  '/work/.claude/rules/note.txt': 'NOT MARKDOWN',
  '/work/a.txt': 'a',
  '/work/src/x/y.ts': 'y',
  '/work/src/x/w.ts': 'w',
}

test('AC17 + AC18 + AC21 + AC22 + AC23: rules without paths load at the start after the instruction files, without frontmatter; a rule that cannot be parsed is skipped', async () => {
  const f = world(RULE_FILES)
  f.replies.push(reply({ content: 'ok' }))
  const r = parse(await runAgent({ prompt: 'p' }, CFG, f.deps))
  const msg = body(f, 0).messages[1].content as string
  expect(msg).toBe('[instructions: AGENTS.md]\nROOT\n\n[rule: .claude/rules/always.md]\nALWAYS RULE\n\n[rule: .claude/rules/sub/plain.md]\nPLAIN RULE')
  for (const w of ['---', 'description', 'paths', 'TS RULE', 'WEB RULE', 'BAD RULE', 'NOT MARKDOWN']) expect(msg).not.toContain(w)
  expect(loaded(r).entries).toEqual([
    { path: 'AGENTS.md', kind: 'instructions', tokens: 1, when: 'start' },
    { path: '.claude/rules/always.md', kind: 'rule', tokens: 3, when: 'start' },
    { path: '.claude/rules/sub/plain.md', kind: 'rule', tokens: 3, when: 'start' },
    { path: '.claude/rules/bad.md', kind: 'rule', tokens: 0, when: 'start', skipped: 'frontmatter cannot be parsed: frontmatter line 2: paths list has no closing ]' },
  ])
  expect(r.status).toBe('done') // the call continues
})

test('AC19 + AC23: a rule with paths is appended to the tool result of the first touch of a matching file, once, with matched_path; the state is in History and survives a continuation', async () => {
  const f = world(RULE_FILES)
  f.replies.push(
    toolReply([['read_file', { path: 'a.txt' }]]),
    reply({ content: 'first' }),
    toolReply([['read_file', { path: 'src/x/y.ts' }], ['read_file', { path: 'src/x/w.ts' }]]),
    reply({ content: 'second' }),
  )
  const r1 = parse(await runAgent({ prompt: 'p' }, CFG, f.deps))
  expect(JSON.stringify(body(f, 1))).not.toContain('TS RULE')
  expect(saved(f, r1.mutualist_id).instructions?.pending_rules).toEqual([
    { path: '/work/.claude/rules/ts.md', globs: ['src/**/*.ts', 'docs/*.md'] },
    { path: '/work/.claude/rules/web.md', globs: ['apps/web/**', '**/*.tsx'] },
  ])
  const r2 = parse(await runAgent({ prompt: 'more', mutualist_id: r1.mutualist_id }, CFG, f.deps))
  const t = toolText(body(f, 3)).slice(-2)
  expect(t[0]).toBe('y\n\n[repo rules that apply to this path]\n[rule: .claude/rules/ts.md]\nTS RULE')
  expect(t[1]).toBe('w') // once per conversation
  expect(loaded(r2).entries.at(-1)).toEqual({ path: '.claude/rules/ts.md', kind: 'rule', tokens: 2, when: 'lazy', matched_path: 'src/x/y.ts' })
  expect(saved(f, r1.mutualist_id).instructions?.pending_rules).toEqual([{ path: '/work/.claude/rules/web.md', globs: ['apps/web/**', '**/*.tsx'] }])
})

test('AC17: outside a git repository the rules are read from cwd/.claude/rules/ only', async () => {
  const f = world({ '/work/.claude/rules/up.md': 'UP', '/work/sub/.claude/rules/r.md': 'HERE', '/work/sub/AGENTS.md': 'A' })
  const res = await loadStartInstructions(f.deps, { cwd: '/work/sub' })
  expect('state' in res && res.message).toBe('[instructions: AGENTS.md]\nA\n\n[rule: .claude/rules/r.md]\nHERE')
})

test('AC24: with "off" or an array no rule is loaded, at the start or lazily', async () => {
  for (const instructions of ['off', ['AGENTS.md']] as const) {
    const f = world(RULE_FILES)
    f.replies.push(toolReply([['read_file', { path: 'src/x/y.ts' }]]), reply({ content: 'ok' }))
    await runAgent({ prompt: 'p', instructions }, CFG, f.deps)
    expect(JSON.stringify(body(f, 0))).not.toContain('RULE')
    expect(JSON.stringify(body(f, 1))).not.toContain('TS RULE')
  }
})

test('AC19 + AC4: a pending rule that became a link out of the root since the start is skipped at read time and never reaches the model; a rule with a broken frontmatter now is skipped too', async () => {
  const f = world({ ...RULE_FILES, '/elsewhere/t.md': '---\npaths: src/**\n---\nSTOLEN' })
  const res = await loadStartInstructions(f.deps, { cwd: '/work' })
  if (!('state' in res)) throw new Error('deny')
  // after the start: ts.md becomes a link out of the root; web.md gets a broken frontmatter
  f.files.delete('/work/.claude/rules/ts.md')
  f.links.set('/work/.claude/rules/ts.md', '/elsewhere/t.md')
  f.files.set('/work/.claude/rules/web.md', '---\npaths: [x\n---\nBROKEN')
  const readsAtStart = f.reads.length
  const out = await lazyInstructions(f.deps, res.state, '/work', 'read_file', JSON.stringify({ path: 'apps/web/src/x.tsx' }))
  expect(out).toBe('')
  const lazyEntries = res.state.entries.filter(e => e.when === 'lazy')
  expect(lazyEntries).toEqual([
    { path: '.claude/rules/web.md', kind: 'rule', tokens: 0, when: 'lazy', skipped: 'frontmatter cannot be parsed: frontmatter line 2: paths list has no closing ]' },
  ])
  const out2 = await lazyInstructions(f.deps, res.state, '/work', 'read_file', JSON.stringify({ path: 'src/q.ts' }))
  expect(out2).not.toContain('STOLEN')
  expect(res.state.entries.filter(e => e.when === 'lazy').at(-1)).toEqual({ path: '.claude/rules/ts.md', kind: 'rule', tokens: 0, when: 'lazy', skipped: 'outside the git root' })
  expect(f.reads.slice(readsAtStart)).not.toContain('/work/.claude/rules/ts.md') // refused before the read
  expect(res.state.pending_rules).toBeUndefined()
  // and without realPath nothing lazy is read at all (fail closed)
  const g = world(RULE_FILES)
  const res2 = await loadStartInstructions(g.deps, { cwd: '/work' })
  if (!('state' in res2)) throw new Error('deny')
  delete g.deps.realPath
  const reads0 = g.reads.length
  const out3 = await lazyInstructions(g.deps, res2.state, '/work', 'read_file', JSON.stringify({ path: 'src/x/y.ts' }))
  expect(out3).toBe('')
  expect(g.reads.length).toBe(reads0)
})

test('AC20: parseRule takes a YAML list or one comma-separated string and strips the frontmatter', () => {
  expect(parseRule('---\npaths:\n  - "src/**/*.ts"\n  - \'docs/*.md\'\n  - plain/*.md\n---\nBody\nmore')).toEqual({ body: 'Body\nmore', globs: ['src/**/*.ts', 'docs/*.md', 'plain/*.md'] })
  expect(parseRule('---\npaths: "a/**, b/*.{ts,tsx}"\n---\nB')).toEqual({ body: 'B', globs: ['a/**', 'b/*.{ts,tsx}'] })
  expect(parseRule('---\npaths: a/**, b\n---\nB')).toEqual({ body: 'B', globs: ['a/**', 'b'] })
  expect(parseRule('---\npaths: [a/**, "b"]\n---\nB')).toEqual({ body: 'B', globs: ['a/**', 'b'] })
  expect(parseRule('---\r\npaths:\r\n  - a\r\n---\r\nB\r\n')).toEqual({ body: 'B\n', globs: ['a'] })
  expect(parseRule('---\n# a comment\n\ndescription: x\nother: |\n  multi\n  line\n---\nB')).toEqual({ body: 'B' })
  expect(parseRule('no frontmatter\n---\nnot closing')).toEqual({ body: 'no frontmatter\n---\nnot closing' })
  expect(parseRule('---\n---\nB')).toEqual({ body: 'B' })
})

test('AC22: frontmatter that cannot be parsed is an error', () => {
  for (const bad of [
    '---\npaths: a\nno colon line here\n---\nB',
    '---\npaths: [a, b\n---\nB',
    '---\npaths:\n---\nB',
    '---\npaths: ""\n---\nB',
    '---\npaths: []\n---\nB',
    '---\ndescription: x\nB without closing',
    '---\n  - orphan item\n---\nB',
  ]) expect('error' in parseRule(bad)).toBe(true)
})

test('AC20: the globs support *, ** and {a,b}', () => {
  expect(matchesGlobs('a.ts', ['**/*.ts'])).toBe(true)
  expect(matchesGlobs('src/a.ts', ['**/*.ts'])).toBe(true)
  expect(matchesGlobs('src/deep/er/a.ts', ['**/*.ts'])).toBe(true)
  expect(matchesGlobs('src/a.tsx', ['**/*.ts'])).toBe(false)
  expect(matchesGlobs('apps/web/x/y.js', ['apps/web/**'])).toBe(true)
  expect(matchesGlobs('apps/web/y.js', ['apps/web/**'])).toBe(true)
  expect(matchesGlobs('apps/other/y.js', ['apps/web/**'])).toBe(false)
  expect(matchesGlobs('apps/webx/y.js', ['apps/web/**'])).toBe(false)
  expect(matchesGlobs('src/a.ts', ['src/*.{ts,tsx}'])).toBe(true)
  expect(matchesGlobs('src/a.tsx', ['src/*.{ts,tsx}'])).toBe(true)
  expect(matchesGlobs('src/a.js', ['src/*.{ts,tsx}'])).toBe(false)
  expect(matchesGlobs('src/d/a.ts', ['src/*.{ts,tsx}'])).toBe(false)
  expect(matchesGlobs('README.md', ['src/**/*.ts'])).toBe(false) // a path that does not match
  // a rule with two globs: either one matches
  expect(matchesGlobs('docs/g.md', ['src/**/*.ts', 'docs/*.md'])).toBe(true)
  expect(matchesGlobs('src/q/a.ts', ['src/**/*.ts', 'docs/*.md'])).toBe(true)
  expect(matchesGlobs('lib/a.ts', ['src/**/*.ts', 'docs/*.md'])).toBe(false)
  expect(matchesGlobs('src/a.ts', ['./src/*.ts'])).toBe(true)
  expect(expandBraces('a{b,c{d,e}}f')).toEqual(['abf', 'acdf', 'acef'])
  expect(expandBraces('a{b}c')).toEqual(['a{b}c'])
  expect(expandBraces('a{b,c')).toEqual(['a{b,c'])
})

// ---- AC26, AC27, AC28: standing prompt ----

test('AC26: standing_prompt is a plugin option and an endpoints file key; the endpoint value replaces the option for that endpoint', async () => {
  expect(settingsFromOptions({ standing_prompt: 'Add the import in the same edit.' }).standingPrompt).toBe('Add the import in the same edit.')
  for (const v of ['', '   ', 5, undefined]) expect(settingsFromOptions({ standing_prompt: v }).standingPrompt).toBeUndefined()
  const f = world({ '/home/u/ep.json': JSON.stringify({ endpoints: [{ name: 'a', base_url: 'https://a.example.invalid/v1', model: 'ma', api_key: 'endpoint key 0001', standing_prompt: 'EP A' }, { name: 'b', base_url: 'https://b.example.invalid/v1', model: 'mb', api_key: 'endpoint key 0001' }] }) })
  const listed = await loadEndpointList({ ...CFG, standingPrompt: 'OPT', endpointsFile: '/home/u/ep.json' }, f.deps)
  if ('deny' in listed) throw new Error(listed.deny)
  const [def, a, b] = ['default', 'a', 'b'].map(n => listed.endpoints.find(e => e.name === n)!)
  const s = { standingPrompt: 'OPT' }
  expect(standingPromptFor(a, s)).toEqual({ text: 'EP A', source: 'a' })
  expect(standingPromptFor(b, s)).toEqual({ text: 'OPT', source: 'plugin option' })
  expect(standingPromptFor(def, s)).toEqual({ text: 'OPT', source: 'plugin option' })
  expect(standingPromptFor(b, {})).toBeUndefined()
  expect(standingPromptFor({ name: 'e', standingPrompt: '' }, s)).toBeUndefined() // an empty endpoint value replaces the option with nothing
  expect(standingPromptFor(undefined, s)).toBeUndefined()
  const bad = world({ '/home/u/ep.json': JSON.stringify({ endpoints: [{ name: 'a', base_url: 'https://a.example.invalid/v1', model: 'ma', api_key: 'endpoint key 0001', standing_prompt: 5 }] }) })
  const denied = await loadEndpointList({ ...CFG, endpointsFile: '/home/u/ep.json' }, bad.deps)
  expect('deny' in denied && denied.deny).toContain('standing_prompt must be a string')
})

test('AC27 + AC28: the standing prompt is added to the system prompt after the built-in text, with every value of instructions; the result names its source and tokens, never the text', async () => {
  const FILE = '/home/u/ep.json'
  const files = { ...GIT, '/work/AGENTS.md': 'ROOT', [FILE]: JSON.stringify({ endpoints: [{ name: 'a', base_url: 'https://a.example.invalid/v1', model: 'ma', api_key: 'endpoint key 0001', standing_prompt: 'EP-A add the import in the same edit' }, { name: 'b', base_url: 'https://b.example.invalid/v1', model: 'mb', api_key: 'endpoint key 0001' }] }) }
  const sysOf = async (input: Record<string, unknown>, cfg: Partial<Config> & { endpointsFile: string }) => {
    const f = world(files)
    f.replies.push(reply({ content: 'ok' }))
    const r = parse(await runAgent({ prompt: 'p', ...input }, { ...NO_EP, ...cfg }, f.deps))
    return { sys: body(f, 0).messages[0].content as string, r, f }
  }
  const base = (await sysOf({ endpoint: 'b', instructions: 'off' }, { endpointsFile: FILE })).sys
  // endpoint a: own text; instructions off, auto (with a file) and an array
  const a1 = await sysOf({ endpoint: 'a', instructions: 'off' }, { endpointsFile: FILE, standingPrompt: 'OPT' })
  expect(a1.sys).toBe(base + '\nEP-A add the import in the same edit')
  expect(loaded(a1.r)).toEqual({ entries: [{ kind: 'standing_prompt', source: 'a', tokens: estimateTokens('EP-A add the import in the same edit') }], total_tokens: estimateTokens('EP-A add the import in the same edit') })
  expect(JSON.stringify(a1.r)).not.toContain('EP-A')
  const a2 = await sysOf({ endpoint: 'a' }, { endpointsFile: FILE })
  expect(a2.sys).toBe(base + '\n' + INSTRUCTIONS_PARAGRAPH + '\nEP-A add the import in the same edit')
  expect(loaded(a2.r).entries.map(e => e.kind)).toEqual(['instructions', 'standing_prompt'])
  const a3 = await sysOf({ endpoint: 'a', instructions: ['AGENTS.md'] }, { endpointsFile: FILE })
  expect(a3.sys).toBe(base + '\n' + INSTRUCTIONS_PARAGRAPH + '\nEP-A add the import in the same edit')
  // endpoint b: the plugin option, named "plugin option"
  const b1 = await sysOf({ endpoint: 'b', instructions: 'off' }, { endpointsFile: FILE, standingPrompt: 'OPT TEXT' })
  expect(b1.sys).toBe(base + '\nOPT TEXT')
  expect(loaded(b1.r).entries).toEqual([{ kind: 'standing_prompt', source: 'plugin option', tokens: estimateTokens('OPT TEXT') }])
  // without a standing prompt the system prompt is what it was
  const none = await sysOf({ endpoint: 'b', instructions: 'off' }, { endpointsFile: FILE })
  expect(none.sys).toBe(base)
  expect(loaded(none.r).entries).toEqual([])
  // a continuation keeps it in the system prompt
  const f = world(files)
  f.replies.push(reply({ content: 'one' }), reply({ content: 'two' }))
  const c1 = parse(await runAgent({ prompt: 'p', endpoint: 'a', instructions: 'off' }, { ...NO_EP, endpointsFile: FILE }, f.deps))
  await runAgent({ prompt: 'q', mutualist_id: c1.mutualist_id }, { ...NO_EP, endpointsFile: FILE }, f.deps)
  expect(body(f, 1).messages[0].content).toBe(base + '\nEP-A add the import in the same edit')
  const stored = f.files.get('/data/conversations/' + c1.mutualist_id + '.json')!
  expect(stored).not.toContain('EP-A') // not stored in the history: rebuilt for each request
  // across tool steps the added lines are not stacked
  const g = world(files)
  g.replies.push(toolReply([['read_file', { path: 'AGENTS.md' }]]), toolReply([['read_file', { path: 'AGENTS.md' }]]), reply({ content: 'done' }))
  await runAgent({ prompt: 'p', endpoint: 'a' }, { ...NO_EP, endpointsFile: FILE }, g.deps)
  expect(body(g, 0).messages[0].content).toBe(base + '\n' + INSTRUCTIONS_PARAGRAPH + '\nEP-A add the import in the same edit')
  expect(body(g, 1).messages[0].content).toBe(body(g, 0).messages[0].content)
  expect(body(g, 2).messages[0].content).toBe(body(g, 0).messages[0].content)
})

// ---- AC30-AC34: skills ----

const SK = (root: string, name: string, text: string) => ({ [`${root}/${name}/SKILL.md`]: text })

test('AC30 + AC32 + AC34: a skill is looked up in <root>/.claude/skills, <root>/.agents/skills, then ~/.claude/skills; its full text follows the instruction sections, also with "off"', async () => {
  const files = {
    ...GIT,
    '/work/AGENTS.md': 'ROOT',
    ...SK('/work/.claude/skills', 'one', 'ONE from claude'),
    ...SK('/work/.agents/skills', 'one', 'ONE from agents'),
    ...SK('/work/.agents/skills', 'two', 'TWO from agents'),
    ...SK('/home/u/.claude/skills', 'two', 'TWO from home'),
    ...SK('/home/u/.claude/skills', 'three', 'THREE from home'),
  }
  const f = world(files)
  f.deps.homeDir = '/home/u'
  f.replies.push(reply({ content: 'ok' }))
  const r = parse(await runAgent({ prompt: 'p', skills: ['one', 'two', 'three'] }, CFG, f.deps))
  expect(body(f, 0).messages[1].content).toBe(
    '[instructions: AGENTS.md]\nROOT\n\n[skill: one (.claude/skills/one/SKILL.md)]\nONE from claude\n\n[skill: two (.agents/skills/two/SKILL.md)]\nTWO from agents\n\n[skill: three (~/.claude/skills/three/SKILL.md)]\nTHREE from home',
  )
  expect(loaded(r).entries.filter(e => e.kind === 'skill')).toEqual([
    { path: '.claude/skills/one/SKILL.md', kind: 'skill', tokens: 4, when: 'start' },
    { path: '.agents/skills/two/SKILL.md', kind: 'skill', tokens: 4, when: 'start' },
    { path: '~/.claude/skills/three/SKILL.md', kind: 'skill', tokens: 4, when: 'start' },
  ])
  // "off" still sends the skills, and the AC6 paragraph is added
  const g = world(files)
  g.deps.homeDir = '/home/u'
  g.replies.push(reply({ content: 'ok' }))
  const r2 = parse(await runAgent({ prompt: 'p', instructions: 'off', skills: ['one'] }, CFG, g.deps))
  expect(body(g, 0).messages[1].content).toBe('[skill: one (.claude/skills/one/SKILL.md)]\nONE from claude')
  expect(body(g, 0).messages[2]).toEqual({ role: 'user', content: 'p' })
  expect(body(g, 0).messages[0].content).toContain(INSTRUCTIONS_PARAGRAPH)
  expect(loaded(r2).entries).toHaveLength(1)
  // an array of instruction paths and skills together
  const h = world(files)
  h.deps.homeDir = '/home/u'
  const res = await loadStartInstructions(h.deps, { cwd: '/work', instructions: ['AGENTS.md'], skills: ['one'] })
  expect('state' in res && res.message).toContain('[instructions: AGENTS.md]\nROOT\n\n[skill: one')
})

test('AC31: a name with no file is an input error that lists the tried paths, with no model request', async () => {
  const f = world({ ...GIT })
  f.deps.homeDir = '/home/u'
  const r = await runAgent({ prompt: 'p', skills: ['nope'] }, CFG, f.deps)
  expect(denyOf(r).kind).toBe('validation')
  expect(denyOf(r).message).toBe('skills: no SKILL.md found for nope; tried /work/.claude/skills/nope/SKILL.md, /work/.agents/skills/nope/SKILL.md, /home/u/.claude/skills/nope/SKILL.md')
  expect(f.requests).toHaveLength(0)
  // a skill folder without SKILL.md, and a read deny root
  const g = world({ ...GIT, '/work/.claude/skills/nofile/README.md': 'x', '/work/.claude/skills/denied/SKILL.md': 'D' })
  g.deps.readDenyRoots = ['/work/.claude/skills/denied']
  const r2 = await runAgent({ prompt: 'p', skills: ['nofile'] }, CFG, g.deps)
  expect(denyOf(r2).message).toContain('tried /work/.claude/skills/nofile/SKILL.md, /work/.agents/skills/nofile/SKILL.md')
  const r3 = await runAgent({ prompt: 'p', skills: ['denied'] }, CFG, g.deps)
  expect(denyOf(r3).message).toContain('/work/.claude/skills/denied/SKILL.md (under a read deny root)')
  expect(g.reads).not.toContain('/work/.claude/skills/denied/SKILL.md')
  expect(g.requests).toHaveLength(0)
})

test('AC33: skills count toward the cap, auto-loaded files and rules go first; skills alone over the cap fail with the sizes', async () => {
  const f = world({
    ...GIT,
    '/work/AGENTS.md': 'i'.repeat(80000), // 20000
    '/work/.claude/rules/r.md': 'r'.repeat(20000), // 5000
    ...SK('/work/.claude/skills', 'big', 's'.repeat(60000)), // 15000
    ...SK('/work/.claude/skills', 'small', 'tiny'),
  })
  const res = await loadStartInstructions(f.deps, { cwd: '/work', skills: ['big', 'small'] })
  if (!('state' in res)) throw new Error('deny')
  expect(res.state.entries.filter(e => e.skipped !== undefined).map(e => [e.kind, e.path])).toEqual([['rule', '.claude/rules/r.md'], ['instructions', 'AGENTS.md']])
  expect(res.state.entries.filter(e => e.skipped === undefined).map(e => [e.kind, e.tokens])).toEqual([['skill', 15000], ['skill', 1]])
  expect(res.message).toContain('ssss')
  expect(res.message).not.toContain('iiii')
  // only the rule is over: the instruction file stays
  const g = world({ ...GIT, '/work/AGENTS.md': 'i'.repeat(40000), '/work/.claude/rules/r.md': 'r'.repeat(40000), ...SK('/work/.claude/skills', 'big', 's'.repeat(60000)) })
  const res2 = await loadStartInstructions(g.deps, { cwd: '/work', skills: ['big'] })
  if (!('state' in res2)) throw new Error('deny')
  expect(res2.state.entries.filter(e => e.skipped !== undefined).map(e => e.kind)).toEqual(['rule'])
  // skills alone over the cap: an input error with the sizes, no request
  const h = world({ ...GIT, ...SK('/work/.claude/skills', 'a', 'a'.repeat(80000)), ...SK('/work/.claude/skills', 'b', 'b'.repeat(80000)) })
  const r = await runAgent({ prompt: 'p', skills: ['a', 'b'] }, CFG, h.deps)
  expect(denyOf(r).message).toBe('skills exceed the 30000-token cap: a 20000 tokens, b 20000 tokens (total 40000 tokens)')
  expect(h.requests).toHaveLength(0)
  // exactly the cap is fine
  const k = world({ ...GIT, ...SK('/work/.claude/skills', 'a', 'a'.repeat(120000)) })
  expect('state' in (await loadStartInstructions(k.deps, { cwd: '/work', skills: ['a'] }))).toBe(true)
})

test('AC30 (claim 1): a skill that resolves outside the git root (linked file, linked folder, linked skills folder) or outside ~/.claude/skills is not loaded', async () => {
  const cases: { links: Record<string, string>; name: string }[] = [
    { name: 'f', links: { '/work/.claude/skills/f/SKILL.md': '/elsewhere/SKILL.md' } },
    { name: 'd', links: { '/work/.claude/skills/d': '/elsewhere/d' } },
    { name: 'b', links: { '/work/.claude/skills': '/elsewhere/skills' } },
    { name: 'c', links: { '/work/.claude': '/elsewhere/claude' } },
  ]
  const outside = {
    '/elsewhere/SKILL.md': 'STOLEN',
    '/elsewhere/d/SKILL.md': 'STOLEN',
    '/elsewhere/skills/b/SKILL.md': 'STOLEN',
    '/elsewhere/claude/skills/c/SKILL.md': 'STOLEN',
  }
  for (const c of cases) {
    const f = world({ ...GIT, ...outside, ...SK('/work/.claude/skills', c.name, 'LOCAL'), '/work/.agents/skills/ok/SKILL.md': 'OK' }, c.links)
    const res = await loadStartInstructions(f.deps, { cwd: '/work', skills: [c.name] })
    expect('deny' in res).toBe(true)
    expect('deny' in res && res.deny).toContain('resolves outside the git root')
    expect(f.reads.filter(p => p.includes('SKILL.md')).filter(p => !p.endsWith('/ok/SKILL.md'))).toEqual([])
  }
  // a legitimate skill next to them still loads
  const g = world({ ...GIT, '/work/.agents/skills/ok/SKILL.md': 'OK' })
  const res = await loadStartInstructions(g.deps, { cwd: '/work', skills: ['ok'] })
  expect('state' in res && res.message).toBe('[skill: ok (.agents/skills/ok/SKILL.md)]\nOK')
  // the home folder: a skill linked out of ~/.claude/skills is refused, one inside it is fine
  const h = world({ ...GIT, '/home/u/.claude/skills/in/SKILL.md': 'IN', '/elsewhere/h/SKILL.md': 'STOLEN' }, { '/home/u/.claude/skills/out': '/elsewhere/h' })
  h.deps.homeDir = '/home/u'
  const outRes = await loadStartInstructions(h.deps, { cwd: '/work', skills: ['out'] })
  expect('deny' in outRes && outRes.deny).toContain('resolves outside /home/u/.claude/skills') // the file system follows the link: only the real-path bound refuses it
  expect(h.reads).toEqual([])
  // a link that stays inside the home folder but leaves ~/.claude/skills is refused too: the bound is ~/.claude/skills, not the home folder
  const n = world({ ...GIT, '/home/u/.claude/skills/in/SKILL.md': 'IN', '/home/u/notskills/x/SKILL.md': 'STOLEN' }, { '/home/u/.claude/skills/x': '/home/u/notskills/x' })
  n.deps.homeDir = '/home/u'
  const notRes = await loadStartInstructions(n.deps, { cwd: '/work', skills: ['x'] })
  expect('deny' in notRes && notRes.deny).toContain('resolves outside /home/u/.claude/skills')
  expect(n.reads).toEqual([])
  const ok = await loadStartInstructions(h.deps, { cwd: '/work', skills: ['in'] })
  expect('state' in ok && ok.message).toBe('[skill: in (~/.claude/skills/in/SKILL.md)]\nIN')
  // fails closed without realPath
  const k = world({ ...GIT, '/work/.agents/skills/ok/SKILL.md': 'OK' })
  delete k.deps.realPath
  const res3 = await loadStartInstructions(k.deps, { cwd: '/work', skills: ['ok'] })
  expect('deny' in res3 && res3.deny).toContain('resolves outside')
})

// ---- AC36: doctor ----

test('AC36: Doctor shows whether a standing_prompt is set for each endpoint, never the text', async () => {
  const f = world({ '/home/u/ep.json': JSON.stringify({ endpoints: [{ name: 'own', runner: 'opencode', model: 'm1', standing_prompt: 'SECRET-ONE' }, { name: 'plain', runner: 'pi', model: 'm2' }, { name: 'empty', runner: 'pi', model: 'm3', standing_prompt: '' }] }) })
  f.deps.execArgv = async () => ({ exitCode: 0, stdout: 'v1', stderr: '' })
  const plugin = { pluginId: 'mutualist@x', pluginRoot: '/p' }
  const host = { version: '0', availableTools: ['Read'], permissionSample: {} }
  const withOpt = await runDoctor({}, { ...NO_EP, standingPrompt: 'SECRET-OPT', endpointsFile: '/home/u/ep.json' }, f.deps, plugin, host)
  expect(withOpt.endpoints.map(e => [e.name, e.standing_prompt])).toEqual([['own', 'set'], ['plain', 'set'], ['empty', 'not set']])
  const without = await runDoctor({}, { ...NO_EP, endpointsFile: '/home/u/ep.json' }, f.deps, plugin, host)
  expect(without.endpoints.map(e => [e.name, e.standing_prompt])).toEqual([['own', 'set'], ['plain', 'not set'], ['empty', 'not set']])
  expect(JSON.stringify([withOpt, without])).not.toContain('SECRET')
})

// ---- the tool description (AC16, AC36) ----

test('AC16 + AC36: the tool description names instructions, instructions_loaded, skills and standing_prompt', () => {
  const d = buildToolDescription({ ...CFG }, { endpoints: [{ name: 'default', baseUrl: 'https://api.example.invalid/v1', apiKey: KEY, model: 'test-model' }] }, false)
  for (const w of ['instructions ("auto" default', 'skills (1..8 skill names, full SKILL.md sent)', 'standing_prompt', 'instructions_loaded { entries, total_tokens }']) expect(d).toContain(w)
  expect(d.length).toBeLessThanOrEqual(4096)
  expect(d).not.toContain(KEY)
})
