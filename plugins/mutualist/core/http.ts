import type { AssistantMessage, ChatRequest, Config, Deps } from './contract'

// Wait before retry number attempt + 1 (attempt counts from 0): Retry-After seconds when given, else exponential.
export function backoffMs(attempt: number, retryAfter: string | undefined): number {
  throw new Error('not implemented')
}

// POST <baseUrl>/chat/completions with retry and backoff. Never throws; an error text never holds config.apiKey.
// Returns { error } when the signal is aborted before an attempt.
export async function requestCompletion(
  config: Config,
  body: ChatRequest,
  deps: Deps,
): Promise<{ message: AssistantMessage } | { error: string }> {
  throw new Error('not implemented')
}
