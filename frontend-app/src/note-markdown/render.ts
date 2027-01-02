import { Lexer, Marked, type Token, type TokenizerAndRendererExtension, type Tokens } from 'marked'
import { t } from '../i18n'
import { hasRightToLeft } from '../i18n/bidi'
import { INLINE_FORMULA, LONG_FORMULA, MARKED_WORDS } from './formulas'
import { mathPlaceholder, watchNoteMath } from './math'
import { isTaskLine } from './tasks'

export interface NoteTaskOptions {
  /** The text of the note, line by line the text that is rendered. A box knows its line from it. */
  source: string
  /** Whether a click may change the note. */
  editable: boolean
}

interface Footnote {
  readonly label: string
  readonly tokens: Token[]
}

const REFERENCE = /^\[\^([^\]\s]+)\]/
const DEFINITION = /^\[\^([^\]\s]+)\]:[ \t]*([^\n]*)/
/** The next indented line of a definition, with the empty lines before it. */
const DEFINITION_LINE = /(?:\n[ \t]*)*\n[ \t]{2,}\S[^\n]*/y
const MARKED = new RegExp(`^${MARKED_WORDS}`)
const INLINE_MATH = new RegExp(`^${INLINE_FORMULA}`)
const INLINE_BLOCK_MATH = new RegExp(`^${LONG_FORMULA}`)
const BLOCK_MATH = new RegExp(`^ {0,3}${LONG_FORMULA}[ \\t]*(?:\\n|$)`)

/** The footnote that the text starts with, all its lines included. */
function footnoteOf(src: string): { raw: string; label: string; body: string } | undefined {
  const match = DEFINITION.exec(src)
  if (!match) return undefined
  const [head, label, first] = match as unknown as [string, string, string]
  DEFINITION_LINE.lastIndex = head.length
  let end = head.length
  while (DEFINITION_LINE.test(src)) end = DEFINITION_LINE.lastIndex
  return { raw: src.slice(0, src[end] === '\n' ? end + 1 : end), label, body: (first + src.slice(head.length, end)).replace(/\n[ \t]{2,4}/g, '\n') }
}
/** Where such a block ends the paragraph. The rest of a long text is not searched again for each paragraph. */
const startOf = (block: RegExp) => (src: string): number => {
  const end = src.search(/\n[ \t]*\n/)
  return (end < 0 ? src : src.slice(0, end)).search(block)
}
const footnoteStart = startOf(/^\[\^[^\]\s]+\]:/m)

const blockMath = {
  name: 'noteBlockMath', level: 'block' as const, start: startOf(/^ {0,3}\$\$/m),
  tokenizer(src: string): Tokens.Generic | undefined {
    const match = BLOCK_MATH.exec(src)
    return match ? { type: 'noteBlockMath', raw: match[0], text: match[0].trim().slice(2, -2) } : undefined
  },
}

/** Blocks as a note has them, without their words: for a text that is too long to render at once. */
export function noteBlocks(): { lexer: Lexer; definitions: (tokens: Token[]) => string[] } {
  const engine = new Marked({ gfm: true, breaks: true, extensions: [{
    name: 'noteDefinition', level: 'block', start: footnoteStart, renderer: () => '',
    tokenizer(src) {
      const note = footnoteOf(src)
      return note && { type: 'noteDefinition', raw: note.raw }
    },
  }, { ...blockMath, renderer: () => '' }] })
  return {
    lexer: new Lexer(engine.defaults),
    /** What other text can name: the address of a link, or a footnote. */
    definitions(tokens) {
      const found: string[] = []
      engine.walkTokens(tokens, ({ type, raw }) => { if (type === 'def' || type === 'noteDefinition') found.push(raw.trimEnd()) })
      return found
    },
  }
}

const lineBreaks = (text: string) => text.split('\n').length - 1

/** Writes down on which line each box of a task stands. */
function placeTasks(tokens: Token[], from: number, lines: WeakMap<object, number>): void {
  let line = from
  for (const token of tokens) {
    if (token.type === 'list') {
      let at = line
      for (const item of (token as Tokens.List).items) {
        const box = item.task ? findBox(item.tokens) : undefined
        if (box) lines.set(box, at)
        placeTasks(item.tokens, at, lines)
        at += lineBreaks(item.raw)
      }
    } else if (token.type === 'blockquote') {
      placeTasks((token as Tokens.Blockquote).tokens, line, lines)
    } else if (token.type === 'noteDefinition') {
      placeTasks((token as Tokens.Generic).tokens ?? [], line, lines)
    }
    line += lineBreaks(token.raw)
  }
}

function findBox(tokens: Token[]): Token | undefined {
  const first = tokens[0]
  if (!first || first.type === 'checkbox') return first
  return 'tokens' in first && first.tokens ? findBox(first.tokens) : undefined
}

function button(className: string, text: string, label: string, name: string, number: number): HTMLElement {
  const el = document.createElement('button')
  el.type = 'button'
  el.className = className
  el.textContent = text
  el.setAttribute('aria-label', label)
  el.setAttribute(name, String(number))
  return el
}

/**
 * HTML of a note. What a note may not write itself (boxes, footnote buttons, formulas) stands in the
 * unsafe HTML as a word that nobody can guess, and becomes an element after the sanitizer.
 */
export function renderNoteMarkdown(markdown: string, tasks?: NoteTaskOptions): string {
  const text = markdown.replace(/\r\n?/g, '\n')
  const secret = `prks${Array.from(crypto.getRandomValues(new Uint32Array(4)), (part) => part.toString(36)).join('')}`
  const made: Array<{ el: HTMLElement; raw: string }> = []
  const place = (el: HTMLElement, raw: string) => `${secret}x${made.push({ el, raw }) - 1}x`

  const notes = new Map<string, Footnote>()
  const cited: Footnote[] = []
  const boxLines = new WeakMap<object, number>()
  const written = tasks?.source.split(/\r\n?|\n/) ?? []
  // A link can take a line break out of the text. Then no box can tell its line.
  const sourceLines = written.length === text.split('\n').length ? written : []
  let hasMath = false

  const math = (raw: string, tex: string, block: boolean) => {
    hasMath = true
    return place(mathPlaceholder(tex.trim(), block), raw)
  }
  const extensions: TokenizerAndRendererExtension[] = [
    {
      name: 'noteDefinition',
      level: 'block',
      start: footnoteStart,
      tokenizer(src) {
        const note = footnoteOf(src)
        if (!note) return undefined
        const { raw, label, body } = note
        const tokens = this.lexer.blockTokens(body)
        if (!notes.has(label)) notes.set(label, { label, tokens })
        return { type: 'noteDefinition', raw, tokens }
      },
      renderer: () => '',
    },
    {
      ...blockMath,
      renderer: (token) => `<p>${math(token.raw.trim(), String(token.text), true)}</p>\n`,
    },
    {
      name: 'noteMath',
      level: 'inline',
      start: (src) => src.indexOf('$'),
      tokenizer(src) {
        const block = INLINE_BLOCK_MATH.exec(src)
        const match = block ?? INLINE_MATH.exec(src)
        return match ? { type: 'noteMath', raw: match[0], text: block ? match[0].slice(2, -2) : match[0].slice(1, -1), block: !!block } : undefined
      },
      renderer: (token) => math(token.raw, String(token.text), token.block === true),
    },
    {
      name: 'noteReference',
      level: 'inline',
      start: (src) => src.indexOf('[^'),
      tokenizer(src) {
        const match = REFERENCE.exec(src)
        return match && notes.has(match[1]!) ? { type: 'noteReference', raw: match[0], label: match[1] } : undefined
      },
      renderer(token) {
        const note = notes.get(String(token.label))!
        let number = cited.indexOf(note) + 1
        if (!number) number = cited.push(note)
        const el = document.createElement('sup')
        el.append(button('note-footnote-ref', String(number), t('work.notes.footnote', { number }), 'data-prks-footnote', number))
        return place(el, token.raw)
      },
    },
    {
      name: 'noteMarked',
      level: 'inline',
      start: (src) => src.indexOf('=='),
      tokenizer(src) {
        const match = MARKED.exec(src)
        return match ? { type: 'noteMarked', raw: match[0], tokens: this.lexer.inlineTokens(match[1]!) } : undefined
      },
      renderer(token) {
        return `<mark>${this.parser.parseInline(token.tokens ?? [])}</mark>`
      },
    },
  ]
  const engine = new Marked({
    gfm: true,
    breaks: true,
    extensions,
    renderer: {
      checkbox(token) {
        const el = document.createElement('input')
        el.type = 'checkbox'
        el.className = 'note-task__box'
        el.toggleAttribute('checked', token.checked)
        const line = boxLines.get(token)
        const task = line == null ? undefined : sourceLines[line]
        if (task != null && isTaskLine(task)) {
          el.dataset.prksTask = String(line)
          el.dataset.prksTaskText = task
        }
        el.toggleAttribute('disabled', !tasks?.editable || el.dataset.prksTask == null)
        return place(el, token.raw)
      },
    },
  })

  const lexed = engine.lexer(text)
  placeTasks(lexed, 0, boxLines)
  let html = engine.parser(lexed)
  if (cited.length) {
    let items = ''
    // A footnote can cite the next one, so the list grows while it is written.
    for (let at = 0; at < cited.length; at += 1) {
      const back = button('note-footnote-back', '↩', t('work.notes.footnoteBack', { number: at + 1 }), 'data-prks-footnote-back', at + 1)
      items += `<li>${engine.parser(cited[at]!.tokens)} ${place(back, '')}</li>`
    }
    html += `<ol>${items}</ol>`
  }
  const clean = window.prksSanitizeMarkdownPreviewHtml?.(html)
  if (typeof clean !== 'string') return ''
  if (hasMath) watchNoteMath()
  return finish(clean, secret, made, cited.length > 0)
}

function finish(clean: string, secret: string, made: Array<{ el: HTMLElement; raw: string }>, footnotes: boolean): string {
  // An inert document: nothing in it loads or runs.
  const { body } = new DOMParser().parseFromString(clean, 'text/html')
  const word = new RegExp(`${secret}x(\\d+)x`, 'g')
  const texts = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
  const waiting: Text[] = []
  while (texts.nextNode()) if (texts.currentNode.nodeValue!.includes(secret)) waiting.push(texts.currentNode as Text)
  for (const node of waiting) {
    const parts = node.data.split(word)
    node.replaceWith(...parts.map((part, at) => at % 2 ? made[Number(part)]!.el : part).filter((part) => part !== ''))
  }
  // In the description of a picture there is only text.
  for (const el of body.querySelectorAll('[alt*="prks"], [title*="prks"]')) {
    for (const name of ['alt', 'title']) {
      const value = el.getAttribute(name)
      if (value?.includes(secret)) el.setAttribute(name, value.replace(word, (_all, at: string) => made[Number(at)]!.raw))
    }
  }
  for (const box of body.querySelectorAll<HTMLInputElement>('.note-task__box')) finishTask(box)
  if (footnotes) {
    const list = body.lastElementChild!
    list.className = 'note-footnotes'
    Array.from(list.children).forEach((item, at) => {
      item.setAttribute('data-prks-footnote-text', String(at + 1))
      item.setAttribute('tabindex', '-1')
      const back = item.querySelector(':scope > .note-footnote-back')
      const last = back?.previousElementSibling
      if (back && last?.tagName === 'P') last.append(' ', back)
    })
  }
  if (hasRightToLeft(body.textContent)) {
    for (const block of body.querySelectorAll('p, h1, h2, h3, h4, h5, h6, ul, ol, blockquote, th, td')) {
      if (block.tagName !== 'P' || !block.closest('li, blockquote')) block.setAttribute('dir', 'auto')
    }
  }
  for (const link of body.querySelectorAll('a[href]')) {
    if (!/^https?:/i.test(link.getAttribute('href')!)) continue
    link.setAttribute('target', '_blank')
    link.setAttribute('rel', 'noopener noreferrer')
  }
  return body.innerHTML
}

function finishTask(box: HTMLInputElement): void {
  const item = box.closest('li')
  if (!item) return
  item.className = 'note-task'
  item.parentElement!.classList.add('note-tasks')
  const text = document.createElement('span')
  text.className = `note-task__text${box.hasAttribute('checked') ? ' note-task__text--done' : ''}`
  let next = box.nextSibling
  while (next && !(next instanceof Element && /^(?:UL|OL|P|BLOCKQUOTE|PRE|TABLE)$/.test(next.tagName))) {
    const after = next.nextSibling
    text.append(next)
    next = after
  }
  box.after(text)
  box.setAttribute('aria-label', text.textContent!.trim() || t('work.notes.task'))
}
