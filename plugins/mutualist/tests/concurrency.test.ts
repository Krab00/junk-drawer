import { expect, test } from 'claude-code/testing'
import { createSemaphore, normalizeMaxConcurrent, SemaphoreAbortError } from '../core/concurrency'
import { DEFAULT_MAX_CONCURRENT, MAX_MAX_CONCURRENT } from '../core/contract'

const flushMicrotasks = async (n = 8) => {
  for (let i = 0; i < n; i++) await Promise.resolve()
}

test('normalizeMaxConcurrent enforces integer 1..64 with default 8', () => {
  expect(normalizeMaxConcurrent(undefined)).toBe(DEFAULT_MAX_CONCURRENT)
  expect(normalizeMaxConcurrent(1)).toBe(1)
  expect(normalizeMaxConcurrent(4)).toBe(4)
  expect(normalizeMaxConcurrent(8)).toBe(8)
  expect(normalizeMaxConcurrent(12)).toBe(12)
  expect(normalizeMaxConcurrent(64)).toBe(MAX_MAX_CONCURRENT)
  expect(normalizeMaxConcurrent(' 12 ')).toBe(12)
  expect(normalizeMaxConcurrent(7.9)).toBe(7)
  expect(normalizeMaxConcurrent(120)).toBe(64)
  expect(normalizeMaxConcurrent(0)).toBe(8)
  expect(normalizeMaxConcurrent(-3)).toBe(8)
  expect(normalizeMaxConcurrent('abc')).toBe(8)
})

test('createSemaphore permits up to limit concurrent holders and dispatches excess waiters in FIFO order', async () => {
  const sem = createSemaphore(4)
  expect(sem.limit).toBe(4)

  const entered: number[] = []
  const releases: Array<() => void> = []
  let active = 0
  let peak = 0

  const tasks = Array.from({ length: 12 }, (_, idx) => (async () => {
    const release = await sem.acquire()
    active++
    peak = Math.max(peak, active)
    entered.push(idx)
    await new Promise<void>(resolve => {
      releases.push(() => {
        active--
        release()
        resolve()
      })
    })
  })())

  await flushMicrotasks()
  expect(peak).toBe(4)
  expect(sem.active).toBe(4)
  expect(sem.queued).toBe(8)
  expect(entered).toEqual([0, 1, 2, 3])

  // Release first 4 -> next 4 enter in FIFO order
  for (let i = 0; i < 4; i++) releases.shift()!()
  await flushMicrotasks()
  expect(peak).toBe(4)
  expect(sem.active).toBe(4)
  expect(sem.queued).toBe(4)
  expect(entered).toEqual([0, 1, 2, 3, 4, 5, 6, 7])

  // Release remaining waves
  for (let i = 0; i < 4; i++) releases.shift()!()
  await flushMicrotasks()
  expect(sem.active).toBe(4)
  expect(sem.queued).toBe(0)
  expect(entered).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])

  for (let i = 0; i < 4; i++) releases.shift()!()
  await Promise.all(tasks)
  expect(sem.active).toBe(0)
  expect(sem.queued).toBe(0)
  expect(peak).toBe(4)
})

test('createSemaphore supports 12 and 64 simultaneous holders', async () => {
  for (const limit of [12, 64]) {
    const sem = createSemaphore(limit)
    const releases: Array<() => void> = []
    for (let i = 0; i < limit; i++) {
      releases.push(await sem.acquire())
    }
    expect(sem.active).toBe(limit)
    expect(sem.queued).toBe(0)
    for (const rel of releases) rel()
    expect(sem.active).toBe(0)
  }
})

test('createSemaphore handles pre-aborted and queued-aborted signals without leaking slots', async () => {
  const sem = createSemaphore(2)

  // Already aborted before acquire: never takes a slot
  const preAc = new AbortController()
  preAc.abort()
  let preErr: unknown
  try {
    await sem.acquire(preAc.signal)
  } catch (err) {
    preErr = err
  }
  expect(preErr instanceof SemaphoreAbortError).toBe(true)
  expect(sem.active).toBe(0)
  expect(sem.queued).toBe(0)

  // Hold both slots
  const r1 = await sem.acquire()
  const r2 = await sem.acquire()
  expect(sem.active).toBe(2)

  // Queue 3rd (aborted while queued) and 4th (stays queued)
  const ac3 = new AbortController()
  let q3Err: unknown
  const p3 = sem.acquire(ac3.signal).catch(err => { q3Err = err })
  let q4Acquired = false
  let r4: (() => void) | undefined
  const p4 = sem.acquire().then(rel => {
    q4Acquired = true
    r4 = rel
  })

  expect(sem.queued).toBe(2)
  ac3.abort()
  await p3
  expect(q3Err instanceof SemaphoreAbortError).toBe(true)
  expect(sem.active).toBe(2)
  expect(sem.queued).toBe(1)
  expect(q4Acquired).toBe(false)

  // Releasing r1 passes slot straight to 4th waiter; double release is a safe no-op
  r1()
  r1()
  await p4
  expect(q4Acquired).toBe(true)
  expect(sem.active).toBe(2)
  expect(sem.queued).toBe(0)

  r2()
  r4!()
  expect(sem.active).toBe(0)

  // Subsequent 2 acquires both succeed simultaneously, proving zero slot leak
  const a = await sem.acquire()
  const b = await sem.acquire()
  expect(sem.active).toBe(2)
  a()
  b()
  expect(sem.active).toBe(0)
})

test('createSemaphore works with minimal signal objects lacking addEventListener', async () => {
  const sem = createSemaphore(1)
  const r1 = await sem.acquire()
  const minSig = { aborted: false }
  let r2: (() => void) | undefined
  const p2 = sem.acquire(minSig).then(rel => { r2 = rel })
  minSig.aborted = true
  r1()
  await p2
  expect(typeof r2).toBe('function')
  expect(minSig.aborted).toBe(true)
  r2!()
  expect(sem.active).toBe(0)
})
