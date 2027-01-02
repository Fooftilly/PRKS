import { autocompletion, completionKeymap, startCompletion, type Completion } from '@codemirror/autocomplete'
import { EditorState, Prec, type Extension } from '@codemirror/state'
import { keymap, tooltips } from '@codemirror/view'
import { t } from '../i18n'
import type { NoteSuggestion, NoteSuggestions } from './types'

interface Row extends Completion { suggestion: NoteSuggestion }

function part(className: string, text: string): HTMLElement {
  const element = document.createElement('span')
  element.className = className
  element.textContent = text
  return element
}

function icon(row: Completion): HTMLElement {
  const holder = part('prks-note-hint__icon', '')
  const image = document.createElement('i')
  image.className = 'prks-icon prks-icon--sm'
  image.dataset.lucide = (row as Row).suggestion.icon
  image.setAttribute('aria-hidden', 'true')
  holder.append(image)
  // The helper draws only what is in the page.
  queueMicrotask(() => window.prksRefreshIcons?.(holder))
  return holder
}

function detail(row: Completion): HTMLElement {
  const { suggestion } = row as Row
  const line = part('prks-note-hint__detail', '')
  const fill = () => {
    const text = suggestion.detail()
    // A screen reader reads the row in one go: a comma parts its two lines.
    line.replaceChildren(...(text ? [part('prks-sr-only', ', '), text] : []))
  }
  fill()
  void suggestion.later?.then(fill, () => undefined)
  return line
}

/** The list that opens while a link is typed. `read` tells what it offers at the caret. */
export function noteSuggestions(read: () => NoteSuggestions | null, place: (offset: number) => NoteSuggestions['from'], offset: (at: NoteSuggestions['from']) => number): Extension {
  return [
    autocompletion({
      defaultKeymap: false,
      icons: false,
      activateOnTypingDelay: 0,
      interactionDelay: 0,
      optionClass: () => 'prks-note-hint',
      addToOptions: [{ render: icon, position: 20 }, { render: detail, position: 80 }],
      override: [() => {
        const found = read()
        return found && found.list.length ? {
          from: offset(found.from),
          to: offset(found.to),
          filter: false,
          options: found.list.map((suggestion): Row => ({
            label: suggestion.name,
            suggestion,
            apply: (_view, _row, from, to) => suggestion.pick({ from: place(from), to: place(to) }),
          })),
        } : null
      }],
    }),
    // Ctrl+Space belongs to browsers and input methods, so no key opens the list.
    Prec.highest(keymap.of(completionKeymap.filter(({ run }) => run !== startCompletion))),
    // The pane cuts off what stands out of it.
    tooltips({ parent: document.body }),
    EditorState.phrases.of({ Completions: t('work.notes.suggestions') }),
  ]
}
