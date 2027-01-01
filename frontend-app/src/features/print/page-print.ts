import { joinFacts } from '../../i18n/bidi'
import { workCardYearPlain, type PrksWorkCardWork } from '../../components/work-card'
import { creators } from '../../domain/people-roles'
import { t } from '../../i18n'
import { noteChanged } from '../notes/view'
import { drawNoteMath } from '../../note-markdown/math'
import { projectWorkPanelRead } from '../work/panel-read'

interface PrintedPage {
  readonly root?: HTMLElement | null
  getEntity?(kind: string): unknown
}

const workDisplay = (work: PrksWorkCardWork) => projectWorkPanelRead({
  ownerTabId: '', ownerGeneration: 0, workId: String(work.id ?? ''), work: { ...work },
}).display

/** `David Chalmers, 1995 · Journal of Consciousness Studies 2(3), 200–219` */
export function printedSourceLine(record: PrksWorkCardWork): string {
  const work = workDisplay(record)
  const authors = creators(work.people, (person) => person.roleType).map((person) => person.displayName)
  const issue = [work.volume.trim(), work.issue.trim() && `(${work.issue.trim()})`].join('')
  const container = joinFacts([work.journal.trim() || work.publisher.trim(), issue], ' ')
  return joinFacts([
    joinFacts([authors.join(', ') || work.authorText, workCardYearPlain(record)], ', '),
    joinFacts([container, work.pages.trim()], ', '),
  ])
}

/** The record as the page shows it: with the changes that still wait to be sent. */
function shownWork(work: Record<string, unknown>): PrksWorkCardWork {
  const synced = window.prksEffectiveWorkSync?.(work) ?? work
  return window.prksEffectiveWorkDetailRoles?.(synced) ?? synced
}

function printedText(name: string, source: string, html: string): HTMLElement {
  const article = document.createElement('article')
  article.className = 'work-print'
  const title = document.createElement('h1')
  title.textContent = name
  const line = document.createElement('p')
  line.className = 'work-print__source'
  line.textContent = source
  const notes = document.createElement('div')
  notes.className = 'research-md'
  if (html) notes.innerHTML = html
  drawNoteMath(notes)
  article.append(title, line, notes)
  return article
}

function printedWork(page: PrintedPage, work: PrksWorkCardWork): HTMLElement {
  const html = window.prksResearchNotesHtml?.(page, work) ?? ''
  const source = joinFacts([printedSourceLine(work), html && t('work.surface.researchNotes')])
  return printedText(workDisplay(work).title, source, html)
}

/** A Note under the name that its page has now; null when the page shows no Note. */
function printedNote(page: PrintedPage): HTMLElement | null {
  const name = page.root?.querySelector('[data-prks-note-page] h1')?.textContent
  const note = name && page.getEntity?.('note') as Parameters<typeof noteChanged>[0] | null
  if (!note) return null
  const changed = noteChanged(note)
  return printedText(name, changed && t('notes.index.changed', { when: changed }), window.prksResearchNotesHtml?.(page, note) ?? '')
}

/**
 * Paper gets the content of the focused page (the print rules of `style.css`
 * apply while `data-prks-print` is set), and for a Work or a Note its title and
 * whole text in place of the reader and the editor, all in the light theme.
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
    printed = work ? printedWork(page, shownWork(work)) : printedNote(page)
    if (printed) page.root.append(printed)
  })
  host.addEventListener('afterprint', clear)
}
