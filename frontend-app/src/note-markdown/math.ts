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

/** Turns the formulas of `root` into MathML, which needs no styles or fonts of its own. One that cannot be read or drawn keeps its text. */
export async function mathToMarkup(root: ParentNode): Promise<void> {
  const waiting = root.querySelectorAll<HTMLElement>(`.${PENDING}`)
  const katex = waiting.length ? await loadKatex().catch(() => null) : null
  if (!katex) return
  for (const el of waiting) {
    const tex = el.textContent
    try {
      renderInto(el, katex, 'mathml')
    } catch {
      el.textContent = tex
    }
  }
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
