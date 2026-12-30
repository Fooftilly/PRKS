import type { BackupEntry, EntryKind } from '../../api/backups'
import { formatters, t, type MessageKey } from '../../i18n'

export const KIND_ICONS: Record<EntryKind, string> = {
  work: 'file-text', folder: 'folder', playlist: 'clapperboard', person: 'user', person_group: 'users',
  concept: 'network', position: 'flag', argument: 'messages-square', project: 'telescope', note: 'notebook-pen', tag: 'tag',
}

const KIND_NAMES = {
  work: 'settings.bringBack.kind.work', folder: 'settings.bringBack.kind.folder',
  playlist: 'settings.bringBack.kind.playlist', person: 'settings.bringBack.kind.person',
  person_group: 'settings.bringBack.kind.personGroup', concept: 'settings.bringBack.kind.concept',
  position: 'settings.bringBack.kind.position', argument: 'settings.bringBack.kind.argument',
  project: 'settings.bringBack.kind.project', note: 'settings.bringBack.kind.note',
  tag: 'settings.bringBack.kind.tag',
} as const satisfies Record<EntryKind, MessageKey>

const COUNTS: Record<EntryKind, (count: number) => string> = {
  work: (count) => t('settings.bringBack.count.work', { count }),
  folder: (count) => t('settings.bringBack.count.folder', { count }),
  playlist: (count) => t('settings.bringBack.count.playlist', { count }),
  person: (count) => t('settings.bringBack.count.person', { count }),
  person_group: (count) => t('settings.bringBack.count.personGroup', { count }),
  concept: (count) => t('settings.bringBack.count.concept', { count }),
  position: (count) => t('settings.bringBack.count.position', { count }),
  argument: (count) => t('settings.bringBack.count.argument', { count }),
  project: (count) => t('settings.bringBack.count.project', { count }),
  note: (count) => t('settings.bringBack.count.note', { count }),
  tag: (count) => t('settings.bringBack.count.tag', { count }),
}
const KINDS = Object.keys(COUNTS) as EntryKind[]

const STATES = {
  missing: 'settings.bringBack.state.missing', same: 'settings.bringBack.state.same',
  older: 'settings.bringBack.state.older', newer: 'settings.bringBack.state.newer',
  merged: 'settings.bringBack.state.merged', name_taken: 'settings.bringBack.state.nameTaken',
} as const satisfies Record<BackupEntry['state'], MessageKey>

export const kindName = (kind: EntryKind): string => t(KIND_NAMES[kind])
export const stateName = (state: BackupEntry['state']): string => t(STATES[state])
export const entryKey = ({ kind, id }: Pick<BackupEntry, 'kind' | 'id'>): string => `${kind}:${id}`

export function byKindAndTitle(entries: readonly BackupEntry[]): BackupEntry[] {
  const { compare } = new Intl.Collator(undefined, { numeric: true })
  return [...entries].sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || compare(a.title, b.title))
}

/** "2 files, 1 folder and 3 tags", without the kinds that have none. */
export function countsText(counts: Partial<Record<EntryKind, number>>): string {
  return formatters().list(KINDS.flatMap((kind) => (counts[kind] ? [COUNTS[kind](counts[kind])] : [])))
}

export function countKinds(entries: Iterable<Pick<BackupEntry, 'kind'>>): Partial<Record<EntryKind, number>> {
  const counts: Partial<Record<EntryKind, number>> = {}
  for (const { kind } of entries) counts[kind] = (counts[kind] ?? 0) + 1
  return counts
}

/** What comes back with `chosen`: the missing entries they need, and those these need, without `chosen`. */
export function neededBy(chosen: readonly BackupEntry[], entries: ReadonlyMap<string, BackupEntry>): BackupEntry[] {
  const seen = new Set(chosen.map(entryKey))
  const waiting = [...chosen]
  const found: BackupEntry[] = []
  for (let entry = waiting.pop(); entry; entry = waiting.pop()) {
    for (const need of entry.needs) {
      const other = entries.get(entryKey(need))
      if (!other || seen.has(entryKey(other))) continue
      seen.add(entryKey(other))
      found.push(other)
      waiting.push(other)
    }
  }
  return found
}
