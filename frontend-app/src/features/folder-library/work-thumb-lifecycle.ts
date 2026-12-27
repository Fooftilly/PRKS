/**
 * PRKS-owned lazy-thumbnail lifetime (#170).
 * VueUse is not used here: the shared observer stays in legacy helpers.
 */

export function releaseWorkThumbResources(root: ParentNode | null | undefined): void {
  if (!root) return
  if (typeof window.prksReleaseLazyWorkThumbs === 'function') {
    window.prksReleaseLazyWorkThumbs(root)
  }
}

export function initLazyWorkThumbs(root: ParentNode | null | undefined): void {
  if (!root) return
  if (typeof window.prksInitLazyWorkThumbs === 'function') {
    window.prksInitLazyWorkThumbs(root)
  }
}
