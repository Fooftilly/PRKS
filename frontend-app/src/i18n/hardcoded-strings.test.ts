import { describe, expect, it } from 'vitest'

interface Finding {
  line: number
  text: string
}
interface HardcodedModule {
  currentCounts(root?: string): Record<string, number>
  readBaseline(): Record<string, number>
  compareWithBaseline(counts: Record<string, number>, baseline: Record<string, number>): string[]
  scanVue(text: string): Finding[]
  scanHtml(text: string): Finding[]
  scanScript(text: string, options?: { fileName?: string }): Finding[]
}

const appRoot = (globalThis as unknown as { process: { cwd(): string } }).process.cwd()
const nodeUrl = 'node:url'
const { pathToFileURL } = (await import(/* @vite-ignore */ nodeUrl)) as { pathToFileURL(path: string): URL }
const scanner = (await import(/* @vite-ignore */ pathToFileURL(`${appRoot}/scripts/i18n-hardcoded.mjs`).href)) as HardcodedModule

const texts = (findings: Finding[]) => findings.map((f) => f.text)

describe('hard-coded user-facing strings', () => {
  it('match the shrink-only baseline', () => {
    expect(scanner.compareWithBaseline(scanner.currentCounts(), scanner.readBaseline())).toEqual([])
  })

  it('fail a new file or a higher count, and a stale baseline', () => {
    expect(scanner.compareWithBaseline({ 'a.vue': 1 }, {})).toHaveLength(1)
    expect(scanner.compareWithBaseline({ 'a.vue': 3 }, { 'a.vue': 2 })).toHaveLength(1)
    expect(scanner.compareWithBaseline({ 'a.vue': 1 }, { 'a.vue': 2 })[0]).toMatch(/Lower the baseline/)
    expect(scanner.compareWithBaseline({}, { 'a.vue': 2 })).toHaveLength(1)
  })

  it('find template text, user-facing attributes and literal bindings', () => {
    const sfc = `<template>
  <div class="row" data-id="x">
    <h2>Saved views</h2>
    <button aria-label="Close dialog" :title="busy ? 'Saving' : t('a.b')">{{ t('a.c') }}</button>
    <PrksState heading="Nothing here" :kind="'empty'" />
    <PrksButton busy-label="Saving…" @click="save">{{ t('a.e') }}</PrksButton>
    <span>{{ count }} · {{ 42 }}</span>
    <code>prks.locale</code>
    <span translate="no">ISBN</span>
    <p>{{ status === 'Open' ? t('a.d') : 'Closed' }}</p>
  </div>
</template>`
    expect(texts(scanner.scanVue(sfc))).toEqual(['Saved views', 'Close dialog', 'Saving', 'Nothing here', 'Saving…', 'Closed'])
  })

  it('find text in classic sinks, not in identifiers or keys', () => {
    const js = `
el.textContent = 'Saved';
el.className = 'Not text';
el.setAttribute('aria-label', open ? 'Hide panel' : 'Show panel');
el.setAttribute('data-kind', 'Value');
el.innerHTML = \`<div class="x" title="Remove tag">\${name}<span>items</span></div>\`;
prksAlertMessage('Could not save.');
const options = { label: 'Light', id: 'light', key: 'Value' };
el.textContent = prksI18n.t('a.b');
el.textContent = 'none';
// i18n-exempt: sample input
el.placeholder = 'e.g. 2026';
function label(kind) { return kind === 'pdf' ? 'Document' : 'video'; }
function card(n) { return \`<div class="card">\${n}</div><p class="x">Empty card</p>\`; }
function edgeClass() { return 'graph-edge graph-edge--source'; }
function link(id, label) { return '<a href="#/works/' + id + '" class="internal" title="Open">' + label + '</a>'; }
`
    expect(texts(scanner.scanScript(js, { fileName: 'x.js' }))).toEqual([
      'Saved',
      'Hide panel',
      'Show panel',
      'Remove tag',
      'items',
      'Could not save.',
      'Light',
      'Document',
      'Empty card',
      'Open',
    ])
  })

  it('find untranslated page text and honour data-i18n hosts', () => {
    const html = '<body><h3 data-i18n="a.b"></h3><button aria-label="More tabs" data-i18n-attr="title:a.c"></button><p>Loading</p></body>'
    expect(texts(scanner.scanHtml(html))).toEqual(['More tabs', 'Loading'])
  })
})
