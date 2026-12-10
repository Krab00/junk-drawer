import { ID_PATTERN, MAX_BODY_BYTES, MAX_TOOL_OUTPUT_CHARS } from './contract'
import type { ChatRequest, Deps, History } from './contract'

// PLACEHOLDER (slice B replaces every body in this file).

export function historyPath(dataDir: string, id: string): string {
  return dataDir + '/conversations/' + id + '.json'
}

// An id that fails ID_PATTERN: { deny } with no fs call. A missing file: { deny } (unknown id).
export async function loadHistory(deps: Deps, id: string): Promise<{ history: History } | { deny: string }> {
  if (!ID_PATTERN.test(id)) return { deny: 'invalid mutualist_id' }
  try {
    return { history: JSON.parse(await deps.readFile(historyPath(deps.dataDir, id))) as History }
  } catch {
    return { deny: 'unknown mutualist_id ' + id }
  }
}

// Writes the history; every occurrence of secret (when non-empty) is replaced before the write.
export async function saveHistory(deps: Deps, id: string, history: History, secret: string): Promise<void> {
  await deps.writeFile(historyPath(deps.dataDir, id), JSON.stringify(history))
}

// Text longer than max is cut to max characters plus a marker that states the cut.
export function truncateToolOutput(text: string, max: number = MAX_TOOL_OUTPUT_CHARS): string {
  return text
}

// Replaces the oldest role:tool contents by a short marker until JSON.stringify(body) is at most limit UTF-8 bytes.
// Returns a new request (the input is not mutated), or null when it cannot fit.
export function trimToFit(body: ChatRequest, limit: number = MAX_BODY_BYTES): ChatRequest | null {
  return body
}
