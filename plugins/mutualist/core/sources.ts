import type { Deps, Endpoint, FsStat, RunnerKind, Settings } from './contract'
import { effectiveRunner, NEUTRAL_SETTINGS_NAME, validateEndpointsDocument } from './endpoints'

export type SourceView = {
  name: string
  runner: RunnerKind
  model: string
  models?: string[]
  priority?: number
  default: boolean
  key: 'api_key' | 'api_key_file' | 'none'
  api_key_file?: string
}

export type SourceEntry = {
  name: string
  model: string
  base_url?: string
  runner?: RunnerKind
  api_key?: string
  api_key_file?: string
  priority?: number
  default?: boolean
  models?: string[]
  [field: string]: unknown
}

export type SourcePatch = { [field: string]: unknown }

export type SourceResult = { ok: true } | { error: string }

export type SourceOpts = { sharedDir?: string; configureName?: string }

const EMPTY_SETTINGS: Settings = { baseUrl: '', apiKey: '', model: '' }

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const findEntryIndex = (entries: unknown[], name: string): number =>
  entries.findIndex(e => isRecord(e) && e.name === name)

const normDir = (dir: string): string => dir.replace(/\/+$/, '') || '/'

const normOpts = (opts?: SourceOpts): SourceOpts | undefined => {
  if (!opts) return undefined
  if (opts.sharedDir === undefined || opts.sharedDir === '') return opts
  const sharedDir = normDir(opts.sharedDir)
  return sharedDir === opts.sharedDir ? opts : { ...opts, sharedDir }
}

const t12Text = (path: string): string =>
  `${path} is a symbolic link whose target cannot be resolved, or the host refused to check it; not changed`

const t13Text = (path: string): string =>
  `${path} was changed by another writer while this change was prepared; not changed. Run the command again.`

export function sourcesTarget(
  settings: Settings,
  configDir?: string,
  settingsName?: string,
): { path: string; opts?: SourceOpts } | { error: string } {
  if (settings.endpointsFile) {
    if (!settings.endpointsFile.startsWith('/')) {
      return { error: `endpoints_file ${settings.endpointsFile}: the path must be absolute` }
    }
    return { path: settings.endpointsFile }
  }
  if (configDir) {
    const dir = normDir(configDir)
    const path = (dir === '/' ? '' : dir) + '/endpoints.json'
    return { path, opts: { sharedDir: dir } }
  }
  return {
    error: `no endpoints file: set endpoints_file in ${settingsName ?? NEUTRAL_SETTINGS_NAME}, or set HOME so that the shared file can be used`,
  }
}

async function readSourceFile(
  filePath: string,
  deps: Deps,
  errorPath: string = filePath,
): Promise<{ exists: true; text: string } | { exists: false } | { error: string }> {
  try {
    const text = await deps.readFile(filePath)
    return { exists: true, text }
  } catch {
    if (!deps.fileExists) return { error: `${errorPath} cannot be read` }
    try {
      if (!(await deps.fileExists(filePath))) return { exists: false }
    } catch {
      return { error: `${errorPath} cannot be read` }
    }
    return { error: `${errorPath} cannot be read` }
  }
}

export async function readSourceEntries(
  path: string,
  deps: Deps,
  opts?: SourceOpts,
): Promise<{ ok: true; entries: Endpoint[] } | { error: string }> {
  const read = await readSourceFile(path, deps)
  if ('error' in read) return { error: read.error }
  if (!read.exists) return { ok: true, entries: [] }

  let data: unknown
  try {
    data = JSON.parse(read.text)
  } catch {
    return { error: `endpoints_file ${path} is not valid JSON` }
  }

  const doc = validateEndpointsDocument(data, 'endpoints_file ' + path, EMPTY_SETTINGS, normOpts(opts))
  if ('deny' in doc) return { error: doc.deny }
  return { ok: true, entries: doc.entries }
}

export async function listSources(
  path: string,
  deps: Deps,
  opts?: SourceOpts,
): Promise<{ ok: true; sources: SourceView[] } | { error: string }> {
  const res = await readSourceEntries(path, deps, opts)
  if ('error' in res) return res

  const sources: SourceView[] = res.entries.map(ep => ({
    name: ep.name,
    runner: effectiveRunner(ep),
    model: ep.model,
    ...(ep.models !== undefined ? { models: [...ep.models] } : {}),
    ...(ep.priority !== undefined ? { priority: ep.priority } : {}),
    default: ep.isDefault === true,
    key: ep.apiKey !== '' ? 'api_key' : ep.apiKeyFile !== undefined ? 'api_key_file' : 'none',
    ...(ep.apiKeyFile !== undefined ? { api_key_file: ep.apiKeyFile } : {}),
  }))
  return { ok: true, sources }
}

type TransformOutcome =
  | { error: string }
  | { unchanged: true }
  | { nextEntries: unknown[]; checkKeyFile?: string }

function clearDefaultMarks(entries: unknown[], keepIdx = -1): unknown[] {
  return entries.map((e, i) => {
    if (i === keepIdx || !isRecord(e)) return e
    if (!Object.prototype.hasOwnProperty.call(e, 'default')) return e
    const copy = { ...e }
    delete copy.default
    return copy
  })
}

async function cleanupTemp(deps: Deps, tmpPath: string): Promise<void> {
  if (!deps.removeFile) return
  try {
    await deps.removeFile(tmpPath)
  } catch { /* ignore */ }
}

async function mutateSources(
  path: string,
  deps: Deps,
  onMissing: { kind: 'init' } | { kind: 'noop' } | { kind: 'missing_entry'; name: string },
  transform: (rawList: unknown[]) => TransformOutcome,
  opts?: SourceOpts,
): Promise<SourceResult> {
  if (!deps.renameFile) {
    return { error: `${path}: this host cannot replace files; not changed` }
  }

  let filePath = path
  let step2Stat: FsStat | undefined
  if (deps.statFile) {
    try {
      const st = await deps.statFile(path, { resolve: true })
      if (st.isLink) {
        if (!st.realPath) return { error: t12Text(path) }
        filePath = st.realPath
      }
      step2Stat = st
    } catch {
      if (!deps.fileExists) return { error: `${path} cannot be read` }
      let exists = true
      try {
        exists = await deps.fileExists(path)
      } catch {
        return { error: `${path} cannot be read` }
      }
      if (exists) return { error: `${path} cannot be read` }
      filePath = path
    }
  }

  const read = await readSourceFile(filePath, deps, path)
  if ('error' in read) return { error: read.error }

  let parsedDoc: Record<string, unknown>
  if (!read.exists) {
    if (onMissing.kind === 'noop') return { ok: true }
    if (onMissing.kind === 'missing_entry') return { error: `no entry named ${onMissing.name}` }
    parsedDoc = { endpoints: [] }
  } else {
    let data: unknown
    try {
      data = JSON.parse(read.text)
    } catch {
      return { error: `${path} is not valid JSON; not changed` }
    }
    if (!isRecord(data) || !Array.isArray(data.endpoints)) {
      return { error: `${path}: expected { "endpoints": [ ... ] }; not changed` }
    }
    parsedDoc = data
  }

  const rawList = (parsedDoc.endpoints as unknown[]).slice()
  const tx = transform(rawList)
  if ('error' in tx) return { error: tx.error }
  if ('unchanged' in tx) return { ok: true }

  const docCopy: Record<string, unknown> = { ...parsedDoc, endpoints: tx.nextEntries }
  const validated = validateEndpointsDocument(docCopy, 'endpoints_file ' + path, EMPTY_SETTINGS, normOpts(opts))
  if ('deny' in validated) return { error: validated.deny }

  if (tx.checkKeyFile !== undefined) {
    if (!deps.fileExists) {
      return { error: `${path}: this host cannot check api_key_file; not changed` }
    }
    let keyExists = false
    try {
      keyExists = await deps.fileExists(tx.checkKeyFile)
    } catch {
      keyExists = false
    }
    if (!keyExists) {
      return { error: `api_key_file ${tx.checkKeyFile} does not exist` }
    }
  }

  const outText = JSON.stringify(docCopy, null, 2) + '\n'
  const tmpPath = `${filePath}.${deps.newId()}.tmp`
  try {
    await deps.writeFile(tmpPath, outText, { mode: 0o600 })
  } catch {
    return { error: `${tmpPath} could not be written; not changed` }
  }

  if (read.exists) {
    const bakPath = `${path}.bak`
    if (deps.removeFile) {
      let removeFailed = false
      try {
        await deps.removeFile(bakPath)
      } catch {
        removeFailed = true
      }
      if (removeFailed) {
        let stillThere = true
        if (deps.fileExists) {
          try {
            stillThere = await deps.fileExists(bakPath)
          } catch {
            stillThere = true
          }
        }
        if (stillThere) {
          await cleanupTemp(deps, tmpPath)
          return { error: `${bakPath} could not be written; not changed` }
        }
      }
    }
    try {
      await deps.writeFile(bakPath, read.text, { mode: 0o600 })
    } catch {
      await cleanupTemp(deps, tmpPath)
      return { error: `${bakPath} could not be written; not changed` }
    }
  }

  if (deps.statFile) {
    let stAfter: FsStat | undefined
    try {
      stAfter = await deps.statFile(path, { resolve: true })
    } catch {
      stAfter = undefined
    }
    const statChanged = step2Stat
      ? (!stAfter || stAfter.isLink !== step2Stat.isLink || stAfter.realPath !== step2Stat.realPath)
      : Boolean(stAfter)
    if (statChanged) {
      await cleanupTemp(deps, tmpPath)
      return { error: t13Text(path) }
    }
  }

  if (read.exists) {
    let reread: string | undefined
    let rereadFailed = false
    try {
      reread = await deps.readFile(filePath)
    } catch {
      rereadFailed = true
    }
    if (rereadFailed || reread !== read.text) {
      await cleanupTemp(deps, tmpPath)
      return { error: t13Text(path) }
    }
  } else if (deps.fileExists) {
    let existsNow = true
    try {
      existsNow = await deps.fileExists(filePath)
    } catch {
      existsNow = true
    }
    if (existsNow) {
      await cleanupTemp(deps, tmpPath)
      return { error: t13Text(path) }
    }
  }

  try {
    await deps.renameFile(tmpPath, filePath)
  } catch {
    await cleanupTemp(deps, tmpPath)
    return { error: `${path} could not be replaced; the earlier content is unchanged` }
  }

  return { ok: true }
}

export async function addSource(
  path: string,
  deps: Deps,
  entry: SourceEntry,
  opts?: SourceOpts,
): Promise<SourceResult> {
  return mutateSources(path, deps, { kind: 'init' }, rawList => {
    const isObj = isRecord(entry)
    const name = isObj ? entry.name : undefined
    if (name === 'default') {
      return { error: 'the name default is reserved for the Configure endpoint' }
    }
    if (typeof name === 'string' && name !== '' && findEntryIndex(rawList, name) !== -1) {
      return { error: `an entry named ${name} exists` }
    }
    const nextEntry = isObj ? { ...entry } : entry
    const baseList = isObj && nextEntry.default === true ? clearDefaultMarks(rawList) : rawList
    const checkKeyFile = isObj && typeof nextEntry.api_key_file === 'string' ? nextEntry.api_key_file : undefined
    return { nextEntries: [...baseList, nextEntry], checkKeyFile }
  }, opts)
}

export async function editSource(
  path: string,
  deps: Deps,
  name: string,
  patch: SourcePatch,
  opts?: SourceOpts,
): Promise<SourceResult> {
  return mutateSources(path, deps, { kind: 'missing_entry', name }, rawList => {
    const idx = findEntryIndex(rawList, name)
    if (idx === -1) return { error: `no entry named ${name}` }
    if (Object.prototype.hasOwnProperty.call(patch, 'name')) {
      return { error: 'an entry cannot be renamed (conversations pin endpoints by name); remove it and add a new one' }
    }
    const current = rawList[idx] as Record<string, unknown>
    const updated: Record<string, unknown> = { ...current }
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) delete updated[k]
      else if (v !== undefined) updated[k] = v
    }
    const baseList = patch.default === true ? clearDefaultMarks(rawList, idx) : rawList
    const oldKeyFile = current.api_key_file
    const newKeyFile = updated.api_key_file
    const checkKeyFile = typeof newKeyFile === 'string' && newKeyFile !== oldKeyFile ? newKeyFile : undefined
    return {
      nextEntries: baseList.map((e, i) => (i === idx ? updated : e)),
      checkKeyFile,
    }
  }, opts)
}

export async function removeSource(
  path: string,
  deps: Deps,
  name: string,
  opts?: SourceOpts,
): Promise<SourceResult> {
  return mutateSources(path, deps, { kind: 'missing_entry', name }, rawList => {
    const idx = findEntryIndex(rawList, name)
    if (idx === -1) return { error: `no entry named ${name}` }
    return { nextEntries: rawList.filter((_, i) => i !== idx) }
  }, opts)
}

export async function setDefaultSource(
  path: string,
  deps: Deps,
  name: string | null,
  opts?: SourceOpts,
): Promise<SourceResult> {
  return mutateSources(
    path,
    deps,
    name === null ? { kind: 'noop' } : { kind: 'missing_entry', name },
    rawList => {
      if (name === null) {
        if (!rawList.some(e => isRecord(e) && e.default === true)) return { unchanged: true }
        return { nextEntries: clearDefaultMarks(rawList) }
      }
      const idx = findEntryIndex(rawList, name)
      if (idx === -1) return { error: `no entry named ${name}` }
      if (
        isRecord(rawList[idx]) &&
        rawList[idx].default === true &&
        rawList.every((e, i) => i === idx || !isRecord(e) || e.default !== true)
      ) {
        return { unchanged: true }
      }
      return {
        nextEntries: rawList.map((e, i) => {
          if (!isRecord(e)) return e
          const c = { ...e }
          if (i === idx) c.default = true
          else delete c.default
          return c
        }),
      }
    },
    opts,
  )
}

export async function setSourcePriority(
  path: string,
  deps: Deps,
  name: string,
  priority: number | null,
  opts?: SourceOpts,
): Promise<SourceResult> {
  return mutateSources(path, deps, { kind: 'missing_entry', name }, rawList => {
    const idx = findEntryIndex(rawList, name)
    if (idx === -1) return { error: `no entry named ${name}` }
    const current = rawList[idx] as Record<string, unknown>
    const curPriority = current.priority
    if ((priority === null && curPriority === undefined) || (priority !== null && curPriority === priority)) {
      return { unchanged: true }
    }
    const updated = { ...current }
    if (priority === null) delete updated.priority
    else updated.priority = priority
    return { nextEntries: rawList.map((e, i) => (i === idx ? updated : e)) }
  }, opts)
}
