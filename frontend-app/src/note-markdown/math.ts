import { t } from '../i18n'

type Katex = NonNullable<Window['katex']>

const ROOT = '/vendor/katex/'
const PENDING = 'note-math--pending'
let loading: Promise<Katex> | null = null
let ready: Katex | null = null
let watching = false

function loadKatex(): Promise<Katex> {
  loading ??= new Promise<Katex>((resolve, reject) => {
    const style = document.createElement('link')
    style.rel = 'stylesheet'
    style.href = `${ROOT}katex.min.css`
    const script = document.createElement('script')
    script.src = `${ROOT}katex.min.js`
    let left = 2
    const loaded = () => {
      left -= 1
      const katex = window.katex
      if (left) return
      if (katex) resolve(ready = katex)
      else reject(new Error('katex'))
    }
    const failed = () => {
      script.remove()
      style.remove()
      reject(new Error('katex'))
    }
    for (const part of [style, script]) {
      part.onload = loaded
      part.onerror = failed
    }
    document.head.append(style, script)
  })
  loading.catch(() => { loading = null })
  return loading
}

/** The text of a formula until KaTeX draws it, or for good where KaTeX cannot be loaded. */
export function mathPlaceholder(tex: string, block: boolean): HTMLElement {
  const el = document.createElement('span')
  el.className = `note-math ${block ? 'note-math--block ' : ''}${PENDING}`
  el.textContent = tex
  return el
}

function renderInto(el: HTMLElement, katex: Katex, output: 'htmlAndMathml' | 'mathml' = 'htmlAndMathml'): void {
  katex.render(el.textContent ?? '', el, {
    displayMode: el.classList.contains('note-math--block'), throwOnError: true, strict: false, trust: false, maxSize: 20, output,
  })
}

function draw(el: HTMLElement, katex: Katex): void {
  const tex = el.textContent ?? ''
  el.classList.remove(PENDING)
  try {
    renderInto(el, katex)
  } catch {
    el.classList.add('note-math--error')
    const message = document.createElement('small')
    message.textContent = t('work.notes.formulaError')
    el.replaceChildren(tex, ' ', message)
  }
}

/** Draws the waiting formulas under `root` when KaTeX is there already. */
export function drawNoteMath(root: ParentNode): void {
  const katex = ready
  if (!katex) return
  for (const el of root.querySelectorAll<HTMLElement>(`.${PENDING}`)) draw(el, katex)
}

export const TEX = 'note-math__tex'

/**
 * Puts MathML, which needs no styles or fonts of its own, after the text of each formula of `root`, and answers it. A
 * formula that cannot be read or drawn has its text alone. The text stands in the same element each time, so that places
 * in the text do not depend on KaTeX.
 */
export async function mathToMarkup(root: ParentNode): Promise<Element[]> {
  const waiting = root.querySelectorAll<HTMLElement>(`.${PENDING}`)
  const katex = waiting.length ? await loadKatex().catch(() => null) : null
  const drawn: Element[] = []
  for (const el of waiting) {
    const text = document.createElement('span')
    text.textContent = el.textContent
    let formula: Element | null = null
    try {
      if (katex) {
        renderInto(el, katex, 'mathml')
        formula = el.querySelector('math')
      }
    } catch { /* The text says what was written. */ }
    el.replaceChildren(text, ...(formula ? [formula] : []))
    if (!formula) continue
    text.className = TEX
    drawn.push(formula)
  }
  return drawn
}

/** From the first formula on, every formula that comes into the page is drawn. */
export function watchNoteMath(): void {
  const show = () => drawNoteMath(document)
  if (!watching) {
    watching = true
    const waiting = document.getElementsByClassName(PENDING)
    new MutationObserver(() => { if (waiting.length) show() }).observe(document.body, { childList: true, subtree: true })
  }
  loadKatex().then(() => {
    show()
    // The service worker keeps what the page asked for. Another formula can need another font while offline.
    for (const font of document.fonts ?? []) if (font.family.includes('KaTeX')) font.load().catch(() => undefined)
  }, () => undefined)
}
