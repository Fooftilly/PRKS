import { flushPromises } from '@vue/test-utils'
import { effectScope, ref, shallowRef } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useLibraryEmpty } from './use-library-empty'

afterEach(() => { vi.unstubAllGlobals() })

function library(read: () => Promise<unknown>): void {
  vi.stubGlobal('prksOfflineRecentlyAddedFetch', read)
  vi.stubGlobal('prksResolveOfflineRecentlyAdded', (answer: unknown) => answer)
}

describe('useLibraryEmpty', () => {
  it.each([
    ['no file', async () => [], true],
    ['a file', async () => [{ id: 'W1' }], false],
    ['no copy on this device', async () => null, false],
    ['a failed read', async () => { throw new Error('no answer') }, false],
  ])('knows a library with %s', async (_name, read, expected) => {
    library(read)
    const empty = effectScope().run(() => useLibraryEmpty(() => true, () => null))!
    await flushPromises()
    expect(empty.value).toBe(expected)
  })

  it('reads only when it is asked, and forgets a late answer', async () => {
    let finish: (rows: unknown[]) => void = () => {}
    const read = vi.fn(() => new Promise((resolve) => { finish = resolve }))
    library(read)
    const asked = ref(false)
    const empty = effectScope().run(() => useLibraryEmpty(() => asked.value, () => null))!
    expect(read).not.toHaveBeenCalled()
    asked.value = true
    await flushPromises()
    expect(empty.value).toBeNull()
    asked.value = false
    await flushPromises()
    finish([])
    await flushPromises()
    expect(empty.value).toBeNull()
  })

  it('reads again when the page has fresh data, and keeps the text meanwhile', async () => {
    let files: unknown[] = []
    library(async () => files)
    const folders = shallowRef<unknown[]>([])
    const empty = effectScope().run(() => useLibraryEmpty(() => !folders.value.length, () => folders.value))!
    await flushPromises()
    expect(empty.value).toBe(true)
    files = [{ id: 'W1' }]
    folders.value = []
    expect(empty.value).toBe(true)
    await flushPromises()
    expect(empty.value).toBe(false)
  })
})
