import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'

const { waitForBridge } = await import(pathToFileURL(resolve('scripts/verify-electron-local.mjs')).href)

afterEach(() => vi.useRealTimers())

it('awaits the actual transfer attempt and status before allowing dismissal', async () => {
  const snapshots = [
    { attempt: 1, status: 'failed' },
    { attempt: 2, status: 'running' },
    { attempt: 2, status: 'failed' }
  ]
  const check = vi.fn(async () => {
    const task = snapshots.shift()
    return task?.attempt === 2 && task.status === 'failed'
  })
  await waitForBridge(check, 'retry')
  expect(check).toHaveBeenCalledTimes(3)
})

it('stops on a rejected IPC call instead of hiding the error', async () => {
  const check = vi.fn().mockRejectedValue(new Error('window gone'))
  await expect(waitForBridge(check, 'history')).rejects.toThrow('window gone')
  expect(check).toHaveBeenCalledTimes(1)
})

it.each(['false', 'pending'])('bounds %s bridge checks without overlapping calls', async mode => {
  vi.useFakeTimers()
  const check = vi.fn(() => mode === 'pending' ? new Promise(() => {}) : Promise.resolve(false))
  const failure = expect(waitForBridge(check, 'history', 120)).rejects.toThrow(/history/)
  await vi.advanceTimersByTimeAsync(120)
  await failure
  const count = check.mock.calls.length
  if (mode === 'pending') expect(count).toBe(1)
  else expect(count).toBeGreaterThan(1)
  await vi.advanceTimersByTimeAsync(500)
  expect(check).toHaveBeenCalledTimes(count)
  expect(vi.getTimerCount()).toBe(0)
})
