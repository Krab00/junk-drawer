import type { Deps, RunnerKind, Settings } from './contract'
import { effectiveRunner, validateEndpointsDocument } from './endpoints'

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

const EMPTY_SETTINGS: Settings = { baseUrl: '', apiKey: '', model: '' }

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const findEntryIndex = (entries: unknown[], name: string): number =>
  entries.findIndex(e => isRecord(e) && e.name === name)

async function readSourceFile(
  path: string,
  deps: Deps,
): Promise<{ exists: true; text: string } | { exists: false } | { error: string }> {
  try {
    const text = await deps.readFile(path)
    return { exists: true, text }
  } catch {
    if (!deps.fileExists) return { error: `${path} cannot be read` }
    try {
      if (!(await deps.fileExists(path))) return { exists: false }
    } catch {
      return { error: `${path} cannot be read` }
    }
    return { error: `${path} cannot be read` }
  }
}

export async function listSources(
  path: string,
  deps: Deps,
): Promise<{ ok: true; sources: SourceView[] } | { error: string }> {
  const read = await readSourceFile(path, deps)
  if ('error' in read) return { error: read.error }
  if (!read.exists) return { ok: true, sources: [] }

  let data: unknown
  try {
    data = JSON.parse(read.text)
  } catch {
    return { error: `endpoints_file ${path} is not valid JSON` }
  }

  const doc = validateEndpointsDocument(data, 'endpoints_file ' + path, EMPTY_SETTINGS)
  if ('deny' in doc) return { error: doc.deny }

  const sources: SourceView[] = doc.entries.map(ep => ({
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

async function mutateSources(
  path: string,
  deps: Deps,
  onMissing: { kind: 'init' } | { kind: 'noop' } | { kind: 'missing_entry'; name: string },
  transform: (rawList: unknown[]) => TransformOutcome,
): Promise<SourceResult> {
  if (!deps.renameFile) {
    return { error: `${path}: this host cannot replace files; not changed` }
  }

  const read = await readSourceFile(path, deps)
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
  const validated = validateEndpointsDocument(docCopy, 'endpoints_file ' + path, EMPTY_SETTINGS)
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
  const tmpPath = `${path}.${deps.newId()}.tmp`
  try {
    await deps.writeFile(tmpPath, outText)
  } catch {
    return { error: `${tmpPath} could not be written; not changed` }
  }

  if (read.exists) {
    const bakPath = `${path}.bak`
    try {
      await deps.writeFile(bakPath, read.text)
    } catch {
      if (deps.removeFile) {
        try { await deps.removeFile(tmpPath) } catch { /* ignore */ }
      }
      return { error: `${bakPath} could not be written; not changed` }
    }
  }

  try {
    await deps.renameFile(tmpPath, path)
  } catch {
    if (deps.removeFile) {
      try { await deps.removeFile(tmpPath) } catch { /* ignore */ }
    }
    return { error: `${path} could not be replaced; the earlier content is unchanged` }
  }

  return { ok: true }
}

export async function addSource(
  path: string,
  deps: Deps,
  entry: SourceEntry,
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
    const checkKeyFile = isObj && typeof nextEntry.api_key_file === 'string' ? nextEntry.api_key_file : undefined
    return { nextEntries: [...rawList, nextEntry], checkKeyFile }
  })
}

export async function editSource(
  path: string,
  deps: Deps,
  name: string,
  patch: SourcePatch,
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
    const oldKeyFile = current.api_key_file
    const newKeyFile = updated.api_key_file
    const checkKeyFile = typeof newKeyFile === 'string' && newKeyFile !== oldKeyFile ? newKeyFile : undefined
    return {
      nextEntries: rawList.map((e, i) => (i === idx ? updated : e)),
      checkKeyFile,
    }
  })
}

export async function removeSource(
  path: string,
  deps: Deps,
  name: string,
): Promise<SourceResult> {
  return mutateSources(path, deps, { kind: 'missing_entry', name }, rawList => {
    const idx = findEntryIndex(rawList, name)
    if (idx === -1) return { error: `no entry named ${name}` }
    return { nextEntries: rawList.filter((_, i) => i !== idx) }
  })
}

export async function setDefaultSource(
  path: string,
  deps: Deps,
  name: string | null,
): Promise<SourceResult> {
  return mutateSources(
    path,
    deps,
    name === null ? { kind: 'noop' } : { kind: 'missing_entry', name },
    rawList => {
      if (name === null) {
        if (!rawList.some(e => isRecord(e) && e.default === true)) return { unchanged: true }
        return {
          nextEntries: rawList.map(e => {
            if (!isRecord(e)) return e
            const c = { ...e }
            delete c.default
            return c
          }),
        }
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
  )
}

export async function setSourcePriority(
  path: string,
  deps: Deps,
  name: string,
  priority: number | null,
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
  })
}
