/**
 * Values in localStorage that belong to one account and one Library epoch.
 * They are named `<prefix><scope key>:<name>`, so a removal of the account's
 * data finds them. Every use fails quietly: the server keeps what matters.
 */
export interface AccountStorage {
  /** The account whose data this page shows; null without one. */
  key(): string | null
  epoch(): string
  read(name: string): unknown
  /** False when the browser did not keep it. */
  write(name: string, value: object): boolean
  remove(name: string): void
  /** The names that the account has here, of every epoch. */
  names(): string[]
  /** What a removal of the data of `key` deletes. */
  storedNames(key: string): { prefixes: string[] }
}

export function accountStorage(target: Window, prefix: string): AccountStorage {
  /** Each account's removal count when this page first knew the account. */
  const started = new Map<string, number | null | undefined>()
  const epoch = () => target.prksBrowserScope?.pageEpoch?.() ?? ''
  /** Another tab can remove the account's data before this page hears that the session ended. */
  const removed = (key: string) => target.prksScopeRemovalGeneration?.(key) !== started.get(key)
  const nameOf = (key: string, name: string) => `${prefix}${key}:${name}`

  function key(): string | null {
    const named = (target.prksBrowserScope?.current?.() as { key?: unknown } | null | undefined)?.key
    const value = typeof named === 'string' ? named : null
    if (value && !started.has(value)) started.set(value, target.prksScopeRemovalGeneration?.(value))
    return value
  }

  return {
    key,
    epoch,
    read(name) {
      const account = key()
      try {
        const value = account ? JSON.parse(target.localStorage.getItem(nameOf(account, name)) ?? 'null') as unknown : null
        // A restored Library takes nothing from before.
        return (value as { epoch?: unknown } | null)?.epoch === epoch() ? value : null
      } catch {
        return null
      }
    },
    write(name, value) {
      const account = key()
      if (!account || removed(account)) return false
      try {
        target.localStorage.setItem(nameOf(account, name), JSON.stringify({ ...value, epoch: epoch() }))
        if (removed(account)) target.localStorage.removeItem(nameOf(account, name))
        return true
      } catch {
        return false // Storage is full or denied.
      }
    },
    remove(name) {
      const account = key()
      try {
        if (account) target.localStorage.removeItem(nameOf(account, name))
      } catch {
        // Storage is denied, so it holds nothing.
      }
    },
    names() {
      const account = key()
      if (!account) return []
      const start = nameOf(account, '')
      try {
        return Object.keys(target.localStorage).filter((name) => name.startsWith(start)).map((name) => name.slice(start.length))
      } catch {
        return []
      }
    },
    storedNames: (account) => ({ prefixes: [nameOf(account, '')] }),
  }
}

/** Marks one stored version. Reading also works on a page that is not secure, which has no `randomUUID`. */
export const newStamp = (): string => crypto.getRandomValues(new Uint32Array(4)).join('-')
