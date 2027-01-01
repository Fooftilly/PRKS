import { redo, historyKeymap, insertNewlineKeepIndent, standardKeymap, deleteLine, indentLess, indentMore } from '@codemirror/commands'
import { indentUnit } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { drawSelection, EditorView, highlightSpecialChars, keymap } from '@codemirror/view'
import { t, type PlainMessageKey } from '../i18n'
import {
  changeHeading, clearLines, continueList, setHeading, toggleCode, toggleLines, toggleLink, toggleMark,
} from './formatting'
import { saveMode, savedMode } from './mode'
import { adoptEditorStyles } from './styles'
import { noteSuggestions } from './suggestions'
import { noteSyntax } from './syntax'
import { EditorText } from './text'
import type { BuiltInTool, NoteEditor, NoteEditorOptions, NoteMode, NoteTool } from './types'

const TAB_SIZE = 2

const onMac = () => /Mac|iPhone|iPad|iPod/.test(navigator.platform)
/** Full screen does not work well on a phone or a tablet, and its keyboard corrects the spelling. */
const onPhone = () => /Android|iPhone|iPad|iPod|Mobile|Silk/i.test(navigator.userAgent)

function shown(key: string): string {
  return onMac()
    ? key.replace('Mod-', '⌘').replace('Alt-', '⌥').replace('Shift-', '⇧').toUpperCase()
    : key.replace('Mod-', 'Ctrl+').replace('Alt-', 'Alt+').replace('Shift-', 'Shift+').replace(/[a-z]$/, (letter) => letter.toUpperCase())
}

/** The mode of this note, and of the next ones on this device. */
function choose(editor: NoteEditor, mode: NoteMode): void {
  editor.setMode(mode)
  saveMode(mode)
}

interface BuiltIn { icon: string; title: PlainMessageKey; key?: string; always?: boolean; action: (editor: NoteEditor) => void }

const TOOLS: Readonly<Record<BuiltInTool, BuiltIn>> = {
  bold: { icon: 'bold', title: 'work.notes.tools.bold', key: 'Mod-b', action: ({ codemirror }) => toggleMark(codemirror, 'bold') },
  italic: { icon: 'italic', title: 'work.notes.tools.italic', key: 'Mod-i', action: ({ codemirror }) => toggleMark(codemirror, 'italic') },
  heading: { icon: 'heading', title: 'work.notes.tools.heading', action: (editor) => editor.changeHeading(1) },
  quote: { icon: 'quote', title: 'work.notes.tools.quote', key: "Mod-'", action: ({ codemirror }) => toggleLines(codemirror, 'quote') },
  'unordered-list': {
    icon: 'list', title: 'work.notes.tools.bullets', key: 'Mod-l', action: ({ codemirror }) => toggleLines(codemirror, 'unordered-list'),
  },
  'ordered-list': {
    icon: 'list-ordered', title: 'work.notes.tools.numbers', key: 'Mod-Alt-l',
    action: ({ codemirror }) => toggleLines(codemirror, 'ordered-list'),
  },
  link: { icon: 'link', title: 'work.notes.tools.link', action: ({ codemirror }) => toggleLink(codemirror, 'link') },
  image: { icon: 'image', title: 'work.notes.tools.image', key: 'Mod-Alt-i', action: ({ codemirror }) => toggleLink(codemirror, 'image') },
  live: { icon: 'pen-line', title: 'work.notes.tools.live', always: true, action: (editor) => choose(editor, 'live') },
  source: { icon: 'code-xml', title: 'work.notes.tools.source', always: true, action: (editor) => choose(editor, 'source') },
  preview: {
    icon: 'eye', title: 'work.notes.tools.preview', key: 'Mod-p', always: true,
    action: (editor) => {
      if (editor.isPreviewActive()) editor.togglePreview()
      else editor.setMode('preview')
      saveMode(editor.mode())
    },
  },
  'side-by-side': {
    icon: 'columns-2', title: 'work.notes.tools.sideBySide', key: 'F9', always: true, action: (editor) => editor.toggleSideBySide(),
  },
  fullscreen: {
    icon: 'maximize-2', title: 'work.notes.tools.fullscreen', key: 'F11', always: true, action: (editor) => editor.toggleFullScreen(),
  },
}

function toolButton(tool: BuiltInTool | NoteTool, editor: NoteEditor): HTMLButtonElement {
  const own = typeof tool === 'string' ? TOOLS[tool] : null
  const given = typeof tool === 'string' ? null : tool
  const name = given ? given.name : tool as BuiltInTool
  const label = own ? t(own.title) : given!.title
  const button = document.createElement('button')
  button.type = 'button'
  button.className = [name, given?.className, (own ?? given)!.always && 'no-disable'].filter(Boolean).join(' ')
  button.title = own?.key ? `${label} (${shown(own.key)})` : label
  button.setAttribute('aria-label', label)
  button.tabIndex = -1
  const icon = document.createElement('i')
  icon.className = 'prks-icon prks-icon--sm'
  icon.dataset.lucide = (own ?? given)!.icon
  button.append(icon)
  const action = (own ?? given)!.action
  if (action) {
    button.addEventListener('click', (event) => {
      event.preventDefault()
      action(editor)
    })
  }
  return button
}

const WORD = /[a-zA-Z0-9_\u00A0-\u02AF\u0392-\u03c9\u0410-\u04F9]+|[\u4E00-\u9FFF\u3400-\u4dbf\uf900-\ufaff\u3040-\u309f\uac00-\ud7af]+/g

/** Each sign of Chinese, Japanese or Korean counts as a word. */
function countWords(text: string): number {
  return (text.match(WORD) ?? []).reduce((count, word) => count + (word.charCodeAt(0) >= 0x3040 ? word.length : 1), 0)
}

function element(className: string): HTMLDivElement {
  const made = document.createElement('div')
  made.className = className
  return made
}

/** The page gets back the way of scrolling it had when the last editor leaves full screen. */
let pageOverflow = ''
const fullScreens = new Set<NoteEditor>()

export function createNoteEditor(options: NoteEditorOptions): NoteEditor {
  const { field } = options
  adoptEditorStyles()

  const root = element('note-editor')
  const toolbar = element('editor-toolbar')
  const frame = element('note-editor__text')
  const preview = element('editor-preview editor-preview-full')
  const side = element('editor-preview editor-preview-side')
  const status = element('editor-statusbar')
  const counts = { lines: document.createElement('span'), words: document.createElement('span'), cursor: document.createElement('span') }
  for (const [name, count] of Object.entries(counts)) {
    count.className = name
    status.append(count)
  }

  const text = new EditorText()
  let fullScreen = false
  let writes: 'live' | 'source' = 'live'

  const showPreview = (place: HTMLElement) => options.showPreview(place, text.getValue())
  const active = (tool: BuiltInTool, on: boolean) => toolbar.querySelector(`button.${tool}`)?.classList.toggle('active', on)
  const previewing = () => preview.classList.contains('editor-preview-active')
  const besideText = () => side.classList.contains('editor-preview-active-side')

  const showMode = () => {
    for (const mode of ['live', 'source', 'preview'] as const) {
      const button = toolbar.querySelector(`button.${mode}`)
      button?.classList.toggle('active', mode === editor.mode())
      button?.setAttribute('aria-pressed', String(mode === editor.mode()))
    }
  }

  const closePreview = () => {
    preview.classList.remove('editor-preview-active')
    text.setCovered(false)
    showMode()
    toolbar.classList.remove('disabled-for-preview')
  }

  /** The preview covers the text, so a key must not change what nobody sees. */
  const writing = (action: (editor: NoteEditor) => void) => () => {
    if (!previewing() && !text.isReadOnly()) action(editor)
    return true
  }
  const shortcuts: { key: string; run: () => boolean }[] = [
    ...Object.entries(options.keys ?? {}).map(([key, action]) => ({ key, run: writing(action) })),
    ...Object.values(TOOLS).flatMap(({ key, always, action }) =>
      key ? [{ key, run: always ? () => { action(editor); return true } : writing(action) }] : []),
    { key: 'Mod-e', run: writing(() => clearLines(text)) },
    { key: 'Mod-Alt-c', run: writing(() => toggleCode(text)) },
  ]

  const editor: NoteEditor = {
    codemirror: text,
    element: frame,
    toolbar,
    keys: shortcuts.map(({ key }) => key),
    value: ((next?: string) => {
      if (next === undefined) return text.getValue()
      text.setValue(next)
      if (previewing()) showPreview(preview)
      return undefined
    }) as NoteEditor['value'],
    previewHtml: options.previewHtml,
    mode: () => previewing() ? 'preview' : writes,
    setMode(mode) {
      if (previewing() !== (mode === 'preview')) editor.togglePreview()
      if (mode === 'preview' || mode === writes) return
      writes = mode
      text.setLive(writes === 'live' ? options.showPreview : null)
      showMode()
    },
    refreshNames() {
      if (writes === 'live') text.refreshNames()
    },
    isPreviewActive: previewing,
    togglePreview() {
      if (besideText()) editor.toggleSideBySide()
      if (previewing()) {
        closePreview()
        return
      }
      showPreview(preview)
      preview.classList.add('editor-preview-active')
      text.setCovered(true)
      showMode()
      toolbar.classList.add('disabled-for-preview')
    },
    isSideBySideActive: besideText,
    toggleSideBySide() {
      const on = !besideText()
      if (on) {
        if (previewing()) closePreview()
        if (!fullScreen) editor.toggleFullScreen()
        showPreview(side)
      }
      side.classList.toggle('editor-preview-active-side', on)
      frame.classList.toggle('note-editor__text--sided', on)
      active('side-by-side', on)
    },
    isFullscreenActive: () => fullScreen,
    toggleFullScreen() {
      fullScreen = !fullScreen
      if (fullScreen) {
        if (!fullScreens.size) pageOverflow = document.body.style.overflow
        fullScreens.add(editor)
      } else fullScreens.delete(editor)
      document.body.style.overflow = fullScreens.size ? 'hidden' : pageOverflow
      frame.classList.toggle('note-editor__text--fullscreen', fullScreen)
      toolbar.classList.toggle('fullscreen', fullScreen)
      active('fullscreen', fullScreen)
      if (!fullScreen && besideText()) editor.toggleSideBySide()
    },
    changeHeading: (step) => changeHeading(text, step),
    destroy() {
      if (fullScreen) editor.toggleFullScreen()
      document.removeEventListener('keydown', leaveFullScreen)
      field.value = text.getValue()
      view.destroy()
      root.remove()
      field.style.removeProperty('display')
    },
  }

  const leaveFullScreen = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && fullScreen && !event.defaultPrevented) editor.toggleFullScreen()
  }

  const view = new EditorView({
    state: EditorState.create({
      doc: field.value,
      extensions: [
        text.extensions,
        keymap.of([
          ...shortcuts,
          ...[1, 2, 3, 4, 5, 6].map((level) => ({ key: `Ctrl-Alt-${level}`, run: writing(() => setHeading(text, level)) })),
          { key: 'Enter', run: (at) => at.state.readOnly || continueList(text) || insertNewlineKeepIndent(at) },
          { key: 'Mod-d', run: deleteLine },
          { key: 'Mod-[', run: indentLess },
          { key: 'Mod-]', run: indentMore },
          ...historyKeymap,
          { key: 'Mod-Shift-z', run: redo, preventDefault: true },
          ...standardKeymap,
        ]),
        drawSelection(),
        highlightSpecialChars(),
        EditorView.lineWrapping,
        EditorState.tabSize.of(TAB_SIZE),
        indentUnit.of('\t'),
        EditorView.contentAttributes.of({ 'aria-label': options.label, spellcheck: String(onPhone()) }),
        noteSyntax,
        options.suggest ? noteSuggestions(
          () => options.suggest!(text), (offset) => text.posFromIndex(offset), (at) => text.indexFromPos(at),
        ) : [],
      ],
    }),
  })
  text.attach(view)

  const tools = onPhone() ? options.tools.filter((tool) => tool !== 'side-by-side' && tool !== 'fullscreen') : options.tools
  toolbar.append(...tools.map((tool) => toolButton(tool, editor)))
  frame.append(view.dom, preview)
  root.append(toolbar, frame, side, status)
  field.style.display = 'none'
  field.after(root)

  const showCounts = () => {
    counts.lines.textContent = t('work.notes.status.lines', { count: text.lineCount() })
    counts.words.textContent = t('work.notes.status.words', { count: countWords(text.getValue()) })
  }
  const showCursor = () => {
    const { line, ch } = text.getCursor()
    counts.cursor.textContent = `${line + 1}:${ch + 1}`
    const formats = text.formatsAt(text.getCursor('from'))
    for (const format of ['bold', 'italic', 'heading', 'quote', 'unordered-list', 'ordered-list', 'link', 'image'] as const) {
      active(format, formats.has(format))
    }
  }
  text.setLive(options.showPreview)
  const saved = savedMode()
  // An empty note is opened to write in it.
  if (saved !== 'preview' || text.getValue().trim()) editor.setMode(saved)
  showMode()
  showCounts()
  showCursor()
  text.on('change', showCounts)
  text.on('change', () => { if (besideText()) showPreview(side) })
  text.on('cursorActivity', showCursor)
  document.addEventListener('keydown', leaveFullScreen)
  scrollTogether(view.scrollDOM, side)
  window.prksRefreshIcons?.(toolbar)
  return editor
}

/** Moves the second pane by the same part of its height, and the other way round. */
function scrollTogether(first: HTMLElement, second: HTMLElement): void {
  let answer: HTMLElement | null = null
  const follow = (from: HTMLElement, to: HTMLElement) => {
    if (!to.clientHeight) return
    if (answer === from) {
      answer = null
      return
    }
    const room = from.scrollHeight - from.clientHeight
    const top = room > 0 ? Math.round((to.scrollHeight - to.clientHeight) * from.scrollTop / room) : 0
    if (Math.abs(to.scrollTop - top) < 1) return
    answer = to
    to.scrollTop = top
  }
  first.addEventListener('scroll', () => follow(first, second), { passive: true })
  second.addEventListener('scroll', () => follow(second, first), { passive: true })
}

export function registerNoteEditorBridge(target: Window = window): void {
  target.prksCreateNoteEditor = createNoteEditor
}
