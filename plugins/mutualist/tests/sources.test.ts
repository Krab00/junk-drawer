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
import type { FsStat } from '../core/contract'
import { resolveEndpointsFile } from '../core/endpoints'
import { readSourceEntries, sourcesTarget } from '../core/sources'
import { fakeDeps, noHostWords, renamesOf } from './fake-deps'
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

const hasDirOrFile = (f: Fake, p: string): boolean => {
  if (f.files.has(p)) return true
  const prefix = p === '/' ? '/' : p + '/'
  for (const k of f.files.keys()) {
    if (k.startsWith(prefix)) return true
  }
  return false
}

test('MUT-04: sharedDir rules reject disallowed api_key_file, command, args, allow_unsandboxed_runners on add/edit/list while leaving file unchanged', async () => {
  const sharedPath = '/c/mutualist/endpoints.json'
  const initial = JSON.stringify({
    endpoints: [{ name: 'ok', base_url: 'https://a.example.invalid/v1', model: 'm1' }],
  }, null, 2) + '\n'

  for (const [entry, expectedSub] of [
    [{ name: 'bad-key', base_url: 'https://b.example.invalid/v1', model: 'm', api_key_file: '/etc/k' }, 'api_key_file of the shared file must be inside /c/mutualist'],
    [{ name: 'sib-key', base_url: 'https://b.example.invalid/v1', model: 'm', api_key_file: '/c/mutualist-other/k' }, 'api_key_file of the shared file must be inside /c/mutualist'],
    [{ name: 'bad-cmd', runner: 'opencode' as const, model: 'm', command: 'x' }, 'the shared file may not set command'],
    [{ name: 'bad-args', runner: 'pi' as const, model: 'm', args: ['--a'] }, 'the shared file may not set args'],
    [{ name: 'bad-unsand', runner: 'opencode' as const, model: 'm', allow_unsandboxed_runners: true }, 'the shared file may not set allow_unsandboxed_runners'],
  ] as const) {
    const f = makeWorld()
    f.deps.fileExists = async p => hasDirOrFile(f, p)
    f.files.set(sharedPath, initial)
    f.files.set('/etc/k', 'k')
    f.files.set('/c/mutualist-other/k', 'k')
    const r = await addSource(sharedPath, f.deps, entry, { sharedDir: '/c/mutualist/' })
    expect('error' in r && r.error).toContain(expectedSub)
    expect(f.files.get(sharedPath)).toBe(initial)
    expect(f.files.has(sharedPath + '.bak')).toBe(false)
    expect(tmpKeysOf(f, sharedPath)).toEqual([])
  }

  // Without opts, /etc/k is allowed (MUT-03 behaviour)
  const fNoOpts = makeWorld()
  fNoOpts.deps.fileExists = async p => hasDirOrFile(fNoOpts, p)
  fNoOpts.files.set('/etc/k', 'k')
  expect(await addSource(sharedPath, fNoOpts.deps, {
    name: 'ext-key',
    base_url: 'https://b.example.invalid/v1',
    model: 'm',
    api_key_file: '/etc/k',
  })).toEqual({ ok: true })

  // Inside sharedDir succeeds with opts.sharedDir
  const fIn = makeWorld()
  fIn.deps.fileExists = async p => hasDirOrFile(fIn, p)
  fIn.files.set('/c/mutualist/keys/k1', 'secret-k')
  expect(await addSource(sharedPath, fIn.deps, {
    name: 'in-key',
    base_url: 'https://b.example.invalid/v1',
    model: 'm',
    api_key_file: '/c/mutualist/keys/k1',
  }, { sharedDir: '/c/mutualist' })).toEqual({ ok: true })

  // listSources and readSourceEntries with opts.sharedDir fail on a violating file
  const fList = makeWorld()
  fList.files.set(sharedPath, JSON.stringify({
    endpoints: [{ name: 'bad', base_url: 'https://b.example.invalid/v1', model: 'm', api_key_file: '/etc/k' }],
  }))
  const listed = await listSources(sharedPath, fList.deps, { sharedDir: '/c/mutualist' })
  expect('error' in listed && listed.error).toContain('api_key_file of the shared file must be inside /c/mutualist')
  const readEntries = await readSourceEntries(sharedPath, fList.deps, { sharedDir: '/c/mutualist' })
  expect('error' in readEntries && readEntries.error).toContain('api_key_file of the shared file must be inside /c/mutualist')
})

test('MUT-04 (D9): addSource and editSource with default: true move the default mark and editSource with default: null clears it', async () => {
  const f = makeWorld()
  expect(await addSource(FILE, f.deps, {
    name: 'a',
    base_url: 'https://a.example.invalid/v1',
    model: 'ma',
    default: true,
  })).toEqual({ ok: true })

  expect(await addSource(FILE, f.deps, {
    name: 'b',
    base_url: 'https://b.example.invalid/v1',
    model: 'mb',
    default: true,
  })).toEqual({ ok: true })
  const afterAddB = JSON.parse(f.files.get(FILE)!) as { endpoints: { name: string; default?: boolean }[] }
  expect(afterAddB.endpoints.map(e => [e.name, e.default])).toEqual([['a', undefined], ['b', true]])

  // default: false does not clear b's mark
  expect(await addSource(FILE, f.deps, {
    name: 'c',
    base_url: 'https://c.example.invalid/v1',
    model: 'mc',
    default: false,
  })).toEqual({ ok: true })
  const afterAddC = JSON.parse(f.files.get(FILE)!) as { endpoints: { name: string; default?: boolean }[] }
  expect(afterAddC.endpoints.map(e => [e.name, e.default])).toEqual([['a', undefined], ['b', true], ['c', false]])

  // editSource(a, { default: true }) moves the mark back to a
  expect(await editSource(FILE, f.deps, 'a', { default: true })).toEqual({ ok: true })
  const afterEditA = JSON.parse(f.files.get(FILE)!) as { endpoints: { name: string; default?: boolean }[] }
  expect(afterEditA.endpoints.map(e => [e.name, e.default])).toEqual([['a', true], ['b', undefined], ['c', undefined]])

  // editSource(a, { default: null }) clears the mark
  expect(await editSource(FILE, f.deps, 'a', { default: null })).toEqual({ ok: true })
  const afterClear = JSON.parse(f.files.get(FILE)!) as { endpoints: { name: string; default?: boolean }[] }
  expect(afterClear.endpoints.some(e => e.default === true)).toBe(false)
})

test('MUT-04 (D10): concurrent write change check detects content change, re-read rejection, create race, and link replacement with T13', async () => {
  const initial = JSON.stringify({ endpoints: [{ name: 'a', base_url: 'https://a.example.invalid/v1', model: 'm1' }] }, null, 2) + '\n'
  const other = JSON.stringify({ endpoints: [{ name: 'a', base_url: 'https://a.example.invalid/v1', model: 'changed-elsewhere' }] }, null, 2) + '\n'
  const expectedT13 = `${FILE} was changed by another writer while this change was prepared; not changed. Run the command again.`

  // 1. Existing file changed between initial read and pre-rename re-read
  const f1 = makeWorld()
  f1.files.set(FILE, initial)
  let reads1 = 0
  const origRead1 = f1.deps.readFile
  f1.deps.readFile = async p => {
    if (p === FILE) {
      reads1++
      if (reads1 >= 2) {
        f1.files.set(FILE, other)
        return other
      }
    }
    return origRead1(p)
  }
  expect(await editSource(FILE, f1.deps, 'a', { model: 'm2' })).toEqual({ error: expectedT13 })
  expect(f1.files.get(FILE)).toBe(other)
  expect(f1.files.get(FILE + '.bak')).toBe(initial)
  expect(tmpKeysOf(f1, FILE)).toEqual([])
  expect(renamesOf(f1)).toEqual([])

  // 2. Create race: missing file exists (or fileExists rejects) at pre-rename check
  for (const secondCheck of [true, new Error('EACCES')] as const) {
    const f2 = makeWorld()
    let existsCalls = 0
    f2.deps.fileExists = async p => {
      if (p === FILE) {
        existsCalls++
        if (existsCalls === 1) return false
        if (secondCheck instanceof Error) throw secondCheck
        return secondCheck
      }
      return f2.files.has(p)
    }
    expect(await addSource(FILE, f2.deps, { name: 'a', base_url: 'https://a.example.invalid/v1', model: 'm1' }))
      .toEqual({ error: expectedT13 })
    expect(tmpKeysOf(f2, FILE)).toEqual([])
    expect(renamesOf(f2)).toEqual([])
  }

  // 3. Re-read of existing file rejects at step 8
  const f3 = makeWorld()
  f3.files.set(FILE, initial)
  let reads3 = 0
  f3.deps.readFile = async p => {
    if (p === FILE) {
      reads3++
      if (reads3 === 1) return initial
      throw new Error('ENOENT')
    }
    throw new Error('ENOENT')
  }
  expect(await editSource(FILE, f3.deps, 'a', { model: 'm2' })).toEqual({ error: expectedT13 })
  expect(tmpKeysOf(f3, FILE)).toEqual([])
  expect(renamesOf(f3)).toEqual([])

  // 4. Link replaced by regular file between step 2 and step 8
  const f4 = makeWorld()
  f4.files.set('/dot/endpoints.json', initial)
  let statCalls4 = 0
  f4.deps.statFile = async () => {
    statCalls4++
    if (statCalls4 === 1) return { kind: 'file', size: 1, mtimeMs: 0, isLink: true, realPath: '/dot/endpoints.json' }
    return { kind: 'file', size: 1, mtimeMs: 0, isLink: false }
  }
  expect(await setSourcePriority(FILE, f4.deps, 'a', 2)).toEqual({ error: expectedT13 })
  expect(renamesOf(f4)).toEqual([])
  expect(tmpKeysOf(f4, '/dot/endpoints.json')).toEqual([])

  // 5. Link retargeted between step 2 and step 8
  const f5 = makeWorld()
  f5.files.set('/dot/endpoints.json', initial)
  let statCalls5 = 0
  f5.deps.statFile = async () => {
    statCalls5++
    if (statCalls5 === 1) return { kind: 'file', size: 1, mtimeMs: 0, isLink: true, realPath: '/dot/endpoints.json' }
    return { kind: 'file', size: 1, mtimeMs: 0, isLink: true, realPath: '/dot/other.json' }
  }
  expect(await setSourcePriority(FILE, f5.deps, 'a', 2)).toEqual({ error: expectedT13 })
  expect(renamesOf(f5)).toEqual([])

  // 6. Stat resolves at step 8 where it rejected at step 2
  const f6 = makeWorld()
  let statCalls6 = 0
  f6.deps.statFile = async () => {
    statCalls6++
    if (statCalls6 === 1) throw new Error('ENOENT')
    return { kind: 'other', size: 0, mtimeMs: 0, isLink: true }
  }
  expect(await addSource(FILE, f6.deps, { name: 'a', base_url: 'https://a.example.invalid/v1', model: 'm1' }))
    .toEqual({ error: expectedT13 })
  expect(renamesOf(f6)).toEqual([])
})

test('MUT-04 (D11): symlinked endpoints file writes through realPath and keeps .bak beside the link; unresolvable link returns T12', async () => {
  const linkPath = '/c/mutualist/endpoints.json'
  const realPath = '/dot/endpoints.json'
  const initial = JSON.stringify({ endpoints: [{ name: 'a', base_url: 'https://a.example.invalid/v1', model: 'm1' }] }, null, 2) + '\n'

  const f = makeWorld()
  f.files.set(realPath, initial)
  const statCalls: { path: string; opts?: { resolve?: boolean } }[] = []
  f.deps.statFile = async (path, opts): Promise<FsStat> => {
    statCalls.push({ path, opts })
    return { kind: 'file', size: 1, mtimeMs: 0, isLink: true, realPath }
  }

  expect(await setSourcePriority(linkPath, f.deps, 'a', 3)).toEqual({ ok: true })
  expect(statCalls.every(c => c.path === linkPath && c.opts?.resolve === true)).toBe(true)
  expect(JSON.parse(f.files.get(realPath)!).endpoints[0].priority).toBe(3)
  expect(f.files.get(linkPath + '.bak')).toBe(initial)
  expect(f.files.has(realPath + '.bak')).toBe(false)
  expect(f.files.has(linkPath)).toBe(false)
  expect(renamesOf(f)).toEqual([{ from: `${realPath}.id1.tmp`, to: realPath }])
  expect(tmpKeysOf(f, realPath)).toEqual([])

  // Unresolvable link (isLink: true, no realPath) -> T12, no writes
  const fBad = makeWorld()
  fBad.deps.statFile = async () => ({ kind: 'other', size: 0, mtimeMs: 0, isLink: true })
  expect(await setSourcePriority(linkPath, fBad.deps, 'a', 3)).toEqual({
    error: `${linkPath} is a symbolic link whose target cannot be resolved, or the host refused to check it; not changed`,
  })
  expect(fBad.files.size).toBe(0)

  // Step 6 write failure on a link names <realPath>.<id>.tmp, while step 2/3/9 failures name <path>
  const fStep6 = makeWorld()
  fStep6.files.set(realPath, initial)
  fStep6.deps.statFile = async () => ({ kind: 'file', size: 1, mtimeMs: 0, isLink: true, realPath })
  fStep6.deps.writeFile = async () => { throw new Error('ENOSPC') }
  expect(await setSourcePriority(linkPath, fStep6.deps, 'a', 4)).toEqual({
    error: `${realPath}.id1.tmp could not be written; not changed`,
  })

  // statFile rejecting when fileExists is true, rejects, or absent -> <path> cannot be read
  const fStatErr = makeWorld()
  fStatErr.deps.statFile = async () => { throw new Error('EACCES') }
  fStatErr.deps.fileExists = async () => true
  expect(await addSource(linkPath, fStatErr.deps, { name: 'a', base_url: 'https://a.example.invalid/v1', model: 'm1' }))
    .toEqual({ error: `${linkPath} cannot be read` })
  fStatErr.deps.fileExists = async () => { throw new Error('EIO') }
  expect(await addSource(linkPath, fStatErr.deps, { name: 'a', base_url: 'https://a.example.invalid/v1', model: 'm1' }))
    .toEqual({ error: `${linkPath} cannot be read` })
  delete fStatErr.deps.fileExists
  expect(await addSource(linkPath, fStatErr.deps, { name: 'a', base_url: 'https://a.example.invalid/v1', model: 'm1' }))
    .toEqual({ error: `${linkPath} cannot be read` })
})

test('MUT-04 (D12): old .bak is removed before new .bak is written, refusal on unremovable .bak, and no direct write to target path', async () => {
  const initial = JSON.stringify({ endpoints: [{ name: 'a', base_url: 'https://a.example.invalid/v1', model: 'm1' }] }, null, 2) + '\n'
  const f = makeWorld()
  f.files.set(FILE, initial)
  f.files.set(FILE + '.bak', 'older-bak')
  const ops: string[] = []
  const origRm = f.deps.removeFile!
  const origWr = f.deps.writeFile
  f.deps.removeFile = async p => { ops.push('remove ' + p); return origRm(p) }
  f.deps.writeFile = async (p, t) => { ops.push('write ' + p); return origWr(p, t) }

  expect(await setSourcePriority(FILE, f.deps, 'a', 2)).toEqual({ ok: true })
  const rmIdx = ops.indexOf('remove ' + FILE + '.bak')
  const wrBakIdx = ops.indexOf('write ' + FILE + '.bak')
  expect(rmIdx).toBeGreaterThanOrEqual(0)
  expect(wrBakIdx).toBeGreaterThan(rmIdx)
  expect(ops.some(op => op === 'write ' + FILE)).toBe(false)

  // If removeFile(.bak) rejects while .bak still exists (or fileExists rejects/absent), refuse and keep old .bak
  for (const existsMode of ['true', 'reject', 'absent'] as const) {
    const fKeep = makeWorld()
    fKeep.files.set(FILE, initial)
    fKeep.files.set(FILE + '.bak', 'old-bak')
    fKeep.deps.removeFile = async p => {
      if (p.endsWith('.bak')) throw new Error('EPERM')
      fKeep.files.delete(p)
    }
    if (existsMode === 'reject') fKeep.deps.fileExists = async () => { throw new Error('EPERM') }
    else if (existsMode === 'absent') delete fKeep.deps.fileExists
    expect(await setSourcePriority(FILE, fKeep.deps, 'a', 9)).toEqual({
      error: `${FILE}.bak could not be written; not changed`,
    })
    expect(fKeep.files.get(FILE + '.bak')).toBe('old-bak')
    expect(tmpKeysOf(fKeep, FILE)).toEqual([])
  }

  // A refused write on a file with an old .bak leaves that .bak byte-identical
  const fRefused = makeWorld()
  fRefused.files.set(FILE, initial)
  fRefused.files.set(FILE + '.bak', 'keep-bak-bytes')
  const badRes = await editSource(FILE, fRefused.deps, 'a', { base_url: 'ftp://bad' })
  expect('error' in badRes && badRes.error).toContain('base_url')
  expect(fRefused.files.get(FILE)).toBe(initial)
  expect(fRefused.files.get(FILE + '.bak')).toBe('keep-bak-bytes')
})

test('MUT-04: readSourceEntries, sourcesTarget, resolveEndpointsFile agreement, configureName duplicate check, and no-op writes', async () => {
  const f = makeWorld()
  f.files.set(FILE, JSON.stringify({
    endpoints: [
      { name: 'default', base_url: 'https://d.example.invalid/v1', model: 'md' },
      { name: 'second', base_url: 'https://s.example.invalid/v1', model: 'ms', priority: 2 },
    ],
  }))

  const entries = await readSourceEntries(FILE, f.deps)
  expect('ok' in entries && entries.entries.map(e => e.name)).toEqual(['default', 'second'])

  const dupDefault = await readSourceEntries(FILE, f.deps, { configureName: 'default' })
  expect(dupDefault).toEqual({ error: 'two endpoints are named default' })

  f.files.set(FILE, '{ not json')
  expect(await readSourceEntries(FILE, f.deps)).toEqual(await listSources(FILE, f.deps))

  // sourcesTarget cases
  expect(sourcesTarget({ ...CFG, endpointsFile: '/abs/ep.json' }, '/c/mutualist/')).toEqual({ path: '/abs/ep.json' })
  expect(sourcesTarget({ ...CFG, endpointsFile: '' }, '/c/mutualist/')).toEqual({
    path: '/c/mutualist/endpoints.json',
    opts: { sharedDir: '/c/mutualist' },
  })
  expect(sourcesTarget({ ...CFG, endpointsFile: 'rel/ep.json' }, '/c/mutualist/')).toEqual({
    error: 'endpoints_file rel/ep.json: the path must be absolute',
  })
  expect(sourcesTarget({ ...CFG, endpointsFile: '' }, undefined, '/config')).toEqual({
    error: 'no endpoints file: set endpoints_file in /config, or set HOME so that the shared file can be used',
  })
  const neutralTarget = sourcesTarget({ ...CFG, endpointsFile: '' })
  expect(neutralTarget).toEqual({
    error: 'no endpoints file: set endpoints_file in settings, or set HOME so that the shared file can be used',
  })
  if ('error' in neutralTarget) noHostWords(neutralTarget.error)

  // Agreement with resolveEndpointsFile
  const ag = makeWorld()
  const sharedPath = '/c/mutualist/endpoints.json'
  ag.files.set(sharedPath, JSON.stringify({ endpoints: [] }))
  ag.deps.endpointsFileExists = async p => ag.files.has(p)
  for (const s of [
    { ...CFG, endpointsFile: '/custom/ep.json' },
    { ...CFG, endpointsFile: '' },
  ]) {
    const tgt = sourcesTarget(s, '/c/mutualist')
    const resolved = await resolveEndpointsFile(s, ag.deps, { configDir: '/c/mutualist' })
    expect('path' in tgt).toBe(true)
    if ('path' in tgt) {
      expect(tgt.path).toBe(resolved.path)
      expect(Boolean(tgt.opts?.sharedDir)).toBe(resolved.source === 'shared')
    }
  }

  // No-op writes do not write, .bak, or rename
  const fNoop = makeWorld()
  const noopContent = JSON.stringify({ endpoints: [{ name: 'a', base_url: 'https://a.example.invalid/v1', model: 'm1', priority: 5 }] }, null, 2) + '\n'
  fNoop.files.set(FILE, noopContent)
  let writesNoop = 0
  fNoop.deps.writeFile = async () => { writesNoop++ }
  expect(await setSourcePriority(FILE, fNoop.deps, 'a', 5)).toEqual({ ok: true })
  expect(writesNoop).toBe(0)
  expect(renamesOf(fNoop)).toEqual([])

  const fMissing = makeWorld()
  fMissing.deps.writeFile = async () => { writesNoop++ }
  expect(await setDefaultSource(FILE, fMissing.deps, null)).toEqual({ ok: true })
  expect(writesNoop).toBe(0)
  expect(renamesOf(fMissing)).toEqual([])
})

test('SA-3: mutateSources passes explicit mode 0o600 to deps.writeFile for .tmp and .bak', async () => {
  const f = makeWorld()
  f.files.set(FILE, JSON.stringify({
    endpoints: [{ name: 'a', base_url: 'https://a.example.invalid/v1', model: 'model-a' }],
  }))
  const seenModes: Array<{ path: string; mode: number | undefined }> = []
  const origWrite = f.deps.writeFile
  f.deps.writeFile = async (p, t, opts) => {
    seenModes.push({ path: p, mode: opts?.mode })
    return origWrite(p, t, opts)
  }

  expect(await setSourcePriority(FILE, f.deps, 'a', 9)).toEqual({ ok: true })
  expect(seenModes.length).toBe(2)
  expect(seenModes[0]!.path.endsWith('.tmp')).toBe(true)
  expect(seenModes[0]!.mode).toBe(0o600)
  expect(seenModes[1]!.path).toBe(FILE + '.bak')
  expect(seenModes[1]!.mode).toBe(0o600)
})
