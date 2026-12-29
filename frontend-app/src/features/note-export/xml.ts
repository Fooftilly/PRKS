/** Characters that XML cannot hold: most control signs, and half of a surrogate pair. */
const REFUSED = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g

export const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'

export function escapeXml(text: string): string {
  return text.replace(REFUSED, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** The element `name`; an attribute without a value is left out. */
export function tag(name: string, attributes: Readonly<Record<string, string | number | undefined>> = {}, inside = ''): string {
  const written = Object.entries(attributes)
    .map(([key, value]) => (value === undefined ? '' : ` ${key}="${escapeXml(String(value))}"`)).join('')
  return inside ? `<${name}${written}>${inside}</${name}>` : `<${name}${written}/>`
}
