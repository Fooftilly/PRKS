/** The first lines of a text with its Markdown signs taken off, for a place that shows plain text only. */
export function plainLine(markdown: string): string {
  const paragraph = markdown.trim().split(/\n[ \t]*\n/, 1)[0]!
  return paragraph
    .slice(0, 1_000)
    .replace(/^[ \t]*(?:#{1,6}|>|[-*+]|\d{1,9}[.)])[ \t]+/gm, '')
    .replace(/\[\[(?:[a-z-]+:)?([^\]|]*)(?:\|([^\]]*))?\]\]/g, (_link, target: string, label?: string) => label || target)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|~~|`)(.+?)\1/g, '$2')
    .replace(/(^|[^\w*])([*_])([^*_\n]+)\2(?!\w)/g, '$1$3')
    .replace(/\s+/g, ' ')
    .trim()
}
