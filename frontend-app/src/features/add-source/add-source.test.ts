import { sourceOf } from '../../domain/sources'
import { describe, expect, it, vi } from 'vitest'
import { readTypedSource } from './address'
import { fileKind } from './file-kind'
import { refusal } from './refusal'

const file = (content: string, name: string) =>
  new File([Uint8Array.from(content, (character) => character.charCodeAt(0))], name)

describe('the kind of a file', () => {
  it.each([
    ['%PDF-1.7', 'scan.txt', 'pdf', 'PDF'],
    ['\0\0\0\x18ftypmp42', 'talk.mp4', 'video', 'MP4'],
    ['\0\0\0\x14ftypqt  ', 'talk.mov', 'video', 'MOV'],
    ['\0\0\0\x18ftypheic', 'page.heic', 'picture', 'HEIC'],
    ['\0\0\0\x20ftypM4A ', 'voice.m4a', 'audio', 'M4A'],
    ['\x1a\x45\xdf\xa3\x01B\x82\x84webm', 'talk.webm', 'video', 'WebM'],
    ['RIFF\0\0\0\0WAVEfmt ', 'voice.wav', 'audio', 'WAV'],
    ['RIFF\0\0\0\0WEBPVP8 ', 'page.webp', 'picture', 'WebP'],
    ['ID3\x04', 'voice.mp3', 'audio', 'MP3'],
    ['\xff\xfb\x90\x00', 'voice.mp3', 'audio', 'MP3'],
    ['\0\0\0\x18ftypmp42', 'voice.m4a', 'audio', 'M4A'],
    ['OggS\0\x02OpusHead', 'voice.opus', 'audio', 'Ogg'],
    ['fLaC\0', 'voice.flac', 'audio', 'FLAC'],
    ['BM\0\0', 'scan.bmp', 'picture', 'BMP'],
    ['II+\0', 'scan.tif', 'picture', 'TIFF'],
    ['\0\0\0\x18ftypheic', 'photo.heic', 'picture', 'HEIC'],
    ['\x89PNG\r\n\x1a\n', 'page.png', 'picture', 'PNG'],
    ['PK\x03\x04..mimetypeapplication/epub+zip', 'book.epub', 'ebook', 'EPUB'],
    ['PK\x03\x04[Content_Types].xml', 'draft.docx', 'document', 'Word'],
    ['PK\x03\x04a.pdf', 'papers.zip', 'archive', 'ZIP'],
    ['AT&TFORM\0\0', 'old.djvu', 'document', 'DjVu'],
    ['<!DOCTYPE html><title>', 'page.html', 'webPage', 'HTML'],
    ['<?xml version="1.0"?>\n<svg xmlns', 'map.svg', 'picture', 'SVG'],
    ['# Notes\n', 'notes.md', 'text', 'Markdown'],
    ['Harbour \xc4\x8duvar', 'notes.txt', 'text', 'Text'],
    ['\x01\x02\x03\xff', 'data.bin', 'unknown', ''],
    ['\xff\xfeN\0o\0', 'ships.csv', 'unknown', ''],
    ['', 'nothing.pdf', 'empty', ''],
  ])('reads %j as what it is (%s)', async (content, name, kind, format) => {
    expect(await fileKind(file(content, name))).toEqual({ kind, format })
  })

  it('tells a folder, which cannot be read', async () => {
    const folder = file('x', 'Papers')
    vi.spyOn(folder, 'slice').mockReturnValue({ arrayBuffer: () => Promise.reject(new DOMException('', 'NotFoundError')) } as unknown as Blob)
    const known = await fileKind(folder)
    expect(known.kind).toBe('unreadable')
    expect(refusal(known, folder.name)!()).toContain('If it is a folder')
  })

  it('says what to do with a file it cannot take', async () => {
    const said = async (content: string, name: string) => refusal(await fileKind(file(content, name)), name)?.()
    expect(await said('%PDF-1.7', 'scan.pdf')).toBeUndefined()
    expect(await said('<html><body>Sign in', 'paper.pdf')).toContain('saved web page (HTML)')
    expect(await said('half a download', 'paper.pdf')).toBe('This file is not a readable PDF. It may be damaged. Download or save it again.')
    expect(await said('Notes', 'notes.log')).toMatch(/^This is a text of a kind that PRKS does not open\./)
  })
})

it('takes the pictures that PRKS keeps, and refuses a drawing', async () => {
  const said = async (content: string, name: string) => refusal(await fileKind(file(content, name)), name)?.()
  expect(await said('\x89PNG\r\n\x1a\n', 'scan.png')).toBeUndefined()
  expect(await said('<svg xmlns="x"></svg>', 'map.svg')).toContain('PRKS cannot show this kind of picture (SVG)')
})

it('takes the sound files that PRKS keeps, and names them for another format', async () => {
  const said = async (content: string, name: string) => refusal(await fileKind(file(content, name)), name)?.()
  expect(await said('ID3\x04', 'voice.mp3')).toBeUndefined()
  expect(await said('FORM\0\0\0\0AIFF', 'voice.aiff')).toContain('MP3')
})

it('takes an EPUB, and says what to do with another e-book', async () => {
  const said = async (content: string, name: string) => refusal(await fileKind(file(content, name)), name)?.()
  expect(await said('PK\x03\x04..mimetypeapplication/epub+zip', 'book.epub')).toBeUndefined()
  expect(await said(`${'\0'.repeat(60)}BOOKMOBI`, 'book.mobi')).toContain('Save it as EPUB or PDF')
})

describe('a typed source', () => {
  it.each([
    ['10.1000/tide', { kind: 'identifier', identifier: { kind: 'doi', value: '10.1000/tide' } }],
    ['https://doi.org/10.1000/tide', { kind: 'identifier', identifier: { kind: 'doi', value: '10.1000/tide' } }],
    [' 0195117891 ', { kind: 'identifier', identifier: { kind: 'isbn', value: '9780195117899' } }],
    ['youtu.be/abc', { kind: 'video', url: 'https://youtu.be/abc' }],
    ['vimeo.com/123456789/0a1b2c3d4e', { kind: 'video', url: 'https://vimeo.com/123456789/0a1b2c3d4e' }],
    ['archive.org/details/goody/page/n5', { kind: 'source', url: 'https://archive.org/details/goody/page/n5', item: { source: sourceOf('archive'), id: 'goody' } }],
    ['https://archive.org/search?query=x', { kind: 'address', url: 'https://archive.org/search?query=x', host: 'archive.org' }],
    ['arXiv:hep-th/9901001v3', { kind: 'source', url: 'https://arxiv.org/abs/hep-th/9901001v3', item: { source: sourceOf('arxiv'), id: 'hep-th/9901001v3' } }],
    ['ark:/12148/bpt6k70861t', { kind: 'source', url: 'https://gallica.bnf.fr/ark:/12148/bpt6k70861t', item: { source: sourceOf('gallica'), id: 'bpt6k70861t' } }],
    ['hdl.handle.net/2027/uc1.$b33751', { kind: 'source', url: 'https://hdl.handle.net/2027/uc1.$b33751', item: { source: sourceOf('hathitrust'), id: 'uc1.$b33751' } }],
    ['https://hdl.handle.net/1813/12345', { kind: 'address', url: 'https://hdl.handle.net/1813/12345', host: 'hdl.handle.net' }],
    ['https://doi.org/10.48550/arXiv.2410.11112', { kind: 'source', url: 'https://arxiv.org/abs/2410.11112', item: { source: sourceOf('arxiv'), id: '2410.11112' } }],
    ['www.example.org/essay', { kind: 'address', url: 'https://www.example.org/essay', host: 'example.org' }],
    ['https://me:secret@example.org/', { kind: 'address', url: 'https://example.org/', host: 'example.org' }],
    ['javascript:alert(1)', null],
    ['file:///etc/passwd', null],
    ['http://localhost/', null],
    ['two words.org', null],
    ['harbour', null],
    ['', null],
  ])('reads %j', (text, source) => {
    expect(readTypedSource(text)).toEqual(source)
  })
  it.each([
    'https://gallica.bnf.fr/iiif/ark:/12148/btv1b8449691v/manifest.json',
    'https://iiif.wellcomecollection.org/presentation/v2/b18035723',
    'https://iiif.lib.harvard.edu/manifests/drs:48309543',
    'https://projectmirador.org/embed/?iiif-content=https://purl.stanford.edu/qm670kv1873/iiif/manifest',
    'https://uv.example/#?manifest=https%3A%2F%2Flibrary.example%2Fms-7',
  ])('knows that %s names the pages of a library', (url) => {
    expect(readTypedSource(url)).toEqual({ kind: 'library', url })
  })
})
