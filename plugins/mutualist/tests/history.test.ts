import { expect, test } from 'claude-code/testing'
import {
  applyStep1ContextReduction,
  historyPath,
  loadHistory,
  loadTranscript,
  normalizeFilesRead,
  partitionForHandoff,
  pruneExpiredData,
  redactHistoryMessages,
  redactHistoryMetadata,
  redactTranscriptMetadata,
  saveHistory,
  saveTranscript,
  serializeFilesRead,
  spilledOutputPath,
  stripCompletedReasoning,
  transcriptPath,
  trimToFit,
  truncateToolOutput,
} from '../core/history'
import type { ChatRequest, Deps, History, Message, Transcript } from '../core/contract'
import { fakeDeps } from './fake-deps'
import { countPinnedConversations } from '../core/history'
import type { FsDirEntry } from '../core/contract'

const H: History = { endpoint: 'default', model: 'test-model', cwd: '/work', messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'hi' }] }

// fake deps whose reads and writes are recorded
function spy() {
  const fake = fakeDeps()
  const reads: string[] = []
  const writes: string[] = []
  const deps: Deps = {
    ...fake.deps,
    readFile: async p => { reads.push(p); return fake.deps.readFile(p) },
    writeFile: async (p, t) => { writes.push(p); return fake.deps.writeFile(p, t) },
  }
  return { fake, deps, reads, writes }
}

test('historyPath is <dataDir>/conversations/<id>.json', () => {
  expect(historyPath('/data', 'abc')).toBe('/data/conversations/abc.json')
})

test('AC7: save then load round-trips one file per id', async () => {
  const { fake, deps } = spy()
  await saveHistory(deps, 'a1', H, [])
  await saveHistory(deps, 'b2', { ...H, model: 'other-model' }, [])
  expect([...fake.files.keys()].sort()).toEqual(['/data/conversations/a1.json', '/data/conversations/b2.json'])
  expect(await loadHistory(deps, 'a1')).toEqual({ history: H })
  expect(await loadHistory(deps, 'b2')).toEqual({ history: { ...H, model: 'other-model' } })
})

test('N11 (A1-3): allow_questions must be a boolean when present', async () => {
  const f = fakeDeps()
  f.files.set('/data/conversations/aq1.json', JSON.stringify({ ...H, allow_questions: false }))
  f.files.set('/data/conversations/aq2.json', JSON.stringify({ ...H, allow_questions: 'no' }))
  const ok = await loadHistory(f.deps, 'aq1')
  expect('history' in ok && ok.history.allow_questions).toBe(false)
  expect('deny' in (await loadHistory(f.deps, 'aq2'))).toBe(true)
})

test('AC7: pending_tool_call_id survives a round-trip', async () => {
  const { deps } = spy()
  const h: History = { ...H, pending_tool_call_id: 'call1' }
  await saveHistory(deps, 'p', h, [])
  expect(await loadHistory(deps, 'p')).toEqual({ history: h })
})

test('AC7: ids at the pattern bounds load (1 and 64 characters, all allowed characters)', async () => {
  const { fake, deps, reads } = spy()
  for (const id of ['a', 'x'.repeat(64), 'Az09_-']) {
    fake.files.set(historyPath('/data', id), JSON.stringify(H))
    expect(await loadHistory(deps, id)).toEqual({ history: H })
  }
  expect(reads.length).toBe(3)
})

test('AC7: an id failing the pattern is denied with no fs call', async () => {
  const bad = ['', 'x'.repeat(65), '../x', 'a/b', 'a.b', 'a b', 'abc\n', '..', 'a\\b', 'é']
  for (const id of bad) {
    const { deps, reads, writes } = spy()
    const r = await loadHistory(deps, id)
    expect(r).toEqual({ deny: 'invalid mutualist_id' })
    expect(reads.length).toBe(0)
    expect(writes.length).toBe(0)
  }
})

test('AC7: an unknown id is denied naming it', async () => {
  const { deps, reads } = spy()
  expect(await loadHistory(deps, 'nope')).toEqual({ deny: 'unknown mutualist_id nope' })
  expect(reads).toEqual(['/data/conversations/nope.json'])
})

test('AC7: an unparsable history file is denied, not reported as unknown', async () => {
  const { fake, deps } = spy()
  fake.files.set(historyPath('/data', 'bad'), '{not json')
  const r = await loadHistory(deps, 'bad') as { deny: string }
  expect(typeof r.deny).toBe('string')
  expect(r.deny).not.toContain('unknown')
  expect(r.deny).toContain('bad')
})

test('AC7: a wrong-shaped history file is denied (one case per check)', async () => {
  const shapes: unknown[] = [
    null,
    [],
    {},
    'text',
    { ...H, model: 1 },
    { ...H, endpoint: undefined },
    { ...H, endpoint: '' },
    { ...H, cwd: null },
    { ...H, messages: 'x' },
    { ...H, messages: [null] },
    { ...H, messages: [{ content: 'no role' }] },
    { ...H, messages: [{ role: 'robot', content: 'x' }] },
    { ...H, pending_tool_call_id: 5 },
    { ...H, runner: 'invalid' },
    { ...H, runner_session_id: 123 },
    { ...H, write_root: 123 },
    { ...H, mode: 'invalid' },
    { ...H, files_read: 'not-array' },
    { ...H, files_read: [123] },
    { ...H, files_created: 'not-array' },
  ]
  for (const s of shapes) {
    const { fake, deps } = spy()
    fake.files.set(historyPath('/data', 'w'), JSON.stringify(s))
    const r = await loadHistory(deps, 'w') as { deny?: string; history?: History }
    expect(r.history).toBeUndefined()
    expect(typeof r.deny).toBe('string')
  }
})

test('saveHistory throws on a bad id and writes nothing', async () => {
  for (const id of ['', '../x', 'a/b', 'x'.repeat(65)]) {
    const { deps, writes } = spy()
    let threw = false
    try { await saveHistory(deps, id, H, []) } catch { threw = true }
    expect(threw).toBe(true)
    expect(writes.length).toBe(0)
  }
})

test('AC9: saveHistory removes every occurrence of the api_key and the file still parses', async () => {
  const { fake, deps } = spy()
  const key = 'test-key-123'
  const h: History = {
    endpoint: 'default',
    model: 'm-' + key,
    cwd: '/w/' + key,
    messages: [
      { role: 'system', content: key },
      { role: 'user', content: 'a ' + key + ' b ' + key },
      { role: 'tool', tool_call_id: 'c1', content: 'x' + key + key },
    ],
  }
  await saveHistory(deps, 'r', h, [key])
  const text = fake.files.get('/data/conversations/r.json')!
  expect(text).not.toContain(key)
  const parsed = JSON.parse(text) as History
  expect(parsed.messages.length).toBe(3)
  expect(parsed.messages[1]!.content).toMatch(/^a .+ b .+$/)
  // the history object handed in is not changed
  expect(h.messages[0]!.content).toBe(key)
})

test('AC9: a secret holding a quote and a backslash is removed from its JSON-escaped form', async () => {
  const { fake, deps } = spy()
  const key = 'test"key\\123'
  await saveHistory(deps, 'q', { ...H, messages: [{ role: 'user', content: 'k=' + key }] }, [key])
  const text = fake.files.get('/data/conversations/q.json')!
  expect(text).not.toContain(JSON.stringify(key).slice(1, -1))
  expect(JSON.parse(text).messages[0].content).not.toContain(key)
})

test('saveHistory with an empty secret writes JSON.stringify(history) byte for byte', async () => {
  const { fake, deps } = spy()
  await saveHistory(deps, 'e', H, [])
  expect(fake.files.get('/data/conversations/e.json')).toBe(JSON.stringify(H))
})

test('AC11: truncateToolOutput keeps text up to the default 30000 characters untouched', () => {
  expect(truncateToolOutput('')).toBe('')
  const t = 'a'.repeat(30000)
  expect(truncateToolOutput(t)).toBe(t)
})

test('AC11: truncateToolOutput cuts 30001 characters to first 15000 + marker + last 15000', () => {
  const t = 'H'.repeat(15000) + 'MIDDLE' + 'T'.repeat(15000)
  const out = truncateToolOutput(t)
  expect(out.startsWith('H'.repeat(15000))).toBe(true)
  expect(out.endsWith('T'.repeat(15000))).toBe(true)
  expect(out).not.toContain('MIDDLE')
  const marker = out.slice(15000, out.length - 15000)
  expect(marker).toContain(String(t.length))
  expect(marker).toContain('15000')
  expect(marker).toContain('truncated')
})

test('AC11: truncateToolOutput honours a custom max at its bound (head + tail)', () => {
  expect(truncateToolOutput('abcde', 5)).toBe('abcde')
  const out = truncateToolOutput('abXYZcde', 5)
  expect(out.startsWith('ab')).toBe(true)
  expect(out.endsWith('cde')).toBe(true)
  expect(out).not.toContain('XYZ')
  expect(out).toContain('8')
  expect(out).toContain('2')
  expect(out).toContain('3')
})

// body helpers for trimToFit
const bytes = (r: ChatRequest) => new TextEncoder().encode(JSON.stringify(r)).length
function req(...tools: string[]): ChatRequest {
  const messages: Message[] = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'go' }]
  tools.forEach((c, i) => {
    messages.push({ role: 'assistant', content: null, tool_calls: [{ id: 'c' + i, type: 'function', function: { name: 'read_file', arguments: '{}' } }] })
    messages.push({ role: 'tool', tool_call_id: 'c' + i, content: c })
  })
  return { model: 'test-model', messages, tools: [{ type: 'function', function: { name: 'shell', description: 'd', parameters: {} } }] }
}
const toolContents = (r: ChatRequest) => r.messages.filter(m => m.role === 'tool').map(m => m.content)

test('AC11: trimToFit leaves a body at exactly the limit untouched and returns a copy', () => {
  const r = req('x'.repeat(500))
  const before = JSON.stringify(r)
  const out = trimToFit(r, bytes(r))!
  expect(out).toEqual(r)
  expect(out === r).toBe(false)
  expect(JSON.stringify(r)).toBe(before)
})

test('AC11: trimToFit trims at one byte below the limit', () => {
  const r = req('x'.repeat(500))
  const out = trimToFit(r, bytes(r) - 1)!
  expect(out).not.toBeNull()
  expect(toolContents(out)[0]).not.toBe('x'.repeat(500))
  expect(bytes(out)).toBeLessThanOrEqual(bytes(r) - 1)
})

test('AC11: trimToFit counts UTF-8 bytes, not characters', () => {
  const r = req('€'.repeat(300)) // 900 bytes, 300 characters
  const chars = JSON.stringify(r).length
  const out = trimToFit(r, chars + 10)!
  expect(toolContents(out)[0]).not.toBe('€'.repeat(300))
  expect(bytes(out)).toBeLessThanOrEqual(chars + 10)
})

test('AC11: trimToFit replaces the oldest tool contents first, only as many as needed', () => {
  const big = 'y'.repeat(1000)
  const r = req('A' + big, 'B' + big, 'C' + big)
  const full = bytes(r)
  const one = trimToFit(r, full - 500)!
  expect(toolContents(one)[0]).not.toContain('A')
  expect(toolContents(one).slice(1)).toEqual(['B' + big, 'C' + big])
  const two = trimToFit(r, full - 1500)!
  expect(toolContents(two)[0]).not.toContain('A')
  expect(toolContents(two)[1]).not.toContain('B')
  expect(toolContents(two)[2]).toBe('C' + big)
  // the replacement is one short marker, the same for each trimmed message
  expect(toolContents(two)[0]).toBe(toolContents(two)[1])
  expect(toolContents(two)[0]!.length).toBeLessThan(200)
  expect(toolContents(two)[0]!.length).toBeGreaterThan(0)
})

test('AC11: trimToFit never touches system, user or assistant messages, the model or the tools', () => {
  const r = req('z'.repeat(2000), 'w'.repeat(2000))
  const out = trimToFit(r, bytes(r) - 3000)!
  expect(out.model).toBe(r.model)
  expect(out.tools).toEqual(r.tools)
  expect(out.messages.length).toBe(r.messages.length)
  out.messages.forEach((m, i) => {
    if (m.role !== 'tool') expect(m).toEqual(r.messages[i])
    else expect((m as { tool_call_id: string }).tool_call_id).toBe((r.messages[i] as { tool_call_id: string }).tool_call_id)
  })
})

test('AC11: trimToFit does not mutate its input', () => {
  const r = req('q'.repeat(3000), 'r'.repeat(3000))
  const before = JSON.stringify(r)
  trimToFit(r, 500)
  trimToFit(r, bytes(r) - 100)
  expect(JSON.stringify(r)).toBe(before)
})

test('AC11: trimToFit returns null when there is no tool message and the body is too big', () => {
  const r = req()
  expect(trimToFit(r, bytes(r) - 1)).toBeNull()
})

test('AC11: trimToFit returns null when every tool message is trimmed and it still does not fit', () => {
  const r = req('a'.repeat(100), 'b'.repeat(100))
  r.messages[1] = { role: 'user', content: 'u'.repeat(5000) }
  expect(trimToFit(r, 1000)).toBeNull()
})

test('AC11: trimToFit uses MAX_BODY_BYTES (1000000) by default', () => {
  const small = req('s'.repeat(10))
  expect(trimToFit(small)).toEqual(small)
  const r = req('k'.repeat(600_000), 'l'.repeat(600_000))
  const out = trimToFit(r)!
  expect(toolContents(out)[0]).not.toContain('k')
  expect(toolContents(out)[1]).toBe('l'.repeat(600_000))
  expect(bytes(out)).toBeLessThanOrEqual(1_000_000)
})

test('AC19: saveHistory removes the keys of every endpoint', async () => {
  const f = fakeDeps()
  await saveHistory(f.deps, 'k2', { ...H, messages: [{ role: 'user', content: 'a=test-key-a b=test-key-b' }] }, ['test-key-a', '', 'test-key-b'])
  const text = f.files.get('/data/conversations/k2.json')!
  expect(text).not.toContain('test-key-a')
  expect(text).not.toContain('test-key-b')
})

test('AC19: saveHistory replaces the longest secret first, whatever the secret order', async () => {
  for (const secrets of [['sk', 'sk-or-v1-abc'], ['sk-or-v1-abc', 'sk']]) {
    const { fake, deps } = spy()
    await saveHistory(deps, 'o', { ...H, messages: [{ role: 'user', content: 'token=sk-or-v1-abc and sk' }] }, secrets)
    expect(JSON.parse(fake.files.get('/data/conversations/o.json')!).messages[0].content).toBe('token=[redacted] and [redacted]')
  }
})

test('AC3: runner and runner_session_id survive round-trip in history', async () => {
  const { deps } = spy()
  const h: History = { ...H, runner: 'opencode', runner_session_id: 'ses_123' }
  await saveHistory(deps, 'oc1', h, [])
  expect(await loadHistory(deps, 'oc1')).toEqual({ history: h })
})

test('AC2 / AC5 / AC6: write_root, mode, files_read, and files_created survive round-trip in history', async () => {
  const { deps } = spy()
  const h: History = {
    ...H,
    write_root: '/work/sub',
    mode: 'read_only',
    files_read: ['/work/sub/a.ts'],
    files_created: ['/work/sub/b.ts'],
  }
  await saveHistory(deps, 'm1', h, [])
  expect(await loadHistory(deps, 'm1')).toEqual({ history: h })
})

test('AC6: trimToFit handles thousands of messages in O(n) linear time and matches exact UTF-8 byte limit', () => {
  const msgs = Array.from({ length: 1500 }, (_, i) => 'entry-' + i + '-€-' + 'x'.repeat(800))
  const r = req(...msgs)
  const limit = 450_000
  const start = Date.now()
  const out = trimToFit(r, limit)!
  const elapsed = Date.now() - start
  expect(out).not.toBeNull()
  expect(bytes(out)).toBeLessThanOrEqual(limit)
  expect(elapsed).toBeLessThan(1000)
})

test('AC1: trimToFit strips reasoning_content from older assistant messages before trimming tool outputs', () => {
  const bigReasoning = 'R'.repeat(600)
  const toolContent = 'T'.repeat(200)
  const r: ChatRequest = {
    model: 'm',
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'go' },
      { role: 'assistant', content: null, reasoning_content: bigReasoning, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: toolContent },
    ],
    tools: [],
  }
  const out = trimToFit(r, bytes(r) - 200)!
  expect(out).not.toBeNull()
  expect((out.messages[2] as { reasoning_content?: string }).reasoning_content).toBeUndefined()
  expect((out.messages[3] as { content: string }).content).toBe(toolContent)
})

test('AC1: stripCompletedReasoning removes reasoning_content from completed turns while preserving active chain when requested', () => {
  const msgs: Message[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'turn 1' },
    { role: 'assistant', content: null, reasoning_content: 'old step', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    { role: 'assistant', content: 'done 1', reasoning_content: 'old final' },
    { role: 'user', content: 'turn 2' },
    { role: 'assistant', content: null, reasoning_content: 'active step', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c2', content: 'ok2' },
  ]
  const active = stripCompletedReasoning(msgs, true)
  expect((active[2] as { reasoning_content?: string }).reasoning_content).toBeUndefined()
  expect((active[4] as { reasoning_content?: string }).reasoning_content).toBeUndefined()
  expect((active[6] as { reasoning_content?: string }).reasoning_content).toBe('active step')

  const completed = stripCompletedReasoning(msgs, false)
  expect((completed[6] as { reasoning_content?: string }).reasoning_content).toBeUndefined()
})

test('AC3: truncateToolOutput includes spill path and line count when provided and transcriptPath/saveTranscript stay separate', async () => {
  const { fake, deps } = spy()
  const spill = spilledOutputPath('/data', 'id1', 1)
  expect(spill).toBe('/data/outputs/id1/1.txt')
  expect(transcriptPath('/data', 'id1')).toBe('/data/conversations/id1.transcript.json')
  const longText = Array.from({ length: 400 }, (_, i) => `line-${i}-${'x'.repeat(80)}`).join('\n')
  const cut = truncateToolOutput(longText, 30000, { path: spill, lines: 400 })
  expect(cut).toContain(spill)
  expect(cut).toContain('400 lines')
  expect(cut).toContain('Read')
  expect(cut.length).toBeLessThan(31000)

  const tx = { id: 'id1', endpoint: 'default', model: 'm', cwd: '/work', messages: H.messages }
  await saveTranscript(deps, 'id1', tx, [])
  expect(fake.files.has('/data/conversations/id1.transcript.json')).toBe(true)
  expect(await loadTranscript(deps, 'id1', [])).toEqual(tx.messages)
})

test('AC3: applyStep1ContextReduction spills large tool outputs and partitionForHandoff keeps assistant+tool pairs intact', async () => {
  const { fake, deps } = spy()
  const bigOut = 'line1\nline2\n' + 'Z'.repeat(2000)
  const msgs: Message[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: null, reasoning_content: 'r1', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'shell', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: bigOut },
    { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'u2' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c2', content: 'recent' },
  ]
  const h: History = { endpoint: 'default', model: 'm', cwd: '/work', messages: msgs }
  const reduced = await applyStep1ContextReduction(deps, 'id1', h, [])
  expect(reduced.removedBytes).toBeGreaterThan(1500)
  expect((h.messages[2] as { reasoning_content?: string }).reasoning_content).toBeUndefined()
  expect((h.messages[3] as { content: string }).content).toContain('/data/outputs/id1/1.txt')
  expect(fake.files.get('/data/outputs/id1/1.txt')).toBe(bigOut)

  const part = partitionForHandoff(h.messages)
  expect(part.oldMessages.length).toBeGreaterThan(0)
  expect(part.recentMessages[0]?.role).not.toBe('tool')
})

test('AC5 (D21): pruneExpiredData deletes expired conversation and output files older than retention_days', async () => {
  const f = fakeDeps()
  const now = 100 * 86_400_000
  const mtimes = new Map<string, number>([
    ['/data/conversations/old1.json', now - 31 * 86_400_000],
    ['/data/conversations/old1.transcript.json', now - 31 * 86_400_000],
    ['/data/conversations/fresh.json', now - 5 * 86_400_000],
    ['/data/outputs/old1/1.txt', now - 35 * 86_400_000],
    ['/data/outputs/fresh/1.txt', now - 2 * 86_400_000],
  ])
  for (const p of mtimes.keys()) f.files.set(p, 'data')
  const removed: string[] = []
  f.deps.listDir = async dir => {
    if (dir === '/data/conversations') {
      return [...f.files.keys()]
        .filter(p => p.startsWith('/data/conversations/'))
        .map(p => ({ name: p.split('/').pop()!, kind: 'file' as const, size: 4, mtimeMs: mtimes.get(p) ?? 0, isLink: false }))
    }
    if (dir === '/data/outputs') {
      const dirs = new Set([...f.files.keys()].filter(p => p.startsWith('/data/outputs/')).map(p => p.split('/')[3]!))
      return [...dirs].map(name => ({ name, kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false }))
    }
    if (dir.startsWith('/data/outputs/')) {
      const prefix = dir + '/'
      return [...f.files.keys()]
        .filter(p => p.startsWith(prefix))
        .map(p => ({ name: p.split('/').pop()!, kind: 'file' as const, size: 4, mtimeMs: mtimes.get(p) ?? 0, isLink: false }))
    }
    return []
  }
  f.deps.removeFile = async p => {
    removed.push(p)
    f.files.delete(p)
  }
  await pruneExpiredData(f.deps, 30, now)
  expect(f.files.has('/data/conversations/old1.json')).toBe(false)
  expect(f.files.has('/data/conversations/old1.transcript.json')).toBe(false)
  expect(f.files.has('/data/outputs/old1/1.txt')).toBe(false)
  expect(removed).toContain('/data/outputs/old1')
  expect(f.files.has('/data/conversations/fresh.json')).toBe(true)
  expect(f.files.has('/data/outputs/fresh/1.txt')).toBe(true)
})

test('AC5 / AC19: saveHistory/saveTranscript({ alreadyRedacted: true }) and redactHistoryMessages scrub all metadata fields', async () => {
  const f = fakeDeps()
  const K = 'secret-meta-999'
  const metaHist: History = {
    endpoint: 'ep-' + K,
    model: 'model-' + K,
    cwd: '/dir/' + K,
    write_root: '/wr/' + K,
    files_read: ['/a/' + K],
    files_created: ['/b/' + K],
    pending_tool_call_id: 'call-' + K,
    handoff_summary: '# Handoff ' + K,
    runner_session_id: 'ses-' + K,
    tool_output_refs: { ['tc-' + K]: { path: '/out/' + K + '/1.txt', lines: 3 } },
    messages: [{ role: 'user', content: 'clean' }],
  }
  await saveHistory(f.deps, 'm1', metaHist, [K], { alreadyRedacted: true })
  const savedHistText = f.files.get('/data/conversations/m1.json')!
  expect(savedHistText).not.toContain(K)
  expect(metaHist.model).toBe('model-' + K) // caller object not mutated by saveHistory

  const tx: Transcript = {
    id: 'm1',
    endpoint: 'ep-' + K,
    model: 'model-' + K,
    cwd: '/dir/' + K,
    messages: [{ role: 'user', content: 'clean' }],
  }
  await saveTranscript(f.deps, 'm1', tx, [K], { alreadyRedacted: true })
  expect(f.files.get('/data/conversations/m1.transcript.json')!).not.toContain(K)

  const rotated: History = {
    ...metaHist,
    messages: [{ role: 'assistant', content: 'msg-' + K }],
  }
  redactHistoryMessages(rotated, [K])
  expect(JSON.stringify(rotated)).not.toContain(K)
  expect(JSON.stringify(redactHistoryMetadata(metaHist, [K]))).not.toContain(K)
  expect(JSON.stringify(redactTranscriptMetadata(tx, [K]))).not.toContain(K)
})

test('AC7 + AC8 (P2-5 / D6): FileReadEntry + legacy files_read migration, reasoning persistence, and Step 1 never stubs current-turn tool outputs', async () => {
  const { fake, deps } = spy()
  const h: History = {
    endpoint: 'default',
    model: 'm',
    cwd: '/work',
    reasoning: 'low',
    last_incomplete_reason: 'length',
    files_read: ['/legacy.txt', { path: '/new.txt', full: false, mtimeMs: 1234 }],
    messages: [{ role: 'user', content: 'hi' }],
  }
  await saveHistory(deps, 'compat1', h, [])
  const loaded = await loadHistory(deps, 'compat1')
  expect(loaded).toEqual({ history: h })
  const normalized = normalizeFilesRead(h.files_read)
  expect(normalized.get('/legacy.txt')).toEqual({ full: true })
  expect(normalized.get('/new.txt')).toEqual({ full: false, mtimeMs: 1234 })
  expect(serializeFilesRead(normalized)).toEqual([
    { path: '/legacy.txt', full: true },
    { path: '/new.txt', full: false, mtimeMs: 1234 },
  ])

  // Step 1 NEVER stubs tool outputs in the current turn (only before lastUserIdx)
  const bigCurrent = 'C'.repeat(2000)
  const hCur: History = {
    endpoint: 'default',
    model: 'm',
    cwd: '/work',
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'current turn' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: bigCurrent },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'Read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c2', content: bigCurrent },
    ],
  }
  const resCur = await applyStep1ContextReduction(deps, 'cur1', hCur, [])
  expect(resCur.removedBytes).toBe(0)
  expect(resCur.modified).toBe(false)
  expect((hCur.messages[3] as { content: string }).content).toBe(bigCurrent)
  expect((hCur.messages[5] as { content: string }).content).toBe(bigCurrent)
  expect(fake.files.has('/data/outputs/cur1/1.txt')).toBe(false)
})

test('AC6 (F11 / R5-3): partitionForHandoff ALWAYS preserves initial user task prompt verbatim in single-turn and multi-turn chains', () => {
  // Single-turn long tool chain
  const singleTurn: Message[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'INITIAL TASK PROMPT: fix bugs A and B' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'file A' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'Read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c2', content: 'file B' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c3', type: 'function', function: { name: 'Edit', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c3', content: 'edited' },
  ]
  const p1 = partitionForHandoff(singleTurn)
  expect(p1.systemMessage).toEqual({ role: 'system', content: 'sys' })
  expect(p1.initialTaskMessage).toEqual({ role: 'user', content: 'INITIAL TASK PROMPT: fix bugs A and B' })
  expect(p1.oldMessages).toHaveLength(4) // c1 assistant+tool, c2 assistant+tool (NEVER includes initialTaskMessage!)
  expect(p1.oldMessages.some(m => m.content?.includes('INITIAL TASK PROMPT'))).toBe(false)
  expect(p1.recentMessages).toHaveLength(2) // c3 assistant+tool
  expect(p1.recentMessages[0]?.role).toBe('assistant')

  // Second compaction after an earlier handoff summary still preserves initialTaskMessage
  const secondRound: Message[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'INITIAL TASK PROMPT: fix bugs A and B' },
    { role: 'user', content: '[Conversation handoff summary]\nprior summary' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c4', type: 'function', function: { name: 'Read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c4', content: 'file C' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c5', type: 'function', function: { name: 'Bash', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c5', content: 'ok' },
  ]
  const p2 = partitionForHandoff(secondRound)
  expect(p2.initialTaskMessage).toEqual({ role: 'user', content: 'INITIAL TASK PROMPT: fix bugs A and B' })
  expect(p2.oldMessages.map(m => m.role)).toEqual(['user', 'assistant', 'tool'])
  expect(p2.recentMessages).toHaveLength(2)
})

test('truncateToolOutput names the reader of the spill note: read_file when asked, Read by default and with readTool Read, no tool without a spill', () => {
  const text = 'x'.repeat(100)
  const base = '\n[output truncated: 100 characters, first 20 and last 20 kept'
  const spill = { path: '/data/outputs/id1/1.txt', lines: 7 }
  const note = (reader: string) => base + '; full output saved to /data/outputs/id1/1.txt (7 lines); use ' + reader + ' with offset/limit to inspect]\n'
  expect(truncateToolOutput(text, 40, { ...spill, readTool: 'read_file' })).toBe('x'.repeat(20) + note('read_file') + 'x'.repeat(20))
  expect(truncateToolOutput(text, 40, { ...spill, readTool: 'Read' })).toBe('x'.repeat(20) + note('Read') + 'x'.repeat(20))
  expect(truncateToolOutput(text, 40, spill)).toBe('x'.repeat(20) + note('Read') + 'x'.repeat(20))
  const bare = truncateToolOutput(text, 40)
  expect(bare).toBe('x'.repeat(20) + base + ']\n' + 'x'.repeat(20))
  expect(bare).not.toContain('Read')
  expect(bare).not.toContain('read_file')
})

test('applyStep1ContextReduction names read_file in its marker without a host tool runner, and Read with execHostTool or callHostTool', async () => {
  const bigOut = 'line1\nline2\n' + 'Z'.repeat(2000)
  const mkHistory = (): History => ({
    endpoint: 'default',
    model: 'm',
    cwd: '/work',
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'shell', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: bigOut },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'u2' },
    ],
  })
  const marker = (h: History) => (h.messages[3] as { content: string }).content
  const portable = spy()
  const hPortable = mkHistory()
  await applyStep1ContextReduction(portable.deps, 'id1', hPortable, [])
  expect(marker(hPortable)).toBe('[output saved to /data/outputs/id1/1.txt (3 lines); use read_file with offset/limit if needed]')

  const viaExec = spy()
  viaExec.deps.execHostTool = async () => ({ text: 'ok', ok: true })
  const hExec = mkHistory()
  await applyStep1ContextReduction(viaExec.deps, 'id1', hExec, [])
  expect(marker(hExec)).toBe('[output saved to /data/outputs/id1/1.txt (3 lines); use Read with offset/limit if needed]')

  const viaCall = spy()
  viaCall.deps.callHostTool = async () => 'ok'
  const hCall = mkHistory()
  await applyStep1ContextReduction(viaCall.deps, 'id1', hCall, [])
  expect(marker(hCall)).toBe('[output saved to /data/outputs/id1/1.txt (3 lines); use Read with offset/limit if needed]')

  // a marker already in place keeps its prefix and is not rewritten, whatever the mode
  const again = await applyStep1ContextReduction(portable.deps, 'id1', hPortable, [])
  expect(again.modified).toBe(false)
  expect(marker(hPortable)).toBe('[output saved to /data/outputs/id1/1.txt (3 lines); use read_file with offset/limit if needed]')
})

function attachLocalListDir(f: ReturnType<typeof fakeDeps>) {
  f.deps.fileExists = async p => {
    if (f.files.has(p)) return true
    const prefix = p === '/' ? '/' : p + '/'
    for (const k of f.files.keys()) {
      if (k.startsWith(prefix)) return true
    }
    return false
  }
  f.deps.listDir = async p => {
    const prefix = p === '/' ? '/' : p + '/'
    const out: FsDirEntry[] = []
    for (const [k, text] of f.files.entries()) {
      if (!k.startsWith(prefix)) continue
      const name = k.slice(prefix.length)
      if (!name || name.includes('/')) continue
      out.push({ name, kind: 'file', size: text.length, mtimeMs: 0, isLink: false })
    }
    if (out.length === 0) throw new Error('ENOENT ' + p)
    return out
  }
}

test('MUT-04 (AC6): countPinnedConversations counts pinned conversation files, skips transcripts/bad JSON/unreadable, and handles missing/failing deps', async () => {
  const f = fakeDeps()
  attachLocalListDir(f)
  f.files.set('/data/conversations/a.json', JSON.stringify({ endpoint: 'fast' }))
  f.files.set('/data/conversations/b.json', JSON.stringify({ endpoint: 'fast', extra: 'older-schema' }))
  f.files.set('/data/conversations/c.json', JSON.stringify({ endpoint: 'slow' }))
  f.files.set('/data/conversations/a.transcript.json', JSON.stringify({ endpoint: 'fast' }))
  f.files.set('/data/conversations/d.json', '{ not json')
  f.files.set('/data/conversations/e.json', 'null')
  f.files.set('/data/conversations/notes.txt', JSON.stringify({ endpoint: 'fast' }))

  expect(await countPinnedConversations(f.deps, 'fast')).toBe(2)
  expect(await countPinnedConversations(f.deps, 'slow')).toBe(1)
  expect(await countPinnedConversations(f.deps, 'zzz')).toBe(0)

  // Missing folder -> 0
  const fMissing = fakeDeps()
  attachLocalListDir(fMissing)
  expect(await countPinnedConversations(fMissing.deps, 'fast')).toBe(0)

  // Empty dataDir -> undefined
  expect(await countPinnedConversations({ ...f.deps, dataDir: '' }, 'fast')).toBeUndefined()

  // Missing listDir -> undefined
  const fNoList = fakeDeps()
  attachLocalListDir(fNoList)
  delete fNoList.deps.listDir
  expect(await countPinnedConversations(fNoList.deps, 'fast')).toBeUndefined()

  // listDir rejecting -> undefined
  const fListErr = fakeDeps()
  fListErr.deps.fileExists = async () => true
  fListErr.deps.listDir = async () => { throw new Error('EACCES') }
  expect(await countPinnedConversations(fListErr.deps, 'fast')).toBeUndefined()

  // fileExists rejecting -> undefined
  const fExistsErr = fakeDeps()
  attachLocalListDir(fExistsErr)
  fExistsErr.deps.fileExists = async () => { throw new Error('EPERM') }
  expect(await countPinnedConversations(fExistsErr.deps, 'fast')).toBeUndefined()

  // Unreadable single file is skipped while others still count
  const fSkipRead = fakeDeps()
  attachLocalListDir(fSkipRead)
  fSkipRead.files.set('/data/conversations/ok.json', JSON.stringify({ endpoint: 'fast' }))
  fSkipRead.files.set('/data/conversations/badread.json', JSON.stringify({ endpoint: 'fast' }))
  const origRead = fSkipRead.deps.readFile
  fSkipRead.deps.readFile = async p => {
    if (p.endsWith('/badread.json')) throw new Error('EACCES')
    return origRead(p)
  }
  expect(await countPinnedConversations(fSkipRead.deps, 'fast')).toBe(1)

  // Non-file entries (dir/other) named *.json are ignored
  const fKinds = fakeDeps()
  fKinds.deps.fileExists = async () => true
  fKinds.deps.listDir = async () => [
    { name: 'dir.json', kind: 'dir', size: 0, mtimeMs: 0, isLink: false },
    { name: 'link.json', kind: 'other', size: 0, mtimeMs: 0, isLink: true },
    { name: 'real.json', kind: 'file', size: 20, mtimeMs: 0, isLink: false },
  ]
  fKinds.files.set('/data/conversations/real.json', JSON.stringify({ endpoint: 'fast' }))
  expect(await countPinnedConversations(fKinds.deps, 'fast')).toBe(1)
})

test('MUT-04 (AC6): countPinnedConversations enforces the 2000 conversation file cap excluding transcripts', async () => {
  // 2001 conversation files + 5 transcript files -> undefined and 0 reads
  const fOver = fakeDeps()
  attachLocalListDir(fOver)
  for (let i = 0; i < 2001; i++) {
    fOver.files.set(`/data/conversations/c${i}.json`, JSON.stringify({ endpoint: 'fast' }))
  }
  for (let i = 0; i < 5; i++) {
    fOver.files.set(`/data/conversations/t${i}.transcript.json`, JSON.stringify({ endpoint: 'fast' }))
  }
  let readsOver = 0
  const origReadOver = fOver.deps.readFile
  fOver.deps.readFile = async p => { readsOver++; return origReadOver(p) }
  expect(await countPinnedConversations(fOver.deps, 'fast')).toBeUndefined()
  expect(readsOver).toBe(0)

  // Exactly 2000 conversation files (3 pinned to fast) + 5 transcripts pinned to fast -> 3
  const fExact = fakeDeps()
  attachLocalListDir(fExact)
  for (let i = 0; i < 2000; i++) {
    fExact.files.set(
      `/data/conversations/c${i}.json`,
      JSON.stringify({ endpoint: i < 3 ? 'fast' : 'other' }),
    )
  }
  for (let i = 0; i < 5; i++) {
    fExact.files.set(`/data/conversations/t${i}.transcript.json`, JSON.stringify({ endpoint: 'fast' }))
  }
  let readsExact = 0
  const origReadExact = fExact.deps.readFile
  fExact.deps.readFile = async p => { readsExact++; return origReadExact(p) }
  expect(await countPinnedConversations(fExact.deps, 'fast')).toBe(3)
  expect(readsExact).toBe(2000)
})

test('SA-3: saveHistory, saveTranscript, and spilled tool outputs pass explicit mode 0o600 to deps.writeFile', async () => {
  const f = fakeDeps()
  const modes: Array<{ path: string; mode: number | undefined }> = []
  const origWrite = f.deps.writeFile
  f.deps.writeFile = async (p, t, opts) => {
    modes.push({ path: p, mode: opts?.mode })
    return origWrite(p, t, opts)
  }

  await saveHistory(f.deps, 'm1', H, [])
  await saveTranscript(f.deps, 'm1', { id: 'm1', endpoint: 'default', model: 'test-model', cwd: '/work', messages: H.messages }, [])
  const histWithBigTool: History = {
    ...H,
    messages: [
      { role: 'user', content: 'turn 1' },
      { role: 'tool', tool_call_id: 'tc1', content: 'x'.repeat(800) },
      { role: 'user', content: 'turn 2' },
    ],
  }
  await applyStep1ContextReduction(f.deps, 'm1', histWithBigTool, [])

  expect(modes).toEqual([
    { path: '/data/conversations/m1.json', mode: 0o600 },
    { path: '/data/conversations/m1.transcript.json', mode: 0o600 },
    { path: '/data/outputs/m1/1.txt', mode: 0o600 },
  ])
})
