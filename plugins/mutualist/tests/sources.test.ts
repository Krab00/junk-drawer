import { expect, test } from 'claude-code/testing'
import type { Settings } from '../core/contract'
import { loadEndpoints } from '../core/endpoints'
import {
  addSource,
  editSource,
  listSources,
  removeSource,
  setDefaultSource,
  setSourcePriority,
} from '../core/sources'
import { fakeDeps, renamesOf } from './fake-deps'
import type { Fake } from './fake-deps'

const FILE = '/home/u/.config/mutualist/endpoints.json'
const CFG: Settings = { baseUrl: 'https://a.example.invalid/v1', apiKey: 'test-key-a', model: 'model-a' }

function makeWorld() {
  const f = fakeDeps()
  f.deps.fileExists = async p => f.files.has(p)
  f.deps.removeFile = async p => { f.files.delete(p) }
  return f
}

const tmpKeysOf = (f: Fake, path: string) =>
  [...f.files.keys()].filter(k => k.startsWith(path + '.') && k.endsWith('.tmp'))

test('AC6: listSources returns safe views in file order, handles missing/empty keys, invalid JSON/shape/entry, and read failures', async () => {
  const f = makeWorld()
  delete f.deps.renameFile // listSources never needs renameFile

  expect(await listSources(FILE, f.deps)).toEqual({ ok: true, sources: [] })

  const keyPath = '/home/u/.config/mutualist/keys/k1'
  f.files.set(FILE, JSON.stringify({
    endpoints: [
      { name: 'a', base_url: 'https://a1.example.invalid/v1', model: 'm-a', api_key: 'sec-val-a', priority: 3 },
      { name: 'b', base_url: 'https://b1.example.invalid/v1', model: 'm-b', api_key: '' },
      { name: 'c', base_url: 'https://c1.example.invalid/v1', model: 'm-c', api_key: '  \t ' },
      { name: 'd', base_url: 'https://d1.example.invalid/v1', model: 'm-d', api_key_file: keyPath, default: true, models: ['m-d2'] },
      { name: 'e', runner: 'opencode', model: 'm-e' },
    ],
  }))
  const res = await listSources(FILE, f.deps)
  expect(res).toEqual({
    ok: true,
    sources: [
      { name: 'a', runner: 'builtin', model: 'm-a', priority: 3, default: false, key: 'api_key' },
      { name: 'b', runner: 'builtin', model: 'm-b', default: false, key: 'none' },
      { name: 'c', runner: 'builtin', model: 'm-c', default: false, key: 'none' },
      { name: 'd', runner: 'builtin', model: 'm-d', models: ['m-d2'], default: true, key: 'api_key_file', api_key_file: keyPath },
      { name: 'e', runner: 'opencode', model: 'm-e', default: false, key: 'none' },
    ],
  })
  expect(JSON.stringify(res)).not.toContain('sec-val-a')

  f.files.set(FILE, '{ not json')
  expect(await listSources(FILE, f.deps)).toEqual({ error: `endpoints_file ${FILE} is not valid JSON` })

  f.files.set(FILE, '[]')
  expect(await listSources(FILE, f.deps)).toEqual({ error: `endpoints_file ${FILE}: expected { "endpoints": [ ... ] }` })

  f.files.set(FILE, JSON.stringify({ endpoints: [{ name: 'bad', runner: 'x', model: 'm' }] }))
  const invalid = await listSources(FILE, f.deps)
  expect(invalid).toEqual({ error: `endpoints_file ${FILE}: entry 1: runner must be builtin, opencode, or pi` })
  expect('sources' in invalid).toBe(false)

  // readFile rejecting while fileExists is true, rejects, or absent
  const g = makeWorld()
  g.deps.readFile = async () => { throw new Error('EACCES') }
  g.deps.fileExists = async () => true
  expect(await listSources(FILE, g.deps)).toEqual({ error: `${FILE} cannot be read` })
  g.deps.fileExists = async () => { throw new Error('EPERM') }
  expect(await listSources(FILE, g.deps)).toEqual({ error: `${FILE} cannot be read` })
  delete g.deps.fileExists
  expect(await listSources(FILE, g.deps)).toEqual({ error: `${FILE} cannot be read` })
})

test('AC6: addSource creates missing file without .bak, keeps .bak and unknown fields on updates, refuses reserved/duplicate/invalid/missing key file', async () => {
  const f = makeWorld()
  const k1 = '/home/u/.config/mutualist/keys/k1'
  f.files.set(k1, 'key-1')

  // First add to missing file -> no .bak
  const r1 = await addSource(FILE, f.deps, { name: 'one', base_url: 'https://b.example.invalid/v1', model: 'm1', api_key_file: k1 })
  expect(r1).toEqual({ ok: true })
  expect(f.files.has(FILE)).toBe(true)
  expect(f.files.has(FILE + '.bak')).toBe(false)
  expect(tmpKeysOf(f, FILE)).toEqual([])
  expect('endpoints' in (await loadEndpoints({ ...CFG, endpointsFile: FILE }, f.deps))).toBe(true)

  // Preserve top-level snapshot_ignore and custom entry fields across writes
  const rawWithExtra = JSON.stringify({
    snapshot_ignore: 'dist',
    endpoints: [{ name: 'one', base_url: 'https://b.example.invalid/v1', model: 'm1', api_key_file: k1, custom_tag: 'keep-me' }],
  }, null, 2) + '\n'
  f.files.set(FILE, rawWithExtra)

  const r2 = await addSource(FILE, f.deps, { name: 'two', base_url: 'https://c.example.invalid/v1', model: 'm2' })
  expect(r2).toEqual({ ok: true })
  expect(f.files.get(FILE + '.bak')).toBe(rawWithExtra)
  expect(tmpKeysOf(f, FILE)).toEqual([])
  const parsed2 = JSON.parse(f.files.get(FILE)!)
  expect(parsed2.snapshot_ignore).toBe('dist')
  expect(parsed2.endpoints[0].custom_tag).toBe('keep-me')
  expect('endpoints' in (await loadEndpoints({ ...CFG, endpointsFile: FILE }, f.deps))).toBe(true)

  // Second update replaces .bak (one .bak) and uses a distinct temp filename
  const before3 = f.files.get(FILE)!
  const r3 = await addSource(FILE, f.deps, { name: 'three', runner: 'pi', model: 'm3' })
  expect(r3).toEqual({ ok: true })
  expect(f.files.get(FILE + '.bak')).toBe(before3)
  expect(tmpKeysOf(f, FILE)).toEqual([])
  const renames = renamesOf(f)
  expect(renames).toHaveLength(3)
  expect(new Set(renames.map(r => r.from)).size).toBe(3)

  // Refusals leave file unchanged
  const snap = f.files.get(FILE)!
  expect(await addSource(FILE, f.deps, { name: 'default', base_url: 'https://d.example.invalid/v1', model: 'm' }))
    .toEqual({ error: 'the name default is reserved for the Configure endpoint' })
  // Duplicate check runs before validateEndpointsDocument (even when entry is invalid)
  expect(await addSource(FILE, f.deps, { name: 'one', base_url: 'bad-url', model: '' }))
    .toEqual({ error: 'an entry named one exists' })
  // Invalid entry gets loadEndpoints error
  expect(await addSource(FILE, f.deps, { name: 'bad', base_url: 'not-url', model: 'm' }))
    .toEqual({ error: `endpoints_file ${FILE}: entry 4: base_url must start with http:// or https://` })
  // Missing api_key_file and rejecting fileExists
  expect(await addSource(FILE, f.deps, { name: 'kmiss', base_url: 'https://d.example.invalid/v1', model: 'm', api_key_file: '/home/u/missing.key' }))
    .toEqual({ error: 'api_key_file /home/u/missing.key does not exist' })
  const origExists = f.deps.fileExists
  f.deps.fileExists = async () => { throw new Error('EIO') }
  expect(await addSource(FILE, f.deps, { name: 'kerr', base_url: 'https://d.example.invalid/v1', model: 'm', api_key_file: k1 }))
    .toEqual({ error: `api_key_file ${k1} does not exist` })
  // Missing deps.fileExists refuses api_key_file add
  delete f.deps.fileExists
  expect(await addSource(FILE, f.deps, { name: 'knocheck', base_url: 'https://d.example.invalid/v1', model: 'm', api_key_file: k1 }))
    .toEqual({ error: `${FILE}: this host cannot check api_key_file; not changed` })
  // Step 5 (validation) runs before step 6 (fileExists check)
  expect(await addSource(FILE, f.deps, { name: 'krel', base_url: 'https://d.example.invalid/v1', model: 'm', api_key_file: 'rel.key' }))
    .toEqual({ error: `endpoints_file ${FILE}: entry 4 (krel): api_key_file must be an absolute path` })
  f.deps.fileExists = origExists
  expect(f.files.get(FILE)).toBe(snap)
})

test('AC6: editSource, removeSource, setDefaultSource, setSourcePriority and no-op writes', async () => {
  const f = makeWorld()
  const k1 = '/home/u/.config/mutualist/keys/k1'
  const k2 = '/home/u/.config/mutualist/keys/k2'
  f.files.set(k1, 'key-1')
  f.files.set(k2, 'key-2')
  const initial = JSON.stringify({
    endpoints: [
      { name: 'a', base_url: 'https://a1.example.invalid/v1', model: 'm1', api_key_file: k1, priority: 5, models: ['x1'] },
      { name: 'b', base_url: 'https://b1.example.invalid/v1', model: 'm2' },
    ],
  }, null, 2) + '\n'
  f.files.set(FILE, initial)

  // Unknown name and rename attempts
  expect(await editSource(FILE, f.deps, 'nope', { model: 'z' })).toEqual({ error: 'no entry named nope' })
  expect(await editSource(FILE, f.deps, 'a', { name: 'a2' })).toEqual({
    error: 'an entry cannot be renamed (conversations pin endpoints by name); remove it and add a new one',
  })
  expect(await editSource(FILE, f.deps, 'a', { name: null })).toEqual({
    error: 'an entry cannot be renamed (conversations pin endpoints by name); remove it and add a new one',
  })
  expect(await removeSource(FILE, f.deps, 'nope')).toEqual({ error: 'no entry named nope' })
  expect(await setDefaultSource(FILE, f.deps, 'nope')).toEqual({ error: 'no entry named nope' })
  expect(await setSourcePriority(FILE, f.deps, 'nope', 1)).toEqual({ error: 'no entry named nope' })
  expect(f.files.has(FILE + '.bak')).toBe(false)

  // No-ops do not write, rename, or create .bak
  const writesBefore = renamesOf(f).length
  expect(await setDefaultSource(FILE, f.deps, null)).toEqual({ ok: true })
  expect(await setSourcePriority(FILE, f.deps, 'a', 5)).toEqual({ ok: true })
  expect(await setSourcePriority(FILE, f.deps, 'b', null)).toEqual({ ok: true })
  expect(renamesOf(f).length).toBe(writesBefore)
  expect(f.files.get(FILE)).toBe(initial)
  expect(f.files.has(FILE + '.bak')).toBe(false)

  // setDefaultSource(null) on missing file -> ok and creates nothing
  const g = makeWorld()
  expect(await setDefaultSource(FILE, g.deps, null)).toEqual({ ok: true })
  expect(g.files.has(FILE)).toBe(false)
  expect(await editSource(FILE, g.deps, 'a', { model: 'm' })).toEqual({ error: 'no entry named a' })
  expect(await removeSource(FILE, g.deps, 'a')).toEqual({ error: 'no entry named a' })
  expect(await setDefaultSource(FILE, g.deps, 'a')).toEqual({ error: 'no entry named a' })
  expect(await setSourcePriority(FILE, g.deps, 'a', 1)).toEqual({ error: 'no entry named a' })

  // editSource skipping fileExists when api_key_file is unchanged or removed with null
  delete f.deps.fileExists
  expect(await editSource(FILE, f.deps, 'a', { model: 'm1-next', api_key_file: k1, models: null })).toEqual({ ok: true })
  expect(await editSource(FILE, f.deps, 'a', { api_key_file: null, api_key: 'inline-k' })).toEqual({ ok: true })
  // Re-adding api_key_file without fileExists fails
  expect(await editSource(FILE, f.deps, 'a', { api_key: null, api_key_file: k2 }))
    .toEqual({ error: `${FILE}: this host cannot check api_key_file; not changed` })
  f.deps.fileExists = async p => f.files.has(p)
  expect(await editSource(FILE, f.deps, 'a', { api_key: null, api_key_file: '/home/u/missing.key' }))
    .toEqual({ error: 'api_key_file /home/u/missing.key does not exist' })
  expect(await editSource(FILE, f.deps, 'a', { api_key: null, api_key_file: k2 })).toEqual({ ok: true })

  // setDefaultSource sets, ignores no-op repeat, moves, and clears with null
  expect(await setDefaultSource(FILE, f.deps, 'a')).toEqual({ ok: true })
  const renamesAfterA = renamesOf(f).length
  expect(await setDefaultSource(FILE, f.deps, 'a')).toEqual({ ok: true })
  expect(renamesOf(f).length).toBe(renamesAfterA)
  expect(await setDefaultSource(FILE, f.deps, 'b')).toEqual({ ok: true })
  const viewsAfterB = await listSources(FILE, f.deps)
  expect('sources' in viewsAfterB && viewsAfterB.sources.map(s => [s.name, s.default])).toEqual([['a', false], ['b', true]])
  expect(await setDefaultSource(FILE, f.deps, null)).toEqual({ ok: true })
  const viewsCleared = await listSources(FILE, f.deps)
  expect('sources' in viewsCleared && viewsCleared.sources.map(s => [s.name, s.default])).toEqual([['a', false], ['b', false]])

  // setSourcePriority sets, rejects non-integer, and removes with null
  expect(await setSourcePriority(FILE, f.deps, 'b', 2)).toEqual({ ok: true })
  expect(await setSourcePriority(FILE, f.deps, 'b', 1.5)).toEqual({
    error: `endpoints_file ${FILE}: entry 2 (b): priority must be an integer`,
  })
  expect(await setSourcePriority(FILE, f.deps, 'a', null)).toEqual({ ok: true })
  expect('endpoints' in (await loadEndpoints({ ...CFG, endpointsFile: FILE }, f.deps))).toBe(true)

  // removeSource removes entry and allows removing last entry (leaving Configure endpoint valid)
  const beforeRem = f.files.get(FILE)!
  expect(await removeSource(FILE, f.deps, 'a')).toEqual({ ok: true })
  expect(f.files.get(FILE + '.bak')).toBe(beforeRem)
  expect(await removeSource(FILE, f.deps, 'b')).toEqual({ ok: true })
  expect(await listSources(FILE, f.deps)).toEqual({ ok: true, sources: [] })
  expect('endpoints' in (await loadEndpoints({ ...CFG, endpointsFile: FILE }, f.deps))).toBe(true)
})

test('AC6: unparsable/wrong-shape files stay byte-identical and write/rename/read failures clean up safely', async () => {
  // Unparsable JSON and wrong shape across all five write operations
  for (const [content, expected] of [
    ['{ not json', `${FILE} is not valid JSON; not changed`],
    ['[]', `${FILE}: expected { "endpoints": [ ... ] }; not changed`],
  ] as const) {
    for (const op of [
      (f: Fake) => addSource(FILE, f.deps, { name: 'x', base_url: 'https://x.example.invalid/v1', model: 'm' }),
      (f: Fake) => editSource(FILE, f.deps, 'x', { model: 'm2' }),
      (f: Fake) => removeSource(FILE, f.deps, 'x'),
      (f: Fake) => setDefaultSource(FILE, f.deps, 'x'),
      (f: Fake) => setSourcePriority(FILE, f.deps, 'x', 1),
    ]) {
      const f = makeWorld()
      f.files.set(FILE, content)
      const res = await op(f)
      expect(res).toEqual({ error: expected })
      expect(f.files.get(FILE)).toBe(content)
      expect(f.files.has(FILE + '.bak')).toBe(false)
      expect(tmpKeysOf(f, FILE)).toEqual([])
    }
  }

  // Missing renameFile checked before read (even on invalid JSON)
  for (const op of [
    (f: Fake) => addSource(FILE, f.deps, { name: 'x', base_url: 'https://x.example.invalid/v1', model: 'm' }),
    (f: Fake) => editSource(FILE, f.deps, 'x', { model: 'm2' }),
    (f: Fake) => removeSource(FILE, f.deps, 'x'),
    (f: Fake) => setDefaultSource(FILE, f.deps, null),
    (f: Fake) => setSourcePriority(FILE, f.deps, 'x', 1),
  ]) {
    const f = makeWorld()
    f.files.set(FILE, '{ not json')
    let reads = 0
    f.deps.readFile = async () => { reads++; return '' }
    delete f.deps.renameFile
    expect(await op(f)).toEqual({ error: `${FILE}: this host cannot replace files; not changed` })
    expect(reads).toBe(0)
  }

  // readFile rejecting while fileExists true or rejecting on write op
  const fr = makeWorld()
  fr.deps.readFile = async () => { throw new Error('EACCES') }
  fr.deps.fileExists = async () => true
  expect(await addSource(FILE, fr.deps, { name: 'x', base_url: 'https://x.example.invalid/v1', model: 'm' }))
    .toEqual({ error: `${FILE} cannot be read` })
  fr.deps.fileExists = async () => { throw new Error('EPERM') }
  expect(await addSource(FILE, fr.deps, { name: 'x', base_url: 'https://x.example.invalid/v1', model: 'm' }))
    .toEqual({ error: `${FILE} cannot be read` })
  delete fr.deps.fileExists
  expect(await addSource(FILE, fr.deps, { name: 'x', base_url: 'https://x.example.invalid/v1', model: 'm' }))
    .toEqual({ error: `${FILE} cannot be read` })

  const origContent = JSON.stringify({ endpoints: [{ name: 'a', base_url: 'https://a1.example.invalid/v1', model: 'm1' }] }, null, 2) + '\n'

  // writeFile rejecting on .tmp
  const fTmp = makeWorld()
  fTmp.files.set(FILE, origContent)
  fTmp.deps.writeFile = async p => { throw new Error('disk full ' + p) }
  expect(await setSourcePriority(FILE, fTmp.deps, 'a', 1)).toEqual({
    error: `${FILE}.id1.tmp could not be written; not changed`,
  })
  expect(fTmp.files.get(FILE)).toBe(origContent)
  expect(fTmp.files.has(FILE + '.bak')).toBe(false)
  expect(tmpKeysOf(fTmp, FILE)).toEqual([])

  // writeFile rejecting on .bak cleans up .tmp
  const fBak = makeWorld()
  fBak.files.set(FILE, origContent)
  const origWriteBak = fBak.deps.writeFile
  fBak.deps.writeFile = async (p, t) => {
    if (p.endsWith('.bak')) throw new Error('bak write failed')
    return origWriteBak(p, t)
  }
  expect(await setSourcePriority(FILE, fBak.deps, 'a', 1)).toEqual({
    error: `${FILE}.bak could not be written; not changed`,
  })
  expect(fBak.files.get(FILE)).toBe(origContent)
  expect(fBak.files.has(FILE + '.bak')).toBe(false)
  expect(tmpKeysOf(fBak, FILE)).toEqual([])

  // renameFile rejecting keeps .bak and earlier content, removes .tmp
  const fRen = makeWorld()
  fRen.files.set(FILE, origContent)
  fRen.deps.renameFile = async () => { throw new Error('EXDEV') }
  expect(await setSourcePriority(FILE, fRen.deps, 'a', 1)).toEqual({
    error: `${FILE} could not be replaced; the earlier content is unchanged`,
  })
  expect(fRen.files.get(FILE)).toBe(origContent)
  expect(fRen.files.get(FILE + '.bak')).toBe(origContent)
  expect(tmpKeysOf(fRen, FILE)).toEqual([])

  // renameFile rejecting without removeFile leaves .tmp in f.files
  const fNoRm = makeWorld()
  fNoRm.files.set(FILE, origContent)
  delete fNoRm.deps.removeFile
  fNoRm.deps.renameFile = async () => { throw new Error('EXDEV') }
  expect(await setSourcePriority(FILE, fNoRm.deps, 'a', 1)).toEqual({
    error: `${FILE} could not be replaced; the earlier content is unchanged`,
  })
  expect(fNoRm.files.get(FILE)).toBe(origContent)
  expect(tmpKeysOf(fNoRm, FILE)).toEqual([`${FILE}.id1.tmp`])

  // removeFile rejecting on .bak failure and on rename failure is ignored and returns step-5 / step-6 text
  const fRmBak = makeWorld()
  fRmBak.files.set(FILE, origContent)
  const origWriteRmBak = fRmBak.deps.writeFile
  fRmBak.deps.writeFile = async (p, t) => {
    if (p.endsWith('.bak')) throw new Error('bak fail')
    return origWriteRmBak(p, t)
  }
  fRmBak.deps.removeFile = async () => { throw new Error('unlink fail') }
  expect(await setSourcePriority(FILE, fRmBak.deps, 'a', 1)).toEqual({
    error: `${FILE}.bak could not be written; not changed`,
  })
  expect(tmpKeysOf(fRmBak, FILE)).toEqual([`${FILE}.id1.tmp`])

  const fRmRen = makeWorld()
  fRmRen.files.set(FILE, origContent)
  fRmRen.deps.renameFile = async () => { throw new Error('rename fail') }
  fRmRen.deps.removeFile = async () => { throw new Error('unlink fail') }
  expect(await setSourcePriority(FILE, fRmRen.deps, 'a', 1)).toEqual({
    error: `${FILE} could not be replaced; the earlier content is unchanged`,
  })
  expect(tmpKeysOf(fRmRen, FILE)).toEqual([`${FILE}.id1.tmp`])
})
