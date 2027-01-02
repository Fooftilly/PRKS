import { StyleModule } from 'style-mod'

type Mount = typeof StyleModule.mount

/** The document without its `head`, which makes the library take a style sheet object in place of a style element. */
const sheets = {
  ownerDocument: document,
  get adoptedStyleSheets() { return document.adoptedStyleSheets },
  set adoptedStyleSheets(list: CSSStyleSheet[]) { document.adoptedStyleSheets = list },
}

let adopted = false

/** PRKS's Content-Security-Policy refuses the style elements that CodeMirror adds. */
export function adoptEditorStyles(): void {
  if (adopted || !Array.isArray(document.adoptedStyleSheets)) return
  adopted = true
  const mount: Mount = StyleModule.mount.bind(StyleModule)
  StyleModule.mount = (root, modules, options) => {
    mount(root === document ? sheets as unknown as Document : root, modules, options)
  }
}
