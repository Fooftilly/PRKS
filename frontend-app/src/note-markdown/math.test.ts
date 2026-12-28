import { afterEach, expect, it, vi } from 'vitest'
import { drawNoteMath, mathPlaceholder, watchNoteMath } from './math'

afterEach(() => {
  delete window.katex
  document.body.replaceChildren()
})

it('keeps the text of a formula when the styles of KaTeX cannot be loaded', async () => {
  const render = vi.fn()
  document.body.append(mathPlaceholder('x^2', false))
  watchNoteMath()
  window.katex = { render } as unknown as NonNullable<Window['katex']>
  document.querySelector('script[src*="katex"]')!.dispatchEvent(new Event('load'))
  document.querySelector('link[href*="katex"]')!.dispatchEvent(new Event('error'))
  document.body.append(mathPlaceholder('y^2', false))
  await new Promise((done) => setTimeout(done))
  drawNoteMath(document)
  expect(render).not.toHaveBeenCalled()
  expect(document.body.textContent).toBe('x^2y^2')
})
