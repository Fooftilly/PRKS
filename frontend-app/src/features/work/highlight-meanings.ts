/**
 * What the highlight colors of this Library mean (#2259). An owner changes the
 * list in Settings. This browser keeps a copy for a start without a
 * connection, with the color that this account used last on this device.
 */
import { computed, ref, shallowRef, watch, type ComputedRef } from 'vue'
import type { AppSettings, HighlightMeaning } from '../../api/generated/openapi'
import { t, type PlainMessageKey } from '../../i18n'

export type { HighlightMeaning }
export type HighlightColor = HighlightMeaning['color']
export type HighlightIcon = HighlightMeaning['icon']

/** A meaning with the name that the reader sees. */
export type NamedMeaning = Readonly<HighlightMeaning>

/** The highlight colors as the PDF reader takes them. */
export interface HighlightChoice {
  read: () => readonly NamedMeaning[]
  chosen: () => string
  choose: (id: string) => void
  subscribe: (listener: () => void) => () => void
}

export const MAX_MEANINGS = 8
export const MEANING_NAME_MAX = 40

export const HIGHLIGHT_COLORS = {
  '#ffcd45': 'highlights.color.yellow',
  '#86efac': 'highlights.color.green',
  '#93c5fd': 'highlights.color.blue',
  '#f9a8d4': 'highlights.color.pink',
  '#fdba74': 'highlights.color.orange',
  '#c4b5fd': 'highlights.color.purple',
  '#5eead4': 'highlights.color.teal',
  '#fca5a5': 'highlights.color.red',
  '#d9f99d': 'highlights.color.lime',
  '#cbd5e1': 'highlights.color.gray',
} as const satisfies Record<HighlightColor, PlainMessageKey>

export const HIGHLIGHT_ICONS = {
  flag: 'highlights.icon.flag',
  check: 'highlights.icon.check',
  'align-left': 'highlights.icon.lines',
  'circle-help': 'highlights.icon.question',
  lightbulb: 'highlights.icon.lightbulb',
  star: 'highlights.icon.star',
  'triangle-alert': 'highlights.icon.warning',
  quote: 'highlights.icon.quote',
  bookmark: 'highlights.icon.bookmark',
  'message-square': 'highlights.icon.comment',
  link: 'highlights.icon.link',
  x: 'highlights.icon.cross',
} as const satisfies Record<HighlightIcon, PlainMessageKey>

const STANDARD_NAMES: Readonly<Record<string, PlainMessageKey>> = {
  claim: 'highlights.standard.claim',
  evidence: 'highlights.standard.evidence',
  definition: 'highlights.standard.definition',
  question: 'highlights.standard.question',
}

/** The list of a Library that changed nothing, as `backend/domain/settings/highlight_meanings.py` has it. */
const STANDARD: readonly HighlightMeaning[] = [
  { id: 'claim', name: '', icon: 'flag', color: '#ffcd45' },
  { id: 'evidence', name: '', icon: 'check', color: '#86efac' },
  { id: 'definition', name: '', icon: 'align-left', color: '#93c5fd' },
  { id: 'question', name: '', icon: 'circle-help', color: '#f9a8d4' },
]

const STORE_PREFIX = 'prks.highlights.v1:'

const list = shallowRef(STANDARD)
const last = ref('')
/** The account whose list the server gave to this page. A list from this browser's copy can be old. */
const readFor = ref<string | null>(null)

/** The name that PRKS gives in the reader's language; empty for a meaning that the Library added. */
export function standardName(id: string): string {
  const key = Object.hasOwn(STANDARD_NAMES, id) ? STANDARD_NAMES[id] : undefined
  return key ? t(key) : ''
}

export const highlightMeanings: ComputedRef<readonly NamedMeaning[]> = computed(() =>
  list.value.map((meaning) => ({ ...meaning, name: meaning.name || standardName(meaning.id) })))

/** A meaning that the Library no longer has reads as none: the highlight keeps its color. */
export function meaningById(id: string): NamedMeaning | null {
  return highlightMeanings.value.find((meaning) => meaning.id === id) ?? null
}

function isMeaning(value: unknown): value is HighlightMeaning {
  if (!value || typeof value !== 'object') return false
  const { id, name, icon, color } = value as Record<keyof HighlightMeaning, unknown>
  return typeof id === 'string' && !!id && typeof name === 'string' && typeof icon === 'string' && typeof color === 'string'
    && Object.hasOwn(HIGHLIGHT_ICONS, icon) && Object.hasOwn(HIGHLIGHT_COLORS, color)
}

function listOf(value: unknown): readonly HighlightMeaning[] | null {
  return Array.isArray(value) && value.length > 0 && value.every(isMeaning) ? value : null
}

function accountKey(): string | null {
  const scope = window.prksBrowserScope?.current?.() as { key?: unknown } | null | undefined
  return typeof scope?.key === 'string' ? scope.key : null
}

const isRead = () => readFor.value !== null && readFor.value === accountKey()

/** An edit of a list that the server did not give could remove colors of the Library. */
export const highlightMeaningsRead = computed(isRead)

/** Reads the list from the server unless this page has it. Says whether the page has it now. */
export async function readHighlightMeanings(): Promise<boolean> {
  if (!isRead()) take(await window.prksLoadAppSettings?.())
  return isRead()
}

const started = new Map<string, number | null | undefined>()

/** Another tab can remove the account's data before this page hears that the session ended. */
function removed(key: string): boolean {
  const now = window.prksScopeRemovalGeneration?.(key)
  if (!started.has(key)) started.set(key, now)
  return started.get(key) !== now
}

function stored(key: string): Record<string, unknown> | null {
  return JSON.parse(window.localStorage.getItem(STORE_PREFIX + key) ?? 'null') as Record<string, unknown> | null
}

function keep(): void {
  const key = accountKey()
  if (!key || removed(key)) return
  try {
    const known = readFor.value === key ? list.value : stored(key)?.list
    window.localStorage.setItem(STORE_PREFIX + key, JSON.stringify({ list: known, last: last.value }))
    if (removed(key)) window.localStorage.removeItem(STORE_PREFIX + key)
  } catch { /* Storage is full or denied: the choice lasts until the page closes. */ }
}

function readKept(): void {
  const key = accountKey()
  if (!key || removed(key)) return
  try {
    const kept = stored(key)
    list.value = listOf(kept?.list) ?? list.value
    if (typeof kept?.last === 'string') last.value = kept.last
  } catch { /* A copy that cannot be read is replaced by the next answer of the server. */ }
}

function take(settings: unknown): void {
  const read = listOf((settings as Partial<AppSettings> | null | undefined)?.highlight_meanings)
  if (!read) return
  list.value = read
  readFor.value = accountKey()
  keep()
}

/** Saves the whole list. Rejects when the server did not take it. */
export async function saveHighlightMeanings(next: HighlightMeaning[]): Promise<void> {
  if (!window.prksPatchAppSettings || !isRead()) throw new Error('settings are not loaded')
  take(await window.prksPatchAppSettings({ highlight_meanings: next }))
}

export function registerHighlightMeanings(target: Window): () => void {
  readFor.value = null
  target.prksHighlightMeanings = {
    read: () => highlightMeanings.value,
    chosen: () => (meaningById(last.value) ?? highlightMeanings.value[0])?.id ?? '',
    choose(id) {
      last.value = id
      keep()
    },
    subscribe: (listener) => watch([highlightMeanings, last], listener, { flush: 'sync' }),
  }
  target.prksHighlightMeaningStoredNames = (key) => ({ keys: [STORE_PREFIX + key] })

  const onRead = (event: Event) => take((event as CustomEvent<unknown>).detail)
  const onOtherTab = (event: StorageEvent) => {
    const key = accountKey()
    if (key && event.key === STORE_PREFIX + key && event.newValue) readKept()
  }
  target.addEventListener('prks:app-settings-read', onRead)
  target.addEventListener('storage', onOtherTab)
  void target.prksBrowserScope?.resolve?.()
    .then(async () => {
      readKept()
      take(await target.prksLoadAppSettings?.())
    })
    .catch(() => {})
  return () => {
    target.removeEventListener('prks:app-settings-read', onRead)
    target.removeEventListener('storage', onOtherTab)
  }
}
