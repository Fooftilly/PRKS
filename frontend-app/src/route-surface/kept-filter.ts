import { readRouteSurface } from './lifecycle'

export interface KeptFilter {
  query: string
}

const kept = new WeakMap<object, KeptFilter & { hash: string }>()

/**
 * The collection filter text of one owner's route. A route painted again into
 * a fresh host, as after a bulk action or a reconnect, gets the same text back;
 * a different route in between starts empty.
 */
export function keptCollectionFilter(owner: object, canonicalHash: string): KeptFilter {
  const entry = kept.get(owner)
  if (entry && entry.hash === canonicalHash && readRouteSurface(owner)?.canonicalHash === canonicalHash) return entry
  const fresh = { hash: canonicalHash, query: '' }
  kept.set(owner, fresh)
  return fresh
}
