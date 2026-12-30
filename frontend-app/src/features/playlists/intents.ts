import { t } from '../../i18n'
import type { InjectionKey } from 'vue'
import type { EditStatus } from '../../components/edit-status'
import { pinnedEdits, type PinnedBase } from '../../sync/reconcile'
import { holdPlaylistSave, syncPlaylistEditLeaveGuard, trackPlaylistEditForm } from './leave'
import type { PlaylistFieldDraft } from './types'
import { playlistTitleText, workTitleText } from './format'
import { effectiveWorkBrowseRows } from '../../domain/effective-work-rows'

/** Owning TabContext fields Playlist intents need. Not a second route model. */
export interface PlaylistIntentOwner {
  tabId?: string
  destroyed?: boolean
  generation?: number
  isCurrent?: (generation: number) => boolean
  lastResolvedRoute?: { name?: string; params?: { playlistId?: string } } | null
  route?: { name?: string; params?: { playlistId?: string } } | null
  root?: HTMLElement | null
  abortController?: { signal?: AbortSignal } | null
  ui?: {
    playlistEditing?: boolean
    /** Increments when an edit session ends or a new one begins. */
    playlistEditSession?: number
    /** The base the current edit session saves against, pinned when it opened. */
    playlistEditPin?: { playlistId: string; session: number; base: Promise<PinnedBase | null> } | null
    /** One token per pressed Save still in flight. The form's Cancel marks the tokens of its own session. */
    playlistSaves?: PlaylistSaveToken[]
    /** A Save found the held Playlist older than the server: Cancel reloads it. */
    playlistStale?: string | null
    playlistRename?: Record<string, boolean>
    workPlaylistEditing?: boolean
  }
  getEntity?: (type: string) => { id?: string } | null
  setEntity?: (type: string, value: unknown) => void
  routeSidebar?: { playlistTitle?: string; itemCount?: number }
}

/** A pressed Save in flight: its edit session, and whether that session's Cancel abandoned it. */
export interface PlaylistSaveToken {
  readonly session: number
  cancelled: boolean
}

export interface PlaylistSaveResult {
  ok: boolean
  /** Set on a refusal the form shows: `conflict` when another edit got there first. */
  kind?: EditStatus['kind']
  message: string
  /** `unavailable`: this Work's title cannot be renamed from here yet. */
  reason?: 'unavailable'
}

export interface PlaylistVideoChoice {
  id: string
  title: string
  channel: string
  publishedDate: string
}

/** Ready may be empty. Unavailable is not an empty catalogue. Stale must not paint. */
export type PlaylistVideoCatalogue =
  | { status: 'ready'; choices: PlaylistVideoChoice[] }
  | { status: 'unavailable' }
  | { status: 'stale' }

export interface PlaylistIntents {
  create(): void
  openPlaylist(playlistId: string): void
  toggleEdit(playlistId: string): void
  cancelEdit(playlistId: string): void
  /** Current edit session. A later session means an older save must not settle it. */
  editSession(): number
  invalidateEditSession(): void
  /** The form this owner shows: `changed` answers whether its draft differs from what Edit opened on, `save` is its Save. Returns its release. */
  trackForm(form: { changed: () => boolean; save: () => void }): () => void
  /** The form's draft changed: hold or release the browser leave warning. */
  formChanged(): void
  /** Pin the field revisions the current edit session saves against. Call when Edit opens. */
  pinEditBase(playlistId: string, shown: PlaylistFieldDraft): void
  saveFields(
    playlistId: string,
    draft: PlaylistFieldDraft,
    baseline: PlaylistFieldDraft,
  ): Promise<PlaylistSaveResult>
  reorder(playlistId: string, workIds: readonly string[]): Promise<PlaylistSaveResult>
  removeWork(playlistId: string, workId: string): Promise<PlaylistSaveResult>
  addWork(playlistId: string, workId: string): Promise<PlaylistSaveResult>
  loadAddableVideos(playlistId: string, presentIds: readonly string[]): Promise<PlaylistVideoCatalogue>
  beginRename(playlistId: string, workId: string): void
  cancelRename(playlistId: string, workId: string): void
  saveWorkTitle(playlistId: string, workId: string, title: string): Promise<PlaylistSaveResult>
  remove(playlistId: string, playlist: { id: string; title: string; items: readonly { id: string }[] }): Promise<void>
}

export const playlistIntentsKey: InjectionKey<PlaylistIntents> = Symbol('prks-playlist-intents')

const FIELDS = ['title', 'description', 'original_url'] as const

function ownsDetail(
  owner: PlaylistIntentOwner | null | undefined,
  generation: number,
  playlistId: string,
): boolean {
  if (!owner || !playlistId) return false
  const check = window.prksTabContextOwnsEntityRoute
  if (typeof check === 'function') {
    return check(owner, generation, 'playlist', playlistId, 'playlist-detail')
  }
  if (typeof owner.isCurrent !== 'function' || !owner.isCurrent(generation)) return false
  const route = owner.lastResolvedRoute || owner.route
  return !!(route && route.name === 'playlist-detail')
}

function messageOf(err: unknown, fallback: string): string {
  if (err && typeof err === 'object' && 'message' in err && typeof err.message === 'string' && err.message) {
    return err.message
  }
  return fallback
}

function editSessionOf(owner: PlaylistIntentOwner | null | undefined): number {
  const value = owner?.ui?.playlistEditSession
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function bumpEditSession(owner: PlaylistIntentOwner | null | undefined): void {
  if (!owner) return
  if (!owner.ui) owner.ui = {}
  owner.ui.playlistEditSession = editSessionOf(owner) + 1
}

function dirtyFields(draft: PlaylistFieldDraft, baseline: PlaylistFieldDraft): Record<string, string> {
  const changes: Record<string, string> = {}
  for (const field of FIELDS) {
    const desired = String(draft[field] ?? '')
    const acknowledged = String(baseline[field] ?? '')
    if (desired !== acknowledged) changes[field] = desired
  }
  return changes
}

function refreshDetailsPanel(): void {
  if (typeof window.updatePanelContent === 'function') window.updatePanelContent('details')
}

async function reloadIfOwned(
  owner: PlaylistIntentOwner | null | undefined,
  generation: number,
  playlistId: string,
): Promise<boolean> {
  if (!ownsDetail(owner, generation, playlistId) || !owner) return false
  const reload = window.prksReloadPlaylistDetail
  if (typeof reload !== 'function') return false
  try {
    const fresh = await reload(owner, playlistId)
    return fresh != null && ownsDetail(owner, generation, playlistId)
  } catch {
    /* The write already landed. A failed repaint is not a rejected save. */
    return false
  }
}

function renameMap(owner: PlaylistIntentOwner): Record<string, boolean> {
  if (!owner.ui) owner.ui = {}
  if (!owner.ui.playlistRename || typeof owner.ui.playlistRename !== 'object') {
    owner.ui.playlistRename = {}
  }
  return owner.ui.playlistRename
}

function repaint(owner: PlaylistIntentOwner, playlistId: string): void {
  if (!owner.root || typeof window.renderPlaylistDetail !== 'function') return
  const entity = owner.getEntity ? owner.getEntity('playlist') : null
  window.renderPlaylistDetail(owner, entity, owner.root)
  void playlistId
}

/**
 * Typed intents call the existing public Playlist wrappers.
 * They do not read the durable operation store or call prks*Durably.
 */
export function browserPlaylistIntents(
  owner: PlaylistIntentOwner | null | undefined,
  generation: number,
): PlaylistIntents {
  return {
    create() {
      const open = window.prksOpenNewPlaylistModalFromPlaylistsPage
      if (typeof open === 'function') open(owner || undefined)
    },

    openPlaylist(playlistId) {
      window.prksNavigate?.(`#/playlists/${encodeURIComponent(playlistId)}`, { tabId: owner?.tabId })
    },

    toggleEdit(playlistId) {
      if (!owner || !ownsDetail(owner, generation, playlistId)) return
      window.prksTogglePlaylistEdit?.(owner)
    },

    cancelEdit(playlistId) {
      if (!ownsDetail(owner, generation, playlistId) || !owner) return
      const cancelled = editSessionOf(owner)
      for (const token of owner.ui?.playlistSaves ?? []) {
        if (token.session === cancelled) token.cancelled = true
      }
      bumpEditSession(owner)
      const stale = owner.ui?.playlistStale === playlistId
      if (owner.ui) {
        owner.ui.playlistEditing = false
        owner.ui.playlistRename = {}
      }
      repaint(owner, playlistId)
      if (typeof window.updatePanelContent === 'function') window.updatePanelContent('details')
      // The refusal asked the user to cancel and edit again: the next Edit
      // has to open on the current version, so the stale mark (which holds
      // Edit closed) stays until that version is painted.
      if (stale) {
        void reloadIfOwned(owner, generation, playlistId).then((painted) => {
          if (painted && owner.ui?.playlistStale === playlistId) owner.ui.playlistStale = null
        })
      }
    },

    editSession() {
      return editSessionOf(owner)
    },

    invalidateEditSession() {
      bumpEditSession(owner)
      if (owner?.ui) owner.ui.playlistEditPin = null
    },

    trackForm(form) {
      return trackPlaylistEditForm(owner, form)
    },

    formChanged() {
      syncPlaylistEditLeaveGuard(owner)
    },

    pinEditBase(playlistId, shown) {
      if (!owner || !playlistId) return
      if (!owner.ui) owner.ui = {}
      const pin = window.prksPinPlaylistEdit
      owner.ui.playlistEditPin = {
        playlistId,
        session: editSessionOf(owner),
        base: typeof pin === 'function' ? pin(playlistId, { ...shown }).catch(() => null) : Promise.resolve(null),
      }
    },

    async saveFields(playlistId, draft, baseline) {
      if (!ownsDetail(owner, generation, playlistId) || !owner) {
        return { ok: false, message: '' }
      }
      const session = editSessionOf(owner)
      const sessionCurrent = () =>
        ownsDetail(owner, generation, playlistId) && editSessionOf(owner) === session
      const changes = dirtyFields(draft, baseline)
      if (!Object.keys(changes).length) {
        if (!sessionCurrent()) return { ok: true, message: '' }
        if (owner.ui) owner.ui.playlistEditing = false
        bumpEditSession(owner)
        repaint(owner, playlistId)
        refreshDetailsPanel()
        return { ok: true, message: '' }
      }
      const update = window.updatePlaylist
      if (typeof update !== 'function') {
        return { ok: false, message: t('playlists.error.save') }
      }
      /* A pressed Save outlives its route and its form: in-app leave does not
       * ask about it, so only the form's own Cancel abandons it. The browser
       * still warns on reload or tab close until the write is queued. */
      if (!owner.ui) owner.ui = {}
      const token: PlaylistSaveToken = { session, cancelled: false }
      owner.ui.playlistSaves = [...(owner.ui.playlistSaves ?? []), token]
      const accepted = () => !token.cancelled
      const refused = (message: string, kind: EditStatus['kind'] = 'error'): PlaylistSaveResult => {
        if (sessionCurrent()) return { ok: false, kind, message }
        // The form that would show the refusal is gone: say so, never drop the draft silently.
        const alert = window.prksAlertMessage
        if (typeof alert === 'function') void alert(message, t('playlists.error.notSaved'))
        return { ok: false, message: '' }
      }
      const release = holdPlaylistSave(accepted)
      try {
        /* Measured against the revisions pinned when Edit opened, never the
         * ones PRKS holds now: a field saved elsewhere meanwhile becomes a
         * revision conflict instead of being silently replaced (#894). */
        const pin = owner.ui?.playlistEditPin
        let pinned = pin && pin.playlistId === playlistId && pin.session === session ? await pin.base : null
        if (!accepted()) return { ok: true, message: '' }
        if (!pinned) {
          // The pin read at open can fail (a disconnect while it was in
          // flight). The Save pins again against what the form showed, so a
          // field changed elsewhere meanwhile still reads as unknown rather
          // than as a base.
          const pinNow = window.prksPinPlaylistEdit
          pinned = typeof pinNow === 'function' ? await pinNow(playlistId, { ...baseline }).catch(() => null) : null
          if (!accepted()) return { ok: true, message: '' }
        }
        const readGone = window.prksPlaylistGone
        const gone = readGone ? await readGone(playlistId).catch(() => false) : false
        if (!accepted()) return { ok: true, message: '' }
        if (gone) {
          // Cancel reads the playlist again and finds that it is gone.
          if (sessionCurrent() && owner.ui) owner.ui.playlistStale = playlistId
          return refused(t('localSave.playlist.gone'), 'conflict')
        }
        if (!pinned) {
          return refused(t('localSave.playlist.notPrepared'))
        }
        const edits = pinnedEdits({ ...baseline }, { ...draft }, pinned)
        if (edits.unknown.length) {
          if (sessionCurrent() && owner.ui) owner.ui.playlistStale = playlistId
          return refused(
            'This playlist changed in another tab or on another device after you started editing. Cancel and edit it again to see the current version.',
            'conflict',
          )
        }
        try {
          await update(playlistId, edits.changes, { base: edits.base, still: accepted })
        } catch (err) {
          // The form does not show the other session's unsent edit; Cancel rereads it.
          const code = (err as { prksLocalStoreCode?: unknown } | null)?.prksLocalStoreCode
          if (code === 'pending_elsewhere' && sessionCurrent() && owner.ui) {
            owner.ui.playlistStale = playlistId
          }
          const conflict = code === 'pending_elsewhere' || code === 'entity_deleted'
          return refused(messageOf(err, t('playlists.error.save')), conflict ? 'conflict' : 'error')
        }
      } finally {
        release()
        if (owner.ui?.playlistSaves) {
          owner.ui.playlistSaves = owner.ui.playlistSaves.filter((other) => other !== token)
        }
      }
      if (!sessionCurrent()) {
        // Panel Done closed the form meanwhile: show what was saved, unless a new edit is open.
        if (ownsDetail(owner, generation, playlistId) && !owner.ui?.playlistEditing) {
          await reloadIfOwned(owner, generation, playlistId)
        }
        return { ok: true, message: '' }
      }
      if (owner.ui) {
        owner.ui.playlistEditing = false
        owner.ui.playlistRename = {}
      }
      bumpEditSession(owner)
      const painted = await reloadIfOwned(owner, generation, playlistId)
      if (!painted && ownsDetail(owner, generation, playlistId)) {
        repaint(owner, playlistId)
        refreshDetailsPanel()
      }
      return { ok: true, message: '' }
    },

    async reorder(playlistId, workIds) {
      if (!ownsDetail(owner, generation, playlistId)) return { ok: false, message: '' }
      const reorder = window.reorderPlaylist
      if (typeof reorder !== 'function') return { ok: false, message: t('playlists.error.reorder') }
      try {
        await reorder(playlistId, workIds.slice())
      } catch (err) {
        return { ok: false, message: messageOf(err, t('playlists.error.reorder')) }
      }
      if (!owner) return { ok: true, message: '' }
      await reloadIfOwned(owner, generation, playlistId)
      return { ok: true, message: '' }
    },

    async removeWork(playlistId, workId) {
      if (!ownsDetail(owner, generation, playlistId)) return { ok: false, message: '' }
      const remove = window.removeWorkFromPlaylist
      if (typeof remove !== 'function') return { ok: false, message: t('playlists.error.remove') }
      try {
        await remove(playlistId, workId)
      } catch (err) {
        return { ok: false, message: messageOf(err, t('playlists.error.remove')) }
      }
      if (!owner) return { ok: true, message: '' }
      await reloadIfOwned(owner, generation, playlistId)
      return { ok: true, message: '' }
    },

    async addWork(playlistId, workId) {
      if (!ownsDetail(owner, generation, playlistId)) return { ok: false, message: '' }
      const add = window.addWorkToPlaylist
      if (typeof add !== 'function') return { ok: false, message: t('playlists.error.add') }
      try {
        const playlist = owner?.getEntity?.('playlist') as { title?: string } | null | undefined
        await add(playlistId, workId, undefined, playlist?.title)
      } catch (err) {
        return { ok: false, message: messageOf(err, t('playlists.error.add')) }
      }
      if (!owner) return { ok: true, message: '' }
      await reloadIfOwned(owner, generation, playlistId)
      return { ok: true, message: '' }
    },

    async loadAddableVideos(playlistId, presentIds) {
      if (!ownsDetail(owner, generation, playlistId)) return { status: 'stale' }
      const online =
        typeof window.prksOfflineRuntimeState !== 'function' ||
        window.prksOfflineRuntimeState() === 'online'
      if (!online) return { status: 'unavailable' }
      const fetchWorks = window.fetchWorks
      if (typeof fetchWorks !== 'function') return { status: 'unavailable' }
      const signal = owner?.abortController?.signal
      const errorOwner = {}
      let works: Array<{ id?: string; title?: string; author_text?: string; published_date?: string }> = []
      try {
        works =
          (await fetchWorks({
            ...(signal ? { signal } : {}),
            errorOwner,
          })) || []
      } catch {
        return { status: 'unavailable' }
      }
      if (signal?.aborted || !ownsDetail(owner, generation, playlistId)) return { status: 'stale' }
      const consume = window.prksConsumeApiError
      if (typeof consume === 'function' && consume(errorOwner)) return { status: 'unavailable' }
      works = await effectiveWorkBrowseRows(works)
      if (signal?.aborted || !ownsDetail(owner, generation, playlistId)) return { status: 'stale' }
      const present = new Set(presentIds)
      const infer = window.prksInferWorkSourceKind
      const choices = works
        .filter((work) => {
          if (!work || !work.id || present.has(String(work.id))) return false
          if (typeof infer !== 'function') return true
          return infer(work) === 'video'
        })
        .map((work) => ({
          id: String(work.id),
          title: String(work.title || '').trim(),
          channel: String(work.author_text || '').trim(),
          publishedDate: String(work.published_date || '').trim(),
        }))
        .sort((a, b) => window.prksCompareNames(workTitleText(a.title), workTitleText(b.title)))
      return { status: 'ready', choices }
    },

    beginRename(playlistId, workId) {
      if (!ownsDetail(owner, generation, playlistId) || !owner || !workId) return
      renameMap(owner)[workId] = true
    },

    cancelRename(playlistId, workId) {
      if (!ownsDetail(owner, generation, playlistId) || !owner) return
      delete renameMap(owner)[workId]
    },

    async saveWorkTitle(playlistId, workId, title) {
      if (!ownsDetail(owner, generation, playlistId) || !owner) {
        return { ok: false, message: '' }
      }
      const next = String(title || '').trim()
      if (!workId || !next) return { ok: false, message: t('playlists.detail.titleRequired') }
      const save = window.prksSaveWorkFieldDurably
      if (typeof save !== 'function') return { ok: false, message: t('playlists.error.rename') }
      try {
        const result = await save(workId, 'title', next, { label: t('common.field.title') })
        const code = result && typeof result === 'object' && 'code' in result ? String(result.code || '') : ''
        if (code === 'unavailable') {
          return { ok: false, reason: 'unavailable', message: t('playlists.error.renameUnavailable') }
        }
        if (code === 'too-long') {
          const error =
            result && typeof result === 'object' && 'error' in result ? String(result.error || '') : ''
          return { ok: false, message: error || t('playlists.error.titleTooLong') }
        }
        if (code === 'failed') return { ok: false, message: t('playlists.error.rename') }
      } catch {
        return { ok: false, message: t('playlists.error.rename') }
      }
      if (!ownsDetail(owner, generation, playlistId)) return { ok: true, message: '' }
      delete renameMap(owner)[workId]
      if (typeof window.prksRefreshPendingWorkMetadata === 'function') {
        await window.prksRefreshPendingWorkMetadata()
      }
      if (!ownsDetail(owner, generation, playlistId)) return { ok: true, message: '' }
      repaint(owner, playlistId)
      return { ok: true, message: '' }
    },

    async remove(playlistId, playlist) {
      if (!ownsDetail(owner, generation, playlistId) || !owner) return
      const deleteFromDetail = window.deletePlaylistFromDetail
      if (typeof deleteFromDetail !== 'function') return
      await deleteFromDetail(
        owner,
        {
          id: playlist.id,
          title: playlistTitleText(playlist.title),
          items: playlist.items.map((item) => ({ id: item.id })),
        },
        generation,
      )
    },
  }
}
