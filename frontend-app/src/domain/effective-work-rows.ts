/**
 * Acknowledged `/api/works` rows with every pending local edit applied. The
 * classic overlays own the durable queue; this only hydrates and asks them.
 * Re-check the caller's owner after the await.
 */
export async function effectiveWorkBrowseRows<T>(rows: T[]): Promise<T[]> {
  if (typeof window.prksHydratePendingWorkMetadata === 'function') await window.prksHydratePendingWorkMetadata()
  const effective = window.prksEffectiveBrowseRows
  if (typeof effective !== 'function') return rows
  const out = effective(rows, 'works-browse')
  return Array.isArray(out) ? (out as T[]) : rows
}
