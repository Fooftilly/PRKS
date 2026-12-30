/** Clipboard text can come from any page. Text over a limit, also one made to be slow, is pasted as plain text. */
const MAX_HTML = 2_000_000
const MAX_ELEMENTS = 50_000
/** Keeps each list of nodes short enough to be the arguments of one call. */
const MAX_NODES = 100_000
const MAX_DEPTH = 100
const MAX_CELLS = 20_000

const MEANING = 'h1,h2,h3,h4,h5,h6,strong,em,a,li,blockquote,pre,code,table,hr,del'
const BLOCK = 'h1,h2,h3,h4,h5,h6,p,div,ul,ol,li,blockquote,pre,table,hr,section,article,main,header,footer,nav,aside,figure,figcaption,address,details,summary,form,fieldset,dl,dt,dd'
const HEADING = 'h1,h2,h3,h4,h5,h6'

/** Signs that make a block at the start of a line. */
const escapeStart = (text: string) => text
  .replace(/^(#{1,6}(?= |$)|[-+](?= )|>|=+$|-+$)/gm, '\\$1')
  .replace(/^(\d{1,9})([.)])(?= )/gm, '$1\\$2')

/** Only signs that would become Markdown get a backslash: `snake_case` and `[1]` stay readable. */
export function escapeNoteText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/`/g, '\\`')
    .replace(/\*(?=\S)|(?<=\S)\*/g, '\\*')
    .replace(/(?<![\p{L}\p{N}])_(?=\S)|(?<=\S)_(?![\p{L}\p{N}])/gu, '\\_')
    .replace(/~~/g, '\\~~')
    .replace(/==(?=[^\s=])/g, '\\==')
    .replace(/\[(?=[[^])/g, '\\[')
    .replace(/\](?=[([:])/g, '\\]')
    .replace(/<(?=[a-z/!?])/gi, '\\<')
    .replace(/&(?=#?\w{1,31};)/g, '\\&')
    .replace(/\$(?=[^\s$][^$\n]*\$)/g, '\\$')
}

function safeAddress(link: Element): string | null {
  const href = link.getAttribute('href')?.trim() ?? ''
  if (!/^(?:https?|mailto):/i.test(href) || !URL.canParse(href)) return null
  return href.replace(/[\s<>()[\]\\]/g, (sign) => `%${sign.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)
}

function rename(el: Element, tag: string): Element {
  const next = el.ownerDocument.createElement(tag)
  next.append(...el.childNodes)
  el.replaceWith(next)
  return next
}

function unwrap(el: Element): void {
  el.replaceWith(...el.childNodes)
}

/** Google Docs writes bold and italic as styles, and puts everything into a `b` that is not bold. */
function styledText(root: Element): void {
  for (const el of root.querySelectorAll<HTMLElement>('b, strong, i, em, span, font')) {
    const { fontWeight, fontStyle } = el.style
    const wasBold = el.matches('b, strong')
    const wasItalic = el.matches('i, em')
    const bold = fontWeight ? fontWeight.startsWith('bold') || Number(fontWeight) >= 600 : wasBold
    const italic = fontStyle ? fontStyle !== 'normal' : wasItalic
    if (el.closest(HEADING) || el.querySelector(BLOCK)) unwrap(el)
    else if (bold) {
      const strong = rename(el, 'strong')
      if (italic) {
        const em = el.ownerDocument.createElement('em')
        em.append(...strong.childNodes)
        strong.append(em)
      }
    } else if (italic) rename(el, 'em')
    else unwrap(el)
  }
  for (const el of root.querySelectorAll('strong, em')) {
    while (el.nextSibling?.nodeName === el.nodeName) {
      const next = el.nextSibling as Element
      el.append(...next.childNodes)
      next.remove()
    }
  }
}

/** Word writes each list item as a paragraph whose bullet is text. */
function wordLists(root: Element): void {
  const open: { list: Element; level: number }[] = []
  let last: Element | null = null
  for (const item of root.querySelectorAll<HTMLElement>('p[style*="mso-list"]')) {
    const level = Number(/mso-list:[^;]*\blevel(\d)/i.exec(item.getAttribute('style') ?? '')?.[1])
    if (!level) continue
    const mark = item.querySelector('[style*="mso-list:Ignore" i], [style*="mso-list: Ignore" i]')
    const tag = /^\s*\(?(?:\d+|[a-z]{1,4})[.)]/i.test(mark?.textContent ?? '') ? 'ol' : 'ul'
    mark?.remove()
    if (item.previousElementSibling !== last) open.length = 0
    while (open.length && open.at(-1)!.level > level) open.pop()
    let list = open.at(-1)
    if (!list || list.level < level) {
      const next = item.ownerDocument.createElement(tag)
      if (list) (list.list.lastElementChild ?? list.list).append(next)
      else {
        item.before(next)
        last = next
      }
      list = { list: next, level }
      open.push(list)
    }
    list.list.append(rename(item, 'li'))
  }
}

function lists(root: Element): void {
  // Google Docs puts a deeper list beside its item, not inside it.
  for (const list of root.querySelectorAll('ul > ul, ul > ol, ol > ul, ol > ol')) {
    const item = list.previousElementSibling
    if (item?.matches('li')) item.append(list)
  }
  for (const paragraph of root.querySelectorAll('li > p:first-child')) {
    if (!paragraph.parentElement!.querySelector(':scope > p + p')) unwrap(paragraph)
  }
}

/** A link around a whole block would break the Markdown, so it goes around the first line of text in it. */
function links(root: Element): void {
  for (const link of root.querySelectorAll('a')) {
    const address = safeAddress(link)
    const inner = [...link.querySelectorAll(BLOCK)].find((el) => el.textContent?.trim() && !el.querySelector(BLOCK))
    if (address && inner) {
      const next = link.ownerDocument.createElement('a')
      next.setAttribute('href', address)
      next.append(...inner.childNodes)
      inner.append(next)
    }
    if (!address || link.querySelector(BLOCK)) unwrap(link)
    else link.setAttribute('href', address)
  }
}

const cellsOf = (row: Element) => [...row.children].filter((cell) => cell.matches('td, th'))

/** Mails and old pages use tables for their layout. Only a grid of plain cells is a table. */
function tables(root: Element): void {
  for (const table of [...root.querySelectorAll('table')].reverse()) {
    const rows = [...table.querySelectorAll('tr')]
    const grid = rows.length > 1 && rows.some((row) => cellsOf(row).length > 1) &&
      !table.querySelector(`table, ul, ol, blockquote, pre, ${HEADING}, [data-prks-layout]`) &&
      rows.every((row) => cellsOf(row).every((cell) => cell.querySelectorAll('p, div').length <= 1))
    if (grid) continue
    for (const part of table.querySelectorAll('caption, td, th')) rename(part, 'div').setAttribute('data-prks-layout', '')
    for (const part of table.querySelectorAll('thead, tbody, tfoot, tr, colgroup')) unwrap(part)
    rename(table, 'div')
  }
}

/** Text that stands together becomes one node, so signs that belong together, such as `[[`, are seen together. */
function joinText(root: Element): void {
  const kept = `${BLOCK},strong,em,a,code,del,s,strike,br,caption,colgroup,col,thead,tbody,tfoot,tr,th,td`
  for (const el of root.querySelectorAll(`:not(${kept})`)) unwrap(el)
  const comments = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_COMMENT)
  const found: Node[] = []
  while (comments.nextNode()) found.push(comments.currentNode)
  for (const comment of found) comment.parentNode!.removeChild(comment)
  root.normalize()
}

function inline(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return escapeNoteText((node.nodeValue ?? '').replace(/\s+/g, ' '))
  if (node.nodeType !== Node.ELEMENT_NODE) return ''
  const el = node as Element
  if (el.matches('br')) return '\n'
  if (el.matches('code')) return codeSpan(el)
  let text = joined([...el.childNodes].map(inline))
  // Markdown allows no space inside the signs.
  const around = (before: string, after: string) => {
    const inner = text.trim()
    if (!inner) return text
    const from = text.length - text.trimStart().length
    return `${text.slice(0, from)}${before}${inner}${after}${text.slice(from + inner.length)}`
  }
  if (el.matches('strong')) return around('**', '**')
  if (el.matches('em')) return around('*', '*')
  if (el.matches('del, s, strike')) return around('~~', '~~')
  if (el.matches('a')) {
    text = text.replace(/`+[^`]*`+|\\.|[[\]]/gs, (part) => (part === '[' || part === ']' ? `\\${part}` : part))
    return around('[', `](${el.getAttribute('href')})`)
  }
  return text
}

/** A `[` before a link would make a link of PRKS with the `[` of the link. */
function joined(parts: string[]): string {
  const written = parts.filter(Boolean)
  for (let at = 1; at < written.length; at += 1) {
    const before = written[at - 1]!
    if (written[at]!.startsWith('[') && /(?<!\\)(?:\\\\)*\[$/.test(before)) {
      written[at - 1] = `${before.slice(0, -1)}\\[`
    }
  }
  return written.join('')
}

function fence(text: string, least: number): string {
  const longest = (text.match(/`+/g) ?? []).reduce((most, run) => Math.max(most, run.length), 0)
  return '`'.repeat(longest < least ? least : longest + 1)
}

/** Stands for a space of code that must stay, until the text around it is made even. */
const KEPT = '\uFDD0'

function codeSpan(code: Element): string {
  const source = code.textContent ?? ''
  const exact = code.closest('[style*="white-space: pre"], [style*="white-space:pre"], [style*="white-space: break-spaces"]')
  const text = exact ? source.trim().replace(/\s/g, KEPT) : source.replace(/\s+/g, ' ').trim()
  if (!text) return ''
  const marks = fence(text, 1)
  const gap = /^`|`$/.test(text) ? ' ' : ''
  return `${marks}${gap}${text}${gap}${marks}`
}

const paragraph = (text: string) => escapeStart(text.replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').trim())
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()

function preText(pre: Element): string {
  const language = /\blanguage-([\w+#-]+)/.exec(`${pre.className} ${pre.querySelector('code')?.className ?? ''}`)?.[1] ?? ''
  for (const line of pre.querySelectorAll('br')) line.replaceWith('\n')
  const text = (pre.textContent ?? '').replace(/\r\n?/g, '\n').replace(/\n$/, '')
  const marks = fence(text, 3)
  return `${marks}${language}\n${text}\n${marks}`
}

function listText(list: Element): string {
  let number = Number(list.getAttribute('start')) || 1
  const ordered = list.matches('ol')
  return [...list.children].map((item) => {
    const marker = ordered ? `${number++}. ` : '- '
    const parts = blocks(item)
    const text = parts.map((part, at) => (at ? (item.matches('li') && /^(?:- |\d+\. )/.test(part) ? '\n' : '\n\n') : '') + part).join('')
    return marker + text.replace(/\n(?=[^\n])/g, `\n${' '.repeat(marker.length)}`)
  }).join('\n')
}

const span = (cell: Element, name: string) => Math.min(100, Math.max(1, Number(cell.getAttribute(name)) || 1))

/** Whether the table stays small when merged cells and short rows are written in full. */
function fits(table: Element): boolean {
  let width = 0
  let cells = 0
  const rows = table.querySelectorAll('tr')
  for (const row of rows) {
    const own = cellsOf(row).reduce((sum, cell) => sum + span(cell, 'colspan'), 0)
    width = Math.max(width, own)
    // A cell that goes on below makes the rows under it wider.
    cells += cellsOf(row).reduce((sum, cell) => sum + span(cell, 'colspan') * span(cell, 'rowspan'), 0)
  }
  return cells <= MAX_CELLS && rows.length * width <= MAX_CELLS
}

function tableText(table: Element): string {
  // How many more rows a cell above takes, by column. Its text stands in its first row only.
  const taken: number[] = []
  const rows = [...table.querySelectorAll('tr')].map((row) => {
    const texts: string[] = []
    const skip = () => {
      while (taken[texts.length]) {
        taken[texts.length]! -= 1
        texts.push('')
      }
    }
    for (const cell of cellsOf(row)) {
      skip()
      // A `|` needs an odd number of backslashes before it, or it ends the cell.
      const text = oneLine(inline(cell)).replace(/(\\*)\|/g, (_, marks: string) => `${marks}${marks.length % 2 ? '\\\\' : '\\'}|`)
      for (let part = 0; part < span(cell, 'colspan'); part += 1) {
        taken[texts.length] = span(cell, 'rowspan') - 1
        texts.push(part ? '' : text)
      }
    }
    skip()
    return texts
  })
  const width = Math.max(...rows.map((row) => row.length))
  const lines = rows.map((row) => `| ${[...row, ...Array<string>(width - row.length).fill('')].join(' | ')} |`)
  lines.splice(1, 0, `|${' --- |'.repeat(width)}`)
  return lines.join('\n')
}

function block(el: Element): string[] {
  if (el.matches(HEADING)) {
    const text = oneLine(inline(el))
    return text ? [`${'#'.repeat(Number(el.nodeName[1]))} ${text}`] : []
  }
  if (el.matches('hr')) return ['---']
  if (el.matches('pre')) return [preText(el)]
  if (el.matches('table')) {
    const caption = el.querySelector('caption')
    return [...(caption ? blocks(caption) : []), tableText(el)]
  }
  if (el.matches('ul, ol')) return el.children.length ? [listText(el)] : []
  if (el.matches('blockquote')) return [blocks(el).join('\n\n').replace(/^(?=.)/gm, '> ').replace(/^$/gm, '>')]
  return blocks(el)
}

/** The blocks inside an element. Text between them is a paragraph of its own. */
function blocks(root: Element): string[] {
  const found: string[] = []
  let line: string[] = []
  const close = () => {
    const written = paragraph(joined(line))
    if (written) found.push(written)
    line = []
  }
  for (const node of root.childNodes) {
    const el = node.nodeType === Node.ELEMENT_NODE ? node as Element : null
    if (el && (el.matches(BLOCK) || el.querySelector(BLOCK))) {
      close()
      found.push(...block(el))
    } else line.push(inline(node))
  }
  close()
  return found
}

function withinLimits(root: Element): boolean {
  let depth = 0
  let nodes = 0
  let count = 0
  for (let el: Element | null = root; el;) {
    nodes += el.childNodes.length
    count += 1
    if (el.firstElementChild) {
      el = el.firstElementChild
      depth += 1
    } else {
      while (el && el !== root && !el.nextElementSibling) {
        el = el.parentElement
        depth -= 1
      }
      el = el === root ? null : el?.nextElementSibling ?? null
    }
    if (depth > MAX_DEPTH || count > MAX_ELEMENTS || nodes > MAX_NODES) return false
  }
  return true
}

/** Markdown for the HTML of a clipboard, or null when its plain text says the same. */
export function clipboardMarkdown(html: string): string | null {
  if (!html || html.length > MAX_HTML) return null
  // This document is inert: it runs no script and loads nothing.
  const { body } = new DOMParser().parseFromString(html, 'text/html')
  if (!withinLimits(body)) return null
  for (const el of body.querySelectorAll('script, style, noscript, template, title, meta, link, svg, img, picture, video, audio, iframe, object, embed, button, input, select, textarea, [hidden], [aria-hidden="true"], annotation')) el.remove()
  wordLists(body)
  styledText(body)
  links(body)
  lists(body)
  tables(body)
  joinText(body)
  if ([...body.querySelectorAll('table')].some((table) => !fits(table))) return null
  if (!body.querySelector(MEANING)) return null
  return blocks(body).join('\n\n').replaceAll(KEPT, ' ') || null
}
