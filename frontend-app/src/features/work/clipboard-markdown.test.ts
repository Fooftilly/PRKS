import { describe, expect, it } from 'vitest'
import { clipboardMarkdown, escapeNoteText } from './clipboard-markdown'

describe('Markdown of a clipboard', () => {
  it('keeps headings, bold, italic, links, lists, quotes and code', () => {
    expect(clipboardMarkdown(`<meta charset="utf-8"><h2>Shore <b>line</b></h2>
      <p>A <strong>bold</strong> and <i>slanted</i> <a href="https://example.org/a_(b)" title="t" onclick="x()">link</a>.</p>
      <ul><li>one<ul><li>deeper</li></ul></li><li><p>two</p></li></ul><ol start="3"><li>three</li><li>four</li></ol>
      <blockquote><p>Said</p><p>more</p></blockquote><p>Use <code>a_b*c</code></p><pre class="language-js"><span>if (a) {</span><br>  b\n}</pre>`))
      .toBe('## Shore line\n\nA **bold** and *slanted* [link](https://example.org/a_%28b%29).\n\n- one\n  - deeper\n- two\n\n3. three\n4. four\n\n> Said\n>\n> more\n\nUse `a_b*c`\n\n```js\nif (a) {\n  b\n}\n```')
  })

  it('leaves a table that would grow far beyond its HTML to the plain text', () => {
    const wide = `<tr>${'<td colspan="100">a</td>'.repeat(300)}</tr>`
    expect(clipboardMarkdown(`<b>a</b><table>${wide}${'<tr><td>b</td></tr>'.repeat(300)}</table>`)).toBeNull()
    expect(clipboardMarkdown(`<table>${'<tr><td colspan="100" rowspan="100">a</td><td>b</td></tr>'.repeat(3)}</table>`)).toBeNull()
  })

  it('keeps the spaces of code that the page shows', () => {
    expect(clipboardMarkdown('<p>a  <code style="white-space: pre">"b  c"</code>  d</p>')).toBe('a `"b  c"` d')
    expect(clipboardMarkdown('<p>a <code>b\n   c</code></p>')).toBe('a `b c`')
  })

  it('keeps code with very many backticks', () => {
    const code = 'a`'.repeat(200_000)
    expect(clipboardMarkdown(`<pre>${code}</pre>`)).toBe(`\`\`\`\n${code}\n\`\`\``)
  })

  it('leaves text in very many pieces to the plain paste', () => {
    expect(clipboardMarkdown(`<b>${'a<!---->'.repeat(200_000)}</b>`)).toBeNull()
  })

  it('keeps a backslash before a pipe inside a cell', () => {
    expect(clipboardMarkdown('<table><tr><th>a</th><th><code>x\\|y</code></th></tr><tr><td>b</td><td>x\\|y</td></tr></table>'))
      .toBe('| a | `x\\\\\\|y` |\n| --- | --- |\n| b | x\\\\\\|y |')
  })

  it('makes a table of a grid, and text of a table that is only layout', () => {
    expect(clipboardMarkdown('<table><tr><th>Name</th><th>Page | line</th></tr><tr><td><b>A</b></td><td>1<br>2</td></tr><tr><td colspan="2">all</td></tr></table>'))
      .toBe('| Name | Page \\| line |\n| --- | --- |\n| **A** | 1 2 |\n| all |  |')
    expect(clipboardMarkdown('<table><caption>Tides</caption><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table>'))
      .toBe('Tides\n\n| a | b |\n| --- | --- |\n| c | d |')
    expect(clipboardMarkdown('<table><tr><th>Group</th><th>Result</th></tr><tr><td rowspan="2">A</td><td>10</td></tr><tr><td>20</td></tr><tr><td>B</td><td>30</td></tr></table>'))
      .toBe('| Group | Result |\n| --- | --- |\n| A | 10 |\n|  | 20 |\n| B | 30 |')
    expect(clipboardMarkdown('<table><tr><td><table><tr><td><h1>Mail</h1></td><td><p>Hello</p></td></tr></table></td></tr></table>'))
      .toBe('# Mail\n\nHello')
  })

  it('reads the styles of Google Docs', () => {
    expect(clipboardMarkdown('<b style="font-weight:normal" id="docs-internal-guid-1"><h1><span style="font-weight:700">Title</span></h1><p><span style="font-weight:400">Plain </span><span style="font-weight:700;font-style:italic">both</span></p><ul><li><p><span>a</span></p></li><ul><li><p>b</p></li></ul></ul></b>'))
      .toBe('# Title\n\nPlain ***both***\n\n- a\n  - b')
  })

  it('reads the lists of Word', () => {
    const item = (level: number, mark: string, text: string) =>
      `<p class=MsoListParagraph style='margin-left:1in;mso-list:l0 level${level} lfo1'><![if !supportLists]><span><span style='mso-list:Ignore'>${mark}<span>&nbsp;&nbsp; </span></span></span><![endif]>${text}</p>`
    expect(clipboardMarkdown(`<p class=MsoNormal>Before</p>${item(1, '·', 'a')}${item(2, 'o', 'b')}${item(1, '·', 'c')}<p>Between</p>${item(1, '1.', 'd')}${item(1, '2.', 'e')}`))
      .toBe('Before\n\n- a\n  - b\n- c\n\nBetween\n\n1. d\n2. e')
  })

  it('takes nothing that a page could use against the reader', () => {
    expect(clipboardMarkdown('<p><a href="javascript:alert(1)">x</a> <a href="#n">[1]</a> <a href="data:text/html,1">y</a> <b>z</b><script>s()</script><img src="https://example.org/p.png" onerror="e()"><svg><a href="https://e.org">v</a></svg></p>'))
      .toBe('x [1] y **z**')
    for (const text of ['<span>[</span><span>[concept:Tides]]</span>', '[<!-- -->[concept:Tides]]', '[<u></u>[concept:Tides]]', '[<wbr>[concept:Tides]]', '[<b></b>[concept:Tides]]']) {
      expect(clipboardMarkdown(`<p>${text} <b>example</b></p>`)).toBe('\\[[concept:Tides]] **example**')
    }
    expect(clipboardMarkdown('<p>[<a href="https://a.example/">1</a>]</p>')).toBe('\\[[1](https://a.example/)]')
    expect(clipboardMarkdown('<p>\\[<a href="https://a.example/">1</a> [<i></i><a href="https://a.example/">2</a></p>'))
      .toBe('\\\\\\[[1](https://a.example/) \\[[2](https://a.example/)')
    expect(clipboardMarkdown('<p><b>&lt;img src=x onerror=y&gt; &amp;lt; [a](javascript:b) [[concept:C]]</b></p>'))
      .toBe('**\\<img src=x onerror=y> \\&lt; [a\\](javascript:b) \\[[concept:C]]**')
  })

  it('keeps brackets and backslashes as text around its own signs', () => {
    expect(clipboardMarkdown('<a href="https://example.org/">section ] end <code>a[0]</code></a>')).toBe('[section \\] end `a[0]`](https://example.org/)')
    expect(clipboardMarkdown('C:\\<b>x</b>')).toBe('C:\\\\**x**')
  })

  it('puts a link around a block on its first line', () => {
    expect(clipboardMarkdown('<a href="https://example.org/"><h3>News</h3><p>Text</p></a>')).toBe('### [News](https://example.org/)\n\nText')
  })

  it('leaves text without a format, and very long text, to the plain paste', () => {
    expect(clipboardMarkdown('<div style="font-family:monospace;white-space:pre"><div><span>  if a:</span></div></div>')).toBeNull()
    expect(clipboardMarkdown('')).toBeNull()
    expect(clipboardMarkdown(`<b>${'a'.repeat(2_000_001)}</b>`)).toBeNull()
  })

  it('leaves text that is made to be slow to the plain paste', () => {
    expect(clipboardMarkdown(`<b>x</b>${'<div>'.repeat(200)}`)).toBeNull()
    expect(clipboardMarkdown(`<b>x</b>${'<br>'.repeat(60_000)}`)).toBeNull()
    expect(clipboardMarkdown(`${'<div>'.repeat(50)}<b>x</b>`)).toBe('**x**')
  })

  it('puts a backslash only before signs that would become Markdown', () => {
    expect(escapeNoteText('snake_case [1] 2 * 3 a-b $5')).toBe('snake_case [1] 2 * 3 a-b $5')
    expect(escapeNoteText('$x$')).toBe('\\$x$')
    expect(escapeNoteText('*a* _b_ ==c== C:\\dir \\*')).toBe('\\*a\\* \\_b\\_ \\==c== C:\\\\dir \\\\\\*')
    expect(clipboardMarkdown('<p># a<br>- a<br>&gt; a<br>12. a<br>1) a<br>#tag <b>b</b> - c</p>')).toBe('\\# a\n\\- a\n\\> a\n12\\. a\n1\\) a\n#tag **b** - c')
  })
})
