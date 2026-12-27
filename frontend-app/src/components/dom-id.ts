let last = 0

/**
 * An element id that is unique in the document. Every tab, dialog and panel is
 * its own Vue tree here, and Vue's `useId` starts again in each of them.
 */
export function newDomId(): string {
  last += 1
  return `prks-id-${last}`
}
