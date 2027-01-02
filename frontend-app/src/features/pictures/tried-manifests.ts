import { accountStorage } from '../../api/account-storage'

const STORE_PREFIX = 'prks.triedManifests.v1:'
const LIST = 'tried'
const MOST = 50
/** In the address itself, or in one that it holds in its query. */
const WITH_ACCOUNT = /(?:^|\/\/|%2F%2F)[^/?#]*@/i

const storage = accountStorage(window, STORE_PREFIX)
/** For a browser that keeps nothing. */
const here = new Map<string, string>()

function kept(): [string, string][] {
  const list = (storage.read(LIST) as { manifests?: unknown } | null)?.manifests
  return Array.isArray(list) ? list.filter((one): one is [string, string] => Array.isArray(one) && one.length === 2 && one.every((part) => typeof part === 'string')) : []
}

function keep(workId: string, manifest: string | null): void {
  const before = kept()
  const others = before.filter(([id]) => id !== workId)
  if (manifest === null && others.length === before.length) return
  storage.write(LIST, { manifests: manifest === null ? others : [...others, [workId, manifest]].slice(-MOST) })
}

/** The manifest of each new file that got no pages from it, so that its page can offer the address again, also after a reload. */
export const triedManifests = {
  get: (workId: string): string | undefined => here.get(workId) ?? kept().find(([id]) => id === workId)?.[1],
  has: (workId: string): boolean => triedManifests.get(workId) !== undefined,
  /** An address that holds a user name or a password is not kept: the server refuses it. */
  set(workId: string, manifest: string): void {
    if (WITH_ACCOUNT.test(manifest)) return triedManifests.delete(workId)
    here.set(workId, manifest)
    keep(workId, manifest)
  },
  delete(workId: string): void {
    here.delete(workId)
    keep(workId, null)
  },
}

/** A removal of the account's data in this browser asks for the names. */
export function registerTriedManifests(target: Window): void {
  target.prksTriedManifestStoredNames = storage.storedNames
}
