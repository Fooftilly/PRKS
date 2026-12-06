import { describe, expect, it } from 'vitest'
import easymdeSource from '../../../../frontend/vendor/easymde/easymde.min.js?raw'
import conceptsSource from '../../../../frontend/js/components/concepts.js?raw'
import { researchMarkdownHtml as argumentMarkdownHtml } from '../arguments/markdown'
import { researchMarkdownHtml } from './markdown'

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

  it('shows the translated empty sentence with the classic renderer loaded', () => {
    const win = window as ResearchWindow
    win.prksResearchMarkdownHtml = (text) => `<p>${text}</p>`
    window.prksI18n!.setPreference('en-XA')
    try {
      for (const html of [researchMarkdownHtml(' '), argumentMarkdownHtml('')]) {
        expect(html).toContain('meta-row')
        expect(html).toContain('⟦')
      }
      expect(researchMarkdownHtml('Text')).toBe('<p>Text</p>')
    } finally {
      window.prksI18n!.setPreference('en')
      delete win.prksResearchMarkdownHtml
    }
  })
})
