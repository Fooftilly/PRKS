export interface CodeMirrorOptions {
  getOption: (name: string) => unknown
  setOption: (name: string, value: unknown) => void
}

/** The options of an EasyMDE double's CodeMirror, which starts with EasyMDE's own Tab keys. */
export function codeMirrorOptions(): CodeMirrorOptions {
  const options: Record<string, unknown> = { extraKeys: { 'Ctrl-B': 'bold', Tab: 'indent', 'Shift-Tab': 'outdent' } }
  return {
    getOption: (name) => options[name],
    setOption: (name, value) => { options[name] = value },
  }
}
