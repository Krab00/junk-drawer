import { DEFAULT_MAX_CONCURRENT, MAX_MAX_CONCURRENT, MIN_MAX_CONCURRENT } from './contract'

export interface AbortLikeSignal {
  readonly aborted: boolean
  addEventListener?: (type: 'abort', listener: () => void, options?: { once?: boolean }) => void
  removeEventListener?: (type: 'abort', listener: () => void) => void
}

export class SemaphoreAbortError extends Error {
  constructor(message = 'interrupted: the call was aborted while waiting for a concurrency slot') {
    super(message)
    this.name = 'SemaphoreAbortError'
  }
}

export function parseFiniteNumber(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    if (Number.isFinite(n)) return n
  }
  return undefined
}

export function normalizeMaxConcurrent(v: unknown): number {
  const n = parseFiniteNumber(v)
  if (n === undefined || n < MIN_MAX_CONCURRENT) return DEFAULT_MAX_CONCURRENT
  return Math.min(MAX_MAX_CONCURRENT, Math.floor(n))
}

export interface ConcurrencySemaphore {
  readonly limit: number
  readonly active: number
  readonly queued: number
  acquire(signal?: AbortLikeSignal): Promise<() => void>
}

// FIFO async semaphore limiting simultaneous Agent calls while preserving cancellation while queued.
export function createSemaphore(rawLimit: unknown): ConcurrencySemaphore {
  const limit = normalizeMaxConcurrent(rawLimit)
  let active = 0
  interface Waiter {
    resolve: (release: () => void) => void
    cleanup: () => void
    settled: boolean
  }
  const queue: Waiter[] = []

  const makeRelease = (): (() => void) => {
    let released = false
    return () => {
      if (released) return
      released = true
      while (queue.length > 0) {
        const next = queue.shift()!
        if (next.settled) continue
        next.settled = true
        next.cleanup()
        // Transfer the active slot directly to the FIFO waiter so no new caller can jump ahead or exceed limit.
        next.resolve(makeRelease())
        return
      }
      active = Math.max(0, active - 1)
    }
  }

  const acquire = (signal?: AbortLikeSignal): Promise<() => void> => {
    if (signal?.aborted) {
      return Promise.reject(new SemaphoreAbortError())
    }
    if (active < limit) {
      active++
      return Promise.resolve(makeRelease())
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        cleanup: () => {},
        settled: false,
      }
      const onAbort = () => {
        if (waiter.settled) return
        waiter.settled = true
        const idx = queue.indexOf(waiter)
        if (idx !== -1) queue.splice(idx, 1)
        waiter.cleanup()
        reject(new SemaphoreAbortError())
      }
      queue.push(waiter)
      if (signal?.addEventListener) {
        signal.addEventListener('abort', onAbort, { once: true })
        waiter.cleanup = () => {
          signal.removeEventListener?.('abort', onAbort)
        }
      }
    })
  }

  return {
    get limit() { return limit },
    get active() { return active },
    get queued() { return queue.length },
    acquire,
  }
}
