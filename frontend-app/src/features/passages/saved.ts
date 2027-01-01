/** What the reader shows at the selection once a Passage is saved: the note that is open can take it at once. */
import { t } from '../../i18n'
import { citePassageInArgument } from '../arguments/cite-passage'
import { excerpt } from './model'
import { citeLabel, quoteMarkup, sourcePages, type CitedPages, type CitedWork } from './quote'

export interface SavedPassage extends CitedPages {
  id: string
  work_id: string
  quote: string
}

export interface Pane {
  generation?: number
  isCurrent?: (generation: number) => boolean
  getResource?: (name: string) => unknown
}

/** The Work of the pane with the changes that this device still sends. */
function workOf(pane: Pane): CitedWork {
  const shown = pane.getResource?.('workRouteProjection') as { effectiveWork?: CitedWork | null } | null | undefined
  return shown?.effectiveWork ?? {}
}

type Action = PassageNotice['actions'][number]

function insertAction(pane: Pane, passage: SavedPassage, others: () => Action[]): Action {
  const action: Action = {
    label: t('passages.saved.insert'),
    run() {
      const markup = quoteMarkup(passage.quote, `passage:${passage.id}`, citeLabel(workOf(pane), passage))
      const at = window.prksInsertNoteParagraphs?.(pane, markup) ?? ''
      if (!at) return { message: t('passages.saved.notReady'), actions: [action, ...others()] }
      return { message: at === 'caret' ? t('passages.saved.inserted') : t('passages.saved.appended'), actions: others() }
    },
  }
  return action
}

function argumentAction(pane: Pane, passage: SavedPassage, others: () => Action[]): Action {
  const generation = pane.generation ?? 0
  return {
    label: t('passages.saved.useInArgument'),
    async run() {
      const cited = await citePassageInArgument(
        { work_id: passage.work_id, passage_id: passage.id, pages: sourcePages(passage) },
        passage.quote,
        () => pane.isCurrent?.(generation) !== false,
      )
      if (!cited) return null
      const name = excerpt(cited.name, 60)
      return { message: cited.added ? t('passages.saved.used', { name }) : t('passages.saved.usedBefore', { name }), actions: others() }
    },
  }
}

/** Each action leaves the other one: a Passage can go into the note and into an Argument. */
export function savedPassageNotice(pane: Pane, passage: SavedPassage): PassageNotice {
  const none = () => []
  return {
    message: t('passages.saved.message'),
    actions: [
      insertAction(pane, passage, () => [argumentAction(pane, passage, none)]),
      argumentAction(pane, passage, () => [insertAction(pane, passage, none)]),
    ],
  }
}

export function registerSavedPassageBridge(root: Window & typeof globalThis): void {
  root.prksSavedPassageNotice = savedPassageNotice
}
