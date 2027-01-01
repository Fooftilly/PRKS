import type { HighlightColor } from '../work/highlight-meanings'

/** The dark forms of the highlight colors, for lines and numbers on a picture. Keep in step with `INKS` in `tools/pdf-viewer/src/comment-places.ts`. */
export const REGION_INKS: Record<HighlightColor, string> = {
  '#ffcd45': '#92400e',
  '#86efac': '#166534',
  '#93c5fd': '#1e40af',
  '#f9a8d4': '#9d174d',
  '#fdba74': '#c2410c',
  '#c4b5fd': '#5b21b6',
  '#5eead4': '#115e59',
  '#fca5a5': '#991b1b',
  '#d9f99d': '#3f6212',
  '#cbd5e1': '#475569',
}
