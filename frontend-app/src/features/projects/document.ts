import { prksApiRequest } from '../../api/http'
import type { ProjectDetail, ProjectLink } from '../../api/projects'
import { t } from '../../i18n'
import { codeLines, noteLines } from '../../note-markdown/code-blocks'
import { INLINE_FORMULA, LONG_FORMULA } from '../../note-markdown/formulas'
import { escapeMarkdown } from '../note-export/markdown'
import type { NoteLink, NotePart, PartedSource } from '../note-export/source'
import { readNoteText, type NoteText } from '../notes/records'
import {
  evidenceGroups, evidenceLabel, linkLabel, linkRoleLabel, projectLinkGroups, questionForest, questionKindLabel, questionStateLabel,
  targetTypeLabel, type QuestionNode,
} from './view'

/** How many notes are read at one time. */
const AT_ONCE = 4
const DEEPEST = 6

const PDF_LINK = /(\[\[pdf:[^\]|]+(?:\|[^\]]*)?\]\])/
/** A web address, without the signs after it that belong to the sentence. */
const ADDRESS = /((?<![\w/.])(?:https?:\/\/|www\.)(?:[^\s<>()[\]`]|\([^\s<>()[\]`]*\)|\[[^\s<>()[\]`]*\])*(?:[^\s<>()[\]`*.,:;!?'"]|\([^\s<>()[\]`]*\)|\[[^\s<>()[\]`]*\]))/i

/** One line of plain text as Markdown that looks the same. */
const plainLine = (text: string) => text.split(ADDRESS).map((part, at) => {
  if (at % 2 === 0) return escapeMarkdown(part)
  // i18n-exempt: Markdown around an address
  return /^www/i.test(part) ? `[${escapeMarkdown(part)}](<http://${part}>)` : `<${part}>`
}).join('')

/** A plain text of the project as Markdown that looks the same. */
const written = (text: string) => text.replace(/\r\n?/g, '\n').trim().split(/\n[ \t]*\n\s*/).map((paragraph) => paragraph.split('\n')
  .map((line) => line.trim().split(PDF_LINK).map((part, at) => (at % 2 ? part : plainLine(part))).join('')).join('  \n')).join('\n\n')
const oneLine = (text: string) => plainLine(text.replace(/\s+/g, ' ').trim())
const heading = (level: number, text: string) => `${'#'.repeat(Math.min(level, DEEPEST))} ${oneLine(text)}`
const label = (text: string) => `**${oneLine(text)}**`

/** What comes before the text of a line in quotes, lists and footnotes. */
const BOXES = /^(?:[ \t]*(?:>|[-+*](?=[ \t])|\d{1,9}[.)](?=[ \t])|\[\^[^\]\s]+\]:))*[ \t]*/
const SPAN = '(?<!`)(`+)(?!`)(?:(?!\\n[ \\t]*\\n)[^])*?(?<!`)\\1(?!`)'
/** Escaped signs, code, formulas, tags, addresses and the titles after them: a sign in them names nothing. */
const LITERAL = [
  /\\[^\n]/.source,
  SPAN,
  LONG_FORMULA,
  INLINE_FORMULA,
  /https?:\/\/(?:[^\s<>[\]]|\[[^\s<>[\]]*\])*/.source,
  /(?:(?<=\]\()|(?<=^[ \t>*+\-\d.)]*\[(?:\\[^]|[^[\]\\])*\]:)(?=\s*[^\s[]))\s*(?:<[^<>\n]*>|(?:[^\s()<>]|\([^\s()<>]*\))+)(?:\s+(?:"[^"]*"|'[^']*'))?/.source,
  /<[a-z/!][^<>]*>/.source,
].join('|')
const FOOTNOTE = new RegExp(`${LITERAL}|\\[\\^([^\\]\\s]+)\\]`, 'gim')
const LABEL = '\\[((?:\\\\[^]|[^\\[\\]\\\\^])(?:\\\\[^]|[^\\[\\]\\\\])*)\\]'
const TITLE = /(?:"[^"]*"|'[^']*'|\([^()]*\))/.source
const TARGET = `(?:<[^<>]*>|[^\\s<]\\S*)(?:[ \\t]+${TITLE})?[ \\t]*$`
/** A line that gives an address, or only the name for the one on the next line. */
const DEFINED = new RegExp(`^${LABEL}:[ \\t]*(?:$|(${TARGET}))`)
/** The address or the title of a short name, on a line after the name. */
const GOES_ON = new RegExp(`^(?:${TARGET}|${TITLE}[ \\t]*$)`)
/** A short name of an address, `[name]`, `[text][name]` or `[name]: address`, but not a link of PRKS. */
const NAMED = new RegExp(`${LITERAL}|\\[\\[[^\\]]*\\]\\]|\\[\\^[^\\]\\s]+\\]|${LABEL}(\\[\\]|:)?`, 'gim')
const nameKey = (name: string) => name.trim().replace(/\s+/g, ' ').toLowerCase()

const LONG = new RegExp(`^${LONG_FORMULA}[ \\t]*$`, 'm')

/** The lines of the formulas that have their lines for themselves. */
function formulaLines(lines: readonly string[], code: readonly boolean[]): Set<number> {
  const inside = new Set<number>()
  lines.forEach((line, at) => {
    const rest = line.slice(BOXES.exec(line)![0].length)
    if (inside.has(at) || code[at] || !rest.startsWith('$$')) return
    const found = LONG.exec([rest, ...lines.slice(at + 1)].join('\n'))
    if (found?.index === 0) found[0].split('\n').forEach((_line, after) => inside.add(at + after))
  })
  return inside
}

/** The text of the heading that `line` underlines, with the boxes around it. */
function underlined(paragraph: readonly string[], line: string): [boxes: string, words: string] | null {
  const boxes = BOXES.exec(paragraph[0] ?? '')![0]
  const before = BOXES.exec(line)![0]
  const marked = /[^\s>]/.test(boxes)
  if (boxes.split('>').length !== before.split('>').length || before.length < (marked ? boxes.length : boxes.length - 3)) return null
  return [boxes, paragraph.map((part, at) => (at ? part.replace(/^[ \t>]+/, '') : part.slice(boxes.length)).trim()).join(' ')]
}

/**
 * The text of a note for a place under a heading of `level`: its headings go below that one, and its
 * footnotes and short names of addresses are its own in the whole document.
 */
export function noteUnder(text: string, level: number, name: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const { code, continued } = noteLines((at) => lines[at], lines.length - 1)
  const deeper = (signs: number) => '#'.repeat(Math.min(signs + level, DEEPEST))
  const out: string[] = []
  const names = new Set<string>()
  const footnotes = new Set<string>()
  const definitions = new Set<number>()
  let paragraph = 0
  /** Whether all lines of the paragraph so far give addresses for short names. */
  let defining = false
  const formula = formulaLines(lines, code)
  lines.forEach((line, at) => {
    if (formula.has(at)) {
      paragraph = out.push(line)
      defining = false
      return
    }
    const boxes = code[at] ? '' : BOXES.exec(line)![0]
    const rest = line.slice(boxes.length)
    for (const [, id] of boxes.matchAll(/\[\^([^\]\s]+)\]:/g)) footnotes.add(id!)
    if (!continued[at]) paragraph = out.length
    const signs = continued[at] ? /^(=+|-+)[ \t]*$/.exec(rest)?.[1] : undefined
    const [, label, target] = (code[at] || (continued[at] && !defining) ? null : DEFINED.exec(rest)) ?? []
    const defined = !!label && (!!target || (!!continued[at + 1] && GOES_ON.test(lines[at + 1]!.replace(/^[ \t>]+/, ''))))
    if (defined) {
      names.add(nameKey(label))
      definitions.add(out.length)
    }
    defining = defined || (!!continued[at] && defining && GOES_ON.test(rest))
    const title = signs ? underlined(out.slice(paragraph), line) : null
    if (title) out.splice(paragraph, out.length, `${title[0]}${deeper(signs!.startsWith('=') ? 1 : 2)} ${title[1]}`)
    else if (code[at] || continued[at]) out.push(line)
    else {
      out.push(boxes + rest.replace(/^#{1,6}(?=[ \t]|$)/, (found) => deeper(found.length)))
    }
  })
  const inCode = noteLines((at) => out[at], out.length - 1).code
  /** Writes each match outside code again. `write` gets the line, where it starts, and its parts. */
  const outsideCode = (all: string, pattern: RegExp, write: (line: number, at: number, found: string, ...parts: (string | undefined)[]) => string) => {
    let line = 0
    let from = 0
    return all.replace(pattern, (...found) => {
      const at = found.findIndex((part) => typeof part === 'number')
      line += all.slice(from, found[at]).split('\n').length - 1
      from = found[at]
      return inCode[line] ? found[0] : write(line, from, found[0], ...found.slice(1, at))
    })
  }
  const noted = outsideCode(out.join('\n'), FOOTNOTE, (_line, _at, found, _ticks, id) => (id && footnotes.has(id) ? `[^${name}-${id}]` : found))
  if (names.size === 0) return noted
  /** Where the last link or footnote ends: a name after it is a link of its own. */
  let ended = 0
  return outsideCode(noted, NAMED, (line, at, found, _ticks, label, after = '') => {
    const end = at + found.length
    if (found.startsWith(`[^${name}-`)) ended = end
    if (!label || !names.has(nameKey(label))) return found
    const colon = after === ':' ? after : ''
    if (colon && definitions.has(line)) return `[${name}-${label}]${colon}`
    const next = noted[end] ?? ''
    if (at !== ended && closesText(noted, at - 1)) {
      ended = end - colon.length
      return `[${name}-${label}]${after}`
    }
    if (!after && (next === '(' || next === '[')) return found
    ended = end - colon.length
    return `[${label}][${name}-${label}]${colon}`
  })
}

/** Whether the sign at `end` closes a text in brackets, which can be the text of a link. */
function closesText(text: string, end: number): boolean {
  if (text[end] !== ']') return false
  let depth = 0
  for (let at = end; at >= 0; at -= 1) {
    if (text[at - 1] === '\\') continue
    if (text[at] === ']') depth += 1
    else if (text[at] === '[' && (depth -= 1) === 0) return true
    else if (text[at] === '\n' && text[at - 1] === '\n') return false
  }
  return false
}

type LinkReader = (inner: string) => NoteLink

/** A link that can name a file, which is then cited. Every other link only becomes its name. */
const OF_FILE = /\[\[(?!\s*(?:concept|concept-encoded|argument|position|person|note|pdf):)/i

function namesFile(text: string): boolean {
  const lines = text.split(/\r\n?|\n/)
  const code = codeLines((at) => lines[at], lines.length - 1)
  return OF_FILE.test(lines.filter((_line, at) => !code[at]).join('\n').replace(new RegExp(SPAN, 'g'), ''))
}

/** Reads what the links in the notes name. */
async function linkReader(texts: readonly string[], signal: AbortSignal): Promise<LinkReader> {
  const linked = texts.some((text) => text.includes('[['))
  const list = (path: string) => prksApiRequest(path, { signal }) as Promise<readonly unknown[]>
  /** Without the list, the link keeps the name that the note gives it. */
  const orNone = <T>(read: Promise<readonly T[]> | undefined) => read?.catch(() => [])
  const [works, people, notes, known] = linked ? await Promise.all([
    // Without the files, a link would silently lose its citation.
    texts.some(namesFile) ? list('/api/works') : [],
    orNone(list('/api/persons')), orNone(window.prksNoteRecords?.list()), window.fetchArguments?.(),
  ]) : []
  signal.throwIfAborted()
  return window.prksNoteLinkReader?.(works ?? [], people ?? [], notes ?? [], known ?? []) ?? ((inner) => ({ text: inner }))
}

async function readNotes(ids: Iterable<string>, signal: AbortSignal): Promise<Map<string, NoteText>> {
  const waiting = [...new Set(ids)]
  const notes = new Map<string, NoteText>()
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let id = waiting.shift(); id !== undefined; id = waiting.shift()) {
      signal.throwIfAborted()
      const note = await readNoteText(id, signal)
      if (note) notes.set(id, note)
    }
  }))
  return notes
}

/** The whole project as one text: its questions are the headings, with their files, quotes and notes below. */
export async function projectDocument(project: ProjectDetail, signal: AbortSignal): Promise<PartedSource> {
  const notes = await readNotes(project.links.flatMap(({ target }) => (target.type === 'note' ? [target.id] : [])), signal)
  const read = await linkReader([...notes.values()].map(({ text }) => text), signal)
  const parts: NotePart[] = []
  const cited: NoteLink[] = []
  const placed = new Set<string>()
  let blocks: string[] = []

  const cite = (link: NoteLink) => `[[@${cited.push(link) - 1}]]`
  const own: LinkReader = (inner) => cited[Number(/^@(\d+)$/.exec(inner)?.[1] ?? NaN)] ?? read(inner)
  const close = () => {
    if (blocks.length) parts.push({ text: blocks.join('\n\n'), link: own })
    blocks = []
  }

  const quoted = ({ target, note }: ProjectLink): string => {
    const passage = target.passage!
    const { page_index_start: first, page_index_end: last, page_label_start: from, page_label_end: to } = passage
    // The pages of a file that was replaced are not those of the file that PRKS has now.
    const pages = passage.source_state === 'current' && passage.asset_primary && passage.asset_state === 'active'
      ? { pageIndex: first, lastPageIndex: last }
      : { page: [...new Set([from || String(first + 1), to || String(last + 1)])].join('–'), pageCounted: !from || !to }
    const source = cite({ text: passage.title, oldTitle: passage.work_title, work: passage.work_id, ...pages })
    return [`${written(passage.quote)}\n\n${source}`.replace(/^/gm, '> '), ...(note ? [written(note)] : [])].join('\n\n')
  }

  const item = (link: ProjectLink): string => {
    const { type, id } = link.target
    const name = linkLabel(link)
    const line = type === 'work'
      ? cite({ text: name, work: id }) + (link.locator ? `, ${oneLine(link.locator)}` : '')
      : `${oneLine(name)} (${oneLine(targetTypeLabel(type))})`
    return `- ${[line, ...(link.note ? [written(link.note)] : [])].join('\n\n').replace(/\n(?=.)/g, '\n  ')}`
  }

  const group = (title: string, links: readonly ProjectLink[]) => {
    const rows = links.filter(({ target }) => target.type !== 'note')
    if (!rows.length) return
    const quotes = rows.filter(({ target }) => target.passage)
    const items = rows.filter(({ target }) => !target.passage)
    blocks.push(label(title), ...(items.length ? [items.map(item).join('\n')] : []), ...quotes.map(quoted))
  }

  const notesOf = (links: readonly ProjectLink[], level: number) => {
    for (const link of links) {
      if (link.target.type !== 'note') continue
      const note = notes.get(link.target.id)
      const again = placed.has(link.target.id)
      blocks.push(heading(level, note?.name || linkLabel(link)))
      if (link.question_id && link.role !== 'related') blocks.push(`*${oneLine(linkRoleLabel(link.role))}*`)
      if (link.note) blocks.push(written(link.note))
      if (again) blocks.push(`*${oneLine(t('projects.document.above'))}*`)
      if (!note?.text.trim() || again) continue
      placed.add(link.target.id)
      close()
      parts.push({ text: noteUnder(note.text, Math.min(level, DEEPEST), `n${placed.size}`), link: read })
    }
  }

  const question = ({ question: asked, links, children }: QuestionNode, level: number): void => {
    blocks.push(
      heading(level, asked.statement),
      `*${oneLine(`${questionKindLabel(asked.kind)} · ${questionStateLabel(asked.state)}`)}*`,
      ...(asked.notes.trim() ? [written(asked.notes)] : []),
      ...(asked.resolution.trim() ? [label(t('projects.question.resolution')), written(asked.resolution)] : []),
    )
    for (const { role, links: linked } of evidenceGroups(links)) group(evidenceLabel(role), linked)
    notesOf(links, level + 1)
    for (const child of children) question(child, level + 1)
  }

  for (const [title, text] of [
    ['projects.detail.purpose', project.purpose], ['projects.detail.scope', project.scope], ['projects.detail.description', project.description],
  ] as const) if (text.trim()) blocks.push(label(t(title)), written(text))
  const { questions, openProblems } = questionForest(project)
  for (const node of [...questions, ...openProblems]) question(node, 1)
  const direct = projectLinkGroups(project.links)
  if (direct.length) blocks.push(heading(1, t('projects.detail.links')))
  for (const { type, links } of direct) group(targetTypeLabel(type), links)
  notesOf(project.links.filter((link) => !link.question_id), 2)
  close()
  return { title: project.title, style: '', parts }
}
