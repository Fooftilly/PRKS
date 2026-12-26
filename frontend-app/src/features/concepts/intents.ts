import { t } from '../../i18n'
import type { InjectionKey } from 'vue'
import type { ConceptAliasesEdit, ConceptDefinitionEdit, ConceptDetail, ConceptParentChoice } from './types'

/** Owning TabContext fields Concept intents need. Not a second route model. */
export interface ConceptIntentOwner {
  tabId?: string
  generation?: number
  isCurrent?: (generation: number) => boolean
}

export interface ConceptIntents {
  create(initialName?: string): Promise<void>
  rename(concept: ConceptDetail): Promise<void>
  remove(concept: ConceptDetail): Promise<void>
  editDefinition(concept: ConceptDetail): Promise<void>
  editAliases(concept: ConceptDetail): Promise<void>
  addParent(concept: ConceptDetail): Promise<void>
  removeParent(concept: ConceptDetail, parentId: string): Promise<void>
  viewGraph(concept: ConceptDetail): void
}

export const conceptIntentsKey: InjectionKey<ConceptIntents> = Symbol('prks-concept-intents')

function ownsDetail(
  owner: ConceptIntentOwner | null | undefined,
  generation: number,
  conceptId: string,
): boolean {
  const fn = window.prksTabContextOwnsEntityRoute
  if (typeof fn === 'function') {
    return fn(owner, generation, 'concept', conceptId, 'concept-detail')
  }
  return !!(owner && typeof owner.isCurrent === 'function' && owner.isCurrent(generation))
}

/* The modal host shows one confirm or prompt for every mounted pane, and a
 * new one displaces the open one, resolving it as cancelled and dropping its
 * draft. A Concept dialog opens after a read or a save, while another pane may
 * have opened its own, so it never opens over one. A prompt the user has not
 * yet typed in acts as cancelled. What follows a submitted edit (its failure,
 * or its draft again after a conflict) waits until that dialog closes. */
function anotherDialogOpen(): boolean {
  const fn = window.prksIsModalConfirmOpen
  return typeof fn === 'function' && fn() === true
}

const DIALOG_POLL_MS = 100

/* Opens in the same turn as the checks that the route owner is still current
 * and no dialog is open. An owner that stops being current while it waits
 * opens nothing, and the wait ends, releasing its single-flight hold. */
export async function openWhenFree<T>(current: () => boolean, open: () => Promise<T>): Promise<T | null> {
  for (;;) {
    if (!current()) return null
    if (!anotherDialogOpen()) return open()
    await new Promise(resolve => setTimeout(resolve, DIALOG_POLL_MS))
  }
}

async function promptText(current: () => boolean, opts: {
  title: string
  message?: string
  defaultValue?: string
  multiline?: boolean
  unsaved?: boolean
  okLabel?: string
}, submitted = false): Promise<string | null> {
  const fn = window.prksPromptTextDialog
  if (typeof fn !== 'function') return null
  if (submitted) return openWhenFree(current, () => fn(opts))
  return !current() || anotherDialogOpen() ? null : fn(opts)
}

async function reportFailure(
  owner: ConceptIntentOwner | null | undefined,
  generation: number,
  conceptId: string,
  err: unknown,
  fallback: string,
): Promise<void> {
  const alertFn = window.prksAlertDialog
  if (typeof alertFn !== 'function') return
  await openWhenFree(() => ownsDetail(owner, generation, conceptId), () => alertFn({
    title: fallback,
    message: (err && typeof err === 'object' && 'message' in err
      ? String((err as { message?: unknown }).message || fallback)
      : fallback) || fallback,
  }))
}

function refreshDetail(owner: ConceptIntentOwner | null | undefined, generation: number, conceptId: string): void {
  if (!ownsDetail(owner, generation, conceptId)) return
  const nav = window.prksNavigate
  if (typeof nav !== 'function') return
  nav(`#/concepts/${encodeURIComponent(conceptId)}`, {
    replace: true,
    tabId: owner?.tabId,
  })
}

const baseUnavailable = (): string => t('concepts.dialog.offline')

const NOTICE_PREVIEW_CHARS = 280

function errorCode(err: unknown): string {
  return err && typeof err === 'object' && 'code' in err
    ? String((err as { code?: unknown }).code || '')
    : ''
}

/** The hint a reopened Definition editor shows after a stale Save. */
export function changedElsewhereNotice(current: string): string {
  const text = current.trim()
  const preview =
    text.length > NOTICE_PREVIEW_CHARS ? `${text.slice(0, NOTICE_PREVIEW_CHARS)}…` : text
  return t('concepts.notice.definition', {
    current: preview ? t('concepts.notice.quoted', { text: preview }) : t('concepts.notice.empty'),
  })
}

/** A stale alias prompt shows both the newer set and a possible rename. */
export function changedAliasesNotice(name: string, aliases: readonly string[]): string {
  const raw = aliases.join(', ') || t('concepts.notice.none')
  const shown = raw.length > NOTICE_PREVIEW_CHARS
    ? raw.slice(0, NOTICE_PREVIEW_CHARS) + '…'
    : raw
  const label = name.length > NOTICE_PREVIEW_CHARS
    ? name.slice(0, NOTICE_PREVIEW_CHARS) + '…'
    : name
  return t('concepts.notice.aliases', { name: label, aliases: shown })
}

/** A stale Rename prompt shows the name another tab or device gave. */
export function changedNameNotice(
  shown: { readonly name: string; readonly value: readonly string[] },
  current: { readonly name: string; readonly value: readonly string[] },
): string {
  const clip = (text: string) =>
    text.length > NOTICE_PREVIEW_CHARS ? text.slice(0, NOTICE_PREVIEW_CHARS) + '…' : text
  const nameMoved = shown.name !== current.name
  const aliasesMoved = shown.value.length !== current.value.length ||
    shown.value.some((alias, i) => alias !== current.value[i])
  const params = { name: clip(current.name), aliases: clip(current.value.join(', ')) || t('concepts.notice.none') }
  if (nameMoved && aliasesMoved) return t('concepts.notice.nameAndAliases', params)
  if (aliasesMoved) return t('concepts.notice.aliasesOnly', params)
  return nameMoved ? t('concepts.notice.name', params) : t('concepts.notice.other', params)
}

/** Fail closed when a required durable Concept API is not on window. */
function requireDurableApi<T>(fn: T | undefined, label: string): T {
  if (typeof fn !== 'function') {
    const err = new Error(`${label} is unavailable`) as Error & { code?: string }
    err.code = 'durable_api_missing'
    throw err
  }
  return fn
}

/**
 * Typed intents → existing durable Concept APIs and dialog helpers.
 * No fetch(), no TanStack mutations, no second durable queue.
 */
/* Rename, Definition and Aliases open their prompt only after a read, so a
 * click during that read could open a second dialog, and the delayed prompt
 * would then displace it (ModalHost keeps one) and discard its draft. One
 * Concept mutation dialog of any kind runs per route owner and generation
 * until it settles; a click on another meanwhile is ignored. A route the pane
 * has since navigated to is a new generation and is not held up: the older
 * intent checks its ownership before it opens or writes anything. */
const busyOwners = new WeakMap<object, Set<number>>()

export async function oneDialogPerOwner(
  owner: object | null | undefined,
  generation: number,
  run: () => Promise<void>,
): Promise<void> {
  if (!owner) return run()
  let held = busyOwners.get(owner)
  if (!held) {
    held = new Set()
    busyOwners.set(owner, held)
  }
  if (held.has(generation)) return
  held.add(generation)
  try {
    await run()
  } finally {
    held.delete(generation)
  }
}

export function browserConceptIntents(
  owner: ConceptIntentOwner | null | undefined,
  generation: number,
): ConceptIntents {
  async function changeParents(concept: ConceptDetail, change: { add?: string; remove?: string }): Promise<void> {
    if (!ownsDetail(owner, generation, concept.id)) return
    try {
      await requireDurableApi(window.changeConceptParents, 'changeConceptParents')(concept.id, change)
    } catch (err) {
      await reportFailure(owner, generation, concept.id, err, t('concepts.dialog.couldNotSaveParents'))
      return
    }
    refreshDetail(owner, generation, concept.id)
  }

  const intents: ConceptIntents = {
    async create(initialName) {
      const flow = window.prksCreateConceptFlow
      /* Its name prompt opens at once: never over another pane's dialog. */
      if (typeof flow !== 'function' || anotherDialogOpen()) return
      await flow(initialName, {
        tabId: owner?.tabId,
        generation,
        isCurrent:
          owner && typeof owner.isCurrent === 'function'
            ? (gen: number) => !!owner.isCurrent?.(gen)
            : undefined,
      })
    },

    async rename(concept) {
      const current = () => ownsDetail(owner, generation, concept.id)
      /* The name is pinned when the prompt opens, and the prompt shows it: a
       * name another device gave since is not silently replaced at Save. */
      let session: ConceptAliasesEdit | null
      try {
        const begin = requireDurableApi(window.prksBeginConceptAliasesEdit, 'prksBeginConceptAliasesEdit')
        session = await begin(concept.id)
      } catch (err) {
        await reportFailure(owner, generation, concept.id, err, t('concepts.dialog.couldNotRename'))
        return
      }
      if (!session) {
        await reportFailure(owner, generation, concept.id, new Error(baseUnavailable()), t('concepts.dialog.couldNotRename'))
        return
      }
      if (!ownsDetail(owner, generation, concept.id)) return
      let draft = session.name
      let notice = ''
      let submitted = false
      for (;;) {
        const next = await promptText(current, {
          title: t('concepts.dialog.renameTitle'),
          message: notice || undefined,
          defaultValue: draft,
          okLabel: t('common.action.save'),
        }, submitted)
        if (!ownsDetail(owner, generation, concept.id)) return
        if (next == null || !String(next).trim()) {
          // The page may still show a name from before the prompt opened.
          if (notice || session.name !== concept.name) refreshDetail(owner, generation, concept.id)
          return
        }
        try {
          const update = requireDurableApi(window.updateConcept, 'updateConcept')
          await update(concept.id, { name: String(next).trim() }, { identityEdit: session })
          break
        } catch (err) {
          if (errorCode(err) !== 'changed_elsewhere') {
            await reportFailure(owner, generation, concept.id, err, t('concepts.dialog.couldNotRename'))
            return
          }
        }
        submitted = true
        const fresh = await window.prksBeginConceptAliasesEdit?.(concept.id)
        if (!ownsDetail(owner, generation, concept.id)) return
        if (!fresh) {
          await reportFailure(owner, generation, concept.id, new Error(baseUnavailable()), t('concepts.dialog.couldNotRename'))
          return
        }
        notice = changedNameNotice(session, fresh)
        session = fresh
        draft = next
      }
      refreshDetail(owner, generation, concept.id)
    },

    async remove(concept) {
      // The page can be older than the last note that was saved.
      const mentions = await window.fetchConceptMentionCount?.(concept.id) ?? concept.mention_count
      if (owner?.isCurrent?.(generation) !== true) return
      if (mentions > 0) {
        if (anotherDialogOpen()) return
        await window.prksAlertDialog?.({
          title: t('concepts.dialog.cannotDelete'),
          message: t('concepts.dialog.stillMentioned', { count: mentions }),
        })
        if (mentions !== concept.mention_count) refreshDetail(owner, generation, concept.id)
        return
      }
      const confirmFn = window.prksConfirmDestructive
      // Fail closed when the destructive-confirm helper is missing — never delete silently.
      const ok =
        typeof confirmFn === 'function' && !anotherDialogOpen()
          ? await confirmFn({
              title: t('concepts.dialog.deleteTitle'),
              message: concept.children.length
                ? t('concepts.dialog.deleteParentMessage', { count: concept.children.length })
                : t('concepts.dialog.deleteMessage'),
              confirmLabel: t('common.action.delete'),
            })
          : false
      if (!ok) return
      if (!owner || typeof owner.isCurrent !== 'function' || !owner.isCurrent(generation)) return
      try {
        const del = requireDurableApi(window.deleteConcept, 'deleteConcept')
        await del(concept.id, concept.name)
        if (ownsDetail(owner, generation, concept.id) && typeof window.prksNavigate === 'function') {
          window.prksNavigate('#/concepts', { replace: true, tabId: owner.tabId })
        }
      } catch (err) {
        if (!owner.isCurrent(generation)) return
        const msg = err && typeof err === 'object' && 'message' in err
          ? String((err as { message?: unknown }).message || t('concepts.dialog.couldNotDelete'))
          : t('concepts.dialog.couldNotDelete')
        const alertFn = window.prksAlertDialog
        if (typeof alertFn === 'function') {
          await openWhenFree(() => owner.isCurrent?.(generation) === true,
            () => alertFn({ title: t('concepts.dialog.cannotDelete'), message: msg }))
        }
      }
    },

    async editDefinition(concept) {
      const current = () => ownsDetail(owner, generation, concept.id)
      /* The base is read when the editor opens, with the text it shows, so a
       * Save measures this draft against what it was typed on rather than
       * against whatever another tab stored meanwhile (#568). */
      let session: ConceptDefinitionEdit | null
      try {
        const begin = requireDurableApi(
          window.prksBeginConceptDefinitionEdit,
          'prksBeginConceptDefinitionEdit',
        )
        session = await begin(concept.id)
      } catch (err) {
        await reportFailure(owner, generation, concept.id, err, t('concepts.dialog.couldNotEditDefinition'))
        return
      }
      if (!session) {
        await reportFailure(
          owner,
          generation,
          concept.id,
          new Error(baseUnavailable()),
          t('concepts.dialog.couldNotEditDefinition'),
        )
        return
      }
      if (!ownsDetail(owner, generation, concept.id)) return
      let draft = session.value
      let notice = ''
      let submitted = false
      for (;;) {
        const next = await promptText(current, {
          title: t('concepts.detail.definition'),
          message: notice || t('concepts.dialog.markdown'),
          defaultValue: draft,
          multiline: true,
          unsaved: submitted,
          okLabel: t('common.action.save'),
        }, submitted)
        if (!ownsDetail(owner, generation, concept.id)) return
        if (next == null) {
          // The page may still show text from before the editor opened.
          if (notice || session.value !== (concept.description || '')) {
            refreshDetail(owner, generation, concept.id)
          }
          return
        }
        try {
          const update = requireDurableApi(window.updateConcept, 'updateConcept')
          await update(concept.id, { description: next }, { definitionEdit: session })
          break
        } catch (err) {
          if (errorCode(err) !== 'changed_elsewhere') {
            await reportFailure(owner, generation, concept.id, err, t('concepts.dialog.couldNotSaveDefinition'))
            return
          }
        }
        /* Changed in another tab or device since this editor opened. Keep the
         * draft, show what PRKS has now, and let the user decide: Save again
         * replaces that text deliberately, Cancel keeps it. */
        submitted = true
        const fresh = await window.prksBeginConceptDefinitionEdit?.(concept.id)
        if (!ownsDetail(owner, generation, concept.id)) return
        if (!fresh) {
          await reportFailure(
            owner,
            generation,
            concept.id,
            new Error(baseUnavailable()),
            t('concepts.dialog.couldNotSaveDefinition'),
          )
          return
        }
        session = fresh
        draft = next
        notice = changedElsewhereNotice(fresh.value)
      }
      refreshDetail(owner, generation, concept.id)
    },

    async editAliases(concept) {
      const current = () => ownsDetail(owner, generation, concept.id)
      /* Pin the identity revision when this editor opens. A newer alias list
       * (or Rename's old-name alias) is not silently replaced at Save (#784). */
      let session: ConceptAliasesEdit | null
      try {
        const begin = requireDurableApi(
          window.prksBeginConceptAliasesEdit,
          'prksBeginConceptAliasesEdit',
        )
        session = await begin(concept.id)
      } catch (err) {
        await reportFailure(owner, generation, concept.id, err, t('concepts.dialog.couldNotEditAliases'))
        return
      }
      if (!session) {
        await reportFailure(owner, generation, concept.id,
          new Error(baseUnavailable()), t('concepts.dialog.couldNotEditAliases'))
        return
      }
      if (!ownsDetail(owner, generation, concept.id)) return
      let draft = session.value.join('\n')
      let notice = ''
      let submitted = false
      for (;;) {
        const next = await promptText(current, {
          title: t('concepts.detail.aliases'),
          message: notice || t('concepts.dialog.aliasHint'),
          defaultValue: draft,
          multiline: true,
          unsaved: submitted,
          okLabel: t('common.action.save'),
        }, submitted)
        if (!ownsDetail(owner, generation, concept.id)) return
        if (next == null) {
          if (notice || session.value.join('\n') !== (concept.aliases || []).join('\n')) {
            refreshDetail(owner, generation, concept.id)
          }
          return
        }
        const aliases = next.split(/\n/).map((s) => s.trim()).filter(Boolean)
        try {
          const put = requireDurableApi(window.putConceptAliases, 'putConceptAliases')
          await put(concept.id, aliases, { aliasesEdit: session })
          break
        } catch (err) {
          if (errorCode(err) !== 'changed_elsewhere') {
            await reportFailure(owner, generation, concept.id, err, t('concepts.dialog.couldNotSaveAliases'))
            return
          }
        }
        submitted = true
        const fresh = await window.prksBeginConceptAliasesEdit?.(concept.id)
        if (!ownsDetail(owner, generation, concept.id)) return
        if (!fresh) {
          await reportFailure(owner, generation, concept.id,
            new Error(baseUnavailable()), t('concepts.dialog.couldNotSaveAliases'))
          return
        }
        session = fresh
        draft = next
        notice = changedAliasesNotice(fresh.name, fresh.value)
      }
      refreshDetail(owner, generation, concept.id)
    },

    async addParent(concept) {
      const current = () => ownsDetail(owner, generation, concept.id)
      const opener = document.activeElement
      const open = window.prksOpenResearchPicker
      if (typeof open !== 'function') return
      let choices: ConceptParentChoice[]
      try {
        choices = await requireDurableApi(window.fetchConceptParentChoices, 'fetchConceptParentChoices')(concept.id)
      } catch (err) {
        await reportFailure(owner, generation, concept.id, err, t('concepts.dialog.couldNotSaveParents'))
        return
      }
      if (!current() || anotherDialogOpen()) return
      const parentId = await new Promise<string | null>(resolve => open({
        title: t('concepts.dialog.pickParent', { name: concept.name }),
        items: () => choices.map(row => ({
          id: row.id,
          label: row.name,
          kind: '',
          pickType: 'concept',
          haystack: (row.aliases ?? []).join('\n'),
        })),
        onPick: resolve,
        onClose: () => resolve(null),
      }))
      if (current() && opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true })
      if (parentId) await changeParents(concept, { add: parentId })
    },

    removeParent: (concept, parentId) => changeParents(concept, { remove: parentId }),

    viewGraph(concept) {
      const focusHash = window.prksGraphFocusHash
      const hash =
        typeof focusHash === 'function'
          ? focusHash('concept', concept.id)
          : `#/graph?focus=${encodeURIComponent(`concept:${concept.id}`)}`
      if (typeof window.prksNavigate === 'function') {
        window.prksNavigate(hash, { tabId: owner?.tabId })
      }
    },
  }
  const { create, rename, remove, editDefinition, editAliases, addParent, removeParent } = intents
  return Object.assign(intents, {
    create: (initialName?: string) => oneDialogPerOwner(owner, generation, () => create(initialName)),
    rename: (concept: ConceptDetail) => oneDialogPerOwner(owner, generation, () => rename(concept)),
    remove: (concept: ConceptDetail) => oneDialogPerOwner(owner, generation, () => remove(concept)),
    editDefinition: (concept: ConceptDetail) => oneDialogPerOwner(owner, generation, () => editDefinition(concept)),
    editAliases: (concept: ConceptDetail) => oneDialogPerOwner(owner, generation, () => editAliases(concept)),
    addParent: (concept: ConceptDetail) => oneDialogPerOwner(owner, generation, () => addParent(concept)),
    removeParent: (concept: ConceptDetail, parentId: string) =>
      oneDialogPerOwner(owner, generation, () => removeParent(concept, parentId)),
  })
}
