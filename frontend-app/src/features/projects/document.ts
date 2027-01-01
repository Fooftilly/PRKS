import type { ProjectDetail, ProjectLink } from '../../api/projects'
import { t } from '../../i18n'
import { noteLines } from '../../note-markdown/code-blocks'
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

/** A link to a place in a PDF, or a web address: the parts of a plain text that are more than text. */
const LINKED = /(\[\[pdf:[^\]|]+(?:\|[^\]]*)?\]\]|https?:\/\/[^\s<>[\]`*]+)/

/** A plain text of the project as Markdown that looks the same. */
const written = (text: string) => text.replace(/\r\n?/g, '\n').trim().split(/\n[ \t]*\n\s*/).map((paragraph) => paragraph.split('\n')
  .map((line) => line.trim().split(LINKED).map((part, at) => (at % 2 ? part : escapeMarkdown(part))).join('')).join('  \n')).join('\n\n')
const oneLine = (text: string) => escapeMarkdown(text.replace(/\s+/g, ' ').trim())
const heading = (level: number, text: string) => `${'#'.repeat(Math.min(level, DEEPEST))} ${oneLine(text)}`
const label = (text: string) => `**${oneLine(text)}**`

const FOOTNOTE = /(?<!`)(`+)(?!`)(?:(?!\n[ \t]*\n)[^])*?(?<!`)\1(?!`)|\[\^([^\]\s]+)\]/g

/**
 * The text of a note for a place under a heading of `level`: its headings go below that one, and its
 * footnotes get names that no other note of the document has.
 */
export function noteUnder(text: string, level: number, name: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  // The two lines after the text say if a code sample or a comment is still open there.
  const { code, continued } = noteLines((at) => (at < lines.length ? lines[at] : at === lines.length ? '' : 'x'), lines.length + 1)
  const deeper = (signs: number) => '#'.repeat(Math.min(signs + level, DEEPEST))
  const out: string[] = []
  let paragraph = 0
  lines.forEach((line, at) => {
    if (!continued[at]) paragraph = out.length
    const underline = !code[at] && continued[at] ? /^ {0,3}(=+|-+)[ \t]*$/.exec(line)?.[1] : undefined
    if (underline && !/^[ \t]*(?:>|[-+*][ \t]|\d{1,9}[.)][ \t])/.test(out[paragraph]!)) {
      const words = out.splice(paragraph).map((part) => part.trim()).join(' ')
      out.push(`${deeper(underline[0] === '=' ? 1 : 2)} ${words}`)
    } else out.push(code[at] ? line : line.replace(/^((?: {0,3}> ?)* {0,3})(#{1,6})(?=[ \t]|$)/, (_all, space: string, signs: string) => space + deeper(signs.length)))
  })
  if (code[lines.length + 1]) {
    let inside = lines.length
    while (code[inside - 1]) inside -= 1
    const opening = lines[inside - 1] ?? ''
    const fence = /^[ \t]*(?:`{3,}|~{3,})/.exec(opening)?.[0]
    const tag = /^[ \t]*<(pre|script|style|textarea)\b/i.exec(opening)?.[1]
    out.push(fence ?? (tag ? `</${tag}>` : '-->'))
  }
  let line = 0
  let from = 0
  const all = out.join('\n')
  const inCode = noteLines((at) => out[at], out.length - 1).code
  return all.replace(FOOTNOTE, (found: string, _ticks: string | undefined, id: string | undefined, at: number) => {
    line += all.slice(from, at).split('\n').length - 1
    from = at
    return id && !inCode[line] ? `[^${name}-${id}]` : found
  })
}

type LinkReader = (inner: string) => NoteLink

/** Reads what the links in the notes name. */
async function linkReader(withNames: boolean, signal: AbortSignal): Promise<LinkReader> {
  const [works, people, notes, known] = withNames ? await Promise.all([
    window.fetchWorks?.({ signal }), window.fetchPersons?.(), window.prksNoteRecords?.list(), window.fetchArguments?.(),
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
  const read = await linkReader(notes.size > 0, signal)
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
      : { page: [...new Set([from || String(first + 1), to || String(last + 1)])].join('–') }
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
