/** What a note says, apart from any file format. The readers fill it and the writers of .docx and .odt read it. */

export interface Marks {
  readonly bold?: boolean
  readonly italic?: boolean
  readonly strike?: boolean
  readonly code?: boolean
  readonly mark?: boolean
  readonly sup?: boolean
  readonly sub?: boolean
}

export interface TextRun {
  readonly kind: 'text'
  readonly text: string
  readonly marks: Marks
  readonly href?: string
}

export interface Picture {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly type: 'png' | 'jpeg' | 'gif'
  readonly width: number
  readonly height: number
}

export type Inline =
  | TextRun
  | { readonly kind: 'break' }
  | { readonly kind: 'picture'; readonly src: string; readonly alt: string }
  /** `id` is the name that the note gives it; a footnote that a citation makes has none. */
  | { readonly kind: 'footnote'; readonly blocks: readonly Block[]; readonly id?: string }
  /** One more reference to a footnote that is already in the text. */
  | { readonly kind: 'footnoteAgain'; readonly id: string }
  /** A link of the note that is not text yet. */
  | { readonly kind: 'reference'; readonly at: number; readonly marks: Marks }

export type Align = 'left' | 'center' | 'right'

export interface TableCell {
  readonly inlines: readonly Inline[]
  readonly align: Align
}

export type Block =
  | { readonly kind: 'paragraph'; readonly inlines: readonly Inline[]; readonly role?: 'title' | 'bibliography' | 'annotation' }
  | { readonly kind: 'heading'; readonly level: number; readonly inlines: readonly Inline[] }
  | { readonly kind: 'code'; readonly text: string }
  | { readonly kind: 'quote'; readonly blocks: readonly Block[] }
  | { readonly kind: 'list'; readonly ordered: boolean; readonly start: number; readonly items: readonly (readonly Block[])[] }
  | { readonly kind: 'table'; readonly rows: readonly { readonly header: boolean; readonly cells: readonly TableCell[] }[] }
  | { readonly kind: 'rule' }

export interface ExportDocument {
  readonly title: string
  readonly blocks: readonly Block[]
  readonly pictures: ReadonlyMap<string, Picture>
}

export const plain = (text: string, marks: Marks = {}): TextRun => ({ kind: 'text', text, marks })

/** The title as the first line; a document can have none. */
export const titleOf = ({ title }: ExportDocument): Block[] =>
  title ? [{ kind: 'paragraph', role: 'title', inlines: [plain(title)] }] : []

export interface InlinePlace {
  readonly heading: boolean
  readonly inNote: boolean
  /** The number of the footnote around the part, or of one that would start here. */
  readonly note: number
}

/** The same blocks with each inline part, also of the footnotes, replaced by what `change` makes of it. */
export function mapInlines(
  blocks: readonly Block[], change: (inline: Inline, place: InlinePlace) => readonly Inline[],
  numbers = { last: 0 }, note = 0,
): Block[] {
  const list = (inlines: readonly Inline[], heading = false): Inline[] => inlines.flatMap((inline) => {
    if (inline.kind !== 'footnote') {
      const made = change(inline, { heading, inNote: note > 0, note: note || numbers.last + 1 })
      if (!note) numbers.last += made.filter(({ kind }) => kind === 'footnote').length
      return made
    }
    const number = numbers.last += 1
    return [{ ...inline, blocks: mapInlines(inline.blocks, change, numbers, number) }]
  })
  return blocks.map((block): Block => {
    switch (block.kind) {
      case 'paragraph':
        return { ...block, inlines: list(block.inlines) }
      case 'heading':
        return { ...block, inlines: list(block.inlines, true) }
      case 'quote':
        return { ...block, blocks: mapInlines(block.blocks, change, numbers, note) }
      case 'list':
        return { ...block, items: block.items.map((item) => mapInlines(item, change, numbers, note)) }
      case 'table':
        return {
          ...block,
          rows: block.rows.map((row) => ({ ...row, cells: row.cells.map((cell) => ({ ...cell, inlines: list(cell.inlines) })) })),
        }
      default:
        return block
    }
  })
}
