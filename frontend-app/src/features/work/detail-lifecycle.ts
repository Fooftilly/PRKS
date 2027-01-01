/**
 * Work-detail mount sequence.
 * Presentation is the `work` route surface. This module owns the order:
 * notes ticket, PDF viewer module, shell, then PDF / Research Notes / panel.
 * It is not a second Work store and does not write annotations.
 */
import { shallowReactive } from 'vue'
import type { RelSummaryPart } from '../../components/relSummary'
import { workCardCreditText } from '../../components/work-card'
import { t } from '../../i18n'
import { editIfAsked } from '../add-by-identifier/edit-next'
import { playerSites } from '../player-sites/sites'
import { filesOfWork } from '../more-files/files'
import { bookOfWork } from '../book/book'
import { picturesOfWork } from '../pictures/pages'
import { soundOfWork } from '../sound/recordings'
import { describeWorkDetail } from './detail-model'
import type { WorkMainSurfaceModel } from './main-surface'
import { startNotesEditor, type NotesEditorOwner } from './notes-editor'
import { paperCopyLine } from './paper-copy'
import { safeHttpUrl } from './panel-read'
import { presentWorkResearchNotes } from './research-note-session'
import { playerOfPage, workVideoSourceFromWork } from './video-embed'

type Classic = (...args: unknown[]) => unknown

function classic(name: string): Classic | null {
  const fn = (globalThis as Record<string, unknown>)[name]
  return typeof fn === 'function' ? (fn as Classic) : null
}

export interface WorkDetailMountRequest {
  generation?: number
  signal?: AbortSignal
  sourcePrepared?: boolean
  workId?: string
}

interface WorkDetailMountOwner extends NotesEditorOwner {
  ui?: { rightPanelTab?: string } | null
  generation?: number
  isCurrent?: (generation: number) => boolean
  setEntity?: (type: string, value: Record<string, unknown> | null) => void
  resourceTicket?: (generation?: number) => unknown
  query?: (selector: string) => Element | null
}

async function loadViewerModule(url: string): Promise<Record<string, unknown>> {
  const imported = await import(/* @vite-ignore */ url)
  return imported as Record<string, unknown>
}

function relSummaryParts(
  work: Record<string, unknown>,
  described: ReturnType<typeof describeWorkDetail>,
): RelSummaryPart[] {
  if (described.pdfViewerActive) return []
  const credit = workCardCreditText(work)
  const folderPart: RelSummaryPart = described.folderTitle
    ? described.folderId
      ? { text: described.folderTitle, href: '#/folders/' + encodeURIComponent(described.folderId) }
      : described.folderTitle
    : null
  const peopleN = described.peopleCount
  const tagsN = described.tagCount
  return [
    folderPart,
    credit || null,
    peopleN != null && peopleN > 0 ? t('work.panel.peopleCount', { count: peopleN }) : null,
    tagsN != null && tagsN > 0 ? t('work.panel.tagCount', { count: tagsN }) : null,
  ]
}

function headerOf(work: Record<string, unknown>, inferredKind: string) {
  const roles = classic('prksEffectiveWorkDetailRoles')?.(work)
  const described = describeWorkDetail(
    work,
    inferredKind,
    roles && typeof roles === 'object' ? (roles as Record<string, unknown>) : null,
  )
  return {
    described,
    fields: {
      title: described.title,
      docType: String(work.doc_type ?? ''),
      relSummaryParts: relSummaryParts(work, described),
      dated: String(work.published_date || work.year || ''),
      permission: String(work.quote_permission || ''),
      paper: paperCopyLine(work),
      webPage: safeHttpUrl(String(work.source_url ?? '').trim()),
    },
  }
}

const shells = new WeakMap<object, WorkMainSurfaceModel>()

function withWaitingEdits(ctx: WorkDetailMountOwner, work: Record<string, unknown>): Record<string, unknown> {
  const edits = ctx.getResource?.('workTagEditor') as { workId: string; operations: unknown[] } | null | undefined
  const tags = edits?.workId === String(work.id ?? '') ? classic('prksEffectiveWorkTags')?.(work, edits.operations) : work.tags
  return { ...((classic('prksEffectiveWorkSync')?.(work) || work) as Record<string, unknown>), tags }
}

/** The header of an open Work page follows `work`, with the edits this device still has to send. */
export function refreshWorkHeader(ctx: WorkDetailMountOwner, work: Record<string, unknown>): void {
  const shell = shells.get(ctx)
  if (!shell || shell.workId !== String(work.id ?? '') || !ctx.isCurrent?.(Number(shell.generation))) return
  Object.assign(shell, headerOf(withWaitingEdits(ctx, work), shell.kind).fields)
}

function presentWork(
  ctx: WorkDetailMountOwner,
  contentDiv: HTMLElement,
  fields: {
    availability: 'ready' | 'not-found'
    workId: string
    generation: number
    surface: WorkMainSurfaceModel | null
    attach: (() => void) | null
  },
): void {
  const present = classic('prksPresentVueRoute')
  if (!present) return
  present(ctx as never, contentDiv as never, 'work' as never, fields as never)
}

/**
 * Mount one Work into this pane.
 * The notes ticket is captured before any await. A later generation does not
 * paint, and a rejected surface does not fall back to a legacy shell.
 */
export async function mountWorkDetail(
  ctx: WorkDetailMountOwner | null | undefined,
  contentDiv: HTMLElement | null | undefined,
  work: Record<string, unknown> | null,
  request?: WorkDetailMountRequest,
  loadModule: (url: string) => Promise<Record<string, unknown>> = loadViewerModule,
): Promise<boolean> {
  if (!ctx || !contentDiv || typeof ctx.isCurrent !== 'function') return false
  const currentCheck = ctx.isCurrent
  const generation = typeof request?.generation === 'number' ? request.generation : Number(ctx.generation)
  const routeSignal = request?.signal
  const isCurrent = () => currentCheck(generation)
  if (!isCurrent()) return false
  /* Research Notes setup runs after awaits and a deferred timer. Capture the
   * owner ticket when this mount begins so a cold park, route change, or
   * replaced owner rejects the late EasyMDE. */
  const notesTicket = typeof ctx.resourceTicket === 'function' ? ctx.resourceTicket(generation) : null
  const requestedId = String(request?.workId || (work && work.id) || '')

  if (!work) {
    presentWork(ctx, contentDiv, {
      availability: 'not-found',
      workId: requestedId,
      generation,
      surface: null,
      attach: null,
    })
    return true
  }

  const remember = classic('prksRememberWorkNotesCanonical')
  if (remember) remember(ctx as never, work as never)
  const bindNotes = classic('prksBindWorkNotesSync')
  if (bindNotes) bindNotes(ctx as never)

  const infer = classic('prksInferWorkSourceKind')
  let current = work
  const acknowledgedKind = infer ? String(infer(current as never) || '') : ''
  const sourcePrepared = request?.sourcePrepared === true
  if (!sourcePrepared && acknowledgedKind === 'video') {
    const refreshSources = classic('prksRefreshPendingWorkSources')
    if (refreshSources) {
      await refreshSources()
      if (!isCurrent()) return false
    }
  }
  if (acknowledgedKind === 'video') {
    const effectiveSource = classic('prksEffectiveWorkSource')
    if (effectiveSource) {
      const next = effectiveSource(current as never)
      if (next && typeof next === 'object') current = next as Record<string, unknown>
    }
  }

  const inferredKind = infer ? String(infer(current as never) || '') : ''
  let pdfModule: Record<string, unknown> | null = null
  if (inferredKind === 'pdf' && current.file_path) {
    pdfModule = await loadModule('/js/components/works-pdf.js')
  }
  if (!isCurrent()) return false

  const { described, fields } = headerOf(withWaitingEdits(ctx, current), inferredKind)
  if (typeof ctx.setEntity === 'function') ctx.setEntity('work', current)
  const shell: WorkMainSurfaceModel = shallowReactive({
    workId: described.workId,
    generation,
    kind: described.kind,
    hasFile: described.hasFile,
    showHeader: described.showHeader,
    ...fields,
    video: described.kind === 'video' ? workVideoSourceFromWork(current) : null,
    sound: described.kind === 'audio' || described.kind === 'video_file' ? soundOfWork(current) : null,
    pictures: described.kind === 'pictures' ? picturesOfWork(current) : null,
    book: described.kind === 'ebook' || described.kind === 'text' ? bookOfWork(current) : null,
  })
  shells.set(ctx, shell)
  filesOfWork(current)

  const attach = () => {
    if (!isCurrent()) return
    presentWorkResearchNotes(ctx, current)
    const workspace = contentDiv.querySelector('.work-workspace')
    if (workspace && classic('prksWorkNotesStartCollapsed')?.(String(current.id ?? ''), described.kind === 'audio' || described.kind === 'video_file' || playerOfPage(described.kind, fields.webPage, playerSites.value) ? 'video' : described.kind)) workspace.classList.add('work-workspace--notes-collapsed')
    classic('setupWorkNotesSplitResize')?.(ctx, current.id)
    classic('setupWorkNotesCollapseToggle')?.(ctx, current.id)
    contentDiv.querySelectorAll('.prks-person-chip').forEach((el) => {
      ;(el as HTMLElement).style.cursor = 'pointer'
    })
    const focused = classic('prksTabContextIsFocused')
    const isFocused = focused ? focused(ctx as never) !== false : true
    if (isFocused) {
      const panelTab = (ctx.ui && ctx.ui.rightPanelTab) || 'details'
      const updatePanel = classic('updatePanelContent')
      if (updatePanel) updatePanel(panelTab as never)
      void editIfAsked(String(current.id ?? ''))
      const editBtn = document.getElementById('edit-metadata-btn')
      const toggle = classic('toggleWorkMetaEdit')
      if (editBtn && toggle) editBtn.onclick = () => { toggle(true as never) }
    }
    const initPdf = pdfModule && pdfModule.initPdfViewerForWork
    if (current.file_path && typeof initPdf === 'function' && isCurrent()) {
      initPdf(ctx, current)
    }
    startNotesEditor({
      ctx,
      record: current,
      ticket: notesTicket,
      signal: routeSignal,
      isCurrent,
      restoreMore: () => classic('prksRestoreWorkPrivateNoteRecovery')?.(ctx, current),
      onRepaint: () => { classic('setupWorkNotesCollapseToggle')?.(ctx, current.id) },
    })

    const requestFn = classic('prksRequest')
    if (!requestFn) return
    void Promise.resolve(requestFn(
      ('/api/works/' + encodeURIComponent(String(current.id ?? '')) + '/related_folders') as never,
      { signal: routeSignal } as never,
      { priority: 'background' } as never,
    )).then((response) => {
      const http = response as { ok?: boolean; json?: () => Promise<unknown> }
      return http && http.ok && http.json ? http.json() : []
    }).then((related) => {
      if (!isCurrent()) return
      const target = ctx.query ? ctx.query('[data-prks-role="related-folders"]') : null
      if (!target || !Array.isArray(related) || related.length === 0) return
      target.replaceChildren()
      for (const folder of related) {
        if (!folder || typeof folder !== 'object') continue
        const row = folder as { title?: unknown; id?: unknown }
        const span = document.createElement('span')
        span.className = 'tag'
        span.style.background = 'var(--accent)'
        span.style.color = 'white'
        span.style.cursor = 'pointer'
        span.textContent = '\uD83D\uDCC1 ' + String(row.title || '')
        span.setAttribute('data-prks-route', '#/folders/' + encodeURIComponent(String(row.id || '')))
        target.appendChild(span)
      }
    }).catch((err: unknown) => {
      const aborted = classic('prksIsAbortError')
      if (aborted && aborted(err as never)) return
      console.error('related folders fetch failed', err)
    })
  }

  presentWork(ctx, contentDiv, {
    availability: 'ready',
    workId: described.workId,
    generation,
    surface: shell,
    attach,
  })
  return isCurrent()
}
