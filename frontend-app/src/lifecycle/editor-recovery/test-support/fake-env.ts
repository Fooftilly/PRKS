/**
 * Fake Web Locks and BroadcastChannel for identity tests. One `browser`
 * models one origin: locks and channels are shared by every page created from it.
 */
import type { EmergencyStorage } from '../emergency'
import { recoveryNames } from '../schema'
import type { ChannelLike, LockManagerLike } from '../identity'

/** One signed-in browser scope's recovery names, for tests that do not exercise scoping. */
export const TEST_NAMES = recoveryNames('IN-test.LIB-test.U-test')

export function createFakeBrowser() {
  const held = new Map<string, string>()
  const channels = new Set<ChannelLike & { page: string }>()

  function locksFor(page: string): LockManagerLike & { releaseAll(): void } {
    const mine = new Set<string>()
    return {
      request(name, options, callback) {
        return new Promise((resolve) => {
          setTimeout(() => {
            if (held.has(name)) {
              if (!options.ifAvailable) throw new Error('fake locks only model ifAvailable')
              resolve(callback(null))
              return
            }
            held.set(name, page)
            mine.add(name)
            void Promise.resolve(callback({ name })).then(() => {
              held.delete(name)
              mine.delete(name)
              resolve(undefined)
            })
          }, 0)
        })
      },
      query() {
        return Promise.resolve({ held: [...held.keys()].map((name) => ({ name })) })
      },
      // Models page unload: the browser drops every lock the page held.
      releaseAll() {
        for (const name of mine) held.delete(name)
        mine.clear()
      },
    }
  }

  function channelFor(page: string): (name: string) => ChannelLike {
    return () => {
      const channel: ChannelLike & { page: string } = {
        page,
        onmessage: null,
        postMessage(message) {
          const data = structuredClone(message)
          for (const other of channels) {
            if (other === channel) continue
            // Before every timer that is due, so a busy machine never outruns an answer.
            queueMicrotask(() => other.onmessage?.({ data }))
          }
        },
        close() {
          channels.delete(channel)
        },
      }
      channels.add(channel)
      return channel
    }
  }

  function sessionStorageWith(initial: Record<string, string> = {}) {
    const values = new Map(Object.entries(initial))
    return {
      getItem: (key: string) => (values.has(key) ? (values.get(key) as string) : null),
      setItem: (key: string, value: string) => {
        values.set(key, value)
      },
      removeItem: (key: string) => {
        values.delete(key)
      },
      key: (index: number) => [...values.keys()][index] ?? null,
      get length() {
        return values.size
      },
      values,
    }
  }

  return { held, locksFor, channelFor, sessionStorageWith }
}

/** An in-memory localStorage for the emergency entries and closed-page records. */
export function memoryStorage(): EmergencyStorage & { map: Map<string, string> } {
  const map = new Map<string, string>()
  return {
    map,
    get length() {
      return map.size
    },
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  }
}
/** The Library epoch test runtimes load (#629). */
export const TEST_EPOCH = '1'
