import { plain, titleOf, type Block, type ExportDocument, type Inline, type Marks, type Picture } from './model'
import { escapeXml, tag, XML } from './xml'
import { zip } from './zip'

const OASIS = 'urn:oasis:names:tc:opendocument:xmlns'
const NAMES = {
  'xmlns:office': `${OASIS}:office:1.0`, 'xmlns:style': `${OASIS}:style:1.0`, 'xmlns:text': `${OASIS}:text:1.0`,
  'xmlns:table': `${OASIS}:table:1.0`, 'xmlns:draw': `${OASIS}:drawing:1.0`, 'xmlns:fo': `${OASIS}:xsl-fo-compatible:1.0`,
  'xmlns:svg': `${OASIS}:svg-compatible:1.0`, 'xmlns:xlink': 'http://www.w3.org/1999/xlink', 'xmlns:dc': 'http://purl.org/dc/elements/1.1/',
  'office:version': '1.3',
}
const TYPE = 'application/vnd.oasis.opendocument.text'
/** Centimetres of one pixel, and of the text of an A4 page between margins of 2.5 cm. */
const PIXEL = 2.54 / 96
const MAX_WIDTH = 16
const MAX_HEIGHT = 22.5
const cm = (value: number) => `${value.toFixed(3)}cm`

/** Spaces that XML would lose. */
function words(text: string): string {
  return escapeXml(text.replace(/\t/g, '    '))
    .replace(/ {2,}/g, (spaces) => ` ${tag('text:s', { 'text:c': spaces.length - 1 })}`)
    .replace(/^ /, '<text:s/>')
    .replace(/\n/g, '<text:line-break/>')
}

function textProperties(marks: Marks): string {
  return tag('style:text-properties', {
    'fo:font-weight': marks.bold ? 'bold' : undefined, 'style:font-weight-complex': marks.bold ? 'bold' : undefined,
    'fo:font-style': marks.italic ? 'italic' : undefined, 'style:font-style-complex': marks.italic ? 'italic' : undefined,
    'style:text-line-through-style': marks.strike ? 'solid' : undefined,
    'style:font-name': marks.code ? 'Mono' : undefined,
    'fo:background-color': marks.mark ? '#ffff00' : undefined,
    'style:text-position': marks.sup ? 'super 58%' : marks.sub ? 'sub 58%' : undefined,
  })
}

/** The number of a footnote stands right before its text. */
function spaced([first, ...rest]: readonly Block[]): readonly Block[] {
  return first?.kind === 'paragraph' ? [{ ...first, inlines: [plain(' '), ...first.inlines] }, ...rest] : first ? [first, ...rest] : []
}

interface Place {
  readonly style: string
  readonly indent: number
}

class Writer {
  /** The styles that only this text needs, by their content. */
  private readonly automatic = new Map<string, string>()
  readonly media = new Map<Picture, string>()
  private notes = 0
  private readonly namedNotes = new Map<string, number>()
  private tables = 0
  private frames = 0

  constructor(private readonly source: ExportDocument) {}

  styles(): string {
    return [...this.automatic].map(([written, name]) => written.replace('style:name=""', `style:name="${name}"`)).join('')
  }

  private named(family: string, inside: string, parent?: string): string {
    const written = tag('style:style', { 'style:name': '', 'style:family': family, 'style:parent-style-name': parent }, inside)
    let name = this.automatic.get(written)
    if (!name) this.automatic.set(written, name = `A${this.automatic.size + 1}`)
    return name
  }

  private picture(src: string, alt: string): string {
    const picture = this.source.pictures.get(src)
    if (!picture) return words(alt)
    let file = this.media.get(picture)
    if (!file) this.media.set(picture, file = `Pictures/image${this.media.size + 1}.${picture.type}`)
    const width = picture.width * PIXEL
    const height = picture.height * PIXEL
    const scale = Math.min(1, MAX_WIDTH / width, MAX_HEIGHT / height)
    return tag('draw:frame', {
      'draw:name': `Picture ${this.frames += 1}`, 'text:anchor-type': 'as-char',
      'svg:width': cm(Math.max(0.03, width * scale)), 'svg:height': cm(Math.max(0.03, height * scale)),
    }, tag('draw:image', { 'xlink:href': file, 'xlink:type': 'simple', 'xlink:show': 'embed', 'xlink:actuate': 'onLoad' }) +
      (alt && `<svg:desc>${escapeXml(alt)}</svg:desc>`))
  }

  inlines(inlines: readonly Inline[]): string {
    return inlines.map((inline) => {
      switch (inline.kind) {
        case 'break':
          return tag('text:line-break')
        case 'picture':
          return this.picture(inline.src, inline.alt)
        case 'footnote': {
          const number = this.notes += 1
          if (inline.id) this.namedNotes.set(inline.id, number)
          return tag('text:note', { 'text:id': `ftn${number}`, 'text:note-class': 'footnote' },
            tag('text:note-citation', {}, String(number)) +
            tag('text:note-body', {}, this.blocks(spaced(inline.blocks), { style: 'Footnote', indent: 0 }) || tag('text:p', { 'text:style-name': 'Footnote' })))
        }
        case 'footnoteAgain': {
          const number = this.namedNotes.get(inline.id)
          return number ? tag('text:span', { 'text:style-name': this.named('text', textProperties({ sup: true })) }, tag('text:note-ref', {
            'text:note-class': 'footnote', 'text:reference-format': 'text', 'text:ref-name': `ftn${number}`,
          }, String(number))) : ''
        }
        case 'reference':
          return ''
        default: {
          const properties = textProperties(inline.marks)
          const text = properties === '<style:text-properties/>' ? words(inline.text)
            : tag('text:span', { 'text:style-name': this.named('text', properties) }, words(inline.text))
          return inline.href ? tag('text:a', { 'xlink:type': 'simple', 'xlink:href': inline.href }, text) : text
        }
      }
    }).join('')
  }

  private paragraph(inside: string, place: Place, style = place.style, properties: Record<string, string> = {}): string {
    const more = place.indent ? { 'fo:margin-left': cm(place.indent), ...properties } : properties
    const name = Object.keys(more).length ? this.named('paragraph', tag('style:paragraph-properties', more), style) : style
    return tag('text:p', { 'text:style-name': name }, inside)
  }

  blocks(blocks: readonly Block[], place: Place): string {
    return blocks.map((block) => {
      switch (block.kind) {
        case 'heading':
          return tag('text:h', { 'text:style-name': `Heading_20_${block.level}`, 'text:outline-level': block.level }, this.inlines(block.inlines))
        case 'code':
          return this.paragraph(words(block.text), place, 'Preformatted_20_Text')
        case 'quote':
          return this.blocks(block.blocks, { style: place.style === 'Text_20_body' ? 'Quotations' : place.style, indent: place.indent + 1 })
        case 'list':
          return tag('text:list', { 'text:style-name': block.ordered ? 'Numbers' : 'Bullets' }, block.items.map((item, at) =>
            tag('text:list-item', { 'text:start-value': at === 0 && block.ordered ? block.start : undefined },
              this.blocks(item, { ...place, indent: 0 }) || tag('text:p', { 'text:style-name': place.style }))).join(''))
        case 'table': {
          const columns = Math.max(...block.rows.map((row) => row.cells.length), 0)
          if (!columns) return ''
          const cellStyle = this.named('table-cell', tag('style:table-cell-properties', { 'fo:border': '0.5pt solid #808080', 'fo:padding': '0.1cm' }))
          const rows = (header: boolean) => block.rows.filter((row) => row.header === header).map((row) => tag('table:table-row', {},
            Array.from({ length: columns }, (_, at) => {
              const cell = row.cells[at]
              const align: Record<string, string> = cell && cell.align !== 'left' ? { 'fo:text-align': cell.align === 'right' ? 'end' : 'center' } : {}
              return tag('table:table-cell', { 'office:value-type': 'string', 'table:style-name': cellStyle },
                this.paragraph(this.inlines(cell?.inlines ?? []), { style: header ? 'Table_20_Heading' : 'Table_20_Contents', indent: 0 }, undefined, align))
            }).join(''))).join('')
          const head = rows(true)
          return tag('table:table', { 'table:name': `Table${this.tables += 1}` },
            tag('table:table-column', { 'table:number-columns-repeated': columns }) +
            (head && tag('table:table-header-rows', {}, head)) + rows(false))
        }
        case 'rule':
          return this.paragraph('', place, place.style, { 'fo:border-bottom': '0.5pt solid #808080' })
        default:
          return this.paragraph(this.inlines(block.inlines), place,
            block.role === 'title' ? 'Title' : block.role === 'bibliography' ? 'Bibliography_20_1'
              : block.role === 'annotation' ? 'Annotation' : place.style)
      }
    }).join('')
  }
}

function paragraphStyle(name: string, shown: string, paragraph: Record<string, string>, text: Record<string, string> = {}, more: Record<string, string> = {}): string {
  return tag('style:style', { 'style:name': name, 'style:display-name': shown, 'style:family': 'paragraph', 'style:parent-style-name': name === 'Standard' ? undefined : 'Standard', ...more },
    tag('style:paragraph-properties', paragraph) + tag('style:text-properties', text))
}
const BOLD = { 'fo:font-weight': 'bold', 'style:font-weight-complex': 'bold' }
const ITALIC = { 'fo:font-style': 'italic', 'style:font-style-complex': 'italic' }
const points = (value: number) => ({ 'fo:font-size': `${value}pt`, 'style:font-size-complex': `${value}pt` })
const HEADING_POINTS = [16, 14, 13, 12, 12, 12]
const FONTS = tag('office:font-face-decls', {},
  tag('style:font-face', { 'style:name': 'Serif', 'svg:font-family': "'Times New Roman', 'Liberation Serif'", 'style:font-family-generic': 'roman' }) +
  tag('style:font-face', { 'style:name': 'Mono', 'svg:font-family': "Consolas, 'Liberation Mono'", 'style:font-family-generic': 'modern' }))

function listStyle(name: string, ordered: boolean): string {
  return tag('text:list-style', { 'style:name': name }, Array.from({ length: 10 }, (_, at) => tag(
    ordered ? 'text:list-level-style-number' : 'text:list-level-style-bullet',
    ordered ? { 'text:level': at + 1, 'style:num-format': ['1', 'a', 'i'][at % 3], 'style:num-suffix': '.' }
      : { 'text:level': at + 1, 'text:bullet-char': ['•', '◦', '▪'][at % 3] },
    tag('style:list-level-properties', { 'text:list-level-position-and-space-mode': 'label-alignment' },
      tag('style:list-level-label-alignment', { 'text:label-followed-by': 'listtab', 'fo:text-indent': '-0.6cm', 'fo:margin-left': cm(at + 1) })))).join(''))
}

const STYLES = XML + tag('office:document-styles', NAMES, FONTS + tag('office:styles', {},
  paragraphStyle('Standard', 'Standard', { 'fo:margin-bottom': '0cm' }, { 'style:font-name': 'Serif', ...points(12) }) +
  paragraphStyle('Text_20_body', 'Text body', { 'fo:margin-bottom': '0.28cm', 'fo:line-height': '115%' }) +
  paragraphStyle('Title', 'Title', { 'fo:margin-bottom': '0.56cm' }, { ...BOLD, ...points(20) }) +
  HEADING_POINTS.map((size, at) => paragraphStyle(`Heading_20_${at + 1}`, `Heading ${at + 1}`,
    { 'fo:margin-top': at ? '0.35cm' : '0.56cm', 'fo:margin-bottom': '0.21cm', 'fo:keep-with-next': 'always' },
    { ...(at === 4 ? {} : BOLD), ...(at > 2 ? ITALIC : {}), ...points(size) }, { 'style:default-outline-level': String(at + 1) })).join('') +
  paragraphStyle('Quotations', 'Quotations', { 'fo:margin-left': '1cm', 'fo:margin-bottom': '0.28cm' }, ITALIC) +
  paragraphStyle('Preformatted_20_Text', 'Preformatted Text', { 'fo:background-color': '#f2f2f2', 'fo:margin-bottom': '0.28cm' }, { 'style:font-name': 'Mono', ...points(10) }) +
  paragraphStyle('Bibliography_20_1', 'Bibliography 1', { 'fo:margin-left': '1cm', 'fo:text-indent': '-1cm', 'fo:margin-bottom': '0.21cm' }) +
  paragraphStyle('Annotation', 'Annotation', { 'fo:margin-left': '1cm', 'fo:margin-bottom': '0.21cm' }) +
  paragraphStyle('Table_20_Contents', 'Table Contents', {}) +
  paragraphStyle('Table_20_Heading', 'Table Heading', {}, BOLD) +
  paragraphStyle('Footnote', 'Footnote', { 'fo:margin-bottom': '0.07cm' }, points(10)) +
  tag('style:style', { 'style:name': 'Footnote_20_anchor', 'style:display-name': 'Footnote anchor', 'style:family': 'text' },
    tag('style:text-properties', { 'style:text-position': 'super 58%' })) +
  listStyle('Bullets', false) + listStyle('Numbers', true) +
  tag('text:notes-configuration', { 'text:note-class': 'footnote', 'text:citation-style-name': 'Footnote_20_anchor', 'text:citation-body-style-name': 'Footnote_20_anchor', 'style:num-format': '1', 'text:start-value': 0 })) +
  tag('office:automatic-styles', {}, tag('style:page-layout', { 'style:name': 'Page' }, tag('style:page-layout-properties', {
    'fo:page-width': '21cm', 'fo:page-height': '29.7cm', 'fo:margin-top': '2.5cm', 'fo:margin-bottom': '2.5cm', 'fo:margin-left': '2.5cm', 'fo:margin-right': '2.5cm',
  }))) +
  tag('office:master-styles', {}, tag('style:master-page', { 'style:name': 'Standard', 'style:page-layout-name': 'Page' })))

/** A text document of LibreOffice (OpenDocument 1.3). It holds no time and no name of a user. */
export function writeOdt(source: ExportDocument): Uint8Array<ArrayBuffer> {
  const writer = new Writer(source)
  const body = writer.blocks([...titleOf(source), ...source.blocks],
    { style: 'Text_20_body', indent: 0 })
  const media = [...writer.media]
  const file = (path: string, type: string) => tag('manifest:file-entry', { 'manifest:full-path': path, 'manifest:media-type': type })
  return zip([
    { name: 'mimetype', data: TYPE },
    {
      name: 'content.xml',
      data: XML + tag('office:document-content', NAMES, FONTS + tag('office:automatic-styles', {}, writer.styles()) +
        tag('office:body', {}, tag('office:text', {}, body))),
    },
    { name: 'styles.xml', data: STYLES },
    {
      name: 'meta.xml',
      data: XML + tag('office:document-meta', NAMES, tag('office:meta', {}, `<dc:title>${escapeXml(source.title)}</dc:title>`)),
    },
    ...media.map(([picture, name]) => ({ name, data: picture.bytes })),
    {
      name: 'META-INF/manifest.xml',
      data: XML + tag('manifest:manifest', { 'xmlns:manifest': `${OASIS}:manifest:1.0`, 'manifest:version': '1.3' },
        tag('manifest:file-entry', { 'manifest:full-path': '/', 'manifest:version': '1.3', 'manifest:media-type': TYPE }) +
        ['content.xml', 'styles.xml', 'meta.xml'].map((name) => file(name, 'text/xml')).join('') +
        media.map(([picture, name]) => file(name, `image/${picture.type}`)).join('')),
    },
  ])
}
