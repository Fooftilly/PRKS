import { titleOf, type Block, type ExportDocument, type Inline, type Marks, type Picture } from './model'
import { escapeXml, tag, XML } from './xml'
import { zip, type ZipEntry } from './zip'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006'
const DRAWING = 'http://schemas.openxmlformats.org/drawingml/2006'
const OFFICE = 'application/vnd.openxmlformats-officedocument.wordprocessingml'

/** Twentieths of a point: the text of an A4 page between margins of 2.5 cm. */
const TEXT_WIDTH = 9072
const STEP = 567
const EMU = 9525
const MAX_WIDTH = 605
const MAX_HEIGHT = 860

const val = (name: string, value: string | number) => tag(`w:${name}`, { 'w:val': value })

function runProperties(marks: Marks, style = ''): string {
  return [
    style && val('rStyle', style),
    marks.code && tag('w:rFonts', { 'w:ascii': 'Consolas', 'w:hAnsi': 'Consolas', 'w:cs': 'Consolas' }),
    marks.bold && '<w:b/><w:bCs/>',
    marks.italic && '<w:i/><w:iCs/>',
    marks.strike && '<w:strike/>',
    marks.mark && val('highlight', 'yellow'),
    (marks.sup || marks.sub) && val('vertAlign', marks.sup ? 'superscript' : 'subscript'),
  ].filter(Boolean).join('')
}

function run(inside: string, properties = ''): string {
  return tag('w:r', {}, (properties && tag('w:rPr', {}, properties)) + inside)
}

const words = (text: string) => `<w:t xml:space="preserve">${escapeXml(text.replace(/\t/g, '    '))}</w:t>`

/** One part of the package that shows text, with the targets its text names. */
class Part {
  private readonly targets = new Map<string, string>()
  private readonly rows: string[] = []

  target(type: string, target: string, external = false): string {
    const key = `${type} ${target}`
    let id = this.targets.get(key)
    if (!id) {
      id = `rId${this.targets.size + 1}`
      this.targets.set(key, id)
      this.rows.push(tag('Relationship', { Id: id, Type: `${R}/${type}`, Target: target, TargetMode: external ? 'External' : undefined }))
    }
    return id
  }

  relationships(): string {
    return `${XML}<Relationships xmlns="${PACKAGE}/relationships">${this.rows.join('')}</Relationships>`
  }
}

interface Place {
  readonly part: Part
  /** How far the text around moves it in, in steps. */
  readonly indent: number
  readonly style?: string
}

class Writer {
  readonly document = new Part()
  readonly notes = new Part()
  readonly footnotes: string[] = []
  /** The numbers of the footnotes that have a name. */
  private readonly named = new Map<string, number>()
  readonly numbers: string[] = []
  readonly media = new Map<Picture, string>()
  private drawings = 0

  constructor(private readonly source: ExportDocument) {}

  private picture(src: string, alt: string, part: Part): string {
    const picture = this.source.pictures.get(src)
    if (!picture) return alt ? run(words(alt)) : ''
    let file = this.media.get(picture)
    if (!file) this.media.set(picture, file = `media/image${this.media.size + 1}.${picture.type}`)
    const scale = Math.min(1, MAX_WIDTH / picture.width, MAX_HEIGHT / picture.height)
    const extent = { cx: Math.max(1, Math.round(picture.width * scale)) * EMU, cy: Math.max(1, Math.round(picture.height * scale)) * EMU }
    const id = this.drawings += 1
    const name = { id, name: `Picture ${id}`, descr: alt }
    const image = tag('pic:pic', { 'xmlns:pic': `${DRAWING}/picture` },
      tag('pic:nvPicPr', {}, tag('pic:cNvPr', name) + tag('pic:cNvPicPr')) +
      tag('pic:blipFill', {}, tag('a:blip', { 'r:embed': part.target('image', file) }) + '<a:stretch><a:fillRect/></a:stretch>') +
      tag('pic:spPr', {}, tag('a:xfrm', {}, tag('a:off', { x: 0, y: 0 }) + tag('a:ext', extent)) +
        '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'))
    return run(tag('w:drawing', {}, tag('wp:inline', { distT: 0, distB: 0, distL: 0, distR: 0 },
      tag('wp:extent', extent) + tag('wp:docPr', name) +
      tag('a:graphic', { 'xmlns:a': `${DRAWING}/main` }, tag('a:graphicData', { uri: `${DRAWING}/picture` }, image)))))
  }

  private footnote(blocks: readonly Block[], name?: string): string {
    const id = this.footnotes.length + 1
    if (name) this.named.set(name, id)
    const at = this.footnotes.push('') - 1
    const mark = run('<w:footnoteRef/>', val('rStyle', 'FootnoteReference')) + run(words(' '))
    const text = this.blocks(blocks, { part: this.notes, indent: 0, style: 'FootnoteText' })
    // The number stands in the first paragraph. A list or a table has none that can take it.
    const first = /^<w:p>(?:<w:pPr>.*?<\/w:pPr>)?/.exec(blocks[0]?.kind === 'paragraph' ? text : '')?.[0]
    this.footnotes[at] = tag('w:footnote', { 'w:id': id },
      first ? first + mark + text.slice(first.length) : `<w:p><w:pPr>${val('pStyle', 'FootnoteText')}</w:pPr>${mark}</w:p>${text}`)
    const reference = run(tag('w:footnoteReference', { 'w:id': id }), val('rStyle', 'FootnoteReference'))
    return name ? tag('w:bookmarkStart', { 'w:id': id, 'w:name': `_RefNote${id}` }) + reference + tag('w:bookmarkEnd', { 'w:id': id }) : reference
  }

  private footnoteAgain(name: string): string {
    const id = this.named.get(name)
    // i18n-exempt: a field code of Word
    return id ? tag('w:fldSimple', { 'w:instr': ` NOTEREF _RefNote${id} \\f \\h ` }, run(words(String(id)), val('rStyle', 'FootnoteReference'))) : ''
  }

  inlines(inlines: readonly Inline[], part: Part): string {
    return inlines.map((inline) => {
      switch (inline.kind) {
        case 'break':
          return run('<w:br/>')
        case 'picture':
          return this.picture(inline.src, inline.alt, part)
        case 'footnote':
          return this.footnote(inline.blocks, inline.id)
        case 'footnoteAgain':
          return this.footnoteAgain(inline.id)
        case 'reference':
          return ''
        default: {
          const text = run(inline.text.split('\n').map(words).join('<w:br/>'), runProperties(inline.marks, inline.href ? 'Hyperlink' : ''))
          return inline.href ? tag('w:hyperlink', { 'r:id': part.target('hyperlink', inline.href, true) }, text) : text
        }
      }
    }).join('')
  }

  private paragraph(inside: string, place: Place, style = place.style, more = ''): string {
    const properties = (style ? val('pStyle', style) : '') + (more ||
      (place.indent ? tag('w:ind', { 'w:left': place.indent * STEP }) : ''))
    return tag('w:p', {}, (properties && tag('w:pPr', {}, properties)) + inside)
  }

  private list(block: Block & { kind: 'list' }, place: Place, depth: number): string {
    const id = this.numbers.length + 1
    const level = Math.min(depth, 8)
    this.numbers.push(tag('w:num', { 'w:numId': id }, val('abstractNumId', block.ordered ? 1 : 0) +
      tag('w:lvlOverride', { 'w:ilvl': level }, val('startOverride', block.start))))
    const mark = tag('w:numPr', {}, val('ilvl', level) + val('numId', id)) +
      tag('w:ind', { 'w:left': (place.indent + 1) * STEP, 'w:hanging': 340 })
    return block.items.map((item) => {
      const [first, ...rest] = item
      const own = first?.kind === 'paragraph' ? first : null
      return this.paragraph(own ? this.inlines(own.inlines, place.part) : '', place, place.style ?? 'ListParagraph', mark) +
        this.blocks(own ? rest : item, { ...place, indent: place.indent + 1 }, depth + 1)
    }).join('')
  }

  private table(block: Block & { kind: 'table' }, place: Place): string {
    const columns = Math.max(...block.rows.map((row) => row.cells.length), 1)
    const width = Math.floor((TEXT_WIDTH - place.indent * STEP) / columns)
    const rows = block.rows.map((row) => tag('w:tr', {}, (row.header ? '<w:trPr><w:tblHeader/></w:trPr>' : '') +
      Array.from({ length: columns }, (_, at) => {
        const cell = row.cells[at]
        const align = cell && cell.align !== 'left' ? val('jc', cell.align) : ''
        const inlines = (cell?.inlines ?? []).map((inline) =>
          row.header && inline.kind === 'text' ? { ...inline, marks: { ...inline.marks, bold: true } } : inline)
        return tag('w:tc', {}, tag('w:tcPr', {}, tag('w:tcW', { 'w:w': width, 'w:type': 'dxa' })) +
          this.paragraph(this.inlines(inlines, place.part), place, 'TableText', align))
      }).join('')))
    return tag('w:tbl', {}, tag('w:tblPr', {}, val('tblStyle', 'TableGrid') + tag('w:tblW', { 'w:w': width * columns, 'w:type': 'dxa' }) +
      (place.indent ? tag('w:tblInd', { 'w:w': place.indent * STEP, 'w:type': 'dxa' }) : '')) +
      tag('w:tblGrid', {}, tag('w:gridCol', { 'w:w': width }).repeat(columns)) + rows.join('')) +
      // Word needs a paragraph between two tables and at the end of the text.
      this.paragraph('', place)
  }

  blocks(blocks: readonly Block[], place: Place, depth = 0): string {
    return blocks.map((block) => {
      switch (block.kind) {
        case 'heading':
          return this.paragraph(this.inlines(block.inlines, place.part), place, `Heading${block.level}`)
        case 'code':
          return this.paragraph(run(block.text.split('\n').map(words).join('<w:br/>')), place, 'SourceCode')
        case 'quote':
          return this.blocks(block.blocks, { ...place, indent: place.indent + 1, style: place.style ?? 'Quote' }, depth)
        case 'list':
          return this.list(block, place, depth)
        case 'table':
          return block.rows.length ? this.table(block, place) : ''
        case 'rule':
          return this.paragraph('', place, place.style,
            tag('w:pBdr', {}, tag('w:bottom', { 'w:val': 'single', 'w:sz': 6, 'w:space': 1, 'w:color': '808080' })))
        default: {
          const style = block.role === 'title' ? 'Title' : block.role === 'bibliography' ? 'Bibliography'
            : block.role === 'annotation' ? 'Annotation' : place.style
          return this.paragraph(this.inlines(block.inlines, place.part), place, style)
        }
      }
    }).join('')
  }
}

function style(id: string, name: string, paragraph: string, text = '', more = ''): string {
  return tag('w:style', { 'w:type': 'paragraph', 'w:styleId': id }, val('name', name) + val('basedOn', 'Normal') + more +
    '<w:qFormat/>' + (paragraph && `<w:pPr>${paragraph}</w:pPr>`) + (text && `<w:rPr>${text}</w:rPr>`))
}
const spacing = (before: number, after: number) => tag('w:spacing', { 'w:before': before, 'w:after': after })
const size = (halfPoints: number) => val('sz', halfPoints) + val('szCs', halfPoints)
const HEADING_SIZES = [32, 28, 26, 24, 24, 24]

const STYLES = XML + tag('w:styles', { 'xmlns:w': W },
  tag('w:docDefaults', {}, tag('w:rPrDefault', {}, tag('w:rPr', {},
    tag('w:rFonts', { 'w:ascii': 'Times New Roman', 'w:hAnsi': 'Times New Roman', 'w:eastAsia': 'Times New Roman', 'w:cs': 'Times New Roman' }) + size(24))) +
    tag('w:pPrDefault', {}, tag('w:pPr', {}, tag('w:spacing', { 'w:after': 160, 'w:line': 276, 'w:lineRule': 'auto' })))) +
  tag('w:style', { 'w:type': 'paragraph', 'w:default': 1, 'w:styleId': 'Normal' }, val('name', 'Normal') + '<w:qFormat/>') +
  tag('w:style', { 'w:type': 'character', 'w:default': 1, 'w:styleId': 'DefaultParagraphFont' }, val('name', 'Default Paragraph Font')) +
  tag('w:style', { 'w:type': 'table', 'w:default': 1, 'w:styleId': 'TableNormal' }, val('name', 'Normal Table') +
    tag('w:tblPr', {}, tag('w:tblCellMar', {}, tag('w:left', { 'w:w': 108, 'w:type': 'dxa' }) + tag('w:right', { 'w:w': 108, 'w:type': 'dxa' })))) +
  style('Title', 'Title', spacing(0, 320), '<w:b/><w:bCs/>' + size(40), val('next', 'Normal')) +
  HEADING_SIZES.map((points, at) => style(`Heading${at + 1}`, `heading ${at + 1}`,
    '<w:keepNext/><w:keepLines/>' + spacing(at ? 200 : 320, 120) + val('outlineLvl', at),
    (at === 4 ? '' : '<w:b/><w:bCs/>') + (at > 2 ? '<w:i/><w:iCs/>' : '') + size(points), val('next', 'Normal'))).join('') +
  style('Quote', 'Quote', '', '<w:i/><w:iCs/>') +
  style('ListParagraph', 'List Paragraph', spacing(0, 80)) +
  style('SourceCode', 'Source Code', tag('w:shd', { 'w:val': 'clear', 'w:color': 'auto', 'w:fill': 'F2F2F2' }),
    tag('w:rFonts', { 'w:ascii': 'Consolas', 'w:hAnsi': 'Consolas', 'w:cs': 'Consolas' }) + size(20)) +
  style('Bibliography', 'Bibliography', spacing(0, 120) + tag('w:ind', { 'w:left': STEP, 'w:hanging': STEP })) +
  style('Annotation', 'Annotation', spacing(0, 120) + tag('w:ind', { 'w:left': STEP })) +
  style('TableText', 'Table Text', spacing(40, 40)) +
  style('FootnoteText', 'footnote text', spacing(0, 40), size(20)) +
  tag('w:style', { 'w:type': 'character', 'w:styleId': 'FootnoteReference' },
    val('name', 'footnote reference') + tag('w:rPr', {}, val('vertAlign', 'superscript'))) +
  tag('w:style', { 'w:type': 'character', 'w:styleId': 'Hyperlink' },
    val('name', 'Hyperlink') + tag('w:rPr', {}, val('color', '0563C1') + val('u', 'single'))) +
  tag('w:style', { 'w:type': 'table', 'w:styleId': 'TableGrid' }, val('name', 'Table Grid') + val('basedOn', 'TableNormal') +
    tag('w:tblPr', {}, tag('w:tblBorders', {}, ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map((side) =>
      tag(`w:${side}`, { 'w:val': 'single', 'w:sz': 4, 'w:space': 0, 'w:color': '808080' })).join('')))))

const BULLETS = ['•', '◦', '▪']
const FORMATS = [['decimal', '.'], ['lowerLetter', '.'], ['lowerRoman', '.']] as const

function levels(ordered: boolean): string {
  return Array.from({ length: 9 }, (_, at) => {
    const [format, end] = FORMATS[at % 3]!
    return tag('w:lvl', { 'w:ilvl': at }, val('start', 1) + val('numFmt', ordered ? format : 'bullet') +
      val('lvlText', ordered ? `%${at + 1}${end}` : BULLETS[at % 3]!) + val('lvlJc', 'left') +
      tag('w:pPr', {}, tag('w:ind', { 'w:left': (at + 1) * STEP, 'w:hanging': 340 })))
  }).join('')
}

/** A Word document (ECMA-376). It holds no time and no name of a user. */
export function writeDocx(source: ExportDocument): Uint8Array<ArrayBuffer> {
  const writer = new Writer(source)
  const body = writer.blocks([...titleOf(source), ...source.blocks],
    { part: writer.document, indent: 0 })
  const part = (type: string) => writer.document.target(type, `${type}.xml`)
  for (const type of ['styles', 'numbering', 'footnotes', 'settings']) part(type)
  const separator = (id: number, type: string, inside: string) =>
    tag('w:footnote', { 'w:type': type, 'w:id': id }, `<w:p><w:pPr>${spacing(0, 0)}</w:pPr>${run(inside)}</w:p>`)
  const names = {
    'xmlns:w': W, 'xmlns:r': R, 'xmlns:wp': `${DRAWING}/wordprocessingDrawing`,
  }
  const media = [...writer.media]
  const types = new Set(media.map(([picture]) => picture.type))
  const entries: ZipEntry[] = [
    {
      name: '[Content_Types].xml',
      data: `${XML}<Types xmlns="${PACKAGE}/content-types">` +
        tag('Default', { Extension: 'rels', ContentType: 'application/vnd.openxmlformats-package.relationships+xml' }) +
        tag('Default', { Extension: 'xml', ContentType: 'application/xml' }) +
        [...types].map((type) => tag('Default', { Extension: type, ContentType: `image/${type}` })).join('') +
        tag('Override', { PartName: '/word/document.xml', ContentType: `${OFFICE}.document.main+xml` }) +
        ['styles', 'numbering', 'footnotes', 'settings'].map((name) =>
          tag('Override', { PartName: `/word/${name}.xml`, ContentType: `${OFFICE}.${name}+xml` })).join('') +
        tag('Override', { PartName: '/docProps/core.xml', ContentType: 'application/vnd.openxmlformats-package.core-properties+xml' }) +
        '</Types>',
    },
    {
      name: '_rels/.rels',
      data: `${XML}<Relationships xmlns="${PACKAGE}/relationships">` +
        tag('Relationship', { Id: 'rId1', Type: `${R}/officeDocument`, Target: 'word/document.xml' }) +
        tag('Relationship', { Id: 'rId2', Type: `${PACKAGE}/relationships/metadata/core-properties`, Target: 'docProps/core.xml' }) +
        '</Relationships>',
    },
    {
      name: 'docProps/core.xml',
      data: XML + tag('cp:coreProperties', {
        'xmlns:cp': `${PACKAGE}/metadata/core-properties`, 'xmlns:dc': 'http://purl.org/dc/elements/1.1/',
      }, `<dc:title>${escapeXml(source.title)}</dc:title>`),
    },
    {
      name: 'word/document.xml',
      data: XML + tag('w:document', names, tag('w:body', {}, body + tag('w:sectPr', {},
        tag('w:pgSz', { 'w:w': 11906, 'w:h': 16838 }) +
        tag('w:pgMar', { 'w:top': 1417, 'w:right': 1417, 'w:bottom': 1417, 'w:left': 1417, 'w:header': 708, 'w:footer': 708, 'w:gutter': 0 })))),
    },
    { name: 'word/_rels/document.xml.rels', data: writer.document.relationships() },
    { name: 'word/styles.xml', data: STYLES },
    {
      name: 'word/numbering.xml',
      data: XML + tag('w:numbering', { 'xmlns:w': W }, [false, true].map((ordered, id) =>
        tag('w:abstractNum', { 'w:abstractNumId': id }, val('multiLevelType', 'hybridMultilevel') + levels(ordered))).join('') + writer.numbers.join('')),
    },
    {
      name: 'word/footnotes.xml',
      data: XML + tag('w:footnotes', names, separator(-1, 'separator', '<w:separator/>') +
        separator(0, 'continuationSeparator', '<w:continuationSeparator/>') + writer.footnotes.join('')),
    },
    { name: 'word/_rels/footnotes.xml.rels', data: writer.notes.relationships() },
    {
      name: 'word/settings.xml',
      data: XML + tag('w:settings', { 'xmlns:w': W }, tag('w:footnotePr', {},
        tag('w:footnote', { 'w:id': -1 }) + tag('w:footnote', { 'w:id': 0 })) +
        // Without it Word opens the file in the compatibility mode of Word 2007.
        tag('w:compat', {}, tag('w:compatSetting', {
          'w:name': 'compatibilityMode', 'w:uri': 'http://schemas.microsoft.com/office/word', 'w:val': 15,
        }))),
    },
    ...media.map(([picture, file]) => ({ name: `word/${file}`, data: picture.bytes })),
  ]
  return zip(entries)
}
