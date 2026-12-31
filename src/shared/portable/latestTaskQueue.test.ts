import { describe, expect, it } from 'bun:test'

import {
  ignoreSupersededTaskError,
  LatestTaskQueue,
  settleTasksSequentially,
  SupersededTaskError
} from './latestTaskQueue'

function createDeferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

describe('latest task queue', () => {
  it('runs the active task and only the newest queued task during rapid replacement', async () => {
    const queue = new LatestTaskQueue()
    const active = createDeferred<number>()
    const executed: number[] = []

    const first = queue.run(async () => {
      executed.push(1)
      return active.promise
    })
    const replacements = Array.from({ length: 99 }, (_, index) => {
      const value = index + 2
      return queue.run(async () => {
        executed.push(value)
        return value
      })
    })
    const replacementResults = Promise.allSettled(replacements)

    expect(executed).toEqual([1])
    active.resolve(1)

    await expect(first).resolves.toBe(1)
    const results = await replacementResults
    expect(executed).toEqual([1, 100])
    expect(results.slice(0, -1).every((result) => result.status === 'rejected')).toBe(true)
    expect(
      results
        .slice(0, -1)
        .every((result) => result.status === 'rejected' && result.reason instanceof SupersededTaskError)
    ).toBe(true)
    expect(results.at(-1)).toEqual({ status: 'fulfilled', value: 100 })
  })

  it('drops the queued task when the owner releases the queue', async () => {
    const queue = new LatestTaskQueue()
    const active = createDeferred<number>()
    const first = queue.run(() => active.promise)
    const queued = queue.run(async () => 2)
    const queuedResult = queued.catch((error: unknown) => error)

    queue.dispose()
    active.resolve(1)

    await expect(first).resolves.toBe(1)
    await expect(queuedResult).resolves.toBeInstanceOf(SupersededTaskError)
  })

  it('consumes superseded control flow while preserving unexpected failures', async () => {
    const queue = new LatestTaskQueue()
    const active = createDeferred<number>()
    const first = queue.run(() => active.promise)
    const queued = queue.run(async () => 2).catch(ignoreSupersededTaskError)

    queue.cancelPending()
    active.resolve(1)

    await expect(first).resolves.toBe(1)
    await expect(queued).resolves.toBeUndefined()

    const unexpected = new Error('unexpected failure')
    await expect(Promise.reject(unexpected).catch(ignoreSupersededTaskError)).rejects.toBe(unexpected)
  })

  it('skips the remaining asset reads after the primary selection changes', async () => {
    let active = true
    const calls: string[] = []
    const before = createDeferred<number>()
    const pending = settleTasksSequentially(
      [
        () => {
          calls.push('before')
          return before.promise
        },
        async () => {
          calls.push('after')
          return 2
        }
      ],
      () => active
    )
    active = false
    before.resolve(1)
    await expect(pending).rejects.toBeInstanceOf(SupersededTaskError)
    expect(calls).toEqual(['before'])
  })

  it('settles paired binary previews without overlapping their large payloads', async () => {
    let activeTasks = 0
    let maximumActiveTasks = 0
    const task =
      (value: number, reject = false) =>
      async () => {
        activeTasks += 1
        maximumActiveTasks = Math.max(maximumActiveTasks, activeTasks)
        await Promise.resolve()
        activeTasks -= 1
        if (reject) throw new Error(`failed-${value}`)
        return value
      }

    const results = await settleTasksSequentially([task(1), task(2, true)])

    expect(maximumActiveTasks).toBe(1)
    expect(results[0]).toEqual({ status: 'fulfilled', value: 1 })
    expect(results[1]?.status).toBe('rejected')
  })

  it('recovers cleanly when a task throws synchronously before returning a promise', async () => {
    const queue = new LatestTaskQueue()
    await expect(
      queue.run(() => {
        throw new Error('sync boom')
      })
    ).rejects.toThrow('sync boom')

    await expect(queue.run(async () => 'recovered')).resolves.toBe('recovered')
  })
})
