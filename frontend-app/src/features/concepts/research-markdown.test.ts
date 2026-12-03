import { describe, expect, it } from 'vitest'
import easymdeSource from '../../../../frontend/vendor/easymde/easymde.min.js?raw'
import conceptsSource from '../../../../frontend/js/components/concepts.js?raw'

type ResearchWindow = Window & {
  EasyMDE?: unknown
  prksSanitizeMarkdownPreviewHtml?: (html: string) => string
  prksResearchMarkdownHtml?: (text: string) => string
}

describe('research markdown', () => {
  it('renders without leaving an editor in the page', () => {
    const win = window as ResearchWindow
    new Function(easymdeSource).call(window)
    expect(typeof win.EasyMDE).toBe('function')
    win.prksSanitizeMarkdownPreviewHtml = (html) => html
    new Function(conceptsSource).call(window)
    const before = document.body.children.length

    const html = win.prksResearchMarkdownHtml?.('**Fixture** concept') ?? ''

    expect(html).toContain('<strong>Fixture</strong>')
    expect(document.body.children.length).toBe(before)
    expect(document.querySelector('.EasyMDEContainer, .CodeMirror')).toBeNull()
  })
})
