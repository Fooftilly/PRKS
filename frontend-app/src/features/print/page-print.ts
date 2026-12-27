import { workCardYearPlain, type PrksWorkCardWork } from '../../components/work-card'
import { t } from '../../i18n'
import { projectWorkPanelRead } from '../work/panel-read'

interface PrintedPage {
  readonly root?: HTMLElement | null
  getEntity?(kind: string): unknown
  getResource?(kind: string): unknown
}

const workDisplay = (work: PrksWorkCardWork) => projectWorkPanelRead({
  ownerTabId: '', ownerGeneration: 0, workId: String(work.id ?? ''), work: { ...work },
}).display

interface NotesEditor {
  value(): string
  options: { previewRender(markdown: string): string }
}

/** `David Chalmers, 1995 · Journal of Consciousness Studies 2(3), 200–219` */
export function printedSourceLine(record: PrksWorkCardWork): string {
  const work = workDisplay(record)
  const authors = work.people.filter((person) => person.roleType === 'Author').map((person) => person.displayName)
  const issue = [work.volume.trim(), work.issue.trim() && `(${work.issue.trim()})`].join('')
  const container = [work.journal.trim() || work.publisher.trim(), issue].filter(Boolean).join(' ')
  return [
    [authors.join(', ') || work.authorText, workCardYearPlain(record)].filter(Boolean).join(', '),
    [container, work.pages.trim()].filter(Boolean).join(', '),
  ].filter(Boolean).join(' · ')
}

/** The record as the page shows it: with the changes that still wait to be sent. */
function shownWork(work: Record<string, unknown>): PrksWorkCardWork {
  const synced = window.prksEffectiveWorkSync?.(work) ?? work
  return window.prksEffectiveWorkDetailRoles?.(synced) ?? synced
}

function notesHtml(page: PrintedPage): string {
  const notes = page.getResource?.('workNotes') as { editor?: NotesEditor } | null | undefined
  const markdown = notes?.editor?.value().trim()
  return notes?.editor && markdown ? notes.editor.options.previewRender(markdown) : ''
}

function printedWork(page: PrintedPage, work: PrksWorkCardWork): HTMLElement {
  const html = notesHtml(page)
  const article = document.createElement('article')
  article.className = 'work-print'
  const title = document.createElement('h1')
  title.textContent = workDisplay(work).title
  const source = document.createElement('p')
  source.className = 'work-print__source'
  source.textContent = [printedSourceLine(work), html && t('work.surface.researchNotes')].filter(Boolean).join(' · ')
  const notes = document.createElement('div')
  notes.className = 'research-md'
  if (html) notes.innerHTML = html
  article.append(title, source, notes)
  return article
}

/**
 * Paper gets the content of the focused page (the print rules of `style.css`
 * apply while `data-prks-print` is set), and for a Work its title, source and
 * whole notes in place of the reader and the editor, all in the light theme.
 * An open dialog prints as it is on the screen: it can hold what must be kept,
 * such as recovery codes.
 */
export function registerPagePrint(host: Window): void {
  const { dataset } = host.document.documentElement
  let printed: HTMLElement | null = null
  let theme: string | undefined
  const clear = () => {
    if (dataset.prksPrint == null) return
    printed?.remove()
    printed = null
    delete dataset.prksPrint
    if (theme == null) delete dataset.theme
    else dataset.theme = theme
  }
  host.addEventListener('beforeprint', () => {
    clear()
    const page = host.prksGetFocusedTabContext?.() as PrintedPage | null | undefined
    if (!page?.root || host.document.querySelector('.modal:not(.hidden)')) return
    dataset.prksPrint = 'page'
    theme = dataset.theme
    dataset.theme = 'light'
    const work = page.root.querySelector('.work-detail') ? page.getEntity?.('work') as Record<string, unknown> | null : null
    if (!work) return
    printed = printedWork(page, shownWork(work))
    page.root.append(printed)
  })
  host.addEventListener('afterprint', clear)
}
