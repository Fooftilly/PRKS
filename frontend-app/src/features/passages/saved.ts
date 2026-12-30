/** What the reader shows at the selection once a Passage is saved: the note that is open can take it at once. */
import { t } from '../../i18n'
import { citeLabel, quoteMarkup, type CitedPages, type CitedWork } from './quote'

export interface SavedPassage extends CitedPages {
  id: string
  quote: string
}

interface Pane {
  getResource?: (name: string) => unknown
}

/** The Work of the pane with the changes that this device still sends. */
function workOf(pane: Pane): CitedWork {
  const shown = pane.getResource?.('workRouteProjection') as { effectiveWork?: CitedWork | null } | null | undefined
  return shown?.effectiveWork ?? {}
}

function insert(pane: Pane, passage: SavedPassage): PassageNotice {
  const markup = quoteMarkup(passage.quote, `passage:${passage.id}`, citeLabel(workOf(pane), passage))
  const at = window.prksInsertNoteParagraphs?.(pane, markup) ?? ''
  if (!at) return { message: t('passages.saved.notReady'), actions: savedPassageNotice(pane, passage).actions }
  return { message: at === 'caret' ? t('passages.saved.inserted') : t('passages.saved.appended'), actions: [] }
}

export function savedPassageNotice(pane: Pane, passage: SavedPassage): PassageNotice {
  return {
    message: t('passages.saved.message'),
    actions: [{ label: t('passages.saved.insert'), run: () => insert(pane, passage) }],
  }
}

export function registerSavedPassageBridge(root: Window & typeof globalThis): void {
  root.prksSavedPassageNotice = savedPassageNotice
}
