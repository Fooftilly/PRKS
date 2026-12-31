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
    // It parses every source file.
  }, 30_000)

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
el.innerHTML = '<p>Run <code title="Shell">prks check</code> now</p>';
el.innerHTML = prksTHtml('a.b', { title: \`<strong>\${name}</strong>\`, link: '<a title="Go">Open list</a>' });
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
      'Shell',
      'Run',
      'now',
      'Go',
      'Open list',
    ])
  })

  it('read a plain-text sink as text and infer markup only where the output is unknown', () => {
    const js = `
el.textContent = '<Untitled>';
document.createTextNode('<No title>');
function empty() { return '<p class="x">Nothing yet</p>'; }
prksAlertMessage('<Unnamed>');
prksConfirmDialog({ title: '<Draft>', message: '<No title>', messageHtml: '<strong>Keep</strong> it' });
const stored = { title: '<Stored>', message: '<Stored message>' };
prksConfirmDialog(stored);
prksConfirmDialog(wide ? { message: '<Wide>' } : { message: '<Narrow>' });
`
    expect(texts(scanner.scanScript(js, { fileName: 'x.js' }))).toEqual([
      '<Untitled>', '<No title>', 'Nothing yet', '<Unnamed>', '<Draft>', '<No title>', 'Keep', 'it',
      '<Stored>', '<Stored message>', '<Wide>', '<Narrow>',
    ])
  })

  it('read user-facing attributes in every HTML quoting form', () => {
    const js = `
function a() { return "<button aria-label='Delete file'></button>"; }
function b() { return '<button aria-label="Rename file"></button>'; }
function c() { return '<img alt=Cover>'; }
function d() { return '<div role=slider aria-valuetext=Muted></div>'; }
function e() { return '<button ARIA-LABEL="Close file"></button>'; }
el.innerHTML = "<span data-title='internal-id' data-alt=x></span>";
el.innerHTML = '<button aria-label="Rating > 4"></button>';
el.innerHTML = \`<\${tag} class="x" aria-label="Close panel"></\${tag}>\`;
el.innerHTML = "<!-- <b title='Old label'>Old text</b> --><i></i>";
el.innerHTML = \`<button \${busy ? 'disabled ' : ''}aria-label="Hide panel"></button><i data-\${name}="Internal"></i>\`;
function f() { return '<input type="submit" value="Save changes"><input value="Reset all" TYPE=reset>'; }
function g() { return '<input type="hidden" value="Hidden token"><input type="button" value="Undo">'; }
`
    expect(texts(scanner.scanScript(js, { fileName: 'x.js' }))).toEqual([
      'Delete file', 'Rename file', 'Cover', 'Muted', 'Close file', 'Rating > 4', 'Close panel',
      'Hide panel', 'Save changes', 'Reset all', 'Undo',
    ])
  })

  it('skip only the text of code elements, between their real boundaries', () => {
    const js = `
el.innerHTML = '<svg class="icon"/><button aria-label="Close panel">Close</button>';
el.innerHTML = '<svg role="img" aria-label="Sync failed"><path d="M0 0"/></svg><span>Retry</span>';
el.innerHTML = '<code title="Shell command">prks check</code> runs <kbd>Ctrl</kbd> now';
el.innerHTML = '<code/><b>Bold copy</b>';
el.innerHTML = '<pre><code>raw text</code> still raw</pre><p>After code</p>';
`
    expect(texts(scanner.scanScript(js, { fileName: 'x.js' }))).toEqual([
      'Close panel', 'Close', 'Sync failed', 'Retry', 'Shell command', 'runs', 'now', 'Bold copy', 'After code',
    ])
  })

  it('report extracted HTML text once, also across a concatenation', () => {
    const js = `
el.innerHTML = '<button aria-label="<Untitled>"></button>';
el.innerHTML = '<button title="<Draft>" aria-label=' + label + ' alt="Open <list>">' + '<b>Keep</b></button>';
el.innerHTML = '<i data-' + prefix + 'aria-label="Internal"></i><span title="a < b">x</span>';
`
    expect(texts(scanner.scanScript(js, { fileName: 'x.js' }))).toEqual([
      '<Untitled>', '<Draft>', 'Open <list>', 'Keep', 'a < b', 'x',
    ])
  })

  it('keep an expression in an attribute name or unquoted value inside that attribute', () => {
    const js = `
el.innerHTML = \`<i data-\${prefix}aria-label="Internal" \${name}="Dynamic name" title\${suffix}=Inner></i>\`;
el.innerHTML = \`<button aria-label=\${label} title="Close panel"></button>\`;
el.innerHTML = \`<button aria-label= \${label} alt=Cover title=Open\${count}></button>\`;
el.innerHTML = \`<button \${attrs} \${more}title="Hide panel"></button>\`;
`
    expect(texts(scanner.scanScript(js, { fileName: 'x.js' }))).toEqual([
      'Close panel', 'Cover', 'Open', 'Hide panel',
    ])
  })

  it('find untranslated page text and honour data-i18n hosts', () => {
    const html = '<body><h3 data-i18n="a.b"></h3><button aria-label="More tabs" data-i18n-attr="title:a.c"></button><p>Loading</p></body>'
    expect(texts(scanner.scanHtml(html))).toEqual(['More tabs', 'Loading'])
  })
})
