/**
 * The look of a book. The reader chooses font, size and line width; of the
 * style of the book only what gives the text its form stays. No address in a
 * style is ever loaded: only named properties are taken, and none with a `url()`.
 */
import { INLINE } from './section'

const KEPT = new Set(('text-align text-indent text-transform text-decoration-line font-style font-weight font-variant-caps '
  + 'font-variant-numeric vertical-align white-space white-space-collapse letter-spacing list-style-type float clear display '
  + 'break-before break-after break-inside margin-top margin-right margin-bottom margin-left padding-top padding-right padding-bottom '
  + 'padding-left border-top-style border-right-style border-bottom-style border-left-style border-top-width border-right-width '
  + 'border-bottom-width border-left-width border-collapse caption-side width max-width hyphens').split(' '))
const DISPLAYS = new Set(['none', 'block', 'inline', 'inline-block', 'list-item', 'table', 'table-row', 'table-cell', 'table-caption'])
const HARMFUL = /url\(|var\(|image|attr\(|\\/i
const OWN_SELECTOR = /:host|::part|::slotted|::highlight/i

const FONTS = { serif: 'Georgia, "Noto Serif", "Times New Roman", serif', sans: 'var(--font-family, system-ui, sans-serif)' } as const
export type BookFont = keyof typeof FONTS
export const fontOf = (font: BookFont) => FONTS[font]

/** Lengths in units of a page grow with the letters that the reader chose. */
function relative(value: string): string {
  return value.replace(/(-?[\d.]+)(px|pt)\b/g, (_whole, size: string, unit: string) => `${Number((Number(size) / (unit === 'pt' ? 12 : 16)).toFixed(4))}em`)
}

function declarations(style: CSSStyleDeclaration): [string, string, string][] {
  const kept: [string, string, string][] = []
  for (const name of style) {
    const value = style.getPropertyValue(name).trim()
    const priority = style.getPropertyPriority(name)
    if (!value || HARMFUL.test(value)) continue
    if (name === 'font-size') {
      const size = relative(value)
      // Letters of the book stay readable at the size that the reader chose.
      if (/^[\d.]+(em|rem|%)$/.test(size)) kept.push([name, `max(0.7em, ${size.replace('rem', 'em')})`, priority])
    } else if (name === 'font-family') {
      if (/monospace/i.test(value)) kept.push([name, 'var(--font-family-mono)', priority])
    } else if (KEPT.has(name) && (name !== 'display' || DISPLAYS.has(value)) && !(name.startsWith('margin') && value.startsWith('-'))) {
      kept.push([name, relative(value), priority])
    }
  }
  return kept
}

function rulesOf(rules: CSSRuleList): string {
  let text = ''
  for (const rule of rules) {
    if (rule instanceof CSSStyleRule) {
      if (OWN_SELECTOR.test(rule.selectorText)) continue
      const kept = declarations(rule.style)
      if (kept.length) text += `${rule.selectorText}{${kept.map(([name, value, priority]) => `${name}:${value}${priority && ' !important'}`).join(';')}}\n`
    } else if (rule instanceof CSSMediaRule && /^(all|screen)$/.test(rule.media.mediaText)) text += rulesOf(rule.cssRules)
  }
  return text
}

/** Whether a rule of the book can hide an element of the section. A later rule can still show it. */
export function mayHide(styles: readonly string[], source: Document): boolean {
  const hides = (rules: CSSRuleList): boolean => [...rules].some((rule) => {
    if (rule instanceof CSSMediaRule) return hides(rule.cssRules)
    if (!(rule instanceof CSSStyleRule) || rule.style.getPropertyValue('display').trim() !== 'none') return false
    try {
      return !!source.querySelector(rule.selectorText)
    } catch {
      return true
    }
  })
  return [...source.querySelectorAll('[style]')].some((one) => /display\s*:\s*none/i.test(one.getAttribute('style')!))
    || styles.some((text) => hides(sheet(text).cssRules))
}

function sheet(text: string): CSSStyleSheet {
  const made = new CSSStyleSheet()
  made.replaceSync(text)
  return made
}

/** The rules reach only what stands in the section, never the parts of the reader. `:where` leaves their weight as the book has it. */
export function bookSheet(styles: readonly string[]): CSSStyleSheet {
  return sheet(`:where(.section) {\n${styles.map((text) => rulesOf(sheet(text).cssRules)).join('')}}`)
}

export function applyInlineStyles(root: HTMLElement): void {
  for (const element of root.querySelectorAll<HTMLElement>('*')) {
    const written = INLINE.get(element)
    const rule = written ? sheet(`x{${written}}`).cssRules[0] : null
    if (rule instanceof CSSStyleRule) {
      // On the body, the important words of the reader stay above those of the book.
      for (const [name, value, priority] of declarations(rule.style)) element.style.setProperty(name, value, element.localName === 'body' ? '' : priority)
    }
  }
}

let own: CSSStyleSheet | null = null
/** The style of the reader. It stands after that of the book. */
export function readerSheet(): CSSStyleSheet {
  return own ??= sheet(`
:host { display: block; position: absolute; inset: 0; overflow: hidden; color: var(--book-ink); background: var(--book-paper); }
:host > .scroller { position: relative; box-sizing: border-box; height: 100%; overflow: hidden auto; outline: none; }
:host > .scroller:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
.scroller > .book { box-sizing: content-box; max-width: calc(var(--book-width) * 1em); margin: 0 auto; padding: 32px 24px 48px;
  font: var(--book-size)/1.6 var(--book-font); overflow-wrap: break-word; hyphens: auto; }
:host([data-pages]) > .scroller { width: var(--page-width); height: calc(100% - 48px); margin: 24px auto; overflow: hidden; }
:host([data-pages]) > .scroller > .book { height: 100%; max-width: none; margin: 0; padding: 0; column-width: var(--page-width); column-gap: var(--page-gap); column-fill: auto; }
:host([data-pages]) slot { display: none; }
/* In a layer, important words stand above those of the book, whatever its selector. */
@layer reader { body { display: block !important; float: none !important; width: auto !important; max-width: none !important; margin: 0 !important; padding: 0 !important;
  font-family: inherit !important; font-size: inherit !important; border: 0 !important; }
  /* As its element is without a style, so that a note of a list keeps its number. */
  [data-note] { display: revert !important; visibility: visible !important; }
  /* Attributes of a picture stand below every style of the book. */
  [data-side="width"] { width: var(--own-side); }
  [data-side="height"] { height: var(--own-side); } }
.book > .section { min-height: 1px; }
h1, h2, h3, h4, h5, h6 { line-height: 1.25; break-after: avoid; hyphens: none; }
p { margin: 0 0 .8em; orphans: 2; widows: 2; }
img { max-width: 100%; object-fit: contain; break-inside: avoid; }
img:not([data-side="height"]) { height: auto; }
.txt .line { position: relative; white-space: pre-wrap; }
@media (max-width: 600px) { :host([data-lines]:not([data-pages])) .book { padding-inline-start: 0; } }
:host([data-lines]) .txt { padding-inline-start: 3.5em; }
:host([data-lines]) .txt .line::before { counter-increment: line; content: counter(line); position: absolute; inset-inline-end: calc(100% + 1em);
  color: var(--book-quiet); font-size: .75em; line-height: calc(1.6em / .75); font-variant-numeric: tabular-nums; }
.md :is(h1, h2, h3, h4) { margin: 1.4em 0 .5em; }
.md > :first-child { margin-top: 0; }
.md :is(td, th) { border: 1px solid var(--book-line); }
.md table { margin-bottom: 1em; }
.md blockquote { margin: 0 0 .8em; padding-inline-start: 1em; border-inline-start: 3px solid var(--book-line); }
.md .note-math__tex { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.md .note-math--block { display: block; margin-bottom: 1em; overflow-x: auto; }
.md pre { padding: .8em; border: 1px solid var(--book-line); }
.md li > p { margin-bottom: .3em; }
:host([data-pages]) img { max-height: calc(var(--page-height) - 2em); }
img.missing { min-width: 4em; min-height: 1.5em; outline: 1px dashed currentColor; }
figure { margin: 1em 0; }
table { display: block; max-width: 100%; overflow-x: auto; border-collapse: collapse; }
td, th { padding: .2em .5em; border-color: var(--book-line); }
pre { overflow-x: auto; white-space: pre-wrap; }
pre, code, kbd, samp { font-family: var(--font-family-mono); font-size: .9em; }
a { color: var(--book-link); }
a:not([href]) { color: inherit; }
a:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 1px; }
[role="doc-noteref"] { text-decoration: none; }
hr { border: 0; border-top: 1px solid var(--book-line); }
`)
}
